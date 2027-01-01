import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasHealthyQ1Fallback } from './src/core/concurrency-policy.mjs';
import { findLatestLmfpdPackageDir, loadLmfpdExports, runBoundedSamples } from './src/providers/codex/lmfpd-batch-runner.mjs';
import {
  defaultRunLmfpdBatch,
  discoverQ1Account,
  formatExecFileError,
  formatShortQ1AccountId,
  isAllowedQ1AccountId,
  resolveJsRuntime,
  resolveNpmInstallSpec,
  sanitizeQ1Config,
} from './src/providers/codex/q1-monitor.mjs';
import {
  classifyLmfpdSample,
  createCockpitCli,
  createQ1Monitor,
  evaluateQ1Round,
  readQ1ApiKey,
  readQ1ProviderInfo,
} from './src/worker.mjs';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const MISSING_PROVIDERS_PATH = join(tmpdir(), 'rotator-test-nonexistent-providers.json');

function makeMemoryStorage(initial = null) {
  const map = new Map(initial ? Object.entries(initial) : []);
  return {
    map,
    async get(k) { return map.has(k) ? structuredClone(map.get(k)) : undefined; },
    async set(k, v) { map.set(k, structuredClone(v)); },
  };
}

function makeFakePoolCli({
  accounts = [],
  initialMembers = [],
  failAdd = null,
  failRemove = null,
  failMembers = null,
  ignoreRemoveEffect = false,
  ignoreAddEffect = false,
} = {}) {
  const memberMap = new Map();
  for (const m of initialMembers) {
    if (typeof m === 'string') {
      memberMap.set(m, { accountId: m, mode: 'codex', paused: false, sourceAccountId: null });
    } else if (m?.accountId) {
      memberMap.set(m.accountId, {
        accountId: m.accountId,
        mode: m.mode || 'codex',
        paused: Boolean(m.paused),
        sourceAccountId: m.sourceAccountId ?? null,
      });
    }
  }
  const calls = [];
  return {
    calls,
    memberMap,
    isAvailable: () => true,
    async listAccounts(platform = 'codex') {
      calls.push({ op: 'listAccounts', platform });
      return accounts.map((a) => ({ ...a }));
    },
    async listApiServiceMembers() {
      calls.push({ op: 'listApiServiceMembers' });
      if (failMembers) throw failMembers instanceof Error ? failMembers : new Error(String(failMembers));
      return [...memberMap.values()].map((m) => ({ ...m }));
    },
    async addApiServiceMembers(ids) {
      calls.push({ op: 'addApiServiceMembers', ids: [...ids] });
      if (failAdd) throw failAdd instanceof Error ? failAdd : new Error(String(failAdd));
      if (!ignoreAddEffect) {
        for (const id of ids) {
          memberMap.set(id, { accountId: id, mode: 'codex', paused: false, sourceAccountId: null });
        }
      }
      return { ok: true };
    },
    async removeApiServiceMembers(ids) {
      calls.push({ op: 'removeApiServiceMembers', ids: [...ids] });
      if (failRemove) throw failRemove instanceof Error ? failRemove : new Error(String(failRemove));
      if (!ignoreRemoveEffect) {
        for (const id of ids) memberMap.delete(id);
      }
      return { ok: true };
    },
  };
}

