import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findLatestLmfpdPackageDir, loadLmfpdExports, runBoundedSamples } from './src/providers/codex/lmfpd-batch-runner.mjs';
import { defaultRunLmfpdBatch, formatExecFileError, resolveJsRuntime, resolveNpmInstallSpec } from './src/providers/codex/q1-monitor.mjs';
import {
  classifyLmfpdSample,
  createQ1Monitor,
  createQ1Proxy,
  DEFAULT_Q1_UPSTREAM_URL,
  evaluateQ1Round,
  matchesBlockedModel,
  readQ1ApiKey,
  readQ1ProviderRoutingStatus,
} from './src/worker.mjs';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function makeMemoryStorage(initial = null) {
  const map = new Map(initial ? Object.entries(initial) : []);
  return {
    map,
    async get(k) { return map.get(k); },
    async set(k, v) { map.set(k, v); },
  };
}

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

test('matchesBlockedModel supports wildcards and regex patterns', () => {
  assert.equal(matchesBlockedModel('gpt-6.3-astra', ['gpt-*']), true);
  assert.equal(matchesBlockedModel('GPT-5.6-luna', ['gpt-*']), true);
  assert.equal(matchesBlockedModel('deepseek/deepseek-flash', ['gpt-*']), false);
  assert.equal(matchesBlockedModel('o4-mini', ['gpt-*', '/^o\\d/i']), true);
});

test('createQ1Proxy passes through when healthy, blocks gpt-* with 503 when tripped, and forwards non-gpt models with SSE', async (t) => {
  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      upstreamHits.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write('event: chunk\ndata: {"ok":true}\n\n');
      res.end('event: done\ndata: [DONE]\n\n');
    });
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamPort = upstream.address().port;

  const logs = [];
  const proxy = createQ1Proxy({
    preferredPort: 0,
    upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    blockedModelPatterns: ['gpt-*'],
    log: (msg) => logs.push(msg),
  });
  const started = await proxy.start();
  t.after(() => proxy.stop());

  // 1. Normal mode forwards gpt-6.3-astra with SSE and Authorization header intact (never logged).
  const res1 = await fetch(`${started.localBaseUrl}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-bearer-token' },
    body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi' }),
  });
  assert.equal(res1.status, 200);
  assert.match(await res1.text(), /event: done/);
  assert.equal(upstreamHits.length, 1);
  assert.equal(upstreamHits[0].url, '/v1/responses');
  assert.equal(upstreamHits[0].auth, 'Bearer secret-bearer-token');

  // 2. Tripped mode blocks gpt-6.3-astra with 503 OpenAI-compatible JSON and NEVER hits upstream!
  proxy.setGptBlocked(true);
  const res2 = await fetch(`${started.localBaseUrl}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-bearer-token' },
    body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi' }),
  });
  assert.equal(res2.status, 503);
  const errJson = await res2.json();
  assert.equal(errJson.error.code, 'q1_iq_degraded_blocked');
  assert.equal(errJson.error.type, 'service_unavailable');
  assert.equal(upstreamHits.length, 1);

  // 3. Tripped mode STILL forwards deepseek/deepseek-flash transparently!
  const res3 = await fetch(`${started.localBaseUrl}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret-bearer-token' },
    body: JSON.stringify({ model: 'deepseek/deepseek-flash', input: 'hi' }),
  });
  assert.equal(res3.status, 200);
  assert.match(await res3.text(), /\[DONE\]/);
  assert.equal(upstreamHits.length, 2);

  // 4. /health reflects accurate counters and never leaks secrets.
  const health = await (await fetch(`http://127.0.0.1:${started.port}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.running, true);
  assert.equal(health.gptBlocked, true);
  assert.equal(health.blockedCount, 1);
  assert.equal(health.passedCount, 2);
  assert.doesNotMatch(JSON.stringify(logs) + JSON.stringify(health), /secret-bearer-token/);
});

