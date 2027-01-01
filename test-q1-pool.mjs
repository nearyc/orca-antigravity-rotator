import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildOAuthStandbySignal } from './src/providers/codex/controller.mjs';
import { hasHealthyQ1Fallback, summarizePlatformPool } from './src/core/concurrency-policy.mjs';
import { findLatestLmfpdPackageDir, loadLmfpdExports, runBoundedSamples } from './src/providers/codex/lmfpd-batch-runner.mjs';
import {
  DEFAULT_Q1_CONFIG,
  defaultRunLmfpdBatch,
  discoverQ1Account,
  formatExecFileError,
  formatShortQ1AccountId,
  isAllowedQ1AccountId,
  resolveAdaptiveCadence,
  resolveEffectiveThresholds,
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
  readQ1ProviderSnapshot,
  sanitizeSafeErrorMessage,
  validateUpstreamBaseUrl,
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
    baseUrlErrorCode: 'missing_upstream_url',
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
    'codex-q1-state': { status: 'unknown', upstreamSource: 'manual', config: { poolMode: 'always_in_pool', upstreamBaseUrl: 'https://api.example.com/v1' } },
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

  // 8. Manual block marks blocked & removes; manualUnblock refuses blocked (P1-6) until 2x clean recovery verifies health!
  const mb = await monitor.manualBlock();
  assert.equal(mb.success, true);
  assert.equal(mb.inPool, false);
  assert.equal(fakeCli.memberMap.has(keyId), false);
  const muBlocked = await monitor.manualUnblock();
  assert.equal(muBlocked.success, false);
  assert.equal(muBlocked.error, 'Q1_NOT_VERIFIED_HEALTHY');
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(fakeCli.memberMap.has(keyId), false);
  roundQueue.push(passRound(), passRound());
  const rRec2 = await monitor.runCheck({ manual: true });
  assert.equal(rRec2.outcome, 'recover');
  assert.equal(monitor.snapshot().inPool, true);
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
      'codex-q1-state': { status: 'ok', upstreamSource: 'manual', config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' } },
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
  assert.match(monitor.snapshot().poolActionError || '', /CLI_EXEC_ERROR/);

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
      'codex-q1-state': { status: 'ok', upstreamSource: 'manual', config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' } },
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
      'codex-q1-state': { status: 'blocked', upstreamSource: 'manual', config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' } },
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
  assert.equal(monPrefill.snapshot().upstreamMode, 'auto');
  assert.equal(monPrefill.snapshot().config.upstreamBaseUrl, '');
  assert.equal(monPrefill.snapshot().cockpitBaseUrl, 'https://api.example.com/v1');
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
      'codex-q1-state': { status: 'ok', upstreamSource: 'manual', config: { upstreamBaseUrl: 'https://api.example.com/v1' } },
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
  assert.ok(logs.some((l) => l.message.includes('q1 测智异常（不误封）') && l.message.includes('LMFPD_TIMEOUT')));
});

// ==================== L1 R2 Counterexample Tests (P1-1 ~ P1-8) ====================

test('R2 P1-1: in-flight check completing after manualBlock is discarded (never calls add, stays blocked & out of pool)', async (t) => {
  const keyId = 'codex_apikey_epoch_1';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'api-key-ep', plan: 'API_KEY', tags: '' }],
    initialMembers: [keyId],
  });
  let resolveBatch;
  const batchStarted = new Promise((res) => {
    var mark = res;
    globalThis.__q1MarkStarted = mark;
  });
  const batchPromise = new Promise((res) => { resolveBatch = res; });
  const logs = [];
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { boundAccountId: keyId, status: 'blocked', upstreamSource: 'manual', config: { enabled: true, poolMode: 'always_in_pool', upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
    random: () => 0,
    onLog: (e) => logs.push(e),
    runBatch: async () => {
      globalThis.__q1MarkStarted();
      return batchPromise;
    },
  });
  t.after(() => { delete globalThis.__q1MarkStarted; monitor.dispose(); });
  await monitor.ready;
  assert.equal(monitor.snapshot().inPool, false);

  const checkPromise = monitor.runCheck({ manual: true });
  await batchStarted;

  // User manually confirms block while the recovery check is still in flight.
  cli.memberMap.set(keyId, { accountId: keyId, mode: 'codex', paused: false, sourceAccountId: null });
  const manualRes = await monitor.manualBlock();
  assert.equal(manualRes.success, true);
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(monitor.snapshot().status, 'blocked');

  // Old in-flight batch returns ALL PASS -> MUST be discarded!
  resolveBatch(Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 500 })));
  const staleRes = await checkPromise;
  assert.equal(staleRes.discarded, true);
  assert.equal(cli.calls.filter((c) => c.op === 'addApiServiceMembers').length, 0);
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().inPool, false);
  assert.ok(logs.some((l) => l.message.includes('已丢弃')));
});

test('R2 P1-2: switching accountId from blocked A to healthy B wipes state and never removes B', async (t) => {
  const idA = 'codex_apikey_old_a';
  const idB = 'codex_apikey_new_b';
  const cli = makeFakePoolCli({
    accounts: [
      { id: idA, email: 'a', plan: 'API_KEY', tags: '' },
      { id: idB, email: 'b', plan: 'API_KEY', tags: '' },
    ],
    initialMembers: [idB],
  });
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: idA,
        status: 'blocked',
        pendingPoolAction: 'remove',
        blockedAt: NOW - 1000,
        lastPoolActionError: 'old err',
        upstreamSource: 'manual',
        config: { enabled: true, accountId: idA, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  const sw = await monitor.setConfig({ accountId: idB });
  assert.equal(sw.success, true);
  assert.equal(cli.calls.filter((c) => c.op === 'removeApiServiceMembers').length, 0);
  const snap = monitor.snapshot();
  assert.equal(snap.boundAccountId, idB);
  assert.equal(snap.status, 'unknown');
  assert.equal(snap.pendingPoolAction, null);
  assert.equal(snap.blockedAt, null);
  assert.equal(snap.poolActionError, null);
  assert.equal(snap.inPool, true);
  assert.equal(cli.memberMap.has(idB), true);
});

test('R2 P1-3: empty/non-JSON/non-array members throw; timeout sets inPool=null; paused member fails hasHealthyQ1Fallback', async (t) => {
  for (const stdout of ['', '   ', 'not-json', '{}', 'null', '{"foo":1}']) {
    const badCli = createCockpitCli({
      cliPath: 'mock-cli.exe',
      execCli: async () => ({ stdout }),
    });
    await assert.rejects(() => badCli.listApiServiceMembers(), /CLI_EMPTY_OUTPUT|CLI_INVALID_JSON|CLI_INVALID_MEMBERS/);
  }

  const keyId = 'codex_apikey_pause_1';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'p', plan: 'API_KEY', tags: '' }],
    initialMembers: [{ accountId: keyId, mode: 'codex', paused: true }],
  });
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { boundAccountId: keyId, status: 'ok', upstreamSource: 'manual', config: { enabled: true, poolMode: 'always_in_pool', upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  assert.equal(monitor.snapshot().inPool, true);
  assert.equal(monitor.snapshot().poolPaused, true);
  assert.equal(monitor.snapshot().poolRoutable, false);
  assert.equal(hasHealthyQ1Fallback(monitor.snapshot()), false);

  // Now simulate members timeout -> inPool MUST become null (never retain old true!).
  const timeoutCli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'p', plan: 'API_KEY', tags: '' }],
    initialMembers: [keyId],
    failMembers: Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }),
  });
  const monTimeout = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { boundAccountId: keyId, status: 'ok', upstreamSource: 'manual', config: { enabled: true, poolMode: 'always_in_pool', upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: timeoutCli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
  });
  t.after(() => monTimeout.dispose());
  await monTimeout.ready;
  assert.equal(monTimeout.snapshot().inPool, null);
  assert.equal(monTimeout.snapshot().poolPaused, null);
  assert.equal(monTimeout.snapshot().poolRoutable, false);
  assert.equal(hasHealthyQ1Fallback(monTimeout.snapshot()), false);
});

test('R2 P1-4: pendingPoolAction retries failed remove and failed add without lying about status', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_pending_1';
  let failRemove = true;
  let failAdd = true;
  const memberMap = new Map([[keyId, { accountId: keyId, mode: 'codex', paused: false, sourceAccountId: null }]]);
  const cli = {
    isAvailable: () => true,
    async listAccounts() { return [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }]; },
    async listApiServiceMembers() { return [...memberMap.values()]; },
    async removeApiServiceMembers(ids) {
      if (failRemove) throw new Error('REMOVE_BUSY');
      for (const id of ids) memberMap.delete(id);
      return { ok: true };
    },
    async addApiServiceMembers(ids) {
      if (failAdd) throw new Error('ADD_BUSY');
      for (const id of ids) memberMap.set(id, { accountId: id, mode: 'codex', paused: false, sourceAccountId: null });
      return { ok: true };
    },
  };
  const badRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-5.6-luna', firstByteMs: 500 }));
  const passRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 500 }));
  const queue = [badRound(), badRound(), badRound()];
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { boundAccountId: keyId, status: 'ok', upstreamSource: 'manual', config: { enabled: true, poolMode: 'always_in_pool', upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    random: () => 0,
    runBatch: async () => queue.shift() || passRound(),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // 1. Degraded confirmed but remove fails -> pendingPoolAction='remove', inPool still true, summary NEVER says 已移出!
  await monitor.runCheck({ manual: true });
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().pendingPoolAction, 'remove');
  assert.equal(monitor.snapshot().inPool, true);
  assert.match(monitor.snapshot().summary, /移出失败/);
  assert.doesNotMatch(monitor.snapshot().summary, /已移出/);
  const poolEval = summarizePlatformPool('codex', { checkedAt: clock, accounts: [], q1: monitor.snapshot() }, clock);
  assert.match(poolEval.q1.summary, /移出失败/);
  assert.doesNotMatch(poolEval.q1.summary, /已移出/);

  // 2. Retry after 2m succeeds -> removes from pool and clears pendingPoolAction.
  failRemove = false;
  clock += 3 * MIN;
  await monitor.runTick();
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(monitor.snapshot().pendingPoolAction, null);

  // 3. Recovery passes 2x5 in always_in_pool but add fails -> status='ok', inPool=false, gptBlocked=true, pendingPoolAction='add', then retries and re-adds!
  queue.push(passRound(), passRound());
  await monitor.runCheck({ manual: true });
  assert.equal(monitor.snapshot().status, 'ok');
  assert.equal(monitor.snapshot().pendingPoolAction, 'add');
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(monitor.snapshot().gptBlocked, true);
  assert.equal(hasHealthyQ1Fallback(monitor.snapshot()), false);
  assert.match(monitor.snapshot().summary, /移回失败/);

  failAdd = false;
  clock += 3 * MIN;
  await monitor.runTick();
  assert.equal(monitor.snapshot().status, 'ok');
  assert.equal(monitor.snapshot().pendingPoolAction, null);
  assert.equal(monitor.snapshot().inPool, true);
});