test('cockpit-cli wraps listAccounts, listApiServiceMembers, addApiServiceMembers, removeApiServiceMembers with strict validation', async () => {
  const seen = [];
  const cli = createCockpitCli({
    cliPath: 'mock-cockpit-cli.exe',
    execCli: async (_bin, args) => {
      seen.push(args);
      if (args[0] === 'list' && args[1] === 'codex') {
        return {
          stdout: JSON.stringify([
            { id: 'codex_oauth_1', email: 'user@example.test', plan: 'plus', tags: 'main' },
            { id: 'codex_apikey_demo1', email: 'api-key-demo1', plan: 'API_KEY', tags: '' },
            { id: '--bad-id', email: 'x@example.test', plan: 'plus', tags: '' },
          ]),
        };
      }
      if (args[0] === 'api-service' && args[1] === 'members') {
        return {
          stdout: JSON.stringify([
            { accountId: 'codex_oauth_1', mode: 'codex', paused: false, sourceAccountId: 'src_1' },
            { accountId: 'codex_apikey_demo1', mode: 'codex', paused: true },
            { bad: true },
          ]),
        };
      }
      if (args[0] === 'api-service' && (args[1] === 'add' || args[1] === 'remove')) {
        return { stdout: JSON.stringify({ ok: true }) };
      }
      throw new Error(`unexpected args: ${args.join(' ')}`);
    },
  });

  const listed = await cli.listAccounts('codex');
  assert.deepEqual(listed, [
    { id: 'codex_oauth_1', email: 'user@example.test', plan: 'plus', tags: 'main' },
    { id: 'codex_apikey_demo1', email: 'api-key-demo1', plan: 'API_KEY', tags: '' },
  ]);

  const members = await cli.listApiServiceMembers();
  assert.deepEqual(members, [
    { accountId: 'codex_oauth_1', mode: 'codex', paused: false, sourceAccountId: 'src_1' },
    { accountId: 'codex_apikey_demo1', mode: 'codex', paused: true, sourceAccountId: null },
  ]);

  await cli.addApiServiceMembers(['codex_apikey_demo1']);
  await cli.removeApiServiceMembers(['codex_apikey_demo1']);
  assert.deepEqual(seen.slice(-2), [
    ['api-service', 'add', 'codex_apikey_demo1', '--json'],
    ['api-service', 'remove', 'codex_apikey_demo1', '--json'],
  ]);

  await assert.rejects(() => cli.addApiServiceMembers([]), /缺少账号 ID/);
  await assert.rejects(() => cli.removeApiServiceMembers(['--flag']), /无效的账号 ID/);
  await assert.rejects(() => cli.listAccounts('codex;rm'), /无效的 platform 参数/);
  await assert.rejects(() => cli.listAccounts('--bad'), /无效的 platform 参数/);

  const badJsonCli = createCockpitCli({
    cliPath: 'mock-cockpit-cli.exe',
    execCli: async () => ({ stdout: 'not-json' }),
  });
  await assert.rejects(() => badJsonCli.listApiServiceMembers(), /非 JSON/);
});

test('readQ1ApiKey follows env -> Q1_API_KEY -> codex_model_providers.json priority cleanly', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'q1-providers-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providersPath = join(dir, 'codex_model_providers.json');
  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', deletedAt: 123, apiKeys: [{ apiKey: 'deleted-key' }] },
    { name: 'q1', apiKeys: [{ apiKey: 'file-q1-key' }] },
  ]), 'utf8');

  assert.equal(readQ1ApiKey({ env: { ANTHROPIC_API_KEY: 'env-anth', Q1_API_KEY: 'env-q1' }, providersPath }), 'env-anth');
  assert.equal(readQ1ApiKey({ env: { Q1_API_KEY: 'env-q1' }, providersPath }), 'env-q1');
  assert.equal(readQ1ApiKey({ env: {}, providersPath }), 'file-q1-key');
  assert.equal(readQ1ApiKey({ env: {}, providersPath: join(dir, 'missing.json') }), null);
});

