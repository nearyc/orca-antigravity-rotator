import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { checkTcpPort, probeProxyExit } from '../antigravity/proxy-pool.mjs';

const execFileAsync = promisify(execFile);

const INFO_NODE_RE = /剩余流量|距离下次重置|套餐到期|youtunice/i;
const HK_NODE_RE = /香港|\bHK\b/i;

export function resolveMihomoPaths(settings = {}) {
  const dir = typeof settings?.mihomoDir === 'string' ? settings.mihomoDir.trim() : '';
  const startScript = typeof settings?.mihomoStartScript === 'string' ? settings.mihomoStartScript.trim() : '';
  const updateScript = typeof settings?.mihomoUpdateScript === 'string' ? settings.mihomoUpdateScript.trim() : '';
  const explicitCfg = typeof settings?.mihomoConfigPath === 'string' ? settings.mihomoConfigPath.trim() : '';
  const baseDir = explicitCfg
    ? dirname(explicitCfg)
    : (dir || (startScript ? dirname(startScript) : (updateScript ? dirname(updateScript) : '')));
  return {
    baseDir,
    configPath: explicitCfg || (baseDir ? join(baseDir, 'config.yaml') : ''),
    mihomoExe: baseDir ? join(baseDir, process.platform === 'win32' ? 'mihomo.exe' : 'mihomo') : '',
  };
}