test('classifyLmfpdSample and evaluateQ1Round handle pass, degraded, not_model, and errors cleanly', () => {
  assert.equal(classifyLmfpdSample({ prediction: 'gpt-6.3-astra' }, 'gpt-6.3-astra'), 'pass');
  assert.equal(classifyLmfpdSample({ prediction: 'gpt-5.6-luna' }, 'gpt-6.3-astra'), 'degraded');
  assert.equal(classifyLmfpdSample({ prediction: 'gpt-6.3-astra', reason: 'not_model' }, 'gpt-6.3-astra'), 'degraded');
  assert.equal(classifyLmfpdSample({ prediction: null, error: 'HTTP 502' }, 'gpt-6.3-astra'), 'error');

  const round = evaluateQ1Round([
    { prediction: 'gpt-6.3-astra', firstByteMs: 2000 },
    { prediction: 'gpt-6.3-astra', firstByteMs: 3000 },
    { prediction: 'gpt-5.6-luna', firstByteMs: 4000 },
    { prediction: null, error: 'timeout' },
  ], 'gpt-6.3-astra');
  assert.equal(round.validCount, 3);
  assert.equal(round.passCount, 2);
  assert.equal(round.degradedCount, 1);
  assert.equal(round.errorCount, 1);
  assert.equal(round.inconclusive, false);
  assert.deepEqual(round.degradedModels, ['gpt-5.6-luna']);
  assert.equal(round.avgTtftMs, 3000);
});

test('q1Monitor state machine: 2x5 pass, near-miss round 3 no block, confirmed round 3 block, 2-3h retry & recovery', async (t) => {
  let clock = NOW;
  let blockedState = false;
  const storage = makeMemoryStorage();
  storage.map.set('codex-q1-state', { status: 'healthy', config: { upstreamBaseUrl: 'https://api.example.com/v1' } });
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
    proxy: {
      setGptBlocked: (v) => { blockedState = Boolean(v); },
      setConfig: () => {},
      status: () => ({ running: true, port: 28473, localBaseUrl: 'http://127.0.0.1:28473/v1', gptBlocked: blockedState, blockedCount: 0, passedCount: 0 }),
    },
    resolveApiKey: () => 'super-secret-q1-key',
    now: () => clock,
    random: () => 0, // min of range: 30m healthy, 120m blocked
    runBatch: async () => roundQueue.shift() || passRound(),
    onLog: (e) => logs.push(e),
    notify: (title, body) => notifs.push({ title, body }),
  });
  t.after(() => monitor.dispose());

  // 1. Initial tick schedules random 30-60m delay.
  assert.equal((await monitor.runTick()).reason, 'scheduled_initial');

  // 2. Normal 2x5 all pass -> stays healthy.
  clock += 30 * MIN;
  roundQueue.push(passRound(), passRound());
  const rPass = await monitor.runTick();
  assert.equal(rPass.outcome, 'pass');
  assert.equal(blockedState, false);

  // 3. All-error rounds -> inconclusive, no false block!
  clock += 30 * MIN;
  roundQueue.push(errRound(), errRound());
  const rInc = await monitor.runTick();
  assert.equal(rInc.outcome, 'inconclusive');
  assert.equal(blockedState, false);

  // 4. Round 1/2 has 1 degraded -> immediately triggers Round 3; Round 3 is all pass -> near_miss, NO block!
  clock += 30 * MIN;
  roundQueue.push(passRound(), degradedRound(), passRound());
  const rNear = await monitor.runTick();
  assert.equal(rNear.outcome, 'near_miss');
  assert.equal(blockedState, false);
  assert.ok(logs.some((l) => l.kind === 'near_miss'));

  // 5. Round 1/2 has 1 degraded -> Round 3 has 1 degraded -> BLOCKED immediately + 120m retry!
  clock += 30 * MIN;
  roundQueue.push(degradedRound(), passRound(), degradedRound());
  const rBlock = await monitor.runTick();
  assert.equal(rBlock.outcome, 'blocked');
  assert.equal(blockedState, true);
  assert.equal(monitor.snapshot().status, 'blocked');
  assert.equal(monitor.snapshot().nextCheckAt, clock + 120 * MIN);
  assert.equal(notifs.length, 1);

  // 6. Not due before 120m.
  clock += 60 * MIN;
  assert.equal((await monitor.runTick()).reason, 'not_due');

  // 7. At 120m, 2 rounds still have degraded -> remains blocked, extends 120m.
  clock += 60 * MIN;
  roundQueue.push(passRound(), degradedRound());
  const rStill = await monitor.runTick();
  assert.equal(rStill.outcome, 'still_blocked');
  assert.equal(blockedState, true);

  // 8. At next 120m, 2 rounds all pass -> automatically recovers!
  clock += 120 * MIN;
  roundQueue.push(passRound(), passRound());
  const rRec = await monitor.runTick();
  assert.equal(rRec.outcome, 'recover');
  assert.equal(blockedState, false);
  assert.equal(monitor.snapshot().status, 'healthy');
  assert.equal(notifs.length, 2);

  // 9. Manual setBlocked & testNow work cleanly and never leak the API key.
  await monitor.setBlocked(true);
  assert.equal(blockedState, true);
  roundQueue.push(passRound(), passRound());
  const rManual = await monitor.testNow();
  assert.equal(rManual.success, true);
  assert.equal(rManual.outcome, 'recover');
  assert.equal(blockedState, false);

  assert.doesNotMatch(JSON.stringify([...storage.map.entries()]), /super-secret-q1-key/);
  assert.doesNotMatch(JSON.stringify(logs), /super-secret-q1-key/);
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('R2 [P0-1/P0-2/P0-3]: warmup uses --help, loadLmfpdExports skips fpd.js & unrelated chunks, and decision=not_model flags degraded', async (t) => {
  // P0-1: strict check that warmup uses --help rather than --version.
  const q1Src = readFileSync(new URL('./src/providers/codex/q1-monitor.mjs', import.meta.url), 'utf8');
  assert.match(q1Src, /'lmfpd@latest',\s*'--help'/);
  assert.doesNotMatch(q1Src, /'lmfpd@latest',\s*'--version'/);

  // P0-2: loadLmfpdExports must never import fpd.js, worker scripts, or chunks lacking required exports.
  const dir = mkdtempSync(join(tmpdir(), 'lmfpd-loader-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const cliSentinel = join(dir, 'fpd-js-executed.txt');
  const unrelatedSentinel = join(dir, 'unrelated-executed.txt');

  writeFileSync(
    join(binDir, 'fpd.js'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(cliSentinel)}, 'BOOM');\nexport function runDetection() {}\n`,
    'utf8',
  );
  writeFileSync(
    join(binDir, 'detect-worker.js'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(unrelatedSentinel)}, 'BOOM');\n`,
    'utf8',
  );
  writeFileSync(
    join(binDir, 'fpd-noise123.js'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(unrelatedSentinel)}, 'BOOM');\n// runDetection mentioned in comment only\nexport const helper = () => 1;\n`,
    'utf8',
  );
  writeFileSync(
    join(binDir, 'fpd-aaa111.js'),
    'export function runDetection() { return 1; }\nexport async function readDetector() { return 2; }\nexport function serializeResult() { return "{}"; }\n',
    'utf8',
  );
  writeFileSync(
    join(binDir, 'fpd-bbb222.js'),
    'const po = () => ({}); const ssd = () => true; export{po as parseOptions,ssd as supportsSharedDetector};\n',
    'utf8',
  );

  const loaded = await loadLmfpdExports(dir);
  assert.equal(existsSync(cliSentinel), false, 'fpd.js must never be imported');
  assert.equal(existsSync(unrelatedSentinel), false, 'unrelated chunks must never be imported');
  assert.equal(typeof loaded.runDetection, 'function');
  assert.equal(typeof loaded.readDetector, 'function');
  assert.equal(typeof loaded.serializeResult, 'function');
  assert.equal(typeof loaded.parseOptions, 'function');
  assert.equal(typeof loaded.supportsSharedDetector, 'function');

  // P0-3: decision === 'not_model' with null prediction & Chinese reason must classify as degraded.
  assert.equal(
    classifyLmfpdSample({ prediction: null, decision: 'not_model', reason: '数字过于规律' }, 'gpt-6.3-astra'),
    'degraded',
  );
  const round = evaluateQ1Round([
    { prediction: null, decision: 'not_model', reason: '数字过于规律', firstByteMs: 1800 },
    { prediction: 'gpt-6.3-astra', decision: 'partial', reason: 'ok', firstByteMs: 2200 },
  ], 'gpt-6.3-astra');
  assert.equal(round.degradedCount, 1);
  assert.equal(round.passCount, 1);
  assert.equal(round.errorCount, 0);
  assert.deepEqual(round.degradedModels, ['not_model']);
});

