import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import test from 'node:test';
import { createAntigravityController } from './src/providers/antigravity/controller.mjs';
import { checkTcpPort, checkTcpPortDetailed } from './src/providers/antigravity/proxy-pool.mjs';
import { createWorker, openExternalBrowserUrl, orcaCommandEnv, parseAccountResult, readProviderState, resolveOrcaBinary, writeProviderMode } from './src/worker.mjs';
import {
  chooseAutomaticTarget,
  DEFAULT_SWITCH_STRATEGY,
  explainQuotaScore,
  GEMINI_GROUP,
  PREEMPTION_MIN_STAY_MINUTES,
  PREEMPTION_SCORE_MARGIN,
  rankAccounts,
  scoreQuota,
} from './src/quota-policy.mjs';
import { createCockpitSource, normalizeCockpitQuota, requestCockpit } from './src/cockpit-quota.mjs';

const OTHER_GROUP = 'Claude and GPT models';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const cockpitQuota = (id, { at = NOW, status = 'available', reset = NOW + HOUR, five = 80 } = {}) => ({
  platform: 'antigravity', accountId: id,
  quota: { status, updatedAt: Math.floor(at / 1000), data: { models: [
    { name: 'gemini-5h', percentage: five, reset_time: new Date(reset).toISOString() },
    { name: 'gemini-weekly', percentage: 68, reset_time: new Date(NOW + 60 * HOUR).toISOString() },
    { name: 'claude-5h', percentage: 0 },
  ] } },
});

test('Cockpit translates only Gemini windows and rejects stale or mismatched readings', () => {
  const response = cockpitQuota('one');
  const valid = normalizeCockpitQuota(response, 'one');
  assert.equal(valid.updatedAt, NOW);
  assert.equal(valid.status, 'ok');
  assert.deepEqual(valid.buckets.map(({ windowMinutes, usedPercent }) => [windowMinutes, usedPercent]), [[300, 20], [10080, 32]]);
  assert.equal(normalizeCockpitQuota(response, 'another'), null);
  response.quota.data.summaryStale = true;
  assert.equal(normalizeCockpitQuota(response, 'one').status, 'error');
  delete response.quota.data.summaryStale;
  response.quota.updatedAt = NOW;
  assert.equal(normalizeCockpitQuota(response, 'one').status, 'error');
});

test('Cockpit client correlates replies, enforces protocol version and rejects writes', async () => {
  const server = { port: 43123, token: 'fixture-local-token' };
  const command = { operation: 'list', platform: 'antigravity' };
  let version = 1;
  class FakeSocket extends EventTarget {
    constructor(url) {
      super();
      assert.equal(url, 'ws://127.0.0.1:43123');
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(text) {
      const { type, payload } = JSON.parse(text);
      assert.equal(type, 'request.automation');
      assert.equal(payload.authToken, 'fixture-local-token');
      assert.deepEqual(payload.command, command);
      for (const requestId of ['unrelated', payload.requestId]) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.automation',
          payload: { requestId, version, status: 'ok', data: requestId === 'unrelated' ? 'ignore' : ['matched'] } }) }));
      }
    }
    close() {}
  }
  assert.deepEqual(await requestCockpit(server, command, 1000, FakeSocket), ['matched']);
  version = 2;
  await assert.rejects(requestCockpit(server, command, 1000, FakeSocket), /不兼容/);
  await assert.rejects(requestCockpit(server, { ...command, operation: 'switch' }, 1000, FakeSocket), /不支持的/);
  class SilentSocket extends EventTarget { close() {} }
  await assert.rejects(requestCockpit(server, command, 5, SilentSocket), /超时/);
});

test('Cockpit refreshes one due account per check and a failed refresh cannot revive old data', async () => {
  let at = NOW;
  const writes = [];
  const seen = new Map([
    ['a', cockpitQuota('a', { at: NOW - 5 * 60_000 })],
    ['b', cockpitQuota('b', { at: NOW - HOUR, reset: NOW })],
  ]);
  const read = createCockpitSource({ now: () => at, discover: async () => ({}), request: async (_server, cmd) => {
    if (cmd.operation === 'list') return ['a', 'b'].map((id) => ({ id, email: `${id}@example.test` }));
    if (!cmd.refresh) return seen.get(cmd.accountId);
    writes.push(cmd.accountId);
    if (cmd.accountId === 'a') throw new Error('fixture failure');
    const fresh = cockpitQuota(cmd.accountId, { at });
    seen.set(cmd.accountId, fresh);
    return fresh;
  } });
  const run = () => read({ activeEmail: 'a@example.test', refresh: true });
  const first = await run();
  assert.deepEqual(writes, ['a']);
  assert.equal(first.accounts[0].usage.status, 'error');
  at += 60_000;
  const second = await run();
  assert.deepEqual(writes, ['a']);
  assert.equal(second.accounts[0].usage.status, 'error');
  assert.equal(rankAccounts(second, at).alternative, null);
  at += 60_000;
  const third = await run();
  assert.deepEqual(writes, ['a', 'b']);
  assert.equal(rankAccounts(third, at).alternative.id, 'b');
});
const bucket = (group, windowMinutes, remaining, resetsAt = NOW + 6 * HOUR) =>
  ({ group, windowMinutes, usedPercent: 100 - remaining, resetsAt });
function account(id, short, week, updatedAt = NOW) {
  return { id, email: `${id}@example.test`, usage: {
    status: 'ok', updatedAt,
    buckets: [
      bucket(GEMINI_GROUP, 300, short),
      bucket(GEMINI_GROUP, 10080, week, NOW + 100 * HOUR),
      bucket(OTHER_GROUP, 300, 100),
      bucket(OTHER_GROUP, 10080, 100),
    ],
  } };
}
const roster = (activeAccountId = 'a', short = 5, week = 75) => ({
  accounts: [account('a', short, week), account('b', 81, 37), account('c', 66, 76)],
  activeAccountId, chatUsesAgy: true,
});

