import assert from 'node:assert/strict';
import { createCipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  createCockpitCodexSource,
  normalizeCockpitCodexQuota,
  requestCockpit,
} from './src/clients/cockpit-client.mjs';
import { extractCodexWindows, rankAccounts } from './src/core/quota-policy.mjs';
import {
  applyCustomProviderFallback,
  applyOpenAiRelayFallback,
  AUTO_REDEEM_WINDOW_MS,
  codexAuthPaths,
  createAutoContinueRunner,
  createCodexController,
  createCodexSseRelay,
  createControlServer,
  createWorker,
  decryptCockpitAccountFile,
  defaultAgySettingsPath,
  executeAntigravityCockpitSync,
  executeCodexCockpitSync,
  findExpiringResetCreditCandidate,
  parseCodexOrcaSnapshot,
  patchCodexConfigPreamble,
  planAntigravityCockpitSync,
  planCodexCockpitSync,
  readCodexConfigState,
  resolveCodexAccountHome,
  restoreCustomProviderFallback,
  restoreOpenAiRelayFallback,
  withCodexOrcaIdentity,
} from './src/worker.mjs';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

function codexRateLimit(fiveUsed, weekUsed, { updatedAt = NOW, planType = 'plus', credits = 0, creditExpiresAt = null, monthlyUsed = null, status = 'ok', failureKind = null, readingRuntime = 'host' } = {}) {
  return {
    provider: 'codex',
    session: fiveUsed === null ? null : { usedPercent: fiveUsed, windowMinutes: 300, resetsAt: NOW + 3 * HOUR },
    weekly: weekUsed === null ? null : { usedPercent: weekUsed, windowMinutes: 10080, resetsAt: NOW + 100 * HOUR },
    monthly: monthlyUsed === null ? null : { usedPercent: monthlyUsed, windowMinutes: 43_200, resetsAt: NOW + 200 * HOUR },
    planType,
    rateLimitResetCredits: credits > 0
      ? { availableCount: credits, nextExpiresAt: creditExpiresAt ?? (NOW + 24 * HOUR) }
      : { availableCount: 0, nextExpiresAt: null },
    updatedAt,
    error: status === 'ok' ? null : 'mock error',
    status,
    usageMetadata: {
      ...(failureKind ? { failureKind } : {}),
      readingAccount: { accountId: null, runtime: readingRuntime, wslDistro: null },
    },
  };
}

function codexAccountRow(id, email, { providerAccountId = `pid-${id}`, workspaceLabel = 'Personal', workspaceAccountId = `wid-${id}`, managedHomeRuntime = 'host', wslDistro = null } = {}) {
  return {
    id,
    email,
    managedHomeRuntime,
    wslDistro,
    providerAccountId,
    workspaceLabel,
    workspaceAccountId,
    createdAt: NOW - HOUR,
    updatedAt: NOW - HOUR,
    lastAuthenticatedAt: NOW - HOUR,
  };
}

