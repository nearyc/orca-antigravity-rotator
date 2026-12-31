import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  AGY_USAGE_MANUAL_THROTTLE_MS,
  AGY_USAGE_REFRESH_MS,
  createAgyLiveScannerState,
  createLocalUsageReader,
  readLocalTokenUsage,
  resolveAgySessionDirs,
} from './src/core/usage-estimator.mjs';
import { createWorker } from './src/worker.mjs';

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const BASE_NOW = Date.parse('2026-12-31T15:00:00+08:00');

function localDateKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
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

function pbKv(key, value) {
  return pbBytes(20, Buffer.concat([pbString(1, key), pbString(2, value)]));
}

function buildStepMetadata(tsMs) {
  const sec = Math.floor(tsMs / 1000);
  const nanos = (tsMs % 1000) * 1_000_000;
  return pbBytes(1, Buffer.concat([pbVarint(1, sec), pbVarint(2, nanos)]));
}

function buildGenMetadata({
  stepIdxs = [1],
  input = 0,
  output = 0,
  thinking = 0,
  cacheRead = 0,
  totalOutOnly = null,
  useF17Fallback = false,
  model = 'gemini-4-neon',
  label = '',
  requestId = '',
  cascadeId = '',
  hugeFillerBytes = 0,
} = {}) {
  const usageFields = [pbVarint(1, 1535)];
  if (input > 0) usageFields.push(pbVarint(2, input));
  if (totalOutOnly !== null) usageFields.push(pbVarint(3, totalOutOnly));
  else if (output + thinking > 0) usageFields.push(pbVarint(3, output + thinking));
  if (cacheRead > 0) usageFields.push(pbVarint(5, cacheRead));
  if (thinking > 0) usageFields.push(pbVarint(9, thinking));
  if (output > 0) usageFields.push(pbVarint(10, output));
  const usageMsg = Buffer.concat(usageFields);

  const f1Parts = [];
  if (hugeFillerBytes > 0) {
    // Simulated large conversation payload (f=2) and tool schema (f=8) that parser must skip cleanly.
    f1Parts.push(pbBytes(2, Buffer.alloc(hugeFillerBytes, 0x41)));
    f1Parts.push(pbBytes(8, Buffer.alloc(128, 0x42)));
  }
  if (useF17Fallback) {
    f1Parts.push(pbBytes(17, pbBytes(2, usageMsg)));
  } else {
    f1Parts.push(pbBytes(4, usageMsg));
  }
  if (model) f1Parts.push(pbString(19, model));
  if (requestId) f1Parts.push(pbKv('request_id', requestId));
  if (cascadeId) f1Parts.push(pbKv('cascade_id', cascadeId));
  if (label) f1Parts.push(pbString(21, label));

  const packedSteps = Buffer.concat(stepIdxs.map((idx) => encodeVarint(idx)));
  return Buffer.concat([pbBytes(2, packedSteps), pbBytes(1, Buffer.concat(f1Parts))]);
}

function createConvDb(dbPath, turns, { wal = false } = {}) {
  const db = new DatabaseSync(dbPath);
  if (wal) db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);');
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
  const insGm = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
  const insStep = db.prepare('INSERT OR REPLACE INTO steps (idx, metadata) VALUES (?, ?)');
  for (const t of turns) {
    const data = t.rawData ?? buildGenMetadata(t);
    insGm.run(t.idx, data, data.length);
    if (t.tsMs !== undefined && t.tsMs !== null) {
      const sIdx = Array.isArray(t.stepIdxs) && t.stepIdxs.length > 0 ? t.stepIdxs[0] : t.idx * 2 + 1;
      insStep.run(sIdx, buildStepMetadata(t.tsMs));
    }
  }
  db.close();
}

function appendTurns(dbPath, turns, { wal = false } = {}) {
  const db = new DatabaseSync(dbPath);
  if (wal) db.exec('PRAGMA journal_mode = WAL;');
  const insGm = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)');
  const insStep = db.prepare('INSERT OR REPLACE INTO steps (idx, metadata) VALUES (?, ?)');
  for (const t of turns) {
    const data = t.rawData ?? buildGenMetadata(t);
    insGm.run(t.idx, data, data.length);
    if (t.tsMs !== undefined && t.tsMs !== null) {
      const sIdx = Array.isArray(t.stepIdxs) && t.stepIdxs.length > 0 ? t.stepIdxs[0] : t.idx * 2 + 1;
      insStep.run(sIdx, buildStepMetadata(t.tsMs));
    }
  }
  db.close();
}