test('R2 P1-5: recovery requires >= 2 full-sample clean rounds (even when normalRounds=1) and refuses partial timeouts', async (t) => {
  const keyId = 'codex_apikey_rec_strict';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  let callIndex = 0;
  const rounds = [
    // Attempt 1: 1 pass + 4 timeout -> MUST NOT recover!
    [
      { prediction: 'gpt-6.3-astra', firstByteMs: 500 },
      { prediction: null, error: 'timeout' },
      { prediction: null, error: 'timeout' },
      { prediction: null, error: 'timeout' },
      { prediction: null, error: 'timeout' },
    ],
    // Attempt 2: round 1 clean (5/5), round 2 has 1 error -> MUST NOT recover!
    Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 500 })),
    [
      ...Array.from({ length: 4 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 500 })),
      { prediction: null, error: 'timeout' },
    ],
    // Attempt 3: 2 consecutive full 5/5 clean rounds -> RECOVERS and adds back!
    Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 500 })),
    Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 500 })),
  ];
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'blocked',
        upstreamSource: 'manual',
        config: { enabled: true, poolMode: 'always_in_pool', normalRounds: 1, samplesPerRound: 5, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
    runBatch: async () => rounds[callIndex++],
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  const r1 = await monitor.runCheck({ manual: true });
  assert.equal(r1.outcome, 'blocked_inconclusive');
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(callIndex, 1, 'round 1 failure should stop early without wasting round 2');

  const r2 = await monitor.runCheck({ manual: true });
  assert.equal(r2.outcome, 'blocked_inconclusive');
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(cli.calls.filter((c) => c.op === 'addApiServiceMembers').length, 0);

  const r3 = await monitor.runCheck({ manual: true });
  assert.equal(r3.outcome, 'recover');
  assert.equal(monitor.snapshot().status, 'ok');
  assert.equal(monitor.snapshot().inPool, true);
});

test('R2 P1-6 & P1-7: strict 3-entry URL validation, migration scrub, auto recovery after fix, and atomic (baseUrl, apiKey) pairing', async (t) => {
  for (const bad of [
    'http://127.0.0.1:28473/v1',
    'http://localhost:28473/v1',
    'http://0.0.0.0:28473/v1',
    'http://[::1]:28473/v1',
    'https://api.example.com/v1?api_key=SECRET',
    'https://user:pass@api.example.com/v1',
    'https://api.example.com/v1#frag',
  ]) {
    assert.equal(validateUpstreamBaseUrl(bad).ok, false, `must reject ${bad}`);
  }
  assert.equal(validateUpstreamBaseUrl('https://api.example.com/v1/').normalizedUrl, 'https://api.example.com/v1');

  const dir = mkdtempSync(join(tmpdir(), 'q1-r2-auto-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providersPath = join(dir, 'codex_model_providers.json');
  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', baseUrl: 'http://127.0.0.1:28473/v1', apiKeys: [{ apiKey: 'key-old-1' }] },
  ]), 'utf8');

  const sentCalls = [];
  const storage = makeMemoryStorage({
    'codex-q1-state': {
      status: 'unknown',
      upstreamSource: 'manual',
      config: { enabled: true, upstreamBaseUrl: 'https://user:pass@api.example.com/v1?api_key=LEAK_ME' },
    },
  });
  const monitor = createQ1Monitor({
    storage,
    providersPath,
    localAccessPath: null,
    env: {},
    now: () => NOW,
    runBatch: async ({ endpoint, apiKey }) => {
      sentCalls.push({ endpoint, apiKey });
      return Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 100 }));
    },
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // Migration scrubbed unsafe persisted URL and did not echo LEAK_ME.
  assert.equal(monitor.snapshot().config.upstreamBaseUrl, '');
  assert.doesNotMatch(JSON.stringify(storage.map.get('codex-q1-state')), /LEAK_ME|user:pass/);
  assert.doesNotMatch(monitor.snapshot().lastError || '', /LEAK_ME|user:pass/);

  // setConfig rejects loopback & credential URLs.
  assert.equal((await monitor.setConfig({ upstreamBaseUrl: 'http://127.0.0.1:28473/v1' })).code, 'loopback_upstream_forbidden');
  assert.equal((await monitor.setConfig({ upstreamBaseUrl: 'https://api.example.com/v1?api_key=SECRET' })).code, 'unsafe_upstream_url');

  // Auto mode rejects loopback Cockpit URL without calling runBatch.
  assert.equal((await monitor.runCheck({ manual: true })).reason, 'loopback_upstream_forbidden');
  assert.equal(sentCalls.length, 0);

  // Fixing Cockpit record to new URL + new Key resumes immediately and sends NEW key ONLY to NEW URL!
  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', baseUrl: 'https://v2.example.com/v1', apiKeys: [{ apiKey: 'key-new-2' }] },
  ]), 'utf8');
  const okCheck = await monitor.runCheck({ manual: true });
  assert.equal(okCheck.outcome, 'pass');
  assert.deepEqual(sentCalls.map((c) => c.endpoint), ['https://v2.example.com/v1', 'https://v2.example.com/v1']);
  assert.deepEqual(sentCalls.map((c) => c.apiKey), ['key-new-2', 'key-new-2']);
  assert.equal(readQ1ProviderSnapshot(providersPath).baseUrl, 'https://v2.example.com/v1');
});

test('R2 P1-8: CLI timeout/exec errors containing absolute Windows paths are mapped to safe codes with zero path leakage', async (t) => {
  const rawWinPath = 'C:\\Users\\demo\\AppData\\Local\\Cockpit Tools\\cockpit-cli-bundled.exe';
  const timeoutMsg = sanitizeSafeErrorMessage(
    Object.assign(new Error(`Command failed: ${rawWinPath} api-service remove codex_apikey_x`), { killed: true, signal: 'SIGTERM', code: null }),
  );
  assert.equal(timeoutMsg, 'CLI_TIMEOUT: cockpit-cli 执行超时');

  const keyId = 'codex_apikey_errpath_1';
  const timeoutCli = createCockpitCli({
    cliPath: rawWinPath,
    execCli: async () => {
      throw Object.assign(new Error(`Command failed: ${rawWinPath} api-service members --json`), { killed: true, signal: 'SIGTERM', code: null });
    },
  });
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { boundAccountId: keyId, status: 'ok', upstreamSource: 'manual', config: { enabled: true, accountId: keyId, upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: timeoutCli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  const snap = monitor.snapshot();
  assert.equal(snap.inPool, null);
  assert.match(snap.poolActionError || '', /CLI_TIMEOUT/);
  const poolEval = summarizePlatformPool('codex', { checkedAt: NOW, accounts: [], q1: snap }, NOW);
  const serialized = JSON.stringify({ snap, q1Policy: poolEval.q1 });
  assert.equal(serialized.includes('Cockpit Tools'), false);
  assert.equal(serialized.includes('cockpit-cli-bundled.exe'), false);
  assert.equal(serialized.includes('C:\\\\Users'), false);
});

// ==================== STOP-PATCH 6 Fail-Closed Closure Tests ====================

test('STOP-PATCH #1: legacy upstreamBaseUrl without upstreamSource=manual resets to auto; cross-origin Cockpit key is refused', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'q1-sp1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providersPath = join(dir, 'codex_model_providers.json');
  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', baseUrl: 'https://cockpit-real.example.com/v1', apiKeys: [{ apiKey: 'cockpit-secret-key' }] },
  ]), 'utf8');

  // 1. Legacy saved URL lacking upstreamSource: 'manual' must reset to '' / 'auto'.
  const storageLegacy = makeMemoryStorage({
    'codex-q1-state': {
      status: 'unknown',
      config: { enabled: true, upstreamBaseUrl: 'https://stale-auto.example.com/v1' },
    },
  });
  const monLegacy = createQ1Monitor({
    storage: storageLegacy,
    providersPath,
    localAccessPath: null,
    env: {},
    now: () => NOW,
  });
  t.after(() => monLegacy.dispose());
  await monLegacy.ready;
  assert.equal(monLegacy.snapshot().config.upstreamBaseUrl, '');
  assert.equal(monLegacy.snapshot().upstreamSource, 'auto');
  assert.equal(monLegacy.snapshot().upstreamMode, 'auto');
  assert.equal(storageLegacy.map.get('codex-q1-state').upstreamSource, 'auto');

  // 2. Manual override with different origin from Cockpit q1 refuses sending Cockpit key.
  let batchCalled = false;
  const monCross = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        status: 'unknown',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://evil-override.example.com/v1' },
      },
    }),
    providersPath,
    localAccessPath: null,
    env: {},
    now: () => NOW,
    runBatch: async () => { batchCalled = true; return []; },
  });
  t.after(() => monCross.dispose());
  await monCross.ready;
  const res = await monCross.runCheck({ manual: true });
  assert.equal(res.skipped, 'upstream_key_origin_mismatch');
  assert.equal(batchCalled, false);
});