function unquoteYaml(raw) {
  const s = String(raw ?? '').trim();
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    return s.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function quoteYamlDouble(value) {
  return `"${String(value ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Parse only safe, non-secret metadata from a Mihomo config.yaml.
 * Never returns server addresses, passwords, UUIDs, or tokens.
 */
export function parseMihomoConfig(yamlText, { includeHk = false } = {}) {
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  let externalController = '127.0.0.1:19090';
  const allProxyNames = [];
  const candidates = [];
  const candidateLines = [];
  const listeners = [];
  const subRules = new Map();

  let section = '';
  let currentListener = null;
  let currentSubRule = null;

  for (const line of lines) {
    if (/^[a-zA-Z0-9_-]+:\s*/.test(line)) {
      if (currentListener) {
        listeners.push(currentListener);
        currentListener = null;
      }
      currentSubRule = null;
      const keyMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
      section = keyMatch ? keyMatch[1] : '';
      if (section === 'external-controller') {
        const val = unquoteYaml(keyMatch[2]);
        if (val) externalController = val;
      }
      continue;
    }

    if (section === 'proxies') {
      const m = line.match(/^\s*-\s*\{[^}]*\bname:\s*('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[^,}]+)/);
      if (!m) continue;
      const name = unquoteYaml(m[1]).trim();
      if (!name) continue;
      allProxyNames.push(name);
      if (INFO_NODE_RE.test(name)) continue;
      if (!includeHk && HK_NODE_RE.test(name)) continue;
      candidates.push(name);
      candidateLines.push(line);
      continue;
    }

    if (section === 'sub-rules') {
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      if (!/^\s*-\s/.test(line)) {
        const srKey = line.match(/^\s+('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[a-zA-Z0-9_.:-]+):\s*$/);
        if (srKey) {
          const name = unquoteYaml(srKey[1]).trim();
          if (name) {
            if (!subRules.has(name)) {
              subRules.set(name, { match: '', telemetryBlocked: false, blockedDomains: [] });
            }
            currentSubRule = subRules.get(name);
          }
        }
        continue;
      }
      if (!currentSubRule) continue;
      const itemM = line.match(/^\s*-\s+(.+)$/);
      if (!itemM) continue;
      const ruleText = unquoteYaml(itemM[1]).trim();
      const matchM = ruleText.match(/^MATCH\s*,\s*(.+)$/i);
      if (matchM) {
        if (!currentSubRule.match) {
          currentSubRule.match = unquoteYaml(matchM[1]).trim();
        }
        continue;
      }
      const rejM = ruleText.match(/^DOMAIN(?:-SUFFIX)?\s*,\s*([^,\s]+)\s*,\s*REJECT(?:\s*,.*)?$/i);
      if (rejM) {
        const domain = unquoteYaml(rejM[1]).trim().toLowerCase();
        if (domain && !currentSubRule.blockedDomains.includes(domain)) {
          currentSubRule.blockedDomains.push(domain);
        }
        if (domain === 'play.googleapis.com') {
          currentSubRule.telemetryBlocked = true;
        }
      }
      continue;
    }

    if (section === 'listeners') {
      const startMatch = line.match(/^\s*-\s*name:\s*(.+)$/);
      if (startMatch) {
        if (currentListener) listeners.push(currentListener);
        currentListener = {
          name: unquoteYaml(startMatch[1]).trim(),
          type: 'mixed',
          listen: '127.0.0.1',
          port: null,
          proxy: '',
          rule: null,
        };
        continue;
      }
      if (!currentListener) continue;
      const kv = line.match(/^\s+([a-zA-Z0-9_-]+):\s*(.+)$/);
      if (!kv) continue;
      const k = kv[1];
      const v = unquoteYaml(kv[2]).trim();
      if (k === 'type') currentListener.type = v;
      else if (k === 'listen') currentListener.listen = v;
      else if (k === 'port') currentListener.port = Number(v);
      else if (k === 'proxy') currentListener.proxy = v;
      else if (k === 'rule') currentListener.rule = v || null;
    }
  }
  if (currentListener) listeners.push(currentListener);

  const controllerUrl = /^https?:\/\//i.test(externalController)
    ? externalController.replace(/\/+$/, '')
    : `http://${externalController.replace(/\/+$/, '')}`;

  const resolvedListeners = listeners
    .filter((l) => Number.isFinite(l.port) && l.port > 0)
    .map((l) => {
      const ruleName = l.rule || null;
      const sr = ruleName ? subRules.get(ruleName) : null;
      const proxy = l.proxy || sr?.match || '';
      const telemetryBlocked = Boolean(!l.proxy && sr?.telemetryBlocked);
      return {
        ...l,
        rule: ruleName,
        proxy,
        telemetryBlocked,
      };
    });

  return {
    controllerUrl,
    allProxyNames,
    candidates,
    candidateLines,
    listeners: resolvedListeners,
    subRules: Object.fromEntries(subRules),
  };
}

/**
 * Update the proxy binding of matching listener ports in config.yaml.
 * Legacy `proxy:` listeners are updated in place; `rule:` listeners update
 * the `MATCH,<proxy>` line inside their referenced `sub-rules:` block while
 * preserving REJECT rules, indentation, line endings, and other sections.
 */
export function updateMihomoListenersYaml(yamlText, assignments, validProxyNames = null) {
  const targetMap = new Map();
  for (const item of Array.isArray(assignments) ? assignments : []) {
    const port = Number(item?.port);
    const proxy = typeof item?.proxy === 'string' ? item.proxy.trim() : '';
    if (!Number.isFinite(port) || port <= 0 || !proxy) continue;
    if (validProxyNames && !validProxyNames.has(proxy)) {
      throw new Error(`节点不存在于当前订阅中：${proxy}`);
    }
    targetMap.set(port, proxy);
  }
  if (targetMap.size === 0) {
    throw new Error('没有有效的端口绑定变更。');
  }

  const eol = String(yamlText || '').includes('\r\n') ? '\r\n' : '\n';
  const lines = String(yamlText || '').replace(/\r\n/g, '\n').split('\n');
  let inListeners = false;
  let inSubRules = false;
  let currentSubRuleName = '';
  let blockStart = -1;
  const blocks = [];
  const subRuleBlocks = new Map();

  const flushBlock = (endExclusive) => {
    if (blockStart < 0) return;
    let port = null;
    let proxyIdx = -1;
    let proxyIndent = '    ';
    let rule = null;
    for (let i = blockStart; i < endExclusive; i++) {
      const pm = lines[i].match(/^(\s+)port:\s*(\d+)\s*$/);
      if (pm) port = Number(pm[2]);
      const pxm = lines[i].match(/^(\s+)proxy:\s*.+$/);
      if (pxm) {
        proxyIdx = i;
        proxyIndent = pxm[1];
      }
      const rm = lines[i].match(/^(\s+)rule:\s*(.+)\s*$/);
      if (rm) {
        rule = unquoteYaml(rm[2]).trim() || null;
      }
    }
    blocks.push({ start: blockStart, end: endExclusive, port, proxyIdx, proxyIndent, rule });
    blockStart = -1;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^[a-zA-Z0-9_-]+:\s*/.test(line)) {
      if (inListeners) flushBlock(i);
      inListeners = /^listeners:\s*$/.test(line);
      inSubRules = /^sub-rules:\s*$/.test(line);
      currentSubRuleName = '';
      continue;
    }
    if (inListeners && /^\s*-\s*name:\s*/.test(line)) {
      flushBlock(i);
      blockStart = i;
      continue;
    }
    if (inSubRules) {
      if (/^\s*(?:#.*)?$/.test(line)) continue;
      if (!/^\s*-\s/.test(line)) {
        const srKey = line.match(/^\s+('(?:[^']|'')*'|"(?:[^"\\]|\\.)*"|[a-zA-Z0-9_.:-]+):\s*$/);
        if (srKey) {
          currentSubRuleName = unquoteYaml(srKey[1]).trim();
          if (currentSubRuleName && !subRuleBlocks.has(currentSubRuleName)) {
            subRuleBlocks.set(currentSubRuleName, { matchIdx: -1, matchIndent: '      ' });
          }
        }
        continue;
      }
      if (!currentSubRuleName) continue;
      const mm = line.match(/^(\s*)-\s*MATCH\s*,\s*.+$/i)
        || line.match(/^(\s*)-\s*(['"])MATCH\s*,.*\2\s*$/i);
      if (mm) {
        const entry = subRuleBlocks.get(currentSubRuleName);
        if (entry && entry.matchIdx < 0) {
          entry.matchIdx = i;
          entry.matchIndent = mm[1];
        }
      }
    }
  }
  if (inListeners) flushBlock(lines.length);

  const updatedPorts = [];
  for (const b of blocks) {
    if (!targetMap.has(b.port)) continue;
    const nextProxy = targetMap.get(b.port);
    if (b.proxyIdx >= 0) {
      lines[b.proxyIdx] = `${b.proxyIndent}proxy: ${quoteYamlDouble(nextProxy)}`;
      updatedPorts.push(b.port);
      continue;
    }
    if (b.rule) {
      const sr = subRuleBlocks.get(b.rule);
      if (sr && sr.matchIdx >= 0) {
        const escapedRule = `MATCH,${String(nextProxy).replace(/'/g, "''")}`;
        lines[sr.matchIdx] = `${sr.matchIndent}- '${escapedRule}'`;
        updatedPorts.push(b.port);
      }
    }
  }
  if (updatedPorts.length === 0) {
    throw new Error('config.yaml 中未找到匹配的 Mihomo listener 端口。');
  }

  return {
    yaml: lines.join(eol),
    updatedPorts,
  };
}

export function classifyScanResult(probe) {
  if (!probe || !probe.ok) return 'dead';
  if (probe.googleSupported === false) return 'blocked';
  if (probe.googleSupported === true) return 'ok';
  return 'unknown';
}

export function formatShortNodeLabel(proxyName) {
  const name = String(proxyName || '').trim();
  if (!name) return 'Mihomo';
  const cleaned = name
    .replace(/^高速隧道\s*1x[-_]?/i, '')
    .replace(/^专线\s*[\d.]+x[-_]?/i, '专线-')
    .replace(/^高速隧道\s*[\d.]+x[-_]?/i, '')
    .trim();
  return `Mihomo-${cleaned || name}`;
}

export const REGION_GOOGLE_NAMES = {
  JP: 'japan',
  TW: 'taiwan',
  US: 'united states',
  SG: 'singapore',
  MY: 'malaysia',
  HK: 'hong kong',
};

export function inferRegionFromName(name) {
  const s = String(name || '');
  if (/日本|\bJP\b|tokyo|osaka/i.test(s)) return 'JP';
  if (/台湾|台灣|\bTW\b|taipei/i.test(s)) return 'TW';
  if (/美国|美國|\bUS\b|los angeles|san jose|seattle|new york/i.test(s)) return 'US';
  if (/新加坡|\bSG\b|singapore/i.test(s)) return 'SG';
  if (/马来|馬來|\bMY\b|malaysia/i.test(s)) return 'MY';
  if (/香港|\bHK\b|hong kong/i.test(s)) return 'HK';
  return null;
}

export function nodeMatchesRegion(node, targetRegion) {
  const code = String(targetRegion || '').trim().toUpperCase();
  if (!code || code === 'ANY') return true;
  const expectedGoogle = REGION_GOOGLE_NAMES[code];
  const nodeCountry = node?.country ? String(node.country).trim().toUpperCase() : '';
  const nodeGoogle = node?.googleCountry ? String(node.googleCountry).trim().toLowerCase() : '';
  if (nodeGoogle && expectedGoogle && !nodeGoogle.includes(expectedGoogle)) return false;
  if (nodeCountry && nodeCountry !== code) return false;
  if (nodeGoogle && expectedGoogle && nodeGoogle.includes(expectedGoogle)) return true;
  if (nodeCountry === code) return true;
  return inferRegionFromName(node?.name) === code;
}

export function regionLockLabel(regionLock) {
  const mode = String(regionLock || 'JP').trim();
  if (mode === 'any') return '不限地区';
  if (mode === 'same') return '同原端口地区';
  return `仅 ${mode.toUpperCase()}`;
}

export function pickRecommendedAssignments(
  scanResults,
  currentListeners,
  { preferUniqueIp = true, regionLock = 'JP' } = {},
) {
  const listeners = Array.isArray(currentListeners)
    ? [...currentListeners].filter((l) => Number.isFinite(Number(l?.port)) && Number(l.port) > 0)
    : [];
  if (listeners.length === 0) return [];

  const lock = String(regionLock || 'JP').trim();
  const okNodes = (Array.isArray(scanResults) ? scanResults : [])
    .filter((r) => r?.status === 'ok' && r?.name)
    .sort((a, b) => (a.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.latencyMs ?? Number.MAX_SAFE_INTEGER));

  if (okNodes.length === 0) return [];

  const pickFromPool = (pool, usedNames, usedIps) => {
    if (pool.length === 0) return null;
    if (preferUniqueIp) {
      const unique = pool.find((n) => {
        if (usedNames.has(n.name)) return false;
        const ip = n.ip ? String(n.ip).trim() : '';
        return !(ip && usedIps.has(ip));
      });
      if (unique) return unique;
    }
    return pool.find((n) => !usedNames.has(n.name)) || pool[0];
  };

  const assignments = [];
  const usedNames = new Set();
  const usedIps = new Set();

  for (const listener of listeners) {
    let targetRegion = 'ANY';
    if (lock.toLowerCase() === 'any') targetRegion = 'ANY';
    else if (lock.toLowerCase() === 'same') targetRegion = inferRegionFromName(listener.proxy) || 'JP';
    else targetRegion = lock.toUpperCase();

    const pool = targetRegion === 'ANY' ? okNodes : okNodes.filter((n) => nodeMatchesRegion(n, targetRegion));
    const picked = pickFromPool(pool, usedNames, usedIps);
    // Strict lock: if no clean node matches this port's locked region, skip instead of crossing borders.
    if (!picked) continue;

    usedNames.add(picked.name);
    if (picked.ip) usedIps.add(String(picked.ip).trim());
    assignments.push({
      port: Number(listener.port),
      proxy: picked.name,
      ip: picked.ip || null,
      country: picked.country || null,
      googleCountry: picked.googleCountry || null,
      latencyMs: picked.latencyMs ?? null,
    });
  }
  return assignments;
}

function getFreePorts(count) {
  return new Promise((resolve, reject) => {
    const servers = [];
    const ports = [];
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      for (const s of servers) {
        try { s.close(); } catch { /* ignore */ }
      }
    };
    const next = () => {
      if (ports.length >= count) {
        const result = [...ports];
        cleanup();
        resolve(result);
        return;
      }
      const srv = net.createServer();
      srv.once('error', (err) => { cleanup(); reject(err); });
      srv.listen(0, '127.0.0.1', () => {
        const addr = srv.address();
        ports.push(addr.port);
        servers.push(srv);
        next();
      });
    };
    next();
  });
}

async function runWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function waitForExit(child, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    child.once('exit', finish);
    try { child.kill(); } catch { finish(); }
    setTimeout(finish, timeoutMs).unref?.();
  });
}

export function readMihomoState(settings = {}, { includeHk = false } = {}) {
  const paths = resolveMihomoPaths(settings);
  if (!paths.configPath || !existsSync(paths.configPath)) {
    return { available: false, reason: '未找到 Mihomo config.yaml', paths, listeners: [], candidates: [], controllerUrl: '' };
  }
  try {
    const raw = readFileSync(paths.configPath, 'utf8');
    const parsed = parseMihomoConfig(raw, { includeHk });
    return {
      available: true,
      paths,
      controllerUrl: parsed.controllerUrl,
      listeners: parsed.listeners,
      candidates: parsed.candidates,
    };
  } catch (err) {
    return { available: false, reason: `读取 config.yaml 失败：${err?.message || err}`, paths, listeners: [], candidates: [], controllerUrl: '' };
  }
}

export async function probeWithRetries(
  url,
  { probeExit = probeProxyExit, timeoutSec = 8, maxRetries = 2, checkTcp = true } = {},
) {
  if (checkTcp && !(await checkTcpPort(url, 1000))) {
    return {
      ok: false,
      url,
      checkedAt: Date.now(),
      latencyMs: 0,
      error: '端口离线（未监听）',
      attempts: 1,
    };
  }
  let last = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const sec = attempt === 0 ? timeoutSec : Math.max(timeoutSec, 10 + attempt * 2);
    last = await probeExit(url, { timeoutSec: sec, checkGoogle: true });
    if (last?.ok) {
      return { ...last, attempts: attempt + 1, retried: attempt > 0 };
    }
    if (attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
    }
  }
  return { ...(last || { ok: false, url, error: '超时或不可达' }), attempts: maxRetries + 1 };
}

export async function probeCurrentMihomoListeners({
  settings = {},
  probeExit = probeProxyExit,
  timeoutSec = 8,
  maxRetries = 2,
  onProgress = null,
} = {}) {
  const state = readMihomoState(settings, { includeHk: true });
  if (!state.available) return { success: false, reason: state.reason || '未找到 Mihomo 配置。' };
  const listeners = state.listeners || [];
  if (listeners.length === 0) return { success: false, reason: 'config.yaml 中未找到 Mihomo listeners。' };
  const results = [];
  for (let i = 0; i < listeners.length; i++) {
    const l = listeners[i];
    const url = `http://127.0.0.1:${l.port}`;
    onProgress?.({ done: i, total: listeners.length, current: l.proxy || `:${l.port}` });
    const res = await probeWithRetries(url, { probeExit, timeoutSec, maxRetries, checkTcp: true });
    const status = classifyScanResult(res);
    results.push({
      port: l.port,
      url,
      name: l.proxy,
      status,
      probe: res,
      ip: res.ip || null,
      country: res.country || null,
      googleCountry: res.googleCountry || null,
      googleSearchStatus: res.googleSearchStatus || null,
      googleSupported: res.googleSupported ?? null,
      googleFlaggedReason: res.googleFlaggedReason || null,
      latencyMs: res.ok ? (res.latencyMs ?? null) : null,
      error: res.ok ? null : (res.error || '超时或不可达'),
      retried: Boolean(res.retried),
      attempts: res.attempts ?? 1,
      checkedAt: res.checkedAt ?? Date.now(),
    });
  }
  onProgress?.({ done: listeners.length, total: listeners.length, current: '' });
  return {
    success: true,
    checkedAt: Date.now(),
    results,
    summary: {
      total: results.length,
      ok: results.filter((r) => r.status === 'ok').length,
      blocked: results.filter((r) => r.status === 'blocked').length,
      unknown: results.filter((r) => r.status === 'unknown').length,
      dead: results.filter((r) => r.status === 'dead').length,
    },
  };
}

export async function scanMihomoNodes({
  settings = {},
  includeHk = false,
  timeoutSec = 8,
  concurrency = 5,
  retryDead = true,
  maxRetries = 2,
  onProgress = null,
  probeExit = probeProxyExit,
  spawnProc = spawn,
} = {}) {
  const paths = resolveMihomoPaths(settings);
  if (!paths.configPath || !existsSync(paths.configPath)) {
    return { success: false, reason: `未找到 Mihomo 配置文件：${paths.configPath || '（未配置）'}` };
  }
  if (!paths.mihomoExe || !existsSync(paths.mihomoExe)) {
    return { success: false, reason: `未找到 Mihomo 可执行文件：${paths.mihomoExe || '（未配置）'}` };
  }

  const raw = readFileSync(paths.configPath, 'utf8');
  const parsed = parseMihomoConfig(raw, { includeHk });
  if (parsed.candidates.length === 0) {
    return { success: false, reason: 'config.yaml 中未找到可测试的节点。' };
  }

  const tmpDir = mkdtempSync(join(tmpdir(), 'orca-mihomo-probe-'));
  let child = null;
  try {
    const ports = await getFreePorts(parsed.candidates.length);
    const probeLines = [
      'mixed-port: 0',
      'allow-lan: false',
      'bind-address: 127.0.0.1',
      'mode: direct',
      'log-level: silent',
      'unified-delay: true',
      'tcp-concurrent: true',
      'proxies:',
      ...parsed.candidateLines,
      'listeners:',
    ];
    const items = parsed.candidates.map((name, i) => {
      const port = ports[i];
      probeLines.push(
        `  - name: p${port}`,
        '    type: mixed',
        `    port: ${port}`,
        '    listen: 127.0.0.1',
        `    proxy: ${quoteYamlDouble(name)}`,
      );
      return { name, port };
    });

    mkdirSync(tmpDir, { recursive: true });
    const probeYamlPath = join(tmpDir, 'probe.yaml');
    writeFileSync(probeYamlPath, `${probeLines.join('\n')}\n`, 'utf8');

    child = spawnProc(paths.mihomoExe, ['-d', tmpDir, '-f', probeYamlPath], {
      stdio: 'ignore',
      windowsHide: true,
    });

    let exited = false;
    child.once('exit', () => { exited = true; });
    const firstUrl = `http://127.0.0.1:${items[0].port}`;
    let ready = false;
    for (let i = 0; i < 30; i++) {
      if (exited) throw new Error('临时 Mihomo 测试进程提前退出。');
      if (await checkTcpPort(firstUrl, 250, { retries: 0 })) { ready = true; break; }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!ready) throw new Error('临时 Mihomo 测试端口未就绪。');

    let doneCount = 0;
    const probeOne = async (item, sec) => {
      const url = `http://127.0.0.1:${item.port}`;
      const res = await probeExit(url, { timeoutSec: sec, checkGoogle: true });
      const status = classifyScanResult(res);
      return {
        name: item.name,
        status,
        ip: res.ip || null,
        country: res.country || null,
        googleCountry: res.googleCountry || null,
        googleSearchStatus: res.googleSearchStatus || null,
        googleSupported: res.googleSupported ?? null,
        googleFlaggedReason: res.googleFlaggedReason || null,
        latencyMs: res.ok ? (res.latencyMs ?? null) : null,
        error: res.ok ? null : (res.error || '超时或不可达'),
        checkedAt: res.checkedAt ?? Date.now(),
      };
    };

    onProgress?.({ done: 0, total: items.length, current: '', phase: 'scan' });
    const rawResults = await runWithConcurrency(items, concurrency, async (item) => {
      const r = await probeOne(item, timeoutSec);
      doneCount += 1;
      onProgress?.({ done: doneCount, total: items.length, current: item.name, phase: 'scan' });
      return r;
    });

    // Retry dead nodes up to maxRetries rounds sequentially with longer timeouts to cut AnyTLS false negatives.
    if (retryDead && maxRetries > 0) {
      for (let round = 1; round <= maxRetries; round++) {
        const deadIndices = rawResults
          .map((r, i) => (r.status === 'dead' ? i : -1))
          .filter((i) => i >= 0);
        if (deadIndices.length === 0) break;
        const retrySec = Math.max(timeoutSec, 10 + round * 2);
        for (let k = 0; k < deadIndices.length; k++) {
          const idx = deadIndices[k];
          onProgress?.({
            done: k + 1,
            total: deadIndices.length,
            current: items[idx].name,
            phase: 'retry',
            round,
          });
          await new Promise((r) => setTimeout(r, 400 * round));
          const retried = await probeOne(items[idx], retrySec);
          if (retried.status !== 'dead') {
            retried.retried = true;
            retried.attempts = round + 1;
            rawResults[idx] = retried;
          } else {
            rawResults[idx].attempts = round + 1;
          }
        }
      }
    }

    const rank = { ok: 0, unknown: 1, blocked: 2, dead: 3 };
    const results = rawResults.sort((a, b) => {
      const d = (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
      if (d !== 0) return d;
      return (a.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.latencyMs ?? Number.MAX_SAFE_INTEGER);
    });

    const summary = {
      total: results.length,
      ok: results.filter((r) => r.status === 'ok').length,
      blocked: results.filter((r) => r.status === 'blocked').length,
      unknown: results.filter((r) => r.status === 'unknown').length,
      dead: results.filter((r) => r.status === 'dead').length,
      uniqueCleanIps: new Set(results.filter((r) => r.status === 'ok' && r.ip).map((r) => r.ip)).size,
    };

    const byName = new Map(results.map((r) => [r.name, r]));
    const listeners = parsed.listeners.map((l) => ({
      ...l,
      scan: byName.get(l.proxy) || null,
    }));

    return {
      success: true,
      scannedAt: Date.now(),
      includeHk,
      summary,
      listeners,
      results,
      recommended: pickRecommendedAssignments(results, parsed.listeners, { preferUniqueIp: true }),
    };
  } catch (err) {
    return { success: false, reason: `节点检测失败：${err?.message || err}` };
  } finally {
    if (child) await waitForExit(child);
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

export async function applyMihomoListeners({
  settings = {},
  assignments = [],
  execProc = execFileAsync,
  fetchFn = fetch,
} = {}) {
  const paths = resolveMihomoPaths(settings);
  if (!paths.configPath || !existsSync(paths.configPath)) {
    return { success: false, reason: `未找到 Mihomo 配置文件：${paths.configPath || '（未配置）'}` };
  }

  const raw = readFileSync(paths.configPath, 'utf8');
  const parsed = parseMihomoConfig(raw, { includeHk: true });
  const validNames = new Set(parsed.allProxyNames);

  let updated;
  try {
    updated = updateMihomoListenersYaml(raw, assignments, validNames);
  } catch (err) {
    return { success: false, reason: err?.message || String(err) };
  }

  const tmpPath = `${paths.configPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, updated.yaml, 'utf8');
    if (paths.mihomoExe && existsSync(paths.mihomoExe)) {
      await execProc(paths.mihomoExe, ['-t', '-d', paths.baseDir, '-f', tmpPath], {
        timeout: 10_000,
        windowsHide: true,
      });
    }
    renameSync(tmpPath, paths.configPath);
  } catch (err) {
    try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    return { success: false, reason: `配置校验或写入失败：${err?.message || err}` };
  }

  let reloaded = false;
  let reloadNote = '（Mihomo 未运行，将在下次启动时生效）';
  try {
    const res = await fetchFn(`${parsed.controllerUrl}/configs?force=true`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: paths.configPath }),
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) {
      reloaded = true;
      reloadNote = '（已热重载生效）';
    } else {
      reloadNote = `（配置已写入，热重载返回 HTTP ${res.status}）`;
    }
  } catch {
    // Mihomo not running or controller unavailable; config is already saved on disk.
  }

  return {
    success: true,
    updatedPorts: updated.updatedPorts,
    reloaded,
    reloadNote,
    listeners: parseMihomoConfig(updated.yaml, { includeHk: true }).listeners,
  };
}