test('readQ1ProviderInfo detects legacy loopback proxy URL without exposing secrets or query keys', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'q1-legacy-url-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providersPath = join(dir, 'codex_model_providers.json');

  assert.deepEqual(readQ1ProviderInfo(join(dir, 'missing.json')), {
    found: false,
    currentBaseUrl: null,
    cockpitBaseUrl: null,
    legacyProxyUrlDetected: false,
  });

  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', deletedAt: 12345, baseUrl: 'https://deleted.example.com/v1', apiKey: 'DEL-SECRET' },
    { name: 'Q1', baseUrl: 'http://127.0.0.1:28473/v1/?api_key=TOP-SECRET', apiKey: 'TOP-SECRET-1', apiKeys: [{ apiKey: 'TOP-SECRET-2' }] },
  ]), 'utf8');
  const legacy = readQ1ProviderInfo(providersPath);
  assert.equal(legacy.found, true);
  assert.equal(legacy.legacyProxyUrlDetected, true);
  assert.equal(legacy.cockpitBaseUrl, 'http://127.0.0.1:28473/v1');
  assert.doesNotMatch(JSON.stringify(legacy), /SECRET/);

  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', baseUrl: 'https://api.example.com/v1', apiKeys: [{ apiKey: 'UPSTREAM-SECRET' }] },
  ]), 'utf8');
  const clean = readQ1ProviderInfo(providersPath);
  assert.equal(clean.found, true);
  assert.equal(clean.legacyProxyUrlDetected, false);
  assert.equal(clean.cockpitBaseUrl, 'https://api.example.com/v1');
  assert.doesNotMatch(JSON.stringify(clean), /SECRET/);
});

test('q1 account discovery and hard safety guard strictly allow only API_KEY accounts and reject OAuth accounts', () => {
  const oauth = { id: 'codex_oauth_abc', email: 'u@example.test', plan: 'plus', tags: '' };
  const key1 = { id: 'codex_apikey_demo_alpha_1', email: 'api-key-1', plan: 'API_KEY', tags: '' };
  const key2 = { id: 'codex_apikey_demo_beta_2', email: 'api-key-2', plan: 'API_KEY', tags: '' };

  // Single API_KEY account auto-binds cleanly.
  const single = discoverQ1Account([oauth, key1], null, '');
  assert.equal(single.accountId, key1.id);
  assert.equal(single.source, 'auto_single');

  // Multiple API_KEY accounts prefer customRoutingRules.isBackup === true.
  const backup = discoverQ1Account(
    [oauth, key1, key2],
    { customRoutingRules: [{ accountId: key2.id, isBackup: true }] },
    '',
  );
  assert.equal(backup.accountId, key2.id);
  assert.equal(backup.source, 'auto_backup');

  // Ambiguous multiple API_KEY accounts fail closed (accountId: null).
  const ambig = discoverQ1Account([oauth, key1, key2], null, '');
  assert.equal(ambig.accountId, null);
  assert.equal(ambig.ambiguous, true);
  assert.equal(ambig.source, 'ambiguous');

  // Hard guard rejects ordinary OAuth accounts even when explicitly configured.
  assert.equal(isAllowedQ1AccountId(oauth.id, [oauth, key1]), false);
  assert.equal(isAllowedQ1AccountId(oauth.id, []), false);
  assert.equal(isAllowedQ1AccountId('codex_apikey_fake', [{ id: 'codex_apikey_fake', plan: 'plus' }]), false);
  assert.equal(isAllowedQ1AccountId(key1.id, [oauth, key1]), true);
  assert.equal(isAllowedQ1AccountId('api-key-custom', [{ id: 'api-key-custom', plan: 'API_KEY' }]), true);

  const rejected = discoverQ1Account([oauth, key1], null, oauth.id);
  assert.equal(rejected.accountId, null);
  assert.equal(rejected.source, 'invalid_config');

  // Short masked display omits long body.
  assert.equal(formatShortQ1AccountId('codex_apikey_demo_alpha_1'), 'apikey_…lpha_1');

  // sanitizeQ1Config drops legacy proxy fields and honors checkIntervalMinutes.
  const sanitized = sanitizeQ1Config({
    proxyPort: 28473,
    blockedModelPatterns: ['gpt-*'],
    checkIntervalMinutes: 45,
    upstreamBaseUrl: 'https://api.example.com/v1',
  });
  assert.equal(Object.hasOwn(sanitized, 'proxyPort'), false);
  assert.equal(Object.hasOwn(sanitized, 'blockedModelPatterns'), false);
  assert.equal(sanitized.intervalMinMinutes, 45);
  assert.equal(sanitized.intervalMaxMinutes, 45);
});

