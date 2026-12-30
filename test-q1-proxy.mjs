import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  classifyLmfpdSample,
  createQ1Monitor,
  createQ1Proxy,
  evaluateQ1Round,
  matchesBlockedModel,
  readQ1ApiKey,
} from './src/worker.mjs';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function makeMemoryStorage() {
  const map = new Map();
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
      status: () => ({ running: true, port: 18473, localBaseUrl: 'http://127.0.0.1:18473/v1', gptBlocked: blockedState, blockedCount: 0, passedCount: 0 }),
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