function harness(t, { run, readCockpit, now = () => NOW, prefs = { pool: 'gemini', auto: true }, initialHistory = [], initialSettings = { model: 'Gemini 4 Hydrogen (High)', trustedWorkspaces: ['G:\\work'] } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-rotator-test-'));
  const settingsPath = join(dir, 'settings.json');
  if (initialSettings !== null) {
    writeFileSync(settingsPath, `${JSON.stringify(initialSettings, null, 2)}\n`, 'utf8');
  }
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Map([
    ['account-panel-preferences', prefs],
    ['account-switch-history', initialHistory],
  ]);
  const handlers = new Map();
  const calls = [];
  const posts = [];
  const log = [];
  let tick;
  let interval;
  let cleared = false;
  const subscription = () => ({ dispose() {} });
  const worker = createWorker({
    commands: { register: subscription }, events: { on: subscription },
    storage: { get: async (key) => store.get(key), set: async (key, value) => { store.set(key, value); } },
    panels: {
      handle: (name, fn) => { handlers.set(name, fn); return subscription(); },
      post: (_name, state) => posts.push(state),
    },
    host: { call: async (method, params) => { calls.push({ method, params }); } },
    log: (message) => log.push(message),
  }, {
    run, readCockpit, now, settingsPath,
    schedule: (fn, ms) => { tick = fn; interval = ms; return 42; },
    cancel: (id) => { assert.equal(id, 42); cleared = true; },
  });
  t.after(worker.dispose);
  return { handlers, calls, posts, log, store, tick, interval, worker, settingsPath, isCleared: () => cleared };
}

test('Windows replaces a .cmd override with the matching exe and searches the Windows PATH', () => {
  const exe = 'C:\\Tools\\orca.exe';
  const exists = (candidate) => candidate === exe;
  assert.equal(resolveOrcaBinary('win32', { ORCA_CLI_COMMAND: 'C:\\Tools\\orca.cmd' }, 'C:\\Users\\test', exists), exe);
  assert.equal(resolveOrcaBinary('win32', { Path: 'C:\\Other;"C:\\Tools"' }, 'C:\\Users\\test', exists), exe);
  assert.equal(resolveOrcaBinary('win32', {}, 'C:\\Users\\test', () => false), null);
});

test('Windows worker supplies missing APPDATA without overriding an existing profile path', () => {
  const home = 'C:\\Users\\test';
  const inherited = { USERPROFILE: home, ELECTRON_RUN_AS_NODE: '1', ORCA_ENVIRONMENT: 'remote', ORCA_PAIRING_CODE: 'mock' };
  assert.deepEqual(orcaCommandEnv('win32', inherited, home), {
    USERPROFILE: home, ELECTRON_RUN_AS_NODE: '1', APPDATA: `${home}\\AppData\\Roaming`,
  });
  assert.equal(orcaCommandEnv('win32', { APPDATA: 'D:\\Profiles\\Roaming' }, home).APPDATA, 'D:\\Profiles\\Roaming');
  assert.equal(orcaCommandEnv('linux', {}, '/home/test').APPDATA, undefined);
});

test('only Gemini buckets affect the exact low threshold and composite ranking', () => {
  const raw = roster();
  raw.accounts[2].usage.buckets[2].usedPercent = 100;
  raw.accounts[2].usage.buckets[3].usedPercent = 100;
  const result = rankAccounts(raw, NOW);
  assert.equal(result.current.low, true);
  assert.equal(result.best.id, 'c');
  assert.equal(result.alternative.id, 'c');
  assert.equal(rankAccounts(roster('a', 10), NOW).current.low, false);
  assert.equal(rankAccounts(roster('a', 9), NOW).current.low, true);
  assert.equal(rankAccounts(roster('a', 99, 9), NOW).current.low, false);
  assert.equal(rankAccounts(roster('a', 99, 1), NOW).current.low, false);
  const weeklyZero = rankAccounts(roster('a', 99, 0), NOW).current;
  assert.equal(weeklyZero.low, true);
  assert.equal(weeklyZero.lowReason, 'weekly');
  assert.ok(scoreQuota(81, 37, NOW + HOUR, NOW) > scoreQuota(81, 37, NOW + 100 * HOUR, NOW));
  assert.ok(scoreQuota(80, 5, null, NOW) < scoreQuota(80, 15, null, NOW) / 2);
  assert.equal(scoreQuota(0, 100, NOW + HOUR, NOW), 0);
});

test('stale, reset, missing and invalid windows do not become eligible', () => {
  const raw = roster();
  raw.accounts[0].usage.updatedAt = NOW - 10 * 60_000 - 1;
  raw.accounts[1].usage.updatedAt = NOW - 5 * HOUR - 1;
  raw.accounts[2].usage.buckets[0].resetsAt = NOW;
  assert.equal(rankAccounts(raw, NOW).best, null);
  raw.accounts[2].usage.buckets[0].resetsAt = NOW + HOUR;
  raw.accounts[2].usage.buckets.splice(1, 1);
  assert.equal(rankAccounts(raw, NOW).best, null);
  raw.accounts[2].usage.buckets.push(bucket(GEMINI_GROUP, 10080, -1));
  assert.equal(rankAccounts(raw, NOW).best, null);
});

test('parsing separates empty data from unsupported or malformed replies', () => {
  assert.deepEqual(parseAccountResult({ accounts: [], activeAccountId: null }).accounts, []);
  assert.throws(() => parseAccountResult({}));
  assert.throws(() => parseAccountResult(roster('wrong')));
});

test('one 60-second timer, cached reads, masking and deduplication', async (t) => {
  let complete;
  let reads = 0;
  const h = harness(t, { run: () => {
    reads++;
    return new Promise((resolve) => { complete = resolve; });
  } });
  assert.equal(h.interval, 60_000);
  assert.equal((await h.handlers.get('accounts.read')()).syncedAt, null);
  const pending = h.handlers.get('accounts.refresh')();
  const second = h.handlers.get('accounts.refresh')();
  assert.equal((await h.handlers.get('accounts.selectTarget')({ id: 'b' })).success, false);
  complete(roster());
  const [first, other] = await Promise.all([pending, second]);
  assert.equal(reads, 1);
  assert.deepEqual(first, other);
  assert.equal(first.accounts.length, 3);
  assert.equal(first.accounts[0].label, 'a@example.test');
  assert.equal((await h.handlers.get('preferences.set')({ masked: true })).success, true);
  const masked = await h.handlers.get('accounts.read')();
  assert.equal(masked.accounts[0].label, '账号 1');
  assert.doesNotMatch(JSON.stringify(masked), /@example\.test/);
  assert.equal(reads, 1);
});

test('without saved preferences, Gemini quotas and the next candidate are visible with emails', async (t) => {
  const h = harness(t, { prefs: null, run: async (args) => {
    assert.equal(args[1], 'list');
    return roster('b');
  } });
  const state = await h.handlers.get('accounts.refresh')();
  assert.equal(state.auto, false);
  assert.equal(state.masked, false);
  assert.equal(state.accounts.find(({ id }) => id === 'b').label, 'b@example.test');
  assert.equal(state.accounts.find(({ id }) => id === 'b').fiveHour.remaining, 81);
  assert.equal(state.accounts.find(({ id }) => id === 'b').weekly.remaining, 37);
  assert.equal(state.nextId, 'c');
  assert.equal(state.recommendedId, 'c');
});

test('next candidate is distinct from an immediate recommendation when the current account leads', async (t) => {
  const h = harness(t, { prefs: null, run: async () => roster('c') });
  const state = await h.handlers.get('accounts.refresh')();
  assert.equal(state.nextId, 'b');
  assert.equal(state.recommendedId, null);
  assert.match(state.recommendation, /无需立即切换/);
});

test('legacy Claude/GPT automation stays off; Gemini recommendation works without a pool setting', async (t) => {
  const writes = [];
  const h = harness(t, { prefs: { pool: 'claude-gpt', auto: true, masked: true }, run: async (args) => {
    if (args[1] === 'list') return roster();
    writes.push(args[5]);
    return roster(args[5]);
  } });
  const state = await h.handlers.get('accounts.refresh')();
  assert.equal(state.auto, false);
  assert.equal(state.masked, true);
  await h.tick();
  assert.deepEqual(writes, []);
  assert.deepEqual(await h.handlers.get('accounts.rotateNow')(), { success: true });
  assert.deepEqual(writes, ['c']);
});

test('low-quota rotation runs on a poll below 10%, not at 10%, and confirms the account ID', async (t) => {
  const writes = [];
  let raw = roster('a', 10);
  const h = harness(t, { run: async (args) => {
    if (args[1] === 'list') return raw;
    writes.push(args[5]);
    raw = roster('c');
    return raw;
  } });
  await h.handlers.get('accounts.refresh')();
  await h.tick();
  assert.deepEqual(writes, []);
  raw = roster('a', 9);
  await h.handlers.get('accounts.refresh')();
  assert.deepEqual(writes, []);
  const updated = await h.tick();
  assert.deepEqual(writes, ['c']);
  assert.equal(updated.accounts.find((entry) => entry.active).id, 'c');
  assert.ok(h.calls.some(({ method }) => method === 'notifications.show'));
  assert.ok(h.calls.every(({ method }) => method !== 'terminal.sendText'));
});

for (const source of ['orca', 'cockpit']) {
  test(`${source}: periodic rotation waits 60 minutes, skips ties, and restarts after a confirmed switch`, async (t) => {
    const period = 60 * 60_000;
    let at = NOW;
    let active = 'a';
    let remaining = { a: 40, b: 40 };
    const writes = [];
    const accounts = () => Object.entries(remaining).map(([id, five]) => account(id, five, 70, at));
    const h = harness(t, {
      prefs: { source, auto: true, switchStrategy: 'periodic-upgrade' }, now: () => at,
      readCockpit: async () => ({ accounts: accounts().map((row) => ({ ...row, id: `cpt-${row.id}` })) }),
      run: async (args) => {
        if (args[1] === 'select') {
          active = args[5];
          writes.push(active);
        }
        return {
          accounts: accounts(), activeAccountId: active, chatUsesAgy: true,
          currentAccount: { identityKnown: true, email: `${active}@example.test` },
        };
      },
    });
    const initial = await h.handlers.get('accounts.refresh')();
    assert.equal(initial.lowQuota, 10);
    assert.equal(initial.weeklyLow, 1);
    assert.equal(initial.upgradeMinutes, 60);
    assert.equal(initial.switchStrategy, 'periodic-upgrade');

    remaining.b = 80;
    at = NOW + period - 1;
    await h.tick();
    assert.deepEqual(writes, []);

    remaining.b = 40;
    at = NOW + period;
    await h.tick();
    assert.deepEqual(writes, []);

    remaining.b = 80;
    await h.tick();
    assert.deepEqual(writes, ['b']);

    remaining.a = 90;
    at = NOW + 2 * period - 1;
    await h.tick();
    assert.deepEqual(writes, ['b']);
    at = NOW + 2 * period;
    await h.tick();
    assert.deepEqual(writes, ['b', 'a']);
  });
}

test('failed confirmation rereads once, publishes actual account, pauses auto, and does not notify success', async (t) => {
  let reads = 0;
  let writes = 0;
  const h = harness(t, { run: async (args) => {
    if (args[1] === 'list') reads++;
    else writes++;
    return roster();
  } });
  await h.handlers.get('accounts.refresh')();
  const state = await h.tick();
  assert.equal(reads, 3);
  assert.equal(writes, 1);
  assert.equal(state.accounts.find((entry) => entry.active).id, 'a');
  assert.match(state.policy, /上次切换未确认/);
  assert.ok(!h.calls.some(({ method }) => method === 'notifications.show'));
  await h.tick();
  assert.equal(writes, 1);
});

test('recommended switch distinguishes a failed read, an empty roster, and no eligible account', async (t) => {
  let raw = null;
  const h = harness(t, { run: async (args) => {
    assert.equal(args[1], 'list');
    if (!raw) throw new Error('mock CLI failure');
    return raw;
  } });
  await h.handlers.get('accounts.refresh')();
  const rotate = h.handlers.get('accounts.rotateNow');
  assert.deepEqual(await rotate(), { success: false, reason: '无法读取 Orca 账号。' });
  raw = { accounts: [], activeAccountId: null };
  assert.deepEqual(await rotate(), { success: false, reason: '尚未在 Orca 中保存账号。' });
  raw = { ...roster(), accounts: [account('a', 5, 60), account('b', 5, 100)] };
  assert.deepEqual(await rotate(), { success: false, reason: '没有额度数据有效且充足的账号。' });
});

test('unknown route, missing backup and failed refresh cannot rotate', async (t) => {
  let raw = { ...roster(), chatUsesAgy: false };
  const h = harness(t, { run: async (args) => {
    assert.equal(args[1], 'list');
    if (!raw) throw new Error('private stdout must stay private');
    return raw;
  } });
  await h.handlers.get('accounts.refresh')();
  assert.match((await h.tick()).policy, /未确认本机聊天/);
  raw = { ...roster(), accounts: [account('a', 5, 60), account('b', 5, 100)] };
  assert.match((await h.tick()).policy, /暂无可切换且额度充足/);
  raw = null;
  const state = await h.tick();
  assert.equal(state.accounts.length, 2);
  assert.equal(state.recommendedId, null);
  assert.match(state.error, /无法读取/);
  assert.doesNotMatch(JSON.stringify(h.log), /private stdout/);
});

const cockpitPrefs = { source: 'cockpit', auto: true };
const cockpitRoster = () => ({ accounts: [
  { ...account('cpt-a', 5, 75), email: 'a@example.test' },
  { ...account('cpt-b', 61, 65), email: 'b@example.test' },
  account('cockpit-only', 100, 100),
] });
const orcaIdentity = (id) => ({ ...roster(id, 90), currentAccount: { email: `${id}@example.test`, identityKnown: true } });

test('Cockpit roster independently supplies scoring and rotation reuses a verified Orca ID', async (t) => {
  const writes = [];
  let active = 'a';
  let reserveExpired = true;
  const h = harness(t, { prefs: cockpitPrefs, readCockpit: async ({ activeEmail, refresh }) => {
    assert.equal(activeEmail, `${active}@example.test`);
    const result = cockpitRoster();
    if (reserveExpired) result.accounts[1].usage.buckets[0].resetsAt = NOW;
    if (!refresh) assert.fail('background reads should request bounded refresh');
    return result;
  }, run: async (args) => {
    if (args[1] === 'list') return orcaIdentity(active);
    writes.push(args[5]);
    active = args[5];
    return orcaIdentity(active);
  } });
  const first = await h.handlers.get('accounts.refresh')();
  assert.equal(first.source, 'cockpit');
  assert.equal(first.nextId, null);
  assert.equal(first.accounts.find(({ id }) => id === 'cockpit-only').switchable, false);
  assert.equal(first.accounts.find(({ id }) => id === 'cpt-a').fiveHour.remaining, 5);
  assert.deepEqual(writes, []);
  reserveExpired = false;
  const result = await h.tick();
  assert.deepEqual(writes, ['b']);
  assert.equal(result.accounts.find(({ active }) => active).id, 'cpt-b');
});

test('automatic rotation aborts if the actual login changes during Cockpit refresh', async (t) => {
  let active = 'a';
  let changeDuringRefresh = false;
  const commands = [];
  const h = harness(t, { prefs: cockpitPrefs, readCockpit: async () => {
    if (changeDuringRefresh) active = 'b';
    return cockpitRoster();
  }, run: async (args) => {
    commands.push(args[1]);
    return orcaIdentity(active);
  } });
  await h.handlers.get('accounts.refresh')();
  changeDuringRefresh = true;
  const state = await h.tick();
  assert.deepEqual(commands, ['list', 'list', 'list']);
  assert.equal(state.accounts.find(({ active }) => active).id, 'cpt-b');
  assert.ok(!h.calls.some(({ method }) => method === 'notifications.show'));
});

test('Cockpit data remains visible without Orca; ambiguous or missing identities cannot switch', async (t) => {
  let identity = null;
  const h = harness(t, { prefs: { ...cockpitPrefs, masked: true }, readCockpit: async () => cockpitRoster(), run: async (args) => {
    assert.equal(args[1], 'list');
    if (!identity) throw new Error('private diagnostic');
    return identity;
  } });
  const first = await h.handlers.get('accounts.refresh')();
  assert.equal(first.accounts.length, 3);
  assert.equal(first.identityUnavailable, true);
  assert.equal(first.nextId, null);
  assert.doesNotMatch(JSON.stringify(first), /@example\.test/);
  identity = orcaIdentity('a');
  identity.accounts.push({ ...account('duplicate', 100, 100), email: 'B@EXAMPLE.TEST' });
  const next = await h.tick();
  assert.equal(next.identityUnavailable, false);
  assert.equal(next.nextId, null);
  assert.equal(next.accounts.find(({ id }) => id === 'cpt-b').switchable, false);
  assert.equal((await h.handlers.get('accounts.selectTarget')({ id: 'cpt-b' })).success, false);
});

test('changing source disarms automation and a Cockpit outage does not fall back to Orca', async (t) => {
  const h = harness(t, { run: async () => orcaIdentity('a'), readCockpit: async () => { throw new Error('private diagnostic'); } });
  await h.handlers.get('accounts.refresh')();
  assert.equal((await h.handlers.get('preferences.set')({ source: 'cockpit' })).success, true);
  const next = await h.handlers.get('accounts.read')();
  assert.equal(next.source, 'cockpit');
  assert.equal(next.auto, false);
  assert.equal(next.accounts.length, 0);
  assert.equal(next.error, '无法读取 Cockpit 账号。');
  assert.doesNotMatch(JSON.stringify(h.log), /private diagnostic/);
});

test('all-low accounts trigger Gemini API fallback and auto-recover when quota returns >= 10%', async (t) => {
  let at = NOW;
  let active = 'a';
  let chatKeyOnAgy = false;
  let quotas = { a: [9, 60], b: [8, 80] };
  const writes = [];
  const makeRaw = () => ({
    accounts: Object.entries(quotas).map(([id, [five, week]]) => account(id, five, week, at)),
    activeAccountId: active,
    chatUsesAgy: true,
    chatKeyOnAgy,
    currentAccount: { identityKnown: true, email: `${active}@example.test` },
  });
  const h = harness(t, {
    now: () => at,
    prefs: { pool: 'gemini', auto: true, apiFallback: true },
    run: async (args) => {
      if (args[1] === 'select') {
        active = args[5];
        writes.push(active);
      }
      return makeRaw();
    },
  });

  const initial = await h.handlers.get('accounts.refresh')();
  assert.equal(initial.providerMode, 'account');
  assert.equal(initial.allLow, true);

  // Tick 1: all accounts < 10% -> sets modelProvider: 'gemini' and marks autoFallbackActive
  const apiState = await h.tick();
  assert.equal(apiState.providerMode, 'api');
  assert.equal(apiState.autoFallbackActive, true);
  assert.deepEqual(writes, []);
  const savedAfterFallback = JSON.parse(readFileSync(h.settingsPath, 'utf8'));
  assert.equal(savedAfterFallback.modelProvider, 'gemini');
  assert.equal(savedAfterFallback.model, 'Gemini 4 Hydrogen (High)');
  assert.deepEqual(savedAfterFallback.trustedWorkspaces, ['G:\\work']);

  // Simulate Orca reporting chatKeyOnAgy: true while in API mode; backup b recovers >= 10%
  chatKeyOnAgy = true;
  quotas.b = [90, 80];
  at += 31_000;
  const recovered = await h.tick();
  assert.equal(recovered.providerMode, 'account');
  assert.equal(recovered.autoFallbackActive, false);
  assert.deepEqual(writes, ['b']);
  assert.equal(recovered.accounts.find((a) => a.active).id, 'b');
  const savedAfterRecover = JSON.parse(readFileSync(h.settingsPath, 'utf8'));
  assert.equal('modelProvider' in savedAfterRecover, false);
  assert.equal(savedAfterRecover.model, 'Gemini 4 Hydrogen (High)');
});

test('manual API mode (via button or external settings.json) is NOT overridden back to account mode', async (t) => {
  let at = NOW;
  const writes = [];
  const h = harness(t, {
    now: () => at,
    prefs: { pool: 'gemini', auto: true, apiFallback: true },
    initialSettings: { model: 'Gemini 4 Hydrogen (High)', modelProvider: 'gemini' },
    run: async (args) => {
      if (args[1] === 'select') writes.push(args[5]);
      return roster('a', 80, 90);
    },
  });

  const initial = await h.handlers.get('accounts.refresh')();
  assert.equal(initial.providerMode, 'api');
  assert.equal(initial.autoFallbackActive, false);

  // Polling must preserve external manual API mode even when accounts are >= 10%
  const polled = await h.tick();
  assert.equal(polled.providerMode, 'api');
  assert.equal(polled.autoFallbackActive, false);
  assert.deepEqual(writes, []);

  // Switching to account manually and then manually back to API via UI button must also stay in API mode
  assert.deepEqual(await h.handlers.get('provider.set')({ mode: 'account' }), { success: true });
  assert.deepEqual(await h.handlers.get('provider.set')({ mode: 'api' }), { success: true });
  at += 31_000;
  const polledManual = await h.tick();
  assert.equal(polledManual.providerMode, 'api');
  assert.equal(polledManual.autoFallbackActive, false);
  assert.deepEqual(writes, []);
});

test('all-low fallback does not trigger when a usable account has stale/unknown quota, and active recovery removes modelProvider directly', async (t) => {
  let at = NOW;
  let staleBackup = true;
  let activeQuota = 5;
  const writes = [];
  const h = harness(t, {
    now: () => at,
    prefs: { pool: 'gemini', auto: true, apiFallback: true },
    run: async (args) => {
      if (args[1] === 'select') writes.push(args[5]);
      return {
        accounts: [
          account('a', activeQuota, 70, at),
          account('b', 5, 70, staleBackup ? at - 6 * HOUR : at),
        ],
        activeAccountId: 'a',
        chatUsesAgy: true,
      };
    },
  });

  await h.handlers.get('accounts.refresh')();
  assert.equal((await h.tick()).providerMode, 'account');

  staleBackup = false;
  assert.equal((await h.tick()).providerMode, 'api');

  // Currently active account recovers to 100% -> removes modelProvider without calling account select
  activeQuota = 100;
  at += 31_000;
  const recovered = await h.tick();
  assert.equal(recovered.providerMode, 'account');
  assert.deepEqual(writes, []);
  assert.equal(readProviderState(h.settingsPath).mode, 'account');
});

test('manual provider.set toggles settings.json cleanly and rejects corrupt JSON', async (t) => {
  let active = 'a';
  const writes = [];
  const h = harness(t, {
    run: async (args) => {
      if (args[1] === 'select') {
        active = args[5];
        writes.push(active);
      }
      return roster(active, 50, 80);
    },
  });
  await h.handlers.get('accounts.refresh')();
  assert.deepEqual(await h.handlers.get('provider.set')({ mode: 'api' }), { success: true });
  assert.equal(readProviderState(h.settingsPath).mode, 'api');
  assert.deepEqual(await h.handlers.get('provider.set')({ mode: 'account' }), { success: true });
  assert.equal(readProviderState(h.settingsPath).mode, 'account');
  assert.deepEqual(writes, []);

  writeFileSync(h.settingsPath, '{bad json', 'utf8');
  assert.throws(() => writeProviderMode(h.settingsPath, 'api'));
  assert.equal(readProviderState(h.settingsPath).mode, 'unknown');
});

test('manual force refresh bypasses active account cooldown in Cockpit source', async () => {
  let at = NOW;
  const refreshes = [];
  const seen = new Map([
    ['a', cockpitQuota('a', { at: NOW, five: 80 })],
    ['b', cockpitQuota('b', { at: NOW, five: 70 })],
  ]);
  const read = createCockpitSource({
    now: () => at,
    discover: async () => ({}),
    request: async (_server, cmd) => {
      if (cmd.operation === 'list') return ['a', 'b'].map((id) => ({ id, email: `${id}@example.test` }));
      if (!cmd.refresh) return seen.get(cmd.accountId);
      refreshes.push(cmd.accountId);
      const updated = cockpitQuota(cmd.accountId, { at, five: 15 });
      seen.set(cmd.accountId, updated);
      return updated;
    },
  });
  await read({ activeEmail: 'a@example.test', refresh: true, force: false });
  assert.deepEqual(refreshes, []);
  at += 10_000;
  const forced = await read({ activeEmail: 'a@example.test', refresh: true, force: true });
  assert.deepEqual(refreshes, ['a']);
  assert.equal(forced.accounts[0].usage.buckets[0].usedPercent, 85);
});

test('detects Cockpit/Orca desync, masks emails, and aligns via accounts.syncOrca', async (t) => {
  let selected = 'a';
  const active = 'b';
  const calls = [];
  const h = harness(t, {
    prefs: { ...cockpitPrefs, masked: true },
    readCockpit: async () => cockpitRoster(),
    run: async (args) => {
      calls.push(args);
      if (args[1] === 'select') selected = args[5];
      return {
        ...roster(active, 90),
        selectedAccountId: selected,
        currentAccount: { email: `${active}@example.test`, identityKnown: true },
        runningSessions: { restarting: 2, notMoved: 0, fresh: 0 },
      };
    },
  });
  const state = await h.handlers.get('accounts.refresh')();
  assert.equal(state.syncIssue?.kind, 'orca_desynced');
  assert.equal(state.syncIssue?.canSync, true);
  assert.doesNotMatch(JSON.stringify(state), /@example\.test/);
  assert.equal(h.calls.at(-1)?.params?.tone, 'warning');
  assert.match(h.calls.at(-1)?.params?.text, /需对齐/);

  const synced = await h.handlers.get('accounts.syncOrca')();
  assert.equal(synced.success, true);
  assert.match(synced.message, /已安排重启 2 个终端会话/);
  assert.equal(selected, 'b');
  const after = await h.handlers.get('accounts.read')();
  assert.equal(after.syncIssue, null);
});

test('distinguishes cold-probe timeout, retries automatically, and explains routeStatus and unswitchableReason', async (t) => {
  const hHandlers = new Map();
  const posts = [];
  let scheduledRetry = null;
  let phase = 'probing';
  let listCount = 0;
  let onReadyPost;
  const readyPosted = new Promise((resolve) => { onReadyPost = resolve; });
  const worker = createWorker({
    commands: { register: () => ({ dispose() {} }) },
    events: { on: () => ({ dispose() {} }) },
    storage: { get: async () => ({ pool: 'gemini', auto: true }), set: async () => {} },
    panels: {
      handle: (name, fn) => { hHandlers.set(name, fn); return { dispose() {} }; },
      post: (_name, state) => {
        posts.push(state);
        if (state.routeStatus === 'ready') onReadyPost?.(state);
      },
    },
    host: { call: async () => {} },
    log: () => {},
  }, {
    now: () => NOW,
    schedule: () => 1,
    cancel: () => {},
    scheduleOnce: (fn) => { scheduledRetry = fn; return 99; },
    cancelOnce: () => {},
    run: async () => {
      listCount++;
      if (phase === 'probing') {
        const { chatUsesAgy: _omit, ...probing } = roster('a', 50);
        return probing;
      }
      if (phase === 'key') return { ...roster('a', 50), chatKeyOnAgy: true };
      return roster('a', 50);
    },
  });
  t.after(worker.dispose);

  const initial = await hHandlers.get('accounts.refresh')();
  assert.equal(initial.routeStatus, 'probing');
  assert.match(initial.policy, /正在探测/);
  assert.equal(typeof scheduledRetry, 'function');

  phase = 'ready';
  scheduledRetry();
  const retried = await readyPosted;
  assert.equal(retried.routeStatus, 'ready');
  assert.match(retried.policy, /监控中/);

  phase = 'key';
  const keyState = await hHandlers.get('accounts.refresh')();
  assert.equal(keyState.routeStatus, 'key-or-non-personal');
  assert.match(keyState.policy, /API 密钥/);
  assert.ok(listCount >= 3);

  const h2 = harness(t, {
    prefs: cockpitPrefs,
    readCockpit: async () => cockpitRoster(),
    run: async () => ({
      ...orcaIdentity('a'),
      accounts: [
        ...orcaIdentity('a').accounts,
        { ...account('dup', 50, 50), email: 'b@example.test' },
      ],
    }),
  });
  const cockpitState = await h2.handlers.get('accounts.refresh')();
  assert.equal(cockpitState.accounts.find((x) => x.id === 'cockpit-only').unswitchableReason, 'not_in_orca');
  assert.equal(cockpitState.accounts.find((x) => x.id === 'cpt-b').unswitchableReason, 'duplicate_orca');
  assert.equal(cockpitState.unswitchableCount, 2);
});

test('Cockpit refreshes active account every 60s and rotates one due reserve account at 180s cadence', async () => {
  let at = NOW;
  const writes = [];
  const seen = new Map([
    ['a', cockpitQuota('a', { at: NOW - 60_000, five: 80 })],
    ['b', cockpitQuota('b', { at: NOW - 180_000, five: 70 })],
    ['c', cockpitQuota('c', { at: NOW - 180_000, five: 60 })],
  ]);
  const read = createCockpitSource({
    now: () => at,
    discover: async () => ({}),
    request: async (_server, cmd) => {
      if (cmd.operation === 'list') return ['a', 'b', 'c'].map((id) => ({ id, email: `${id}@example.test` }));
      if (!cmd.refresh) return seen.get(cmd.accountId);
      writes.push(`${at - NOW}:${cmd.accountId}`);
      const fresh = cockpitQuota(cmd.accountId, { at, five: 75 });
      seen.set(cmd.accountId, fresh);
      return fresh;
    },
  });
  await read({ activeEmail: 'a@example.test', refresh: true });
  // Pass 1 (t=0): active 'a' (60s old) + oldest reserve 'b' (180s old) refresh; 'c' waits for next pass.
  assert.deepEqual(writes, ['0:a', '0:b']);

  at += 60_000;
  await read({ activeEmail: 'a@example.test', refresh: true });
  // Pass 2 (t=60s): 'a' refreshes again + 'c' (now 240s old) refreshes; 'b' (60s old) is skipped.
  assert.deepEqual(writes, ['0:a', '0:b', '60000:a', '60000:c']);

  at += 60_000;
  await read({ activeEmail: 'a@example.test', refresh: true });
  // Pass 3 (t=120s): only 'a' refreshes; 'b' (120s) and 'c' (60s) are both under 180s.
  assert.deepEqual(writes, ['0:a', '0:b', '60000:a', '60000:c', '120000:a']);

  at += 60_000;
  await read({ activeEmail: 'a@example.test', refresh: true });
  // Pass 4 (t=180s): 'a' refreshes + 'b' (180s old) is due again.
  assert.deepEqual(writes, ['0:a', '0:b', '60000:a', '60000:c', '120000:a', '180000:a', '180000:b']);
});

test('recovery removes modelProvider before account select, rolls back on select failure, and recovers during cold probing', async (t) => {
  let at = NOW;
  let active = 'a';
  let quotas = { a: [5, 60], b: [5, 80] };
  let failSelect = true;
  let probing = false;
  let modeAtSelectTime = null;
  const h = harness(t, {
    now: () => at,
    prefs: { pool: 'gemini', auto: true, apiFallback: true },
    run: async (args) => {
      if (args[1] === 'select') {
        modeAtSelectTime = readProviderState(h.settingsPath).mode;
        if (failSelect) throw new Error('mock select failure');
        active = args[5];
      }
      const reply = {
        accounts: Object.entries(quotas).map(([id, [five, week]]) => account(id, five, week, at)),
        activeAccountId: active,
        currentAccount: { identityKnown: true, email: `${active}@example.test` },
      };
      if (!probing) reply.chatUsesAgy = true;
      return reply;
    },
  });

  await h.handlers.get('accounts.refresh')();
  const inApi = await h.tick();
  assert.equal(inApi.providerMode, 'api');
  assert.equal(inApi.autoFallbackActive, true);

  // Backup b recovers while Orca cold probe timed out (routeStatus === 'probing'), and select fails -> rollback to api.
  probing = true;
  quotas.b = [90, 80];
  at += 31_000;
  const failedRecover = await h.tick();
  assert.equal(modeAtSelectTime, 'account');
  assert.equal(failedRecover.providerMode, 'api');
  assert.equal(failedRecover.autoFallbackActive, true);

  // Re-arm auto after failure, succeed select -> modelProvider was removed BEFORE select ran.
  await h.handlers.get('preferences.set')({ auto: false });
  await h.handlers.get('preferences.set')({ auto: true });
  failSelect = false;
  modeAtSelectTime = null;
  at += 31_000;
  const recovered = await h.tick();
  assert.equal(modeAtSelectTime, 'account');
  assert.equal(recovered.providerMode, 'account');
  assert.equal(recovered.autoFallbackActive, false);
  assert.equal(recovered.accounts.find((x) => x.active).id, 'b');
});

test('switchNext switches to alternative candidate even when current has highest score, and toggleSkip excludes from rotation', async (t) => {
  let at = NOW;
  let active = 'a';
  const writes = [];
  const buildAccounts = () => [account('a', 95, 90, at), account('b', 80, 70, at), account('c', 60, 70, at)];
  const h = harness(t, {
    now: () => at,
    prefs: { pool: 'gemini', auto: true, apiFallback: true },
    run: async (args) => {
      if (args[1] === 'select') {
        active = args[5];
        writes.push(active);
      }
      return {
        accounts: buildAccounts(),
        activeAccountId: active,
        chatUsesAgy: true,
        currentAccount: { identityKnown: true, email: `${active}@example.test` },
      };
    },
  });

  const initial = await h.handlers.get('accounts.refresh')();
  assert.equal(initial.recommendedId, null);
  assert.equal(initial.nextId, 'b');
  assert.equal(initial.poolSummary.eligibleCount, 3);
  assert.equal(initial.poolSummary.usableCount, 3);
  assert.equal(initial.poolSummary.validCount, 3);
  const expected5hAll = initial.accounts.reduce((s, a) => s + a.fiveHour.remaining, 0);
  const expectedWAll = initial.accounts.reduce((s, a) => s + a.weekly.remaining, 0);
  assert.equal(initial.poolSummary.fiveHourTotal, Math.round(expected5hAll));
  assert.equal(initial.poolSummary.weeklyTotal, Math.round(expectedWAll));

  // Skip 'b' from rotation -> nextId falls back to 'c', eligibleCount becomes 2, explicit select still works.
  const skipped = await h.handlers.get('accounts.toggleSkip')({ id: 'b' });
  assert.deepEqual(skipped, { success: true, excluded: true });
  const afterSkip = await h.handlers.get('accounts.read')();
  assert.equal(afterSkip.nextId, 'c');
  assert.equal(afterSkip.poolSummary.eligibleCount, 2);
  assert.equal(afterSkip.poolSummary.validCount, 2);
  const accB = afterSkip.accounts.find((x) => x.id === 'b');
  assert.equal(accB.excluded, true);
  assert.equal(afterSkip.poolSummary.fiveHourTotal, Math.round(expected5hAll - accB.fiveHour.remaining));
  assert.equal(afterSkip.poolSummary.weeklyTotal, Math.round(expectedWAll - accB.weekly.remaining));

  // switchNext picks 'c' (non-skipped alternative) despite 'a' having the highest score.
  const nextRes = await h.handlers.get('accounts.switchNext')();
  assert.equal(nextRes.success, true);
  assert.deepEqual(writes, ['c']);

  const afterSwitch = await h.handlers.get('accounts.read')();
  assert.equal(afterSwitch.switchHistory.length, 1);
  assert.equal(afterSwitch.switchHistory[0].kind, 'manual');
  assert.equal(afterSwitch.switchHistory[0].fromLabel, 'a@example.test');
  assert.equal(afterSwitch.switchHistory[0].toLabel, 'c@example.test');

  // Toggle skip off for 'b' and confirm masking hides emails in switchHistory and poolSummary.
  at += 31_000;
  await h.handlers.get('accounts.toggleSkip')({ id: 'b' });
  await h.handlers.get('preferences.set')({ masked: true });
  const maskedState = await h.handlers.get('accounts.read')();
  assert.doesNotMatch(JSON.stringify(maskedState), /@example\.test/);

  const cleared = await h.handlers.get('history.clear')();
  assert.equal(cleared.success, true);
  assert.deepEqual((await h.handlers.get('accounts.read')()).switchHistory, []);
});

test('poolSummary tracks fastest recovery countdown and adc-auth sets routeStatus to adc-auth', async (t) => {
  const at = NOW;
  const lowA = account('a', 0, 50, at);
  lowA.usage.buckets[0].resetsAt = at + 40 * 60_000;
  const lowB = account('b', 5, 0, at);
  lowB.usage.buckets[0].resetsAt = at + 2 * HOUR;
  lowB.usage.buckets[1].resetsAt = at + 15 * 60_000;
  const ranked = rankAccounts({ accounts: [lowA, lowB], activeAccountId: 'a', chatUsesAgy: true }, at);
  assert.equal(ranked.nextRecovery?.id, 'b');
  assert.equal(ranked.nextRecovery?.at, at + 15 * 60_000);

  const h = harness(t, {
    now: () => at,
    run: async () => ({
      accounts: [lowA, lowB],
      activeAccountId: 'a',
      chatUsesAgy: false,
      agyAdcAuth: true,
      currentAccount: { identityKnown: true, email: 'a@example.test' },
    }),
  });
  const state = await h.handlers.get('accounts.refresh')();
  assert.equal(state.routeStatus, 'adc-auth');
  assert.equal(state.poolSummary.nextRecoveryAt, at + 15 * 60_000);
  assert.match(state.policy, /ADC/);
});

test('Windows restoresSelectionAtLaunch credential drift treats Orca selected account as active, avoids repeat rotations, and restores selected account', async (t) => {
  let at = NOW;
  let credActive = 'a';
  let orcaSelected = 'b';
  const selectWrites = [];
  const h = harness(t, {
    now: () => at,
    prefs: { pool: 'gemini', auto: true, source: 'cockpit' },
    readCockpit: async () => ({
      accounts: [
        { ...account('cpt-a', 90, 50, at), email: 'a@example.test' },
        { ...account('cpt-b', 100, 90, at), email: 'b@example.test' },
      ],
      activeAccountId: 'cpt-a',
    }),
    run: async (args) => {
      if (args[1] === 'select') {
        selectWrites.push(args[5]);
        credActive = args[5];
        orcaSelected = args[5];
      }
      return {
        accounts: [
          { id: 'a', email: 'a@example.test' },
          { id: 'b', email: 'b@example.test' },
        ],
        activeAccountId: credActive,
        selectedAccountId: orcaSelected,
        restoresSelectionAtLaunch: true,
        chatUsesAgy: true,
        currentAccount: { identityKnown: true, email: `${credActive}@example.test` },
      };
    },
  });

  const initial = await h.handlers.get('accounts.refresh')();
  assert.equal(initial.accounts.find((x) => x.active)?.id, 'cpt-b');
  assert.equal(initial.syncIssue?.kind, 'windows_credential_drift');
  assert.equal(initial.syncIssue?.activeLabel, 'a@example.test');
  assert.equal(initial.syncIssue?.selectedLabel, 'b@example.test');

  // Even after 65 minutes, plugin must NOT repeatedly rotate a -> b because b is already the active Orca selection!
  at += 65 * 60_000;
  await h.tick();
  assert.deepEqual(selectWrites, []);

  // Clicking syncOrca restores Windows credentials to Orca's selected account ('b'), NOT dragging Orca back to 'a'.
  const res = await h.handlers.get('accounts.syncOrca')();
  assert.equal(res.success, true);
  assert.deepEqual(selectWrites, ['b']);
  assert.equal((await h.handlers.get('accounts.read')()).syncIssue, null);
});

test('explainQuotaScore applies 24h expiry bonus, 5h attenuation, and 1-3d gentle tilt', () => {
  const full7d = explainQuotaScore(100, 100, NOW + 168 * HOUR, NOW);
  assert.equal(full7d.baseScore, 1);
  assert.equal(full7d.expiryBonus, 0);
  assert.equal(full7d.score, 1);
  assert.equal(full7d.expiringSoon, false);
  assert.equal(full7d.hoursLeft, 168);

  const urgent25h = explainQuotaScore(100, 25, NOW + 2.5 * HOUR, NOW);
  assert.equal(urgent25h.expiringSoon, true);
  assert.equal(urgent25h.hoursLeft, 2.5);
  assert.ok(urgent25h.score > full7d.score);
  assert.equal(urgent25h.score, scoreQuota(100, 25, NOW + 2.5 * HOUR, NOW));
  assert.ok(urgent25h.expiryBonus > 0.9 && urgent25h.expiryBonus <= 1.0);

  const urgent18h = explainQuotaScore(60, 40, NOW + 18 * HOUR, NOW);
  assert.equal(urgent18h.expiringSoon, true);
  assert.ok(urgent18h.score > full7d.score);

  const low5hFull = explainQuotaScore(30, 40, NOW + 2.5 * HOUR, NOW);
  const low5hHalf = explainQuotaScore(15, 40, NOW + 2.5 * HOUR, NOW);
  assert.ok(Math.abs(low5hHalf.expiryBonus - low5hFull.expiryBonus / 2) < 1e-12);

  const tilt48h = explainQuotaScore(100, 80, NOW + 48 * HOUR, NOW);
  assert.equal(tilt48h.expiringSoon, false);
  assert.ok(tilt48h.expiryBonus > 0 && tilt48h.expiryBonus <= 0.08);
  assert.equal(explainQuotaScore(100, 80, NOW + 72 * HOUR, NOW).expiryBonus, 0);
  assert.equal(explainQuotaScore(100, 80, NOW - HOUR, NOW).hoursLeft, null);
  assert.equal(explainQuotaScore(100, 80, NOW - HOUR, NOW).expiryBonus, 0);
  assert.equal(explainQuotaScore(100, 80, null, NOW).hoursLeft, null);

  const raw = {
    accounts: [
      { id: 'exp', email: 'e@example.test', usage: { status: 'ok', updatedAt: NOW, buckets: [bucket(GEMINI_GROUP, 300, 100), bucket(GEMINI_GROUP, 10080, 25, NOW + 2.5 * HOUR)] } },
      { id: 'norm', email: 'n@example.test', usage: { status: 'ok', updatedAt: NOW, buckets: [bucket(GEMINI_GROUP, 300, 100), bucket(GEMINI_GROUP, 10080, 100, NOW + 168 * HOUR)] } },
      { id: 'bad', email: 'b@example.test', usage: { status: 'ok', updatedAt: NOW - 10 * HOUR, buckets: [bucket(GEMINI_GROUP, 300, 100), bucket(GEMINI_GROUP, 10080, 100, NOW + 2 * HOUR)] } },
    ],
    activeAccountId: 'norm',
    chatUsesAgy: true,
  };
  const ranked = rankAccounts(raw, NOW);
  assert.equal(ranked.best.id, 'exp');
  assert.equal(ranked.accounts.find((x) => x.id === 'exp').expiringSoon, true);
  assert.ok(ranked.accounts.find((x) => x.id === 'exp').scoreBreakdown?.expiryBonus > 0.5);
  assert.equal(ranked.accounts.find((x) => x.id === 'norm').expiringSoon, false);
  assert.equal(ranked.accounts.find((x) => x.id === 'bad').scoreBreakdown, null);
  assert.equal(ranked.accounts.find((x) => x.id === 'bad').expiringSoon, false);
});

test('chooseAutomaticTarget enforces low-and-expiry preemption rules and periodic-upgrade compatibility', () => {
  assert.equal(DEFAULT_SWITCH_STRATEGY, 'low-and-expiry');
  assert.equal(PREEMPTION_MIN_STAY_MINUTES, 15);
  assert.equal(PREEMPTION_SCORE_MARGIN, 0.20);

  const curNormal = { valid: true, low: false, expiringSoon: false, score: 0.6 };
  const altNormal = { valid: true, low: false, expiringSoon: false, score: 1.0 };
  const altExpiring = { valid: true, low: false, expiringSoon: true, score: 1.2 };
  const curExpiring = { valid: true, low: false, expiringSoon: true, score: 1.0 };
  const altExpSmallGap = { valid: true, low: false, expiringSoon: true, score: 1.19 };
  const altExpExactGap = { valid: true, low: false, expiringSoon: true, score: 1.20 };
  const curLow = { valid: true, low: true, expiringSoon: false, score: 0.05 };

  // Low current switches immediately even at 0m stay.
  assert.equal(chooseAutomaticTarget({ current: curLow, alternative: altNormal }, NOW, NOW, { strategy: 'low-and-expiry' }), altNormal);
  // Normal account stays put even past 60m+ when alternative is not expiringSoon.
  assert.equal(chooseAutomaticTarget({ current: curNormal, alternative: altNormal }, NOW - 120 * 60_000, NOW, { strategy: 'low-and-expiry' }), null);
  // 24h expiring alternative waits for 15m debounce.
  assert.equal(chooseAutomaticTarget({ current: curNormal, alternative: altExpiring }, NOW - 14 * 60_000, NOW, { strategy: 'low-and-expiry' }), null);
  assert.equal(chooseAutomaticTarget({ current: curNormal, alternative: altExpiring }, NOW - 15 * 60_000, NOW, { strategy: 'low-and-expiry' }), altExpiring);
  // Double-expiring requires >= 0.20 margin.
  assert.equal(chooseAutomaticTarget({ current: curExpiring, alternative: altExpSmallGap }, NOW - 30 * 60_000, NOW, { strategy: 'low-and-expiry' }), null);
  assert.equal(chooseAutomaticTarget({ current: curExpiring, alternative: altExpExactGap }, NOW - 30 * 60_000, NOW, { strategy: 'low-and-expiry' }), altExpExactGap);
  // Numeric 4th arg remains backward-compatible as periodic-upgrade.
  assert.equal(chooseAutomaticTarget({ current: curNormal, alternative: altNormal }, NOW - 59 * 60_000, NOW, 60), null);
  assert.equal(chooseAutomaticTarget({ current: curNormal, alternative: altNormal }, NOW - 60 * 60_000, NOW, 60), altNormal);
  // Under periodic-upgrade, expiring account with higher score is not displaced by normal 7d full account.
  const full7d = { valid: true, low: false, expiringSoon: false, score: scoreQuota(100, 100, NOW + 168 * HOUR, NOW) };
  const expCurrent = { valid: true, low: false, expiringSoon: true, score: scoreQuota(100, 25, NOW + 2.5 * HOUR, NOW) };
  assert.equal(chooseAutomaticTarget({ current: expCurrent, alternative: full7d }, NOW - 120 * 60_000, NOW, { strategy: 'periodic-upgrade', upgradeMinutes: 60 }), null);
});

test('Antigravity default low-and-expiry holds steady, preempts expiring accounts with reason, and persists switchStrategy', async (t) => {
  let at = NOW;
  let active = 'norm';
  let expiringReset = NOW + 100 * HOUR;
  const writes = [];
  const makeAccount = (id, five, week, weekReset) => ({
    id, email: `${id}@example.test`, usage: {
      status: 'ok', updatedAt: at,
      buckets: [
        bucket(GEMINI_GROUP, 300, five, at + 5 * HOUR),
        bucket(GEMINI_GROUP, 10080, week, weekReset),
      ],
    },
  });
  const sharedPrefs = { pool: 'gemini', auto: true };
  const run = async (args) => {
    if (args[1] === 'select') {
      active = args[5];
      writes.push(active);
    }
    return {
      accounts: [
        makeAccount('norm', 50, 60, at + 140 * HOUR),
        makeAccount('high', 100, 95, at + 160 * HOUR),
        makeAccount('exp', 90, 30, expiringReset),
      ],
      activeAccountId: active,
      chatUsesAgy: true,
      currentAccount: { identityKnown: true, email: `${active}@example.test` },
    };
  };

  const h1 = harness(t, { prefs: sharedPrefs, now: () => at, run });
  const init = await h1.handlers.get('accounts.refresh')();
  assert.equal(init.switchStrategy, 'low-and-expiry');
  assert.match(init.policy, /24h 临期号出现可提前抢占/);
  assert.equal(init.accounts.find((x) => x.id === 'exp').scoreBreakdown?.expiringSoon, false);

  // Even after 90 minutes on 'norm', non-expiring higher-score 'high' must NOT preempt under default low-and-expiry.
  at += 90 * 60_000;
  await h1.tick();
  assert.deepEqual(writes, []);

  // Once 'exp' enters 24h expiry window, it preempts immediately (stay >= 15m) with expiring reason.
  expiringReset = at + 2.5 * HOUR;
  const afterPreempt = await h1.tick();
  assert.deepEqual(writes, ['exp']);
  assert.equal(afterPreempt.accounts.find((x) => x.id === 'exp').scoreBreakdown?.expiringSoon, true);
  assert.match(afterPreempt.switchHistory[0].reason, /临期抢占（周额度剩 2\.5h，评分 /);

  // Switch strategy to periodic-upgrade and verify persistence across restart + periodic rotation reason.
  await h1.handlers.get('preferences.set')({ switchStrategy: 'periodic-upgrade' });
  const persistedPrefs = h1.store.get('account-panel-preferences');
  assert.equal(persistedPrefs.switchStrategy, 'periodic-upgrade');
  const h2 = harness(t, { prefs: persistedPrefs, now: () => at, run });
  active = 'norm';
  expiringReset = at + 140 * HOUR;
  const reloaded = await h2.handlers.get('accounts.refresh')();
  assert.equal(reloaded.switchStrategy, 'periodic-upgrade');
  assert.match(reloaded.policy, /满 60 分钟有更高分才切换/);
  at += 61 * 60_000;
  const afterPeriodic = await h2.tick();
  assert.deepEqual(writes, ['exp', 'high']);
  assert.match(afterPeriodic.switchHistory[0].reason, /用满 60 分钟均衡轮换（评分 /);
});

test('panel/index.html inline script parses cleanly and exposes strategy controls and referenced DOM IDs', () => {
  const html = readFileSync(new URL('./panel/index.html', import.meta.url), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'inline <script> block not found');
  assert.doesNotThrow(() => new Script(scriptMatch[1], { filename: 'panel/index.html' }));

  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  for (const requiredId of [
    'agy-strategy-expiry',
    'agy-strategy-periodic',
    'agy-upgrade-minutes-wrap',
    'agy-upgrade-minutes',
    'codex-strategy-expiry',
    'codex-strategy-periodic',
    'codex-upgrade-minutes-wrap',
    'codex-upgrade-minutes',
    'auto-five-hour',
    'auto-weekly',
    'upgrade-minutes',
    'codex-five-hour-floor',
    'codex-weekly-floor',
    'codex-upgrade-minutes-rule',
    'codex-iq-retest-degraded',
    'codex-q1-pool-badge',
    'codex-q1-legacy-warning',
    'codex-q1-account-select',
    'codex-q1-toggle-pool',
    'codex-q1-refresh-pool',
  ]) {
    assert.ok(ids.has(requiredId), `missing required DOM id: ${requiredId}`);
  }
  const missingRefs = [...new Set([...scriptMatch[1].matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]))]
    .filter((id) => !ids.has(id));
  assert.deepEqual(missingRefs, []);
});

