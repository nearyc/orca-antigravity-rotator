import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  classifyPelicanItem,
  createCockpitCli,
  createCodexController,
  createCodexIqMonitor,
  createWorker,
  detectCockpitManagedMode,
  ensureCockpitSilentGroup,
  readCockpitLocalAccess,
  resolveCockpitCliPath,
} from './src/worker.mjs';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const DAY = 86_400_000;

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    async get(k) { return map.get(k); },
    async set(k, v) { map.set(k, v); },
  };
}

function makeOrcaMock(storage) {
  const notifications = [];
  const logs = [];
  const posts = [];
  const handlers = new Map();
  const sub = () => ({ dispose() {} });
  return {
    notifications,
    logs,
    posts,
    handlers,
    orca: {
      commands: { register: sub },
      events: { on: sub },
      storage,
      panels: {
        handle: (name, fn) => { handlers.set(name, fn); return sub(); },
        post: (name, state) => posts.push({ name, state }),
      },
      host: {
        call: async (method, params) => {
          if (method === 'notifications.show') notifications.push(params);
        },
      },
      log: (msg) => logs.push(msg),
    },
  };
}

function scoredItem(accountId, { verdict = 'match', modelId = 'gpt-6.3-astra', probability = 0.99, tps = 40, ttftMs = 2600, error = null, second = null, samples = [], usedOutputs = 3 } = {}) {
  return {
    accountId,
    error,
    finishedAt: NOW,
    fingerprint: {
      matchVerdict: verdict,
      decision: verdict === 'unscorable' ? 'unscorable' : (verdict === 'low_confidence' ? 'partial' : 'scored'),
      probability,
      medianTokensPerSecond: tps,
      medianTtftMs: ttftMs,
      usedOutputs,
      candidates: modelId
        ? [
            { modelId, name: modelId, probability, score: 4.1 },
            ...(second ? [second] : []),
          ]
        : [],
      samples,
    },
  };
}

test('readCockpitLocalAccess strips secrets and detectCockpitManagedMode validates provider/port', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-local-access-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const laPath = join(dir, 'codex_local_access.json');
  writeFileSync(laPath, JSON.stringify({
    enabled: true,
    port: 2945,
    accountIds: ['codex_1', 'codex_2', 'codex_1'],
    customRoutingRules: [{ accountId: 'codex_apikey_x', isBackup: true, priority: 0, weight: 1 }],
    accountModelRules: [{ accountId: 'codex_1', model: 'gpt-6.3-astra' }],
    apiKey: 'SUPER_SECRET_KEY',
    apiKeys: [{ apiKey: 'ANOTHER_SECRET' }],
  }), 'utf8');

  const parsed = readCockpitLocalAccess(laPath);
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.port, 2945);
  assert.deepEqual(parsed.accountIds, ['codex_1', 'codex_2']);
  assert.equal(parsed.customRoutingRules.length, 1);
  assert.equal(parsed.accountModelRules.length, 1);
  assert.equal('apiKey' in parsed, false);
  assert.equal('apiKeys' in parsed, false);
  assert.doesNotMatch(JSON.stringify(parsed), /SECRET/);

  assert.equal(detectCockpitManagedMode({ modelProvider: 'codex_local_access', error: null }, parsed), true);
  assert.equal(detectCockpitManagedMode({
    modelProvider: 'my_local_gw',
    customProviders: [{ id: 'my_local_gw', baseUrl: 'http://localhost:2945/v1' }],
    error: null,
  }, parsed), true);
  assert.equal(detectCockpitManagedMode({
    modelProvider: 'my_local_gw',
    customProviders: [{ id: 'my_local_gw', baseUrl: 'http://127.0.0.1:9999/v1' }],
    error: null,
  }, parsed), false);
  assert.equal(detectCockpitManagedMode({ modelProvider: 'codex_local_access', error: null }, { ...parsed, enabled: false }), false);
});

test('managed mode suppresses warnings, hides unsynced alert, computes pool-only summary, and alerts on low capacity without q1', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-managed-ctrl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'config.toml');
  const laPath = join(dir, 'codex_local_access.json');
  writeFileSync(cfgPath, 'model_provider = "codex_local_access"\n', 'utf8');
  writeFileSync(laPath, JSON.stringify({
    enabled: true,
    port: 2945,
    accountIds: ['codex_a', 'codex_b', 'codex_apikey_1'],
    customRoutingRules: [],
    accountModelRules: [],
    apiKey: 'sk-never-expose',
  }), 'utf8');

  const storage = makeMemoryStorage({
    'codex-panel-preferences': { auto: true, automationMode: 'plugin', source: 'cockpit' },
    'codex-q1-state': { status: 'blocked', config: { enabled: true } },
  });
  const mock = makeOrcaMock(storage);
  let clock = NOW;

  const ctrl = createCodexController(mock.orca, {
    codexConfigPath: cfgPath,
    localAccessPath: laPath,
    now: () => clock,
    q1ApiKey: 'mock-key-never-logged',
    q1RunBatch: async () => [],
    run: async () => ({
      codex: { accounts: [], activeAccountId: null, systemDefault: { hasAuth: false, authKind: 'none' } },
      rateLimits: {},
    }),
    readCockpit: async () => ({
      activeAccountId: null,
      accounts: [
        {
          id: 'codex_a', email: 'a@example.test', planType: 'plus', tags: ['主力'],
          usage: { status: 'ok', updatedAt: clock, session: { usedPercent: 30, resetsAt: clock + DAY }, weekly: { usedPercent: 20, resetsAt: clock + DAY } },
        },
        {
          id: 'codex_b', email: 'b@example.test', planType: 'plus', tags: [],
          usage: { status: 'ok', updatedAt: clock, session: { usedPercent: 60, resetsAt: clock + DAY }, weekly: { usedPercent: 50, resetsAt: clock + DAY } },
        },
        {
          id: 'codex_out', email: 'out@example.test', planType: 'plus', tags: [],
          usage: { status: 'ok', updatedAt: clock, session: { usedPercent: 0, resetsAt: clock + DAY }, weekly: { usedPercent: 0, resetsAt: clock + DAY } },
        },
        {
          id: 'codex_apikey_1', email: '', workspaceLabel: 'q1', planType: 'API_KEY', tags: [], usage: null,
        },
      ],
    }),
  });
  t.after(() => ctrl.dispose());

  const st = await ctrl.refresh(true, false);
  assert.equal(st.cockpitManaged, true);
  assert.equal(st.cockpitManagedPort, 2945);
  assert.equal(st.unsyncedCockpitCount, 0);
  assert.ok(!st.diagnostics.some((d) => d.title.includes('外部固定')));
  assert.doesNotMatch(JSON.stringify(st), /sk-never-expose|mock-key-never-logged/);

  // Only codex_a (70% 5h, 80% wk) + codex_b (40% 5h, 50% wk) count in managed quota sum!
  assert.equal(st.poolSummary.validCount, 2);
  assert.equal(st.poolSummary.fiveHourTotal, 110);
  assert.equal(st.poolSummary.weeklyTotal, 130);
  assert.equal(st.poolSummary.poolAvailableOAuthCount, 2);
  assert.equal(st.poolSummary.poolTotalCount, 3);
  assert.equal(st.accounts.find((a) => a.id === 'codex_apikey_1').isApiKeyAccount, true);
  assert.equal(st.accounts.find((a) => a.id === 'codex_out').inApiPool, false);
  assert.deepEqual(st.accounts.find((a) => a.id === 'codex_a').tags, ['主力']);

  // q1 is blocked AND fiveHourTotal (110 < 150) & poolAvailableOAuthCount (2 <= 2) -> strong alert + deduped notification!
  assert.equal(st.noFallbackLowAlert?.active, true);
  const notifCountAfterFirst = mock.notifications.length;
  assert.ok(notifCountAfterFirst >= 1);
  await ctrl.read();
  assert.equal(mock.notifications.length, notifCountAfterFirst);

  // Manual rotate / providerSet gracefully degrade in managed mode.
  const selRes = await ctrl.manualSelect('recommended');
  assert.equal(selRes.success, false);
  assert.match(selRes.reason, /Cockpit 托管/);
  const provRes = await ctrl.manualSetProvider('api');
  assert.equal(provRes.success, false);
  assert.match(provRes.reason, /Cockpit 托管/);
});

