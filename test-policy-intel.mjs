import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  classifyIntelEvent,
  createConcurrencyPolicy,
  createControlServer,
  createResetIntel,
  createSessionDispatcher,
  createWorker,
  DEFAULT_BASE_SLOTS,
  evaluateConcurrencyPolicy,
  formatMainPushBody,
  isSubstantialTransition,
  parseCodexResetRecords,
  parseGeminiResetEvents,
  parseSiResetSummary,
  summarizePlatformPool,
} from './src/worker.mjs';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const BASE_NOW = Date.parse('2026-12-30T10:00:00+08:00');

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get: async (key) => (map.has(key) ? structuredClone(map.get(key)) : undefined),
    set: async (key, val) => { map.set(key, structuredClone(val)); },
    raw: map,
  };
}

function makeAccount(id, fiveHour, weekly, extra = {}) {
  return {
    id,
    valid: extra.valid ?? true,
    excluded: extra.excluded ?? false,
    skipped: extra.skipped ?? false,
    isApiKeyAccount: extra.isApiKeyAccount ?? false,
    planType: extra.planType ?? null,
    tags: extra.tags ?? [],
    iq: extra.iq ?? null,
    fiveHour: { remaining: fiveHour, valid: extra.fiveHourValid ?? true, resetsAt: extra.fiveHourResetsAt ?? BASE_NOW + 4 * HOUR },
    weekly: { remaining: weekly, valid: extra.weeklyValid ?? true, resetsAt: extra.weeklyResetsAt ?? BASE_NOW + 72 * HOUR },
  };
}

function makeState(accounts, { at = BASE_NOW, apiFallback = false, fallbackMode = 'off', providerMode = 'account', q1Blocked = false, cockpitManaged = false, iq = null } = {}) {
  return {
    checkedAt: at,
    syncedAt: at,
    apiFallback,
    fallbackMode,
    providerMode,
    cockpitManaged,
    q1: q1Blocked ? { gptBlocked: true, status: 'blocked' } : { gptBlocked: false, status: 'ok' },
    iq,
    poolSummary: { nextRecoveryAt: at + 2 * HOUR },
    accounts,
  };
}