test('R2 [P1-3]: q1Monitor.setConfig({ proxyPort }) hot-restarts real loopback proxy and rolls back on occupied port', async (t) => {
  const port1 = await getFreePort();
  const port2 = await getFreePort();
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => blocker.close(resolve)));
  const occupiedPort = blocker.address().port;

  const proxy = createQ1Proxy({ preferredPort: port1 });
  const started = await proxy.start({ port: port1, allowFallbackPort: false });
  t.after(() => proxy.stop());
  assert.equal(started.port, port1);

  const storage = makeMemoryStorage({
    'codex-q1-state': { status: 'healthy', config: { proxyPort: port1 } },
  });
  const monitor = createQ1Monitor({
    storage,
    proxy,
    resolveApiKey: () => 'unused',
    runBatch: async () => [],
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  // Switch port1 -> port2 cleanly.
  const okRes = await monitor.setConfig({ proxyPort: port2 });
  assert.equal(okRes.success, true);
  assert.equal(proxy.status().port, port2);
  const h2 = await (await fetch(`http://127.0.0.1:${port2}/health`, { headers: { Connection: 'close' } })).json();
  assert.equal(h2.ok, true);
  assert.equal(h2.port, port2);
  await assert.rejects(() => fetch(`http://127.0.0.1:${port1}/health`, { headers: { Connection: 'close' } }));

  // Switch port2 -> occupiedPort fails and rolls back to port2!
  const failRes = await monitor.setConfig({ proxyPort: occupiedPort });
  assert.equal(failRes.success, false);
  assert.equal(failRes.config.proxyPort, port2);
  assert.equal(proxy.status().port, port2);
  const hRollback = await (await fetch(`http://127.0.0.1:${port2}/health`, { headers: { Connection: 'close' } })).json();
  assert.equal(hRollback.ok, true);
});