test('createCockpitCli wraps JSON commands, handles null active, validates IDs, and degrades safely on group errors', async () => {
  const calls = [];
  const cli = createCockpitCli({
    cliPath: 'mock-cockpit-cli.exe',
    execCli: async (_bin, args) => {
      calls.push(args);
      if (args[0] === 'pelican' && args[1] === 'active') return { stdout: 'null' };
      if (args[0] === 'pelican' && args[1] === 'start') return { stdout: JSON.stringify({ id: 'b-1', status: 'running' }) };
      if (args[0] === 'pelican' && args[1] === 'get') return { stdout: JSON.stringify({ id: 'b-1', finishedAt: NOW, items: [] }) };
      if (args[0] === 'api-service' && args[1] === 'members') return { stdout: JSON.stringify([{ accountId: 'codex_1' }]) };
      if (args[0] === 'api-service') return { stdout: '{}' };
      if (args[0] === 'account' && args[1] === 'tags') return { stdout: '{}' };
      if (args[0] === 'account' && args[1] === 'groups') throw new Error('unsupported');
      if (args[0] === 'account' && args[1] === 'group') throw new Error('group not found');
      return { stdout: '{}' };
    },
  });

  assert.equal(await cli.pelicanActive(), null);
  assert.equal((await cli.pelicanStartFingerprint('codex_1', { model: 'gpt-6.3-astra', concurrency: 1 })).id, 'b-1');
  assert.equal((await cli.pelicanGet('b-1')).id, 'b-1');
  assert.equal((await cli.apiServiceMembers())[0].accountId, 'codex_1');
  await cli.apiServiceAdd(['codex_1']);
  await cli.apiServiceRemove(['codex_1']);
  await cli.accountTagsUpdate(['codex_1'], { add: ['弱智'], remove: ['隔离3天'] });
  const groups = await cli.accountGroupsList();
  assert.equal(groups.supported, false);
  const gAdd = await cli.accountGroupAdd('降智隔离', ['codex_1']);
  assert.equal(gAdd.ok, false);
  assert.equal(gAdd.skipped, true);
  const gRem = await cli.accountGroupRemove('降智隔离', ['codex_1']);
  assert.equal(gRem.ok, false);

  await assert.rejects(() => cli.apiServiceAdd(['--evil']), /无效的账号 ID/);
  assert.equal(resolveCockpitCliPath({ env: { LOCALAPPDATA: 'C:\\X' }, exists: (p) => p.endsWith('cockpit-cli-bundled.exe') }), 'C:\\X\\Cockpit Tools\\cockpit-cli-bundled.exe');
  assert.ok(calls.some((c) => c[0] === 'pelican' && c.includes('fingerprint')));
});

test('classifyPelicanItem classifies match, degraded, low_confidence luna/TTFT, and never mislabels 429/unscorable', () => {
  assert.equal(classifyPelicanItem(scoredItem('a', { verdict: 'match', modelId: 'gpt-6.3-astra' }), 'gpt-6.3-astra').verdict, 'pass');
  assert.equal(classifyPelicanItem(scoredItem('a', { verdict: 'same_family', modelId: 'gpt-5.6-luna' }), 'gpt-6.3-astra').verdict, 'degraded');
  assert.equal(classifyPelicanItem(scoredItem('a', { verdict: 'mismatch', modelId: 'claude-sonnet' }), 'gpt-6.3-astra').verdict, 'degraded');
  assert.equal(classifyPelicanItem(scoredItem('a', {
    verdict: 'low_confidence',
    modelId: 'gpt-5.6-luna',
    second: { modelId: 'gpt-6-luna', score: 2.1, probability: 0 },
  }), 'gpt-6.3-astra').verdict, 'degraded');
  // Tiny lead gap without slow TTFT stays inconclusive
  assert.equal(classifyPelicanItem(scoredItem('a', {
    verdict: 'low_confidence',
    modelId: 'gpt-5.6-luna',
    second: { modelId: 'gpt-6.3-astra', score: 3.9, probability: 0.4 },
  }), 'gpt-6.3-astra').verdict, 'inconclusive');
  // Slow single sample TTFT > 15s on low_confidence non-target -> degraded
  assert.equal(classifyPelicanItem(scoredItem('a', {
    verdict: 'low_confidence',
    modelId: 'gpt-5.6-luna',
    second: { modelId: 'gpt-6.3-astra', score: 3.9, probability: 0.4 },
    samples: [{ ttftMs: 16_200 }],
  }), 'gpt-6.3-astra').verdict, 'degraded');
  // 429 / 401 / unscorable -> inconclusive
  assert.equal(classifyPelicanItem(scoredItem('a', { verdict: 'unscorable', modelId: null, usedOutputs: 0, error: 'HTTP 429: usage limit' }), 'gpt-6.3-astra').verdict, 'inconclusive');
  assert.equal(classifyPelicanItem(scoredItem('a', { verdict: 'unscorable', modelId: null, usedOutputs: 0, error: 'HTTP 401: unauthorized' }), 'gpt-6.3-astra').verdict, 'inconclusive');
});