test('resolveAgySessionDirs builds cross-platform paths without hardcoded user paths', () => {
  const winDirs = resolveAgySessionDirs({
    home: '/fake-home',
    env: { APPDATA: '/fake-appdata' },
    platform: 'win32',
  });
  assert.equal(winDirs.length, 2);
  assert.match(winDirs[0], /fake-appdata.*orca.*agy-sessions/);
  assert.match(winDirs[1], /fake-home.*\.gemini.*antigravity.*conversations/);

  const macDirs = resolveAgySessionDirs({ home: '/Users/demo', env: {}, platform: 'darwin' });
  assert.match(macDirs[0], /Library.*Application Support.*orca.*agy-sessions/);

  const linuxDirs = resolveAgySessionDirs({
    home: '/home/demo',
    env: { XDG_CONFIG_HOME: '/xdg' },
    platform: 'linux',
  });
  assert.match(linuxDirs[0], /xdg.*orca.*agy-sessions/);
});

test('decodes input/cacheRead/thinking/output, f=17 fallback, f=3 totalOut fallback, and Neon/Helium/Other buckets', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-live-decode-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const convDir = join(root, 'hash-a', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, 'conv-decode.db');

  createConvDb(dbPath, [
    // Neon: 100 + 200 + 50 + 650 = 1000
    {
      idx: 0, stepIdxs: [1], tsMs: BASE_NOW - 30 * MINUTE,
      input: 100, output: 200, thinking: 50, cacheRead: 650,
      model: 'gemini-4-neon', requestId: 'r-0', cascadeId: 'conv-decode', hugeFillerBytes: 4096,
    },
    // Helium via f=17.2 fallback: 300 + 100 + 20 + 580 = 1000
    {
      idx: 1, stepIdxs: [3], tsMs: BASE_NOW - 20 * MINUTE,
      input: 300, output: 100, thinking: 20, cacheRead: 580,
      useF17Fallback: true, model: '', label: 'Gemini Helium (High)', requestId: 'r-1', cascadeId: 'conv-decode',
    },
    // Other via f=3 totalOutOnly fallback: 400 + 100 + 0 + 500 = 1000
    {
      idx: 2, stepIdxs: [5], tsMs: BASE_NOW - 10 * MINUTE,
      input: 400, totalOutOnly: 100, cacheRead: 500,
      model: 'gemini-4-hydrogen-tiered-high', requestId: 'r-2', cascadeId: 'conv-decode',
    },
    // Older turn (3 days ago, Helium): 2000
    {
      idx: 3, stepIdxs: [7], tsMs: BASE_NOW - 3 * DAY,
      input: 500, output: 300, thinking: 200, cacheRead: 1000,
      model: 'gemini-4-helium', requestId: 'r-3', cascadeId: 'conv-decode',
    },
    // Out of 7d window (10 days ago): must be excluded!
    {
      idx: 4, stepIdxs: [9], tsMs: BASE_NOW - 10 * DAY,
      input: 99_999, output: 0, thinking: 0, cacheRead: 0,
      model: 'gemini-4-neon', requestId: 'r-4', cascadeId: 'conv-decode',
    },
  ]);

  const res = await readLocalTokenUsage({ agySessionDirs: [root], now: () => BASE_NOW, state: createAgyLiveScannerState() });
  const agy = res.antigravity;
  assert.equal(agy.available, true);
  assert.equal(agy.partial, false);
  assert.equal(agy.source, 'cockpit_agy_live_db');
  assert.equal(agy.todayTotalTokens, 3_000);
  assert.equal(agy.todayNeonTokens, 1_000);
  assert.equal(agy.todayHeliumTokens, 1_000);
  assert.equal(agy.todayOtherTokens, 1_000);
  // input denominator = (100+300+400) + (650+580+500) = 2530, cacheRead = 1730
  assert.equal(agy.todayInputTokens, 2_530);
  assert.equal(agy.todayCacheReadTokens, 1_730);
  assert.equal(agy.todayCacheHitRate, Math.round((1730 / 2530) * 1000) / 1000);
  assert.equal(agy.weekTotalTokens, 5_000);
  assert.equal(agy.weekNeonTokens, 1_000);
  assert.equal(agy.weekHeliumTokens, 3_000);
  assert.equal(agy.avgDailyTokens, Math.round(5_000 / 7));
});

