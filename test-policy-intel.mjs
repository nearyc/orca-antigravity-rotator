import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createCockpitSource } from './src/clients/cockpit-client.mjs';
import {
  classifyIntelEvent,
  computeEstimatedDaysLeft,
  createControlServer,
  createLocalUsageReader,
  createPoolMonitor,
  createResetIntel,
  createSessionDispatcher,
  createWorker,
  DEFAULT_QUOTA_CALIBRATION,
  estimatePoolCapacity,
  evaluatePoolMonitor,
  formatAlertPushBody,
  formatManualOverridePushBody,
  parseCodexResetRecords,
  parseGeminiResetEvents,
  parseSiResetSummary,
  readLocalTokenUsage,
  RECOMMENDATION_SCOPE_NOTE,
  resolveAgyPlanSpec,
  resolveCodexPlanSpec,
  summarizePlatformPool,
} from './src/worker.mjs';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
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
    inApiPool: extra.inApiPool ?? true,
    isApiKeyAccount: extra.isApiKeyAccount ?? false,
    planType: extra.planType ?? null,
    tags: extra.tags ?? [],
    iq: extra.iq ?? null,
    fiveHour: {
      remaining: fiveHour,
      valid: extra.fiveHourValid ?? true,
      resetsAt: extra.fiveHourResetsAt ?? BASE_NOW + 4 * HOUR,
    },
    weekly: {
      remaining: weekly,
      valid: extra.weeklyValid ?? true,
      resetsAt: extra.weeklyResetsAt ?? BASE_NOW + 72 * HOUR,
    },
  };
}

function makeState(accounts, {
  at = BASE_NOW,
  q1 = { gptBlocked: false, status: 'ok' },
  cockpitManaged = false,
  iq = null,
  nextRecoveryAt = at + 2 * HOUR,
} = {}) {
  return {
    checkedAt: at,
    syncedAt: at,
    cockpitManaged,
    q1,
    iq,
    poolSummary: { nextRecoveryAt },
    accounts,
  };
}

function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

test('cockpit-client passes planType when present and omits it when empty', async () => {
  const read = createCockpitSource({
    now: () => BASE_NOW,
    discover: async () => ({}),
    request: async (_server, cmd) => {
      if (cmd.operation === 'list') {
        return [
          { id: 'a', email: 'a@example.test', plan: 'Google AI Pro' },
          { id: 'b', email: 'b@example.test', plan: '   ' },
          { id: 'c', email: 'c@example.test' },
        ];
      }
      return null;
    },
  });
  const res = await read({ activeEmail: 'a@example.test', refresh: false });
  assert.equal(res.accounts[0].planType, 'Google AI Pro');
  assert.equal(Object.hasOwn(res.accounts[1], 'planType'), false);
  assert.equal(Object.hasOwn(res.accounts[2], 'planType'), false);
});