test('STOP-PATCH #2: degraded retest cancels pending add action; changed provider fingerprint drops stale pending add', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_sp2_1';
  let failAdd = true;
  const memberMap = new Map();
  const cli = {
    isAvailable: () => true,
    async listAccounts() { return [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }]; },
    async listApiServiceMembers() { return [...memberMap.values()]; },
    async addApiServiceMembers(ids) {
      if (failAdd) throw new Error('ADD_FAIL');
      for (const id of ids) memberMap.set(id, { accountId: id, mode: 'codex', paused: false, sourceAccountId: null });
      return { ok: true };
    },
    async removeApiServiceMembers(ids) {
      for (const id of ids) memberMap.delete(id);
      return { ok: true };
    },
  };
  const passRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 100 }));
  const badRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-5.6-luna', firstByteMs: 100 }));
  const queue = [passRound(), passRound(), badRound()];
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { boundAccountId: keyId, status: 'blocked', upstreamSource: 'manual', config: { enabled: true, poolMode: 'always_in_pool', upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key-v1',
    now: () => clock,
    random: () => 0,
    runBatch: async () => queue.shift() || passRound(),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // Recovery passes but add fails -> status='ok', pendingPoolAction = 'add'.
  await monitor.runCheck({ manual: true });
  assert.equal(monitor.snapshot().pendingPoolAction, 'add');
  assert.equal(monitor.snapshot().status, 'ok');

  // Fresh degraded retest (2+1 confirm rounds) while account is out of pool -> immediately clears 'add' and sets blocked!
  queue.push(badRound(), badRound(), badRound());
  await monitor.runCheck({ manual: true });
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().pendingPoolAction, null);

  // Genuine fingerprint-mismatch test: always_in_pool + status='ok' + out of pool + failAdd=false + stale fingerprint.
  // If fingerprint comparison were removed from processPendingPoolActionLocked, addApiServiceMembers WOULD be called and fail this test!
  let fpAddCalled = 0;
  const fpCli = {
    async listAccounts() { return [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }]; },
    async listApiServiceMembers() { return []; },
    async addApiServiceMembers(ids) { fpAddCalled += 1; return { ok: true, ids }; },
    async removeApiServiceMembers() { return { ok: true }; },
  };
  const monFp = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'ok',
        pendingPoolAction: 'add',
        pendingActionFingerprint: 'old-stale-fp',
        upstreamSource: 'manual',
        config: { enabled: true, poolMode: 'always_in_pool', upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: fpCli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key-v2',
    now: () => clock,
  });
  t.after(() => monFp.dispose());
  await monFp.ready;
  assert.equal(monFp.snapshot().pendingPoolAction, null, 'stale pending add must be dropped on fingerprint mismatch');
  assert.equal(fpAddCalled, 0, 'must NOT call addApiServiceMembers on fingerprint mismatch');
});

test('STOP-PATCH #3: scheduled check re-verifies nextCheckAt inside lock; any setConfig field change bumps stateEpoch', async (t) => {
  const clock = NOW;
  const keyId = 'codex_apikey_sp3_1';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [keyId],
  });
  let resolveBatch;
  let markStarted;
  const started = new Promise((r) => { markStarted = r; });
  const batchPromise = new Promise((r) => { resolveBatch = r; });
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'ok',
        nextCheckAt: clock + 30 * MIN,
        upstreamSource: 'manual',
        config: { enabled: true, model: 'gpt-6.3-astra', upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    random: () => 0,
    runBatch: async () => { markStarted(); return batchPromise; },
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // 1. Scheduled check before nextCheckAt returns skipped: 'not_due' without calling runBatch.
  const notDue = await monitor.runCheck({ manual: false, trigger: 'scheduled' });
  assert.equal(notDue.skipped, 'not_due');
  assert.equal(notDue.ran, false);

  // 2. Manual check starts in flight; changing model in setConfig bumps stateEpoch and discards stale batch!
  const checkP = monitor.runCheck({ manual: true });
  await started;
  const cfgRes = await monitor.setConfig({ model: 'gpt-6.4-next' });
  assert.equal(cfgRes.success, true);
  resolveBatch(Array.from({ length: 5 }, () => ({ prediction: 'gpt-5.6-luna', firstByteMs: 100 })));
  const discarded = await checkP;
  assert.equal(discarded.discarded, true);
  // P1-4: changing model in setConfig resets status to 'unknown' and clears stale health!
  assert.equal(monitor.snapshot().status, 'unknown');
  assert.equal(monitor.snapshot().lastHealthyCheckedAt, null);
  assert.equal(cli.calls.filter((c) => c.op === 'removeApiServiceMembers').length, 0);
});

test('STOP-PATCH #4: listAccounts failure preserves boundAccountId, status, pendingPoolAction, sets inPool=null, and pauses pool writes', async (t) => {
  const keyId = 'codex_apikey_sp4_1';
  let listShouldFail = true;
  let removeCalls = 0;
  const memberMap = new Map([[keyId, { accountId: keyId, mode: 'codex', paused: false, sourceAccountId: null }]]);
  const cli = {
    isAvailable: () => true,
    async listAccounts() {
      if (listShouldFail) throw new Error('LIST_DOWN');
      return [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }];
    },
    async listApiServiceMembers() { return [...memberMap.values()]; },
    async removeApiServiceMembers(ids) {
      removeCalls += 1;
      for (const id of ids) memberMap.delete(id);
      return { ok: true };
    },
    async addApiServiceMembers(ids) {
      for (const id of ids) memberMap.set(id, { accountId: id, mode: 'codex', paused: false, sourceAccountId: null });
      return { ok: true };
    },
  };
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'blocked',
        pendingPoolAction: 'remove',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // Preserves binding, status, pending action; inPool is null; ZERO writes while listAccounts is failing.
  assert.equal(monitor.snapshot().boundAccountId, keyId);
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().pendingPoolAction, 'remove');
  assert.equal(monitor.snapshot().inPool, null);
  assert.equal(removeCalls, 0);
  const blockWhileDown = await monitor.manualBlock();
  assert.equal(blockWhileDown.success, false);
  assert.equal(removeCalls, 0);

  // Once listAccounts recovers, pending remove executes and clears cleanly!
  listShouldFail = false;
  await monitor.refreshPoolState({ allowPendingRetry: true });
  assert.equal(removeCalls, 1);
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(monitor.snapshot().pendingPoolAction, null);
});

test('STOP-PATCH #5: inPool === null 3-state wording is consistent ("待核实") across q1-monitor, policy, and highlights', () => {
  const q1UnknownSnap = {
    status: 'blocked',
    gptBlocked: true,
    inPool: null,
    poolPaused: null,
    poolRoutable: false,
    pendingPoolAction: 'remove',
    accountId: 'codex_apikey_sp5',
    legacyProxyUrlDetected: false,
    lastCheckedAt: NOW,
  };
  const pool = summarizePlatformPool('codex', { checkedAt: NOW, accounts: [], q1: q1UnknownSnap }, NOW);
  assert.equal(pool.q1.summary, '降智已触发移出（号池状态待核实）');
  assert.doesNotMatch(pool.q1.summary, /已移出|仍在池中/);
});

test('STOP-PATCH #6: arbitrary POSIX path + EACCES maps to fixed CLI_PERMISSION_DENIED with zero path leakage', async (t) => {
  const exoticPath = '/srv/团队目录/cli-bin';
  const eaccesErr = Object.assign(new Error(`spawn ${exoticPath} EACCES`), { code: 'EACCES' });
  const mapped = sanitizeSafeErrorMessage(eaccesErr);
  assert.equal(mapped, 'CLI_PERMISSION_DENIED: cockpit-cli 权限不足');
  assert.equal(mapped.includes('团队目录'), false);
  assert.equal(mapped.includes('/srv/'), false);

  const keyId = 'codex_apikey_sp6_1';
  const permCli = createCockpitCli({
    cliPath: exoticPath,
    execCli: async () => { throw eaccesErr; },
  });
  const logs = [];
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': { boundAccountId: keyId, status: 'ok', upstreamSource: 'manual', config: { enabled: true, accountId: keyId, upstreamBaseUrl: 'https://api.example.com/v1' } },
    }),
    cockpitCli: permCli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
    onLog: (e) => logs.push(e),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  const snap = monitor.snapshot();
  assert.equal(snap.inPool, null);
  assert.match(snap.poolActionError || '', /CLI_PERMISSION_DENIED/);
  const poolEval = summarizePlatformPool('codex', { checkedAt: NOW, accounts: [], q1: snap }, NOW);
  const serialized = JSON.stringify({ snap, logs, q1Policy: poolEval.q1 });
  assert.equal(serialized.includes('团队目录'), false);
  assert.equal(serialized.includes('/srv/'), false);
});

// ==================== On-Demand Standby Mode Tests (8 Scenarios) ====================