test('classifyLmfpdSample and evaluateQ1Round handle pass, degraded, not_model, and errors cleanly', () => {
  assert.equal(classifyLmfpdSample({ prediction: 'gpt-6.3-astra' }, 'gpt-6.3-astra'), 'pass');
  assert.equal(classifyLmfpdSample({ prediction: 'gpt-5.6-luna' }, 'gpt-6.3-astra'), 'degraded');
  assert.equal(classifyLmfpdSample({ prediction: 'gpt-6.3-astra', reason: 'not_model' }, 'gpt-6.3-astra'), 'degraded');
  assert.equal(classifyLmfpdSample({ prediction: null, decision: 'not_model', reason: '规律' }, 'gpt-6.3-astra'), 'degraded');
  assert.equal(classifyLmfpdSample({ prediction: null, error: 'HTTP 502' }, 'gpt-6.3-astra'), 'error');

  const round = evaluateQ1Round([
    { prediction: 'gpt-6.3-astra', firstByteMs: 2000 },
    { prediction: 'gpt-6.3-astra', firstByteMs: 3000 },
    { prediction: 'gpt-5.6-luna', firstByteMs: 4000 },
    { prediction: null, decision: 'not_model', firstByteMs: 1000 },
    { prediction: null, error: 'timeout' },
  ], 'gpt-6.3-astra');
  assert.equal(round.validCount, 4);
  assert.equal(round.passCount, 2);
  assert.equal(round.degradedCount, 2);
  assert.equal(round.errorCount, 1);
  assert.deepEqual(round.degradedModels, ['gpt-5.6-luna', 'not_model']);
  assert.equal(round.avgTtftMs, 2500);
});