test('usage-estimator resolves plan specs, calculates Codex/AGY remaining capacity, and respects custom calibration', () => {
  // Codex specs
  assert.deepEqual(resolveCodexPlanSpec('plus'), { tierKey: 'plus', label: 'Plus', multiplier: 1, hasFiveHourLimit: true });
  assert.deepEqual(resolveCodexPlanSpec('chatgptplusplan'), { tierKey: 'plus', label: 'Plus', multiplier: 1, hasFiveHourLimit: true });
  assert.deepEqual(resolveCodexPlanSpec('team'), { tierKey: 'plus', label: 'Plus', multiplier: 1, hasFiveHourLimit: true });
  assert.deepEqual(resolveCodexPlanSpec('business'), { tierKey: 'plus', label: 'Plus', multiplier: 1, hasFiveHourLimit: true });
  assert.deepEqual(resolveCodexPlanSpec('pro_100'), { tierKey: 'pro100', label: 'Pro 100', multiplier: 5, hasFiveHourLimit: false });
  assert.deepEqual(resolveCodexPlanSpec('pro 200'), { tierKey: 'pro200', label: 'Pro 200', multiplier: 10, hasFiveHourLimit: false });
  assert.deepEqual(resolveCodexPlanSpec('pro-500'), { tierKey: 'pro500', label: 'Pro 500', multiplier: 25, hasFiveHourLimit: false });
  assert.deepEqual(resolveCodexPlanSpec('business_premium'), { tierKey: 'business_premium', label: 'Business Premium', multiplier: 2, hasFiveHourLimit: false });
  assert.deepEqual(resolveCodexPlanSpec('free'), { tierKey: 'free', label: 'Free', multiplier: 0.2, hasFiveHourLimit: true });

  // AGY specs
  assert.deepEqual(resolveAgyPlanSpec('Google AI Pro'), { tierKey: 'pro', label: 'AI Pro', multiplier: 1 });
  assert.deepEqual(resolveAgyPlanSpec('Google AI Ultra 5x'), { tierKey: 'ultra5x', label: 'Ultra 5×', multiplier: 5 });
  assert.deepEqual(resolveAgyPlanSpec('Ultra 20x'), { tierKey: 'ultra20x', label: 'Ultra 20×', multiplier: 20 });
  assert.deepEqual(resolveAgyPlanSpec('free'), { tierKey: 'free', label: 'Free', multiplier: 0.2 });

  // Codex pool: 1 Plus (capped by 5h), 1 Pro 100 (no 5h cap), 1 Pro 200 (no 5h field)
  const codexCap = estimatePoolCapacity('codex', [
    makeAccount('p1', 0, 80, { planType: 'plus' }),
    makeAccount('pr100', 10, 50, { planType: 'pro_100' }),
    { id: 'pr200', planType: 'pro_200', fiveHour: null, weekly: { remaining: 60, valid: true } },
  ], DEFAULT_QUOTA_CALIBRATION);

  assert.equal(codexCap.model, 'gpt-6.3-astra');
  assert.equal(codexCap.accountCount, 3);
  assert.deepEqual(codexCap.planBreakdown, { plus: 1, pro100: 1, pro200: 1 });
  // Weekly caps: 140M * (1 + 5 + 10) = 2240M
  assert.equal(codexCap.totalWeeklyCapTokens, 2_240_000_000);
  // Remaining weekly: 140M*0.8 + 700M*0.5 + 1400M*0.6 = 112M + 350M + 840M = 1302M
  assert.equal(codexCap.remainingWeeklyTokens, 1_302_000_000);
  // Remaining 5h: Plus 0 + Pro100 350M + Pro200 840M = 1190M
  assert.equal(codexCap.remainingFiveHourTokens, 1_190_000_000);

  // AGY pool with custom calibration (Helium multiplier 2.5x, Pro base 200M)
  const agyCap = estimatePoolCapacity('antigravity', [
    makeAccount('g1', 50, 100, { planType: 'Google AI Pro' }),
    makeAccount('g2', 100, 50, { planType: 'Ultra 5x' }),
    makeAccount('g3', 100, 10, { planType: 'Ultra 20x' }),
  ], {
    agyProWeeklyNeonTokens: 200_000_000,
    agyHeliumMultiplier: 2.5,
    agyFiveHourRatio: 0.34,
  });

  assert.deepEqual(agyCap.models, ['gemini-4-neon', 'gemini-helium']);
  assert.equal(agyCap.heliumMultiplier, 2.5);
  assert.deepEqual(agyCap.planBreakdown, { pro: 1, ultra5x: 1, ultra20x: 1 });
  // Weekly Neon caps: 200M * (1 + 5 + 20) = 5200M
  assert.equal(agyCap.totalWeeklyNeonCapTokens, 5_200_000_000);
  // Remaining weekly Neon: 200M*1.0 + 1000M*0.5 + 4000M*0.1 = 1100M
  assert.equal(agyCap.remainingWeeklyNeonTokens, 1_100_000_000);
  assert.equal(agyCap.remainingWeeklyHeliumTokens, 2_750_000_000);
  // Remaining 5h Neon: g1 min(68M*0.5=34M, 200M)=34M, g2 min(340M, 500M)=340M, g3 min(1360M, 400M)=400M -> 774M
  assert.equal(agyCap.remainingFiveHourNeonTokens, 774_000_000);
  assert.equal(agyCap.remainingFiveHourHeliumTokens, 1_935_000_000);

  // Days left estimation
  assert.equal(computeEstimatedDaysLeft('codex', { remainingWeeklyTokens: 1_400_000_000 }, {
    available: true, todayOauthTokens: 500_000_000, weekOauthTokens: 2_800_000_000,
  }), 2.8);
  assert.equal(computeEstimatedDaysLeft('codex', { remainingWeeklyTokens: 1_400_000_000 }, {
    available: true, todayOauthTokens: 0, weekOauthTokens: 0,
  }), null);
  assert.equal(computeEstimatedDaysLeft('antigravity', { remainingWeeklyNeonTokens: 1_000_000_000 }, {
    available: true, todayNeonTokens: 200_000_000, todayHeliumTokens: 400_000_000, weekNeonTokens: 700_000_000, weekHeliumTokens: 1_400_000_000,
  }, { agyHeliumMultiplier: 2.0 }), 2.5);
});