test('on_demand 1: abundant OAuth keeps q1 in healthy standby (inPool=false, standbyReady=true) on pass and recovery without calling add', async (t) => {
  const keyId = 'codex_apikey_od_1';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'blocked',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
    runBatch: async () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 100 })),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;
  assert.equal(monitor.snapshot().poolMode, 'on_demand');

  // Abundant OAuth pool: 16/16 usable, 3.29亿 5h tokens (cap 3.84亿)
  await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true,
    fresh: true,
    totalOAuthPoolCount: 16,
    usableOAuthCount: 16,
    remainingFiveHourTokens: 329_000_000,
    totalFiveHourCapTokens: 384_000_000,
  });
  // Recovery check (2x5 clean) transitions to ok + standby OUTSIDE pool, ZERO add calls!
  const rec = await monitor.runCheck({ manual: true });
  assert.equal(rec.outcome, 'recover');
  const snap = monitor.snapshot();
  assert.equal(snap.status, 'ok');
  assert.equal(snap.inPool, false);
  assert.equal(snap.standbyReady, true);
  assert.equal(snap.standbyState, 'standby');
  assert.equal(snap.gptBlocked, false);
  assert.equal(snap.cadence.tier, 'sleep');
  assert.match(snap.summary, /健康待命（池外/);
  assert.equal(cli.calls.filter((c) => c.op === 'addApiServiceMembers').length, 0);
});

test('on_demand 2 & 3: enters pool on low OAuth when ok; blocks add when degraded; probes first when unknown', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_od_2';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  let probeCalled = 0;
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'unknown',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    runBatch: async () => {
      probeCalled += 1;
      return Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 100 }));
    },
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // Scenario 3a: unknown + OAuth low -> triggers probe instead of blindly adding!
  const probeRes = await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true,
    fresh: true,
    totalOAuthPoolCount: 16,
    usableOAuthCount: 1,
    remainingFiveHourTokens: 20_000_000,
    totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(probeRes.action, 'probe_triggered');
  // Wait for queued microtask probe to complete -> passes -> auto enters pool!
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(probeCalled >= 1);
  assert.equal(monitor.snapshot().status, 'ok');
  assert.equal(monitor.snapshot().inPool, true);
  assert.equal(monitor.snapshot().standbyState, 'active_fallback');

  // Scenario 3b: blocked + OAuth low (even usable === 0) -> NEVER adds!
  const keyBlocked = 'codex_apikey_od_blk';
  const cliBlk = makeFakePoolCli({
    accounts: [{ id: keyBlocked, email: 'b', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  const monBlk = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyBlocked,
        status: 'blocked',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cliBlk,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
  });
  t.after(() => monBlk.dispose());
  await monBlk.ready;
  const blkRes = await monBlk.syncStandbyWithOAuthPool({
    cockpitManaged: true,
    fresh: true,
    totalOAuthPoolCount: 16,
    usableOAuthCount: 0,
    remainingFiveHourTokens: 0,
    totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(blkRes.action, 'blocked_stay_out');
  assert.equal(cliBlk.calls.filter((c) => c.op === 'addApiServiceMembers').length, 0);

  // Scenario 2: ok (verified by fresh runCheck!) + remainingFiveHourTokens < 0.25亿 (even if usable > 1) -> auto enters!
  const keyLowTok = 'codex_apikey_od_tok';
  const cliLowTok = makeFakePoolCli({
    accounts: [{ id: keyLowTok, email: 'f', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  const monLowTok = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyLowTok,
        status: 'ok',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cliLowTok,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    runBatch: async () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 })),
  });
  t.after(() => monLowTok.dispose());
  await monLowTok.ready;
  await monLowTok.runCheck({ manual: true });
  const enterRes = await monLowTok.syncStandbyWithOAuthPool({
    cockpitManaged: true,
    fresh: true,
    totalOAuthPoolCount: 16,
    usableOAuthCount: 4,
    remainingFiveHourTokens: 24_000_000,
    totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(enterRes.action, 'entered_fallback');
  assert.equal(monLowTok.snapshot().inPool, true);
  assert.equal(monLowTok.snapshot().standbyState, 'active_fallback');
});

test('on_demand 4: ignores cold-start, unfresh, empty, missing tokens, or unmanaged OAuth pool signals', async (t) => {
  const keyId = 'codex_apikey_od_4';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'ok',
        lastCheckedAt: NOW - 5 * MIN,
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => NOW,
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  for (const badSignal of [
    null,
    { cockpitManaged: false, fresh: true, totalOAuthPoolCount: 10, usableOAuthCount: 0, remainingFiveHourTokens: 0 },
    { cockpitManaged: true, fresh: false, totalOAuthPoolCount: 10, usableOAuthCount: 0, remainingFiveHourTokens: 0 },
    { cockpitManaged: true, fresh: true, totalOAuthPoolCount: 0, usableOAuthCount: 0, remainingFiveHourTokens: 0 },
    { cockpitManaged: true, fresh: true, totalOAuthPoolCount: 10, usableOAuthCount: NaN, remainingFiveHourTokens: 0 },
    { cockpitManaged: true, fresh: true, totalOAuthPoolCount: 10, usableOAuthCount: 0, remainingFiveHourTokens: NaN },
    { cockpitManaged: true, fresh: true, totalOAuthPoolCount: 10, usableOAuthCount: 0, remainingFiveHourTokens: -1 },
  ]) {
    const r = await monitor.syncStandbyWithOAuthPool(badSignal);
    assert.equal(r.skipped, 'invalid_pool_signal');
  }
  assert.equal(cli.calls.filter((c) => c.op === 'addApiServiceMembers' || c.op === 'removeApiServiceMembers').length, 0);
});

test('on_demand 5 & 6: dwell debounce prevents flapping, small pool exits cleanly, and degradation during fallback removes immediately', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_od_5';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  const badRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-5.6-luna', firstByteMs: 100 }));
  const goodRound = () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 100 }));
  const q5 = [goodRound(), goodRound(), badRound(), badRound(), badRound()];
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'unknown',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1', enterMaxUsableOAuth: 1, exitMinUsableOAuth: 3, enterMaxFiveHourTokens: 25_000_000, exitMinFiveHourTokens: 75_000_000 },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    minStandbyDwellMs: 5 * MIN,
    runBatch: async () => q5.shift() || badRound(),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;
  await monitor.runCheck({ manual: true });

  // Enter on low 2-account pool (cap = 48M -> effective enter=9.6M, exit=28.8M, exitUsable=2)
  const enter = await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 2, usableOAuthCount: 1, remainingFiveHourTokens: 8_000_000, totalFiveHourCapTokens: 48_000_000,
  });
  assert.equal(enter.action, 'entered_fallback');
  assert.equal(monitor.snapshot().inPool, true);

  // Recover after 1m (< 5m dwell) -> waits!
  clock += 1 * MIN;
  const dwell = await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 2, usableOAuthCount: 2, remainingFiveHourTokens: 40_000_000, totalFiveHourCapTokens: 48_000_000,
  });
  assert.equal(dwell.action, 'exit_dwell_wait');
  assert.equal(monitor.snapshot().inPool, true);

  // After 5m dwell, small 2-account pool exits at usable=2 / 40M (>= 28.8M effective)!
  clock += 5 * MIN;
  const exit = await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 2, usableOAuthCount: 2, remainingFiveHourTokens: 40_000_000, totalFiveHourCapTokens: 48_000_000,
  });
  assert.equal(exit.action, 'exited_to_standby');
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(monitor.snapshot().standbyState, 'standby');

  // Re-enter and confirm degradation during fallback -> removes immediately and sets blocked!
  clock += 1 * MIN;
  await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 0, remainingFiveHourTokens: 0, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(monitor.snapshot().inPool, true);
  const deg = await monitor.runCheck({ manual: true });
  assert.equal(deg.outcome, 'blocked');
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().inPool, false);
});

test('on_demand 7 & 8: manualUnblock pins in pool against auto-exit; returnToStandby exits without marking blocked; fallback truth table', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_od_7';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'unknown',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1', enterMaxUsableOAuth: 1, exitMinUsableOAuth: 3 },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    minStandbyDwellMs: 0,
    runBatch: async () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 })),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;
  await monitor.runCheck({ manual: true });

  // Establish managed=true OAuth signal first so standbyReady is true when out of pool (P1-8)
  await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 16, remainingFiveHourTokens: 360_000_000, totalFiveHourCapTokens: 384_000_000,
  });

  // Manual move into pool pins manualPoolPin='in'
  const pinned = await monitor.manualUnblock();
  assert.equal(pinned.success, true);
  assert.equal(monitor.snapshot().manualPoolPin, 'in');
  assert.equal(monitor.snapshot().inPool, true);

  // Healthy OAuth pool MUST NOT auto-remove pinned account!
  const stayRes = await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 16, remainingFiveHourTokens: 360_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(stayRes.action, 'none');
  assert.equal(monitor.snapshot().inPool, true);

  // returnToStandby clears pin, removes from pool, and keeps status='ok' (NOT blocked!)
  const retRes = await monitor.returnToStandby();
  assert.equal(retRes.success, true);
  assert.equal(monitor.snapshot().inPool, false);
  assert.equal(monitor.snapshot().status, 'ok');
  assert.equal(monitor.snapshot().manualPoolPin, null);
  assert.equal(monitor.snapshot().standbyReady, true);
  assert.equal(hasHealthyQ1Fallback(monitor.snapshot()), true);

  // Pure-count threshold invariant validation & poolMode switch
  const cfgClamp = await monitor.setConfig({
    enterMaxUsableOAuth: 4,
    exitMinUsableOAuth: 2,
    enterMaxFiveHourTokens: 50_000_000,
    exitMinFiveHourTokens: 40_000_000,
    cadenceWarnFiveHourTokens: 100_000_000,
    cadenceSleepFiveHourTokens: 105_000_000,
  });
  assert.equal(cfgClamp.config.exitMinUsableOAuth, 5);
  assert.equal(cfgClamp.config.exitMinFiveHourTokens, 55_000_000);
  assert.equal(cfgClamp.config.cadenceSleepFiveHourTokens, 110_000_000);
  assert.equal('enterFiveHourPct' in cfgClamp.config, false);
  assert.equal('exitFiveHourPct' in cfgClamp.config, false);
  const badMode = await monitor.setConfig({ poolMode: 'invalid_mode' });
  assert.equal(badMode.success, false);
  assert.equal(badMode.code, 'invalid_pool_mode');

  // Pending failed add in on_demand makes hasHealthyQ1Fallback return false
  assert.equal(hasHealthyQ1Fallback({ ...monitor.snapshot(), pendingPoolAction: 'add', gptBlocked: true }), false);
  assert.equal(hasHealthyQ1Fallback({ ...monitor.snapshot(), poolMode: 'always_in_pool', inPool: false, standbyReady: true }), false);
});