test('q1Monitor pool membership lifecycle: auto remove/add with verification, no false removal, failure fail-closed, reconcile & manual actions', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_demo_pool_1';
  const oauthId = 'codex_oauth_never_touch';
  const fakeCli = makeFakePoolCli({
    accounts: [
      { id: oauthId, email: 'user@example.test', plan: 'plus', tags: '' },
      { id: keyId, email: 'api-key-demo', plan: 'API_KEY', tags: '' },
    ],
    initialMembers: [oauthId, keyId],
  });
  const storage = makeMemoryStorage({
    'codex-q1-state': { status: 'unknown', config: { upstreamBaseUrl: 'https://api.example.com/v1' } },
  });
  const logs = [];
  const notifs = [];
  const roundQueue = [];

  const passRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 2500 }));
  const degradedRound = () => [
    ...Array.from({ length: 4 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 2500 })),
    { prediction: 'gpt-5.6-luna', firstByteMs: 3200 },
  ];
  const errRound = () => Array.from({ length: 5 }, () => ({ prediction: null, error: 'HTTP 502' }));

  const monitor = createQ1Monitor({
    storage,
    cockpitCli: fakeCli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'super-secret-q1-key',
    now: () => clock,
    random: () => 0,
    runBatch: async () => roundQueue.shift() || passRound(),
    onLog: (e) => logs.push(e),
    notify: (title, body) => notifs.push({ title, body }),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  assert.equal(monitor.snapshot().accountId, keyId);
  assert.equal(monitor.snapshot().inPool, true);
  assert.equal(monitor.snapshot().linked, true);

  // 1. Initial tick schedules random 30-60m delay.
  assert.equal((await monitor.runTick()).reason, 'scheduled_initial');

  // 2. Normal 2x5 all pass -> stays ok and inPool: true.
  clock += 30 * MIN;
  roundQueue.push(passRound(), passRound());
  const rPass = await monitor.runTick();
  assert.equal(rPass.outcome, 'pass');
  assert.equal(monitor.snapshot().status, 'ok');
  assert.equal(monitor.snapshot().inPool, true);
  assert.equal(fakeCli.memberMap.has(keyId), true);

  // 3. All-error rounds -> inconclusive, NEVER removes from pool.
  clock += 30 * MIN;
  roundQueue.push(errRound(), errRound());
  const rInc = await monitor.runTick();
  assert.equal(rInc.outcome, 'inconclusive');
  assert.equal(fakeCli.memberMap.has(keyId), true);

  // 4. Round 1/2 degraded, Round 3 pass -> near_miss, NEVER removes from pool!
  clock += 30 * MIN;
  roundQueue.push(passRound(), degradedRound(), passRound());
  const rNear = await monitor.runTick();
  assert.equal(rNear.outcome, 'near_miss');
  assert.equal(monitor.snapshot().status, 'near_miss');
  assert.equal(monitor.snapshot().inPool, true);
  assert.equal(fakeCli.memberMap.has(keyId), true);
  assert.ok(logs.some((l) => l.kind === 'near_miss'));

  // 5. Round 1/2 degraded, Round 3 degraded -> calls removeApiServiceMembers([keyId]) and verifies inPool: false!
  clock += 30 * MIN;
  roundQueue.push(degradedRound(), passRound(), degradedRound());
  const rBlock = await monitor.runTick();
  assert.equal(rBlock.outcome, 'blocked');
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(monitor.snapshot().gptBlocked, true);
  assert.equal(fakeCli.memberMap.has(keyId), false);
  assert.equal(fakeCli.memberMap.has(oauthId), true, 'ordinary OAuth account must never be removed');
  assert.equal(monitor.snapshot().nextCheckAt, clock + 120 * MIN);
  assert.equal(notifs.length, 1);

  // 6. Still degraded at 120m -> stays out of pool.
  clock += 120 * MIN;
  roundQueue.push(passRound(), degradedRound());
  assert.equal((await monitor.runTick()).outcome, 'still_blocked');
  assert.equal(monitor.snapshot().inPool, false);

  // 7. Recovery at next 120m -> calls addApiServiceMembers([keyId]) and verifies inPool: true!
  clock += 120 * MIN;
  roundQueue.push(passRound(), passRound());
  const rRec = await monitor.runTick();
  assert.equal(rRec.outcome, 'recover');
  assert.equal(monitor.snapshot().status, 'ok');
  assert.equal(monitor.snapshot().inPool, true);
  assert.equal(fakeCli.memberMap.has(keyId), true);
  assert.equal(notifs.length, 2);

  // 8. Manual block & unblock synchronize pool membership cleanly.
  const mb = await monitor.manualBlock();
  assert.equal(mb.success, true);
  assert.equal(mb.inPool, false);
  assert.equal(fakeCli.memberMap.has(keyId), false);
  const mu = await monitor.manualUnblock();
  assert.equal(mu.success, true);
  assert.equal(mu.inPool, true);
  assert.equal(fakeCli.memberMap.has(keyId), true);

  // 9. setConfig rejects ordinary OAuth accountId without altering config or calling CLI mutations.
  const rejectOauth = await monitor.setConfig({ accountId: oauthId });
  assert.equal(rejectOauth.success, false);
  assert.equal(monitor.snapshot().config.accountId, '');

  // 10. Never leaks API key into storage, logs, or snapshot.
  assert.doesNotMatch(JSON.stringify([...storage.map.entries()]), /super-secret-q1-key/);
  assert.doesNotMatch(JSON.stringify(logs), /super-secret-q1-key/);
  assert.doesNotMatch(JSON.stringify(monitor.snapshot()), /super-secret-q1-key/);
});