test('reset-intel parses all three JSON sources, classifies L0/L1/L2/L3, cross-checks, and caps at 25', async () => {
  const codexRecords = [
    {
      id: 'c-note',
      date: '2026-12-30',
      type: 'note',
      title: 'Tibo 提问什么时候合适？',
      note: 'Maybe soon',
      url: 'https://x.com/tibo/status/1',
      createdAt: new Date(BASE_NOW - 2 * HOUR).toISOString(),
      posts: [{ textZh: '大家觉得什么时候重置合适？' }],
    },
    {
      id: 'c-pending',
      type: 'pending_reset',
      title: 'Pending reset wave',
      note: 'Tracking queue',
      url: 'https://x.com/tibo/status/2',
      createdAt: new Date(BASE_NOW - 1 * HOUR).toISOString(),
    },
    {
      id: 'c-future-reset',
      type: 'reset',
      title: 'Scheduled reset wave',
      note: 'Next wave tomorrow 08:00 UTC',
      url: 'https://x.com/tibo/status/3',
      createdAt: new Date(BASE_NOW - 3 * HOUR).toISOString(),
    },
    {
      id: 'c-gift',
      type: 'gift',
      title: 'Gift credits',
      note: 'Old gift',
      url: 'https://x.com/tibo/status/4',
      createdAt: new Date(BASE_NOW - 72 * HOUR).toISOString(),
    },
    ...Array.from({ length: 28 }, (_, i) => ({
      id: `c-hist-${i}`,
      type: 'reset',
      title: `History #${i}`,
      note: 'Completed earlier',
      url: `https://x.com/tibo/status/h-${i}`,
      createdAt: new Date(BASE_NOW - (80 + i) * HOUR).toISOString(),
    })),
  ];

  const geminiEvents = {
    events: [
      {
        iso: new Date(BASE_NOW - 10 * HOUR).toISOString(),
        title: 'Quota reset promised',
        scope: 'gemini-pro',
        source: 'https://x.com/gemini/status/10',
        author: 'Google',
        quote: 'Rolling out a fresh quota reset shortly',
        kind: 'promise',
      },
      {
        iso: new Date(BASE_NOW - 5 * HOUR).toISOString(),
        title: 'Last one for a bit',
        scope: 'gemini-pro',
        source: 'https://x.com/gemini/status/11',
        author: 'Google',
        quote: 'One final push, no more resets after this',
        kind: 'reset',
      },
    ],
  };

  const siSummary = {
    providers: {
      codex: {
        lastResetAt: new Date(BASE_NOW - 3 * HOUR).toISOString(),
        lastResetType: 'reset',
        lastResetNote: 'Cross-checked wave',
        lastResetUrl: 'https://x.com/tibo/status/3',
        avgIntervalDays: 2.5,
      },
      gemini: {
        lastResetAt: new Date(BASE_NOW - 5 * HOUR).toISOString(),
        lastResetType: 'reset',
        lastResetNote: 'Gemini wrap-up',
        lastResetUrl: 'https://x.com/gemini/status/11',
        avgIntervalDays: 4.2,
      },
    },
  };

  // Validate pure parsers
  assert.equal(parseCodexResetRecords(codexRecords).length, 32);
  assert.equal(parseGeminiResetEvents(geminiEvents).length, 2);
  assert.equal(parseSiResetSummary(siSummary).averages.codex, 2.5);
  assert.equal(parseSiResetSummary(siSummary).averages.antigravity, 4.2);

  // Cooldown L0 rule
  const l0 = classifyIntelEvent({
    source: 'codex-reset-cn',
    kind: 'note',
    at: BASE_NOW - 4 * HOUR,
    title: 'last one for a bit',
  }, { now: BASE_NOW });
  assert.equal(l0.level, 'L0');
  assert.equal(l0.mode, 'cooldown');
  assert.equal(l0.confidence, 90);

  // Codex note -> L2 soft_sprint 70 needsAuxReview
  const l2Note = classifyIntelEvent({
    source: 'codex-reset-cn',
    kind: 'note',
    at: BASE_NOW - 2 * HOUR,
    title: '什么时候合适？',
  }, { now: BASE_NOW });
  assert.equal(l2Note.level, 'L2');
  assert.equal(l2Note.mode, 'soft_sprint');
  assert.equal(l2Note.confidence, 70);
  assert.equal(l2Note.ttlHours, 8);
  assert.equal(l2Note.needsAuxReview, true);

  // Codex pending_reset -> L2 soft_sprint 65
  const l2Pending = classifyIntelEvent({
    source: 'codex-reset-cn',
    kind: 'pending_reset',
    at: BASE_NOW - 1 * HOUR,
    title: 'Pending',
  }, { now: BASE_NOW });
  assert.equal(l2Pending.level, 'L2');
  assert.equal(l2Pending.confidence, 65);
  assert.equal(l2Pending.ttlHours, 6);
  assert.equal(l2Pending.needsAuxReview, true);

  // Full refresh with DI fetchFn
  const storage = makeMemoryStorage();
  const intel = createResetIntel({
    storage,
    now: () => BASE_NOW,
    fetchFn: async (url) => {
      if (url.includes('codex-reset.com.cn')) return { ok: true, json: async () => codexRecords };
      if (url.includes('geminireset.net')) return { ok: true, json: async () => geminiEvents };
      if (url.includes('si-reset.com')) return { ok: true, json: async () => siSummary };
      throw new Error(`unexpected URL ${url}`);
    },
  });

  const res = await intel.refresh();
  assert.equal(res.success, true);
  assert.equal(res.errors.length, 0);
  assert.equal(res.snapshot.events.length, 25);
  assert.ok(res.snapshot.events[0].at >= res.snapshot.events[1].at);

  const crossChecked = res.snapshot.events.find((e) => e.id === 'c-future-reset');
  assert.ok(crossChecked);
  assert.equal(crossChecked.crossChecked, true);
  assert.equal(crossChecked.level, 'L3');
  assert.equal(crossChecked.mode, 'sprint');

  // Gemini cooldown event beats older promise for antigravity
  const agyEffective = intel.getEffectiveIntelForPlatform('antigravity', BASE_NOW);
  assert.equal(agyEffective.level, 'L0');
  assert.equal(agyEffective.mode, 'cooldown');

  // Codex pending_reset is newest non-L1 for codex
  const codexEffective = intel.getEffectiveIntelForPlatform('codex', BASE_NOW);
  assert.equal(codexEffective.level, 'L2');
  assert.equal(codexEffective.mode, 'soft_sprint');
  assert.equal(intel.getUnreviewedAuxEvents(BASE_NOW).length, 2);

  // Single-source failure preserves prior events from failed source and succeeds for healthy sources
  const partialIntel = createResetIntel({
    storage,
    now: () => BASE_NOW + 60_000,
    fetchFn: async (url) => {
      if (url.includes('codex-reset.com.cn')) throw new Error('network down');
      if (url.includes('geminireset.net')) return { ok: true, json: async () => geminiEvents };
      return { ok: true, json: async () => siSummary };
    },
  });
  const partialRes = await partialIntel.refresh();
  assert.equal(partialRes.success, true);
  assert.equal(partialRes.errors.length, 1);
  assert.ok(partialRes.snapshot.events.some((e) => e.source === 'codex-reset-cn'));
  assert.ok(partialRes.snapshot.events.some((e) => e.source === 'geminireset'));
});