function codexHarness(t, {
  run,
  runCodex,
  readCockpitCodex,
  now = () => NOW,
  codexPrefs = { auto: true, automationMode: 'plugin', source: 'orca' },
  codexHistory = [],
  initialCodexToml = `model = "gpt-6.3-astra"\nmodel_provider = "openai"\n\n[model_providers.company_fallback]\nname = "Company Gateway"\nbase_url = "https://api.company.test/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nenv_key = "COMPANY_CODEX_API_KEY"\n\n[mcp_servers.demo]\ncommand = "node"\n`,
  env = { COMPANY_CODEX_API_KEY: 'sk-company-test' },
  store: externalStore = null,
  redeemResetCredit = undefined,
  resolveAccountHome = undefined,
  codexSseRelay = createCodexSseRelay({ preferredPort: 0 }),
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-codex-rotator-test-'));
  const settingsPath = join(dir, 'agy-settings.json');
  const codexConfigPath = join(dir, 'config.toml');
  writeFileSync(settingsPath, '{}\n', 'utf8');
  if (initialCodexToml !== null) writeFileSync(codexConfigPath, initialCodexToml, 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = externalStore ?? new Map([
    ['account-panel-preferences', { pool: 'gemini', auto: false }],
    ['account-switch-history', []],
    ['codex-panel-preferences', codexPrefs],
    ['codex-switch-history', codexHistory],
  ]);
  const handlers = new Map();
  const calls = [];
  const posts = new Map();
  const log = [];
  let tick;
  const subscription = () => ({ dispose() {} });

  const defaultAgyRun = async () => ({
    accounts: [{ id: 'agy-1', email: 'agy@example.test', usage: { status: 'ok', updatedAt: now(), buckets: [] } }],
    activeAccountId: 'agy-1',
    chatUsesAgy: true,
    currentAccount: { identityKnown: true, email: 'agy@example.test' },
  });

  const worker = createWorker({
    commands: { register: subscription },
    events: { on: subscription },
    storage: { get: async (key) => store.get(key), set: async (key, value) => { store.set(key, value); } },
    panels: {
      handle: (name, fn) => { handlers.set(name, fn); return subscription(); },
      post: (name, state) => {
        const list = posts.get(name) ?? [];
        list.push(state);
        posts.set(name, list);
      },
    },
    host: { call: async (method, params) => { calls.push({ method, params }); } },
    log: (message) => log.push(message),
  }, {
    run: run ?? defaultAgyRun,
    runCodex: runCodex ?? run,
    readCockpitCodex,
    now,
    settingsPath,
    codexConfigPath,
    env,
    enableCodex: true,
    ...(redeemResetCredit ? { redeemResetCredit } : {}),
    ...(resolveAccountHome ? { resolveAccountHome } : {}),
    ...(codexSseRelay ? { codexSseRelay } : {}),
    schedule: (fn) => { tick = fn; return 99; },
    cancel: () => {},
  });
  t.after(worker.dispose);
  return { handlers, calls, posts, log, store, tick, codexConfigPath, settingsPath };
}

test('parseCodexOrcaSnapshot deduplicates System Default, isolates WSL, preserves reset credits and monthly-only seats', () => {
  const payload = {
    codex: {
      accounts: [
        codexAccountRow('a', 'alice@example.test', { providerAccountId: 'pid-alice', workspaceLabel: 'Personal' }),
        codexAccountRow('b', 'bob@example.test', { providerAccountId: 'pid-bob', workspaceLabel: 'Team' }),
        codexAccountRow('c', 'corp@example.test', { providerAccountId: 'pid-corp', workspaceLabel: 'Enterprise' }),
        codexAccountRow('wsl-1', 'wsl@example.test', { managedHomeRuntime: 'wsl', wslDistro: 'Ubuntu' }),
      ],
      activeAccountId: null,
      activeAccountIdsByRuntime: { host: null, wsl: { Ubuntu: 'wsl-1' } },
      systemDefault: {
        hasAuth: true,
        authKind: 'oauth',
        email: 'alice@example.test',
        providerAccountId: 'pid-alice',
        workspaceLabel: 'Personal',
      },
    },
    rateLimits: {
      codex: codexRateLimit(15, 5, { credits: 2, updatedAt: NOW }),
      inactiveCodexAccounts: [
        { accountId: 'a', rateLimits: codexRateLimit(20, 5, { credits: 2, updatedAt: NOW - 60_000 }) },
        { accountId: 'b', rateLimits: codexRateLimit(5, 10, { planType: 'pro', credits: 1, updatedAt: NOW }) },
        { accountId: 'c', rateLimits: codexRateLimit(null, null, { monthlyUsed: 40, planType: 'enterprise', updatedAt: NOW }) },
      ],
    },
  };

  const parsed = parseCodexOrcaSnapshot(payload);
  assert.equal(parsed.wslCount, 1);
  assert.equal(parsed.accounts.length, 3);
  assert.equal(parsed.activeAccountId, 'a');
  assert.equal(parsed.systemDefaultDuplicateOf, 'a');
  const alice = parsed.accounts.find((x) => x.id === 'a');
  assert.equal(alice.activeViaSystemDefault, true);
  assert.equal(alice.usage.session.usedPercent, 15);
  assert.equal(alice.resetCredits.availableCount, 2);

  const ranked = rankAccounts(parsed, NOW, { extractWindows: extractCodexWindows });
  const corp = ranked.accounts.find((x) => x.id === 'c');
  assert.equal(corp.monthlyOnly, true);
  assert.equal(corp.valid, false);
  assert.equal(corp.monthly.remaining, 60);
  // Only dual-window usable accounts ('a' and 'b') count toward usableCount.
  assert.equal(ranked.usableCount, 2);
  assert.equal(ranked.best.id, 'b');
});

test('Cockpit Codex client defaults to cache-only refresh=false, normalizes quota units, and enforces strict workspace matching', async () => {
  const sentCommands = [];
  const server = { port: 43123, token: 'tok' };
  const rawQuota = (id, fiveRem, weekRem, resetSec) => ({
    platform: 'codex',
    accountId: id,
    quota: {
      status: 'available',
      updatedAt: Math.floor(NOW / 1000),
      data: {
        hourly: { remainingPercent: fiveRem, resetAt: resetSec, windowMinutes: 300 },
        weekly: { remainingPercent: weekRem, resetAt: resetSec + 86400, windowMinutes: 10080 },
        resetCreditsAvailable: 3,
        resetCreditsNextExpiresAt: resetSec + 3600,
      },
    },
  });

  const normalized = normalizeCockpitCodexQuota(rawQuota('c1', 82, 41, Math.floor((NOW + HOUR) / 1000)), 'c1');
  assert.equal(normalized.status, 'ok');
  assert.equal(normalized.session.usedPercent, 18);
  assert.equal(normalized.weekly.usedPercent, 59);
  assert.equal(normalized.session.resetsAt, NOW + HOUR);
  assert.equal(normalized.resetCredits.availableCount, 3);

  const read = createCockpitCodexSource({
    now: () => NOW,
    discover: async () => server,
    request: async (_srv, cmd) => {
      sentCommands.push(cmd);
      if (cmd.operation === 'list') {
        return [
          { id: 'c1', email: 'shared@example.test', name: 'Personal', plan: 'plus' },
          { id: 'c2', email: 'shared@example.test', name: 'Team', plan: 'team' },
          { id: 'c3', email: 'api@example.test', name: 'API', plan: null },
        ];
      }
      if (cmd.accountId === 'c3') {
        return {
          platform: 'codex',
          accountId: 'c3',
          quota: { status: 'available', updatedAt: Math.floor(NOW / 1000), data: { providerUsage: { remaining: 50 } } },
        };
      }
      return rawQuota(cmd.accountId, 80, 90, Math.floor((NOW + HOUR) / 1000));
    },
  });

  // Default allowActiveRefresh=false must NEVER issue refresh=true even when refresh=true is passed.
  const cockpit = await read({ activeEmail: 'shared@example.test', activeWorkspaceLabel: 'Personal', refresh: true, force: true, allowActiveRefresh: false });
  assert.ok(sentCommands.every((c) => c.operation !== 'quota' || c.refresh === false));

  const orcaParsed = parseCodexOrcaSnapshot({
    codex: {
      accounts: [
        codexAccountRow('orca-p', 'shared@example.test', { workspaceLabel: 'Personal' }),
        codexAccountRow('orca-t', 'shared@example.test', { workspaceLabel: 'Team' }),
      ],
      activeAccountId: 'orca-p',
      systemDefault: { hasAuth: false, authKind: 'none' },
    },
    rateLimits: {},
  });

  const merged = withCodexOrcaIdentity(cockpit, orcaParsed);
  assert.equal(merged.accounts.find((x) => x.id === 'c1').orcaAccountArg, 'orca-p');
  assert.equal(merged.accounts.find((x) => x.id === 'c2').orcaAccountArg, 'orca-t');
  assert.equal(merged.accounts.find((x) => x.id === 'c3').unswitchableReason, 'api_key_account');
  assert.equal(merged.activeAccountId, 'c1');

  // Verify requestCockpit accepts codex list/quota and still rejects writes like 'switch'.
  await assert.rejects(requestCockpit(server, { platform: 'codex', operation: 'switch' }, 1000, EventTarget), /不支持的/);
});

test('Codex automationMode=orca-native pauses plugin auto-switch while plugin mode rotates, masks history, and honors skip', async (t) => {
  let at = NOW;
  let active = 'a';
  let quotas = { a: [95, 20], b: [10, 10] }; // a has 5% remaining (<10%), b has 90% remaining
  const writes = [];
  const runCodex = async (args) => {
    if (args[1] === 'select') {
      active = args[5];
      writes.push(active);
      return {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
      };
    }
    const activeRl = codexRateLimit(quotas[active][0], quotas[active][1], { updatedAt: at });
    const other = active === 'a' ? 'b' : 'a';
    return {
      codex: {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
        systemDefault: { hasAuth: false, authKind: 'none' },
      },
      rateLimits: {
        codex: activeRl,
        inactiveCodexAccounts: [{ accountId: other, rateLimits: codexRateLimit(quotas[other][0], quotas[other][1], { updatedAt: at }) }],
      },
    };
  };

  const h = codexHarness(t, {
    now: () => at,
    runCodex,
    codexPrefs: { auto: true, automationMode: 'orca-native', source: 'orca' },
  });

  await h.handlers.get('codex.refresh')();
  await h.tick();
  // Wait for async codex refresh triggered by shared tick.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(writes, []);
  const nativeState = await h.handlers.get('codex.read')();
  assert.equal(nativeState.recommendedId, 'b');
  assert.match(nativeState.policy, /Orca 原生模式/);

  // Switch to plugin strategy mode -> auto-rotates to 'b'.
  await h.handlers.get('codex.preferencesSet')({ automationMode: 'plugin' });
  await h.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(writes, ['b']);

  // Enable masking -> zero raw emails leak in codex snapshot (including switchHistory & lastSwitchNotice).
  await h.handlers.get('codex.preferencesSet')({ masked: true });
  const masked = await h.handlers.get('codex.read')();
  assert.equal(masked.switchHistory.length, 1);
  assert.equal(masked.switchHistory[0].kind, 'auto');
  assert.doesNotMatch(JSON.stringify(masked), /@example\.test/);

  // Skip 'a' and verify nextId becomes null; clear history.
  const skipRes = await h.handlers.get('codex.toggleSkip')({ id: 'a' });
  assert.deepEqual(skipRes, { success: true, excluded: true });
  assert.equal((await h.handlers.get('codex.read')()).nextId, null);

  await h.handlers.get('codex.historyClear')();
  assert.deepEqual((await h.handlers.get('codex.read')()).switchHistory, []);
});

test('Codex system-default-api fallback refuses OAuth System Default, activates on API-key System Default, and auto-recovers', async (t) => {
  let at = NOW;
  let active = 'a';
  let sysAuthKind = 'oauth';
  let quotas = { a: [95, 20], b: [95, 20] }; // both < 10% remaining
  const runCodex = async (args) => {
    if (args[1] === 'select') {
      active = args[5] === 'system' ? null : args[5];
      return {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
      };
    }
    return {
      codex: {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
        systemDefault: { hasAuth: true, authKind: sysAuthKind, email: sysAuthKind === 'oauth' ? 'sys@example.test' : null },
      },
      rateLimits: {
        codex: active ? codexRateLimit(quotas[active][0], quotas[active][1], { updatedAt: at }) : codexRateLimit(null, null, { status: 'unavailable', failureKind: 'usage-unavailable', updatedAt: at }),
        inactiveCodexAccounts: ['a', 'b']
          .filter((id) => id !== active)
          .map((id) => ({ accountId: id, rateLimits: codexRateLimit(quotas[id][0], quotas[id][1], { updatedAt: at }) })),
      },
    };
  };

  const h = codexHarness(t, {
    now: () => at,
    runCodex,
    codexPrefs: { auto: true, automationMode: 'plugin', source: 'orca', fallbackMode: 'system-default-api', apiFallback: true },
  });

  await h.handlers.get('codex.refresh')();
  // Manual attempt while System Default is OAuth must be refused.
  const refused = await h.handlers.get('codex.providerSet')({ mode: 'api' });
  assert.equal(refused.success, false);
  assert.match(refused.reason, /不是 API Key/);

  // Once System Default is API Key and all managed accounts are low -> auto-switches to 'system'.
  sysAuthKind = 'api-key';
  await h.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const inApi = await h.handlers.get('codex.read')();
  assert.equal(active, null);
  assert.equal(inApi.providerMode, 'api');
  assert.equal(inApi.autoFallbackActive, true);

  // Account 'b' recovers -> auto-recovers back to 'b'.
  quotas.b = [10, 10];
  at += 31_000;
  await h.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const recovered = await h.handlers.get('codex.read')();
  assert.equal(active, 'b');
  assert.equal(recovered.providerMode, 'account');
  assert.equal(recovered.autoFallbackActive, false);
});

test('Codex custom-provider TOML surgical patch, crash recovery, user-edit protection, and re-read-before-rollback', async (t) => {
  const sampleToml = [
    '# User comment',
    'model = "gpt-6.3-astra"',
    'model_provider = "openai"',
    '',
    '[model_providers.company_fallback]',
    'name = "Company"',
    'base_url = "https://gw.company.test/v1"',
    'requires_openai_auth = false',
    'env_key = "COMPANY_CODEX_API_KEY"',
    '',
    '[mcp_servers.keep_me]',
    'command = "node"',
    '',
  ].join('\r\n');

  const patched = patchCodexConfigPreamble(sampleToml, { model_provider: 'company_fallback', model: 'gpt-5-fallback' });
  assert.match(patched, /model_provider = "company_fallback"/);
  assert.match(patched, /model = "gpt-5-fallback"/);
  assert.match(patched, /\[mcp_servers\.keep_me\]/);
  assert.match(patched, /# User comment/);
  assert.ok(patched.includes('\r\n'));

  // Test end-to-end crash recovery + re-read-before-rollback.
  let at = NOW;
  let active = 'a';
  let selectBehavior = 'ok'; // 'ok' | 'fail-uncommitted' | 'fail-after-commit'
  let cockpitQuotas = { a: [5, 50], b: [5, 60] }; // remaining %
  const sharedStore = new Map([
    ['account-panel-preferences', { pool: 'gemini', auto: false }],
    ['account-switch-history', []],
    ['codex-panel-preferences', {
      auto: true,
      automationMode: 'plugin',
      source: 'cockpit',
      fallbackMode: 'custom-provider',
      fallbackProvider: 'company_fallback',
      fallbackModel: 'gpt-5-fallback',
      apiFallback: true,
    }],
    ['codex-switch-history', []],
  ]);

  const runCodex = async (args) => {
    if (args[1] === 'select') {
      if (selectBehavior === 'fail-uncommitted') throw new Error('network error');
      if (selectBehavior === 'fail-after-commit') {
        active = args[5] === 'system' ? null : args[5];
        throw new Error('config mirror warning');
      }
      active = args[5] === 'system' ? null : args[5];
      return {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
      };
    }
    return {
      codex: {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
        systemDefault: active === null
          ? { hasAuth: true, authKind: 'api-key', email: null }
          : { hasAuth: false, authKind: 'none' },
      },
      rateLimits: {},
    };
  };

  const readCockpitCodex = async () => ({
    accounts: ['a', 'b'].map((id) => ({
      id: `cpt-${id}`,
      email: `${id}@example.test`,
      workspaceLabel: 'Personal',
      planType: 'plus',
      usage: {
        status: 'ok',
        updatedAt: at,
        session: { usedPercent: 100 - cockpitQuotas[id][0], windowMinutes: 300, resetsAt: at + HOUR },
        weekly: { usedPercent: 100 - cockpitQuotas[id][1], windowMinutes: 10080, resetsAt: at + 100 * HOUR },
        monthly: null,
        resetCredits: null,
      },
    })),
    activeAccountId: active ? `cpt-${active}` : null,
  });

  const h1 = codexHarness(t, { now: () => at, runCodex, readCockpitCodex, store: sharedStore });
  await h1.handlers.get('codex.refresh')();
  await h1.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));

  // Entered custom-provider API fallback, switched Orca to 'system' (CODEX_HOME flip), and persisted origin!
  const cfgInFallback = readCodexConfigState(h1.codexConfigPath);
  assert.equal(cfgInFallback.modelProvider, 'company_fallback');
  assert.equal(cfgInFallback.model, 'gpt-5-fallback');
  assert.equal(active, null);
  assert.equal((await h1.handlers.get('codex.read')()).autoFallbackActive, true);

  // Case A: account 'b' recovers, select fails WITHOUT committing -> config.toml rolls back to company_fallback!
  cockpitQuotas.b = [90, 80];
  selectBehavior = 'fail-uncommitted';
  at += 31_000;
  await h1.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(readCodexConfigState(h1.codexConfigPath).modelProvider, 'company_fallback');

  // Case B: Simulate restart (crash recovery) + select commits before throwing -> config.toml MUST stay 'openai' (no blind rollback)!
  selectBehavior = 'fail-after-commit';
  at += 31_000;
  const h2 = codexHarness(t, {
    now: () => at,
    runCodex,
    readCockpitCodex,
    store: sharedStore,
    initialCodexToml: readFileSync(h1.codexConfigPath, 'utf8'),
  });
  await h2.handlers.get('codex.refresh')();
  assert.equal((await h2.handlers.get('codex.read')()).autoFallbackActive, true);
  await h2.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(active, 'b');
  assert.equal(readCodexConfigState(h2.codexConfigPath).modelProvider, 'openai');
  assert.equal(readCodexConfigState(h2.codexConfigPath).model, 'gpt-6.3-astra');

  // User-edit protection: if user manually changes model_provider away from appliedProvider, restore does NOT overwrite!
  const applied = applyCustomProviderFallback(h2.codexConfigPath, { fallbackProvider: 'company_fallback', fallbackModel: 'gpt-5-fallback', now: () => at });
  const manualToml = patchCodexConfigPreamble(readFileSync(h2.codexConfigPath, 'utf8'), { model_provider: 'user_manual_gw' });
  writeFileSync(h2.codexConfigPath, manualToml, 'utf8');
  const restoreRes = restoreCustomProviderFallback(h2.codexConfigPath, applied.origin);
  assert.equal(restoreRes.restored, false);
  assert.equal(restoreRes.userModified, true);
  assert.equal(readCodexConfigState(h2.codexConfigPath).modelProvider, 'user_manual_gw');
});

test('dual-platform worker updates both agy-status and codex-status independently', async (t) => {
  const h = codexHarness(t, {
    runCodex: async () => ({
      codex: {
        accounts: [codexAccountRow('a', 'a@example.test')],
        activeAccountId: 'a',
        activeAccountIdsByRuntime: { host: 'a', wsl: {} },
        systemDefault: { hasAuth: false, authKind: 'none' },
      },
      rateLimits: {
        codex: codexRateLimit(20, 10, { updatedAt: NOW }),
        inactiveCodexAccounts: [],
      },
    }),
  });
  await h.handlers.get('accounts.refresh')();
  await h.handlers.get('codex.refresh')();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const statusIds = new Set(h.calls.filter((c) => c.method === 'statusBar.update').map((c) => c.params.id));
  assert.ok(statusIds.has('agy-status'));
  assert.ok(statusIds.has('codex-status'));
});

test('Codex custom-provider auto-selects single provider, avoids pausing when unconfigured, and activates immediately once armed', async (t) => {
  let at = NOW;
  let active = 'a';
  const runCodex = async (args) => {
    if (args[1] === 'select') {
      active = args[5] === 'system' ? null : args[5];
      return {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
      };
    }
    return {
      codex: {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
        systemDefault: active === null
          ? { hasAuth: true, authKind: 'api-key', email: null }
          : { hasAuth: false, authKind: 'none' },
      },
      rateLimits: {
        codex: active ? codexRateLimit(96, 10, { updatedAt: at }) : codexRateLimit(null, null, { status: 'unavailable', updatedAt: at }),
        inactiveCodexAccounts: ['a', 'b']
          .filter((id) => id !== active)
          .map((id) => ({ accountId: id, rateLimits: codexRateLimit(98, 10, { updatedAt: at }) })),
      },
    };
  };

  // Case 1: two providers in config.toml and none picked yet -> must NOT trip paused during allLow poll.
  const twoProvidersToml = [
    'model = "gpt-6.3-astra"',
    'model_provider = "openai"',
    '',
    '[model_providers.gw_a]',
    'name = "GW A"',
    'base_url = "https://a.test/v1"',
    'requires_openai_auth = false',
    'env_key = "COMPANY_CODEX_API_KEY"',
    '',
    '[model_providers.gw_b]',
    'name = "GW B"',
    'base_url = "https://b.test/v1"',
    'requires_openai_auth = false',
    'env_key = "COMPANY_CODEX_API_KEY"',
    '',
  ].join('\n');
  const hUnconfigured = codexHarness(t, {
    now: () => at,
    runCodex,
    initialCodexToml: twoProvidersToml,
    codexPrefs: { auto: true, automationMode: 'plugin', source: 'orca', fallbackMode: 'custom-provider', fallbackProvider: '', apiFallback: true },
  });
  await hUnconfigured.handlers.get('codex.refresh')();
  await hUnconfigured.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const stUnconfigured = await hUnconfigured.handlers.get('codex.read')();
  assert.equal(stUnconfigured.paused, false);
  assert.equal(stUnconfigured.providerMode, 'account');
  assert.match(stUnconfigured.policy, /选定自定义保底 Provider/);

  // Selecting gw_a immediately saves AND enters API fallback (switching Orca to system) without waiting for next tick.
  await hUnconfigured.handlers.get('codex.preferencesSet')({ fallbackProvider: 'gw_a' });
  const stAfterPick = await hUnconfigured.handlers.get('codex.read')();
  assert.equal(stAfterPick.fallbackProvider, 'gw_a');
  assert.equal(stAfterPick.providerMode, 'api');
  assert.equal(stAfterPick.autoFallbackActive, true);
  assert.equal(active, null);
  assert.equal(readCodexConfigState(hUnconfigured.codexConfigPath).modelProvider, 'gw_a');

  // Manual switch back to account mode while all accounts remain low restores config.toml AND returns Orca to previousAccountId ('a').
  const backRes = await hUnconfigured.handlers.get('codex.providerSet')({ mode: 'account' });
  assert.equal(backRes.success, true);
  assert.equal(active, 'a');
  assert.equal(readCodexConfigState(hUnconfigured.codexConfigPath).modelProvider, 'openai');

  // Case 2: single provider in config.toml -> switching fallbackMode to custom-provider auto-fills it.
  const hSingle = codexHarness(t, {
    now: () => at,
    runCodex,
    codexPrefs: { auto: true, automationMode: 'plugin', source: 'orca', fallbackMode: 'off', fallbackProvider: '', apiFallback: false },
  });
  await hSingle.handlers.get('codex.preferencesSet')({ fallbackMode: 'custom-provider' });
  const stAutoFilled = await hSingle.handlers.get('codex.read')();
  assert.equal(stAutoFilled.fallbackProvider, 'company_fallback');
});

test('Codex openai-relay keeps model_provider=openai, swaps auth.json with backup, survives crash, and restores byte-for-byte', async (t) => {
  let at = NOW;
  let active = 'a';
  let selectBehavior = 'ok';
  let cockpitQuotas = { a: [4, 50], b: [3, 60] };
  const sharedStore = new Map([
    ['account-panel-preferences', { pool: 'gemini', auto: false }],
    ['account-switch-history', []],
    ['codex-panel-preferences', {
      auto: true,
      automationMode: 'plugin',
      source: 'cockpit',
      fallbackMode: 'off',
      fallbackProvider: '',
      fallbackBaseUrl: '',
      fallbackModel: '',
      apiFallback: false,
    }],
    ['codex-switch-history', []],
  ]);

  const runCodex = async (args) => {
    if (args[1] === 'select') {
      if (selectBehavior === 'fail-uncommitted') throw new Error('orca busy');
      active = args[5] === 'system' ? null : args[5];
      return {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
      };
    }
    return {
      codex: {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
        systemDefault: active === null
          ? { hasAuth: true, authKind: 'api-key', email: null }
          : { hasAuth: true, authKind: 'oauth', email: 'a@example.test', providerAccountId: 'pid-a' },
      },
      rateLimits: {},
    };
  };

  const readCockpitCodex = async () => ({
    accounts: ['a', 'b'].map((id) => ({
      id: `cpt-${id}`,
      email: `${id}@example.test`,
      workspaceLabel: 'Personal',
      planType: 'plus',
      usage: {
        status: 'ok',
        updatedAt: at,
        session: { usedPercent: 100 - cockpitQuotas[id][0], windowMinutes: 300, resetsAt: at + HOUR },
        weekly: { usedPercent: 100 - cockpitQuotas[id][1], windowMinutes: 10080, resetsAt: at + 100 * HOUR },
        monthly: null,
        resetCredits: null,
      },
    })),
    activeAccountId: active ? `cpt-${active}` : null,
  });

  const h = codexHarness(t, { now: () => at, runCodex, readCockpitCodex, store: sharedStore });
  const { authPath, fallbackAuthPath, backupAuthPath } = codexAuthPaths(h.codexConfigPath);
  const originalOAuthJson = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'oauth-secret-a' } }, null, 2) + '\n';
  writeFileSync(authPath, originalOAuthJson, 'utf8');

  // Switching to openai-relay auto-fills fallbackBaseUrl from [model_providers.company_fallback].
  await h.handlers.get('codex.preferencesSet')({ fallbackMode: 'openai-relay', apiFallback: true });
  const beforeAuth = await h.handlers.get('codex.read')();
  assert.equal(beforeAuth.fallbackBaseUrl, 'https://api.company.test/v1');
  assert.equal(beforeAuth.fallbackAuthReady, false);

  // Without auth.api-fallback.json, all-low poll must NOT trip paused and must refuse manual switch cleanly.
  await h.handlers.get('codex.refresh')();
  await h.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal((await h.handlers.get('codex.read')()).paused, false);
  const missingKeyRes = await h.handlers.get('codex.providerSet')({ mode: 'api' });
  assert.equal(missingKeyRes.success, false);
  assert.match(missingKeyRes.reason, /auth\.api-fallback\.json/);

  // Place auth.api-fallback.json -> next poll immediately enters openai-relay fallback!
  writeFileSync(fallbackAuthPath, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-relay-test' }), 'utf8');
  await h.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));

  const inRelay = await h.handlers.get('codex.read')();
  assert.equal(active, null);
  assert.equal(inRelay.providerMode, 'api');
  assert.equal(inRelay.activeFallbackKind, 'openai-relay');
  assert.equal(inRelay.autoFallbackActive, true);
  assert.equal(inRelay.providerLabel, 'api.company.test');
  assert.equal(inRelay.relayActive, true);
  assert.ok(Number.isInteger(inRelay.relayPort) && inRelay.relayPort > 0);
  const expectedLocalRelayUrl = `http://127.0.0.1:${inRelay.relayPort}/v1`;

  const cfgInRelay = readCodexConfigState(h.codexConfigPath);
  assert.equal(cfgInRelay.modelProvider, 'openai');
  assert.equal(cfgInRelay.openaiBaseUrl, expectedLocalRelayUrl);
  assert.equal(cfgInRelay.currentAuthMode, 'apikey');
  assert.equal(cfgInRelay.authBackupPresent, true);
  assert.equal(readFileSync(backupAuthPath, 'utf8'), originalOAuthJson);
  assert.equal(JSON.parse(readFileSync(authPath, 'utf8')).OPENAI_API_KEY, 'sk-relay-test');

  // Re-applying while already active must NEVER overwrite the original OAuth backup with the API key!
  applyOpenAiRelayFallback(h.codexConfigPath, {
    fallbackBaseUrl: expectedLocalRelayUrl,
    targetBaseUrl: 'https://api.company.test/v1',
    localProxyPort: inRelay.relayPort,
    now: () => at,
  });
  assert.equal(readFileSync(backupAuthPath, 'utf8'), originalOAuthJson);

  // Recovery failure without commit rolls back openai_base_url + API auth.json and keeps OAuth backup safe!
  cockpitQuotas.b = [92, 85];
  selectBehavior = 'fail-uncommitted';
  at += 31_000;
  await h.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(readCodexConfigState(h.codexConfigPath).openaiBaseUrl, expectedLocalRelayUrl);
  assert.equal(readFileSync(backupAuthPath, 'utf8'), originalOAuthJson);
  assert.equal(JSON.parse(readFileSync(authPath, 'utf8')).OPENAI_API_KEY, 'sk-relay-test');

  // Clear pause and let recovery succeed -> restores OAuth auth.json byte-for-byte, removes openai_base_url, selects 'b'.
  selectBehavior = 'ok';
  at += 31_000;
  await h.handlers.get('codex.preferencesSet')({ resume: true });
  const recovered = await h.handlers.get('codex.read')();
  assert.equal(active, 'b');
  assert.equal(recovered.providerMode, 'account');
  assert.equal(recovered.autoFallbackActive, false);
  assert.equal(recovered.relayActive, false);
  const cfgRecovered = readCodexConfigState(h.codexConfigPath);
  assert.equal(cfgRecovered.modelProvider, 'openai');
  assert.equal(cfgRecovered.openaiBaseUrl, null);
  assert.equal(cfgRecovered.authBackupPresent, false);
  assert.equal(readFileSync(authPath, 'utf8'), originalOAuthJson);

  // User-edit protection: manually modifying openai_base_url prevents overwrite on restore.
  const appliedAgain = applyOpenAiRelayFallback(h.codexConfigPath, { fallbackBaseUrl: 'https://api.company.test/v1', now: () => at });
  writeFileSync(h.codexConfigPath, patchCodexConfigPreamble(readFileSync(h.codexConfigPath, 'utf8'), { openai_base_url: 'https://custom-user.test/v1' }), 'utf8');
  const modRes = restoreOpenAiRelayFallback(h.codexConfigPath, appliedAgain.origin);
  assert.equal(modRes.restored, false);
  assert.equal(modRes.userModified, true);
  assert.equal(readCodexConfigState(h.codexConfigPath).openaiBaseUrl, 'https://custom-user.test/v1');
});

