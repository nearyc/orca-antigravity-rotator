import assert from 'node:assert/strict';
import test from 'node:test';
import { rankAccounts } from './src/core/quota-policy.mjs';
import {
  DEFAULT_AGY_PROXY_POOL,
  DEFAULT_AGY_PROXY_URL,
  evaluateGoogleSupport,
  parseGoogleSearchRedirect,
  parseGoogleTermsCountry,
  probeProxyExit,
} from './src/providers/antigravity/proxy-pool.mjs';
import { createProxyMonitorController } from './src/providers/proxy-monitor/controller.mjs';
import {
  classifyScanResult,
  formatShortNodeLabel,
  inferRegionFromName,
  nodeMatchesRegion,
  parseMihomoConfig,
  pickRecommendedAssignments,
  probeWithRetries,
  updateMihomoListenersYaml,
} from './src/providers/proxy-monitor/mihomo-nodes.mjs';

const SAMPLE_YAML = [
  'mixed-port: 0',
  'allow-lan: false',
  'bind-address: 127.0.0.1',
  "external-controller: '127.0.0.1:19090'",
  'proxies:',
  "  - { name: '剩余流量：135 GB', type: anytls, server: secret.example, port: 1, password: super-secret-password }",
  '  - { name: 专线2.5x-香港-1, type: anytls, server: secret.example, port: 2, password: super-secret-password }',
  '  - { name: 高速隧道1x-日本-1, type: anytls, server: secret.example, port: 3, password: super-secret-password }',
  '  - { name: 高速隧道1x-日本-2, type: anytls, server: secret.example, port: 4, password: super-secret-password }',
  '  - { name: 高速隧道1x-台湾-1, type: anytls, server: secret.example, port: 5, password: super-secret-password }',
  '  - { name: 高速隧道1x-台湾-2, type: anytls, server: secret.example, port: 6, password: super-secret-password }',
  '  - { name: 高速隧道1x-美国-3, type: anytls, server: secret.example, port: 7, password: super-secret-password }',
  'proxy-groups:',
  '  - { name: 悠兔, type: select, proxies: [DIRECT] }',
  'listeners:',
  '  - name: jp-1x-1',
  '    type: mixed',
  '    listen: 127.0.0.1',
  '    port: 17891',
  '    proxy: "高速隧道1x-日本-1"',
  '  - name: jp-1x-2',
  '    type: mixed',
  '    listen: 127.0.0.1',
  '    port: 17892',
  '    proxy: "高速隧道1x-日本-2"',
  '  - name: jp-1x-3',
  '    type: mixed',
  '    listen: 127.0.0.1',
  '    port: 17893',
  '    proxy: "高速隧道1x-台湾-1"',
  '  - name: jp-1x-4',
  '    type: mixed',
  '    listen: 127.0.0.1',
  '    port: 17894',
  '    proxy: "高速隧道1x-美国-3"',
].join('\n');

test('evaluateGoogleSupport and parsers detect supported vs China/HK-flagged regions', () => {
  assert.equal(parseGoogleTermsCountry(`${'x'.repeat(120)}Country version:</a> Japan</p>`), 'Japan');
  assert.equal(parseGoogleTermsCountry(`${'x'.repeat(120)}Country version:</a> China</p>`), 'China');
  assert.deepEqual(
    parseGoogleSearchRedirect('HTTP/1.1 302 Found\r\nLocation: https://www.google.com.hk/url?pref=hkredirect'),
    { status: '->HK', redirectHk: true },
  );
  assert.deepEqual(parseGoogleSearchRedirect('HTTP/1.1 200 OK\r\n'), { status: '200', redirectHk: false });
  assert.deepEqual(evaluateGoogleSupport('Japan'), { googleSupported: true, googleFlaggedReason: null });
  assert.equal(evaluateGoogleSupport('Taiwan').googleSupported, true);
  assert.equal(evaluateGoogleSupport('China').googleSupported, false);
  assert.equal(evaluateGoogleSupport('Hong Kong').googleSupported, false);
  assert.equal(evaluateGoogleSupport('Japan', { googleRedirectHk: true }).googleSupported, false);
  assert.equal(evaluateGoogleSupport(null).googleSupported, null);
});