test('q1Monitor fails closed when removeApiServiceMembers fails or verification disagrees (never lies about inPool)', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_fail_test';
  const failCli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'api-key-fail', plan: 'API_KEY', tags: '' }],
    initialMembers: [keyId],
    failRemove: new Error('CLI_REMOVE_DENIED'),
  });
  const passRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 1000 }));
  const badRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-5.6-luna', firstByteMs: 1000 }));

  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { status: 'ok', config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: failCli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'unused-key',
    now: () => clock,
    random: () => 0,
    runBatch: async () => (roundQueue.shift() || passRound()),
  });
  const roundQueue = [badRound(), badRound(), badRound()];
  t.after(() => monitor.dispose());
  await monitor.ready;

  const autoRes = await monitor.runCheck({ manual: true });
  assert.equal(autoRes.outcome, 'blocked');
  assert.equal(monitor.snapshot().inPool, true, 'must retain real inPool: true when remove fails');
  assert.match(monitor.snapshot().poolActionError || '', /CLI_REMOVE_DENIED/);

  const manualRes = await monitor.manualBlock();
  assert.equal(manualRes.success, false);
  assert.equal(manualRes.inPool, true);

  // Also verify post-command mismatch (CLI returns ok without actually removing from members).
  const silentCli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'api-key-silent', plan: 'API_KEY', tags: '' }],
    initialMembers: [keyId],
    ignoreRemoveEffect: true,
  });
  const monMismatch = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { status: 'ok', config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: silentCli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'unused-key',
    now: () => clock,
  });
  t.after(() => monMismatch.dispose());
  await monMismatch.ready;
  const mismatchRes = await monMismatch.manualBlock();
  assert.equal(mismatchRes.success, false);
  assert.equal(mismatchRes.inPool, true);
  assert.match(monMismatch.snapshot().poolActionError || '', /仍包含/);
});

test('q1Monitor reconciles persisted blocked state on boot when live check still shows inPool: true', async (t) => {
  const keyId = 'codex_apikey_reconcile_1';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'api-key-rec', plan: 'API_KEY', tags: '' }],
    initialMembers: [keyId],
  });
  const mon = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { status: 'blocked', config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'unused-key',
    now: () => NOW,
  });
  t.after(() => mon.dispose());
  await mon.ready;

  assert.equal(mon.snapshot().inPool, false);
  assert.equal(cli.memberMap.has(keyId), false);
  assert.equal(cli.calls.filter((c) => c.op === 'removeApiServiceMembers').length, 1);

  // Subsequent refresh does not loop forever even if account were re-added later in same blocked episode.
  cli.memberMap.set(keyId, { accountId: keyId, mode: 'codex', paused: false, sourceAccountId: null });
  await mon.refreshPoolState({ reconcile: true });
  assert.equal(cli.calls.filter((c) => c.op === 'removeApiServiceMembers').length, 1);
});

test('q1Monitor auto-prefills non-loopback upstream URL, ignores loopback, and flags legacyProxyUrlDetected', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'q1-upstream-prefill-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nonLoopbackProviders = join(dir, 'providers-real.json');
  const loopbackProviders = join(dir, 'providers-loopback.json');
  writeFileSync(nonLoopbackProviders, JSON.stringify([
    { name: 'q1', baseUrl: 'https://api.example.com/v1', apiKeys: [{ apiKey: 'SECRET' }] },
  ]), 'utf8');
  writeFileSync(loopbackProviders, JSON.stringify([
    { name: 'q1', baseUrl: 'http://127.0.0.1:28473/v1', apiKeys: [{ apiKey: 'SECRET' }] },
  ]), 'utf8');

  const monEmpty = createQ1Monitor({
    storage: makeMemoryStorage(),
    providersPath: join(dir, 'missing.json'),
    localAccessPath: null,
    resolveApiKey: () => 'unused',
    runBatch: async () => [],
  });
  t.after(() => monEmpty.dispose());
  await monEmpty.ready;
  const missingRes = await monEmpty.runCheck({ manual: true });
  assert.equal(missingRes.reason, 'missing_upstream_url');
  assert.equal(monEmpty.snapshot().status, 'unknown');

  const monPrefill = createQ1Monitor({
    storage: makeMemoryStorage(),
    providersPath: nonLoopbackProviders,
    localAccessPath: null,
    resolveApiKey: () => 'unused',
    runBatch: async () => [],
  });
  t.after(() => monPrefill.dispose());
  await monPrefill.ready;
  assert.equal(monPrefill.snapshot().config.upstreamBaseUrl, 'https://api.example.com/v1');
  assert.equal(monPrefill.snapshot().legacyProxyUrlDetected, false);

  const monLoopback = createQ1Monitor({
    storage: makeMemoryStorage(),
    providersPath: loopbackProviders,
    localAccessPath: null,
    resolveApiKey: () => 'unused',
    runBatch: async () => [],
  });
  t.after(() => monLoopback.dispose());
  await monLoopback.ready;
  assert.equal(monLoopback.snapshot().config.upstreamBaseUrl, '');
  assert.equal(monLoopback.snapshot().legacyProxyUrlDetected, true);
  assert.equal(monLoopback.snapshot().cockpitBaseUrl, 'http://127.0.0.1:28473/v1');
  assert.equal(hasHealthyQ1Fallback({ ...monLoopback.snapshot(), status: 'ok', inPool: true }), false);
});