test('detectLocalPoolJump ignores natural cycle resets and API keys, triggers L3 100 on >=2 mid-cycle jumps', async () => {
  let at = BASE_NOW;
  const storage = makeMemoryStorage();
  const intel = createResetIntel({ storage, now: () => at });
  await intel.ready;

  // Baseline read: resetsAt far in the future (+40h) for a1, a2, api1; near (+1h) for natural1, natural2
  const initial = [
    makeAccount('a1', 50, 40, { weeklyResetsAt: at + 40 * HOUR }),
    makeAccount('a2', 50, 60, { weeklyResetsAt: at + 40 * HOUR }),
    makeAccount('api-key-1', 50, 10, { isApiKeyAccount: true, weeklyResetsAt: at + 40 * HOUR }),
    makeAccount('n1', 50, 30, { weeklyResetsAt: at + 1 * HOUR }),
    makeAccount('n2', 50, 30, { weeklyResetsAt: at + 1 * HOUR }),
  ];
  assert.equal(intel.detectLocalPoolJump('codex', initial, at), null);

  // Natural expiry + API key jump + only 1 mid-cycle jump -> must NOT trigger
  at += 5 * MINUTE;
  const step1 = [
    makeAccount('a1', 100, 98, { weeklyResetsAt: at + 40 * HOUR }), // jumped +58 to 98
    makeAccount('a2', 50, 65, { weeklyResetsAt: at + 40 * HOUR }), // small +5
    makeAccount('api-key-1', 100, 100, { isApiKeyAccount: true, weeklyResetsAt: at + 40 * HOUR }), // ignored
    makeAccount('n1', 100, 100, { weeklyResetsAt: at + 168 * HOUR }), // natural expiry (<2h)
    makeAccount('n2', 100, 100, { weeklyResetsAt: at + 168 * HOUR }), // natural expiry (<2h)
  ];
  assert.equal(intel.detectLocalPoolJump('codex', step1, at), null);

  // Now a2 and a3 jump mid-cycle (prepare a3 first, reset a2 baseline lower)
  at += 5 * MINUTE;
  intel.detectLocalPoolJump('codex', [
    makeAccount('a1', 50, 50, { weeklyResetsAt: at + 40 * HOUR }),
    makeAccount('a2', 50, 60, { weeklyResetsAt: at + 40 * HOUR }),
  ], at);

  at += 5 * MINUTE;
  const jump = intel.detectLocalPoolJump('codex', [
    makeAccount('a1', 100, 96, { weeklyResetsAt: at + 168 * HOUR }), // +46 to 96
    makeAccount('a2', 100, 99, { weeklyResetsAt: at + 168 * HOUR }), // +39 to 99
  ], at);
  assert.ok(jump);
  assert.equal(jump.kind, 'local_jump');
  assert.equal(jump.level, 'L3');
  assert.equal(jump.mode, 'sprint');
  assert.equal(jump.confidence, 100);
  assert.equal(jump.judgedBy, 'local_jump');
  assert.equal(jump.jumpedCount, 2);

  // Cap localJumps at 10
  for (let i = 0; i < 12; i++) {
    at += MINUTE;
    intel.detectLocalPoolJump('codex', [
      makeAccount('a1', 50, 40, { weeklyResetsAt: at + 40 * HOUR }),
      makeAccount('a2', 50, 40, { weeklyResetsAt: at + 40 * HOUR }),
    ], at);
    at += MINUTE;
    intel.detectLocalPoolJump('codex', [
      makeAccount('a1', 100, 99, { weeklyResetsAt: at + 168 * HOUR }),
      makeAccount('a2', 100, 99, { weeklyResetsAt: at + 168 * HOUR }),
    ], at);
  }
  assert.equal(intel.snapshot().localJumps.length, 10);
});