test('readLocalTokenUsage reads temp Cockpit SQLite fixtures read-only and degrades gracefully when missing', async () => {
  // Missing directory -> available: false without throwing
  const missing = await readLocalTokenUsage({ cockpitDir: join(tmpdir(), 'nonexistent-cockpit-xyz-12345'), now: () => BASE_NOW });
  assert.deepEqual(missing, { codex: { available: false }, antigravity: { available: false } });

  const tmpDir = mkdtempSync(join(tmpdir(), 'cockpit-usage-test-'));
  try {
    // 1. Codex SQLite fixture
    const codexDbPath = join(tmpDir, 'codex_local_access_logs.sqlite');
    const codexDb = new DatabaseSync(codexDbPath);
    codexDb.exec(`
      CREATE TABLE request_usage_v1_buckets (
        account_id TEXT,
        timestamp INTEGER,
        total_tokens INTEGER,
        cached_tokens INTEGER,
        request_count INTEGER,
        failure_count INTEGER
      );
    `);
    const insertCodex = codexDb.prepare(
      'INSERT INTO request_usage_v1_buckets (account_id, timestamp, total_tokens, cached_tokens, request_count, failure_count) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insertCodex.run('oauth_acc_1', BASE_NOW - 2 * HOUR, 600_000, 100_000, 10, 1);
    insertCodex.run('codex_apikey_1', BASE_NOW - HOUR, 150_000, 20_000, 4, 0);
    insertCodex.run('oauth_acc_2', BASE_NOW - 3 * DAY, 1_000_000, 200_000, 20, 2);
    insertCodex.run('oauth_old', BASE_NOW - 10 * DAY, 9_000_000, 0, 99, 0); // Outside 7d window
    codexDb.close();

    // 2. AGY overview JSON + scan-cache-v6 SQLite (12-tuple `t` with dedup + 14-tuple `g` fallback)
    const agyDir = join(tmpDir, 'antigravity_token_usage');
    const cliCacheDir = join(agyDir, 'cli_cache');
    mkdirSync(cliCacheDir, { recursive: true });
    writeFileSync(join(agyDir, 'account-overview-v1-today.json'), JSON.stringify({
      day: localDateKey(BASE_NOW),
      kpi: { exact: { totalTokens: 1_000 } },
    }));
    writeFileSync(join(agyDir, 'account-overview-v1-7d.json'), JSON.stringify({
      kpi: { exact: { totalTokens: 5_000 } },
    }));

    const scan1 = new DatabaseSync(join(agyDir, 'scan-cache-v6-a.sqlite'));
    scan1.exec('CREATE TABLE cache (id TEXT PRIMARY KEY, payload TEXT);');
    const tPayload = {
      strings: ['gemini-4-neon', 'gemini-helium', 'claude-sonnet'],
      t: [
        [BASE_NOW - HOUR, 1, 0, 1, 0, 'sessA', 'msg1', 100, 50, 20, 30, 0],     // 200 neon (today)
        [BASE_NOW - HOUR, 1, 0, 1, 0, 'sessA', 'msg1', 100, 50, 20, 30, 0],     // dup ignored
        [BASE_NOW - HOUR, 2, 0, 2, 0, 'sessA', 'msg2', 300, 100, 0, 0, 0],      // 400 helium (today)
        [BASE_NOW - 2 * DAY, 3, 0, 3, 0, 'sessB', 'msg1', 500, 0, 0, 0, 0],     // 500 other (7d)
      ],
    };
    scan1.prepare('INSERT INTO cache (id, payload) VALUES (?, ?)').run('a', JSON.stringify(tPayload));
    scan1.close();

    const scan2 = new DatabaseSync(join(cliCacheDir, 'scan-cache-v6-g.sqlite'));
    scan2.exec('CREATE TABLE cache (id TEXT PRIMARY KEY, payload TEXT);');
    const gPayload = {
      strings: ['gemini-4-neon-exp', 'gemini-helium-fast'],
      g: [
        [BASE_NOW - 30 * MINUTE, 1, 0, 0, 0, 'sessC', 'msg1', 400, 100, 50, 50, 0, 0, 0], // 600 neon (today)
        [BASE_NOW - 3 * DAY, 0, 2, 0, 0, 'sessD', 'msg1', 700, 200, 0, 0, 0, 0, 0],       // 900 helium (7d)
      ],
    };
    scan2.prepare('INSERT INTO cache (id, payload) VALUES (?, ?)').run('g', JSON.stringify(gPayload));
    scan2.close();

    // Old scan file (>7d mtime) must be ignored
    const oldScanPath = join(agyDir, 'scan-cache-v6-old.sqlite');
    const oldScan = new DatabaseSync(oldScanPath);
    oldScan.exec('CREATE TABLE cache (id TEXT PRIMARY KEY, payload TEXT);');
    oldScan.prepare('INSERT INTO cache (id, payload) VALUES (?, ?)').run('old', JSON.stringify({
      strings: ['gemini-4-neon'],
      t: [[BASE_NOW - HOUR, 1, 0, 1, 0, 'oldS', 'oldM', 999_999, 0, 0, 0, 0]],
    }));
    oldScan.close();
    const oldTime = new Date(BASE_NOW - 10 * DAY);
    utimesSync(oldScanPath, oldTime, oldTime);

    const reader = createLocalUsageReader({ cockpitDir: tmpDir, now: () => BASE_NOW, cacheTtlMs: 60_000 });
    const usage = await reader.read();

    assert.equal(usage.codex.available, true);
    assert.equal(usage.codex.source, 'cockpit_codex_logs');
    assert.equal(usage.codex.todayOauthTokens, 600_000);
    assert.equal(usage.codex.todayApiKeyTokens, 150_000);
    assert.equal(usage.codex.todayTotalTokens, 750_000);
    assert.equal(usage.codex.todayRequests, 14);
    assert.equal(usage.codex.todayFailures, 1);
    assert.equal(usage.codex.weekOauthTokens, 1_600_000);
    assert.equal(usage.codex.weekApiKeyTokens, 150_000);
    assert.equal(usage.codex.weekTotalTokens, 1_750_000);
    assert.equal(usage.codex.avgDailyTokens, 250_000);

    // AGY: scan today = 200+400+600 = 1200 (> overviewToday 1000) -> use 1200
    //      scan 7d = 1200+500+900 = 2600 (< overviewWeek 5000) -> keep overview 5000
    assert.equal(usage.antigravity.available, true);
    assert.equal(usage.antigravity.source, 'cockpit_agy_usage');
    assert.equal(usage.antigravity.todayNeonTokens, 800);
    assert.equal(usage.antigravity.todayHeliumTokens, 400);
    assert.equal(usage.antigravity.todayOtherTokens, 0);
    assert.equal(usage.antigravity.todayTotalTokens, 1_200);
    assert.equal(usage.antigravity.weekNeonTokens, 800);
    assert.equal(usage.antigravity.weekHeliumTokens, 1_300);
    assert.equal(usage.antigravity.weekTotalTokens, 5_000);
    assert.equal(usage.antigravity.avgDailyTokens, Math.round(5_000 / 7));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('reset-intel dedupes codex-reset-cn 【本站注】 and note overlap, caps summary at 160, and keeps L0/L2/L3 + local_jump', async () => {
  const longBody = '官方刚刚发布了额度恢复说明，请各位开发者留意窗口生效时间与剩余次数，'.repeat(8);
  const parsed = parseCodexResetRecords([
    {
      id: 'dup-1',
      type: 'note',
      title: 'Tibo 最新说明',
      note: 'Tibo 暗示今晚可能再次重置额度',
      url: 'https://x.com/tibo/status/99',
      createdAt: new Date(BASE_NOW - HOUR).toISOString(),
      posts: [
        { textZh: 'Tibo 暗示今晚可能再次重置额度。【本站注】Tibo 暗示今晚可能再次重置额度' },
      ],
    },
    {
      id: 'long-1',
      type: 'note',
      title: '超长公告',
      note: '',
      url: 'https://x.com/tibo/status/100',
      createdAt: new Date(BASE_NOW - 2 * HOUR).toISOString(),
      posts: [{ textZh: `${longBody}【本站注】重复尾注内容` }],
    },
  ]);

  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].summary.includes('【本站注】'), false);
  // Deduped: phrase should appear once, not twice
  assert.equal(parsed[0].summary.split('Tibo 暗示今晚可能再次重置额度').length - 1, 1);
  assert.ok(parsed[1].summary.length <= 160);
  assert.equal(parsed[1].summary.includes('【本站注】'), false);

  // Also test geminireset + si-reset + fallback URL
  assert.equal(parseGeminiResetEvents({ events: [{ iso: new Date(BASE_NOW - HOUR).toISOString(), kind: 'promise', title: 'Reset soon' }] }).length, 1);
  assert.equal(parseSiResetSummary({ providers: { codex: { avgIntervalDays: 3.1, lastResetAt: BASE_NOW - HOUR } } }).averages.codex, 3.1);
  assert.equal(classifyIntelEvent({ source: 'codex-reset-cn', kind: 'note', at: BASE_NOW - HOUR, title: 'last one for a bit' }, { now: BASE_NOW }).level, 'L0');

  let calledFallback = false;
  let at = BASE_NOW;
  const storage = makeMemoryStorage();
  const intel = createResetIntel({
    storage,
    now: () => at,
    fetchFn: async (url) => {
      if (url.includes('codex-reset.com.cn')) return { ok: true, json: async () => parsed };
      if (url.includes('geminireset.net')) throw new Error('primary down');
      if (url.includes('gemini-resets.com')) {
        calledFallback = true;
        return { ok: true, json: async () => ({ events: [{ id: 'g1', iso: new Date(at - HOUR).toISOString(), kind: 'reset', title: 'Wave', quote: 'upcoming wave tonight' }] }) };
      }
      return { ok: true, json: async () => ({ providers: {} }) };
    },
  });
  const ref = await intel.refresh();
  assert.equal(ref.success, true);
  assert.equal(calledFallback, true);
  assert.equal('setOverride' in intel, false);

  // Local jump detection triggers L3 100
  intel.detectLocalPoolJump('codex', [
    makeAccount('a1', 50, 40, { weeklyResetsAt: at + 40 * HOUR }),
    makeAccount('a2', 50, 50, { weeklyResetsAt: at + 40 * HOUR }),
  ], at);
  at += 5 * MINUTE;
  const jump = intel.detectLocalPoolJump('codex', [
    makeAccount('a1', 100, 98, { weeklyResetsAt: at + 168 * HOUR }),
    makeAccount('a2', 100, 96, { weeklyResetsAt: at + 168 * HOUR }),
  ], at);
  assert.equal(jump?.level, 'L3');
  assert.equal(jump?.confidence, 100);
});

test('pool-monitor outputs pure objective snapshot without hardcoded slots, backfills nextRecoveryAt, and sends fluctuation alerts', async () => {
  // Verify pure summary filters out bad/api-key/out-of-pool accounts and backfills nextRecoveryAt in managed mode
  const codexPool = summarizePlatformPool('codex', makeState([
    makeAccount('ok1', 0, 80, { planType: 'plus', fiveHourResetsAt: BASE_NOW + 90 * MINUTE }),
    makeAccount('ok2', 0, 88, { planType: 'plus', fiveHourResetsAt: BASE_NOW + 30 * MINUTE }),
    makeAccount('out', 100, 100, { inApiPool: false }),
    makeAccount('api1', 100, 100, { isApiKeyAccount: true }),
    makeAccount('quar1', 100, 100, { tags: ['隔离3天'] }),
  ], { cockpitManaged: true, nextRecoveryAt: null, q1: { gptBlocked: false, status: 'healthy', lastCheckedAt: BASE_NOW, routingStatus: { linked: true } } }), BASE_NOW);

  assert.equal(codexPool.managedMode, true);
  assert.equal(codexPool.usableCount, 2);
  assert.equal(codexPool.eligibleCount, 3);
  assert.equal(codexPool.quarantinedCount, 1);
  assert.equal(codexPool.avgFiveHour, 0);
  assert.equal(codexPool.avgWeekly, 84);
  assert.equal(codexPool.nextRecoveryAt, BASE_NOW + 30 * MINUTE);
  assert.equal(codexPool.q1.status, 'ok');
  assert.equal(codexPool.q1.linked, true);
  assert.equal(codexPool.q1.summary, '正常');

  // Verify pure evaluation has zero hardcoded slots / tier / override fields
  const evalRes = evaluatePoolMonitor({
    codexState: makeState([makeAccount('c1', 0, 84, { planType: 'plus' })]),
    antigravityState: makeState([makeAccount('g1', 66, 73, { planType: 'Google AI Pro' })]),
    intel: { codex: { level: 'L0', mode: 'cooldown', confidence: 90, summary: 'wrap up' } },
    now: BASE_NOW,
  });
  assert.equal('slots' in evalRes, false);
  assert.equal('tier' in evalRes, false);
  assert.equal('override' in evalRes, false);
  assert.equal(evalRes.health, 'degraded');
  assert.equal(evalRes.healthLabel, '低水位/受限');
  assert.ok(evalRes.highlights.some((h) => h.includes('Astra')));
  assert.ok(evalRes.highlights.some((h) => h.includes('Neon')));

  // Verify alert dispatch on transitions + recommendation blackboard & manual override push bypass
  let at = BASE_NOW;
  const sends = [];
  const storage = makeMemoryStorage();
  let codex5h = 60;
  let q1Blocked = false;

  const execOrca = async (args) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const subject = args[args.indexOf('--subject') + 1];
      const bodyFile = args[args.indexOf('--body-file') + 1];
      const body = readFileSync(bodyFile, 'utf8');
      sends.push({ subject, body });
      return { delivered: true };
    }
    return {};
  };

  let monitorRef = null;
  const dispatcher = createSessionDispatcher({
    storage,
    execOrca,
    now: () => at,
    getConfig: () => monitorRef?.getConfig?.() ?? {},
  });
  const intel = createResetIntel({ storage, now: () => at });
  monitorRef = createPoolMonitor({
    storage,
    antigravity: { read: async () => makeState([makeAccount('g1', 70, 80, { planType: 'Google AI Pro' })], { at }) },
    codex: { read: async () => makeState([makeAccount('c1', codex5h, 84, { planType: 'plus' })], { at, q1: { gptBlocked: q1Blocked, status: q1Blocked ? 'blocked' : 'healthy', lastCheckedAt: at } }) },
    intel,
    dispatcher,
    snapshotPath: null,
    now: () => at,
  });

  await monitorRef.setConfig({ mainBotName: 'leader', mainChatId: 'chat-main', pushEnabled: false });
  // First evaluate captures baseline (no alert spam)
  await monitorRef.evaluate({ allowDispatch: true });
  assert.equal(sends.length, 0);

  // Manual recommendation override MUST bypass pushEnabled: false and push immediately!
  const manualRes = await monitorRef.setRecommendation({
    astra: 2,
    helium: 4,
    neon: 1,
    webNeon: 2,
    reason: '主人手动提速',
    source: 'manual',
    updatedBy: '主人',
  });
  assert.equal(manualRes.success, true);
  assert.equal(manualRes.pushedToMain, true);
  assert.equal(manualRes.pushError, null);
  assert.equal(manualRes.recommendation.scopeNote, RECOMMENDATION_SCOPE_NOTE);
  assert.equal(manualRes.snapshot.recommendationHistory.length, 1);
  assert.equal(manualRes.snapshot.recommendationHistory[0].source, 'manual');
  assert.equal(manualRes.snapshot.recommendationHistory[0].pushedToMain, true);
  assert.equal(sends.length, 1);
  assert.match(sends[0].subject, /\[号池推荐手动覆盖\] Astra 2 \/ Helium 4 \/ Neon 1 \/ Web 2/);
  assert.match(sends[0].body, /Astra —→2 · Helium —→4 · Neon —→1 · Web —→2/);
  assert.match(sends[0].body, /囊括 Bot 与 worker/);

  // Validation rejects out-of-range / float / empty payloads
  assert.equal((await monitorRef.setRecommendation({ astra: 21, reason: 'bad' })).success, false);
  assert.equal((await monitorRef.setRecommendation({ helium: 1.5, reason: 'bad' })).success, false);
  assert.equal((await monitorRef.setRecommendation({ reason: 'empty' })).success, false);

  // Clear all 4 via null is accepted and logged
  const clearRes = await monitorRef.setRecommendation({ astra: null, helium: null, neon: null, webNeon: null, reason: '清空软推荐', source: 'main_session' });
  assert.equal(clearRes.success, true);
  assert.equal(clearRes.pushedToMain, false);
  assert.equal(clearRes.snapshot.recommendationHistory.length, 2);
  assert.equal(clearRes.snapshot.recommendation.astra, null);

  // Unbound main bot still persists recommendation & history with pushedToMain: false
  await monitorRef.setConfig({ mainBotName: '', pushEnabled: true });
  const unboundRes = await monitorRef.setRecommendation({ astra: 1, helium: 2, neon: 0, webNeon: 1, reason: '未绑定测试', source: 'manual' });
  assert.equal(unboundRes.success, true);
  assert.equal(unboundRes.pushedToMain, false);
  assert.ok(unboundRes.pushError);
  assert.equal(unboundRes.snapshot.recommendationHistory.length, 3);

  // Re-bind and enable push -> fluctuation events fire! (allow up to 5 pushes/day for all 4 transitions)
  await monitorRef.setConfig({ mainBotName: 'leader', mainChatId: 'chat-main', pushEnabled: true, maxDailyPushes: 5 });
  at += 5 * MINUTE;
  codex5h = 0;
  q1Blocked = true;
  await monitorRef.evaluate({ allowDispatch: true });
  assert.ok(sends.some((s) => s.subject.includes('Codex 5h 均余降至 0%')));
  assert.ok(sends.some((s) => s.subject.includes('q1 降智已熔断')));

  at += 10 * MINUTE;
  codex5h = 50;
  q1Blocked = false;
  await monitorRef.evaluate({ allowDispatch: true });
  assert.ok(sends.some((s) => s.subject.includes('Codex 5h 均余恢复至 50%')));
  assert.ok(sends.some((s) => s.subject.includes('q1 恢复正常')));
});