test('readQ1ProviderRoutingStatus detects local proxy link read-only with zero secret leakage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'q1-routing-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const providersPath = join(dir, 'codex_model_providers.json');

  // Missing file -> not found, not linked.
  assert.deepEqual(
    readQ1ProviderRoutingStatus(join(dir, 'missing.json'), 'http://127.0.0.1:28473/v1'),
    { found: false, linked: false, currentBaseUrl: null },
  );

  // Deleted q1 is ignored; active q1 with trailing slash + localhost matches 127.0.0.1.
  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', deletedAt: 12345, baseUrl: 'https://old.example/v1', apiKey: 'DELETED-SECRET-999' },
    { name: 'Q1', baseUrl: 'http://localhost:28473/v1/', apiKey: 'TOP-SECRET-KEY-123', apiKeys: [{ apiKey: 'TOP-SECRET-KEY-456' }] },
  ]), 'utf8');
  const linked = readQ1ProviderRoutingStatus(providersPath, 'http://127.0.0.1:28473/v1');
  assert.deepEqual(linked, { found: true, linked: true, currentBaseUrl: 'http://localhost:28473/v1/' });
  assert.doesNotMatch(JSON.stringify(linked), /SECRET/);

  // Wrong port or missing /v1 -> found: true, linked: false.
  assert.equal(readQ1ProviderRoutingStatus(providersPath, 'http://127.0.0.1:28474/v1').linked, false);
  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', baseUrl: 'https://api.example.com/v1', apiKeys: [{ apiKey: 'UPSTREAM-SECRET-789' }] },
  ]), 'utf8');
  const unlinked = readQ1ProviderRoutingStatus(providersPath, 'http://127.0.0.1:28473/v1');
  assert.deepEqual(unlinked, { found: true, linked: false, currentBaseUrl: 'https://api.example.com/v1' });
  assert.doesNotMatch(JSON.stringify(unlinked), /SECRET/);

  // q1Monitor.snapshot() exposes routingStatus live without leaking secrets or persisting it.
  const storage = makeMemoryStorage();
  const monitor = createQ1Monitor({
    storage,
    providersPath,
    proxy: {
      setGptBlocked: () => {},
      setConfig: () => {},
      status: () => ({ running: true, port: 28473, localBaseUrl: 'http://127.0.0.1:28473/v1', gptBlocked: false, blockedCount: 0, passedCount: 0 }),
    },
    resolveApiKey: () => 'unused',
    runBatch: async () => [],
  });
  t.after(() => monitor.dispose());
  await monitor.ready;
  const snap1 = monitor.snapshot();
  assert.deepEqual(snap1.routingStatus, { found: true, linked: false, currentBaseUrl: 'https://api.example.com/v1' });
  assert.equal(snap1.config.upstreamBaseUrl, 'https://api.example.com/v1');
  assert.doesNotMatch(JSON.stringify(snap1), /SECRET/);

  writeFileSync(providersPath, JSON.stringify([
    { name: 'q1', baseUrl: 'http://127.0.0.1:28473/v1', apiKeys: [{ apiKey: 'UPSTREAM-SECRET-789' }] },
  ]), 'utf8');
  const snap2 = monitor.snapshot();
  assert.deepEqual(snap2.routingStatus, { found: true, linked: true, currentBaseUrl: 'http://127.0.0.1:28473/v1' });
  assert.doesNotMatch(JSON.stringify([...storage.map.entries()]), /routingStatus|SECRET/);
});