test('concurrency-policy enforces 6 tiers, account filtering, hysteresis, stale cap, cushions, L0 block, and override TTL', async () => {
  // Filtering: skip excluded/skipped/api-key/invalid/隔离3天/弱智/iqStatus
  const filteredPool = summarizePlatformPool('codex', makeState([
    makeAccount('ok1', 80, 90),
    makeAccount('skip1', 10, 10, { skipped: true }),
    makeAccount('excl1', 10, 10, { excluded: true }),
    makeAccount('api1', 10, 10, { isApiKeyAccount: true }),
    makeAccount('inv1', 10, 10, { valid: false }),
    makeAccount('tag1', 10, 10, { tags: ['隔离3天'] }),
    makeAccount('tag2', 10, 10, { tags: ['弱智'] }),
    makeAccount('iq1', 10, 10, { iq: { status: 'quarantined' } }),
    makeAccount('iq2', 10, 10, { iq: { status: 'retesting' } }),
  ]), BASE_NOW);
  assert.equal(filteredPool.usableCount, 1);
  assert.equal(filteredPool.eligibleCount, 5);
  assert.equal(filteredPool.quarantinedCount, 4);
  assert.equal(filteredPool.avgFiveHour, 80);
  assert.equal(filteredPool.avgWeekly, 90);
  assert.equal(filteredPool.bottleneckWindow, 'fiveHour');

  // 1. EMERGENCY immediately bypasses minDwellMinutes (both empty w/o fallback)
  const emergency1 = evaluateConcurrencyPolicy({
    codexState: makeState([]),
    antigravityState: makeState([]),
    prevState: { tier: 'FULL', baseTier: 'FULL', changedAt: BASE_NOW - MINUTE },
    now: BASE_NOW,
  });
  assert.equal(emergency1.tier, 'EMERGENCY');
  assert.deepEqual(emergency1.slots, DEFAULT_BASE_SLOTS.EMERGENCY);

  // 2. EMERGENCY when Codex empty & q1Blocked even if Antigravity healthy
  const emergency2 = evaluateConcurrencyPolicy({
    codexState: makeState([], { q1Blocked: true }),
    antigravityState: makeState([makeAccount('g1', 90, 90)]),
    prevState: { tier: 'FULL', baseTier: 'FULL', changedAt: BASE_NOW - 10_000 },
    now: BASE_NOW,
  });
  assert.equal(emergency2.tier, 'EMERGENCY');

  // 3. Hysteresis: FULL stays FULL at 60%, drops to BALANCED at 54%
  const fullHold = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 60, 80)]),
    antigravityState: makeState([makeAccount('g1', 70, 80)]),
    prevState: { tier: 'FULL', baseTier: 'FULL', changedAt: BASE_NOW - 20 * MINUTE },
    now: BASE_NOW,
  });
  assert.equal(fullHold.tier, 'FULL');

  const fullDrop = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 54, 80)]),
    antigravityState: makeState([makeAccount('g1', 70, 80)]),
    prevState: { tier: 'FULL', baseTier: 'FULL', changedAt: BASE_NOW - 20 * MINUTE },
    now: BASE_NOW,
  });
  assert.equal(fullDrop.tier, 'BALANCED');

  // 4. Hysteresis: CONSERVATIVE needs >=32% AND >=10m dwell to relax to BALANCED
  const consHoldPct = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 30, 50)]),
    antigravityState: makeState([makeAccount('g1', 80, 80)]),
    prevState: { tier: 'CONSERVATIVE', baseTier: 'CONSERVATIVE', changedAt: BASE_NOW - 30 * MINUTE },
    now: BASE_NOW,
  });
  assert.equal(consHoldPct.tier, 'CONSERVATIVE');

  const consHoldDwell = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 40, 50)]),
    antigravityState: makeState([makeAccount('g1', 80, 80)]),
    prevState: { tier: 'CONSERVATIVE', baseTier: 'CONSERVATIVE', changedAt: BASE_NOW - 5 * MINUTE },
    now: BASE_NOW,
  });
  assert.equal(consHoldDwell.tier, 'CONSERVATIVE');

  const consRelax = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 40, 50)]),
    antigravityState: makeState([makeAccount('g1', 80, 80)]),
    prevState: { tier: 'CONSERVATIVE', baseTier: 'CONSERVATIVE', changedAt: BASE_NOW - 11 * MINUTE },
    now: BASE_NOW,
  });
  assert.equal(consRelax.tier, 'BALANCED');

  // 5. Stale cap: both snapshots >10m old -> capped at CONSERVATIVE, blocks SPRINT
  const staleRes = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 95, 95)], { at: BASE_NOW - 15 * MINUTE }),
    antigravityState: makeState([makeAccount('g1', 95, 95)], { at: BASE_NOW - 15 * MINUTE }),
    intel: { codex: { level: 'L3', mode: 'sprint', confidence: 95, summary: 'big reset' } },
    now: BASE_NOW,
  });
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.tier, 'CONSERVATIVE');

  // 6. Per-platform L3 sprint (Codex only boosts astra, not helium/webNeon)
  const codexSprint = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 50, 40)]),
    antigravityState: makeState([makeAccount('g1', 50, 60)]),
    intel: { codex: { level: 'L3', mode: 'sprint', confidence: 90, summary: 'reset wave' } },
    now: BASE_NOW,
  });
  assert.equal(codexSprint.tier, 'SPRINT');
  assert.deepEqual(codexSprint.slots, { astra: 4, helium: 3, webNeon: 1 });

  // 7. L2 soft_sprint hard 30% weekly cushion (25% blocked; 35% allowed +1 on hit platform only)
  const l2Blocked = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 80, 25)]),
    antigravityState: makeState([makeAccount('g1', 80, 80)]),
    intel: { codex: { level: 'L2', mode: 'soft_sprint', confidence: 70, summary: 'hint' } },
    now: BASE_NOW,
  });
  assert.equal(l2Blocked.tier, 'BALANCED');
  assert.ok(l2Blocked.reasons.some((r) => r.includes('30%')));

  const l2Allowed = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 80, 35)]),
    antigravityState: makeState([makeAccount('g1', 80, 80)]),
    intel: { codex: { level: 'L2', mode: 'soft_sprint', confidence: 70, summary: 'hint' } },
    now: BASE_NOW,
  });
  assert.equal(l2Allowed.tier, 'SOFT_SPRINT');
  assert.deepEqual(l2Allowed.slots, { astra: 3, helium: 3, webNeon: 1 });

  // 8. L3 10% weekly cushion + CONSERVATIVE prevents sprint
  const l3Blocked = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 90, 9)]),
    antigravityState: makeState([makeAccount('g1', 90, 90)]),
    intel: { codex: { level: 'L3', mode: 'sprint', confidence: 90, summary: 'reset' } },
    now: BASE_NOW,
  });
  assert.equal(l3Blocked.tier, 'CONSERVATIVE');

  // 9. L0 cooldown suppresses sprint and writes reason
  const l0Block = evaluateConcurrencyPolicy({
    codexState: makeState([makeAccount('c1', 90, 90)]),
    antigravityState: makeState([makeAccount('g1', 90, 90)]),
    intel: { codex: { level: 'L0', mode: 'cooldown', confidence: 90, summary: 'last one for a bit' } },
    now: BASE_NOW,
  });
  assert.equal(l0Block.tier, 'FULL');
  assert.ok(l0Block.reasons.some((r) => r.includes('官方收口')));

  // 10. Manual override TTL auto-expiration & atomic snapshot write to temp dir
  const tmpDir = mkdtempSync(join(tmpdir(), 'policy-snap-'));
  try {
    const snapPath = join(tmpDir, 'policy-snapshot.json');
    let at = BASE_NOW;
    const storage = makeMemoryStorage();
    const intel = createResetIntel({ storage, now: () => at });
    const policy = createConcurrencyPolicy({
      storage,
      antigravity: { read: async () => makeState([makeAccount('g1', 50, 80)], { at }) },
      codex: { read: async () => makeState([makeAccount('c1', 50, 80)], { at }) },
      intel,
      snapshotPath: snapPath,
      now: () => at,
    });
    await policy.setOverride({ platform: 'codex', mode: 'sprint', ttlHours: 1, note: 'manual test' });
    assert.equal((await policy.read()).tier, 'SPRINT');
    assert.equal(existsSync(snapPath), true);
    const onDisk = JSON.parse(readFileSync(snapPath, 'utf8'));
    assert.equal(onDisk.tier, 'SPRINT');
    assert.equal(onDisk.logs, undefined);

    at += 61 * MINUTE;
    await policy.evaluate({ allowDispatch: false });
    assert.equal((await policy.read()).tier, 'BALANCED');
    assert.equal((await policy.read()).override, null);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('session-dispatcher enforces 3-line format, cooldown, daily cap, emergency bypass, aux dedup, and temp cleanup', async () => {
  let at = BASE_NOW;
  const sentCalls = [];
  const tempPathsSeen = [];
  let shouldFailSend = false;

  const execOrca = async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        bots: [
          { id: 'b1', name: 'main-bot', agent: 'antigravity', paused: false },
          { id: 'b2', name: 'aux-bot', agent: 'codex', paused: false },
          { id: 'b3', name: 'broken-bot', agent: 'codex', paused: false },
        ],
      };
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      const bot = args[3];
      if (bot === 'broken-bot') throw new Error('chat read failed');
      return {
        chats: [
          { id: `${bot}-home`, title: 'Home', home: true, lastActivityAt: at, closed: false },
          { id: `${bot}-closed`, title: 'Old', home: false, lastActivityAt: at - HOUR, closed: true },
        ],
      };
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const bodyIdx = args.indexOf('--body-file');
      const bodyFile = args[bodyIdx + 1];
      tempPathsSeen.push(bodyFile);
      const body = readFileSync(bodyFile, 'utf8');
      if (shouldFailSend) throw new Error('send failed');
      sentCalls.push({ args, body });
      return { delivered: true };
    }
    throw new Error(`unexpected args: ${args.join(' ')}`);
  };

  let cfg = {
    pushEnabled: false,
    mainBotName: 'main-bot',
    mainChatId: 'main-bot-home',
    auxAutoWake: true,
    auxBotName: 'aux-bot',
    auxChatId: '',
    auxDailySweepCount: 1,
    pushCooldownMinutes: 45,
    maxDailyPushes: 3,
  };

  const dispatcher = createSessionDispatcher({
    storage: makeMemoryStorage(),
    execOrca,
    now: () => at,
    getConfig: () => cfg,
  });

  // 1. listOrcaBotsAndChats filters closed chats and survives single-bot failure
  const listed = await dispatcher.listOrcaBotsAndChats();
  assert.equal(listed.ok, true);
  assert.equal(listed.bots.length, 3);
  assert.equal(listed.bots[0].chats.length, 1);
  assert.equal(listed.bots[2].chats.length, 0);

  // 2. Non-substantial transition check & exact 3-line format
  assert.equal(isSubstantialTransition('FULL', 'BALANCED'), false);
  assert.equal(isSubstantialTransition('BALANCED', 'FULL'), false);
  assert.equal(isSubstantialTransition('BALANCED', 'SPRINT'), true);
  assert.equal(isSubstantialTransition('BALANCED', 'CONSERVATIVE'), true);
  assert.equal(isSubstantialTransition('CONSERVATIVE', 'EMERGENCY'), true);

  const sampleBody = formatMainPushBody({
    prevTier: 'BALANCED',
    tier: 'SPRINT',
    slots: { astra: 4, helium: 5, webNeon: 2 },
    reason: 'Codex 命中 L3 重置预告（90分）',
  });
  assert.equal(sampleBody.split('\n').length, 3);
  assert.match(sampleBody, /^\[号池策略\] BALANCED→SPRINT｜建议并发 Astra 4 \/ Helium 5 \/ Web 2$/m);

  // 3. pushEnabled: false blocks auto push
  const blockedDisabled = await dispatcher.pushToMainSession({
    prevTier: 'BALANCED',
    tier: 'SPRINT',
    slots: DEFAULT_BASE_SLOTS.SPRINT,
    reason: 'test',
  });
  assert.equal(blockedDisabled.skipped, 'push_disabled');

  // Enable push
  cfg = { ...cfg, pushEnabled: true };

  // Non-substantial transition skipped
  const nonSub = await dispatcher.pushToMainSession({
    prevTier: 'FULL',
    tier: 'BALANCED',
    slots: DEFAULT_BASE_SLOTS.BALANCED,
    reason: 'normal',
  });
  assert.equal(nonSub.skipped, 'non_substantial_transition');

  // Push #1 succeeds
  const p1 = await dispatcher.pushToMainSession({
    prevTier: 'BALANCED',
    tier: 'SPRINT',
    slots: DEFAULT_BASE_SLOTS.SPRINT,
    reason: 'L3',
  });
  assert.equal(p1.sent, true);
  assert.equal(p1.body.split('\n').length, 3);

  // Cooldown blocks same target tier within 45m
  at += 10 * MINUTE;
  const pCool = await dispatcher.pushToMainSession({
    prevTier: 'BALANCED',
    tier: 'SPRINT',
    slots: DEFAULT_BASE_SLOTS.SPRINT,
    reason: 'L3 again',
  });
  assert.equal(pCool.skipped, 'cooldown');

  // Push #2 & #3 hit daily cap of 3
  at += 10 * MINUTE;
  assert.equal((await dispatcher.pushToMainSession({ prevTier: 'SPRINT', tier: 'CONSERVATIVE', slots: DEFAULT_BASE_SLOTS.CONSERVATIVE, reason: 'low' })).sent, true);
  at += 10 * MINUTE;
  assert.equal((await dispatcher.pushToMainSession({ prevTier: 'CONSERVATIVE', tier: 'BALANCED', slots: DEFAULT_BASE_SLOTS.BALANCED, reason: 'ok' })).sent, true);
  at += 50 * MINUTE;
  assert.equal((await dispatcher.pushToMainSession({ prevTier: 'BALANCED', tier: 'SPRINT', slots: DEFAULT_BASE_SLOTS.SPRINT, reason: 'capped' })).skipped, 'daily_cap');

  // First EMERGENCY bypasses daily cap once; second EMERGENCY blocked
  assert.equal((await dispatcher.pushToMainSession({ prevTier: 'BALANCED', tier: 'EMERGENCY', slots: DEFAULT_BASE_SLOTS.EMERGENCY, reason: 'empty' })).sent, true);
  at += 50 * MINUTE;
  assert.equal((await dispatcher.pushToMainSession({ prevTier: 'BALANCED', tier: 'EMERGENCY', slots: DEFAULT_BASE_SLOTS.EMERGENCY, reason: 'empty2' })).skipped, 'daily_cap');

  // 4. Aux wake dedup by eventId & prompt constraints
  const aux1 = await dispatcher.wakeAuxSession({
    events: [{ eventId: 'ev-1', provider: 'codex', kind: 'note', title: 'Maybe reset?', summary: 'Check post', url: 'https://x.com/1' }],
    reason: '复核线索',
    controlPort: 18472,
  });
  assert.equal(aux1.sent, true);
  assert.match(sentCalls.at(-1).body, /127\.0\.0\.1:18472\/intel/);
  assert.match(sentCalls.at(-1).body, /严禁改代码/);
  assert.equal(sentCalls.at(-1).args.includes('new'), true);

  const auxDup = await dispatcher.wakeAuxSession({
    events: [{ eventId: 'ev-1', provider: 'codex', kind: 'note', title: 'Maybe reset?' }],
    reason: '复核线索',
    controlPort: 18472,
  });
  assert.equal(auxDup.skipped, 'already_dispatched');

  // 5. Temp file cleanup even on failure
  shouldFailSend = true;
  const failed = await dispatcher.pushToMainSession({
    prevTier: 'BALANCED',
    tier: 'SPRINT',
    slots: DEFAULT_BASE_SLOTS.SPRINT,
    reason: 'manual fail',
    manual: true,
  });
  assert.equal(failed.sent, false);
  for (const path of tempPathsSeen) {
    assert.equal(existsSync(path), false, `temp file leaked: ${path}`);
  }
});