test('IQ monitor state machine: delay, low-quota skip, collision backoff, 2m retest, 2-streak 3d quarantine, 3-pass recovery, revive, and frequentOffender', async (t) => {
  let clock = NOW;
  const ops = [];
  const logs = [];
  const notifs = [];
  const storage = makeMemoryStorage();
  const verdicts = new Map(); // accountId -> queue of scoredItems
  let activeBatch = null;
  let startError = null;
  const pool = new Set(['acc1', 'accLow']);
  const accountsList = () => [
    { id: 'acc1', label: 'acc1', inApiPool: pool.has('acc1'), isApiKeyAccount: false, excluded: false, fiveHour: { valid: true, remaining: 80 } },
    { id: 'accLow', label: 'accLow', inApiPool: pool.has('accLow'), isApiKeyAccount: false, excluded: false, fiveHour: { valid: true, remaining: 10 } },
  ];

  const cli = {
    isAvailable: () => true,
    pelicanActive: async () => activeBatch,
    pelicanStartFingerprint: async (id) => {
      if (startError) { const e = startError; startError = null; throw e; }
      ops.push(`start:${id}`);
      const q = verdicts.get(id) || [];
      const item = q.shift() || scoredItem(id);
      return { id: `batch-${ops.length}`, finishedAt: clock, items: [item] };
    },
    pelicanGet: async () => null,
    apiServiceRemove: async (ids) => { for (const id of ids) pool.delete(id); ops.push(`rm:${ids.join(',')}`); },
    apiServiceAdd: async (ids) => { for (const id of ids) pool.add(id); ops.push(`add:${ids.join(',')}`); },
    accountTagsUpdate: async (ids, { add = [], remove = [] }) => { ops.push(`tag:${ids.join(',')}:+${add.join('|')}:-${remove.join('|')}`); },
    accountGroupAdd: async (g, ids) => { ops.push(`gadd:${g}:${ids.join(',')}`); return { ok: false, skipped: true, reason: 'no group' }; },
    accountGroupRemove: async (g, ids) => { ops.push(`grm:${g}:${ids.join(',')}`); return { ok: true }; },
  };

  const iq = createCodexIqMonitor({
    storage,
    cli,
    now: () => clock,
    random: () => 0, // always picks min interval (30m)
    pollBatchMs: 0,
    getAccounts: accountsList,
    isManaged: () => true,
    onLog: (e) => logs.push(e),
    notify: (title, body) => notifs.push({ title, body }),
  });
  t.after(() => iq.dispose());

  // 1. First tick only staggers initial delay (30m); nothing starts immediately.
  assert.equal((await iq.runTick()).reason, 'idle');
  assert.equal(ops.length, 0);

  // 2. Collision backoff: running pelicanActive() backs off 2m without starting.
  clock += 30 * MIN;
  activeBatch = { id: 'user-batch', status: 'running', finishedAt: null, items: [] };
  assert.equal((await iq.runTick()).reason, 'pelican_busy');
  assert.equal(ops.length, 0);

  // Finished un-dismissed batch must NOT block us.
  activeBatch = { id: 'old-batch', status: 'finished', finishedAt: clock - 1000, items: [] };
  // pelican_already_running error from start also backs off silently.
  clock += 2 * MIN;
  startError = new Error('pelican_already_running');
  assert.equal((await iq.runTick()).reason, 'pelican_already_running');

  // 3. Low quota account (10% < 15%) is skipped; acc1 runs and hits initial degraded -> removed from pool + tagged 弱智 -> retesting.
  clock += 2 * MIN;
  verdicts.set('acc1', [
    scoredItem('acc1', { verdict: 'same_family', modelId: 'gpt-5.6-luna' }),
    // Retest inconclusive (429) must NOT change streak
    scoredItem('acc1', { verdict: 'unscorable', modelId: null, usedOutputs: 0, error: 'HTTP 429' }),
    // Retest pass 1, pass 2, pass 3 -> must require ALL 3 passes to return to pool!
    scoredItem('acc1', { verdict: 'match', modelId: 'gpt-6.3-astra' }),
    scoredItem('acc1', { verdict: 'match', modelId: 'gpt-6.3-astra' }),
    scoredItem('acc1', { verdict: 'match', modelId: 'gpt-6.3-astra' }),
  ]);
  const r1 = await iq.runTick();
  assert.equal(r1.accountId, 'acc1');
  assert.equal(r1.verdict, 'degraded');
  assert.equal(pool.has('acc1'), false);
  assert.equal(iq.snapshot().accounts.acc1.status, 'retesting');
  assert.ok(ops.includes('tag:acc1:+弱智:-'));

  // 4. Retest 429 inconclusive -> stays retesting, streaks 0/0.
  clock += 2 * MIN;
  await iq.runTick();
  assert.equal(iq.snapshot().accounts.acc1.status, 'retesting');
  assert.equal(iq.snapshot().accounts.acc1.degradedStreak, 0);
  assert.equal(iq.snapshot().accounts.acc1.passStreak, 0);

  // 5. Passes 1 and 2 stay in retesting; pass 3 restores to healthy and back into pool!
  clock += 2 * MIN; await iq.runTick();
  assert.equal(iq.snapshot().accounts.acc1.passStreak, 1);
  assert.equal(pool.has('acc1'), false);
  clock += 2 * MIN; await iq.runTick();
  assert.equal(iq.snapshot().accounts.acc1.passStreak, 2);
  assert.equal(pool.has('acc1'), false);
  clock += 2 * MIN; await iq.runTick();
  assert.equal(iq.snapshot().accounts.acc1.status, 'healthy');
  assert.equal(pool.has('acc1'), true);

  // 6. Degrade -> 2 consecutive retest degradations -> quarantine 3 days (even though groupAdd returned ok:false!).
  verdicts.set('acc1', [
    scoredItem('acc1', { verdict: 'mismatch', modelId: 'gpt-5.6-luna' }),
    scoredItem('acc1', { verdict: 'mismatch', modelId: 'gpt-5.6-luna' }),
    scoredItem('acc1', { verdict: 'mismatch', modelId: 'gpt-5.6-luna' }),
  ]);
  clock += 30 * MIN; await iq.runTick(); // initial -> retesting
  clock += 2 * MIN; await iq.runTick(); // streak 1
  assert.equal(iq.snapshot().accounts.acc1.status, 'retesting');
  assert.equal(iq.snapshot().accounts.acc1.degradedStreak, 1);
  clock += 2 * MIN; await iq.runTick(); // streak 2 -> quarantined!
  assert.equal(iq.snapshot().accounts.acc1.status, 'quarantined');
  assert.equal(iq.snapshot().accounts.acc1.quarantineCount, 1);
  assert.equal(iq.snapshot().accounts.acc1.frequentOffender, false);

  // 7. After 3 days -> reviving; 1 degraded in reviving -> re-quarantines immediately and marks frequentOffender=true!
  verdicts.set('acc1', [scoredItem('acc1', { verdict: 'same_family', modelId: 'gpt-5.6-luna' })]);
  clock += 3 * DAY;
  await iq.runTick();
  assert.equal(iq.snapshot().accounts.acc1.status, 'quarantined');
  assert.equal(iq.snapshot().accounts.acc1.quarantineCount, 2);
  assert.equal(iq.snapshot().accounts.acc1.frequentOffender, true);

  // 8. Manual reviveNow bypasses 3-day wait and enters reviving; 3 consecutive passes restore to pool.
  verdicts.set('acc1', [
    scoredItem('acc1', { verdict: 'match', modelId: 'gpt-6.3-astra' }),
    scoredItem('acc1', { verdict: 'match', modelId: 'gpt-6.3-astra' }),
    scoredItem('acc1', { verdict: 'match', modelId: 'gpt-6.3-astra' }),
  ]);
  const rev = await iq.reviveNow('acc1');
  assert.equal(rev.success, true);
  assert.equal(iq.snapshot().accounts.acc1.status, 'reviving');
  assert.equal(iq.snapshot().accounts.acc1.passStreak, 1);
  clock += 2 * MIN; await iq.runTick();
  assert.equal(iq.snapshot().accounts.acc1.passStreak, 2);
  clock += 2 * MIN; await iq.runTick();
  assert.equal(iq.snapshot().accounts.acc1.status, 'healthy');
  assert.equal(pool.has('acc1'), true);

  // 9. Manual testAccountNow bypasses lowQuotaSkip on accLow.
  verdicts.set('accLow', [scoredItem('accLow', { verdict: 'match', modelId: 'gpt-6.3-astra' })]);
  const mRes = await iq.testAccountNow('accLow');
  assert.equal(mRes.success, true);
  assert.equal(mRes.accountId, 'accLow');
  assert.ok(notifs.length >= 3);
});