test('multi-scale pool matrix: 1/2/3/6/16/30 Plus + Pro mixed pool + autoScaleSmallPool=false + legacy pct silent migration', async (t) => {
  // Large pools (16 & 30 Plus) hit exact configured absolute numbers with scaledForSmallPool=false
  for (const [N, C] of [[16, 384_000_000], [30, 720_000_000]]) {
    const eff = resolveEffectiveThresholds(DEFAULT_Q1_CONFIG, { totalOAuthPoolCount: N, totalFiveHourCapTokens: C });
    assert.equal(eff.scaledForSmallPool, false);
    assert.equal(eff.enterUsable, 1);
    assert.equal(eff.exitUsable, 3);
    assert.equal(eff.warnUsable, 2);
    assert.equal(eff.enterTokens, 25_000_000);
    assert.equal(eff.exitTokens, 75_000_000);
    assert.equal(eff.warnTokens, 80_000_000);
    assert.equal(eff.sleepTokens, 200_000_000);
  }
  // 1-account Plus pool (C=24M): never stuck in warn or in_pool
  const eff1 = resolveEffectiveThresholds(DEFAULT_Q1_CONFIG, { totalOAuthPoolCount: 1, totalFiveHourCapTokens: 24_000_000 });
  assert.equal(eff1.scaledForSmallPool, true);
  assert.equal(eff1.enterUsable, 0);
  assert.equal(eff1.exitUsable, 1);
  assert.equal(eff1.warnUsable, 0);
  assert.equal(eff1.enterTokens, 4_800_000);
  assert.equal(eff1.exitTokens, 14_400_000);
  assert.equal(eff1.warnTokens, 8_400_000);
  assert.equal(eff1.sleepTokens, 16_800_000);
  // Full 1-account pool lands in sleep (NOT warn!)
  assert.equal(resolveAdaptiveCadence({
    config: DEFAULT_Q1_CONFIG,
    inPool: false,
    lastOAuthSignal: { cockpitManaged: true, fresh: true, totalOAuthPoolCount: 1, usableOAuthCount: 1, remainingFiveHourTokens: 24_000_000, totalFiveHourCapTokens: 24_000_000 },
  }).tier, 'sleep');

  // 2-account Plus pool
  const eff2 = resolveEffectiveThresholds(DEFAULT_Q1_CONFIG, { totalOAuthPoolCount: 2, totalFiveHourCapTokens: 48_000_000 });
  assert.equal(eff2.enterUsable, 1);
  assert.equal(eff2.exitUsable, 2);
  assert.equal(eff2.warnUsable, 1);
  assert.ok(eff2.exitTokens > eff2.enterTokens && eff2.sleepTokens > eff2.warnTokens);

  // 3-account Plus pool (C=72M): 0.14/0.43/0.25/0.50 亿
  const eff3 = resolveEffectiveThresholds(DEFAULT_Q1_CONFIG, { totalOAuthPoolCount: 3, totalFiveHourCapTokens: 72_000_000 });
  assert.equal(eff3.enterUsable, 1);
  assert.equal(eff3.exitUsable, 3);
  assert.equal(eff3.warnUsable, 1);
  assert.equal(eff3.enterTokens, 14_400_000);
  assert.equal(eff3.exitTokens, 43_200_000);
  assert.equal(eff3.warnTokens, 25_200_000);
  assert.equal(eff3.sleepTokens, 50_400_000);

  // 6-account Plus pool (C=144M): enter/exit exact, warn/sleep scaled down
  const eff6 = resolveEffectiveThresholds(DEFAULT_Q1_CONFIG, { totalOAuthPoolCount: 6, totalFiveHourCapTokens: 144_000_000 });
  assert.equal(eff6.scaledForSmallPool, true);
  assert.equal(eff6.enterTokens, 25_000_000);
  assert.equal(eff6.exitTokens, 75_000_000);
  assert.equal(eff6.warnTokens, 50_400_000);
  assert.equal(eff6.sleepTokens, 100_800_000);

  // Pro mixed pool (2 Pro + 2 Plus: N=4 caps warnUsable=1, huge cap keeps all token thresholds exact!)
  const effMixed = resolveEffectiveThresholds(DEFAULT_Q1_CONFIG, { totalOAuthPoolCount: 4, totalFiveHourCapTokens: 528_000_000 });
  assert.equal(effMixed.scaledForSmallPool, true);
  assert.equal(effMixed.warnUsable, 1);
  assert.equal(effMixed.enterTokens, 25_000_000);
  assert.equal(effMixed.exitTokens, 75_000_000);
  assert.equal(effMixed.warnTokens, 80_000_000);
  assert.equal(effMixed.sleepTokens, 200_000_000);

  // autoScaleSmallPool=false preserves strict absolute thresholds (no downward scaling)
  const strictCfg = { ...DEFAULT_Q1_CONFIG, autoScaleSmallPool: false };
  const effStrict = resolveEffectiveThresholds(strictCfg, { totalOAuthPoolCount: 2, totalFiveHourCapTokens: 48_000_000 });
  assert.equal(effStrict.scaledForSmallPool, false);
  assert.equal(effStrict.exitUsable, 3);
  assert.equal(effStrict.enterTokens, 25_000_000);
  assert.equal(effStrict.exitTokens, 75_000_000);

  // Legacy enterFiveHourPct / exitFiveHourPct silently migrated and dropped on persist
  const migrated = sanitizeQ1Config({ enterFiveHourPct: 12, exitFiveHourPct: 35, poolMode: 'on_demand' });
  assert.equal('enterFiveHourPct' in migrated, false);
  assert.equal('exitFiveHourPct' in migrated, false);
  assert.equal(migrated.enterMaxFiveHourTokens, 25_000_000);
  assert.equal(migrated.exitMinFiveHourTokens, 75_000_000);

  const storage = makeMemoryStorage({
    'codex-q1-state': {
      boundAccountId: 'codex_apikey_mig',
      status: 'ok',
      lastCheckedAt: NOW - 5 * MIN,
      upstreamSource: 'manual',
      config: { enabled: true, enterFiveHourPct: 10, exitFiveHourPct: 20, intervalMaxMinutes: 60, upstreamBaseUrl: 'https://api.example.com/v1' },
    },
  });
  const cli = makeFakePoolCli({ accounts: [{ id: 'codex_apikey_mig', email: 'm', plan: 'API_KEY', tags: '' }], initialMembers: [] });
  const mon = createQ1Monitor({ storage, cockpitCli: cli, providersPath: MISSING_PROVIDERS_PATH, localAccessPath: null, now: () => NOW });
  t.after(() => mon.dispose());
  await mon.ready;
  assert.equal('enterFiveHourPct' in mon.snapshot().config, false);
  assert.equal(mon.snapshot().config.intervalMaxMinutes, 60); // Old custom value preserved
  assert.equal('enterFiveHourPct' in storage.map.get('codex-q1-state').config, false);
});

test('4-tier adaptive cadence: tier mapping, zero jitter within tier, immediate setConfig apply, and Guard 1 tighten/precheck', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_cad';
  const cli = makeFakePoolCli({ accounts: [{ id: keyId, email: 'c', plan: 'API_KEY', tags: '' }], initialMembers: [] });
  let batchCalls = 0;
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'ok',
        lastCheckedAt: clock - 10 * MIN,
        nextCheckAt: clock + 120 * MIN,
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    random: () => 0.5,
    runBatch: async () => {
      batchCalls += 1;
      return Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 }));
    },
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // Before OAuth signal -> default tier
  assert.equal(monitor.snapshot().cadence.tier, 'default');
  assert.equal(monitor.snapshot().cadence.minMinutes, 30);
  assert.equal(monitor.snapshot().cadence.maxMinutes, 50);

  // Move to sleep (16/16, 3.2亿 >= 2.0亿) -> slows down nextCheckAt to lastCheckedAt + 300m
  await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 15, remainingFiveHourTokens: 320_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(monitor.snapshot().cadence.tier, 'sleep');
  const sleepNext = monitor.snapshot().nextCheckAt;
  assert.equal(sleepNext, (NOW - 10 * MIN) + 300 * MIN);

  // Repeated 60s ticks inside sleep MUST NOT jitter nextCheckAt!
  clock += 1 * MIN;
  await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 14, remainingFiveHourTokens: 290_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(monitor.snapshot().nextCheckAt, sleepNext);
  await monitor.runTick();
  assert.equal(monitor.snapshot().nextCheckAt, sleepNext);

  // Normal tier (1.2亿, 8 usable) -> tightens to normal (120~180m -> 150m)
  await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 8, remainingFiveHourTokens: 120_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(monitor.snapshot().cadence.tier, 'normal');
  assert.equal(monitor.snapshot().nextCheckAt, (NOW - 10 * MIN) + 150 * MIN);

  // Sudden drop to warn while lastCheckedAt is stale (>= 60m) -> tightens to now AND triggers precheck!
  clock = NOW + 65 * MIN;
  await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 2, remainingFiveHourTokens: 70_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(monitor.snapshot().cadence.tier, 'warn');
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(batchCalls >= 1);

  // adaptiveCadence=false -> fixed tier & immediate nextCheckAt update
  await monitor.setConfig({ adaptiveCadence: false, intervalMinMinutes: 20, intervalMaxMinutes: 40 });
  assert.equal(monitor.snapshot().cadence.tier, 'fixed');
  assert.equal(monitor.snapshot().cadence.minMinutes, 20);
  assert.equal(monitor.snapshot().cadence.maxMinutes, 40);
  assert.equal(monitor.snapshot().nextCheckAt, monitor.snapshot().lastCheckedAt + 30 * MIN);
});