test('incremental cursor avoids double counting, detects WAL changes, and self-heals on rebuild/truncation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-live-cursor-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const convDir = join(root, 'hash-inc', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, 'conv-inc.db');
  const state = createAgyLiveScannerState();

  // Initial scan with idx=0 (1000 neon)
  createConvDb(dbPath, [
    { idx: 0, stepIdxs: [1], tsMs: BASE_NOW - HOUR, input: 100, output: 100, cacheRead: 800, model: 'gemini-4-neon', requestId: 'req-0', cascadeId: 'conv-inc' },
  ], { wal: true });
  utimesSync(dbPath, new Date(BASE_NOW - 10 * MINUTE), new Date(BASE_NOW - 10 * MINUTE));

  const r1 = await readLocalTokenUsage({ agySessionDirs: [root], now: () => BASE_NOW, state });
  assert.equal(r1.antigravity.todayTotalTokens, 1_000);
  assert.equal(state.files.get(dbPath).lastIdx, 0);

  // Repeat scan unchanged -> still 1000 (no double counting)
  const r1Again = await readLocalTokenUsage({ agySessionDirs: [root], now: () => BASE_NOW, state });
  assert.equal(r1Again.antigravity.todayTotalTokens, 1_000);

  // Append idx=1 (500 helium) via WAL, and pin main DB mtime/size back so WAL triggers rescan.
  const prevMainStat = new DatabaseSync(dbPath, { readOnly: true });
  prevMainStat.close();
  appendTurns(dbPath, [
    { idx: 1, stepIdxs: [3], tsMs: BASE_NOW - 5 * MINUTE, input: 200, output: 100, cacheRead: 200, model: 'gemini-4-helium', requestId: 'req-1', cascadeId: 'conv-inc' },
  ], { wal: true });
  utimesSync(dbPath, new Date(BASE_NOW - 10 * MINUTE), new Date(BASE_NOW - 10 * MINUTE));
  if (!existsSync(`${dbPath}-wal`)) writeFileSync(`${dbPath}-wal`, Buffer.alloc(1));
  utimesSync(`${dbPath}-wal`, new Date(BASE_NOW), new Date(BASE_NOW));

  const r2 = await readLocalTokenUsage({ agySessionDirs: [root], now: () => BASE_NOW, state });
  assert.equal(r2.antigravity.todayTotalTokens, 1_500);
  assert.equal(r2.antigravity.todayNeonTokens, 1_000);
  assert.equal(r2.antigravity.todayHeliumTokens, 500);
  assert.equal(state.files.get(dbPath).lastIdx, 1);

  // Rebuild DB with fewer turns (maxIdx=0 < prev lastIdx=1) -> must reset cursor and drop stale idx=1!
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
  createConvDb(dbPath, [
    { idx: 0, stepIdxs: [1], tsMs: BASE_NOW - 2 * MINUTE, input: 700, output: 50, cacheRead: 0, model: 'gemini-4-neon', requestId: 'req-rebuilt-0', cascadeId: 'conv-inc' },
  ]);
  utimesSync(dbPath, new Date(BASE_NOW), new Date(BASE_NOW));

  const r3 = await readLocalTokenUsage({ agySessionDirs: [root], now: () => BASE_NOW, state });
  assert.equal(r3.antigravity.todayTotalTokens, 750);
  assert.equal(r3.antigravity.todayHeliumTokens, 0);
  assert.equal(state.files.get(dbPath).lastIdx, 0);
});