test('panel/index.html inline script parses cleanly, has unique IDs, and includes all managed/IQ/q1 UI hooks', () => {
  const html = readFileSync(new URL('./panel/index.html', import.meta.url), 'utf8');
  const scriptMatches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 1);
  for (const [, code] of scriptMatches) {
    new vm.Script(code, { filename: 'panel/index.html' });
  }

  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  const seen = new Set();
  const dups = [];
  for (const id of ids) {
    if (seen.has(id)) dups.push(id);
    seen.add(id);
  }
  assert.deepEqual(dups, [], `Duplicate DOM IDs found: ${dups.join(', ')}`);

  for (const requiredId of [
    'agy-accounts-card',
    'codex-accounts-card',
    'codex-quota-sum',
    'codex-pool-filters',
    'codex-q1-card',
    'codex-q1-cadence-badge',
    'codex-q1-pool-badge',
    'codex-q1-mode-ondemand',
    'codex-q1-mode-always',
    'codex-q1-thresholds-line',
    'codex-q1-return-standby',
    'codex-q1-pool-mode',
    'codex-q1-adaptive-cadence',
    'codex-q1-auto-scale',
    'codex-q1-scale-hint',
    'codex-q1-enter-tokens',
    'codex-q1-exit-tokens',
    'codex-q1-dwell-min',
    'codex-q1-warn-oauth',
    'codex-q1-warn-tokens',
    'codex-q1-sleep-tokens',
    'codex-q1-warn-min',
    'codex-q1-warn-max',
    'codex-q1-norm-min',
    'codex-q1-norm-max',
    'codex-q1-sleep-min',
    'codex-q1-sleep-max',
    'codex-q1-precheck-stale',
    'codex-q1-cliff-fresh',
    'codex-q1-reset-cfg',
    'codex-q1-legacy-warning',
    'codex-q1-account-select',
    'codex-q1-card-upstream',
    'codex-q1-card-save-upstream',
    'codex-q1-toggle-pool',
    'codex-q1-refresh-pool',
    'codex-q1-history',
    'codex-no-fallback-alert',
    'codex-iq-settings',
    'codex-iq-logs-card',
  ]) {
    assert.ok(seen.has(requiredId), `Missing required element #${requiredId}`);
  }
  assert.doesNotMatch(html, /codex-q1-(enter|exit)-5h/);
  assert.match(html, /parseStrictNumber/);
  assert.match(html, /q1FormDirty/);
  assert.match(html, /q1PoolModeBaseline/);
  assert.match(html, /syncQ1ModeUi/);
  assert.match(html, /expectedAccountId/);
  assert.match(html, /需先点「立即测智」通过后再入池/);
  assert.match(html, /<details\s+id="codex-q1-card"[^>]*data-collapse-key="codex-q1-card"[^>]*>/);
  assert.doesNotMatch(html, /<details\s+id="codex-q1-card"[^>]*\bopen\b/);
  assert.match(html, /\.q1-history\s*>\s*summary\s*\{[^}]*list-style:\s*none[^}]*display:\s*flex/);
  assert.match(html, /\.q1-history\s*>\s*summary::-webkit-details-marker\s*\{\s*display:\s*none;\s*\}/);
  for (const [, code] of scriptMatches) {
    new Function(code);
  }
});

test('createWorker registers all Codex IQ & q1 IPC handlers cleanly', async (t) => {
  const storage = makeMemoryStorage();
  const mock = makeOrcaMock(storage);
  const worker = createWorker(mock.orca, {
    run: async () => ({ accounts: [], activeAccountId: null }),
    enableCodex: false,
    enableIqMonitor: false,
    enableQ1Monitor: false,
    schedule: () => 1,
    cancel: () => {},
  });
  t.after(() => worker.dispose());
  for (const name of [
    'codex.iqTestAccount',
    'codex.iqTogglePool',
    'codex.iqReviveNow',
    'codex.iqConfigSet',
    'codex.iqClearLogs',
    'codex.iqEnsureSilentGroup',
    'codex.iqRetestAllDegraded',
    'codex.q1TestNow',
    'codex.q1SetBlocked',
    'codex.q1ReturnToStandby',
    'codex.q1RefreshPoolState',
    'codex.q1ConfigSet',
  ]) {
    assert.ok(mock.handlers.has(name), `Missing IPC handler ${name}`);
  }
});