test('Codex reset credits: strict home validation, manual redeem, and 10-minute non-100% auto-redeem with idempotency ledger', async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'codex-credit-home-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const sysCfg = join(tmpDir, 'config.toml');
  const sysAuth = join(tmpDir, 'auth.json');
  writeFileSync(sysAuth, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' }), 'utf8');
  assert.throws(() => resolveCodexAccountHome('../escape', { codexConfigPath: sysCfg }), /无效/);
  assert.throws(() => resolveCodexAccountHome('system', { codexConfigPath: sysCfg }), /API Key/);

  // Pure expiry matcher checks: >10m skipped, 100%/100% full skipped, <=10m & <100% selected!
  const mkAcc = (id, fiveRem, weekRem, expOffsetMs) => ({
    id,
    identityKey: `id:${id}`,
    switchable: true,
    orcaAccountArg: id,
    fiveHour: { valid: true, remaining: fiveRem },
    weekly: { valid: true, remaining: weekRem },
    resetCredits: { availableCount: 1, nextExpiresAt: NOW + expOffsetMs },
  });
  assert.equal(findExpiringResetCreditCandidate([mkAcc('far', 50, 80, 11 * 60_000)], { now: NOW }), null);
  assert.equal(findExpiringResetCreditCandidate([mkAcc('full', 100, 100, 5 * 60_000)], { now: NOW }), null);
  assert.equal(findExpiringResetCreditCandidate([mkAcc('expired', 50, 80, -1_000)], { now: NOW }), null);
  const picked = findExpiringResetCreditCandidate([mkAcc('due', 100, 84, 8 * 60_000)], { now: NOW });
  assert.equal(picked?.account.id, 'due');
  assert.equal(AUTO_REDEEM_WINDOW_MS, 10 * 60_000);

  // End-to-end manual + auto-redeem with durable idempotency ledger.
  let at = NOW;
  let bCredits = 2;
  let bWeekUsed = 16; // 84% remaining (non-100%)
  let bExp = NOW + 8 * 60_000; // 8 minutes left (< 10 minutes!)
  const redeemCalls = [];

  const runCodex = async () => ({
    codex: {
      accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
      activeAccountId: 'a',
      activeAccountIdsByRuntime: { host: 'a', wsl: {} },
      systemDefault: { hasAuth: false, authKind: 'none' },
    },
    rateLimits: {
      codex: codexRateLimit(20, 10, { updatedAt: at, credits: 1, creditExpiresAt: at + 24 * HOUR }),
      inactiveCodexAccounts: [{
        accountId: 'b',
        rateLimits: codexRateLimit(0, bWeekUsed, { updatedAt: at, credits: bCredits, creditExpiresAt: bExp }),
      }],
    },
  });

  const h = codexHarness(t, {
    now: () => at,
    runCodex,
    codexPrefs: { auto: true, automationMode: 'plugin', source: 'orca', autoRedeemExpiringCredit: false },
    resolveAccountHome: (arg) => `/mock/codex-accounts/${arg}/home`,
    redeemResetCredit: async ({ codexHomePath, idempotencyKey }) => {
      redeemCalls.push({ codexHomePath, idempotencyKey });
      if (codexHomePath.includes('/b/')) {
        bCredits = Math.max(0, bCredits - 1);
        bWeekUsed = 0;
        bExp = at + 14 * 24 * HOUR;
      }
      return { outcome: 'reset' };
    },
  });

  // With autoRedeemExpiringCredit=false, ticking must NOT auto-redeem b even with 8m left.
  await h.handlers.get('codex.refresh')();
  await h.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(redeemCalls.length, 0);

  // Manual redeem on 'a' works immediately and appends reset_credit to history.
  const manualRes = await h.handlers.get('codex.redeemResetCredit')({ id: 'a' });
  assert.equal(manualRes.success, true);
  assert.equal(manualRes.outcome, 'reset');
  assert.equal(redeemCalls.length, 1);
  assert.equal(redeemCalls[0].codexHomePath, '/mock/codex-accounts/a/home');
  assert.equal((await h.handlers.get('codex.read')()).switchHistory[0].kind, 'reset_credit');

  // Enable autoRedeemExpiringCredit=true -> immediately auto-redeems 'b' (8m left & 84% weekly < 100%)!
  await h.handlers.get('codex.preferencesSet')({ autoRedeemExpiringCredit: true });
  assert.equal(redeemCalls.length, 2);
  assert.equal(redeemCalls[1].codexHomePath, '/mock/codex-accounts/b/home');
  assert.equal(bCredits, 1);
  assert.equal(bWeekUsed, 0);

  // Subsequent ticks must NOT double-spend even if expiry remained unchanged.
  bExp = NOW + 8 * 60_000;
  bWeekUsed = 5;
  await h.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(redeemCalls.length, 2);
});