test('control-server HTTP routes and MCP rotator_policy / rotator_intel_report work end-to-end', async (t) => {
  const storage = makeMemoryStorage();
  const intel = createResetIntel({
    storage,
    now: () => BASE_NOW,
    fetchFn: async (url) => {
      if (url.includes('codex-reset.com.cn')) {
        return { ok: true, json: async () => [{ id: '1', type: 'note', title: 'Maybe', createdAt: new Date(BASE_NOW - HOUR).toISOString() }] };
      }
      if (url.includes('geminireset.net')) return { ok: true, json: async () => ({ events: [] }) };
      return { ok: true, json: async () => ({ providers: {} }) };
    },
  });
  const policyEngine = createConcurrencyPolicy({
    storage,
    antigravity: { read: async () => makeState([makeAccount('g1', 55, 80)]) },
    codex: { read: async () => makeState([makeAccount('c1', 55, 80)]) },
    intel,
    snapshotPath: null,
    now: () => BASE_NOW,
  });
  await policyEngine.evaluate({ allowDispatch: false });

  const stubCtrl = { read: async () => ({ platform: 'codex', accounts: [], poolSummary: {} }) };
  const srv = createControlServer({ antigravity: stubCtrl, codex: stubCtrl, policyEngine, preferredPort: 0 });
  const started = await srv.start();
  t.after(() => srv.stop());
  const base = `http://127.0.0.1:${started.port}`;

  // Origin guard applies to /policy too
  assert.equal((await fetch(`${base}/policy`, { headers: { Origin: 'https://evil.example' } })).status, 403);

  // GET /policy returns compact object (no logs, no full events)
  const p1 = await (await fetch(`${base}/policy`)).json();
  assert.equal(p1.tier, 'BALANCED');
  assert.equal(p1.logs, undefined);
  assert.equal(p1.events, undefined);
  assert.equal((await fetch(`${base}/policy?platform=bad`)).status, 400);

  // POST /intel/refresh pulls 3 sources
  const refRes = await (await fetch(`${base}/intel/refresh`, { method: 'POST' })).json();
  assert.equal(refRes.success, true);

  // POST /intel reports L3 and immediately recomputes policy -> SPRINT (codex astra boosted)
  const postIntel = await (await fetch(`${base}/intel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider: 'codex',
      level: 'L3',
      confidence: 92,
      mode: 'sprint',
      summary: '官方确认本轮重置窗口开启',
      eventId: 'codex-reset-cn:1',
    }),
  })).json();
  assert.equal(postIntel.success, true);
  assert.equal(postIntel.policy.tier, 'SPRINT');
  assert.equal(postIntel.policy.slots.astra, 4);
  assert.equal(postIntel.policy.slots.helium, 3);

  // POST /policy/override sets cooldown then clears with auto
  const ovRes = await (await fetch(`${base}/policy/override`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'codex', mode: 'cooldown', ttlHours: 2, note: 'manual pause' }),
  })).json();
  assert.equal(ovRes.success, true);
  assert.equal(ovRes.policy.tier, 'BALANCED');

  await fetch(`${base}/policy/override`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'all', mode: 'auto' }),
  });

  // MCP tools/list exposes all 4 tools when policyEngine wired
  const tools = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })).json();
  assert.deepEqual(
    tools.result.tools.map((x) => x.name),
    ['rotator_status', 'rotator_recover', 'rotator_policy', 'rotator_intel_report'],
  );

  // MCP rotator_policy (filtered platform)
  const mcpPolicy = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'rotator_policy', arguments: { platform: 'codex' } },
    }),
  })).json();
  const compact = JSON.parse(mcpPolicy.result.content[0].text);
  assert.ok(compact.platforms.codex);
  assert.equal(compact.platforms.antigravity, undefined);

  // MCP rotator_intel_report
  const mcpReport = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'rotator_intel_report',
        arguments: { provider: 'codex', level: 'L0', confidence: 95, mode: 'cooldown', summary: 'Official wrap-up' },
      },
    }),
  })).json();
  const reportParsed = JSON.parse(mcpReport.result.content[0].text);
  assert.equal(reportParsed.success, true);
  assert.equal(reportParsed.policy.tier, 'BALANCED');
});

test('worker wires all 9 frozen policy.* IPC handlers with isolated DI and cleans up timers on dispose', async () => {
  const storage = makeMemoryStorage();
  const handlers = new Map();
  const scheduled = [];
  const cancelled = [];
  let nextTimerId = 1;

  const orca = {
    storage,
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    panels: {
      handle: (name, fn) => { handlers.set(name, fn); return { dispose() {} }; },
      post: () => {},
    },
    host: { call: async () => ({}) },
    log: () => {},
  };

  const worker = createWorker(orca, {
    run: async (args) => {
      if (args[0] === 'account' && args[1] === 'list') return { accounts: [], activeAccountId: null };
      return {};
    },
    enablePolicyEngine: true,
    enableControlServer: false,
    policySnapshotPath: null,
    policyFetch: async () => ({ ok: true, json: async () => [] }),
    policyExecOrca: async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') return { bots: [{ id: '1', name: 'commander', agent: 'antigravity', paused: false }] };
      if (args[0] === 'bot' && args[1] === 'chats') return { chats: [{ id: 'chat-1', title: 'Home', home: true, lastActivityAt: BASE_NOW }] };
      return { delivered: true };
    },
    now: () => BASE_NOW,
    schedule: (fn, ms) => { const id = nextTimerId++; scheduled.push({ id, ms }); return id; },
    cancel: (id) => { cancelled.push(id); },
    scheduleOnce: () => 0,
    cancelOnce: () => {},
  });

  // Verify all 9 frozen IPC handlers exist
  for (const name of [
    'policy.read',
    'policy.refreshIntel',
    'policy.setConfig',
    'policy.setOverride',
    'policy.reportIntel',
    'policy.listOrcaSessions',
    'policy.wakeAuxNow',
    'policy.testMainPush',
    'policy.clearLogs',
  ]) {
    assert.ok(handlers.has(name), `missing handler ${name}`);
  }

  const snap = await handlers.get('policy.read')();
  for (const field of [
    'tier', 'tierLabel', 'prevTier', 'changedAt', 'updatedAt', 'nextCheckAt',
    'stale', 'slots', 'reasons', 'platforms', 'override', 'intel',
    'config', 'dispatchStats', 'logs', 'controlPort',
  ]) {
    assert.ok(Object.hasOwn(snap, field), `missing PolicyPanelSnapshot field: ${field}`);
  }

  const cfgRes = await handlers.get('policy.setConfig')({ mainBotName: 'commander', auxBotName: 'commander', pollMinutes: 20 });
  assert.equal(cfgRes.success, true);
  assert.equal(cfgRes.snapshot.config.pollMinutes, 20);

  const listRes = await handlers.get('policy.listOrcaSessions')();
  assert.equal(listRes.ok, true);
  assert.equal(listRes.bots[0].name, 'commander');

  assert.equal((await handlers.get('policy.refreshIntel')()).success, true);
  assert.equal((await handlers.get('policy.setOverride')({ platform: 'all', mode: 'cooldown', ttlHours: 1 })).success, true);
  assert.equal((await handlers.get('policy.reportIntel')({ provider: 'codex', level: 'L0', summary: 'test' })).success, true);
  assert.equal((await handlers.get('policy.testMainPush')()).success, true);
  assert.equal((await handlers.get('policy.wakeAuxNow')()).success, true);
  assert.equal((await handlers.get('policy.clearLogs')()).snapshot.logs.length, 0);

  worker.dispose();
  // Every scheduled interval timer must be cancelled on dispose
  for (const t of scheduled) {
    assert.ok(cancelled.includes(t.id), `timer ${t.id} (${t.ms}ms) not cancelled on dispose`);
  }
});
