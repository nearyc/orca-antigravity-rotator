import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MCP_TOOLS } from './src/core/control-server.mjs';
import {
  buildLiveSessionsCompactSummary,
  createLiveSessionsMonitor,
  focusSessionTarget,
  LIVE_SESSIONS_CACHE_TTL_MS,
} from './src/core/live-sessions.mjs';
import {
  compileRegistryPattern,
  createModelRegistryStore,
  DEFAULT_MODEL_REGISTRY,
  mergeModelRegistry,
  MODEL_REGISTRY_STORAGE_KEY,
  resolveModelFromRegistry,
  sanitizeModelRegistryOverrides,
} from './src/core/model-registry.mjs';
import { createPoolMonitor } from './src/core/concurrency-policy.mjs';
import { defaultResolveAgySubModel, mapAgentToModelInfo } from './src/core/session-dispatcher.mjs';
import { readLocalTokenUsage } from './src/core/usage-estimator.mjs';

const NOW = Date.parse('2026-12-31T16:00:00+08:00');
const MINUTE = 60_000;

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    get: async (k) => (map.has(k) ? structuredClone(map.get(k)) : undefined),
    set: async (k, v) => { map.set(k, structuredClone(v)); },
    raw: map,
  };
}

function encodeVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function pbVarint(fieldNum, val) {
  return Buffer.concat([encodeVarint((fieldNum << 3) | 0), encodeVarint(val)]);
}

function pbBytes(fieldNum, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  return Buffer.concat([encodeVarint((fieldNum << 3) | 2), encodeVarint(buf.length), buf]);
}

function pbString(fieldNum, str) {
  return pbBytes(fieldNum, Buffer.from(str, 'utf8'));
}

function buildStepMetadata(tsMs) {
  const sec = Math.floor(tsMs / 1000);
  const nanos = (tsMs % 1000) * 1_000_000;
  return pbBytes(1, Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]));
}

function buildGenMetadata({ stepIdx = 1, input = 100, output = 50, model = 'gemini-4-neon', requestId = 'r1' } = {}) {
  const usageMsg = Buffer.concat([pbVarint(2, input), pbVarint(10, output)]);
  const kv = pbBytes(20, Buffer.concat([pbString(1, 'request_id'), pbString(2, requestId)]));
  const f1 = Buffer.concat([pbBytes(4, usageMsg), pbString(19, model), kv]);
  return Buffer.concat([pbBytes(1, f1), pbBytes(2, encodeVarint(stepIdx))]);
}