test('Guard 2 (cliff freshness > 90m) & Guard 3 (blocked cooldown follows sleep and never bypasses floor)', async (t) => {
  let clock = NOW;
  const key1 = 'codex_apikey_cliff_1';
  const cli1 = makeFakePoolCli({ accounts: [{ id: key1, email: 'k1', plan: 'API_KEY', tags: '' }], initialMembers: [] });
  let probeCount1 = 0;
  const mon1 = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: key1,
        status: 'unknown',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli1,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    runBatch: async () => {
      probeCount1 += 1;
      return Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 }));
    },
  });
  t.after(() => mon1.dispose());
  await mon1.ready;
  // Establish verified health fingerprint, then age clock past 90m!
  await mon1.runCheck({ manual: true });
  clock += 100 * MIN;

  // usable === 1 & stale > 90m -> defers add, triggers fast probe, then enters after pass!
  const cliff1 = await mon1.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 1, remainingFiveHourTokens: 15_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(cliff1.action, 'cliff_probe_triggered');
  assert.equal(mon1.snapshot().inPool, false);
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(probeCount1 >= 2);
  assert.equal(mon1.snapshot().inPool, true);

  // usable === 0 & stale > 90m -> adds IMMEDIATELY to prevent starvation + triggers recheck; degraded removes!
  const key0 = 'codex_apikey_cliff_0';
  const cli0 = makeFakePoolCli({ accounts: [{ id: key0, email: 'k0', plan: 'API_KEY', tags: '' }], initialMembers: [] });
  let recheckCount = 0;
  let cliffMode = 'pass';
  const mon0 = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: key0,
        status: 'unknown',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli0,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    runBatch: async () => {
      if (cliffMode === 'pass') return Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 }));
      recheckCount += 1;
      return Array.from({ length: 5 }, () => ({ prediction: 'gpt-5.6-luna', firstByteMs: 80 }));
    },
  });
  t.after(() => mon0.dispose());
  await mon0.ready;
  await mon0.runCheck({ manual: true });
  clock += 120 * MIN;
  cliffMode = 'bad';
  const cliff0 = await mon0.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 0, remainingFiveHourTokens: 0, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(cliff0.action, 'entered_fallback');
  assert.equal(cliff0.recheckTriggered, true);
  assert.equal(cli0.calls.filter((c) => c.op === 'addApiServiceMembers').length, 1);
  await new Promise((r) => setTimeout(r, 35));
  assert.ok(recheckCount >= 1);
  assert.equal(mon0.snapshot().status, 'blocked');
  assert.equal(mon0.snapshot().inPool, false);

  // Guard 3: blocked in sleep extends cooldown to 240~360m; dropping to warn tightens but NEVER below 120m floor!
  const keyBlk = 'codex_apikey_blk_guard';
  const cliBlk = makeFakePoolCli({ accounts: [{ id: keyBlk, email: 'kb', plan: 'API_KEY', tags: '' }], initialMembers: [] });
  let blkProbe = 0;
  const blockedCheckedAt = clock;
  const monBlk = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyBlk,
        status: 'blocked',
        lastCheckedAt: blockedCheckedAt,
        nextCheckAt: blockedCheckedAt + 150 * MIN,
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1', blockedRetryMinMinutes: 120, blockedRetryMaxMinutes: 180 },
      },
    }),
    cockpitCli: cliBlk,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    random: () => 0.0, // Always pick min edge to verify cooldown floor strictly!
    runBatch: async () => { blkProbe += 1; return []; },
  });
  t.after(() => monBlk.dispose());
  await monBlk.ready;

  // Enter sleep -> lengthened to >= 240m
  await monBlk.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 15, remainingFiveHourTokens: 320_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(monBlk.snapshot().nextCheckAt, blockedCheckedAt + 240 * MIN);

  // Drop to warn at t+30m -> tightened, strictly >= blockedCheckedAt + 120m (NEVER precheck!)
  clock = blockedCheckedAt + 30 * MIN;
  await monBlk.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 2, remainingFiveHourTokens: 50_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(monBlk.snapshot().nextCheckAt, blockedCheckedAt + 120 * MIN);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(blkProbe, 0);
});

test('R2 P1-1 & P1-2: revokes stale add/remove pending actions, respects exit backoff, clears OAuth signal on non-managed/unfresh, and expires signal > 10m', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_r2_p11';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  // Pending add with status='unknown' must be revoked WITHOUT calling add and WITHOUT rewriting unknown->ok!
  const monUnknown = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'unknown',
        pendingPoolAction: 'add',
        pendingActionFingerprint: 'some-fp',
        upstreamSource: 'manual',
        config: { enabled: true, poolMode: 'always_in_pool', upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
  });
  t.after(() => monUnknown.dispose());
  await monUnknown.ready;
  assert.equal(monUnknown.snapshot().pendingPoolAction, null);
  assert.equal(monUnknown.snapshot().status, 'unknown');
  assert.equal(cli.calls.filter((c) => c.op === 'addApiServiceMembers').length, 0);

  // Pending add in on_demand with NO fresh OAuth signal -> revoked, never blindly replayed!
  const monNoWater = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'ok',
        pendingPoolAction: 'add',
        pendingActionFingerprint: 'ignored-fp',
        upstreamSource: 'manual',
        config: { enabled: true, poolMode: 'on_demand', upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
  });
  t.after(() => monNoWater.dispose());
  await monNoWater.ready;
  assert.equal(monNoWater.snapshot().pendingPoolAction, null);
  assert.equal(cli.calls.filter((c) => c.op === 'addApiServiceMembers').length, 0);

  // Exit backoff: failed remove sets 2m backoff; subsequent syncStandbyWithOAuthPool respects exit_backoff!
  let failRemove = true;
  let removeCalls = 0;
  const memberSet = new Set([keyId]);
  const cliExit = {
    async listAccounts() { return [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }]; },
    async listApiServiceMembers() { return [...memberSet].map((id) => ({ accountId: id, mode: 'codex', paused: false })); },
    async addApiServiceMembers(ids) { for (const id of ids) memberSet.add(id); return { ok: true }; },
    async removeApiServiceMembers(ids) {
      removeCalls += 1;
      if (failRemove) throw new Error('TEMP_FAIL');
      for (const id of ids) memberSet.delete(id);
      return { ok: true };
    },
  };
  const monExit = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'ok',
        upstreamSource: 'manual',
        config: { enabled: true, poolMode: 'on_demand', upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cliExit,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    minStandbyDwellMs: 0,
  });
  t.after(() => monExit.dispose());
  await monExit.ready;
  const failRes = await monExit.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 16, remainingFiveHourTokens: 320_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(failRes.action, 'exit_failed');
  assert.equal(removeCalls, 1);
  // Immediately called again within 2m -> respects backoff!
  const backoffRes = await monExit.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 16, remainingFiveHourTokens: 320_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(backoffRes.action, 'exit_backoff');
  assert.equal(removeCalls, 1);

  // P1-2: switching to non-managed clears lastOAuthPoolSignal & sets standbyReady=false!
  await monExit.syncStandbyWithOAuthPool({ cockpitManaged: false, fresh: false });
  assert.equal(monExit.snapshot().oauthSignal, null);
  assert.equal(monExit.snapshot().standbyReady, false);

  // Re-supply fresh signal, then advance > 10m -> oauthSignal expires to null!
  await monExit.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 16, remainingFiveHourTokens: 320_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.ok(monExit.snapshot().oauthSignal !== null);
  clock += 11 * MIN;
  assert.equal(monExit.snapshot().oauthSignal, null);
});