test('hasHealthyQ1Fallback enforces inPool === true, not blocked, no legacy proxy URL, and ok/near_miss status', () => {
  assert.equal(hasHealthyQ1Fallback({ status: 'ok', inPool: true, legacyProxyUrlDetected: false }), true);
  assert.equal(hasHealthyQ1Fallback({ status: 'near_miss', inPool: true, legacyProxyUrlDetected: false }), true);
  assert.equal(hasHealthyQ1Fallback({ status: 'ok', inPool: false, legacyProxyUrlDetected: false }), false);
  assert.equal(hasHealthyQ1Fallback({ status: 'ok', inPool: null, legacyProxyUrlDetected: false }), false);
  assert.equal(hasHealthyQ1Fallback({ status: 'ok', inPool: true, legacyProxyUrlDetected: true }), false);
  assert.equal(hasHealthyQ1Fallback({ status: 'blocked', inPool: true, legacyProxyUrlDetected: false }), false);
  assert.equal(hasHealthyQ1Fallback({ status: 'unknown', inPool: true, legacyProxyUrlDetected: false }), false);
  assert.equal(hasHealthyQ1Fallback({ status: 'ok', inPool: true, gptBlocked: true, legacyProxyUrlDetected: false }), false);
});

test('lmfpd runner warmup/loader, pure Node runtime resolution, and retry diagnostics stay intact', async (t) => {
  const q1Src = readFileSync(new URL('./src/providers/codex/q1-monitor.mjs', import.meta.url), 'utf8');
  assert.match(q1Src, /'lmfpd@latest',\s*'--help'/);
  assert.doesNotMatch(q1Src, /'lmfpd@latest',\s*'--version'/);

  const runnerSrc = readFileSync(new URL('./src/providers/codex/lmfpd-batch-runner.mjs', import.meta.url), 'utf8');
  assert.equal(/\bBun\./.test(runnerSrc), false, 'lmfpd-batch-runner.mjs must not depend on Bun.* APIs');

  const dir = mkdtempSync(join(tmpdir(), 'lmfpd-loader-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const cliSentinel = join(dir, 'fpd-js-executed.txt');
  writeFileSync(join(binDir, 'fpd.js'), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(cliSentinel)}, 'BOOM');\nexport function runDetection() {}\n`, 'utf8');
  writeFileSync(join(binDir, 'fpd-aaa111.js'), 'export function runDetection() { return 1; }\nexport async function readDetector() { return 2; }\nexport function serializeResult() { return "{}"; }\n', 'utf8');
  writeFileSync(join(binDir, 'fpd-bbb222.js'), 'const po = () => ({}); const ssd = () => true; export{po as parseOptions,ssd as supportsSharedDetector};\n', 'utf8');
  const loaded = await loadLmfpdExports(dir);
  assert.equal(existsSync(cliSentinel), false);
  assert.equal(typeof loaded.runDetection, 'function');

  const cacheRoot = mkdtempSync(join(tmpdir(), 'lmfpd-cache-order-'));
  t.after(() => rmSync(cacheRoot, { recursive: true, force: true }));
  const makePkg = (rel) => {
    const pkgDir = join(cacheRoot, rel, 'node_modules', 'lmfpd');
    mkdirSync(join(pkgDir, 'data'), { recursive: true });
    mkdirSync(join(pkgDir, 'bin'), { recursive: true });
    writeFileSync(join(pkgDir, 'data', 'unified_bank.json'), '{}', 'utf8');
    return pkgDir;
  };
  const bunxDir = makePkg('bunx-1234-lmfpd');
  assert.equal(findLatestLmfpdPackageDir(null, { cacheRoot }), bunxDir);
  const nodeDir = makePkg('orca-rotator-lmfpd');
  assert.equal(findLatestLmfpdPackageDir(null, { cacheRoot }), nodeDir);

  const orcaExec = 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\resources\\runtime\\bun-aot\\orca-runtime.exe';
  assert.equal(resolveJsRuntime({ platform: 'win32', execPath: orcaExec, env: {}, exists: (p) => p === orcaExec }), null);
  const specFromOrca = resolveNpmInstallSpec({
    platform: 'win32',
    execPath: orcaExec,
    env: {},
    cacheDir: 'C:\\Temp\\lmfpd',
    exists: (p) => p === 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js' || p === 'C:\\Program Files\\nodejs\\node.exe' || p === orcaExec,
  });
  assert.equal(specFromOrca?.kind, 'npm-cli');
  assert.equal(specFromOrca?.cmd, 'C:\\Program Files\\nodejs\\node.exe');

  const longCmd = `Command failed: node ${'x'.repeat(500)}/lmfpd-batch-runner.mjs`;
  const msgTimeout = formatExecFileError(Object.assign(new Error(longCmd), { killed: true, signal: 'SIGTERM', code: null }), '', '');
  assert.ok(msgTimeout.length <= 400);
  assert.match(msgTimeout, /killed=true/);
  assert.match(msgTimeout, /signal=SIGTERM/);

  let active = 0;
  let maxActive = 0;
  const results = await runBoundedSamples(
    4,
    async (signal, idx) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (idx === 1) {
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true }));
        }
        await new Promise((r) => setTimeout(r, 10));
        return { prediction: 'gpt-6.3-astra', decision: 'match', reason: 'ok', error: null, firstByteMs: 10, throughput: 10, responseModel: 'gpt-6.3-astra' };
      } finally {
        active -= 1;
      }
    },
    { concurrency: 2, sampleTimeoutMs: 120 },
  );
  assert.ok(maxActive <= 2);
  assert.match(results[1].error, /sample_timeout_120ms/);

  let calls = 0;
  const resOk = await defaultRunLmfpdBatch({
    endpoint: 'https://api.example.com/v1',
    model: 'gpt-6.3-astra',
    samples: 1,
    apiKey: 'secret-token-xyz',
    pkgDirOverride: 'C:\\fake-pkg',
    runtimeOverride: { kind: 'node', cmd: 'node' },
    retryDelayMs: 5,
    sleepFn: async () => {},
    execFileFn: (_cmd, _args, _opts, cb) => {
      calls += 1;
      if (calls === 1) {
        cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', 'transient timeout');
        return;
      }
      cb(null, JSON.stringify({ ok: true, results: [{ prediction: 'gpt-6.3-astra' }] }), '');
    },
  });
  assert.equal(calls, 2);
  assert.equal(resOk.length, 1);
});

test('batch_error shortens nextCheckAt to 10-15 minutes without removing q1 from pool', async (t) => {
  const clock = NOW;
  const keyId = 'codex_apikey_err_test';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'api-key-err', plan: 'API_KEY', tags: '' }],
    initialMembers: [keyId],
  });
  const logs = [];
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { status: 'ok', config: { upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'unused-key',
    now: () => clock,
    random: () => 0.5,
    runBatch: async () => { throw new Error('lmfpd 批测执行失败：[killed=true, signal=SIGTERM] boom'); },
    onLog: (e) => logs.push(e),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  const res = await monitor.runCheck({ manual: true });
  assert.equal(res.reason, 'batch_error');
  assert.equal(monitor.snapshot().inPool, true);
  assert.equal(cli.memberMap.has(keyId), true);
  const deltaMin = (monitor.snapshot().nextCheckAt - clock) / MIN;
  assert.ok(deltaMin >= 10 && deltaMin <= 15);
  assert.ok(logs.some((l) => l.message.includes('q1 测智异常（不误封）') && l.message.includes('signal=SIGTERM')));
});