test('empty default upstream returns 503/missing_upstream, hot-updates via setConfig, and auto-prefills only when unconfigured', async (t) => {
  assert.equal(DEFAULT_Q1_UPSTREAM_URL, '');

  const upstreamHits = [];
  const upstream = http.createServer((req, res) => {
    upstreamHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));
  const upstreamBaseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;

  const dir = mkdtempSync(join(tmpdir(), 'q1-empty-upstream-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missingProviders = join(dir, 'missing.json');
  const nonLoopbackProviders = join(dir, 'providers.json');
  const loopbackProviders = join(dir, 'loopback-providers.json');
  writeFileSync(nonLoopbackProviders, JSON.stringify([
    { name: 'q1', baseUrl: 'https://api.example.com/v1', apiKeys: [{ apiKey: 'SECRET' }] },
  ]), 'utf8');
  writeFileSync(loopbackProviders, JSON.stringify([
    { name: 'q1', baseUrl: 'http://127.0.0.1:28473/v1', apiKeys: [{ apiKey: 'SECRET' }] },
  ]), 'utf8');

  const proxy = createQ1Proxy({ preferredPort: 0 });
  const started = await proxy.start();
  t.after(() => proxy.stop());
  assert.equal(started.upstreamBaseUrl, null);

  // 1. Empty upstream returns 503 q1_upstream_not_configured without crashing.
  const res503 = await fetch(`${started.localBaseUrl}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-flash' }),
  });
  assert.equal(res503.status, 503);
  const err503 = await res503.json();
  assert.equal(err503.error.code, 'q1_upstream_not_configured');
  assert.equal(upstreamHits.length, 0);

  // 2. Monitor with no upstream skips runCheck / runTick safely without invoking runBatch or blocking.
  let batchCalls = 0;
  const monEmpty = createQ1Monitor({
    storage: makeMemoryStorage({ 'codex-q1-state': { config: { proxyPort: started.port } } }),
    proxy,
    providersPath: missingProviders,
    resolveApiKey: () => 'unused',
    runBatch: async () => { batchCalls += 1; return []; },
  });
  t.after(() => monEmpty.dispose());
  await monEmpty.ready;
  const checkSkip = await monEmpty.runCheck({ manual: true });
  assert.equal(checkSkip.ok, false);
  assert.equal(checkSkip.skipped, 'missing_upstream');
  assert.equal((await monEmpty.runTick()).skipped, 'missing_upstream');
  assert.equal(monEmpty.snapshot().gptBlocked, false);
  assert.equal(batchCalls, 0);

  // 3. Hot-update upstreamBaseUrl via setConfig forwards immediately on the same port; clearing returns to 503.
  const setOk = await monEmpty.setConfig({ upstreamBaseUrl });
  assert.equal(setOk.success, true);
  assert.equal(monEmpty.snapshot().config.upstreamBaseUrl, upstreamBaseUrl);
  assert.equal(proxy.status().port, started.port);
  assert.equal(proxy.status().upstreamBaseUrl, upstreamBaseUrl);
  const res200 = await fetch(`${started.localBaseUrl}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-flash' }),
  });
  assert.equal(res200.status, 200);
  assert.equal(upstreamHits.length, 1);

  await monEmpty.setConfig({ upstreamBaseUrl: '' });
  assert.equal(proxy.status().upstreamBaseUrl, null);
  assert.equal(monEmpty.snapshot().config.upstreamBaseUrl, '');
  const resCleared = await fetch(`${started.localBaseUrl}/responses`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek/deepseek-flash' }),
  });
  assert.equal(resCleared.status, 503);
  assert.equal((await resCleared.json()).error.code, 'q1_upstream_not_configured');

  // 4. Auto-prefill when unconfigured + non-loopback q1 exists; ignore loopback; preserve saved config.
  const proxyPrefill = createQ1Proxy({ preferredPort: 0 });
  const monPrefill = createQ1Monitor({
    storage: makeMemoryStorage(),
    proxy: proxyPrefill,
    providersPath: nonLoopbackProviders,
    resolveApiKey: () => 'unused',
    runBatch: async () => [],
  });
  t.after(() => monPrefill.dispose());
  await monPrefill.ready;
  assert.equal(monPrefill.snapshot().config.upstreamBaseUrl, 'https://api.example.com/v1');
  assert.equal(proxyPrefill.status().upstreamBaseUrl, 'https://api.example.com/v1');

  const monLoopback = createQ1Monitor({
    storage: makeMemoryStorage(),
    proxy: createQ1Proxy({ preferredPort: 0 }),
    providersPath: loopbackProviders,
    resolveApiKey: () => 'unused',
    runBatch: async () => [],
  });
  t.after(() => monLoopback.dispose());
  await monLoopback.ready;
  assert.equal(monLoopback.snapshot().config.upstreamBaseUrl, '');

  const monSaved = createQ1Monitor({
    storage: makeMemoryStorage({ 'codex-q1-state': { config: { upstreamBaseUrl: 'https://saved.example.com/v1' } } }),
    proxy: createQ1Proxy({ preferredPort: 0 }),
    providersPath: nonLoopbackProviders,
    resolveApiKey: () => 'unused',
    runBatch: async () => [],
  });
  t.after(() => monSaved.dispose());
  await monSaved.ready;
  assert.equal(monSaved.snapshot().config.upstreamBaseUrl, 'https://saved.example.com/v1');
});