test('Codex SSE relay: rejects WebSocket upgrades with 426, streams HTTP SSE, and upgrades legacy remote openai-relay on boot', async (t) => {
  const seen = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.write('event: response.created\ndata: {"type":"response.created"}\n\n');
      setTimeout(() => {
        res.end('event: response.completed\ndata: {"type":"response.completed"}\n\n');
      }, 15);
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;

  const relay = createCodexSseRelay({ preferredPort: 0 });
  t.after(() => relay.stop());
  const info = await relay.ensureStarted(`http://127.0.0.1:${upstreamPort}/proxy/v1`);
  assert.equal(info.running, true);
  assert.equal(info.localBaseUrl, `http://127.0.0.1:${info.port}/v1`);

  // 1. Raw HTTP/1.1 WebSocket upgrade MUST get 426 Upgrade Required so Codex falls back to HTTP SSE immediately.
  const wsResponse = await new Promise((resolve, reject) => {
    const sock = net.connect(info.port, '127.0.0.1', () => {
      sock.write(
        'GET /v1/responses HTTP/1.1\r\n' +
        `Host: 127.0.0.1:${info.port}\r\n` +
        'Connection: Upgrade\r\n' +
        'Upgrade: websocket\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
      );
    });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
  assert.match(wsResponse, /^HTTP\/1\.1 426 Upgrade Required\r\n/);
  assert.match(wsResponse, /websocket_disabled/);

  // 2. HTTP POST /v1/responses streams SSE transparently with /v1 stripped onto upstream /proxy/v1!
  const sseRes = await fetch(`${info.localBaseUrl}/responses?foo=bar`, {
    method: 'POST',
    headers: { Authorization: 'Bearer sk-stream-test', 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6.3-astra', stream: true }),
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  assert.match(sseText, /response\.created/);
  assert.match(sseText, /response\.completed/);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/proxy/v1/responses?foo=bar');
  assert.equal(seen[0].auth, 'Bearer sk-stream-test');

  // 3. Booting controller with legacy direct https:// openai-relay upgrades config.toml to local SSE relay automatically!
  const dir = mkdtempSync(join(tmpdir(), 'orca-codex-legacy-relay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacyCfg = join(dir, 'config.toml');
  const { authPath, fallbackAuthPath, backupAuthPath } = codexAuthPaths(legacyCfg);
  const origOAuth = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'keep-me' } }) + '\n';
  writeFileSync(legacyCfg, 'model = "gpt-6.3-astra"\nmodel_provider = "openai"\nopenai_base_url = "https://legacy.gateway.test/v1"\n', 'utf8');
  writeFileSync(authPath, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-legacy' }) + '\n', 'utf8');
  writeFileSync(fallbackAuthPath, JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-legacy' }) + '\n', 'utf8');
  writeFileSync(backupAuthPath, origOAuth, 'utf8');

  const legacyStore = new Map([
    ['codex-panel-preferences', {
      auto: true,
      automationMode: 'plugin',
      source: 'cockpit',
      fallbackMode: 'openai-relay',
      fallbackBaseUrl: 'https://legacy.gateway.test/v1',
      apiFallback: true,
      autoFallbackActive: true,
      fallbackOrigin: {
        kind: 'openai-relay',
        originalProvider: 'openai',
        originalBaseUrl: null,
        originalModel: 'gpt-6.3-astra',
        appliedProvider: 'openai',
        appliedBaseUrl: 'https://legacy.gateway.test/v1',
        hadOriginalAuth: true,
        appliedAt: NOW - 60_000,
        previousAccountId: 'a',
      },
    }],
  ]);

  const upgradedRelay = createCodexSseRelay({ preferredPort: 0 });
  const legacyHandlers = new Map();
  const sub = () => ({ dispose() {} });
  const legacyWorker = createWorker({
    commands: { register: sub },
    events: { on: sub },
    storage: { get: async (k) => legacyStore.get(k), set: async (k, v) => { legacyStore.set(k, v); } },
    panels: { handle: (name, fn) => { legacyHandlers.set(name, fn); return sub(); }, post: () => {} },
    host: { call: async () => {} },
    log: () => {},
  }, {
    codexConfigPath: legacyCfg,
    codexSseRelay: upgradedRelay,
    runCodex: async () => ({
      codex: { accounts: [codexAccountRow('a', 'a@example.test')], activeAccountId: null, activeAccountIdsByRuntime: { host: null, wsl: {} }, systemDefault: { hasAuth: true, authKind: 'api-key' } },
      rateLimits: {},
    }),
    readCockpitCodex: async () => ({ accounts: [], activeAccountId: null }),
    schedule: () => 1,
    cancel: () => {},
  });
  t.after(() => legacyWorker.dispose());

  const st = await legacyHandlers.get('codex.read')();
  assert.equal(st.providerMode, 'api');
  assert.equal(st.activeFallbackKind, 'openai-relay');
  assert.equal(st.providerLabel, 'legacy.gateway.test');
  assert.equal(st.relayActive, true);
  assert.equal(readCodexConfigState(legacyCfg).openaiBaseUrl, `http://127.0.0.1:${st.relayPort}/v1`);
  assert.equal(readFileSync(backupAuthPath, 'utf8'), origOAuth);
});

test('Control API & MCP server: guards Origin, reports compact status, and resolves recover actions cleanly', async (t) => {
  let state = {
    platform: 'codex',
    providerMode: 'account',
    autoFallbackActive: false,
    apiFallback: true,
    auto: false,
    allLow: false,
    paused: false,
    nextId: 'b',
    automationMode: 'plugin',
    fallbackMode: 'openai-relay',
    relayActive: false,
    poolSummary: { usableCount: 1, eligibleCount: 2, nextRecoveryAt: NOW + HOUR },
    accounts: [{
      id: 'a',
      active: true,
      low: true,
      valid: true,
      fiveHour: { remaining: 0, valid: true, resetsAt: NOW + HOUR },
      weekly: { remaining: 50, valid: true, resetsAt: NOW + 100 * HOUR },
    }],
    switchHistory: [],
    error: null,
    policy: '自动轮换未开启',
  };
  let refreshCount = 0;
  let manualSelectCount = 0;
  let autoFallbackCount = 0;
  const mockCtrl = {
    read: async () => structuredClone(state),
    refresh: async () => { refreshCount += 1; return structuredClone(state); },
    manualSelect: async (mode) => {
      assert.equal(mode, 'next');
      manualSelectCount += 1;
      state = {
        ...state,
        nextId: null,
        accounts: [{ ...state.accounts[0], id: 'b', low: false, fiveHour: { remaining: 95, valid: true, resetsAt: NOW + 5 * HOUR } }],
        switchHistory: [{ kind: 'manual', at: NOW + 10, reason: 'switched to b', success: true }],
      };
      return { success: true };
    },
    autoFallbackNow: async () => {
      autoFallbackCount += 1;
      state = { ...state, providerMode: 'api', autoFallbackActive: true, relayActive: true };
      return { success: true };
    },
    manualSetProvider: async () => ({ success: false, reason: 'should prefer autoFallbackNow' }),
  };

  const srv = createControlServer({ antigravity: mockCtrl, codex: mockCtrl, preferredPort: 0 });
  const started = await srv.start();
  t.after(() => srv.stop());
  assert.ok(started?.port > 0);
  const base = `http://127.0.0.1:${started.port}`;

  // 1. Browser Origin header MUST be rejected (403)
  const originRes = await fetch(`${base}/status`, { headers: { Origin: 'https://evil.example' } });
  assert.equal(originRes.status, 403);

  // 2. Health & compact status
  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.mcpUrl, `${base}/mcp`);

  const statusBody = await (await fetch(`${base}/status?platform=codex`)).json();
  assert.equal(statusBody.platform, 'codex');
  assert.equal(statusBody.hasAlternative, true);
  assert.equal(statusBody.accounts, undefined);

  // 3. Recover switches to reserve account even when auto=false
  const rec1 = await (await fetch(`${base}/recover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'codex' }),
  })).json();
  assert.equal(rec1.action, 'switched_account');
  assert.equal(rec1.retryRecommended, true);
  assert.equal(refreshCount, 1);
  assert.equal(manualSelectCount, 1);

  // 4. Subsequent recover with failedSince <= lastSwitchAt reports already_switched (do not re-switch!)
  const recAlready = await (await fetch(`${base}/recover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'codex', failedSince: NOW }),
  })).json();
  assert.equal(recAlready.action, 'already_switched');
  assert.equal(recAlready.retryRecommended, true);
  assert.equal(manualSelectCount, 1);

  // 5. No reserve accounts + apiFallback=true triggers autoFallbackNow -> switched_to_api, then already_in_api
  state = { ...state, nextId: null, allLow: true, switchHistory: [] };
  const recApi = await (await fetch(`${base}/recover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'codex', allowApiFallback: true }),
  })).json();
  assert.equal(recApi.action, 'switched_to_api');
  assert.equal(recApi.retryRecommended, true);
  assert.equal(autoFallbackCount, 1);

  const recInApi = await (await fetch(`${base}/recover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ platform: 'codex' }),
  })).json();
  assert.equal(recInApi.action, 'already_in_api');
  assert.equal(recInApi.retryRecommended, true);

  // 6. Streamable HTTP MCP: GET returns 405, initialize/tools-list/tools-call work cleanly
  const mcpGet = await fetch(`${base}/mcp`);
  assert.equal(mcpGet.status, 405);

  const init = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  })).json();
  assert.equal(init.result.serverInfo.name, 'account-rotator');
  assert.ok(init.result.instructions.length < 140);

  const tools = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
  })).json();
  assert.deepEqual(tools.result.tools.map((x) => x.name), ['rotator_status', 'rotator_recover']);

  const call = await (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'rotator_recover', arguments: { platform: 'codex' } },
    }),
  })).json();
  const parsed = JSON.parse(call.result.content[0].text);
  assert.equal(parsed.action, 'already_in_api');
});