test('fuses live DB with Cockpit scan-cache-v6 per cascade_id with zero double counting', async (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'agy-live-fusion-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const cockpitDir = join(tmp, 'cockpit');
  const orcaCacheDir = join(cockpitDir, 'antigravity_token_usage', 'orca_cache');
  const agyRoot = join(tmp, 'agy-sessions');
  const convDir = join(agyRoot, 'hash-fuse', 'conversations');
  mkdirSync(orcaCacheDir, { recursive: true });
  mkdirSync(convDir, { recursive: true });

  // Stale overview JSON from earlier today
  writeFileSync(
    join(cockpitDir, 'antigravity_token_usage', 'account-overview-v1-today.json'),
    JSON.stringify({ day: localDateKey(BASE_NOW), kpi: { exact: { totalTokens: 1_000 } } }),
  );

  // scan-cache-v6 has TWO conversations:
  // - conv-shared: stale snapshot with 1000 neon
  // - conv-history-only: historical 2 days ago with 2500 helium
  const cacheDb = new DatabaseSync(join(orcaCacheDir, 'scan-cache-v6-fuse.sqlite'));
  cacheDb.exec('CREATE TABLE conversation (id TEXT PRIMARY KEY, payload TEXT);');
  const insCache = cacheDb.prepare('INSERT INTO conversation VALUES (?, ?)');
  insCache.run('conv-shared', JSON.stringify({
    strings: ['gemini-4-neon'],
    entry: { t: [[BASE_NOW - 2 * HOUR, 1, 0, 1, 0, 'h1', 'l1', 200, 100, 0, 700, 0]] },
  }));
  insCache.run('conv-history-only', JSON.stringify({
    strings: ['gemini-4-helium'],
    entry: { t: [[BASE_NOW - 2 * DAY, 1, 0, 1, 0, 'h2', 'l2', 500, 500, 0, 1500, 0]] },
  }));
  cacheDb.close();

  // Live DB has conv-shared with BOTH the original turn (1000) AND a new turn (800) = 1800 neon total.
  // With per-cascade_id fusion, conv-shared MUST be 1800 (NOT 1000 + 1800 = 2800!).
  createConvDb(join(convDir, 'conv-shared.db'), [
    { idx: 0, stepIdxs: [1], tsMs: BASE_NOW - 2 * HOUR, input: 200, output: 100, cacheRead: 700, model: 'gemini-4-neon', requestId: 'fs-0', cascadeId: 'conv-shared' },
    { idx: 1, stepIdxs: [3], tsMs: BASE_NOW - 5 * MINUTE, input: 300, output: 100, cacheRead: 400, model: 'gemini-4-neon', requestId: 'fs-1', cascadeId: 'conv-shared' },
  ]);

  const res = await readLocalTokenUsage({
    cockpitDir,
    agySessionDirs: [agyRoot],
    now: () => BASE_NOW,
    state: createAgyLiveScannerState(),
  });
  assert.equal(res.antigravity.source, 'cockpit_agy_live_db');
  assert.equal(res.antigravity.todayTotalTokens, 1_800);
  assert.equal(res.antigravity.todayNeonTokens, 1_800);
  assert.equal(res.antigravity.weekNeonTokens, 1_800);
  assert.equal(res.antigravity.weekHeliumTokens, 2_500);
  assert.equal(res.antigravity.weekTotalTokens, 4_300);

  // Graceful fallback when agySessionDirs does not exist -> Cockpit cache only
  const fallback = await readLocalTokenUsage({
    cockpitDir,
    agySessionDirs: [join(tmp, 'missing-agy-dir')],
    now: () => BASE_NOW,
    state: createAgyLiveScannerState(),
  });
  assert.equal(fallback.antigravity.source, 'cockpit_agy_usage');
  assert.equal(fallback.antigravity.todayTotalTokens, 1_000);
  assert.equal(fallback.antigravity.weekTotalTokens, 3_500);
});

test('fail-closed on corrupt protobuf blobs and corrupt DB files, plus midnight rollover resets today buckets', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-live-edge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const convDir = join(root, 'hash-edge', 'conversations');
  mkdirSync(convDir, { recursive: true });

  // DB with 1 valid turn and 1 corrupt protobuf blob
  createConvDb(join(convDir, 'conv-partial.db'), [
    { idx: 0, stepIdxs: [1], tsMs: BASE_NOW - 10 * MINUTE, input: 100, output: 50, cacheRead: 350, model: 'gemini-4-neon', requestId: 'ok-0', cascadeId: 'conv-partial' },
    { idx: 1, rawData: Buffer.from([0xff, 0xff, 0xff, 0x07, 0x01]) },
  ]);
  // Unreadable corrupt sqlite file
  writeFileSync(join(convDir, 'conv-broken.db'), 'not a sqlite db');

  const state = createAgyLiveScannerState();
  const r1 = await readLocalTokenUsage({ agySessionDirs: [root], now: () => BASE_NOW, state });
  assert.equal(r1.antigravity.available, true);
  assert.equal(r1.antigravity.partial, true);
  assert.equal(r1.antigravity.todayTotalTokens, 500);
  assert.equal(r1.antigravity.weekTotalTokens, 500);

  // Cross midnight -> today bucket becomes 0 while week bucket preserves yesterday's 500!
  const nextMorning = Date.parse('2027-01-01T00:05:00+08:00');
  const r2 = await readLocalTokenUsage({ agySessionDirs: [root], now: () => nextMorning, state });
  assert.equal(r2.antigravity.todayTotalTokens, 0);
  assert.equal(r2.antigravity.todayNeonTokens, 0);
  assert.equal(r2.antigravity.todayHeliumTokens, 0);
  assert.equal(r2.antigravity.todayOtherTokens, 0);
  assert.equal(r2.antigravity.todayCacheHitRate, null);
  assert.equal(r2.antigravity.weekTotalTokens, 500);
  assert.equal(r2.antigravity.weekNeonTokens, 500);
});