test('lmfpd runner is pure Node (zero Bun. API), prefers orca-rotator-lmfpd cache, and resolves npm-cli/npm/bunx cleanly', (t) => {
  const runnerSrc = readFileSync(new URL('./src/providers/codex/lmfpd-batch-runner.mjs', import.meta.url), 'utf8');
  assert.equal(/\bBun\./.test(runnerSrc), false, 'lmfpd-batch-runner.mjs must not depend on Bun.* APIs');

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
  const explicitDir = makePkg('explicit');
  assert.equal(findLatestLmfpdPackageDir(explicitDir, { cacheRoot }), explicitDir);

  // resolveNpmInstallSpec priority: npm-cli.js -> npm -> bunx -> null
  const specCli = resolveNpmInstallSpec({
    platform: 'win32',
    execPath: 'C:\\Orca\\node.exe',
    env: {},
    cacheDir: 'C:\\Temp\\lmfpd',
    exists: (p) => p === 'C:\\Orca\\node_modules\\npm\\bin\\npm-cli.js' || p === 'C:\\Orca\\node.exe',
  });
  assert.equal(specCli?.kind, 'npm-cli');
  assert.equal(specCli?.cmd, 'C:\\Orca\\node.exe');
  assert.equal(specCli?.args[0], 'C:\\Orca\\node_modules\\npm\\bin\\npm-cli.js');
  assert.ok(specCli?.args.includes('lmfpd@latest'));

  // Regression: orca-runtime.exe must NEVER be used as the JS runtime for npm-cli.js or runner!
  const orcaExec = 'C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\resources\\runtime\\bun-aot\\orca-runtime.exe';
  const specFromOrca = resolveNpmInstallSpec({
    platform: 'win32',
    execPath: orcaExec,
    env: {},
    cacheDir: 'C:\\Temp\\lmfpd',
    exists: (p) => p === 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js' || p === 'C:\\Program Files\\nodejs\\node.exe' || p === orcaExec,
  });
  assert.equal(specFromOrca?.kind, 'npm-cli');
  assert.equal(specFromOrca?.cmd, 'C:\\Program Files\\nodejs\\node.exe');
  assert.notEqual(specFromOrca?.cmd, orcaExec);
  assert.equal(specFromOrca?.args[0], 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js');

  const specNoNodeFallback = resolveNpmInstallSpec({
    platform: 'win32',
    execPath: orcaExec,
    env: { USERPROFILE: 'C:\\Users\\alice' },
    cacheDir: 'C:\\Temp\\lmfpd',
    exists: (p) => p === 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js' || p === 'C:\\Program Files\\nodejs\\npm.cmd' || p === orcaExec,
  });
  assert.equal(specNoNodeFallback?.kind, 'npm');
  assert.notEqual(specNoNodeFallback?.cmd, orcaExec);
  assert.deepEqual(specNoNodeFallback?.args.slice(0, 4), ['/d', '/s', '/c', 'C:\\Program Files\\nodejs\\npm.cmd']);

  const specNoNodeBunx = resolveNpmInstallSpec({
    platform: 'win32',
    execPath: orcaExec,
    env: { USERPROFILE: 'C:\\Users\\alice' },
    cacheDir: 'C:\\Temp\\lmfpd',
    exists: (p) => p === 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js' || p === 'C:\\Users\\alice\\.bun\\bin\\bunx.exe' || p === orcaExec,
  });
  assert.equal(specNoNodeBunx?.kind, 'bunx');
  assert.equal(specNoNodeBunx?.cmd, 'C:\\Users\\alice\\.bun\\bin\\bunx.exe');

  // resolveJsRuntime rejects non-script hosts and resolves real node -> bun fallback
  for (const hostExec of [
    orcaExec,
    'C:\\Users\\demo\\AppData\\Local\\Programs\\orca\\orca.exe',
    'C:\\Users\\demo\\AppData\\Local\\Programs\\app\\electron.exe',
  ]) {
    assert.equal(resolveJsRuntime({ platform: 'win32', execPath: hostExec, env: {}, exists: (p) => p === hostExec }), null);
  }
  assert.deepEqual(
    resolveJsRuntime({
      platform: 'win32',
      execPath: orcaExec,
      env: { PATH: 'C:\\CustomNode' },
      preferDirs: ['D:\\PreferredNode'],
      exists: (p) => p === 'D:\\PreferredNode\\node.exe' || p === 'C:\\CustomNode\\node.exe' || p === orcaExec,
    }),
    { kind: 'node', cmd: 'D:\\PreferredNode\\node.exe' },
  );
  assert.deepEqual(
    resolveJsRuntime({
      platform: 'win32',
      execPath: orcaExec,
      env: { PATH: 'C:\\CustomNode' },
      exists: (p) => p === 'C:\\CustomNode\\node.exe' || p === orcaExec,
    }),
    { kind: 'node', cmd: 'C:\\CustomNode\\node.exe' },
  );
  assert.deepEqual(
    resolveJsRuntime({
      platform: 'win32',
      execPath: orcaExec,
      env: { USERPROFILE: 'C:\\Users\\alice' },
      exists: (p) => p === 'C:\\Users\\alice\\.bun\\bin\\bun.exe' || p === orcaExec,
    }),
    { kind: 'bun', cmd: 'C:\\Users\\alice\\.bun\\bin\\bun.exe' },
  );

  const specNpm = resolveNpmInstallSpec({
    platform: 'win32',
    execPath: 'C:\\Orca\\node.exe',
    env: { PATH: 'C:\\Tools\\nodejs', ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
    cacheDir: 'C:\\Temp\\lmfpd',
    exists: (p) => p === 'C:\\Tools\\nodejs\\npm.cmd',
  });
  assert.equal(specNpm?.kind, 'npm');
  assert.equal(specNpm?.cmd, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(specNpm?.args.slice(0, 4), ['/d', '/s', '/c', 'C:\\Tools\\nodejs\\npm.cmd']);

  const specBunx = resolveNpmInstallSpec({
    platform: 'win32',
    execPath: 'C:\\Orca\\node.exe',
    env: { USERPROFILE: 'C:\\Users\\alice' },
    cacheDir: 'C:\\Temp\\lmfpd',
    exists: (p) => p === 'C:\\Users\\alice\\.bun\\bin\\bunx.exe',
  });
  assert.equal(specBunx?.kind, 'bunx');
  assert.equal(specBunx?.cmd, 'C:\\Users\\alice\\.bun\\bin\\bunx.exe');
  assert.deepEqual(specBunx?.args, ['lmfpd@latest', '--help']);

  assert.equal(resolveNpmInstallSpec({
    platform: 'win32',
    execPath: 'C:\\Orca\\node.exe',
    env: {},
    exists: () => false,
  }), null);
});

test('track A q1: formatExecFileError preserves killed/signal/code and tail lines within 400 chars', () => {
  const longCmd = `Command failed: node ${'x'.repeat(500)}/lmfpd-batch-runner.mjs`;
  const timeoutErr = Object.assign(new Error(longCmd), { killed: true, signal: 'SIGTERM', code: null });
  const msgTimeout = formatExecFileError(timeoutErr, '', '');
  assert.ok(msgTimeout.length <= 400, `expected <= 400 chars, got ${msgTimeout.length}`);
  assert.match(msgTimeout, /killed=true/);
  assert.match(msgTimeout, /signal=SIGTERM/);
  assert.match(msgTimeout, /lmfpd-batch-runner\.mjs$/);

  const errWithStreams = Object.assign(new Error(longCmd), { code: 1 });
  const msgStreams = formatExecFileError(
    errWithStreams,
    'line1\n{"ok":false,"error":"upstream_502"}',
    'noise\nfatal: connection reset by peer',
  );
  assert.ok(msgStreams.length <= 400);
  assert.match(msgStreams, /code=1/);
  assert.match(msgStreams, /fatal: connection reset by peer/);
  assert.match(msgStreams, /upstream_502/);
  assert.doesNotMatch(msgStreams, /Command failed:/);
});

test('track A q1: runBoundedSamples enforces concurrency cap and isolates single-sample timeout', async () => {
  let active = 0;
  let maxActive = 0;
  const startedAt = Date.now();
  const results = await runBoundedSamples(
    6,
    async (signal, idx) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (idx === 1) {
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason || new Error('aborted')), { once: true });
          });
        }
        await new Promise((r) => setTimeout(r, 15));
        return { prediction: 'gpt-6.3-astra', decision: 'match', reason: 'ok', error: null, firstByteMs: 15, throughput: 10, responseModel: 'gpt-6.3-astra' };
      } finally {
        active -= 1;
      }
    },
    { concurrency: 3, sampleTimeoutMs: 120 },
  );
  assert.equal(results.length, 6);
  assert.ok(maxActive <= 3, `expected max concurrency <= 3, got ${maxActive}`);
  assert.equal(results[1].prediction, null);
  assert.match(results[1].error, /sample_timeout_120ms/);
  for (const idx of [0, 2, 3, 4, 5]) {
    assert.equal(results[idx].prediction, 'gpt-6.3-astra');
  }
  assert.ok(Date.now() - startedAt < 2000, 'single timed-out sample must not stall whole batch');
});