test('model-registry: default loading, override merge, Fail-Closed validation, dynamic fallback, discover cache, and reset', async () => {
  // ① Default registry integrity
  assert.equal(DEFAULT_MODEL_REGISTRY.platforms.codex.displayName, 'Codex');
  assert.equal(DEFAULT_MODEL_REGISTRY.platforms.antigravity.displayName, 'Antigravity');
  assert.ok(DEFAULT_MODEL_REGISTRY.models.some((m) => m.id === 'astra'));
  assert.ok(DEFAULT_MODEL_REGISTRY.models.some((m) => m.id === 'helium'));
  assert.ok(DEFAULT_MODEL_REGISTRY.models.some((m) => m.id === 'neon'));

  // ② Fail-Closed validation rejects bad regex, ReDoS nested quantifiers, unknown keys, duplicates, and bad weights
  assert.equal(compileRegistryPattern('/(unclosed/'), null);
  assert.equal(compileRegistryPattern('/(a+)+$/'), null);
  assert.equal(sanitizeModelRegistryOverrides({ bogus: 1 }).ok, false);
  assert.equal(sanitizeModelRegistryOverrides({ models: [{ id: 'bad', matchPatterns: ['/(unclosed/'] }] }).ok, false);
  assert.equal(sanitizeModelRegistryOverrides({ models: [{ id: 'bad', matchPatterns: ['/(a+)+$/'] }] }).ok, false);
  assert.equal(sanitizeModelRegistryOverrides({ models: [{ id: 'dup', label: 'A' }, { id: 'dup', label: 'B' }] }).ok, false);
  assert.equal(sanitizeModelRegistryOverrides({ models: [{ id: 'w', label: 'W', costWeight: 999 }] }).ok, false);
  assert.equal(sanitizeModelRegistryOverrides({ models: [{ id: '../evil', label: 'E' }] }).ok, false);

  // ③ Merge override updates platform subtitle & adds new model family
  const merged = mergeModelRegistry({
    platforms: { codex: { subtitle: 'NextGen Codex' } },
    models: [{
      id: 'carbon',
      pool: 'antigravity',
      label: 'Carbon',
      agentIds: ['antigravity'],
      matchPatterns: ['*carbon*'],
      costWeight: 0.25,
      slotWeight: 1,
    }],
  });
  assert.equal(merged.hasOverrides, true);
  assert.equal(merged.platforms.codex.subtitle, 'NextGen Codex');
  assert.equal(resolveModelFromRegistry(merged, { agent: 'antigravity', modelId: 'gemini-4-carbon' })?.id, 'carbon');
  assert.equal(resolveModelFromRegistry(merged, { agent: 'antigravity', modelId: 'gemini-4-carbon' })?.costWeight, 0.25);

  // ④ Unregistered model ID and unknown agent preserve dynamic IDs/labels (never silently swallowed)
  const dynModel = resolveModelFromRegistry(DEFAULT_MODEL_REGISTRY, { agent: 'antigravity', modelId: 'gemini-9-nova' });
  assert.equal(dynModel?.matched, false);
  assert.equal(dynModel?.id, 'gemini-9-nova');
  assert.equal(dynModel?.pool, 'antigravity');
  const dynAgent = resolveModelFromRegistry(DEFAULT_MODEL_REGISTRY, { agent: 'zephyr-bot' });
  assert.equal(dynAgent?.matched, false);
  assert.equal(dynAgent?.id, 'zephyr-bot');
  assert.equal(dynAgent?.label, 'zephyr-bot');
  assert.equal(dynAgent?.pool, 'external');
  // Backward compatibility: claude -> external, 2-arg mapAgentToModelInfo
  assert.deepEqual(mapAgentToModelInfo('claude'), { modelFamily: 'external', pool: 'external', label: '外部 API', equivalentSlots: 0 });
  assert.equal(mapAgentToModelInfo('antigravity', 'helium')?.modelFamily, 'helium');
  assert.equal(mapAgentToModelInfo('antigravity', 'gemini-4-carbon', merged)?.modelFamily, 'carbon');

  // ⑤ Store persistence, discover caching, and reset
  let clock = NOW;
  let discoverCalls = 0;
  const storage = makeMemoryStorage();
  const store = createModelRegistryStore({
    storage,
    now: () => clock,
    execOrca: async (args) => {
      assert.deepEqual(args.slice(0, 3), ['agent', 'models', '--agent']);
      discoverCalls += 1;
      const agent = args[3];
      return {
        ok: true,
        result: {
          models: agent === 'codex'
            ? [{ id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', isDefault: true }]
            : [{ id: 'gemini-4-neon', label: 'Neon', isDefault: true }, { id: 'gemini-4-carbon', label: 'Carbon', isDefault: false }],
        },
      };
    },
  });
  await store.ready;

  const badSave = await store.saveOverrides({ models: [{ id: 'x', matchPatterns: ['/(broken/'] }] });
  assert.equal(badSave.ok, false);
  assert.equal(storage.raw.has(MODEL_REGISTRY_STORAGE_KEY), false);

  const okSave = await store.saveOverrides({ platforms: { codex: { subtitle: 'Custom Codex' } } });
  assert.equal(okSave.ok, true);
  assert.equal(store.getSummary().platforms.codex.subtitle, 'Custom Codex');
  assert.equal(store.getSummary().hasOverrides, true);

  const d1 = await store.discoverAgentModels();
  assert.equal(d1.ok, true);
  assert.equal(discoverCalls, 2);
  assert.equal(d1.models.find((m) => m.id === 'gemini-4-neon')?.alreadyRegistered, true);
  assert.equal(d1.models.find((m) => m.id === 'gemini-4-carbon')?.alreadyRegistered, false);

  // Within 60s cache -> no extra CLI calls
  clock += 10_000;
  await store.discoverAgentModels();
  assert.equal(discoverCalls, 2);

  // Reset restores exact default
  const resetRes = await store.saveOverrides({ reset: true });
  assert.equal(resetRes.ok, true);
  assert.equal(store.getSummary().hasOverrides, false);
  assert.equal(store.getSummary().platforms.codex.subtitle, DEFAULT_MODEL_REGISTRY.platforms.codex.subtitle);
  store.dispose();
});

test('live-sessions: parses agent list, groups models dynamically, scrubs privacy/paths, caches 8s, and focuses with priority fallback', async () => {
  assert.ok(LIVE_SESSIONS_CACHE_TTL_MS >= 6_000 && LIVE_SESSIONS_CACHE_TTL_MS <= 10_000);
  let clock = NOW;
  let cliCalls = 0;
  let shouldFail = false;

  const monitor = createLiveSessionsMonitor({
    now: () => clock,
    resolveSubModel: async ({ paneKey }) => (paneKey.includes('hel') ? 'helium' : 'neon'),
    execOrca: async () => {
      cliCalls += 1;
      if (shouldFail) throw new Error('cli_timeout');
      return {
        ok: true,
        result: {
          agents: [
            {
              orcaSessionId: 'sess-1',
              agent: 'antigravity',
              state: 'working',
              paneKey: 'pane:hel-12345678',
              title: '超长标题'.repeat(40),
              workspace: 'C:\\Users\\alice\\projects\\demo-app',
              repo: 'demo-app',
              worktreeId: 'wt-1',
              terminalId: 'term-1',
              lastAssistantMessage: 'TOP_SECRET_CHAT_BODY',
              updatedAt: clock - 1000,
            },
            {
              orcaSessionId: 'sess-2',
              agent: 'antigravity',
              state: 'working',
              paneKey: 'pane:neo-12345678',
              title: 'Neon worker',
              workspace: 'ws-2',
              worktreeId: 'wt-2',
              updatedAt: clock - 2000,
            },
            {
              orcaSessionId: 'sess-3',
              agent: 'codex',
              state: 'waiting',
              title: 'Codex review',
              workspace: 'ws-3',
              worktreeId: 'wt-3',
              updatedAt: clock - 3000,
            },
            {
              orcaSessionId: 'sess-4',
              agent: 'new-agent',
              state: 'working',
              title: 'Custom agent task',
              workspace: 'ws-4',
              worktreeId: 'wt-4',
              updatedAt: clock - 4000,
            },
            {
              orcaSessionId: 'sess-done',
              agent: 'codex',
              state: 'done',
              title: 'Finished task',
              workspace: 'ws-done',
              updatedAt: clock - 5000,
            },
          ],
        },
      };
    },
  });

  const s1 = await monitor.read();
  assert.equal(cliCalls, 1);
  assert.equal(s1.totalWorking, 3);
  assert.equal(s1.totalWaiting, 1);
  assert.equal(s1.sessions.length, 4, 'done session should be excluded by default');
  assert.equal(s1.sessions.find((x) => x.orcaSessionId === 'sess-1')?.modelId, 'helium');
  assert.equal(s1.sessions.find((x) => x.orcaSessionId === 'sess-1')?.jumpMode, 'terminal');
  assert.equal(s1.sessions.find((x) => x.orcaSessionId === 'sess-2')?.jumpMode, 'workspace');
  assert.equal(s1.sessions.find((x) => x.orcaSessionId === 'sess-4')?.modelId, 'new-agent');

  // Privacy: no lastAssistantMessage, no paneKey, no raw worktreeId/terminalId, no absolute local path, truncated <= 100 chars
  const serialized = JSON.stringify(s1);
  assert.doesNotMatch(serialized, /TOP_SECRET_CHAT_BODY/);
  assert.doesNotMatch(serialized, /pane:hel-12345678/);
  assert.doesNotMatch(serialized, /C:\\\\Users\\\\alice/i);
  assert.equal('worktreeId' in s1.sessions[0], false);
  assert.equal('terminalId' in s1.sessions[0], false);
  const s1Item = s1.sessions.find((x) => x.orcaSessionId === 'sess-1');
  assert.equal(s1Item.workspace, 'demo-app');
  assert.ok(s1Item.title.length <= 100);

  // Cache hit within 8s TTL
  clock += 3_000;
  await monitor.read();
  assert.equal(cliCalls, 1);

  // Transient failure after TTL retains last good snapshot with stale:true
  clock += 10_000;
  shouldFail = true;
  const sStale = await monitor.read();
  assert.equal(sStale.stale, true);
  assert.equal(sStale.totalWorking, 3);

  // Compact summary excludes sessions array
  const compact = buildLiveSessionsCompactSummary(s1);
  assert.equal('sessions' in compact, false);
  assert.equal(compact.totalWorking, 3);

  // focusSessionTarget priority: terminal.focus -> workspace.open -> clear error
  const calls = [];
  const hostBoth = {
    has: (m) => m === 'terminal.focus' || m === 'workspace.open',
    call: async (m, p) => {
      calls.push([m, p]);
      return m === 'terminal.focus' ? { focused: true } : { opened: true };
    },
  };
  assert.deepEqual(await focusSessionTarget({ terminalId: 'term-1', worktreeId: 'wt-1' }, hostBoth), { ok: true, mode: 'terminal' });
  assert.deepEqual(calls, [['terminal.focus', { terminalId: 'term-1' }]]);

  // Fallback to workspace.open when terminal.focus is unavailable or returns focused:false
  const hostWsFallback = {
    has: (m) => m === 'terminal.focus' || m === 'workspace.open',
    call: async (m) => (m === 'terminal.focus' ? { focused: false } : { opened: true }),
  };
  assert.deepEqual(await focusSessionTarget({ terminalId: 'term-1', worktreeId: 'wt-1' }, hostWsFallback), { ok: true, mode: 'workspace' });

  // Capability denied returns clear Chinese reason including exact error code
  const hostDenied = {
    has: (m) => m === 'workspace.open',
    call: async () => { throw Object.assign(new Error('denied'), { code: 'capability_denied' }); },
  };
  const deniedRes = await focusSessionTarget({ worktreeId: 'wt-1' }, hostDenied);
  assert.equal(deniedRes.ok, false);
  assert.equal(deniedRes.code, 'capability_denied');
  assert.match(deniedRes.reason, /capability_denied/);

  // Non-permission error preserves real code (does NOT falsely blame permissions)
  const hostNotFound = {
    has: (m) => m === 'workspace.open',
    call: async () => { throw Object.assign(new Error('workspace missing'), { code: 'not_found' }); },
  };
  const nfRes = await focusSessionTarget({ worktreeId: 'wt-missing' }, hostNotFound);
  assert.equal(nfRes.ok, false);
  assert.equal(nfRes.code, 'not_found');
  assert.doesNotMatch(nfRes.reason, /权限/);

  // Invalid IDs rejected
  assert.equal((await focusSessionTarget({ terminalId: 'bad id;rm', worktreeId: '' }, hostBoth)).ok, false);
  assert.equal((await focusSessionTarget({}, { has: () => false })).ok, false);
  monitor.dispose();
});

test('track C polish: worktree jump map, bot_window fallback, role/duration sorting, subModel cache, and 64KB/head transcript resolution', async (t) => {
  let clock = NOW;
  const orcaCalls = [];
  let subModelNull = false;
  const mon = createLiveSessionsMonitor({
    now: () => clock,
    getBoundSessions: () => ({ mainChatId: 'sid-main', mainBotName: 'Leader', auxChatId: 'sid-aux', auxBotName: 'Aux' }),
    resolveSubModel: async ({ paneKey }) => {
      if (subModelNull) return null;
      return paneKey.includes('hel') ? 'helium' : null;
    },
    execOrca: async (args) => {
      orcaCalls.push(args);
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          ok: true,
          result: {
            agents: [
              {
                orcaSessionId: 'sid-wt',
                agent: 'antigravity',
                state: 'working',
                paneKey: 'pane:hel-99999999',
                title: 'Scene UI',
                workspace: 'item1585-scene-ui',
                repo: 'demo-repo',
                worktreeId: 'repo123::C:/worktrees/item1585-scene-ui',
                updatedAt: clock - 20 * MINUTE,
              },
              {
                orcaSessionId: 'sid-wait',
                agent: 'codex',
                state: 'waiting',
                title: 'Need review',
                workspace: 'item1585-wait',
                repo: 'demo-repo',
                worktreeId: 'repo123::C:/worktrees/item1585-wait',
                updatedAt: clock - 2 * MINUTE,
              },
              {
                orcaSessionId: 'sid-aux',
                agent: 'antigravity',
                state: 'working',
                title: 'Aux chat',
                workspace: 'Aux',
                worktreeId: 'folder:aux-uuid-1',
                updatedAt: clock - MINUTE,
              },
              {
                orcaSessionId: 'sid-main',
                agent: 'codex',
                state: 'working',
                title: 'Main chat',
                workspace: 'Leader',
                worktreeId: 'folder:main-uuid-1',
                updatedAt: clock - 30_000,
              },
            ],
          },
        };
      }
      if (args[0] === 'bot' && args[1] === 'list') {
        return { ok: true, result: { bots: [{ id: 'b-main', name: 'Leader' }, { id: 'b-aux', name: 'Aux' }] } };
      }
      if (args[0] === 'open') {
        return { ok: true, result: { opened: true } };
      }
      return { ok: true, result: {} };
    },
  });

  // Record explicit host stateStartedAt before read
  mon.recordStatusChange({ sessionId: 'sid-wt', state: 'working', stateStartedAt: clock - 25 * MINUTE });
  const snap = await mon.read();
  assert.deepEqual(snap.sessions.map((s) => s.orcaSessionId), ['sid-main', 'sid-aux', 'sid-wait', 'sid-wt']);
  assert.equal(snap.sessions[0].role, 'main');
  assert.equal(snap.sessions[1].role, 'aux');
  assert.equal(snap.sessions[3].jumpMode, 'workspace', 'git worktreeId containing :: and / MUST be clickable');
  assert.equal(snap.sessions[3].modelId, 'helium');
  assert.equal(snap.sessions[3].runningDurationMs, 25 * MINUTE);
  assert.doesNotMatch(JSON.stringify(snap), /repo123::|C:\/worktrees|folder:main-uuid-1/);

  // subModelCache preserves confirmed helium even if subsequent probe returns null
  subModelNull = true;
  clock += 10_000;
  const snap2 = await mon.read({ force: true });
  assert.equal(snap2.sessions.find((s) => s.orcaSessionId === 'sid-wt')?.modelId, 'helium');

  // Reconcile git worktree path via host workspace.list + focusSession using only { orcaSessionId }
  const hostCalls = [];
  const hostWt = {
    has: (m) => m === 'workspace.list' || m === 'workspace.open' || m === 'agents.list' || m === 'terminal.focus',
    call: async (m, p) => {
      hostCalls.push([m, p]);
      if (m === 'workspace.list') {
        return { workspaces: [{ id: 'opaque-ws-42', kind: 'worktree', name: 'item1585-scene-ui', path: 'c:\\worktrees\\item1585-scene-ui' }] };
      }
      if (m === 'agents.list') return { agents: [{ sessionId: 'sid-wt', terminalId: 'term-wt-9' }] };
      if (m === 'terminal.focus') return { focused: true };
      return { opened: true };
    },
  };
  const wtJump = await mon.focusSession({ orcaSessionId: 'sid-wt' }, hostWt);
  assert.deepEqual(wtJump, { ok: true, mode: 'terminal' });
  assert.ok(hostCalls.some(([m, p]) => m === 'terminal.focus' && p.terminalId === 'term-wt-9'));

  // Bot folder falls back to verified `orca open --new-window --bot Leader` when workspace.open rejects
  const hostRejectFolder = {
    has: (m) => m === 'workspace.open',
    call: async () => { throw Object.assign(new Error('unsupported folder'), { code: 'action_failed' }); },
  };
  const botJump = await mon.focusSession({ orcaSessionId: 'sid-main' }, hostRejectFolder);
  assert.deepEqual(botJump, { ok: true, mode: 'bot_window' });
  assert.ok(orcaCalls.some((args) => args[0] === 'open' && args[1] === '--new-window' && args[2] === '--bot' && args[3] === 'Leader'));

  // defaultResolveAgySubModel falls back to head 8KB when tail exceeds 64KB of tool output
  const root = mkdtempSync(join(tmpdir(), 'track-c-submodel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessHash = '8a8de97779f5f8f40ca3193a80ab4f1f';
  const logDir = join(root, sessHash, 'brain', 'conv-12345678', '.system_generated', 'logs');
  mkdirSync(logDir, { recursive: true });
  const headLine = JSON.stringify({ type: 'PLANNER_RESPONSE', model: 'gemini-helium-xhigh' });
  const hugeTail = JSON.stringify({ type: 'GENERIC', content: 'x'.repeat(75_000) });
  writeFileSync(join(logDir, 'transcript.jsonl'), `${headLine}\n${hugeTail}\n`, 'utf8');
  assert.equal(defaultResolveAgySubModel({ paneKey: `structured-agent-session-abc:${sessHash}` }, root), 'helium');
  mon.dispose();
});

test('integration: usage-estimator byModel + legacy fields, policy monitor registry/slots/liveSessions, manifest, MCP isolation, and panel HTML', async (t) => {
  // ① usage-estimator returns dynamic byModel + all legacy fields
  const dir = mkdtempSync(join(tmpdir(), 'track-c-usage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const convDir = join(dir, 'sessA', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, 'conv-1.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
  db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStepMetadata(NOW - 5 * MINUTE));
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, buildGenMetadata({ stepIdx: 1, input: 1000, output: 200, model: 'gemini-4-neon', requestId: 'n1' }));
  db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(2, buildStepMetadata(NOW - 4 * MINUTE));
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(2, buildGenMetadata({ stepIdx: 2, input: 600, output: 400, model: 'gemini-helium', requestId: 'h1' }));
  db.close();

  const usage = await readLocalTokenUsage({ agySessionDirs: [dir], now: () => NOW });
  assert.equal(usage.antigravity.available, true);
  assert.equal(usage.antigravity.todayNeonTokens, 1200);
  assert.equal(usage.antigravity.todayHeliumTokens, 1000);
  assert.equal(usage.antigravity.todayNeonEquivalentTokens, 1700);
  assert.equal(usage.antigravity.weekNeonTokens, 1200);
  assert.equal(usage.antigravity.weekHeliumTokens, 1000);
  assert.equal(usage.antigravity.weekNeonEquivalentTokens, 1700);
  assert.equal(usage.antigravity.byModel.neon.tokens, 1200);
  assert.equal(usage.antigravity.byModel.helium.tokens, 1000);
  assert.equal(usage.antigravity.byModel.helium.weight, 0.5);
  assert.equal(usage.antigravity.byModel.helium.equivalentTokens, 500);

  // ② policy monitor exposes modelRegistry, recommendation.slots, and compact liveSessions
  const regStore = createModelRegistryStore({ storage: makeMemoryStorage(), now: () => NOW });
  await regStore.saveOverrides({
    models: [{
      id: 'carbon',
      pool: 'antigravity',
      label: 'Carbon',
      agentIds: ['antigravity'],
      matchPatterns: ['*carbon*'],
      costWeight: 0.25,
      slotWeight: 2,
    }],
  });
  const liveMon = createLiveSessionsMonitor({
    now: () => NOW,
    execOrca: async () => ({
      ok: true,
      result: { agents: [{ orcaSessionId: 's1', agent: 'codex', state: 'working', title: 'work', workspace: 'w1', worktreeId: 'wt1' }] },
    }),
  });
  await liveMon.read();

  const mon = createPoolMonitor({
    storage: makeMemoryStorage(),
    modelRegistryStore: regStore,
    liveSessionsMonitor: liveMon,
    snapshotPath: null,
    now: () => NOW,
    codex: { read: async () => ({ checkedAt: NOW, syncedAt: NOW, accounts: [] }) },
    antigravity: { read: async () => ({ checkedAt: NOW, syncedAt: NOW, accounts: [] }) },
  });
  await mon.ready;
  const recRes = await mon.setRecommendation({ astra: 3, slots: { carbon: 5 } }, { allowManualOverride: false });
  assert.equal(recRes.success, true);
  assert.equal(recRes.recommendation.astra, 3);
  assert.equal(recRes.recommendation.slots.astra, 3);
  assert.equal(recRes.recommendation.slots.carbon, 5);

  const compact = await mon.getCompactMonitor();
  assert.equal(compact.modelRegistry.hasOverrides, true);
  assert.ok(compact.modelRegistry.models.some((m) => m.id === 'carbon'));
  assert.equal(compact.recommendation.slots.carbon, 5);
  assert.equal(compact.liveSessions.totalWorking, 1);
  assert.equal('sessions' in compact.liveSessions, false);
  mon.dispose();

  // ③ orca-plugin.json declares agent:read and agent.status.changed
  const manifest = JSON.parse(readFileSync(new URL('./orca-plugin.json', import.meta.url), 'utf8'));
  assert.ok(manifest.capabilities.some((c) => c.kind === 'agent:read'));
  assert.ok(manifest.contributes.events.some((e) => e.on === 'agent.status.changed'));

  // ④ Panel-only RPCs are NOT leaked into MCP_TOOLS
  const mcpNames = new Set(MCP_TOOLS.map((tool) => tool.name));
  for (const forbidden of ['focusSession', 'saveModelRegistry', 'discoverAgentModels', 'policy.focusSession', 'policy.saveModelRegistry']) {
    assert.equal(mcpNames.has(forbidden), false);
  }

  // ⑤ panel/index.html collapsible IDs, flattened single-line headers, merged pools, AGY 待重刷 wording, inline <script> syntax, and no hardcoded model-version card titles
  const html = readFileSync(new URL('./panel/index.html', import.meta.url), 'utf8');
  for (const id of [
    'policy-live-sessions-details',
    'policy-rec-details',
    'policy-pools-details',
    'policy-model-registry-details',
  ]) {
    assert.match(html, new RegExp(`id="${id}"[^>]*data-collapse-key=`));
  }
  assert.match(html, /id="policy-intel-sources-pill"/);
  assert.match(html, /id="policy-rec-collapsed-summary"/);
  assert.match(html, /id="policy-pools-collapsed-summary"/);
  assert.match(html, /id="policy-live-sort-toggle"/);
  assert.equal(html.includes('id="policy-live-hint"'), false, 'static 2-line live-sessions hint should be moved to tooltip');
  assert.doesNotMatch(html, /\.live-sessions-list\s*\{[^}]*(max-height|overflow-y)/, 'live-sessions list must expand naturally without internal scrollbar');
  const agyStart = html.indexOf('function renderAgyAccounts');
  const agyEnd = html.indexOf('function renderCodexAccounts', agyStart);
  const agySlice = agyStart >= 0 && agyEnd > agyStart ? html.slice(agyStart, agyEnd) : html.slice(agyStart);
  assert.match(agySlice, /待重刷/);
  assert.match(agySlice, /读数偏旧/);
  assert.equal(agySlice.includes("node('span', '过期', 'badge')"), false, 'AGY account card must not show misleading 过期 badge');
  assert.equal(html.includes('GPT-6.3 Astra'), false, 'panel/index.html must not hardcode GPT-6.3 Astra');
  assert.equal(html.includes('Gemini 4 Neon / Helium'), false, 'panel/index.html must not hardcode Gemini 4 Neon / Helium');
  const scripts = html.match(/<script>([\s\S]*?)<\/script>/g) || [];
  assert.ok(scripts.length >= 1);
  scripts.forEach((s) => {
    const body = s.replace(/^<script>/, '').replace(/<\/script>$/, '');
    assert.doesNotThrow(() => new Function(body));
  });
});