test('persistent usage worker thread retains incremental state and throttles background refreshes', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agy-live-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const convDir = join(root, 'hash-w', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, 'conv-w.db');

  createConvDb(dbPath, [
    { idx: 0, stepIdxs: [1], tsMs: BASE_NOW - 10 * MINUTE, input: 100, output: 100, cacheRead: 300, model: 'gemini-4-neon', requestId: 'w-0', cascadeId: 'conv-w' },
  ]);

  let clock = BASE_NOW;
  const reader = createLocalUsageReader({
    agySessionDirs: [root],
    now: () => clock,
    cacheTtlMs: AGY_USAGE_REFRESH_MS,
    useWorkerThread: true,
  });
  t.after(() => reader.dispose());

  const first = await reader.read();
  assert.equal(first.antigravity.source, 'cockpit_agy_live_db');
  assert.equal(first.antigravity.todayTotalTokens, 500);

  // Within 30s throttle window -> requestBackgroundRefresh returns false
  clock += 10_000;
  assert.equal(reader.requestBackgroundRefresh({ minIntervalMs: AGY_USAGE_MANUAL_THROTTLE_MS }), false);

  // Append a new turn and advance past 30s throttle -> background refresh picks it up via persistent worker!
  appendTurns(dbPath, [
    { idx: 1, stepIdxs: [3], tsMs: clock - 1_000, input: 200, output: 100, cacheRead: 200, model: 'gemini-4-helium', requestId: 'w-1', cascadeId: 'conv-w' },
  ]);
  utimesSync(dbPath, new Date(clock), new Date(clock));
  clock += 35_000;

  let refreshed = null;
  const donePromise = new Promise((resolve) => {
    const started = reader.requestBackgroundRefresh({
      minIntervalMs: AGY_USAGE_MANUAL_THROTTLE_MS,
      onComplete: (res) => { refreshed = res; resolve(res); },
    });
    assert.equal(started, true);
  });
  await donePromise;
  assert.equal(refreshed.antigravity.todayTotalTokens, 1_000);
  assert.equal(refreshed.antigravity.todayNeonTokens, 500);
  assert.equal(refreshed.antigravity.todayHeliumTokens, 500);
});

test('createWorker schedules 10-minute AGY usage refresh timer when policy engine is enabled and cleans it up on dispose', () => {
  const intervals = [];
  const cancelled = [];
  let nextTimerId = 100;
  const noop = () => {};
  const fakeOrca = {
    log: noop,
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    commands: { register: () => ({ dispose: noop }) },
    events: { on: () => ({ dispose: noop }) },
    panels: { handle: () => ({ dispose: noop }), post: noop },
  };
  const worker = createWorker(fakeOrca, {
    run: async () => ({ stdout: '{"accounts":[]}', stderr: '', code: 0 }),
    readCockpit: async () => ({ accounts: [] }),
    readCockpitCodex: async () => ({ accounts: [] }),
    enablePolicyEngine: true,
    enableControlServer: false,
    enableIqMonitor: false,
    enableQ1Monitor: false,
    cockpitUsageDir: null,
    agySessionDirs: [],
    schedule: (_fn, ms) => {
      const id = nextTimerId++;
      intervals.push({ id, ms });
      return id;
    },
    cancel: (id) => { cancelled.push(id); },
  });
  const usageTimer = intervals.find((item) => item.ms === AGY_USAGE_REFRESH_MS);
  assert.ok(usageTimer, 'expected a 10-minute usage refresh timer');
  assert.equal(AGY_USAGE_REFRESH_MS, 10 * 60 * 1000);
  worker.dispose();
  assert.ok(cancelled.includes(usageTimer.id), 'expected usage timer to be cancelled on dispose');
});

test('track C polish: numeric model_enum maps to other in byModel and cold worker scan does not abort at 8s', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'usage-enum-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const convDir = join(dir, 'sessEnum', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const db = new DatabaseSync(join(convDir, 'enum-1.db'));
  db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);');
  db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)').run(1, buildStepMetadata(BASE_NOW - 2 * MINUTE));
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, buildGenMetadata({ stepIdxs: [1], input: 400, output: 100, model: '1535', requestId: 'num-1' }));
  db.close();

  const res = await readLocalTokenUsage({ agySessionDirs: [dir], now: () => BASE_NOW });
  assert.equal(res.antigravity.available, true);
  assert.equal('1535' in res.antigravity.byModel, false);
  assert.equal(res.antigravity.byModel.other.tokens, 500);
  assert.equal(res.antigravity.todayOtherTokens, 500);
});