test('R2 [P1-1/P1-2]: managed mode overrides source=orca, closes apiFallbackStats without accumulating, and guards HTML badge', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-r2-managed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'config.toml');
  const laPath = join(dir, 'codex_local_access.json');
  writeFileSync(cfgPath, 'model_provider = "codex_local_access"\n', 'utf8');
  writeFileSync(laPath, JSON.stringify({
    enabled: true,
    port: 2945,
    accountIds: ['codex_p1', 'codex_p2'],
  }), 'utf8');

  let clock = NOW;
  let cockpitReadCount = 0;
  let orcaListCount = 0;
  const storage = makeMemoryStorage({
    'codex-panel-preferences': {
      auto: true,
      automationMode: 'plugin',
      source: 'orca',
      apiFallbackStats: { totalMs: 60_000, sessionStartedAt: NOW - 10 * 3_600_000, entries: 2 },
    },
  });
  const mock = makeOrcaMock(storage);
  const ctrl = createCodexController(mock.orca, {
    codexConfigPath: cfgPath,
    localAccessPath: laPath,
    now: () => clock,
    run: async () => {
      orcaListCount += 1;
      return {
        codex: { accounts: [{ id: 'orca-only', email: 'o@example.test' }], activeAccountId: 'orca-only', systemDefault: { hasAuth: false, authKind: 'none' } },
        rateLimits: {},
      };
    },
    readCockpit: async () => {
      cockpitReadCount += 1;
      return {
        activeAccountId: null,
        accounts: [
          {
            id: 'codex_p1', email: 'p1@example.test', planType: 'plus', tags: [],
            usage: { status: 'ok', updatedAt: clock, session: { usedPercent: 20, resetsAt: clock + DAY }, weekly: { usedPercent: 10, resetsAt: clock + DAY } },
          },
          {
            id: 'codex_p2', email: 'p2@example.test', planType: 'plus', tags: [],
            usage: { status: 'ok', updatedAt: clock, session: { usedPercent: 50, resetsAt: clock + DAY }, weekly: { usedPercent: 40, resetsAt: clock + DAY } },
          },
        ],
      };
    },
  });
  t.after(() => ctrl.dispose());

  const st1 = await ctrl.refresh(true, false);
  assert.equal(cockpitReadCount, 1);
  assert.equal(st1.cockpitManaged, true);
  assert.equal(st1.poolSummary.validCount, 2);
  assert.equal(st1.poolSummary.fiveHourTotal, 130);
  assert.equal(st1.poolSummary.weeklyTotal, 150);
  assert.equal(st1.accounts.filter((a) => a.inApiPool).length, 2);
  assert.equal(st1.apiFallbackStats.activeMs, 0);
  assert.equal(st1.apiFallbackStats.sessionStartedAt, null);
  assert.equal(st1.apiFallbackStats.totalMs, 60_000);

  // Advance clock by 2 hours while managed; apiFallbackStats must NOT increase.
  clock += 2 * 3_600_000;
  const st2 = await ctrl.read();
  assert.equal(st2.apiFallbackStats.activeMs, 0);
  assert.equal(st2.apiFallbackStats.totalMs, 60_000);
  assert.ok(orcaListCount <= 1); // Only used as optional identity enrichment inside Cockpit source.

  const html = readFileSync(new URL('./panel/index.html', import.meta.url), 'utf8');
  assert.match(html, /if\s*\(\s*!managed\s*&&\s*inApiMode\s*\)/);
});