test('Antigravity upgradeMinutes clamps 5..1440, persists across reload, updates policy text, and drives periodic switch timing', async (t) => {
  let at = NOW;
  let active = 'norm';
  const writes = [];
  const makeAccount = (id, five, week) => ({
    id, email: `${id}@example.test`, usage: {
      status: 'ok', updatedAt: at,
      buckets: [
        bucket(GEMINI_GROUP, 300, five, at + 5 * HOUR),
        bucket(GEMINI_GROUP, 10080, week, at + 140 * HOUR),
      ],
    },
  });
  const run = async (args) => {
    if (args[1] === 'select') {
      active = args[5];
      writes.push(active);
    }
    return {
      accounts: [makeAccount('norm', 50, 60), makeAccount('high', 100, 95)],
      activeAccountId: active,
      chatUsesAgy: true,
      currentAccount: { identityKnown: true, email: `${active}@example.test` },
    };
  };

  const h1 = harness(t, { prefs: { pool: 'gemini', auto: true, switchStrategy: 'periodic-upgrade' }, now: () => at, run });
  const init = await h1.handlers.get('accounts.refresh')();
  assert.equal(init.upgradeMinutes, 60);

  await h1.handlers.get('preferences.set')({ upgradeMinutes: 2 });
  assert.equal((await h1.handlers.get('accounts.read')()).upgradeMinutes, 5);
  await h1.handlers.get('preferences.set')({ upgradeMinutes: 2000 });
  assert.equal((await h1.handlers.get('accounts.read')()).upgradeMinutes, 1440);
  await h1.handlers.get('preferences.set')({ upgradeMinutes: 'not-a-number' });
  assert.equal((await h1.handlers.get('accounts.read')()).upgradeMinutes, 1440);
  await h1.handlers.get('preferences.set')({ upgradeMinutes: 30 });
  const persisted = h1.store.get('account-panel-preferences');
  assert.equal(persisted.upgradeMinutes, 30);

  const h2 = harness(t, { prefs: persisted, now: () => at, run });
  const reloaded = await h2.handlers.get('accounts.refresh')();
  assert.equal(reloaded.upgradeMinutes, 30);
  assert.match(reloaded.policy, /满 30 分钟有更高分才切换/);

  at += 20 * 60_000;
  await h2.tick();
  assert.deepEqual(writes, []);

  at += 11 * 60_000;
  const after = await h2.tick();
  assert.deepEqual(writes, ['high']);
  assert.match(after.switchHistory[0].reason, /用满 30 分钟均衡轮换（评分 /);
});