test('R2 P1-3: buildOAuthStandbySignal handles Plus + weekly-only Pro, excludes timed-out accounts from denominator, and uses custom tags', () => {
  // 1 Plus (5h=0, wk=80) + 1 weekly-only Pro (5h invalid, wk=50)
  const mixed = buildOAuthStandbySignal({
    cockpitManaged: true,
    raw: {
      accounts: [
        { id: 'plus1', planType: 'plus', tags: [] },
        { id: 'pro1', planType: 'pro', tags: [] },
      ],
    },
    rankedAccounts: [
      { id: 'plus1', valid: true, low: true, fiveHour: { valid: true, remaining: 0 }, weekly: { valid: true, remaining: 80 } },
      { id: 'pro1', valid: true, low: false, fiveHour: { valid: false, remaining: null }, weekly: { valid: true, remaining: 50 } },
    ],
    localAccessState: { accountIds: ['plus1', 'pro1'] },
    checkedAt: NOW,
    at: NOW,
  });
  assert.equal(mixed.fresh, true);
  assert.equal(mixed.totalOAuthPoolCount, 2);
  assert.equal(mixed.usableOAuthCount, 1);
  assert.ok(mixed.remainingFiveHourTokens > 0);

  // 1 timed-out Plus (5h invalid) + 1 full Plus -> denominator is 1 (NOT 2!)
  const partial = buildOAuthStandbySignal({
    cockpitManaged: true,
    raw: {
      accounts: [
        { id: 'timeout1', planType: 'plus', tags: [] },
        { id: 'ok1', planType: 'plus', tags: [] },
      ],
    },
    rankedAccounts: [
      { id: 'timeout1', valid: false, low: false, fiveHour: { valid: false, remaining: null }, weekly: { valid: true, remaining: 80 } },
      { id: 'ok1', valid: true, low: false, fiveHour: { valid: true, remaining: 100 }, weekly: { valid: true, remaining: 100 } },
    ],
    localAccessState: { accountIds: ['timeout1', 'ok1'] },
    checkedAt: NOW,
    at: NOW,
  });
  assert.equal(partial.fresh, true);
  assert.equal(partial.totalOAuthPoolCount, 1);
  assert.equal(partial.usableOAuthCount, 1);

  // Exhausted pure-weekly Pro pool -> valid (fresh=true), usable=0, tokens=0 -> triggers fallback!
  const proEmpty = buildOAuthStandbySignal({
    cockpitManaged: true,
    raw: { accounts: [{ id: 'pro0', planType: 'pro', tags: [] }] },
    rankedAccounts: [
      { id: 'pro0', valid: true, low: true, fiveHour: { valid: false, remaining: null }, weekly: { valid: true, remaining: 0 } },
    ],
    localAccessState: { accountIds: ['pro0'] },
    checkedAt: NOW,
    at: NOW,
  });
  assert.equal(proEmpty.fresh, true);
  assert.equal(proEmpty.totalOAuthPoolCount, 1);
  assert.equal(proEmpty.usableOAuthCount, 0);
  assert.equal(proEmpty.remainingFiveHourTokens, 0);

  // Custom tags override hardcoded defaults ('弱智' is NOT treated as quarantined when degradedTag is customized!)
  const customTag = buildOAuthStandbySignal({
    cockpitManaged: true,
    raw: {
      accounts: [
        { id: 'a1', planType: 'plus', tags: ['弱智'] },
        { id: 'a2', planType: 'plus', tags: ['自定义降智'] },
      ],
    },
    rankedAccounts: [
      { id: 'a1', valid: true, low: false, fiveHour: { valid: true, remaining: 90 }, weekly: { valid: true, remaining: 90 } },
      { id: 'a2', valid: true, low: false, fiveHour: { valid: true, remaining: 90 }, weekly: { valid: true, remaining: 90 } },
    ],
    localAccessState: { accountIds: ['a1', 'a2'] },
    iqSnapshot: { config: { degradedTag: '自定义降智', quarantineTag: '自定义隔离' }, accounts: {} },
    checkedAt: NOW,
    at: NOW,
  });
  assert.equal(customTag.totalOAuthPoolCount, 1);
  assert.equal(customTag.usableOAuthCount, 1);
});

test('R2 P1-4, P1-5, P1-6, P1-7, P1-8, P1-9: inconclusive freshness, config invalidation, cooldown floor, stale microtask, manual guards, deleted account, always_in_pool re-add', async (t) => {
  let clock = NOW;
  const keyId = 'codex_apikey_r2_all';
  const cli = makeFakePoolCli({
    accounts: [{ id: keyId, email: 'k', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  let mode = 'pass';
  const monitor = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyId,
        status: 'ok',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1', cliffFreshnessMaxMinutes: 90, blockedRetryMinMinutes: 120, blockedRetryMaxMinutes: 180 },
      },
    }),
    cockpitCli: cli,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    random: () => 0,
    runBatch: async () => {
      if (mode === 'error') throw new Error('NETWORK_DOWN');
      if (mode === 'inconclusive') return Array.from({ length: 5 }, () => ({ decision: 'err' }));
      return Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 }));
    },
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // Establish healthy timestamp
  await monitor.runCheck({ manual: true });
  const healthyAt = monitor.snapshot().lastHealthyCheckedAt;
  assert.equal(healthyAt, clock);

  // P1-4: inconclusive check updates lastCheckedAt but NEVER lastHealthyCheckedAt!
  clock += 100 * MIN;
  mode = 'inconclusive';
  await monitor.runCheck({ manual: true });
  assert.equal(monitor.snapshot().lastHealthyCheckedAt, healthyAt);

  // P1-4: model change resets status='unknown', clears lastHealthyCheckedAt & pendingPoolAction
  await monitor.setConfig({ model: 'gpt-6.4-test' });
  assert.equal(monitor.snapshot().status, 'unknown');
  assert.equal(monitor.snapshot().lastHealthyCheckedAt, null);

  // P1-6: manualUnblock rejects status='unknown'
  const rejUnknown = await monitor.manualUnblock();
  assert.equal(rejUnknown.success, false);
  assert.equal(rejUnknown.error, 'Q1_NOT_VERIFIED_HEALTHY');

  // Re-verify health, test P1-7 explicit same-account select preserves pin/state & expectedAccountId mismatch refuses
  mode = 'pass';
  await monitor.setConfig({ model: 'gpt-6.3-astra' });
  await monitor.runCheck({ manual: true });
  await monitor.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 16, remainingFiveHourTokens: 360_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  const pinOk = await monitor.manualUnblock(null, { expectedAccountId: keyId });
  assert.equal(pinOk.success, true);
  assert.equal(monitor.snapshot().manualPoolPin, 'in');
  // Explicit selection of the SAME auto-discovered account MUST keep status='ok', manualPoolPin='in', and lastHealthyCheckedAt!
  const beforePinAt = monitor.snapshot().lastHealthyCheckedAt;
  await monitor.setConfig({ accountId: keyId });
  assert.equal(monitor.snapshot().status, 'ok');
  assert.equal(monitor.snapshot().manualPoolPin, 'in');
  assert.equal(monitor.snapshot().lastHealthyCheckedAt, beforePinAt);
  // Mismatched expectedAccountId is refused!
  const badTarget = await monitor.returnToStandby(null, { expectedAccountId: 'codex_apikey_other' });
  assert.equal(badTarget.success, false);
  assert.equal(badTarget.error, 'ACCOUNT_TARGET_CHANGED');
  assert.equal(monitor.snapshot().inPool, true);

  // Return to standby, then P1-9: switching back to always_in_pool immediately re-adds healthy account!
  const retOk = await monitor.returnToStandby(null, { expectedAccountId: keyId });
  assert.equal(retOk.success, true);
  assert.equal(monitor.snapshot().inPool, false);
  await monitor.setConfig({ poolMode: 'always_in_pool' });
  assert.equal(monitor.snapshot().inPool, true);

  // P1-5: batch_error while blocked MUST NOT shorten nextCheckAt below blockedRetryMinMinutes floor!
  await monitor.manualBlock(null, { expectedAccountId: keyId });
  const blkCheckedAt = monitor.snapshot().lastCheckedAt ?? clock;
  clock += 10 * MIN;
  mode = 'error';
  await monitor.testNow();
  assert.ok(monitor.snapshot().nextCheckAt >= blkCheckedAt + 120 * MIN, 'batch_error must preserve blocked cooldown floor');

  // P1-5: async probe queued before manualBlock/returnToStandby is cancelled by expectedEpoch
  const keyEp = 'codex_apikey_r2_epoch';
  const cliEp = makeFakePoolCli({
    accounts: [{ id: keyEp, email: 'e', plan: 'API_KEY', tags: '' }],
    initialMembers: [],
  });
  let probeRan = 0;
  const monEp = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyEp,
        status: 'unknown',
        upstreamSource: 'manual',
        config: { enabled: true, upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cliEp,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    runBatch: async () => { probeRan += 1; return Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 })); },
  });
  t.after(() => monEp.dispose());
  await monEp.ready;
  // Queue setConfig concurrently on mutationChain so stateEpoch bumps before microtask probe acquires the lock!
  const [pr] = await Promise.all([
    monEp.syncStandbyWithOAuthPool({
      cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 1, remainingFiveHourTokens: 10_000_000, totalFiveHourCapTokens: 384_000_000,
    }),
    monEp.setConfig({ normalRounds: 3 }),
  ]);
  assert.equal(pr.action, 'probe_triggered');
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(probeRan, 0, 'queued microtask probe must skip when stateEpoch changed');
  // Explicit stale expectedEpoch guard also rejects cleanly
  const staleRes = await monEp.runCheck({ manual: false, trigger: 'cadence_precheck', expectedEpoch: 0 });
  assert.equal(staleRes.skipped, 'stale_epoch');
  assert.equal(probeRan, 0);

  // P1-8: deleted manual account MUST NOT survive via API_KEY_ID_RE prefix when listAccounts succeeds without it!
  const cliEmpty = makeFakePoolCli({ accounts: [], initialMembers: [] });
  const monDel = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: 'codex_apikey_deleted_1',
        status: 'ok',
        upstreamSource: 'manual',
        config: { enabled: true, accountId: 'codex_apikey_deleted_1', upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cliEmpty,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    now: () => clock,
  });
  t.after(() => monDel.dispose());
  await monDel.ready;
  assert.equal(monDel.snapshot().accountId, null);
  assert.equal(monDel.snapshot().accountError, 'CONFIGURED_ACCOUNT_NOT_FOUND');
});