test('Cockpit-to-Orca sync: decrypts Cockpit Codex accounts, mirrors adds/removes for Codex and Antigravity', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-orca-sync-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  writeFileSync(join(dir, 'secure-account-storage.key'), key.toString('base64'), 'utf8');
  mkdirSync(join(dir, 'codex_accounts'), { recursive: true });

  function seal(kind, payload) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    const ct = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return JSON.stringify({
      version: 1,
      kind,
      algorithm: 'AES-256-GCM',
      key_id: 'local-secure-account-storage-v1',
      nonce: nonce.toString('base64'),
      ciphertext: ct.toString('base64'),
      encrypted_at: 1800000000,
    });
  }

  const decFile = join(dir, 'codex_accounts', 'codex_1.json');
  writeFileSync(decFile, seal('codex', {
    id: 'codex_1',
    email: 'one@example.test',
    auth_mode: 'oauth',
    account_id: 'pid-1',
    tokens: { access_token: 'at-1', refresh_token: 'rt-1', id_token: 'it-1' },
  }), 'utf8');
  writeFileSync(join(dir, 'codex_accounts', 'codex_api.json'), seal('codex', {
    id: 'codex_api',
    email: 'api@example.test',
    auth_mode: 'api_key',
  }), 'utf8');

  const decrypted = decryptCockpitAccountFile(decFile, key);
  assert.equal(decrypted.email, 'one@example.test');

  const orcaDir = join(dir, 'orca');
  mkdirSync(orcaDir, { recursive: true });
  writeFileSync(join(orcaDir, 'orca-runtime.json'), JSON.stringify({
    runtimeId: 'rt-1',
    transports: [{ kind: process.platform === 'win32' ? 'named-pipe' : 'unix', endpoint: 'mock-ep' }],
    authToken: 'tok',
  }), 'utf8');

  const codexRpcCalls = [];
  const codexRes = await executeCodexCockpitSync({
    env: { COCKPIT_TOOLS_DATA_DIR: dir, ORCA_USER_DATA_DIR: orcaDir },
    userDataDir: orcaDir,
    rpcCall: async (_conn, method, params) => {
      codexRpcCalls.push({ method, params });
      if (method === 'accounts.list') {
        return {
          codex: {
            accounts: [{ id: 'stale-orca-id', email: 'stale@example.test', providerAccountId: 'pid-stale', managedHomeRuntime: 'host' }],
          },
        };
      }
      if (method === 'accounts.addCodexFromHome') {
        assert.equal(existsSync(join(params.sourceHome, 'auth.json')), true);
        const auth = JSON.parse(readFileSync(join(params.sourceHome, 'auth.json'), 'utf8'));
        assert.equal(auth.auth_mode, 'chatgpt');
        assert.equal(auth.tokens.access_token, 'at-1');
        return { accounts: [] };
      }
      return { accounts: [] };
    },
  });
  assert.equal(codexRes.added, 1);
  assert.equal(codexRes.removed, 1);
  assert.equal(codexRes.errors.length, 0);
  assert.deepEqual(codexRpcCalls.map((c) => c.method), ['accounts.list', 'accounts.addCodexFromHome', 'accounts.removeCodex']);

  // Antigravity sync: adds missing account via Cockpit switch + addCurrent, removes extra, restores original active!
  const agyPlan = planAntigravityCockpitSync(
    [{ id: 'cpt-a', email: 'a@example.test' }, { id: 'cpt-b', email: 'b@example.test' }],
    { accounts: [{ id: 'orca-a', email: 'a@example.test' }, { id: 'orca-old', email: 'old@example.test' }] },
  );
  assert.equal(agyPlan.toAdd.length, 1);
  assert.equal(agyPlan.toAdd[0].email, 'b@example.test');
  assert.equal(agyPlan.toRemove.length, 1);
  assert.equal(agyPlan.toRemove[0].email, 'old@example.test');

  const agyOps = [];
  const agyRes = await executeAntigravityCockpitSync({
    userDataDir: orcaDir,
    cockpitDiscover: async () => ({ port: 1234, token: 't' }),
    cockpitRequest: async (_srv, cmd, _to, _ws, opts) => {
      agyOps.push({ kind: 'cockpit', cmd, allowWrite: opts?.allowWrite ?? false });
      if (cmd.operation === 'list') {
        // Real Cockpit `list` returns a plain array directly!
        return [{ id: 'cpt-a', email: 'a@example.test' }, { id: 'cpt-b', email: 'b@example.test' }];
      }
      return { ok: true };
    },
    rpcCall: async (_conn, method, params) => {
      agyOps.push({ kind: 'orca', method, params });
      if (method === 'accounts.antigravityList') {
        const addedYet = agyOps.some((o) => o.method === 'accounts.antigravityAddCurrent');
        return {
          selectedAccountId: addedYet ? 'orca-b' : 'orca-a',
          accounts: [
            { id: 'orca-a', email: 'a@example.test' },
            ...(addedYet ? [{ id: 'orca-b', email: 'b@example.test' }] : []),
            ...(agyOps.some((o) => o.method === 'accounts.antigravityRemove') ? [] : [{ id: 'orca-old', email: 'old@example.test' }]),
          ],
        };
      }
      return { ok: true };
    },
  });
  assert.equal(agyRes.added, 1);
  assert.equal(agyRes.removed, 1);
  assert.equal(agyRes.errors.length, 0);
  assert.ok(agyOps.some((o) => o.kind === 'cockpit' && o.cmd.operation === 'switch' && o.allowWrite === true));
  assert.ok(agyOps.some((o) => o.kind === 'orca' && o.method === 'accounts.antigravityAddCurrent'));
  assert.ok(agyOps.some((o) => o.kind === 'orca' && o.method === 'accounts.antigravityRemove'));
  assert.ok(agyOps.some((o) => o.kind === 'orca' && o.method === 'accounts.antigravitySelect' && o.params.accountId === 'orca-a'));

  const emptyCodexPlan = planCodexCockpitSync([], { accounts: [] });
  assert.equal(emptyCodexPlan.alreadySynced, true);

  // Skipped and expired Cockpit accounts are omitted from toAdd without removing existing Orca accounts.
  const filteredAgyPlan = planAntigravityCockpitSync(
    [
      { id: 'cpt-a', email: 'a@example.test' },
      { id: 'cpt-skip', email: 'skip@example.test' },
      { id: 'cpt-exp', email: 'exp@example.test' },
      { id: 'cpt-ok', email: 'ok@example.test' },
    ],
    { accounts: [{ id: 'orca-a', email: 'a@example.test' }, { id: 'orca-skip', email: 'skip@example.test' }] },
    { excludedKeys: ['skip@example.test'], expiredKeys: ['exp@example.test'] },
  );
  assert.deepEqual(filteredAgyPlan.toAdd.map((x) => x.email), ['ok@example.test']);
  assert.equal(filteredAgyPlan.toRemove.length, 0);
  assert.equal(filteredAgyPlan.ignoredExcludedCount, 0);
  assert.equal(filteredAgyPlan.ignoredExpiredCount, 1);

  const filteredCodexPlan = planCodexCockpitSync(
    [
      { cockpitId: 'c1', email: 'keep@example.test', accountId: 'acc-keep' },
      { cockpitId: 'c2', email: 'skip@example.test', accountId: 'acc-skip' },
      { cockpitId: 'c3', email: 'exp@example.test', accountId: 'acc-exp' },
    ],
    { accounts: [{ id: 'o1', email: 'keep@example.test', providerAccountId: 'acc-keep' }] },
    { excludedKeys: ['skip@example.test'], expiredKeys: ['exp@example.test'] },
  );
  assert.equal(filteredCodexPlan.toAdd.length, 0);
  assert.equal(filteredCodexPlan.toRemove.length, 0);
  assert.equal(filteredCodexPlan.ignoredExcludedCount, 1);
  assert.equal(filteredCodexPlan.ignoredExpiredCount, 1);
});