test('session-dispatcher sorts chats (Home first, then lastActivityAt desc), sorts bots by latest activity, caches 60s, and enforces alert cooldown/cap', async () => {
  let at = BASE_NOW;
  let botListCalls = 0;
  const tempPaths = [];
  let shouldFail = false;

  const execOrca = async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      botListCalls += 1;
      return {
        bots: [
          { id: 'b-old', name: 'quiet-bot', agent: 'codex', paused: false },
          { id: 'b-new', name: 'busy-bot', agent: 'antigravity', paused: false },
        ],
      };
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      const bot = args[3];
      if (bot === 'quiet-bot') {
        return { chats: [{ id: 'q-home', title: 'Home', home: true, lastActivityAt: at - 5 * HOUR, closed: false }] };
      }
      return {
        chats: [
          { id: 'b-older', title: 'Older', home: false, lastActivityAt: at - 2 * HOUR, closed: false },
          { id: 'b-home', title: 'Home', home: true, lastActivityAt: at - 3 * HOUR, closed: false },
          { id: 'b-newest', title: 'Newest', home: false, lastActivityAt: at - 1 * MINUTE, closed: false },
          { id: 'b-closed', title: 'Closed', home: false, lastActivityAt: at, closed: true },
        ],
      };
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const bodyFile = args[args.indexOf('--body-file') + 1];
      tempPaths.push(bodyFile);
      if (shouldFail) throw new Error('send failed');
      return { delivered: true };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };

  const dispatcher = createSessionDispatcher({
    storage: makeMemoryStorage(),
    execOrca,
    now: () => at,
    getConfig: () => ({
      pushEnabled: true,
      mainBotName: 'busy-bot',
      mainChatId: 'b-home',
      pushCooldownMinutes: 45,
      maxDailyPushes: 2,
    }),
  });

  const list1 = await dispatcher.listOrcaBotsAndChats();
  assert.equal(botListCalls, 1);
  assert.equal(list1.bots[0].name, 'busy-bot');
  assert.equal(list1.bots[1].name, 'quiet-bot');
  assert.deepEqual(list1.bots[0].chats.map((c) => c.id), ['b-home', 'b-newest', 'b-older']);

  // Cached within 60s
  at += 30_000;
  await dispatcher.listOrcaBotsAndChats();
  assert.equal(botListCalls, 1);

  // force bypasses cache
  await dispatcher.listOrcaBotsAndChats({ force: true });
  assert.equal(botListCalls, 2);

  // 3-line format helpers
  const alertBody = formatAlertPushBody({ headline: 'Codex 5h 均余降至 0% · q1 正常', factsLine: 'Codex 剩 18.8亿 Astra（5h 0亿）' });
  assert.equal(alertBody.split('\n').length, 3);
  assert.match(alertBody, /rotator_monitor/);

  const overrideBody = formatManualOverridePushBody({
    prev: { astra: 1, helium: 2, neon: 1, webNeon: 0 },
    next: { astra: 2, helium: 4, neon: 1, webNeon: 1 },
    reason: '加速',
    updatedBy: '主人',
  });
  assert.equal(overrideBody.split('\n').length, 4);

  // Alert cooldown + daily cap + critical bypass once
  assert.equal((await dispatcher.pushAlertToMainSession({ eventKey: 'e1', severity: 'info', headline: 'h1', factsLine: 'f1' })).sent, true);
  at += 10 * MINUTE;
  assert.equal((await dispatcher.pushAlertToMainSession({ eventKey: 'e1', severity: 'info', headline: 'h1b', factsLine: 'f1' })).skipped, 'cooldown');
  assert.equal((await dispatcher.pushAlertToMainSession({ eventKey: 'e2', severity: 'info', headline: 'h2', factsLine: 'f2' })).sent, true);
  at += 10 * MINUTE;
  assert.equal((await dispatcher.pushAlertToMainSession({ eventKey: 'e3', severity: 'info', headline: 'h3', factsLine: 'f3' })).skipped, 'daily_cap');
  assert.equal((await dispatcher.pushAlertToMainSession({ eventKey: 'codex_exhausted', severity: 'critical', headline: 'crit', factsLine: 'fc' })).sent, true);
  at += 50 * MINUTE;
  assert.equal((await dispatcher.pushAlertToMainSession({ eventKey: 'codex_exhausted', severity: 'critical', headline: 'crit2', factsLine: 'fc' })).skipped, 'daily_cap');

  // Manual override still bypasses daily cap!
  assert.equal((await dispatcher.pushManualOverrideToMainSession({ prev: {}, next: { astra: 3 }, reason: 'force', updatedBy: '主人' })).sent, true);

  // Temp files cleaned up even when execOrca fails
  shouldFail = true;
  assert.equal((await dispatcher.pushManualOverrideToMainSession({ prev: {}, next: { astra: 1 }, reason: 'fail' })).sent, false);
  for (const p of tempPaths) assert.equal(existsSync(p), false);
});