test('checkTcpPortDetailed distinguishes live connect, refused, empty, non-loopback and invalid URLs', async (t) => {
  assert.deepEqual(await checkTcpPortDetailed(''), { ok: true, reason: 'ok' });
  assert.deepEqual(await checkTcpPortDetailed('http://example.com:8080'), { ok: true, reason: 'ok' });
  assert.deepEqual(await checkTcpPortDetailed('not-a-valid-url'), { ok: false, reason: 'invalid' });
  assert.deepEqual(await checkTcpPortDetailed('http://127.0.0.1:99999'), { ok: false, reason: 'invalid' });

  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const url = `http://127.0.0.1:${addr.port}`;
  t.after(() => new Promise((resolve) => server.close(() => resolve())));

  assert.deepEqual(await checkTcpPortDetailed(url), { ok: true, reason: 'ok' });
  assert.equal(await checkTcpPort(url), true);

  await new Promise((resolve) => server.close(() => resolve()));
  assert.deepEqual(await checkTcpPortDetailed(url, { timeoutMs: 2500, retries: 1 }), { ok: false, reason: 'refused' });
  assert.equal(await checkTcpPort(url, 2500, { retries: 0 }), false);
});

test('refreshProxyHealth debounces timeouts, immediately marks refused offline, heals on first ok, and auto-reprobes on refresh', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-proxy-debounce-'));
  const settingsPath = join(dir, 'settings.json');
  writeFileSync(settingsPath, `${JSON.stringify({ model: 'Gemini 4 Hydrogen (High)' }, null, 2)}\n`, 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const urlA = 'http://127.0.0.1:17991';
  const urlB = 'http://127.0.0.1:17992';
  const store = new Map([
    ['account-panel-preferences', {
      pool: 'gemini',
      auto: false,
      proxyPool: [
        { url: urlA, label: 'Proxy-A' },
        { url: urlB, label: 'Proxy-B' },
      ],
      defaultProxyUrl: urlA,
    }],
  ]);
  const posts = [];
  let at = NOW;
  let probeCalls = 0;
  let probeMap = {
    [urlA]: { ok: true, reason: 'ok' },
    [urlB]: { ok: true, reason: 'ok' },
  };
  let probeGate = null;

  const ctrl = createAntigravityController({
    storage: {
      get: async (key) => store.get(key),
      set: async (key, value) => { store.set(key, value); },
    },
    panels: {
      post: (_name, state) => posts.push(state),
    },
    host: { call: async () => {} },
    log: () => {},
  }, {
    now: () => at,
    settingsPath,
    run: async () => ({
      accounts: [account('a', 80, 80, at)],
      activeAccountId: 'a',
      chatUsesAgy: true,
    }),
    checkPort: async (url) => {
      probeCalls += 1;
      if (probeGate) await probeGate;
      return probeMap[url] ?? { ok: true, reason: 'ok' };
    },
  });
  t.after(() => ctrl.dispose());

  // Initial refresh populates proxyHealth and marks both online.
  const init = await ctrl.refresh(false, false);
  assert.equal(init.accounts[0].proxy.online, true);
  assert.equal(init.proxyHealth[urlA], true);
  assert.equal(probeCalls, 2);

  // Within 10s cooldown and all online: non-forced refreshProxyHealth skips probing.
  await ctrl.refreshProxyHealth(false);
  assert.equal(probeCalls, 2);

  // Single timeout jitter keeps online === true (no false alarm).
  at += 10_000;
  probeMap[urlA] = { ok: false, reason: 'timeout' };
  const postsBeforeT1 = posts.length;
  await ctrl.refreshProxyHealth(false);
  assert.equal(probeCalls, 4);
  assert.equal((await ctrl.read()).accounts[0].proxy.online, true);
  assert.equal(posts.length, postsBeforeT1);

  // Second consecutive timeout flips online === false and publishes immediately.
  at += 10_000;
  await ctrl.refreshProxyHealth(false);
  assert.equal(probeCalls, 6);
  assert.equal((await ctrl.read()).accounts[0].proxy.online, false);
  assert.equal(posts.length, postsBeforeT1 + 1);
  assert.equal(posts.at(-1).accounts[0].proxy.online, false);

  // While offline, non-forced refreshProxyHealth bypasses 10s cooldown and heals on first ok + publishes.
  probeMap[urlA] = { ok: true, reason: 'ok' };
  const postsBeforeHeal = posts.length;
  await ctrl.refreshProxyHealth(false);
  assert.equal(probeCalls, 8);
  assert.equal((await ctrl.read()).accounts[0].proxy.online, true);
  assert.equal(posts.length, postsBeforeHeal + 1);
  assert.equal(posts.at(-1).accounts[0].proxy.online, true);

  // Recovery cleared timeout streak, so another single timeout keeps online === true.
  at += 10_000;
  probeMap[urlA] = { ok: false, reason: 'timeout' };
  await ctrl.refreshProxyHealth(false);
  assert.equal((await ctrl.read()).accounts[0].proxy.online, true);

  // ECONNREFUSED marks offline immediately on the 1st failure and publishes.
  at += 10_000;
  probeMap[urlA] = { ok: false, reason: 'refused' };
  const postsBeforeRefused = posts.length;
  await ctrl.refreshProxyHealth(false);
  assert.equal((await ctrl.read()).accounts[0].proxy.online, false);
  assert.equal(posts.length, postsBeforeRefused + 1);
  assert.equal(posts.at(-1).accounts[0].proxy.online, false);

  // Regular refresh() (e.g. 60s timer) automatically re-probes and self-heals offline port.
  probeMap[urlA] = { ok: true, reason: 'ok' };
  const healedByRefresh = await ctrl.refresh(false, false);
  assert.equal(healedByRefresh.accounts[0].proxy.online, true);
  assert.equal(healedByRefresh.proxyHealth[urlA], true);

  // Single-flight: concurrent refreshProxyHealth(true) calls reuse the in-flight promise.
  let releaseGate;
  probeGate = new Promise((resolve) => { releaseGate = resolve; });
  const callsBeforeFlight = probeCalls;
  const p1 = ctrl.refreshProxyHealth(true);
  const p2 = ctrl.refreshProxyHealth(true);
  releaseGate();
  const [r1, r2] = await Promise.all([p1, p2]);
  probeGate = null;
  assert.equal(probeCalls - callsBeforeFlight, 2);
  assert.deepEqual(r1, r2);

  // Removing a URL clears its stale streak when re-added later.
  probeMap[urlB] = { ok: false, reason: 'timeout' };
  await ctrl.refreshProxyHealth(true);
  await ctrl.setProxyPoolConfig({ pool: [{ url: urlA, label: 'Proxy-A' }], defaultUrl: urlA });
  assert.equal(urlB in (await ctrl.read()).proxyHealth, false);
  await ctrl.setProxyPoolConfig({
    pool: [{ url: urlA, label: 'Proxy-A' }, { url: urlB, label: 'Proxy-B' }],
    defaultUrl: urlA,
  });
  assert.equal((await ctrl.read()).proxyHealth[urlB], true);
});