test('Custom 5h and weekly low thresholds: default 10%/1%, clamp 1..99, persist per platform, and trigger rotation', async (t) => {
  const sharedStore = new Map([
    ['account-panel-preferences', { pool: 'gemini', auto: true }],
    ['account-switch-history', []],
    ['codex-panel-preferences', { auto: true, automationMode: 'plugin', source: 'orca' }],
    ['codex-switch-history', []],
  ]);

  let activeCodex = 'a';
  const runAgy = async (args) => {
    if (args[1] === 'select') return { activeAccountId: args[5] };
    return {
      accounts: [
        { id: 'agy-a', email: 'a@example.test', usage: { status: 'ok', updatedAt: NOW, buckets: [{ label: 'Gemini', remainingPercent: 18, resetTime: NOW + HOUR }] } },
        { id: 'agy-b', email: 'b@example.test', usage: { status: 'ok', updatedAt: NOW, buckets: [{ label: 'Gemini', remainingPercent: 90, resetTime: NOW + HOUR }] } },
      ],
      activeAccountId: 'agy-a',
      chatUsesAgy: true,
      currentAccount: { identityKnown: true, email: 'a@example.test' },
    };
  };
  const runCodex = async (args) => {
    if (args[1] === 'select') {
      activeCodex = args[5];
      return { accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')], activeAccountId: activeCodex, activeAccountIdsByRuntime: { host: activeCodex, wsl: {} } };
    }
    return {
      codex: {
        accounts: [codexAccountRow('a', 'a@example.test'), codexAccountRow('b', 'b@example.test')],
        activeAccountId: activeCodex,
        activeAccountIdsByRuntime: { host: activeCodex, wsl: {} },
        systemDefault: { hasAuth: true, authKind: 'oauth', email: 'a@example.test', providerAccountId: 'pid-a' },
      },
      rateLimits: {
        codex: codexRateLimit(75, 92, { updatedAt: NOW }), // 5h=25%, weekly=8%
        inactiveCodexAccounts: [{ accountId: 'b', rateLimits: codexRateLimit(10, 10, { updatedAt: NOW }) }], // 5h=90%, weekly=90%
      },
    };
  };

  const h1 = codexHarness(t, { run: runAgy, runCodex, store: sharedStore });
  const initAgy = await h1.handlers.get('accounts.read')();
  const initCodex = await h1.handlers.get('codex.read')();
  assert.equal(initAgy.fiveHourLow, 10);
  assert.equal(initAgy.weeklyLow, 1);
  assert.equal(initCodex.fiveHourLow, 10);
  assert.equal(initCodex.weeklyLow, 1);

  // Raise Antigravity 5h threshold to 25 (clamped above 18% -> switches) and Codex thresholds to 30%/10% (above 25%/8% -> switches to b).
  await h1.handlers.get('preferences.set')({ fiveHourLow: 25, weeklyLow: 0 }); // 0 clamps to 1
  await h1.handlers.get('codex.preferencesSet')({ fiveHourLow: 30, weeklyLow: 10 });
  assert.equal(activeCodex, 'b');

  // Verify clamping of >99 down to 99 and persistence across restarts.
  await h1.handlers.get('codex.preferencesSet')({ fiveHourLow: 150 }); // 150 clamps to 99
  const h2 = codexHarness(t, { run: runAgy, runCodex, store: sharedStore });
  const reloadedAgy = await h2.handlers.get('accounts.read')();
  const reloadedCodex = await h2.handlers.get('codex.read')();
  assert.equal(reloadedAgy.fiveHourLow, 25);
  assert.equal(reloadedAgy.weeklyLow, 1);
  assert.equal(reloadedCodex.fiveHourLow, 99);
  assert.equal(reloadedCodex.weeklyLow, 10);
});

test('Auto-continue runner: resumes multiple rate-limit paused chats, skips normal done/working/terminals, and deduplicates per turn', async () => {
  const sent = [];
  const runner = createAutoContinueRunner({
    agent: 'codex',
    now: () => NOW,
    staggerMs: 0,
    run: async (args) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          agents: [
            { orcaSessionId: 's1', kind: 'chat', agent: 'codex', state: 'done', updatedAt: NOW - 10_000, lastAssistantMessage: "Codex couldn't finish this response" },
            { orcaSessionId: 's2', kind: 'chat', agent: 'codex', state: 'done', updatedAt: NOW - 20_000, lastAssistantMessage: 'All tests passed.' },
            { orcaSessionId: 's3', kind: 'chat', agent: 'codex', state: 'done', updatedAt: NOW - 30_000, lastAssistantMessage: '' },
            { orcaSessionId: 's4', kind: 'chat', agent: 'codex', state: 'working', updatedAt: NOW - 5_000, lastAssistantMessage: 'rate limit' },
            { orcaSessionId: 's5', kind: 'terminal', agent: 'codex', state: 'done', updatedAt: NOW - 5_000, lastAssistantMessage: 'rate limit' },
            { orcaSessionId: 's6', kind: 'chat', agent: 'antigravity', state: 'done', updatedAt: NOW - 5_000, lastAssistantMessage: 'quota exceeded' },
            { orcaSessionId: 's7', kind: 'chat', agent: 'codex', state: 'done', updatedAt: NOW - 60 * 60_000, lastAssistantMessage: 'rate limit' },
          ],
        };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const id = args[2];
        if (id === 's1') return { state: 'done', entries: [{ kind: 'error', text: 'Usage limit reached' }] };
        if (id === 's2') return { state: 'done', entries: [{ kind: 'message', role: 'assistant', text: 'All tests passed.' }] };
        if (id === 's3') return { state: 'done', entries: [{ kind: 'message', role: 'assistant', text: '429 Too Many Requests' }] };
        throw new Error('unexpected read ' + id);
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        sent.push(args[2]);
        return { accepted: true };
      }
      return {};
    },
  });

  const r1 = await runner.trigger({ reason: 'test' });
  assert.equal(r1.resumed, 2);
  assert.deepEqual(sent, ['s1', 's3']);

  // Second trigger with same updatedAt must NOT resend!
  const r2 = await runner.trigger({ reason: 'test-repeat' });
  assert.equal(r2.resumed, 0);
  assert.deepEqual(sent, ['s1', 's3']);

  // Force trigger (manual button) retries paused sessions and notifies onResumed
  const r3 = await runner.trigger({ reason: 'manual', force: true });
  assert.equal(r3.resumed, 2);
  assert.equal(r3.resumedSessions.length, 2);
});