test('control-server exposes /monitor, /policy, /recommendation and MCP rotator_monitor / rotator_policy / rotator_set_recommendation / rotator_intel_report', async (t) => {
  const storage = makeMemoryStorage();
  const sends = [];
  const dispatcher = createSessionDispatcher({
    storage,
    now: () => BASE_NOW,
    getConfig: () => ({ mainBotName: 'leader', mainChatId: 'chat-1', pushEnabled: false }),
    execOrca: async (args) => {
      if (args[0] === 'orchestration' && args[1] === 'send') {
        sends.push(args[args.indexOf('--subject') + 1]);
        return { delivered: true };
      }
      return {};
    },
  });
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
  const policyEngine = createPoolMonitor({
    storage,
    antigravity: { read: async () => makeState([makeAccount('g1', 66, 73, { planType: 'Google AI Pro' })]) },
    codex: { read: async () => makeState([makeAccount('c1', 55, 80, { planType: 'plus' })]) },
    intel,
    dispatcher,
    snapshotPath: null,
    now: () => BASE_NOW,
  });
  await policyEngine.evaluate({ allowDispatch: false });

  const stubCtrl = { read: async () => ({ platform: 'codex', accounts: [], poolSummary: {} }) };
  const srv = createControlServer({ antigravity: stubCtrl, codex: stubCtrl, policyEngine, preferredPort: 0 });
  const started = await srv.start();
  t.after(() => srv.stop());
  const base = `http://127.0.0.1:${started.port}`;

  // Origin guard applies to /monitor, /policy, /recommendation
  assert.equal((await fetch(`${base}/monitor`, { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(`${base}/recommendation`, { method: 'POST', headers: { Origin: 'https://evil.example' }, body: '{}' })).status, 403);

  // GET /monitor and GET /policy return identical compact objective JSON (no logs/tier/slots)
  const m1 = await (await fetch(`${base}/monitor`)).json();
  const p1 = await (await fetch(`${base}/policy`)).json();
  assert.deepEqual(m1, p1);
  assert.equal(m1.health, 'healthy');
  assert.equal(m1.logs, undefined);
  assert.equal(m1.slots, undefined);
  assert.equal(m1.recommendation.source, 'unset');
  assert.equal((await fetch(`${base}/monitor?platform=bad`)).status, 400);

  // MCP tools/list exposes all 6 tools
  const tools = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  })).json();
  assert.deepEqual(
    tools.result.tools.map((x) => x.name),
    ['rotator_status', 'rotator_recover', 'rotator_monitor', 'rotator_policy', 'rotator_set_recommendation', 'rotator_intel_report'],
  );

  // MCP rotator_set_recommendation writes blackboard & history (no push for main_session)
  const setRecMcp = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'rotator_set_recommendation',
        arguments: { astra: 2, helium: 3, neon: 1, webNeon: 1, reason: '双池均衡', updatedBy: '带头大哥 neon' },
      },
    }),
  })).json();
  const setRecParsed = JSON.parse(setRecMcp.result.content[0].text);
  assert.equal(setRecParsed.success, true);
  assert.equal(setRecParsed.pushedToMain, false);
  assert.equal(setRecParsed.recommendation.astra, 2);
  assert.equal(sends.length, 0);

  // POST /recommendation with source: 'manual' pushes directly despite pushEnabled: false
  const postRec = await (await fetch(`${base}/recommendation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ astra: 3, helium: 5, neon: 2, webNeon: 2, reason: '冲刺阶段', source: 'manual', updatedBy: '主人' }),
  })).json();
  assert.equal(postRec.success, true);
  assert.equal(postRec.pushedToMain, true);
  assert.equal(sends.length, 1);

  // Add 5 more updates to verify compact MCP rotator_monitor caps recommendationHistory at 5
  for (let i = 0; i < 5; i++) {
    await fetch(`${base}/recommendation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ astra: i, reason: `step ${i}` }),
    });
  }
  const mcpMonitor = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'rotator_monitor', arguments: { platform: 'codex' } },
    }),
  })).json();
  const compact = JSON.parse(mcpMonitor.result.content[0].text);
  assert.ok(compact.platforms.codex);
  assert.equal(compact.platforms.antigravity, undefined);
  assert.equal(compact.recommendationHistory.length, 5);
  assert.equal(compact.recommendation.astra, 4);

  // MCP rotator_intel_report updates monitor health
  const mcpReport = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'rotator_intel_report',
        arguments: { provider: 'codex', level: 'L3', confidence: 95, mode: 'sprint', summary: 'Official reset wave' },
      },
    }),
  })).json();
  const reportParsed = JSON.parse(mcpReport.result.content[0].text);
  assert.equal(reportParsed.success, true);
  assert.equal(reportParsed.policy.health, 'attention');
});