test('probeProxyExit flags China-reclassified JP exit as ok=true, googleSupported=false', async () => {
  const res = await probeProxyExit('http://127.0.0.1:17892', {
    execProc: async (_bin, args) => {
      const target = args.find((a) => /^https:\/\//.test(a));
      if (target.includes('ipinfo.io')) {
        return { stdout: JSON.stringify({ ip: '38.207.137.42', country: 'JP', city: 'Tokyo' }) };
      }
      if (target.includes('policies.google.com')) {
        return { stdout: `${'a'.repeat(120)}Country version:</a> China</p>` };
      }
      return { stdout: 'HTTP/1.1 302 Found\r\nLocation: https://www.google.com.hk/url?pref=hkredirect' };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.ip, '38.207.137.42');
  assert.equal(res.country, 'JP');
  assert.equal(res.googleCountry, 'China');
  // Extra google.com/search check is intentionally skipped once Terms already flags China.
  assert.equal(res.googleRedirectHk, false);
  assert.equal(res.googleSupported, false);
  assert.equal(classifyScanResult(res), 'blocked');
});

test('probeProxyExit returns ok=true, googleSupported=true for clean JP exit', async () => {
  const res = await probeProxyExit('http://127.0.0.1:7892', {
    execProc: async (_bin, args) => {
      const target = args.find((a) => /^https:\/\//.test(a));
      if (target.includes('ipinfo.io')) {
        return { stdout: JSON.stringify({ ip: '154.64.226.183', country: 'JP', city: 'Tokyo' }) };
      }
      if (target.includes('policies.google.com')) {
        return { stdout: `${'a'.repeat(120)}Country version:</a> Japan</p>` };
      }
      return { stdout: 'HTTP/1.1 200 OK\r\n' };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.googleSupported, true);
  assert.equal(res.googleCountry, 'Japan');
  assert.equal(classifyScanResult(res), 'ok');
});

test('parseMihomoConfig filters HK/info nodes and never leaks secrets', () => {
  const parsed = parseMihomoConfig(SAMPLE_YAML);
  assert.equal(parsed.controllerUrl, 'http://127.0.0.1:19090');
  assert.deepEqual(parsed.candidates, [
    '高速隧道1x-日本-1',
    '高速隧道1x-日本-2',
    '高速隧道1x-台湾-1',
    '高速隧道1x-台湾-2',
    '高速隧道1x-美国-3',
  ]);
  assert.equal(parsed.listeners.length, 4);
  assert.equal(parsed.listeners[1].port, 17892);
  assert.equal(parsed.listeners[1].proxy, '高速隧道1x-日本-2');
  const serializedPublic = JSON.stringify({
    controllerUrl: parsed.controllerUrl,
    candidates: parsed.candidates,
    listeners: parsed.listeners,
  });
  assert.equal(serializedPublic.includes('super-secret-password'), false);
  assert.equal(serializedPublic.includes('secret.example'), false);
});

test('updateMihomoListenersYaml updates only requested ports and validates proxy names', () => {
  const valid = new Set(parseMihomoConfig(SAMPLE_YAML, { includeHk: true }).allProxyNames);
  const res = updateMihomoListenersYaml(
    SAMPLE_YAML,
    [
      { port: 17892, proxy: '高速隧道1x-台湾-1' },
      { port: 17893, proxy: '高速隧道1x-台湾-2' },
    ],
    valid,
  );
  assert.deepEqual(res.updatedPorts, [17892, 17893]);
  const reparsed = parseMihomoConfig(res.yaml);
  assert.equal(reparsed.listeners.find((l) => l.port === 17891).proxy, '高速隧道1x-日本-1');
  assert.equal(reparsed.listeners.find((l) => l.port === 17892).proxy, '高速隧道1x-台湾-1');
  assert.equal(reparsed.listeners.find((l) => l.port === 17893).proxy, '高速隧道1x-台湾-2');
  assert.equal(reparsed.listeners.find((l) => l.port === 17894).proxy, '高速隧道1x-美国-3');
  assert.throws(() => updateMihomoListenersYaml(SAMPLE_YAML, [{ port: 17892, proxy: '不存在节点' }], valid));
});

test('pickRecommendedAssignments prefers unique exit IPs and skips blocked/dead nodes', () => {
  const scanResults = [
    { name: '高速隧道1x-日本-2', status: 'blocked', ip: '38.207.137.42', googleCountry: 'China', latencyMs: 500 },
    { name: '高速隧道1x-日本-3', status: 'dead', ip: null, googleCountry: null, latencyMs: null },
    { name: '高速隧道1x-日本-1', status: 'ok', ip: '38.207.136.180', googleCountry: 'Japan', latencyMs: 2500 },
    { name: '高速隧道1x-台湾-1', status: 'ok', ip: '154.40.60.163', googleCountry: 'Taiwan', latencyMs: 2600 },
    { name: '高速隧道1x-美国-3', status: 'ok', ip: '5.34.217.55', googleCountry: 'United States', latencyMs: 2700 },
    { name: '高速隧道1x-美国-4', status: 'ok', ip: '5.34.217.55', googleCountry: 'United States', latencyMs: 2800 },
    { name: '高速隧道1x-台湾-2', status: 'ok', ip: '185.220.236.100', googleCountry: 'Taiwan', latencyMs: 4900 },
  ];
  const listeners = [
    { port: 17891, proxy: '高速隧道1x-日本-1' },
    { port: 17892, proxy: '高速隧道1x-日本-2' },
    { port: 17893, proxy: '高速隧道1x-日本-3' },
    { port: 17894, proxy: '高速隧道1x-日本-4' },
  ];
  const picked = pickRecommendedAssignments(scanResults, listeners, { preferUniqueIp: true, regionLock: 'any' });
  assert.deepEqual(picked.map((p) => p.proxy), [
    '高速隧道1x-日本-1',
    '高速隧道1x-台湾-1',
    '高速隧道1x-美国-3',
    '高速隧道1x-台湾-2',
  ]);

  // Default regionLock='JP' must NOT jump to Taiwan/US even when fewer JP nodes exist.
  const jpOnly = pickRecommendedAssignments(scanResults, listeners, { preferUniqueIp: true, regionLock: 'JP' });
  assert.equal(jpOnly.every((p) => p.proxy.includes('日本')), true);
  assert.equal(jpOnly.length, 4);

  // If zero clean JP nodes exist, strictly return [] rather than crossing borders.
  const noJp = pickRecommendedAssignments(
    scanResults.filter((r) => !r.name.includes('日本')),
    listeners,
    { preferUniqueIp: true, regionLock: 'JP' },
  );
  assert.deepEqual(noJp, []);

  // regionLock='same' keeps each port within its own inferred country.
  assert.equal(inferRegionFromName('高速隧道1x-日本-1'), 'JP');
  assert.equal(inferRegionFromName('高速隧道1x-台湾-1'), 'TW');
  assert.equal(nodeMatchesRegion({ name: '高速隧道1x-日本-1', country: 'JP', googleCountry: 'Japan' }, 'JP'), true);
  assert.equal(nodeMatchesRegion({ name: '高速隧道1x-台湾-1', country: 'TW', googleCountry: 'Taiwan' }, 'JP'), false);
  const sameRes = pickRecommendedAssignments(
    scanResults,
    [
      { port: 17891, proxy: '高速隧道1x-日本-2' },
      { port: 17892, proxy: '高速隧道1x-台湾-1' },
      { port: 17893, proxy: '高速隧道1x-新加坡-1' }, // no clean SG node -> skipped
    ],
    { preferUniqueIp: true, regionLock: 'same' },
  );
  assert.deepEqual(sameRes.map((p) => ({ port: p.port, proxy: p.proxy })), [
    { port: 17891, proxy: '高速隧道1x-日本-1' },
    { port: 17892, proxy: '高速隧道1x-台湾-1' },
  ]);

  assert.equal(formatShortNodeLabel('高速隧道1x-台湾-1'), 'Mihomo-台湾-1');
  assert.equal(formatShortNodeLabel('专线2.5x-台湾-2'), 'Mihomo-专线-台湾-2');
});

test('proxyMonitor autoAssignMihomoNodes keeps TNTCloud 7892 default and updates Mihomo labels', async () => {
  let poolState = DEFAULT_AGY_PROXY_POOL.map(({ url, label }) => ({ url, label }));
  let defaultUrl = DEFAULT_AGY_PROXY_URL;
  let appliedAssignments = null;

  const orca = { storage: { get: async () => null, set: async () => {} } };
  const antigravity = {
    getProxyConfig: () => ({ proxyPool: poolState, defaultProxyUrl: defaultUrl }),
    setProxyPoolConfig: async ({ pool, defaultUrl: nextDefault }) => {
      poolState = pool;
      defaultUrl = nextDefault;
      return { success: true };
    },
    refreshProxyHealth: async () => ({}),
  };

  const ctrl = createProxyMonitorController(orca, {
    antigravity,
    exists: () => true,
    probe: async () => ({ online: true, summary: null }),
    readShim: () => ({ installed: true, inPath: true, activeProxy: DEFAULT_AGY_PROXY_URL }),
    readMihomo: () => ({
      available: true,
      paths: { configPath: 'C:\\mock\\config.yaml' },
      controllerUrl: 'http://127.0.0.1:19090',
      candidates: ['高速隧道1x-日本-1', '高速隧道1x-台湾-1'],
      listeners: [
        { port: 17891, proxy: '高速隧道1x-日本-1' },
        { port: 17892, proxy: '高速隧道1x-日本-2' },
      ],
    }),
    scanMihomo: async () => ({
      success: true,
      scannedAt: Date.now(),
      summary: { total: 2, ok: 2, blocked: 0, unknown: 0, dead: 0, uniqueCleanIps: 2 },
      results: [
        { name: '高速隧道1x-日本-1', status: 'ok', ip: '38.207.136.180', googleCountry: 'Japan', latencyMs: 2500 },
        { name: '高速隧道1x-台湾-1', status: 'ok', ip: '154.40.60.163', googleCountry: 'Taiwan', latencyMs: 2600 },
      ],
      listeners: [],
      recommended: [],
    }),
    applyMihomo: async ({ assignments }) => {
      appliedAssignments = assignments;
      return {
        success: true,
        updatedPorts: assignments.map((a) => a.port),
        reloaded: true,
        reloadNote: '（已热重载生效）',
        listeners: assignments.map((a) => ({ port: a.port, proxy: a.proxy })),
      };
    },
  });

  const res = await ctrl.autoAssignMihomoNodes({ rescan: true, syncPoolLabels: true, regionLock: 'any' });
  assert.equal(res.success, true);
  assert.deepEqual(appliedAssignments.map((a) => ({ port: a.port, proxy: a.proxy })), [
    { port: 17891, proxy: '高速隧道1x-日本-1' },
    { port: 17892, proxy: '高速隧道1x-台湾-1' },
  ]);
  // TNTCloud 7892 remains default and untouched.
  assert.equal(defaultUrl, DEFAULT_AGY_PROXY_URL);
  assert.equal(poolState.find((p) => p.url === DEFAULT_AGY_PROXY_URL).label, 'TNTCloud-JP-08');
  assert.equal(poolState.find((p) => p.url === 'http://127.0.0.1:17891').label, 'Mihomo-日本-1');
  assert.equal(poolState.find((p) => p.url === 'http://127.0.0.1:17892').label, 'Mihomo-台湾-1');
});

test('probeProxyExit skips search check when Terms returns China and falls back to Cloudflare trace', async () => {
  const called = [];
  const res = await probeProxyExit('http://127.0.0.1:17892', {
    execProc: async (_bin, args) => {
      const target = args.find((a) => /^https:\/\//.test(a));
      called.push(target);
      if (target.includes('ipinfo.io')) throw new Error('rate limited');
      if (target.includes('policies.google.com')) return { stdout: `${'x'.repeat(120)}Country version:</a> China</p>` };
      if (target.includes('cloudflare.com')) return { stdout: 'ip=38.207.137.42\nloc=JP\n' };
      return { stdout: '' };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.ip, '38.207.137.42');
  assert.equal(res.country, 'JP');
  assert.equal(res.googleCountry, 'China');
  assert.equal(res.googleSupported, false);
  assert.equal(called.some((u) => u.includes('google.com/search')), false);
});

test('rankAccounts prefers healthy-proxy accounts over unhealthy ones, with clean fallback', () => {
  const now = 1_000_000;
  const makeAccount = (id, usedPercent) => ({
    id,
    email: `${id}@example.com`,
    switchable: true,
    usage: {
      status: 'ok',
      updatedAt: now - 1000,
      buckets: [
        { group: 'Gemini Models', windowMinutes: 300, usedPercent, resetsAt: now + 3600_000 },
        { group: 'Gemini Models', windowMinutes: 10080, usedPercent: 10, resetsAt: now + 86400_000 },
      ],
    },
  });
  const data = { activeAccountId: 'a', accounts: [makeAccount('a', 95), makeAccount('b', 10), makeAccount('c', 30)] };
  const withBadProxy = rankAccounts(data, now, { unhealthyProxyKeys: new Set(['b@example.com']) });
  assert.equal(withBadProxy.alternative.id, 'c');
  assert.equal(withBadProxy.accounts.find((x) => x.id === 'b').proxyUnhealthy, true);

  // If every reserve has an unhealthy proxy, still falls back to the highest-scoring reserve.
  const allBad = rankAccounts(data, now, { unhealthyProxyKeys: new Set(['b@example.com', 'c@example.com']) });
  assert.equal(allBad.alternative.id, 'b');
});

test('proxyMonitor persists cache, runs quick listener probe, and auto-heals only bad Mihomo ports', async () => {
  const storage = new Map();
  let pushedProbes = null;
  let notified = null;
  let healedAssignments = null;
  const orca = {
    storage: {
      get: async (k) => storage.get(k) ?? null,
      set: async (k, v) => { storage.set(k, v); },
    },
  };
  const antigravity = {
    getProxyConfig: () => ({ proxyPool: DEFAULT_AGY_PROXY_POOL.map(({ url, label }) => ({ url, label })), defaultProxyUrl: DEFAULT_AGY_PROXY_URL }),
    setProxyPoolConfig: async () => ({ success: true }),
    setProxyProbes: (map) => { pushedProbes = map; },
    refreshProxyHealth: async () => ({}),
  };

  const ctrl = createProxyMonitorController(orca, {
    antigravity,
    exists: () => true,
    probe: async () => ({ online: false, summary: null }),
    readShim: () => ({ installed: true, inPath: true, activeProxy: DEFAULT_AGY_PROXY_URL }),
    notify: (title, body) => { notified = { title, body }; },
    readMihomo: () => ({
      available: true,
      paths: { configPath: 'C:\\mock\\config.yaml' },
      controllerUrl: 'http://127.0.0.1:19090',
      candidates: ['高速隧道1x-日本-1', '高速隧道1x-台湾-1'],
      listeners: [
        { port: 17891, proxy: '高速隧道1x-日本-1' },
        { port: 17892, proxy: '高速隧道1x-日本-2' },
      ],
    }),
    probeListeners: async () => ({
      success: true,
      checkedAt: Date.now(),
      summary: { total: 2, ok: 1, blocked: 1, unknown: 0, dead: 0 },
      results: [
        { port: 17891, url: 'http://127.0.0.1:17891', name: '高速隧道1x-日本-1', status: 'ok', probe: { ok: true, googleSupported: true, googleCountry: 'Japan' }, ip: '38.207.136.180', country: 'JP', googleCountry: 'Japan', latencyMs: 2500 },
        { port: 17892, url: 'http://127.0.0.1:17892', name: '高速隧道1x-日本-2', status: 'blocked', probe: { ok: true, googleSupported: false, googleCountry: 'China' }, ip: '38.207.137.42', country: 'JP', googleCountry: 'China', latencyMs: 3000 },
      ],
    }),
    scanMihomo: async () => ({
      success: true,
      scannedAt: Date.now(),
      summary: { total: 2, ok: 2, blocked: 0, unknown: 0, dead: 0, uniqueCleanIps: 2 },
      listeners: [],
      results: [
        { name: '高速隧道1x-日本-1', status: 'ok', ip: '38.207.136.180', country: 'JP', googleCountry: 'Japan', latencyMs: 2500 },
        { name: '高速隧道1x-日本-4', status: 'ok', ip: '64.118.148.227', country: 'JP', googleCountry: 'Japan', latencyMs: 2600 },
        { name: '高速隧道1x-台湾-1', status: 'ok', ip: '154.40.60.163', country: 'TW', googleCountry: 'Taiwan', latencyMs: 1900 },
      ],
    }),
    applyMihomo: async ({ assignments }) => {
      healedAssignments = assignments;
      return {
        success: true,
        updatedPorts: assignments.map((a) => a.port),
        reloaded: true,
        reloadNote: '（已热重载生效）',
        listeners: assignments.map((a) => ({ port: a.port, proxy: a.proxy })),
      };
    },
  });

  // Under default regionLock='JP', auto-heal picks clean JP node (日本-4) instead of faster Taiwan node (台湾-1).
  const heal = await ctrl.runAutoHealCheck();
  assert.equal(heal.success, true);
  assert.deepEqual(healedAssignments.map((a) => ({ port: a.port, proxy: a.proxy })), [
    { port: 17892, proxy: '高速隧道1x-日本-4' },
  ]);
  assert.equal(notified?.title, 'Mihomo 已自动换节点');
  assert.equal(pushedProbes['http://127.0.0.1:17892'].googleCountry, 'Japan');
  assert.ok(storage.get('proxy-monitor-cache-v1')?.lastMihomoScan);
});

test('probeWithRetries retries transient failures up to maxRetries and returns recovered result', async () => {
  let calls = 0;
  const recovered = await probeWithRetries('http://127.0.0.1:17892', {
    checkTcp: false,
    maxRetries: 2,
    timeoutSec: 5,
    probeExit: async (url) => {
      calls += 1;
      if (calls < 3) return { ok: false, url, error: '超时' };
      return { ok: true, url, ip: '64.118.148.227', country: 'JP', googleCountry: 'Japan', googleSupported: true, latencyMs: 1200 };
    },
  });
  assert.equal(calls, 3);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.retried, true);
  assert.equal(recovered.attempts, 3);

  let deadCalls = 0;
  const stillDead = await probeWithRetries('http://127.0.0.1:17892', {
    checkTcp: false,
    maxRetries: 2,
    timeoutSec: 5,
    probeExit: async (url) => {
      deadCalls += 1;
      return { ok: false, url, error: '超时' };
    },
  });
  assert.equal(deadCalls, 3);
  assert.equal(stillDead.ok, false);
  assert.equal(stillDead.attempts, 3);
});

const SAMPLE_SUB_RULES_YAML = [
  'mixed-port: 0',
  'allow-lan: false',
  'bind-address: 127.0.0.1',
  "external-controller: '127.0.0.1:19090'",
  'proxies:',
  '  - { name: 高速隧道1x-日本-1, type: anytls, server: secret.example, port: 3, password: super-secret-password }',
  '  - { name: 高速隧道1x-日本-2, type: anytls, server: secret.example, port: 4, password: super-secret-password }',
  '  - { name: 高速隧道1x-台湾-1, type: anytls, server: secret.example, port: 5, password: super-secret-password }',
  '  - { name: 高速隧道1x-美国-3, type: anytls, server: secret.example, port: 7, password: super-secret-password }',
  'sub-rules:',
  '  agy-jp-1:',
  '    - DOMAIN,play.googleapis.com,REJECT',
  '    - DOMAIN,firebaselogging-pa.googleapis.com,REJECT',
  '    - MATCH,"高速隧道1x-日本-1"',
  '  agy-jp-2:',
  '    - DOMAIN,play.googleapis.com,REJECT',
  '    - MATCH,高速隧道1x-日本-2',
  '  agy-jp-3:',
  '    - MATCH,\'高速隧道1x-台湾-1\'',
  'listeners:',
  '  - name: jp-1x-1',
  '    type: mixed',
  '    listen: 127.0.0.1',
  '    port: 17891',
  '    rule: agy-jp-1',
  '  - name: jp-1x-2',
  '    type: mixed',
  '    listen: 127.0.0.1',
  '    port: 17892',
  '    rule: agy-jp-2',
  '  - name: jp-1x-3',
  '    type: mixed',
  '    listen: 127.0.0.1',
  '    port: 17893',
  '    rule: agy-jp-3',
  '  - name: jp-1x-4',
  '    type: mixed',
  '    listen: 127.0.0.1',
  '    port: 17894',
  '    proxy: "高速隧道1x-美国-3"',
].join('\n');

test('parseMihomoConfig resolves sub-rules MATCH targets, telemetryBlocked, and mixed legacy listeners', () => {
  const parsed = parseMihomoConfig(SAMPLE_SUB_RULES_YAML);
  assert.equal(parsed.listeners.length, 4);

  const l1 = parsed.listeners.find((l) => l.port === 17891);
  assert.equal(l1.rule, 'agy-jp-1');
  assert.equal(l1.proxy, '高速隧道1x-日本-1');
  assert.equal(l1.telemetryBlocked, true);

  const l2 = parsed.listeners.find((l) => l.port === 17892);
  assert.equal(l2.rule, 'agy-jp-2');
  assert.equal(l2.proxy, '高速隧道1x-日本-2');
  assert.equal(l2.telemetryBlocked, true);

  const l3 = parsed.listeners.find((l) => l.port === 17893);
  assert.equal(l3.rule, 'agy-jp-3');
  assert.equal(l3.proxy, '高速隧道1x-台湾-1');
  assert.equal(l3.telemetryBlocked, false);

  const l4 = parsed.listeners.find((l) => l.port === 17894);
  assert.equal(l4.rule, null);
  assert.equal(l4.proxy, '高速隧道1x-美国-3');
  assert.equal(l4.telemetryBlocked, false);

  assert.deepEqual(parsed.subRules['agy-jp-1'].blockedDomains, [
    'play.googleapis.com',
    'firebaselogging-pa.googleapis.com',
  ]);

  // Works even when listeners appear before sub-rules.
  const reversed = [
    'listeners:',
    '  - name: jp-1x-1',
    '    type: mixed',
    '    listen: 127.0.0.1',
    '    port: 17891',
    '    rule: agy-jp-1',
    'sub-rules:',
    '  agy-jp-1:',
    '    - DOMAIN,play.googleapis.com,REJECT',
    '    - MATCH,"高速隧道1x-日本-1"',
  ].join('\n');
  const revParsed = parseMihomoConfig(reversed);
  assert.equal(revParsed.listeners[0].proxy, '高速隧道1x-日本-1');
  assert.equal(revParsed.listeners[0].telemetryBlocked, true);

  // Legacy-only config reports rule=null and telemetryBlocked=false.
  const legacyParsed = parseMihomoConfig(SAMPLE_YAML);
  assert.equal(legacyParsed.listeners[0].rule, null);
  assert.equal(legacyParsed.listeners[0].telemetryBlocked, false);
});

test('updateMihomoListenersYaml updates sub-rules MATCH in place while preserving REJECT rules and CRLF', () => {
  const crlfYaml = SAMPLE_SUB_RULES_YAML.replace(/\n/g, '\r\n');
  const valid = new Set(parseMihomoConfig(crlfYaml, { includeHk: true }).allProxyNames);
  const res = updateMihomoListenersYaml(
    crlfYaml,
    [
      { port: 17891, proxy: '高速隧道1x-台湾-1' },
      { port: 17892, proxy: '高速隧道1x-美国-3' },
      { port: 17894, proxy: '高速隧道1x-日本-1' },
    ],
    valid,
  );
  assert.deepEqual(res.updatedPorts, [17891, 17892, 17894]);
  assert.equal(res.yaml.includes('\r\n'), true);
  assert.equal(res.yaml.includes('    - DOMAIN,play.googleapis.com,REJECT\r\n'), true);
  assert.equal(res.yaml.includes('    - DOMAIN,firebaselogging-pa.googleapis.com,REJECT\r\n'), true);
  assert.equal(res.yaml.includes("    - 'MATCH,高速隧道1x-台湾-1'\r\n"), true);
  assert.equal(res.yaml.includes("    - 'MATCH,高速隧道1x-美国-3'\r\n"), true);

  const reparsed = parseMihomoConfig(res.yaml);
  assert.equal(reparsed.listeners.find((l) => l.port === 17891).proxy, '高速隧道1x-台湾-1');
  assert.equal(reparsed.listeners.find((l) => l.port === 17891).telemetryBlocked, true);
  assert.equal(reparsed.listeners.find((l) => l.port === 17892).proxy, '高速隧道1x-美国-3');
  assert.equal(reparsed.listeners.find((l) => l.port === 17893).proxy, '高速隧道1x-台湾-1');
  assert.equal(reparsed.listeners.find((l) => l.port === 17894).proxy, '高速隧道1x-日本-1');

  assert.throws(() => updateMihomoListenersYaml(crlfYaml, [{ port: 17891, proxy: '不存在节点' }], valid));
  assert.throws(() => updateMihomoListenersYaml(crlfYaml, [{ port: 19999, proxy: '高速隧道1x-日本-1' }], valid));
});