test('Features #5-#7: manual resume records history, Codex prefers reset credit before API, tracks API duration, and counts unsynced Cockpit accounts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-codex-f567-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'a'), { recursive: true });
  mkdirSync(join(dir, 'b'), { recursive: true });
  const codexConfigPath = join(dir, 'config.toml');
  writeFileSync(codexConfigPath, 'model_provider = "openai"\n\n[model_providers.company]\nbase_url = "https://example.test/v1"\n', 'utf8');

  let clock = NOW;
  const redeemedCalls = [];
  let creditsLeft = 1;
  let quotaA = 2;
  let quotaB = 3;
  let activeHost = 'a';

  const store = new Map([
    ['codex-panel-preferences', {
      auto: true,
      automationMode: 'plugin',
      source: 'orca',
      apiFallback: true,
      fallbackMode: 'custom-provider',
      fallbackProvider: 'company',
      preferCreditBeforeApi: true,
      creditMaxDaysBeforeApi: 7,
    }],
    ['codex-switch-history', []],
  ]);
  const orca = {
    storage: {
      async get(k) { return store.get(k); },
      async set(k, v) { store.set(k, v); },
    },
    panels: { post() {}, handle() { return { dispose() {} }; } },
    host: { async call() { return {}; } },
    log() {},
  };

  const ctrl = createCodexController(orca, {
    now: () => clock,
    codexConfigPath,
    env: {},
    resolveAccountHome: (arg) => join(dir, String(arg)),
    redeemResetCredit: async ({ codexHomePath }) => {
      redeemedCalls.push(codexHomePath.split(/[\\/]/).pop());
      creditsLeft = 0;
      quotaB = 100;
      return { outcome: 'reset' };
    },
    run: async (args) => {
      if (args[0] === 'agent' && args[1] === 'list') {
        return {
          agents: [
            { orcaSessionId: 'chat-paused-1', title: 'Track E4', kind: 'chat', agent: 'codex', state: 'done', updatedAt: clock - 5000, lastAssistantMessage: 'rate limit' },
          ],
        };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return { state: 'done', entries: [{ kind: 'error', text: 'Usage limit reached' }] };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return { accepted: true };
      }
      if (args[1] === 'select') {
        activeHost = args[5];
        return { activeAccountId: activeHost };
      }
      return {
        codex: {
          activeAccountId: activeHost,
          accounts: [
            codexAccountRow('a', 'a@example.test'),
            codexAccountRow('b', 'b@example.test'),
          ],
          systemDefault: null,
        },
        rateLimits: {
          codex: codexRateLimit(100 - (activeHost === 'a' ? quotaA : quotaB), 20, {
            updatedAt: clock,
            credits: activeHost === 'b' ? creditsLeft : 0,
            creditExpiresAt: activeHost === 'b' && creditsLeft > 0 ? clock + 48 * HOUR : null,
          }),
          inactiveCodexAccounts: [
            {
              accountId: activeHost === 'a' ? 'b' : 'a',
              rateLimits: codexRateLimit(100 - (activeHost === 'a' ? quotaB : quotaA), 20, {
                updatedAt: clock,
                credits: activeHost === 'a' ? creditsLeft : 0,
                creditExpiresAt: activeHost === 'a' && creditsLeft > 0 ? clock + 48 * HOUR : null,
              }),
            },
          ],
        },
      };
    },
  });
  t.after(() => ctrl.dispose());

  // #6 All low + preferCreditBeforeApi -> redeems expiring reset credit on 'b' instead of entering API mode!
  const afterAuto = await ctrl.refresh(true, false);
  assert.deepEqual(redeemedCalls, ['b']);
  assert.equal(afterAuto.providerMode, 'account');
  assert.equal(activeHost, 'b');

  // #5 Manual resumePausedChats resumes paused chat and writes auto_continue history entry
  const resumed = await ctrl.resumePausedChats();
  assert.equal(resumed.resumed, 1);
  const afterResume = await ctrl.read();
  assert.ok(afterResume.switchHistory.some((h) => h.kind === 'auto_continue'));

  // #6 API fallback stats reset
  await ctrl.setPreferences({ resetApiStats: true });
  const afterReset = await ctrl.read();
  assert.equal(afterReset.apiFallbackStats.totalMs, 0);
});

test('Codex Cockpit + openai-relay auto-recovers when restoring auth.json changes System Default identity', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-codex-recover-loop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const codexConfigPath = join(dir, 'config.toml');
  const authPath = join(dir, 'auth.json');
  writeFileSync(codexConfigPath, 'model_provider = "openai"\n', 'utf8');
  writeFileSync(authPath, JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'oauth-a' } }), 'utf8');
  writeFileSync(join(dir, 'auth.api-fallback.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-relay-test' }), 'utf8');

  const applied = applyOpenAiRelayFallback(codexConfigPath, {
    fallbackBaseUrl: 'http://127.0.0.1:18471/v1',
    targetBaseUrl: 'https://chat-test.q1.com/v1',
    localProxyPort: 18471,
    apiKey: 'sk-relay-test',
    previousAccountId: 'a',
    now: () => NOW - HOUR,
  });

  let activeHost = null; // On System Default while in API relay mode
  const store = new Map([
    ['codex-panel-preferences', {
      auto: true,
      automationMode: 'plugin',
      source: 'cockpit',
      apiFallback: true,
      autoFallbackActive: true,
      fallbackMode: 'openai-relay',
      fallbackBaseUrl: 'https://chat-test.q1.com/v1',
      fallbackOrigin: applied.origin,
    }],
    ['codex-switch-history', []],
  ]);
  const orca = {
    storage: {
      async get(k) { return store.get(k); },
      async set(k, v) { store.set(k, v); },
    },
    panels: { post() {}, handle() { return { dispose() {} }; } },
    host: { async call() { return {}; } },
    log() {},
  };

  const ctrl = createCodexController(orca, {
    now: () => NOW,
    codexConfigPath,
    env: {},
    sseRelay: {
      async ensureStarted() { return { localBaseUrl: 'http://127.0.0.1:18471/v1', port: 18471 }; },
      async stop() {},
      status() { return { running: true, port: 18471 }; },
    },
    readCockpit: async () => ({
      source: 'cockpit',
      latestQuotaUpdatedAt: NOW,
      accounts: [
        {
          id: 'cpt-a',
          email: 'a@example.test',
          workspaceLabel: 'Personal',
          providerAccountId: 'pid-a',
          workspaceAccountId: 'wid-a',
          usage: {
            status: 'ok',
            updatedAt: NOW,
            session: { usedPercent: 0, resetsAt: NOW + 4 * HOUR },
            weekly: { usedPercent: 40, resetsAt: NOW + 96 * HOUR },
          },
        },
        {
          id: 'cpt-b',
          email: 'b@example.test',
          workspaceLabel: 'Personal',
          providerAccountId: 'pid-b',
          workspaceAccountId: 'wid-b',
          usage: {
            status: 'ok',
            updatedAt: NOW,
            session: { usedPercent: 0, resetsAt: NOW + 4 * HOUR },
            weekly: { usedPercent: 15, resetsAt: NOW + 96 * HOUR },
          },
        },
      ],
    }),
    run: async (args) => {
      if (args[1] === 'select') {
        activeHost = args[5] === 'system' ? null : args[5];
        return {
          codex: {
            activeAccountId: activeHost,
            activeAccountIdsByRuntime: { host: activeHost, wsl: {} },
            accounts: [
              codexAccountRow('a', 'a@example.test'),
              codexAccountRow('b', 'b@example.test'),
            ],
            systemDefault: null,
          },
        };
      }
      // Reflect real auth.json state: apikey during API mode, chatgpt OAuth right after restoreOpenAiRelayFallback!
      const auth = JSON.parse(readFileSync(authPath, 'utf8'));
      const isApiKey = auth.auth_mode === 'apikey' || Boolean(auth.OPENAI_API_KEY);
      return {
        codex: {
          activeAccountId: activeHost,
          activeAccountIdsByRuntime: { host: activeHost, wsl: {} },
          accounts: [
            codexAccountRow('a', 'a@example.test'),
            codexAccountRow('b', 'b@example.test'),
          ],
          systemDefault: isApiKey
            ? { hasAuth: true, authKind: 'apikey', email: null }
            : { hasAuth: true, authKind: 'chatgpt', email: 'a@example.test', providerAccountId: 'pid-a', workspaceAccountId: 'wid-a' },
        },
        rateLimits: { codex: null, inactiveCodexAccounts: [] },
      };
    },
  });
  t.after(() => ctrl.dispose());

  const res = await ctrl.refresh(true, false);
  assert.equal(res.providerMode, 'account');
  assert.equal(res.autoFallbackActive, false);
  assert.equal(activeHost, 'b');
  assert.ok(res.switchHistory.some((h) => h.kind === 'api_recover'));
});