test('worker wires all monitor IPC handlers with isolated cockpitUsageDir DI and cleans up timers', async () => {
  const storage = makeMemoryStorage();
  const handlers = new Map();
  const scheduled = [];
  const cancelled = [];
  let nextTimerId = 1;
  let botListCalls = 0;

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
    cockpitUsageDir: null,
    policyFetch: async () => ({ ok: true, json: async () => [] }),
    policyExecOrca: async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        botListCalls += 1;
        return { bots: [{ id: '1', name: 'commander', agent: 'antigravity', paused: false }] };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { chats: [{ id: 'chat-1', title: 'Home', home: true, lastActivityAt: BASE_NOW }] };
      }
      return { delivered: true };
    },
    now: () => BASE_NOW,
    schedule: (fn, ms) => { const id = nextTimerId++; scheduled.push({ id, ms }); return id; },
    cancel: (id) => { cancelled.push(id); },
    scheduleOnce: () => 0,
    cancelOnce: () => {},
  });

  for (const name of [
    'policy.read',
    'policy.refreshAll',
    'policy.refreshIntel',
    'policy.setConfig',
    'policy.setRecommendation',
    'policy.reportIntel',
    'policy.listOrcaSessions',
    'policy.wakeAuxNow',
    'policy.testMainPush',
    'policy.clearLogs',
  ]) {
    assert.ok(handlers.has(name), `missing handler ${name}`);
  }
  assert.equal(handlers.has('policy.setOverride'), false);

  const snap = await handlers.get('policy.read')();
  for (const field of [
    'updatedAt', 'nextCheckAt', 'stale', 'health', 'healthLabel', 'highlights',
    'platforms', 'recommendation', 'recommendationHistory', 'intel',
    'config', 'dispatchStats', 'logs', 'controlPort',
  ]) {
    assert.ok(Object.hasOwn(snap, field), `missing MonitorSnapshot field: ${field}`);
  }
  assert.equal('slots' in snap, false);
  assert.equal('tier' in snap, false);

  const cfgRes = await handlers.get('policy.setConfig')({ mainBotName: 'commander', auxBotName: 'commander', intelPollMinutes: 20 });
  assert.equal(cfgRes.success, true);
  assert.equal(cfgRes.snapshot.config.intelPollMinutes, 20);

  // listOrcaSessions caches and refreshes on { refresh: true }
  await handlers.get('policy.listOrcaSessions')();
  await handlers.get('policy.listOrcaSessions')();
  assert.equal(botListCalls, 1);
  await handlers.get('policy.listOrcaSessions')({ refresh: true });
  assert.equal(botListCalls, 2);

  assert.equal((await handlers.get('policy.refreshAll')()).success, true);
  assert.equal((await handlers.get('policy.refreshIntel')()).success, true);
  const recRes = await handlers.get('policy.setRecommendation')({ astra: 2, helium: 4, neon: 1, webNeon: 1, source: 'manual', reason: 'test' });
  assert.equal(recRes.success, true);
  assert.equal(recRes.pushedToMain, true);
  assert.equal((await handlers.get('policy.reportIntel')({ provider: 'codex', level: 'L0', summary: 'test' })).success, true);
  assert.equal(handlers.has('policy.clearAuxIntel'), true);
  assert.equal((await handlers.get('policy.clearAuxIntel')({ platform: 'codex' })).success, true);
  assert.equal((await handlers.get('policy.testMainPush')()).success, true);
  assert.equal((await handlers.get('policy.wakeAuxNow')()).success, true);
  assert.equal((await handlers.get('policy.clearLogs')()).snapshot.logs.length, 0);

  worker.dispose();
  for (const t of scheduled) {
    assert.ok(cancelled.includes(t.id), `timer ${t.id} (${t.ms}ms) not cancelled on dispose`);
  }
});