test('STOP-PATCH #1..#8: positive remove allowlist, Pro 9% weekly usable, unified add gate, blockedAt anchor, same-upstream block preserve, unknown clears lastSummary, read-only rebind before exit', async (t) => {
  let clock = NOW;
  const keyA = 'codex_apikey_sp_a';
  const keyB = 'codex_apikey_sp_b';

  // #1: Non-blocked remove pending MUST be revoked when restarting without fresh recovered OAuth watermark
  const cliNoRem = makeFakePoolCli({ accounts: [{ id: keyA, email: 'a', plan: 'API_KEY', tags: '' }], initialMembers: [keyA] });
  const monNoRem = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyA,
        status: 'ok',
        pendingPoolAction: 'remove',
        upstreamSource: 'manual',
        config: { enabled: true, poolMode: 'on_demand', upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cliNoRem,
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
  });
  t.after(() => monNoRem.dispose());
  await monNoRem.ready;
  assert.equal(monNoRem.snapshot().pendingPoolAction, null);
  assert.equal(cliNoRem.calls.filter((c) => c.op === 'removeApiServiceMembers').length, 0);

  // #3: Two weekly-only Pro 200 accounts each at 9% weekly remaining -> usable=2 (NO hardcoded >=10% cutoff!)
  const proTwo = buildOAuthStandbySignal({
    cockpitManaged: true,
    raw: {
      accounts: [
        { id: 'pro_a', planType: 'pro', tags: [] },
        { id: 'pro_b', planType: 'pro', tags: [] },
      ],
    },
    rankedAccounts: [
      { id: 'pro_a', valid: true, low: true, fiveHour: { valid: false, remaining: null }, weekly: { valid: true, remaining: 9 } },
      { id: 'pro_b', valid: true, low: true, fiveHour: { valid: false, remaining: null }, weekly: { valid: true, remaining: 9 } },
    ],
    localAccessState: { accountIds: ['pro_a', 'pro_b'] },
    checkedAt: clock,
    at: clock,
  });
  assert.equal(proTwo.fresh, true);
  assert.equal(proTwo.totalOAuthPoolCount, 2);
  assert.equal(proTwo.usableOAuthCount, 2);
  assert.ok(proTwo.remainingFiveHourTokens > 0);

  // #4: Unified add gate blocks legacy loopback (even usable === 0) AND external upstream change before switch to always_in_pool
  const tmpDir = mkdtempSync(join(tmpdir(), 'rotator-q1-sp4-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const providersFile = join(tmpDir, 'codex_model_providers.json');
  writeFileSync(providersFile, JSON.stringify([
    { name: 'q1', baseUrl: 'https://old.example.com/v1', apiKeys: [{ apiKey: 'k1' }] },
  ]));
  const cliGate = makeFakePoolCli({ accounts: [{ id: keyA, email: 'a', plan: 'API_KEY', tags: '' }], initialMembers: [] });
  const monGate = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyA,
        status: 'unknown',
        config: { enabled: true, poolMode: 'on_demand' },
      },
    }),
    cockpitCli: cliGate,
    providersPath: providersFile,
    localAccessPath: null,
    now: () => clock,
    runBatch: async () => Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 })),
  });
  t.after(() => monGate.dispose());
  await monGate.ready;
  await monGate.runCheck({ manual: true });
  assert.equal(monGate.snapshot().status, 'ok');

  // Switch Cockpit q1 to legacy loopback -> even usable === 0 MUST NOT add!
  writeFileSync(providersFile, JSON.stringify([
    { name: 'q1', baseUrl: 'http://127.0.0.1:28473/v1', apiKeys: [{ apiKey: 'k1' }] },
  ]));
  const legacyBlock = await monGate.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 0, remainingFiveHourTokens: 0, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(legacyBlock.action, 'legacy_proxy_blocked');
  assert.equal(cliGate.calls.filter((c) => c.op === 'addApiServiceMembers').length, 0);

  // Switch Cockpit q1 to a NEW non-loopback upstream -> switching to always_in_pool MUST NOT add (resets to unknown + clears lastSummary)!
  writeFileSync(providersFile, JSON.stringify([
    { name: 'q1', baseUrl: 'https://new.example.com/v1', apiKeys: [{ apiKey: 'k1' }] },
  ]));
  await monGate.setConfig({ poolMode: 'always_in_pool' });
  assert.equal(monGate.snapshot().status, 'unknown');
  assert.equal(monGate.snapshot().lastSummary, null);
  assert.equal(cliGate.calls.filter((c) => c.op === 'addApiServiceMembers').length, 0);

  // #5: Manual block BEFORE first check anchors cooldown to blockedAt (triggers auto retest once expired!);
  //     Setting manual upstreamBaseUrl equal to auto-resolved URL preserves blocked & pending remove!
  writeFileSync(providersFile, JSON.stringify([
    { name: 'q1', baseUrl: 'https://same.example.com/v1', apiKeys: [{ apiKey: 'k-same' }] },
  ]));
  let remFail = true;
  let autoCheckCount = 0;
  const cliBlk5 = {
    async listAccounts() { return [{ id: keyA, email: 'a', plan: 'API_KEY', tags: '' }]; },
    members: new Set([keyA]),
    async listApiServiceMembers() { return [{ accountId: keyA, mode: 'codex', paused: false }]; },
    async addApiServiceMembers() { return { ok: true }; },
    async removeApiServiceMembers() { if (remFail) throw new Error('REM_FAIL'); return { ok: true }; },
  };
  const monBlk5 = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyA,
        status: 'blocked',
        blockedAt: clock,
        nextCheckAt: clock + 120 * MIN,
        pendingPoolAction: 'remove',
        config: { enabled: true, poolMode: 'on_demand', blockedRetryMinMinutes: 120, blockedRetryMaxMinutes: 180 },
      },
    }),
    cockpitCli: cliBlk5,
    providersPath: providersFile,
    localAccessPath: null,
    now: () => clock,
    random: () => 0,
    runBatch: async () => { autoCheckCount += 1; return Array.from({ length: 5 }, () => ({ prediction: 'gpt-6.3-astra', firstByteMs: 80 })); },
  });
  t.after(() => monBlk5.dispose());
  await monBlk5.ready;
  // Save manual upstream identical to auto-resolved URL -> preserves blocked & pending remove!
  await monBlk5.setConfig({ upstreamBaseUrl: 'https://same.example.com/v1' });
  assert.equal(monBlk5.snapshot().status, 'blocked');
  assert.equal(monBlk5.snapshot().pendingPoolAction, 'remove');
  // Advance past blockedAt + 120m -> auto retest fires (NOT stuck forever!)
  clock += 121 * MIN;
  await monBlk5.runTick();
  assert.ok(autoCheckCount >= 1);

  // #6: Changing model resets status='unknown' AND clears lastSummary
  await monBlk5.setConfig({ model: 'gpt-6.5-alt' });
  assert.equal(monBlk5.snapshot().status, 'unknown');
  assert.equal(monBlk5.snapshot().lastSummary, null);

  // #8: Cockpit backup switches A -> B; read-only refreshPoolStateIfStale(..., { runPending: false }) rebinds B BEFORE syncStandbyWithOAuthPool exits (NEVER removes A!)
  const memberAB = new Set([keyA, keyB]);
  const removedIds = [];
  let activeBackup = keyB;
  const cliAB = {
    async listAccounts() {
      return [
        { id: keyA, email: 'a', plan: 'API_KEY', tags: '' },
        { id: keyB, email: 'b', plan: 'API_KEY', tags: '' },
      ];
    },
    async listApiServiceMembers() { return [...memberAB].map((id) => ({ accountId: id, mode: 'codex', paused: false })); },
    async addApiServiceMembers(ids) { for (const id of ids) memberAB.add(id); return { ok: true }; },
    async removeApiServiceMembers(ids) { for (const id of ids) { removedIds.push(id); memberAB.delete(id); } return { ok: true }; },
  };
  const monAB = createQ1Monitor({
    storage: makeMemoryStorage({
      'codex-q1-state': {
        boundAccountId: keyA,
        status: 'ok',
        pendingPoolAction: 'remove',
        upstreamSource: 'manual',
        config: { enabled: true, poolMode: 'on_demand', upstreamBaseUrl: 'https://api.example.com/v1' },
      },
    }),
    cockpitCli: cliAB,
    loadLocalAccess: () => ({ customRoutingRules: [{ accountId: activeBackup, isBackup: true }] }),
    providersPath: MISSING_PROVIDERS_PATH,
    localAccessPath: null,
    resolveApiKey: () => 'demo-key',
    now: () => clock,
    minStandbyDwellMs: 0,
  });
  t.after(() => monAB.dispose());
  await monAB.ready;
  // Simulate controller 2-step sequence: read-only refresh first, then syncStandbyWithOAuthPool
  await monAB.refreshPoolStateIfStale(0, { runPending: false });
  assert.equal(monAB.snapshot().boundAccountId, keyB);
  assert.equal(monAB.snapshot().pendingPoolAction, null);
  await monAB.syncStandbyWithOAuthPool({
    cockpitManaged: true, fresh: true, totalOAuthPoolCount: 16, usableOAuthCount: 16, remainingFiveHourTokens: 320_000_000, totalFiveHourCapTokens: 384_000_000,
  });
  assert.equal(removedIds.includes(keyA), false, 'must NEVER remove old account A after rebinding to B');
});