test('withCodexOrcaIdentity classifies Cockpit API_KEY providers as api_key_account instead of not_in_orca', () => {
  const mapped = withCodexOrcaIdentity({
    source: 'cockpit',
    latestQuotaUpdatedAt: NOW,
    accounts: [
      { id: 'api-key-3fda9e11', email: '', workspaceLabel: 'q1', planType: 'API_KEY', usage: null },
    ],
  }, { accounts: [], activeAccountId: null });
  assert.equal(mapped.accounts[0].unswitchableReason, 'api_key_account');
  assert.equal(mapped.accounts[0].switchable, false);
});

test('Codex default low-and-expiry holds steady past 60m, preempts 24h expiring account after 15m debounce, and persists switchStrategy', async (t) => {
  let at = NOW;
  let active = 'norm';
  let expiringReset = NOW + 120 * HOUR;
  const writes = [];
  const sharedStore = new Map([
    ['account-panel-preferences', { pool: 'gemini', auto: false }],
    ['account-switch-history', []],
    ['codex-panel-preferences', { auto: true, automationMode: 'plugin', source: 'orca' }],
    ['codex-switch-history', []],
  ]);

  const makeRl = (fiveRem, weekRem, weekResetsAt) => ({
    ...codexRateLimit(100 - fiveRem, 100 - weekRem, { updatedAt: at }),
    session: { usedPercent: 100 - fiveRem, windowMinutes: 300, resetsAt: at + 3 * HOUR },
    weekly: { usedPercent: 100 - weekRem, windowMinutes: 10080, resetsAt: weekResetsAt },
  });

  const runCodex = async (args) => {
    if (args[1] === 'select') {
      active = args[5];
      writes.push(active);
      return {
        accounts: [
          codexAccountRow('norm', 'norm@example.test'),
          codexAccountRow('high', 'high@example.test'),
          codexAccountRow('exp', 'exp@example.test'),
        ],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
      };
    }
    const rls = {
      norm: makeRl(50, 60, at + 140 * HOUR),
      high: makeRl(100, 95, at + 160 * HOUR),
      exp: makeRl(90, 30, expiringReset),
    };
    return {
      codex: {
        accounts: [
          codexAccountRow('norm', 'norm@example.test'),
          codexAccountRow('high', 'high@example.test'),
          codexAccountRow('exp', 'exp@example.test'),
        ],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
        systemDefault: { hasAuth: false, authKind: 'none' },
      },
      rateLimits: {
        codex: rls[active],
        inactiveCodexAccounts: Object.entries(rls)
          .filter(([id]) => id !== active)
          .map(([accountId, rateLimits]) => ({ accountId, rateLimits })),
      },
    };
  };

  const h1 = codexHarness(t, { now: () => at, runCodex, store: sharedStore });
  const init = await h1.handlers.get('codex.refresh')();
  assert.equal(init.switchStrategy, 'low-and-expiry');
  assert.match(init.policy, /24h 临期号出现可提前抢占/);
  assert.equal(init.accounts.find((x) => x.id === 'exp').scoreBreakdown?.expiringSoon, false);

  // At 14m stay with expiring account present, debounce blocks preemption.
  expiringReset = at + 2.5 * HOUR;
  at += 14 * 60_000;
  await h1.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(writes, []);

  // At 90m stay with non-expiring backup, default low-and-expiry holds steady.
  expiringReset = at + 120 * HOUR;
  at += 76 * 60_000;
  await h1.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(writes, []);

  // Once expiring backup returns within 24h (stay >= 15m), preempts with 临期抢占 reason.
  expiringReset = at + 2.5 * HOUR;
  await h1.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(writes, ['exp']);
  const afterPreempt = await h1.handlers.get('codex.read')();
  assert.equal(afterPreempt.accounts.find((x) => x.id === 'exp').scoreBreakdown?.expiringSoon, true);
  assert.match(afterPreempt.switchHistory[0].reason, /临期抢占（周额度剩 2\.5h，评分 /);

  // Switch to periodic-upgrade, verify persistence across reload, and rotate after 60m.
  await h1.handlers.get('codex.preferencesSet')({ switchStrategy: 'periodic-upgrade' });
  assert.equal(sharedStore.get('codex-panel-preferences').switchStrategy, 'periodic-upgrade');
  active = 'norm';
  expiringReset = at + 140 * HOUR;
  const h2 = codexHarness(t, { now: () => at, runCodex, store: sharedStore });
  const reloaded = await h2.handlers.get('codex.refresh')();
  assert.equal(reloaded.switchStrategy, 'periodic-upgrade');
  assert.match(reloaded.policy, /满 60 分钟有更高分才切换/);
  at += 61 * 60_000;
  await h2.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(writes, ['exp', 'high']);
  const afterPeriodic = await h2.handlers.get('codex.read')();
  assert.match(afterPeriodic.switchHistory[0].reason, /用满 60 分钟均衡轮换（评分 /);
});

test('Codex upgradeMinutes clamps 5..1440, persists across reload, updates policy text, and drives periodic switch timing', async (t) => {
  let at = NOW;
  let active = 'norm';
  const writes = [];
  const sharedStore = new Map([
    ['codex-panel-preferences', { auto: true, automationMode: 'plugin', source: 'orca', switchStrategy: 'periodic-upgrade' }],
  ]);
  const makeRl = (fiveRem, weekRem, weekResetsAt) => ({
    ...codexRateLimit(100 - fiveRem, 100 - weekRem, { updatedAt: at }),
    session: { usedPercent: 100 - fiveRem, windowMinutes: 300, resetsAt: at + 5 * HOUR },
    weekly: { usedPercent: 100 - weekRem, windowMinutes: 10080, resetsAt: weekResetsAt },
  });
  const runCodex = async (args) => {
    if (args[1] === 'select') {
      active = args[5];
      writes.push(active);
      return {
        accounts: [codexAccountRow('norm', 'n@example.test'), codexAccountRow('high', 'h@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
      };
    }
    const rls = {
      norm: makeRl(50, 60, at + 140 * HOUR),
      high: makeRl(100, 95, at + 140 * HOUR),
    };
    return {
      codex: {
        accounts: [codexAccountRow('norm', 'n@example.test'), codexAccountRow('high', 'h@example.test')],
        activeAccountId: active,
        activeAccountIdsByRuntime: { host: active, wsl: {} },
        systemDefault: { hasAuth: false, authKind: 'none' },
      },
      rateLimits: {
        codex: rls[active],
        inactiveCodexAccounts: Object.entries(rls)
          .filter(([id]) => id !== active)
          .map(([accountId, rateLimits]) => ({ accountId, rateLimits })),
      },
    };
  };

  const h1 = codexHarness(t, { now: () => at, runCodex, store: sharedStore });
  const init = await h1.handlers.get('codex.refresh')();
  assert.equal(init.upgradeMinutes, 60);

  await h1.handlers.get('codex.preferencesSet')({ upgradeMinutes: 1 });
  assert.equal((await h1.handlers.get('codex.read')()).upgradeMinutes, 5);
  await h1.handlers.get('codex.preferencesSet')({ upgradeMinutes: 9999 });
  assert.equal((await h1.handlers.get('codex.read')()).upgradeMinutes, 1440);
  await h1.handlers.get('codex.preferencesSet')({ upgradeMinutes: 25 });
  assert.equal(sharedStore.get('codex-panel-preferences').upgradeMinutes, 25);

  const h2 = codexHarness(t, { now: () => at, runCodex, store: sharedStore });
  const reloaded = await h2.handlers.get('codex.refresh')();
  assert.equal(reloaded.upgradeMinutes, 25);
  assert.match(reloaded.policy, /满 25 分钟有更高分才切换/);

  at += 20 * 60_000;
  await h2.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(writes, []);

  at += 6 * 60_000;
  await h2.tick();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(writes, ['high']);
  const after = await h2.handlers.get('codex.read')();
  assert.match(after.switchHistory[0].reason, /用满 25 分钟均衡轮换（评分 /);
});