test('R2 [P1-4]: retesting/reviving skip valid <5% quota, maxRetestAttempts quarantines oscillating account, and onPoolChanged refreshes tags', async (t) => {
  let clock = NOW;
  const storage = makeMemoryStorage();
  const pool = new Set(['accOsc']);
  let fiveRem = 0;
  const verdicts = [];
  const ops = [];

  const cli = {
    isAvailable: () => true,
    pelicanActive: async () => null,
    pelicanStartFingerprint: async (id) => {
      ops.push(`start:${id}`);
      const item = verdicts.shift() || scoredItem(id);
      return { id: `b-${ops.length}`, finishedAt: clock, items: [item] };
    },
    pelicanGet: async () => null,
    apiServiceRemove: async (ids) => { for (const id of ids) pool.delete(id); },
    apiServiceAdd: async (ids) => { for (const id of ids) pool.add(id); },
    accountTagsUpdate: async () => {},
    accountGroupAdd: async () => ({ ok: false, skipped: true }),
    accountGroupRemove: async () => ({ ok: true }),
  };

  const iq = createCodexIqMonitor({
    storage,
    cli,
    now: () => clock,
    random: () => 0,
    pollBatchMs: 0,
    getAccounts: () => [
      { id: 'accOsc', label: 'accOsc', inApiPool: pool.has('accOsc'), isApiKeyAccount: false, excluded: false, fiveHour: { valid: true, remaining: fiveRem } },
    ],
    isManaged: () => true,
  });
  t.after(() => iq.dispose());
  await iq.setConfig({ maxRetestAttempts: 6, confirmDegradedStreak: 2, recoveryRequiredStreak: 3 });

  // Initial stagger & enter retesting (with sufficient quota).
  fiveRem = 60;
  assert.equal((await iq.runTick()).reason, 'idle');
  clock += 30 * MIN;
  verdicts.push(scoredItem('accOsc', { verdict: 'same_family', modelId: 'gpt-5.6-luna' }));
  assert.equal((await iq.runTick()).verdict, 'degraded');
  assert.equal(iq.snapshot().accounts.accOsc.status, 'retesting');

  // While 5h remaining is valid and < 5% (0% and 4%), retesting MUST skip!
  clock += 2 * MIN;
  fiveRem = 0;
  assert.equal((await iq.runTick()).reason, 'idle');
  fiveRem = 4;
  assert.equal((await iq.runTick()).reason, 'idle');
  assert.equal(ops.length, 1);

  // At 5%, retesting resumes. Oscillate pass/pass/degraded/pass/pass/degraded -> hits maxRetestAttempts=6 -> quarantine!
  fiveRem = 5;
  verdicts.push(
    scoredItem('accOsc', { verdict: 'match', modelId: 'gpt-6.3-astra' }), // attempt 1: pass 1
    scoredItem('accOsc', { verdict: 'match', modelId: 'gpt-6.3-astra' }), // attempt 2: pass 2
    scoredItem('accOsc', { verdict: 'same_family', modelId: 'gpt-5.6-luna' }), // attempt 3: degraded 1
    scoredItem('accOsc', { verdict: 'match', modelId: 'gpt-6.3-astra' }), // attempt 4: pass 1
    scoredItem('accOsc', { verdict: 'match', modelId: 'gpt-6.3-astra' }), // attempt 5: pass 2
    scoredItem('accOsc', { verdict: 'same_family', modelId: 'gpt-5.6-luna' }), // attempt 6: maxRetestAttempts -> quarantine
  );
  for (let i = 0; i < 6; i++) {
    clock += 2 * MIN;
    await iq.runTick();
  }
  assert.equal(iq.snapshot().accounts.accOsc.status, 'quarantined');
  assert.equal(iq.snapshot().accounts.accOsc.quarantineCount, 1);
  assert.equal(iq.snapshot().accounts.accOsc.retestAttempts, 0);

  // Verify reviving also skips valid < 5% quota.
  clock += 3 * DAY;
  fiveRem = 2;
  assert.equal((await iq.runTick()).reason, 'idle');
  assert.equal(iq.snapshot().accounts.accOsc.status, 'reviving');

  // Verify controller onPoolChanged immediately triggers refresh so updated Cockpit tags appear on cards!
  const dir = mkdtempSync(join(tmpdir(), 'codex-r2-tags-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'config.toml');
  const laPath = join(dir, 'codex_local_access.json');
  writeFileSync(cfgPath, 'model_provider = "codex_local_access"\n', 'utf8');
  writeFileSync(laPath, JSON.stringify({ enabled: true, port: 2945, accountIds: ['codex_t1'] }), 'utf8');

  let cockpitTags = [];
  let cockpitCalls = 0;
  const ctrlStorage = makeMemoryStorage({ 'codex-panel-preferences': { source: 'cockpit' } });
  const ctrlMock = makeOrcaMock(ctrlStorage);
  const ctrl = createCodexController(ctrlMock.orca, {
    codexConfigPath: cfgPath,
    localAccessPath: laPath,
    enableIqMonitor: true,
    now: () => clock,
    cockpitCli: {
      isAvailable: () => true,
      pelicanActive: async () => null,
      pelicanStartFingerprint: async (id) => ({
        id: 'b-tag',
        finishedAt: clock,
        items: [scoredItem(id, { verdict: 'same_family', modelId: 'gpt-5.6-luna' })],
      }),
      pelicanGet: async () => null,
      apiServiceRemove: async () => {},
      apiServiceAdd: async () => {},
      accountTagsUpdate: async (_ids, { add = [] }) => { cockpitTags = [...new Set([...cockpitTags, ...add])]; },
      accountGroupAdd: async () => ({ ok: false, skipped: true }),
      accountGroupRemove: async () => ({ ok: true }),
    },
    run: async () => ({ codex: { accounts: [], activeAccountId: null, systemDefault: { hasAuth: false, authKind: 'none' } }, rateLimits: {} }),
    readCockpit: async () => {
      cockpitCalls += 1;
      return {
        activeAccountId: null,
        accounts: [{
          id: 'codex_t1', email: 't1@example.test', planType: 'plus', tags: [...cockpitTags],
          usage: { status: 'ok', updatedAt: clock, session: { usedPercent: 10, resetsAt: clock + DAY }, weekly: { usedPercent: 10, resetsAt: clock + DAY } },
        }],
      };
    },
  });
  t.after(() => ctrl.dispose());
  await ctrl.refresh(false, false);
  const callsBefore = cockpitCalls;
  await ctrl.iqTestAccount('codex_t1');
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(cockpitCalls > callsBefore, 'expected onPoolChanged to refresh Cockpit account tags');
  const after = await ctrl.read();
  assert.ok(after.accounts.find((a) => a.id === 'codex_t1').tags.includes('弱智'));
});

test('ensureCockpitSilentGroup creates disabled-refresh group transactionally, stays idempotent, and rejects non-v1 schemas', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-groups-sqlite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Missing DB returns unavailable cleanly without throwing.
  const missingRes = await ensureCockpitSilentGroup({ dbPath: join(dir, 'nope.sqlite') });
  assert.deepEqual(missingRes, { ok: false, reason: 'unavailable' });

  // Build realistic Cockpit v1 schema with one pre-existing group.
  const dbPath = join(dir, 'account_groups.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA user_version = 1;
    CREATE TABLE collections (scope TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE account_groups (
      scope TEXT NOT NULL, source INTEGER NOT NULL, position INTEGER NOT NULL,
      group_id TEXT, name_key TEXT, sort_order INTEGER, metadata TEXT NOT NULL, has_members INTEGER NOT NULL,
      PRIMARY KEY(scope, source, position)
    );
    CREATE TABLE group_members (
      scope TEXT NOT NULL, source INTEGER NOT NULL, position INTEGER NOT NULL,
      member_position INTEGER NOT NULL, account_key TEXT, payload TEXT NOT NULL,
      PRIMARY KEY(scope, source, position, member_position),
      FOREIGN KEY(scope, source, position)
        REFERENCES account_groups(scope, source, position) ON DELETE CASCADE
    );
  `);
  db.prepare('INSERT INTO collections (scope, state) VALUES (?, ?)').run(
    'codex_account_groups.json',
    JSON.stringify({ revision: 7, complete: false, present: false, source: 0, stamp: null, offset: 0, position: 0 }),
  );
  db.prepare(
    'INSERT INTO account_groups (scope, source, position, group_id, name_key, sort_order, metadata, has_members) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
  ).run('codex_account_groups.json', 0, 0, 'grp_existing', '默认组', 1, JSON.stringify({ id: 'grp_existing', name: '默认组', sortOrder: 1 }));
  db.close();

  const created = await ensureCockpitSilentGroup({ groupName: '降智隔离', dbPath, now: () => 1_800_000_001_000 });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.groupId, 'grp_1800000001000_iq');
  assert.equal(created.revision, 8);

  const checkDb = new DatabaseSync(dbPath, { readOnly: true });
  const row = checkDb.prepare('SELECT position, sort_order, has_members, name_key, metadata FROM account_groups WHERE group_id = ?').get(created.groupId);
  assert.equal(row.position, 1);
  assert.equal(row.sort_order, 2);
  assert.equal(row.has_members, 1);
  assert.equal(row.name_key, '降智隔离');
  const meta = JSON.parse(row.metadata);
  assert.equal(meta.quotaAutoRefreshMinutes, -1);
  assert.equal(meta.name, '降智隔离');
  assert.equal(meta.sortOrder, 2);
  assert.equal(meta.createdAt, 1_800_000_001_000);
  const colAfter = JSON.parse(checkDb.prepare('SELECT state FROM collections WHERE scope = ?').get('codex_account_groups.json').state);
  assert.equal(colAfter.revision, 8);
  assert.equal(colAfter.complete, true);
  assert.equal(colAfter.present, true);
  checkDb.close();

  // Second call is idempotent.
  const second = await ensureCockpitSilentGroup({ groupName: ' 降智隔离 ', dbPath, now: () => 1_800_000_002_000 });
  assert.deepEqual(second, { ok: true, created: false, groupId: 'grp_1800000001000_iq' });

  // Non-v1 schema must abort safely without altering data.
  const badPath = join(dir, 'bad_schema.sqlite');
  const badDb = new DatabaseSync(badPath);
  badDb.exec('PRAGMA user_version = 2; CREATE TABLE collections (scope TEXT PRIMARY KEY, state TEXT NOT NULL);');
  badDb.close();
  const badRes = await ensureCockpitSilentGroup({ groupName: '降智隔离', dbPath: badPath });
  assert.deepEqual(badRes, { ok: false, reason: 'unsupported_schema' });
});

test('IQ monitor auto-ensures silent group on boot & quarantine, reconciles external quarantine tags idempotently, and retests only non-quarantined degraded accounts', async (t) => {
  let clock = NOW;
  const logs = [];
  const ops = [];
  const storage = makeMemoryStorage();
  let groupExists = false;
  let ensureCalls = 0;

  const accountRows = [
    { id: 'extQ', label: 'extQ', inApiPool: false, isApiKeyAccount: false, tags: ['弱智', '隔离3天'], fiveHour: { valid: true, remaining: 80 } },
    { id: 'degOut', label: 'degOut', inApiPool: false, isApiKeyAccount: false, tags: ['弱智'], fiveHour: { valid: true, remaining: 80 } },
    { id: 'degIn', label: 'degIn', inApiPool: true, isApiKeyAccount: false, tags: ['弱智'], fiveHour: { valid: true, remaining: 80 } },
    { id: 'apiKeyDeg', label: 'apiKeyDeg', inApiPool: false, isApiKeyAccount: true, tags: ['弱智', '隔离3天'], fiveHour: null },
  ];

  const cli = {
    isAvailable: () => true,
    pelicanActive: async () => null,
    pelicanStartFingerprint: async (id) => {
      ops.push(`start:${id}`);
      return { id: `b-${ops.length}`, finishedAt: clock, items: [scoredItem(id)] };
    },
    pelicanGet: async () => null,
    apiServiceRemove: async () => {},
    apiServiceAdd: async () => {},
    accountTagsUpdate: async () => {},
    accountGroupsList: async () => ({
      supported: true,
      groups: groupExists ? [{ name: '降智隔离' }] : [],
    }),
    accountGroupAdd: async (g, ids) => {
      ops.push(`gadd:${g}:${ids.join(',')}:${groupExists}`);
      return { ok: groupExists };
    },
    accountGroupRemove: async () => ({ ok: true }),
  };

  const iq = createCodexIqMonitor({
    storage,
    cli,
    now: () => clock,
    random: () => 0,
    pollBatchMs: 0,
    getAccounts: () => accountRows,
    isManaged: () => true,
    ensureSilentGroup: async ({ groupName }) => {
      ensureCalls += 1;
      ops.push(`ensure:${groupName}`);
      groupExists = true;
      return { ok: true, created: true, groupId: 'grp_mock_iq', revision: 2 };
    },
    onLog: (e) => logs.push(e),
  });
  t.after(() => iq.dispose());

  // 1. scheduleLoop auto-creates silent group on initial false detection.
  iq.start();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(ensureCalls, 1);
  assert.equal(iq.snapshot().quarantineGroupStatus.exists, true);

  // 2. reconcileExternalState adopts only non-API out-of-pool accounts with 隔离3天, and stays idempotent.
  const rec1 = await iq.reconcileExternalState(clock);
  assert.deepEqual(rec1, { adoptedCount: 1, adoptedIds: ['extQ'] });
  assert.equal(iq.snapshot().accounts.extQ.status, 'quarantined');
  assert.equal(iq.snapshot().accounts.extQ.quarantineUntil, clock + 3 * DAY);
  const rec2 = await iq.reconcileExternalState(clock + 1000);
  assert.deepEqual(rec2, { adoptedCount: 0, adoptedIds: [] });
  assert.equal(logs.filter((l) => l.message.includes('自动纳管存量隔离账号')).length, 1);

  // 3. retestAllDegraded skips quarantined extQ & API key by default, queues degOut & degIn serially.
  const retest = await iq.retestAllDegraded();
  assert.equal(retest.success, true);
  assert.equal(retest.queuedCount, 2);
  assert.deepEqual(retest.queuedIds, ['degOut', 'degIn']);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.ok(ops.includes('start:degOut'));
  assert.equal(ops.includes('start:extQ'), false);
  // Second queued item remains in priorityQueue until next tick (concurrency = 1).
  assert.deepEqual(iq.snapshot().queuedIds, ['degIn']);

  // 4. includeQuarantined: true explicitly queues extQ too.
  const retestAll = await iq.retestAllDegraded({ includeQuarantined: true });
  assert.equal(retestAll.queuedCount, 3);
  assert.ok(retestAll.queuedIds.includes('extQ'));
  await new Promise((resolve) => setTimeout(resolve, 25));

  // 5. No non-quarantined degraded accounts -> clear hint message.
  accountRows[1].tags = [];
  accountRows[2].tags = [];
  const emptyRetest = await iq.retestAllDegraded();
  assert.equal(emptyRetest.success, true);
  assert.equal(emptyRetest.queuedCount, 0);
  assert.match(emptyRetest.message, /满 3 天后自动复测/);

  // 6. When group disappears before enterQuarantine, monitor auto-ensures before calling accountGroupAdd.
  groupExists = false;
  await iq.setConfig({ quarantineGroup: '降智隔离', confirmDegradedStreak: 1 });
  const qTarget = { id: 'degFresh', label: 'degFresh', inApiPool: true, isApiKeyAccount: false, tags: [], fiveHour: { valid: true, remaining: 80 } };
  accountRows.push(qTarget);
  const verdicts = [
    scoredItem('degFresh', { verdict: 'same_family', modelId: 'gpt-5.6-luna' }),
    scoredItem('degFresh', { verdict: 'same_family', modelId: 'gpt-5.6-luna' }),
  ];
  cli.pelicanStartFingerprint = async (id) => ({ id: `bf-${id}`, finishedAt: clock, items: [verdicts.shift()] });
  await iq.testAccountNow('degFresh');
  await iq.testAccountNow('degFresh');
  assert.equal(iq.snapshot().accounts.degFresh.status, 'quarantined');
  assert.equal(ensureCalls >= 2, true);
  assert.ok(ops.includes('gadd:降智隔离:degFresh:true'));

  // 7. Controller forwards tags into iqMonitor so reconcileExternalState works end-to-end.
  const dir = mkdtempSync(join(tmpdir(), 'codex-iq-tags-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfgPath = join(dir, 'config.toml');
  const laPath = join(dir, 'codex_local_access.json');
  writeFileSync(cfgPath, 'model_provider = "codex_local_access"\n', 'utf8');
  writeFileSync(laPath, JSON.stringify({ enabled: true, port: 2945, accountIds: [] }), 'utf8');
  const ctrlMock = makeOrcaMock(makeMemoryStorage({ 'codex-panel-preferences': { source: 'cockpit' } }));
  const ctrl = createCodexController(ctrlMock.orca, {
    codexConfigPath: cfgPath,
    localAccessPath: laPath,
    enableIqMonitor: true,
    now: () => clock,
    ensureSilentGroup: async () => ({ ok: true, created: true, groupId: 'grp_ctrl_iq', revision: 1 }),
    cockpitCli: {
      isAvailable: () => true,
      pelicanActive: async () => null,
      pelicanStartFingerprint: async (id) => ({ id: 'b-ctrl', finishedAt: clock, items: [scoredItem(id)] }),
      pelicanGet: async () => null,
      apiServiceRemove: async () => {},
      apiServiceAdd: async () => {},
      accountTagsUpdate: async () => {},
      accountGroupAdd: async () => ({ ok: true }),
      accountGroupRemove: async () => ({ ok: true }),
    },
    run: async () => ({ codex: { accounts: [], activeAccountId: null, systemDefault: { hasAuth: false, authKind: 'none' } }, rateLimits: {} }),
    readCockpit: async () => ({
      activeAccountId: null,
      accounts: [{
        id: 'codex_ext_q', email: 'extq@example.test', planType: 'plus', tags: ['弱智', '隔离3天'],
        usage: { status: 'ok', updatedAt: clock, session: { usedPercent: 10, resetsAt: clock + DAY }, weekly: { usedPercent: 10, resetsAt: clock + DAY } },
      }],
    }),
  });
  t.after(() => ctrl.dispose());
  await ctrl.refresh(false, false);
  const retestCtrl = await ctrl.iqRetestAllDegraded();
  assert.equal(retestCtrl.queuedCount, 0);
  const afterCtrl = await ctrl.read();
  assert.equal(afterCtrl.iq.accounts.codex_ext_q.status, 'quarantined');
  const ensureCtrl = await ctrl.iqEnsureSilentGroup();
  assert.equal(ensureCtrl.success, true);
});

test('resolveCockpitCliPath and createCockpitCli discover custom installs, PATH, COCKPIT_CLI_PATH dir, extraDirs, and give actionable error', async () => {
  // ProgramFiles
  assert.equal(
    resolveCockpitCliPath({
      platform: 'win32',
      env: { PROGRAMFILES: 'C:\\Program Files' },
      exists: (p) => p === 'C:\\Program Files\\Cockpit Tools\\cockpit-cli-bundled.exe',
    }),
    'C:\\Program Files\\Cockpit Tools\\cockpit-cli-bundled.exe',
  );
  // PATH
  assert.equal(
    resolveCockpitCliPath({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32;E:\\Bin\\Cockpit' },
      exists: (p) => p === 'E:\\Bin\\Cockpit\\cockpit-cli-bundled.exe',
    }),
    'E:\\Bin\\Cockpit\\cockpit-cli-bundled.exe',
  );
  // COCKPIT_CLI_PATH as directory
  assert.equal(
    resolveCockpitCliPath({
      platform: 'win32',
      env: { COCKPIT_CLI_PATH: 'F:\\CustomCockpit' },
      exists: (p) => p === 'F:\\CustomCockpit\\cockpit-cli-bundled.exe',
    }),
    'F:\\CustomCockpit\\cockpit-cli-bundled.exe',
  );
  // extraDirs with legacy cockpit-cli.exe filename
  assert.equal(
    resolveCockpitCliPath({
      platform: 'win32',
      env: {},
      extraDirs: ['D:\\Apps\\Cockpit Tools'],
      exists: (p) => p === 'D:\\Apps\\Cockpit Tools\\cockpit-cli.exe',
    }),
    'D:\\Apps\\Cockpit Tools\\cockpit-cli.exe',
  );

  // createCockpitCli falls back to async discoverInstallDirs when sync lookup misses, then caches it
  const invoked = [];
  let discoverCalls = 0;
  const discoveredBin = 'D:\\Tools\\Cockpit Tools\\cockpit-cli-bundled.exe';
  const cli = createCockpitCli({
    platform: 'win32',
    env: {},
    exists: (p) => p === discoveredBin,
    discoverInstallDirs: async () => {
      discoverCalls += 1;
      return ['D:\\Tools\\Cockpit Tools'];
    },
    execCli: async (bin, args) => {
      invoked.push({ bin, args });
      return { stdout: 'null' };
    },
  });
  assert.equal(cli.isAvailable(), false);
  assert.equal(await cli.pelicanActive(), null);
  assert.equal(discoverCalls, 1);
  assert.equal(cli.isAvailable(), true);
  assert.equal(invoked[0].bin, discoveredBin);
  await cli.pelicanActive();
  assert.equal(discoverCalls, 1, 'cached discovered dir should avoid re-probing');

  // Missing everywhere -> actionable message + negative cache prevents hammering
  let missDiscoverCalls = 0;
  let clock = NOW;
  const missingCli = createCockpitCli({
    platform: 'win32',
    env: {},
    exists: () => false,
    now: () => clock,
    discoverInstallDirs: async () => {
      missDiscoverCalls += 1;
      return [];
    },
    execCli: async () => ({ stdout: 'null' }),
  });
  await assert.rejects(() => missingCli.pelicanActive(), /升级至最新版.*COCKPIT_CLI_PATH/);
  await assert.rejects(() => missingCli.pelicanActive(), /升级至最新版.*COCKPIT_CLI_PATH/);
  assert.equal(missDiscoverCalls, 1, 'negative cache should suppress immediate re-probe');
  clock += 5 * 60_000 + 1;
  await assert.rejects(() => missingCli.pelicanActive(), /升级至最新版.*COCKPIT_CLI_PATH/);
  assert.equal(missDiscoverCalls, 2);
});