test('aux wake feeds latest 3-source baseline with local time, newer primary supersedes stale aux, and clearAuxReport restores primary', async () => {
  const storage = makeMemoryStorage();
  let clock = Date.parse('2026-12-30T07:00:00Z');
  const codexPrimaryAt = Date.parse('2026-12-30T01:43:00Z');

  const intel = createResetIntel({
    storage,
    now: () => clock,
    fetchFn: async (url) => {
      if (url.includes('codex-reset.com.cn')) {
        return {
          ok: true,
          status: 200,
          json: async () => [{
            id: 'auto-1',
            type: 'reset',
            createdAt: new Date(codexPrimaryAt).toISOString(),
            title: 'Codex 重置预告',
            note: 'Last one for a bit.',
            url: 'https://x.com/thsottiaux/status/1',
          }],
        };
      }
      return { ok: true, status: 200, json: async () => ({ events: [], providers: {} }) };
    },
  });
  await intel.refresh();
  const baseline = intel.getRecentBaselineEvents(3);
  assert.equal(baseline.length, 1);
  assert.equal(baseline[0].level, 'L0');

  // 1) Aux report citing an OLDER post (12-29) must NOT override newer 12-30 primary event
  await intel.reportIntel({
    provider: 'codex',
    level: 'L2',
    confidence: 85,
    mode: 'soft_sprint',
    basedOnEventAt: '2026-12-29T01:00:00Z',
    summary: 'Stale 12-29 rumor',
  });
  const afterStaleAux = intel.getEffectiveIntelForPlatform('codex', clock);
  assert.equal(afterStaleAux.level, 'L0');
  assert.equal(afterStaleAux.judgedBy, 'rule');

  // 2) Aux report citing the current post overrides cleanly, and clearAuxReport restores primary
  await intel.reportIntel({
    provider: 'codex',
    level: 'L2',
    confidence: 80,
    mode: 'soft_sprint',
    basedOnEventAt: new Date(codexPrimaryAt).toISOString(),
    summary: 'Fresh aux check',
  });
  assert.equal(intel.getEffectiveIntelForPlatform('codex', clock).judgedBy, 'aux');
  const cleared = await intel.clearAuxReport('codex');
  assert.equal(cleared.success, true);
  assert.equal(intel.getEffectiveIntelForPlatform('codex', clock).judgedBy, 'rule');
  assert.equal(intel.getEffectiveIntelForPlatform('codex', clock).level, 'L0');

  // 3) Wake aux body carries local timestamp + 3-source baseline even with empty pending events
  const capturedBodies = [];
  const disp = createSessionDispatcher({
    storage: makeMemoryStorage(),
    now: () => clock,
    getConfig: () => ({ auxBotName: '外交官 helium', auxChatId: 'chat_1', auxAutoWake: true }),
    execOrca: async (args) => {
      const idx = args.indexOf('--body-file');
      if (idx >= 0) capturedBodies.push(readFileSync(args[idx + 1], 'utf8'));
      return { messageId: 'msg_aux' };
    },
  });
  const wakeRes = await disp.wakeAuxSession({
    events: [],
    baselineEvents: baseline,
    reason: '手动派发辅会话情报研判',
    controlPort: 18472,
    manual: true,
  });
  assert.equal(wakeRes.sent, true);
  assert.match(capturedBodies[0], /当前本地时间：/);
  assert.match(capturedBodies[0], /当前三源最新一手底稿/);
  assert.match(capturedBodies[0], /codex-reset-cn:auto-1/);
  assert.match(capturedBodies[0], /basedOnEventAt/);

  // 4) Antigravity summary exposes Neon-equivalent daily & weekly usage
  const agySummary = summarizePlatformPool('antigravity', {
    checkedAt: clock,
    accounts: [{ id: 'a1', valid: true, fiveHour: { remaining: 80, valid: true }, weekly: { remaining: 80, valid: true } }],
  }, clock, 10 * MINUTE, {
    calibration: { agyHeliumMultiplier: 2.0 },
    usage: {
      available: true,
      todayTotalTokens: 740_000_000,
      todayNeonTokens: 360_000_000,
      todayHeliumTokens: 380_000_000,
      weekTotalTokens: 5_000_000_000,
      weekNeonTokens: 2_000_000_000,
      weekHeliumTokens: 3_000_000_000,
    },
  });
  assert.equal(agySummary.usage.todayNeonEquivalentTokens, 550_000_000);
  assert.equal(agySummary.usage.weekNeonEquivalentTokens, 3_500_000_000);
});
