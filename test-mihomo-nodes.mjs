import assert from 'node:assert/strict';
import test from 'node:test';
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
  parseMihomoConfig,
  pickRecommendedAssignments,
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
  assert.equal(res.googleRedirectHk, true);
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
  const picked = pickRecommendedAssignments(scanResults, listeners, { preferUniqueIp: true });
  assert.deepEqual(picked.map((p) => p.proxy), [
    '高速隧道1x-日本-1',
    '高速隧道1x-台湾-1',
    '高速隧道1x-美国-3',
    '高速隧道1x-台湾-2',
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

  const res = await ctrl.autoAssignMihomoNodes({ rescan: true, syncPoolLabels: true });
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