test('track A q1: defaultRunLmfpdBatch retries once on subprocess failure and surfaces real tail error', async () => {
  let calls = 0;
  const sleeps = [];
  const resOk = await defaultRunLmfpdBatch({
    endpoint: 'https://api.example.com/v1',
    model: 'gpt-6.3-astra',
    samples: 2,
    apiKey: 'secret-token-xyz',
    pkgDirOverride: 'C:\\fake-pkg',
    runtimeOverride: { kind: 'node', cmd: 'node' },
    retryDelayMs: 3_000,
    sleepFn: async (ms) => { sleeps.push(ms); },
    execFileFn: (_cmd, _args, opts, cb) => {
      calls += 1;
      assert.equal(opts.env.LMFPD_CONCURRENCY, '3');
      assert.equal(opts.env.LMFPD_SAMPLE_TIMEOUT_MS, '45000');
      if (calls === 1) {
        cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', 'transient timeout');
        return;
      }
      cb(null, JSON.stringify({ ok: true, results: [{ prediction: 'gpt-6.3-astra' }, { prediction: 'gpt-6.3-astra' }] }), '');
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [3_000]);
  assert.equal(resOk.length, 2);

  let failCalls = 0;
  await assert.rejects(
    () => defaultRunLmfpdBatch({
      endpoint: 'https://api.example.com/v1',
      model: 'gpt-6.3-astra',
      samples: 2,
      apiKey: 'secret-token-xyz',
      pkgDirOverride: 'C:\\fake-pkg',
      runtimeOverride: { kind: 'node', cmd: 'node' },
      retryDelayMs: 10,
      sleepFn: async () => {},
      execFileFn: (_cmd, _args, _opts, cb) => {
        failCalls += 1;
        cb(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM' }), '', 'upstream secret-token-xyz hung');
      },
    }),
    (err) => {
      assert.equal(failCalls, 2);
      assert.match(err.message, /killed=true/);
      assert.match(err.message, /signal=SIGTERM/);
      assert.match(err.message, /\[redacted\]/);
      assert.doesNotMatch(err.message, /secret-token-xyz/);
      return true;
    },
  );
});

test('track A q1: batch_error shortens nextCheckAt to 10-15 minutes without false blocking', async (t) => {
  let clock = NOW;
  let blockedState = false;
  const logs = [];
  const storage = makeMemoryStorage({
    'codex-q1-state': { status: 'healthy', config: { upstreamBaseUrl: 'https://api.example.com/v1' } },
  });
  const monitor = createQ1Monitor({
    storage,
    proxy: {
      setGptBlocked: (v) => { blockedState = Boolean(v); },
      setConfig: () => {},
      status: () => ({ running: true, port: 28473, localBaseUrl: 'http://127.0.0.1:28473/v1', gptBlocked: blockedState, blockedCount: 0, passedCount: 0 }),
    },
    resolveApiKey: () => 'unused-key',
    now: () => clock,
    random: () => 0.5, // midpoint of [10, 15] -> 12.5m
    runBatch: async () => { throw new Error('lmfpd 批测执行失败：[killed=true, signal=SIGTERM] boom'); },
    onLog: (e) => logs.push(e),
  });
  t.after(() => monitor.dispose());
  await monitor.ready;

  const res = await monitor.runCheck({ manual: true });
  assert.equal(res.reason, 'batch_error');
  assert.equal(blockedState, false);
  const deltaMin = (monitor.snapshot().nextCheckAt - clock) / MIN;
  assert.ok(deltaMin >= 10 && deltaMin <= 15, `expected retry window in [10, 15]m, got ${deltaMin}`);
  assert.ok(logs.some((l) => l.message.includes('q1 测智异常（不误封）') && l.message.includes('signal=SIGTERM')));
});