test('openExternalBrowserUrl validates strictly, spawns shell-free per platform, registers IPC handler, and binds panel links', () => {
  const calls = [];
  let unrefCount = 0;
  const mockSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { unref: () => { unrefCount += 1; } };
  };

  // ① Windows uses rundll32.exe without shell and preserves query string
  const winUrl = 'https://x.com/tibo/status/123?a=1&b=2';
  const winRes = openExternalBrowserUrl(winUrl, { platform: 'win32', spawnFn: mockSpawn });
  assert.deepEqual(winRes, { ok: true, url: winUrl });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'rundll32.exe');
  assert.deepEqual(calls[0].args, ['url.dll,FileProtocolHandler', winUrl]);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(unrefCount, 1);

  // ② Unsafe protocols / empty / control chars / quotes / backticks / >2048 chars rejected with 0 spawn calls
  calls.length = 0;
  for (const bad of [
    '',
    '   ',
    null,
    'javascript:alert(1)',
    'file:///C:/Windows/win.ini',
    'data:text/html,<h1>hi</h1>',
    'https://x.com/a\nwhoami',
    'https://x.com/a\r\nfoo',
    'https://x.com/a`calc`',
    'https://x.com/a"b',
    "https://x.com/a'b",
    'https://user:pass@x.com/a',
    `https://x.com/${'a'.repeat(2050)}`,
  ]) {
    const r = openExternalBrowserUrl(bad, { platform: 'win32', spawnFn: mockSpawn });
    assert.equal(r.ok, false, `expected rejection for ${String(bad).slice(0, 40)}`);
  }
  assert.equal(calls.length, 0);

  // ③ macOS / Linux use open / xdg-open without shell
  assert.equal(openExternalBrowserUrl('https://si-reset.com/', { platform: 'darwin', spawnFn: mockSpawn }).ok, true);
  assert.equal(calls[0].cmd, 'open');
  assert.deepEqual(calls[0].args, ['https://si-reset.com/']);
  assert.equal(calls[0].opts.shell, false);

  assert.equal(openExternalBrowserUrl('https://codex-reset.com.cn/', { platform: 'linux', spawnFn: mockSpawn }).ok, true);
  assert.equal(calls[1].cmd, 'xdg-open');
  assert.deepEqual(calls[1].args, ['https://codex-reset.com.cn/']);
  assert.equal(calls[1].opts.shell, false);

  // ④ Worker registers policy.openExternalUrl and panel wires bindExternalLink across links & source pills
  const workerSrc = readFileSync(new URL('./src/worker.mjs', import.meta.url), 'utf8');
  assert.match(workerSrc, /orca\.panels\.handle\('policy\.openExternalUrl'/);
  const panelHtml = readFileSync(new URL('./panel/index.html', import.meta.url), 'utf8');
  assert.match(panelHtml, /function bindExternalLink\(a, url\)/);
  assert.match(panelHtml, /policy\.openExternalUrl/);
  assert.match(panelHtml, /bindExternalLink\(a, safeUrl\)/);
  assert.match(panelHtml, /bindExternalLink\(pill, srcUrl\)/);
  assert.match(panelHtml, /https:\/\/codex-reset\.com\.cn\//);
  assert.match(panelHtml, /https:\/\/www\.geminireset\.net\//);
  assert.match(panelHtml, /https:\/\/si-reset\.com\//);
});

test('Cockpit keeps healthy fresh reserve accounts ok on timeout, transient WS error, or unchanged updatedAt and uses 35s refresh timeout', async () => {
  // Subcase A: single refresh timeout & WS transient error keep reserve ok with score and candidacy, and back off within RETRY_MS
  let at = NOW;
  const writes = [];
  const refreshTimeouts = [];
  const seen = new Map([
    ['a', cockpitQuota('a', { at: NOW })],
    ['b', cockpitQuota('b', { at: NOW - 4 * 60_000, reset: NOW + 2 * HOUR })],
  ]);
  let mode = 'timeout';
  const readA = createCockpitSource({
    now: () => at,
    discover: async () => ({}),
    request: async (_server, cmd, timeoutMs) => {
      if (cmd.operation === 'list') return ['a', 'b'].map((id) => ({ id, email: `${id}@example.test` }));
      if (!cmd.refresh) return seen.get(cmd.accountId);
      writes.push(cmd.accountId);
      refreshTimeouts.push(timeoutMs);
      if (mode === 'timeout') throw new Error('Cockpit 本地请求超时。');
      if (mode === 'ws') throw new Error('无法连接 Cockpit 桌面端。');
      const fresh = cockpitQuota(cmd.accountId, { at });
      seen.set(cmd.accountId, fresh);
      return fresh;
    },
  });

  const r1 = await readA({ activeEmail: 'a@example.test', refresh: true });
  assert.deepEqual(writes, ['b']);
  assert.deepEqual(refreshTimeouts, [35_000]);
  assert.equal(r1.accounts[1].usage.status, 'ok');
  const ranked1 = rankAccounts(r1, at);
  assert.equal(ranked1.eligibleCount, 2);
  assert.equal(ranked1.alternative?.id, 'b');
  assert.ok(ranked1.alternative.score > 0);

  // Within RETRY_MS (130s), reserve b is backed off and remains ok
  at += 60_000;
  seen.set('a', cockpitQuota('a', { at }));
  const r2 = await readA({ activeEmail: 'a@example.test', refresh: true });
  assert.deepEqual(writes, ['b']);
  assert.equal(r2.accounts[1].usage.status, 'ok');
  assert.equal(rankAccounts(r2, at).alternative?.id, 'b');

  // After RETRY_MS, transient WS error still does not poison healthy fresh reserve
  at += 75_000;
  seen.set('a', cockpitQuota('a', { at }));
  mode = 'ws';
  const r3 = await readA({ activeEmail: 'a@example.test', refresh: true });
  assert.deepEqual(writes, ['b', 'b']);
  assert.equal(r3.accounts[1].usage.status, 'ok');
  assert.equal(rankAccounts(r3, at).alternative?.id, 'b');

  // Subcase B: updatedAt < startedSecond (>= priorUpdatedAt) keeps reserve ok and backs off
  let atB = NOW;
  const writesB = [];
  const seenB = new Map([
    ['a', cockpitQuota('a', { at: NOW })],
    ['b', cockpitQuota('b', { at: NOW - 4 * 60_000, reset: NOW + 2 * HOUR })],
  ]);
  let returnOldTs = true;
  const readB = createCockpitSource({
    now: () => atB,
    discover: async () => ({}),
    request: async (_server, cmd) => {
      if (cmd.operation === 'list') return ['a', 'b'].map((id) => ({ id, email: `${id}@example.test` }));
      if (!cmd.refresh) return seenB.get(cmd.accountId);
      writesB.push(cmd.accountId);
      if (returnOldTs) return cockpitQuota(cmd.accountId, { at: atB - 10_000, reset: atB + 2 * HOUR });
      const fresh = cockpitQuota(cmd.accountId, { at: atB, reset: atB + 2 * HOUR });
      seenB.set(cmd.accountId, fresh);
      return fresh;
    },
  });

  const b1 = await readB({ activeEmail: 'a@example.test', refresh: true });
  assert.deepEqual(writesB, ['b']);
  assert.equal(b1.accounts[1].usage.status, 'ok');
  assert.equal(rankAccounts(b1, atB).eligibleCount, 2);
  assert.equal(rankAccounts(b1, atB).alternative?.id, 'b');

  // Within RETRY_MS, reserve b stays backed off and ok
  atB += 60_000;
  seenB.set('a', cockpitQuota('a', { at: atB }));
  const b2 = await readB({ activeEmail: 'a@example.test', refresh: true });
  assert.deepEqual(writesB, ['b']);
  assert.equal(b2.accounts[1].usage.status, 'ok');

  // After RETRY_MS, fresh reply clears backoff cleanly
  atB += 75_000;
  seenB.set('a', cockpitQuota('a', { at: atB }));
  returnOldTs = false;
  const b3 = await readB({ activeEmail: 'a@example.test', refresh: true });
  assert.deepEqual(writesB, ['b', 'b']);
  assert.equal(b3.accounts[1].usage.status, 'ok');
  assert.equal(b3.accounts[1].usage.updatedAt, atB);
});

test('Cockpit strictly marks reserve accounts error on forbidden, summaryStale, non-available status, expired window, or 3 consecutive hard errors', async () => {
  // Explicit Cockpit invalid flags immediately poison even healthy fresh reserve
  for (const variant of ['forbidden', 'summaryStale', 'unavailable']) {
    let at = NOW;
    const seen = new Map([
      ['a', cockpitQuota('a', { at: NOW })],
      ['b', cockpitQuota('b', { at: NOW - 4 * 60_000, reset: NOW + 2 * HOUR })],
    ]);
    const read = createCockpitSource({
      now: () => at,
      discover: async () => ({}),
      request: async (_server, cmd) => {
        if (cmd.operation === 'list') return ['a', 'b'].map((id) => ({ id, email: `${id}@example.test` }));
        if (!cmd.refresh) return seen.get(cmd.accountId);
        const reply = cockpitQuota(cmd.accountId, { at, reset: at + 2 * HOUR });
        if (variant === 'forbidden') reply.quota.data.forbidden = true;
        if (variant === 'summaryStale') reply.quota.data.summaryStale = true;
        if (variant === 'unavailable') reply.quota.status = 'unavailable';
        return reply;
      },
    });
    const res = await read({ activeEmail: 'a@example.test', refresh: true });
    assert.equal(res.accounts[1].usage.status, 'error', `${variant} must immediately mark error`);
    assert.equal(rankAccounts(res, at).alternative, null, `${variant} must drop candidacy`);
    // Subsequent read with old timestamp cannot revive poisoned reserve
    at += 60_000;
    seen.set('a', cockpitQuota('a', { at }));
    const next = await read({ activeEmail: 'a@example.test', refresh: true });
    assert.equal(next.accounts[1].usage.status, 'error', `${variant} must not revive stale reading`);
  }

  // Reserve with cached window already past resetsAt is immediately poisoned even on timeout
  {
    const at = NOW;
    const seen = new Map([
      ['a', cockpitQuota('a', { at: NOW })],
      ['b', cockpitQuota('b', { at: NOW - 4 * 60_000, reset: NOW - 1000 })],
    ]);
    const read = createCockpitSource({
      now: () => at,
      discover: async () => ({}),
      request: async (_server, cmd) => {
        if (cmd.operation === 'list') return ['a', 'b'].map((id) => ({ id, email: `${id}@example.test` }));
        if (!cmd.refresh) return seen.get(cmd.accountId);
        throw new Error('Cockpit 本地请求超时。');
      },
    });
    const res = await read({ activeEmail: 'a@example.test', refresh: true });
    assert.equal(res.accounts[1].usage.status, 'error');
    assert.equal(rankAccounts(res, at).alternative, null);
  }

  // 3 consecutive non-timeout hard errors poison healthy fresh reserve (attempts 1 & 2 stay ok)
  {
    let at = NOW;
    const writes = [];
    const seen = new Map([
      ['a', cockpitQuota('a', { at: NOW })],
      ['b', cockpitQuota('b', { at: NOW - 4 * 60_000, reset: NOW + 5 * HOUR })],
    ]);
    const read = createCockpitSource({
      now: () => at,
      discover: async () => ({}),
      request: async (_server, cmd) => {
        if (cmd.operation === 'list') return ['a', 'b'].map((id) => ({ id, email: `${id}@example.test` }));
        if (!cmd.refresh) return seen.get(cmd.accountId);
        writes.push(cmd.accountId);
        throw new Error('Cockpit 未能完成额度读取或刷新。');
      },
    });
    const r1 = await read({ activeEmail: 'a@example.test', refresh: true });
    assert.equal(r1.accounts[1].usage.status, 'ok');
    at += 135_000;
    seen.set('a', cockpitQuota('a', { at }));
    const r2 = await read({ activeEmail: 'a@example.test', refresh: true });
    assert.equal(r2.accounts[1].usage.status, 'ok');
    at += 135_000;
    seen.set('a', cockpitQuota('a', { at }));
    const r3 = await read({ activeEmail: 'a@example.test', refresh: true });
    assert.deepEqual(writes, ['b', 'b', 'b']);
    assert.equal(r3.accounts[1].usage.status, 'error');
    assert.equal(rankAccounts(r3, at).alternative, null);
  }

  // Panel timestamp floor wired on both AGY and Codex account cards
  const panelHtml = readFileSync(new URL('./panel/index.html', import.meta.url), 'utf8');
  assert.match(panelHtml, /function accountUpdatedAt\(item\)/);
  assert.match(panelHtml, /const updatedTs = accountUpdatedAt\(item\);/);
  assert.match(panelHtml, /const codexUpdatedTs = accountUpdatedAt\(item\);/);
  assert.match(panelHtml, /上次读数：/);
});
