import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const PORT = 19099;
const __dir = path.dirname(fileURLToPath(import.meta.url));

function loadSubUrl() {
  if (process.env.MIHOMO_SUB_URL) return process.env.MIHOMO_SUB_URL.trim();
  const f = path.join(__dir, 'sub-url.txt');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; }
}

const SUB_URL = loadSubUrl();
const MIHOMO_API = 'http://127.0.0.1:19090';
const MIHOMO_CFG = path.join(__dir, 'config.yaml');
const ROTATOR_PROXIES = path.join(os.homedir(), '.config', 'orca-agy-rotator', 'account-proxies.json');
const GW_SECRETS = path.join(os.homedir(), '.local', 'share', 'magpie-gemini-web', 'secrets.json');
const GW_API = 'http://127.0.0.1:8083';

let subCache = { at: 0, data: null };
let gwCache = { at: 0, data: null };
let sysCache = { at: 0, data: null, refreshing: false };

const TELEMETRY_HOSTS = new Set(['play.googleapis.com', 'firebaselogging-pa.googleapis.com']);
const HIGH_UPLOAD_THRESHOLD_BYTES = 10 * 1024 * 1024;
const MIHOMO_WS_BASE = 'ws://127.0.0.1:19090';
const WS_RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10_000];
const MAX_CHAINS_PER_HOST = 20;

function stripHostPort(rawTarget) {
  const target = String(rawTarget || '').trim();
  if (!target) return '';
  if (target.startsWith('[')) {
    const m = target.match(/^\[([^\]]+)\](?::\d+)?$/);
    return (m ? m[1] : target.slice(1)).toLowerCase();
  }
  const singlePort = target.match(/^([^:]+):\d+$/);
  if (singlePort) return singlePort[1].toLowerCase();
  return target.toLowerCase();
}

export function parseRejectLogPayload(payload) {
  if (typeof payload !== 'string') return null;
  const text = payload.trim();
  if (!text) return null;
  const m = text.match(/^(?:\[[A-Za-z0-9_-]+\]\s+)?\S+\s+-->\s+(\S+)\s+match\s+(.+?)\s+using\s+(REJECT(?:-DROP)?)$/i);
  if (!m) return null;
  const host = stripHostPort(m[1]);
  if (!host) return null;
  const rule = m[2].trim();
  const action = m[3].toUpperCase();
  return { host, rule, action };
}

export function createMihomoStatsTracker({
  now = Date.now,
  maxTrackedConns = 10_000,
  maxTrackedHosts = 500,
} = {}) {
  const safeMaxConns = Math.max(1, Number(maxTrackedConns) || 10_000);
  const safeMaxHosts = Math.max(1, Number(maxTrackedHosts) || 500);

  let startedAt = now();
  let telemetryBlockedCount = 0;
  let lastBlockedAt = 0;
  let uploadTotal = 0;
  let downloadTotal = 0;
  let activeCount = 0;
  let hasConnectionsFrame = false;
  let byInbound = {};
  let byPort = {};
  let activeConnections = [];
  let lastActiveByHost = new Map();
  let lastActiveConnIds = new Set();
  const wsStatus = { connections: false, logs: false };

  const seenConns = new Map();
  const domainTotals = new Map();
  const blockedByHost = new Map();

  function getOrCreateHost(hostKey) {
    let entry = domainTotals.get(hostKey);
    if (!entry) {
      entry = {
        host: hostKey,
        upload: 0,
        download: 0,
        connCount: 0,
        rejectedConnCount: 0,
        blockedCount: 0,
        chains: new Set(),
        telemetry: TELEMETRY_HOSTS.has(hostKey.toLowerCase()),
        lastSeenAt: 0,
        lastBlockedAt: 0,
        lastAction: '',
      };
      domainTotals.set(hostKey, entry);
    }
    return entry;
  }

  function addChain(entry, chain) {
    if (!chain) return;
    if (entry.chains.size >= MAX_CHAINS_PER_HOST && !entry.chains.has(chain)) return;
    entry.chains.add(chain);
  }

  function recordBlockedEvent(hostKey, ts, rule = '', action = 'REJECT') {
    telemetryBlockedCount += 1;
    lastBlockedAt = ts;
    const hostEntry = getOrCreateHost(hostKey);
    hostEntry.blockedCount += 1;
    hostEntry.lastBlockedAt = ts;
    hostEntry.lastSeenAt = Math.max(hostEntry.lastSeenAt, ts);
    hostEntry.lastAction = action;
    addChain(hostEntry, action);

    let b = blockedByHost.get(hostKey);
    if (!b) {
      b = { host: hostKey, count: 0, lastBlockedAt: 0, lastRule: '', lastAction: '' };
      blockedByHost.set(hostKey, b);
    }
    b.count += 1;
    b.lastBlockedAt = ts;
    if (rule) b.lastRule = rule;
    if (action) b.lastAction = action;
  }

  function evictConnsIfNeeded(activeIdSet) {
    if (seenConns.size <= safeMaxConns) return;
    const excess = seenConns.size - safeMaxConns;
    const inactive = [];
    for (const [id, rec] of seenConns.entries()) {
      if (!activeIdSet.has(id)) inactive.push([id, rec.lastSeenAt]);
    }
    inactive.sort((a, b) => a[1] - b[1]);
    let removed = 0;
    for (let i = 0; i < inactive.length && removed < excess; i += 1) {
      seenConns.delete(inactive[i][0]);
      removed += 1;
    }
    if (seenConns.size > safeMaxConns) {
      const remaining = Array.from(seenConns.entries()).sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt);
      for (let i = 0; i < remaining.length && seenConns.size > safeMaxConns; i += 1) {
        seenConns.delete(remaining[i][0]);
      }
    }
  }

  function evictHostsIfNeeded() {
    if (domainTotals.size > safeMaxHosts) {
      const candidates = Array.from(domainTotals.values()).sort((a, b) => {
        const aAct = (lastActiveByHost.get(a.host) || 0) > 0 ? 1 : 0;
        const bAct = (lastActiveByHost.get(b.host) || 0) > 0 ? 1 : 0;
        if (aAct !== bAct) return aAct - bAct;
        const trafficDiff = (a.upload + a.download) - (b.upload + b.download);
        if (trafficDiff !== 0) return trafficDiff;
        return a.lastSeenAt - b.lastSeenAt;
      });
      for (let i = 0; i < candidates.length && domainTotals.size > safeMaxHosts; i += 1) {
        domainTotals.delete(candidates[i].host);
      }
    }
    if (blockedByHost.size > safeMaxHosts) {
      const bCandidates = Array.from(blockedByHost.values()).sort((a, b) => {
        if (a.count !== b.count) return a.count - b.count;
        return a.lastBlockedAt - b.lastBlockedAt;
      });
      for (let i = 0; i < bCandidates.length && blockedByHost.size > safeMaxHosts; i += 1) {
        blockedByHost.delete(bCandidates[i].host);
      }
    }
  }

  function setWsStatus(patch = {}) {
    if (typeof patch.connections === 'boolean') wsStatus.connections = patch.connections;
    if (typeof patch.logs === 'boolean') wsStatus.logs = patch.logs;
    return { ...wsStatus };
  }

  function ingestConnectionsFrame(frame) {
    const ts = now();
    if (frame?.uploadTotal !== undefined && frame?.uploadTotal !== null) {
      uploadTotal = Number(frame.uploadTotal) || 0;
    }
    if (frame?.downloadTotal !== undefined && frame?.downloadTotal !== null) {
      downloadTotal = Number(frame.downloadTotal) || 0;
    }
    hasConnectionsFrame = true;

    const rawConns = Array.isArray(frame?.connections) ? frame.connections : [];
    const nextByInbound = {};
    const nextByPort = {};
    const nextActiveByHost = new Map();
    const nextActiveConnIds = new Set();
    const connsOut = [];

    for (let i = 0; i < rawConns.length; i += 1) {
      const c = rawConns[i];
      if (!c || typeof c !== 'object') continue;
      const inbound = c.metadata?.inboundName || 'unknown';
      const inboundPort = Number(c.metadata?.inboundPort || 0);
      const rawHost = String(c.metadata?.host || c.metadata?.destinationIP || '').trim();
      const hostKey = rawHost ? rawHost.toLowerCase() : '(unknown)';
      const chainsArr = Array.isArray(c.chains) ? c.chains.map(String) : [];
      const chain = chainsArr.join(' → ');
      const upload = Number(c.upload || 0);
      const download = Number(c.download || 0);
      const isRejectChain = chainsArr.some((x) => /^REJECT(?:-|$)/i.test(x.trim()));
      const rejectAction = isRejectChain
        ? (chainsArr.find((x) => /^REJECT(?:-|$)/i.test(x.trim())) || 'REJECT').trim().toUpperCase()
        : '';

      nextByInbound[inbound] = (nextByInbound[inbound] || 0) + 1;
      if (inboundPort > 0) nextByPort[String(inboundPort)] = (nextByPort[String(inboundPort)] || 0) + 1;
      nextActiveByHost.set(hostKey, (nextActiveByHost.get(hostKey) || 0) + 1);

      const connId = String(c.id || '').trim();
      const hostEntry = getOrCreateHost(hostKey);
      let deltaUp = 0;
      let deltaDown = 0;

      if (connId) {
        nextActiveConnIds.add(connId);
        const prev = seenConns.get(connId);
        if (!prev) {
          deltaUp = Math.max(0, upload);
          deltaDown = Math.max(0, download);
          hostEntry.connCount += 1;
          if (isRejectChain) hostEntry.rejectedConnCount += 1;
          let blockedCounted = false;
          if (isRejectChain) {
            if (!wsStatus.logs) {
              recordBlockedEvent(hostKey, ts, '', rejectAction || 'REJECT');
            }
            blockedCounted = true;
          }
          seenConns.set(connId, {
            lastUp: upload,
            lastDown: download,
            host: hostKey,
            chains: chain,
            blocked: isRejectChain,
            counted: true,
            blockedCounted,
            lastSeenAt: ts,
          });
        } else {
          deltaUp = Math.max(0, upload - prev.lastUp);
          deltaDown = Math.max(0, download - prev.lastDown);
          if (!prev.counted) {
            hostEntry.connCount += 1;
            if (isRejectChain) hostEntry.rejectedConnCount += 1;
            prev.counted = true;
          } else if (isRejectChain && !prev.blocked) {
            hostEntry.rejectedConnCount += 1;
          }
          if (isRejectChain && !prev.blockedCounted) {
            if (!wsStatus.logs) {
              recordBlockedEvent(hostKey, ts, '', rejectAction || 'REJECT');
            }
            prev.blockedCounted = true;
          }
          prev.lastUp = upload;
          prev.lastDown = download;
          prev.host = hostKey;
          prev.chains = chain;
          prev.blocked = isRejectChain;
          prev.lastSeenAt = ts;
        }
      } else {
        deltaUp = Math.max(0, upload);
        deltaDown = Math.max(0, download);
        hostEntry.connCount += 1;
        if (isRejectChain) {
          hostEntry.rejectedConnCount += 1;
          if (!wsStatus.logs) recordBlockedEvent(hostKey, ts, '', rejectAction || 'REJECT');
        }
      }

      hostEntry.upload += deltaUp;
      hostEntry.download += deltaDown;
      hostEntry.lastSeenAt = ts;
      addChain(hostEntry, chain);

      connsOut.push({
        host: rawHost,
        inbound,
        inboundPort: inboundPort || null,
        chain,
        upload,
        download,
        blocked: isRejectChain,
      });
    }

    activeCount = connsOut.length;
    byInbound = nextByInbound;
    byPort = nextByPort;
    lastActiveByHost = nextActiveByHost;
    lastActiveConnIds = nextActiveConnIds;
    activeConnections = connsOut.slice(0, 40);

    evictConnsIfNeeded(nextActiveConnIds);
    evictHostsIfNeeded();
  }

  function ingestLogMessage(msg) {
    const payload = typeof msg === 'string' ? msg : msg?.payload;
    const parsed = parseRejectLogPayload(payload);
    if (!parsed) return null;
    recordBlockedEvent(parsed.host, now(), parsed.rule, parsed.action);
    evictHostsIfNeeded();
    return parsed;
  }

  function resetStats() {
    domainTotals.clear();
    blockedByHost.clear();
    for (const [id, rec] of seenConns.entries()) {
      if (!lastActiveConnIds.has(id)) {
        seenConns.delete(id);
      } else {
        rec.counted = false;
      }
    }
    telemetryBlockedCount = 0;
    lastBlockedAt = 0;
    startedAt = now();
    return { startedAt };
  }

  function getSnapshot() {
    const byHost = Array.from(domainTotals.values())
      .map((e) => ({
        host: e.host,
        count: e.connCount,
        activeCount: lastActiveByHost.get(e.host) || 0,
        upload: e.upload,
        download: e.download,
        chains: Array.from(e.chains),
        blocked: (e.connCount === 0 && e.blockedCount > 0) || (e.connCount > 0 && e.rejectedConnCount === e.connCount),
        blockedCount: e.blockedCount,
        telemetry: e.telemetry,
        lastSeenAt: e.lastSeenAt,
      }))
      .sort((a, b) => (b.upload - a.upload) || (b.download - a.download) || (b.blockedCount - a.blockedCount) || (b.count - a.count))
      .slice(0, 30);

    const topBlocked = Array.from(blockedByHost.values())
      .sort((a, b) => (b.count - a.count) || (b.lastBlockedAt - a.lastBlockedAt))
      .slice(0, 10)
      .map((b) => ({ ...b }));

    return {
      byHost,
      telemetryBlockedCount,
      lastBlockedAt,
      blockedByHost: topBlocked,
      startedAt,
      totalHostCount: domainTotals.size,
      wsStatus: { ...wsStatus },
      hasConnectionsFrame,
      uploadTotal,
      downloadTotal,
      activeCount,
      byInbound: { ...byInbound },
      byPort: { ...byPort },
      connections: activeConnections.map((c) => ({ ...c })),
    };
  }

  return {
    ingestConnectionsFrame,
    ingestLogMessage,
    resetStats,
    getSnapshot,
    setWsStatus,
    _debugSizes: () => ({ seenConns: seenConns.size, domainTotals: domainTotals.size, blockedByHost: blockedByHost.size }),
  };
}

const statsTracker = createMihomoStatsTracker();

function startMihomoWsClients(tracker = statsTracker) {
  let stopped = false;
  const activeSockets = new Set();
  const timers = new Set();

  function connectLoop(kind, url, onJson) {
    let attempt = 0;
    let reconnectTimer = null;
    let currentSocket = null;

    function scheduleReconnect() {
      if (stopped || reconnectTimer) return;
      const delay = WS_RECONNECT_DELAYS_MS[Math.min(attempt, WS_RECONNECT_DELAYS_MS.length - 1)];
      attempt += 1;
      reconnectTimer = setTimeout(() => {
        timers.delete(reconnectTimer);
        reconnectTimer = null;
        open();
      }, delay);
      reconnectTimer.unref?.();
      timers.add(reconnectTimer);
    }

    function open() {
      if (stopped) return;
      let ws;
      try {
        ws = new globalThis.WebSocket(url);
      } catch {
        tracker.setWsStatus({ [kind]: false });
        scheduleReconnect();
        return;
      }
      currentSocket = ws;
      activeSockets.add(ws);

      ws.addEventListener('open', () => {
        if (stopped || ws !== currentSocket) return;
        attempt = 0;
        tracker.setWsStatus({ [kind]: true });
      });

      ws.addEventListener('message', (event) => {
        if (stopped || ws !== currentSocket) return;
        try {
          const text = typeof event.data === 'string'
            ? event.data
            : (event.data != null ? Buffer.from(event.data).toString('utf8') : '');
          if (!text) return;
          const parsed = JSON.parse(text);
          onJson(parsed);
        } catch { /* ignore malformed frame */ }
      });

      ws.addEventListener('error', () => {
        if (ws !== currentSocket) return;
        tracker.setWsStatus({ [kind]: false });
      });

      ws.addEventListener('close', () => {
        activeSockets.delete(ws);
        if (ws !== currentSocket) return;
        currentSocket = null;
        tracker.setWsStatus({ [kind]: false });
        scheduleReconnect();
      });
    }

    open();
  }

  connectLoop('connections', `${MIHOMO_WS_BASE}/connections?interval=1000`, (frame) => {
    tracker.ingestConnectionsFrame(frame);
  });
  connectLoop('logs', `${MIHOMO_WS_BASE}/logs?level=info`, (msg) => {
    tracker.ingestLogMessage(msg);
  });

  return () => {
    stopped = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    for (const ws of activeSockets) {
      try { ws.close(); } catch { /* ignore */ }
    }
    activeSockets.clear();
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

/**
 * Parse listeners and sub-rules bindings from Mihomo config.yaml.
 * Supports both legacy `proxy:` bindings and `rule:` -> `sub-rules[rule] MATCH,<proxy>`.
 */
function readListenerBindings() {
  const rawListeners = [];
  const subRules = new Map();
  try {
    const raw = fs.readFileSync(MIHOMO_CFG, 'utf8').replace(/\r\n/g, '\n');
    const lines = raw.split('\n');
    let section = '';
    let cur = null;
    let curRule = null;
    for (const line of lines) {
      if (/^[a-zA-Z0-9_-]+:\s*/.test(line)) {
        if (cur) { rawListeners.push(cur); cur = null; }
        curRule = null;
        const km = line.match(/^([a-zA-Z0-9_-]+):\s*/);
        section = km ? km[1] : '';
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
              curRule = subRules.get(name);
            }
          }
          continue;
        }
        if (!curRule) continue;
        const itemM = line.match(/^\s*-\s+(.+)$/);
        if (!itemM) continue;
        const ruleText = unquoteYaml(itemM[1]).trim();
        const matchM = ruleText.match(/^MATCH\s*,\s*(.+)$/i);
        if (matchM) {
          if (!curRule.match) curRule.match = unquoteYaml(matchM[1]).trim();
          continue;
        }
        const rejM = ruleText.match(/^DOMAIN(?:-SUFFIX)?\s*,\s*([^,\s]+)\s*,\s*REJECT(?:\s*,.*)?$/i);
        if (rejM) {
          const domain = unquoteYaml(rejM[1]).trim().toLowerCase();
          if (domain && !curRule.blockedDomains.includes(domain)) curRule.blockedDomains.push(domain);
          if (domain === 'play.googleapis.com') curRule.telemetryBlocked = true;
        }
        continue;
      }
      if (section !== 'listeners') continue;
      const sm = line.match(/^\s*-\s*name:\s*(.+)$/);
      if (sm) {
        if (cur) rawListeners.push(cur);
        cur = { name: unquoteYaml(sm[1]).trim(), port: null, proxy: '', rule: null, listen: '127.0.0.1' };
        continue;
      }
      if (!cur) continue;
      const kv = line.match(/^\s+([a-zA-Z0-9_-]+):\s*(.+)$/);
      if (!kv) continue;
      const k = kv[1];
      const v = unquoteYaml(kv[2]).trim();
      if (k === 'port') cur.port = Number(v);
      else if (k === 'proxy') cur.proxy = v;
      else if (k === 'rule') cur.rule = v || null;
      else if (k === 'listen') cur.listen = v;
    }
    if (cur) rawListeners.push(cur);
  } catch { /* ignore */ }

  const blockedDomainsSet = new Set();
  const listeners = rawListeners
    .filter((l) => Number.isFinite(l.port) && l.port > 0)
    .map((l) => {
      const ruleName = l.rule || null;
      const sr = ruleName ? subRules.get(ruleName) : null;
      const proxy = l.proxy || sr?.match || '';
      const telemetryBlocked = Boolean(!l.proxy && sr?.telemetryBlocked);
      if (!l.proxy && sr) {
        for (const d of sr.blockedDomains) blockedDomainsSet.add(d);
      }
      return {
        ...l,
        rule: ruleName,
        proxy,
        telemetryBlocked,
      };
    });

  const blockedDomains = Array.from(blockedDomainsSet);
  return {
    listeners,
    subRules: {
      active: listeners.some((l) => l.telemetryBlocked),
      blockedDomainCount: blockedDomains.length,
      blockedDomains,
    },
  };
}

/**
 * Read only safe non-secret listener bindings from Mihomo config.yaml
 * and merge with Orca rotator labels / account counts from account-proxies.json.
 */
function getBindingsInfo() {
  const { listeners, subRules } = readListenerBindings();
  const byInbound = {};
  const byPort = {};

  let rotator = null;
  try {
    rotator = JSON.parse(fs.readFileSync(ROTATOR_PROXIES, 'utf8'));
  } catch { /* ignore */ }

  const poolLabels = {};
  const accountCounts = {};
  for (const item of Array.isArray(rotator?.pool) ? rotator.pool : []) {
    if (item?.url) poolLabels[String(item.url).trim()] = item.label || item.url;
  }
  for (const entry of Object.values(rotator?.accounts || {})) {
    const u = String(entry?.url || '').trim();
    if (!u) continue;
    accountCounts[u] = (accountCounts[u] || 0) + 1;
  }

  const enriched = listeners.map((l) => {
    const url = `http://127.0.0.1:${l.port}`;
    const rec = {
      name: l.name,
      port: l.port,
      url,
      proxy: l.proxy,
      rule: l.rule,
      telemetryBlocked: l.telemetryBlocked,
      label: poolLabels[url] || '',
      accounts: accountCounts[url] || 0,
      isActiveAgy: rotator?.activeProxy?.url === url,
    };
    byInbound[l.name] = rec;
    byPort[String(l.port)] = rec;
    return rec;
  });

  return {
    ok: enriched.length > 0,
    activeAgyUrl: rotator?.activeProxy?.url || '',
    activeAgyLabel: rotator?.activeProxy?.label || '',
    defaultUrl: rotator?.defaultUrl || '',
    defaultAccounts: accountCounts[rotator?.defaultUrl || ''] || 0,
    listeners: enriched,
    subRules,
    byInbound,
    byPort,
  };
}

async function getSubInfo() {
  const now = Date.now();
  if (!SUB_URL) return { ok: false, error: '未配置 MIHOMO_SUB_URL 或 sub-url.txt' };
  if (subCache.data && now - subCache.at < 60_000) return subCache.data;
  try {
    const res = await fetch(SUB_URL, { method: 'HEAD', headers: { 'User-Agent': 'clash.meta/v1.19' }, signal: AbortSignal.timeout(5000) });
    const raw = res.headers.get('subscription-userinfo') || '';
    const pick = (k) => Number((raw.match(new RegExp(`${k}=(\\d+)`)) || [])[1] || 0);
    const upload = pick('upload');
    const download = pick('download');
    const total = pick('total');
    const expire = pick('expire');
    const data = {
      ok: total > 0,
      upload,
      download,
      used: upload + download,
      total,
      remain: Math.max(0, total - upload - download),
      expire: expire > 0 ? new Date(expire * 1000).toISOString() : null,
      updatedAt: new Date().toISOString(),
    };
    subCache = { at: now, data };
    return data;
  } catch (err) {
    return subCache.data ? { ...subCache.data, stale: true, error: String(err.message || err) } : { ok: false, error: String(err.message || err) };
  }
}

async function getMihomoLive(subRulesInfo = null) {
  const subRulesActive = Boolean(subRulesInfo?.active);
  const subRulesBlockedDomainCount = Number(subRulesInfo?.blockedDomainCount || 0);
  const subRulesBlockedDomains = Array.isArray(subRulesInfo?.blockedDomains) ? subRulesInfo.blockedDomains : [];
  const currentSnap = statsTracker.getSnapshot();
  if (currentSnap.wsStatus.connections && currentSnap.hasConnectionsFrame) {
    return {
      ok: true,
      source: 'ws',
      ...currentSnap,
      subRulesActive,
      subRulesBlockedDomainCount,
      subRulesBlockedDomains,
    };
  }
  try {
    const res = await fetch(`${MIHOMO_API}/connections`, { signal: AbortSignal.timeout(2000) });
    const j = await res.json();
    statsTracker.ingestConnectionsFrame(j);
    const snap = statsTracker.getSnapshot();
    return {
      ok: true,
      source: 'poll',
      ...snap,
      subRulesActive,
      subRulesBlockedDomainCount,
      subRulesBlockedDomains,
    };
  } catch (err) {
    const snap = statsTracker.getSnapshot();
    return {
      ok: false,
      source: 'poll',
      error: String(err.message || err),
      ...snap,
      subRulesActive,
      subRulesBlockedDomainCount,
      subRulesBlockedDomains,
    };
  }
}

async function getGeminiWebPool() {
  const now = Date.now();
  if (gwCache.data && now - gwCache.at < 10_000) return gwCache.data;
  try {
    const secrets = JSON.parse(fs.readFileSync(GW_SECRETS, 'utf8'));
    const headers = { Authorization: `Bearer ${secrets.adminToken}` };
    const [pRes, cRes] = await Promise.all([
      fetch(`${GW_API}/admin/api/proxies`, { headers, signal: AbortSignal.timeout(2500) }),
      fetch(`${GW_API}/admin/api/cookies`, { headers, signal: AbortSignal.timeout(2500) }),
    ]);
    const proxies = (await pRes.json()).items || [];
    const cookies = (await cRes.json()).items || [];
    const counts = {};
    for (const c of cookies) {
      const k = String(c.proxy_id || 0);
      counts[k] = (counts[k] || 0) + 1;
    }
    const items = proxies.map((p) => ({
      id: p.id,
      name: p.name,
      url: p.url,
      enabled: p.enabled,
      cookies: counts[String(p.id)] || 0,
      lastUsed: p.last_used || 0,
    }));
    const data = { ok: true, totalCookies: cookies.length, items };
    gwCache = { at: now, data };
    return data;
  } catch (err) {
    return { ok: false, error: String(err.message || err), items: [] };
  }
}

async function collectSystemSnapshot() {
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$procs = @{}
Get-Process | ForEach-Object {
  $procs[[int]$_.Id] = @{ name = $_.ProcessName; path = ($_.Path -replace '\\\\','/'); ws = $_.WorkingSet64 }
}
$allConns = @(Get-NetTCPConnection -State Established)
$tnt = @()
$jp = @()
$conns = $allConns | Where-Object { $_.RemotePort -in 7892,17891,17892,17893,17894 }
foreach ($c in $conns) {
  $oid = [int]$c.OwningProcess
  $p = $procs[$oid]
  $rec = [pscustomobject]@{ pid = $oid; port = $c.RemotePort; name = $(if($p){$p.name}else{'?'}); path = $(if($p){$p.path}else{''}) }
  if ($c.RemotePort -eq 7892) { $tnt += $rec } else { $jp += $rec }
}
$mihomoList = Get-Process -Name 'mihomo' | ForEach-Object {
  [pscustomobject]@{ pid = $_.Id; wsMB = [math]::Round($_.WorkingSet64 / 1MB, 1); isCockpit = ($_.Path -like '*cockpit_tools*') }
}
$cockpitMihomo = @($mihomoList | Where-Object { $_.isCockpit })
$standaloneMihomo = @($mihomoList | Where-Object { -not $_.isCockpit })
$ckPids = @($cockpitMihomo.pid)
$ckOut = @()
if ($ckPids.Count -gt 0) {
  $ckOut = @($allConns | Where-Object { ($ckPids -contains [int]$_.OwningProcess) -and $_.RemoteAddress -notin '127.0.0.1','::1' -and $_.RemotePort -ne 443 })
}
$ckOutGroups = @($ckOut | Group-Object RemoteAddress, RemotePort | Sort-Object Count -Descending | ForEach-Object {
  $parts = $_.Name -split ',\\s*'
  [pscustomobject]@{ target = "$($parts[0]):$($parts[1])"; count = $_.Count; pids = @($_.Group.OwningProcess | ForEach-Object { [int]$_ } | Select-Object -Unique) }
})
$ckToolPids = @(Get-Process -Name 'cockpit-tools' | ForEach-Object { [int]$_.Id })
$ckLocalConns = 0
if ($ckToolPids.Count -gt 0) {
  $ckLocalConns = @($allConns | Where-Object { ($ckToolPids -contains [int]$_.OwningProcess) -and $_.RemoteAddress -eq '127.0.0.1' }).Count
}
$tntGroups = @($tnt | Group-Object name | Sort-Object Count -Descending | ForEach-Object { [pscustomobject]@{ name = $_.Name; count = $_.Count; pids = @($_.Group.pid | Select-Object -Unique) } })
$jpGroups = @($jp | Group-Object name, port | Sort-Object Count -Descending | ForEach-Object {
  $parts = $_.Name -split ',\\s*'
  [pscustomobject]@{ name = $parts[0]; port = [int]$parts[1]; count = $_.Count; pids = @($_.Group.pid | Select-Object -Unique) }
})
$ports = @(Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 7892,8083,3425,17891,17892,17893,17894 } | Select-Object -ExpandProperty LocalPort -Unique | Sort-Object)
[pscustomobject]@{
  tntTotal = $tnt.Count
  tntGroups = $tntGroups
  jpTotal = $jp.Count
  jpGroups = $jpGroups
  cockpitMihomoCount = $cockpitMihomo.Count
  cockpitMihomoMB = [math]::Round((($cockpitMihomo | Measure-Object wsMB -Sum).Sum), 1)
  cockpitOutTotal = $ckOut.Count
  cockpitOutGroups = $ckOutGroups
  cockpitLocalConns = $ckLocalConns
  standaloneMihomoCount = $standaloneMihomo.Count
  standaloneMihomoMB = [math]::Round((($standaloneMihomo | Measure-Object wsMB -Sum).Sum), 1)
  listeningPorts = $ports
} | ConvertTo-Json -Depth 5 -Compress
`;
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { timeout: 10000, maxBuffer: 1024 * 1024, windowsHide: true });
  return JSON.parse(stdout.trim() || '{}');
}

function triggerSysRefresh() {
  if (sysCache.refreshing) return;
  sysCache.refreshing = true;
  void collectSystemSnapshot()
    .then((data) => {
      sysCache = { at: Date.now(), data, refreshing: false };
    })
    .catch(() => {
      sysCache.refreshing = false;
    });
}

async function getSystemSnapshot() {
  const now = Date.now();
  // Stale-while-revalidate: never block /api/status for 3-4s when cached data exists.
  if (sysCache.data) {
    if (now - sysCache.at >= 6000) triggerSysRefresh();
    return sysCache.data;
  }
  try {
    const data = await collectSystemSnapshot();
    sysCache = { at: Date.now(), data, refreshing: false };
    return data;
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Mihomo &amp; 代理分流面板</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0b0f14;
    --surface: #111722;
    --surface-2: #161e2b;
    --surface-hover: #1b2535;
    --border: #233042;
    --border-soft: #1a2433;
    --fg: #e6edf3;
    --fg-sub: #c3cfde;
    --muted: #8494a7;
    --accent: #58a6ff;
    --ok: #3fb950;
    --warn: #d29922;
    --bad: #f85149;
    --tnt: #ffa657;
    --cyan: #39c5cf;
    --radius: 10px;
    --radius-sm: 7px;
    --font-mono: ui-monospace, SFMono-Regular, "Cascadia Code", Consolas, "Liberation Mono", monospace;
  }

  * { box-sizing: border-box; }
  html, body { height: 100%; }
  body {
    margin: 0;
    font: 12.5px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    background:
      radial-gradient(1200px 420px at 18% -12%, rgba(88, 166, 255, 0.065), transparent 60%),
      radial-gradient(900px 360px at 86% -10%, rgba(63, 185, 80, 0.045), transparent 55%),
      var(--bg);
    color: var(--fg);
    overflow-x: hidden;
  }

  /* Custom thin dark scrollbars */
  * {
    scrollbar-width: thin;
    scrollbar-color: #28364b transparent;
  }
  ::-webkit-scrollbar { width: 6px; height: 6px; }
  ::-webkit-scrollbar-track { background: transparent; }
  ::-webkit-scrollbar-thumb { background: #263448; border-radius: 99px; }
  ::-webkit-scrollbar-thumb:hover { background: #384d69; }
  ::-webkit-scrollbar-corner { background: transparent; }

  .page {
    max-width: 1920px;
    margin: 0 auto;
    padding: 12px 16px 14px;
    height: 100vh;
    min-height: 680px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  /* Topbar: single compact ~48px row */
  .topbar {
    flex: 0 0 auto;
    min-height: 48px;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 7px 14px;
    background: rgba(17, 23, 34, 0.94);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    backdrop-filter: blur(8px);
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex-wrap: nowrap;
  }
  .brand h1 {
    font-size: 14.5px;
    font-weight: 650;
    margin: 0;
    letter-spacing: -0.01em;
    white-space: nowrap;
    color: var(--fg);
  }
  .dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--ok);
    box-shadow: 0 0 0 0 rgba(63, 185, 80, 0.55);
    animation: pulse-ok 2.2s ease-out infinite;
    flex-shrink: 0;
  }
  .dot.off {
    background: var(--bad);
    box-shadow: 0 0 0 3px rgba(248, 81, 73, 0.22);
    animation: none;
  }
  @keyframes pulse-ok {
    0% { box-shadow: 0 0 0 0 rgba(63, 185, 80, 0.55); }
    70% { box-shadow: 0 0 0 7px rgba(63, 185, 80, 0); }
    100% { box-shadow: 0 0 0 0 rgba(63, 185, 80, 0); }
  }
  .top-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--muted);
    font-size: 11.5px;
    flex-shrink: 0;
  }
  .ports-list {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex-wrap: nowrap;
  }
  .port-pill {
    font-family: var(--font-mono);
    font-size: 11px;
    padding: 2px 6px;
    border-radius: 5px;
    background: var(--surface-2);
    border: 1px solid var(--border-soft);
    color: #9bb0c7;
    white-space: nowrap;
  }
  .top-sep {
    width: 1px;
    height: 16px;
    background: var(--border);
    flex-shrink: 0;
  }
  .updated-text {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }
  button.btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 11px;
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    color: var(--fg);
    border: 1px solid var(--border);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background .15s, border-color .15s, opacity .15s;
  }
  button.btn:hover { background: var(--surface-hover); border-color: #364a64; }
  button.btn:active { transform: translateY(1px); }
  button.btn:disabled { opacity: 0.6; cursor: default; }
  button.btn-xs {
    height: 22px;
    padding: 0 8px;
    font-size: 11px;
    border-radius: 5px;
  }

  /* Row 1: 4-column compact KPI strip */
  .kpi-grid {
    flex: 0 0 auto;
    display: grid;
    grid-template-columns: repeat(12, minmax(0, 1fr));
    gap: 10px;
  }
  .span-3 { grid-column: span 3; }
  .kpi-card {
    position: relative;
    height: 112px;
    padding: 11px 14px 10px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    min-width: 0;
    overflow: hidden;
  }
  .kpi-card::before {
    content: "";
    position: absolute;
    inset: 0 0 auto 0;
    height: 2px;
    background: var(--kpi-accent, var(--accent));
    opacity: 0.72;
  }
  .kpi-card.kpi-sub { --kpi-accent: linear-gradient(90deg, #2ea043, #58a6ff); }
  .kpi-card.kpi-rate { --kpi-accent: linear-gradient(90deg, #39c5cf, #58a6ff); }
  .kpi-card.kpi-guard { --kpi-accent: var(--ok); }
  .kpi-card.kpi-guard.is-warn { --kpi-accent: var(--warn); }
  .kpi-card.kpi-conc { --kpi-accent: linear-gradient(90deg, #58a6ff, #a371f7); }

  .kpi-top {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .kpi-title {
    font-size: 11.5px;
    font-weight: 600;
    color: var(--muted);
    letter-spacing: 0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kpi-main {
    font-size: 21px;
    font-weight: 700;
    line-height: 1.2;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    display: flex;
    align-items: baseline;
    gap: 7px;
  }
  .kpi-main small {
    font-size: 12px;
    font-weight: 500;
    color: var(--muted);
    letter-spacing: 0;
  }
  .kpi-main.rate-row {
    font-size: 18px;
    gap: 12px;
    font-family: var(--font-mono);
    letter-spacing: -0.03em;
  }
  .rate-up { color: #79c0ff; }
  .rate-down { color: #56d364; }
  .rate-pending { font-family: inherit; font-size: 16px; font-weight: 600; color: var(--muted); letter-spacing: 0; }
  .kpi-main.guard-ok { color: var(--ok); font-size: 19px; }
  .kpi-main.guard-warn { color: var(--warn); font-size: 19px; }
  .kpi-main .main-prefix {
    font-size: 13px;
    font-weight: 500;
    color: var(--fg-sub);
    letter-spacing: 0;
  }

  .bar {
    height: 5px;
    background: #1b2433;
    border-radius: 99px;
    overflow: hidden;
    margin: 1px 0 2px;
  }
  .bar > div {
    height: 100%;
    width: 0%;
    border-radius: 99px;
    background: linear-gradient(90deg, #2ea043, #58a6ff);
    transition: width .3s ease;
  }
  .bar > div.bar-warn { background: linear-gradient(90deg, #d29922, #ffa657); }
  .bar > div.bar-bad { background: linear-gradient(90deg, #f85149, #ff7b72); }

  .kpi-sublines {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 11.5px;
    line-height: 1.35;
    color: var(--muted);
    min-width: 0;
  }
  .kpi-line {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    min-width: 0;
    white-space: nowrap;
  }
  .kpi-line > span {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kpi-line .val {
    color: var(--fg-sub);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .top-host-link {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    color: var(--fg-sub);
    cursor: pointer;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    border-radius: 4px;
    transition: color .15s;
  }
  .top-host-link:hover { color: var(--accent); }
  .top-host-link .mono { overflow: hidden; text-overflow: ellipsis; }

  .kpi-pills {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: nowrap;
    overflow: hidden;
  }
  .mini-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 22px;
    padding: 0 8px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--fg-sub);
    white-space: nowrap;
    cursor: pointer;
    transition: border-color .15s, background .15s;
  }
  .mini-pill:hover { background: var(--surface-hover); border-color: #364a64; }
  .mini-pill.jp { color: #79c0ff; border-color: rgba(88, 166, 255, 0.30); background: rgba(88, 166, 255, 0.08); }
  .mini-pill.tnt { color: var(--tnt); border-color: rgba(255, 166, 87, 0.30); background: rgba(255, 166, 87, 0.08); }
  .mini-pill.ck { color: #9db0c7; border-color: rgba(132, 148, 167, 0.28); background: rgba(132, 148, 167, 0.08); }

  /* Row 2: Main 7:5 Ops Cockpit workspace */
  .workspace {
    flex: 1 1 0;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 7fr) minmax(0, 5fr);
    gap: 10px;
    align-items: stretch;
  }

  .card {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .card-hd {
    flex: 0 0 auto;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    padding: 9px 14px;
    border-bottom: 1px solid var(--border-soft);
    background: rgba(22, 30, 43, 0.55);
  }
  .card-hd h2 {
    margin: 0;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--fg-sub);
    display: flex;
    align-items: center;
    gap: 7px;
    white-space: nowrap;
    min-width: 0;
  }
  .card-hd-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
    min-width: 0;
  }

  /* Segmented Tabs */
  .seg-tabs {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px;
    border-radius: 8px;
    background: var(--bg);
    border: 1px solid var(--border-soft);
    min-width: 0;
  }
  .seg-tab {
    appearance: none;
    border: 0;
    background: transparent;
    color: var(--muted);
    font: inherit;
    font-size: 12px;
    font-weight: 500;
    padding: 5px 11px;
    border-radius: 6px;
    cursor: pointer;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: background .15s, color .15s;
  }
  .seg-tab:hover { color: var(--fg); background: rgba(255, 255, 255, 0.04); }
  .seg-tab.active {
    background: #1d293a;
    color: var(--fg);
    box-shadow: inset 0 0 0 1px rgba(88, 166, 255, 0.35);
  }
  .seg-tab .cnt {
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .seg-tab.active .cnt { color: #79c0ff; }

  .src-tabs-bar {
    flex: 0 0 auto;
    padding: 7px 12px;
    border-bottom: 1px solid var(--border-soft);
    background: rgba(11, 15, 20, 0.32);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .src-tabs-bar .seg-tabs { width: 100%; display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .src-tabs-bar .seg-tab {
    justify-content: center;
    padding: 4px 6px;
    font-size: 11.5px;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Filter box */
  .filter-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }
  .filter-icon {
    position: absolute;
    left: 8px;
    width: 12px;
    height: 12px;
    color: var(--muted);
    pointer-events: none;
  }
  .filter-input {
    width: 268px;
    height: 28px;
    padding: 0 24px 0 26px;
    border-radius: var(--radius-sm);
    background: var(--bg);
    color: var(--fg);
    border: 1px solid var(--border);
    font-size: 12px;
    outline: none;
    transition: border-color .15s, box-shadow .15s;
  }
  .filter-input:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(88, 166, 255, 0.14);
  }
  .filter-input::-webkit-search-cancel-button { display: none; }
  .filter-clear {
    position: absolute;
    right: 5px;
    width: 18px;
    height: 18px;
    border: 0;
    border-radius: 50%;
    background: transparent;
    color: var(--muted);
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    padding: 0;
  }
  .filter-clear:hover { color: var(--fg); background: var(--surface-2); }

  /* Right column vertical stack */
  .right-stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
    min-width: 0;
  }
  .bind-card { flex: 0 0 auto; }
  .bind-wrap { overflow: auto; max-height: 232px; }
  .source-card { flex: 1 1 0; min-height: 0; }

  .tab-panel {
    display: none;
    flex: 1 1 0;
    min-height: 0;
    flex-direction: column;
  }
  .tab-panel.active { display: flex; }

  /* Tables */
  .table-wrap {
    flex: 1 1 0;
    min-height: 0;
    width: 100%;
    overflow: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12.25px;
  }
  thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: #131a27;
    color: var(--muted);
    font-weight: 500;
    font-size: 11px;
    letter-spacing: 0.02em;
    text-align: left;
    padding: 8px 12px;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  tbody td {
    padding: 8px 12px;
    border-bottom: 1px solid var(--border-soft);
    white-space: nowrap;
    vertical-align: middle;
  }
  tbody tr:last-child td { border-bottom: none; }
  tbody tr:hover td { background: rgba(255, 255, 255, 0.03); }
  tbody tr.clickable { cursor: pointer; }
  tbody tr.clickable:hover td { background: rgba(88, 166, 255, 0.075); }
  tbody tr.clickable:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }
  tbody tr.active-row td { background: rgba(63, 185, 80, 0.09); }
  tbody tr.active-row:hover td { background: rgba(63, 185, 80, 0.13); }
  tbody tr.host-telemetry td { background: rgba(248, 81, 73, 0.11); }
  tbody tr.host-telemetry:hover td { background: rgba(248, 81, 73, 0.16); }
  tbody tr.host-blocked td { background: rgba(63, 185, 80, 0.06); }
  tbody tr.host-high-up td { background: rgba(210, 153, 34, 0.095); }
  tbody tr.host-high-up:hover td { background: rgba(210, 153, 34, 0.145); }
  tbody tr.conn-blocked td { background: rgba(63, 185, 80, 0.055); }
  tbody tr.conn-telemetry td { background: rgba(248, 81, 73, 0.095); }

  th.num, td.num { text-align: right; font-variant-numeric: tabular-nums; }
  .empty-cell {
    color: var(--muted);
    text-align: center;
    padding: 46px 12px !important;
    font-size: 12px;
  }
  .mono { font-family: var(--font-mono); font-variant-numeric: tabular-nums; }
  .muted { color: var(--muted); }
  .truncate { max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
  .host-cell { max-width: 360px; }
  .host-inner { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .host-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .drill-hint {
    color: var(--muted);
    font-size: 11px;
    opacity: 0;
    transition: opacity .15s;
    flex-shrink: 0;
  }
  tbody tr.clickable:hover .drill-hint { opacity: 0.9; color: var(--accent); }
  .up-val { font-weight: 650; color: var(--fg); }
  .up-val.high { color: #f0b72f; }
  .up-val.danger { color: #ff7b72; }

  /* Upload share mini bar */
  .pct-cell {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
    min-width: 126px;
  }
  .pct-track {
    width: 74px;
    height: 5px;
    border-radius: 99px;
    background: #1b2433;
    overflow: hidden;
    flex-shrink: 0;
  }
  .pct-fill {
    height: 100%;
    border-radius: 99px;
    background: linear-gradient(90deg, #388bfd, #58a6ff);
  }
  .pct-fill.high { background: linear-gradient(90deg, #d29922, #ffa657); }
  .pct-fill.danger { background: linear-gradient(90deg, #f85149, #ff7b72); }
  .pct-fill.blocked { background: #3fb950; opacity: 0.7; }
  .pct-num { width: 42px; text-align: right; font-size: 11.5px; color: var(--muted); }

  /* Shield dot for sub-rules per listener */
  .shield-dot {
    display: inline-block;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    margin-right: 6px;
    vertical-align: middle;
    flex-shrink: 0;
  }
  .shield-dot.on {
    background: var(--ok);
    box-shadow: 0 0 0 2px rgba(63, 185, 80, 0.22);
  }
  .shield-dot.off {
    background: transparent;
    border: 1.5px solid #59697f;
  }
  .legend-dot {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
  }

  /* Tags / Badges */
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 1px 7px;
    border-radius: 99px;
    font-size: 10.5px;
    font-weight: 550;
    line-height: 1.5;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--fg-sub);
    white-space: nowrap;
    flex-shrink: 0;
  }
  .tag.tnt { color: var(--tnt); border-color: rgba(255, 166, 87, 0.35); background: rgba(255, 166, 87, 0.09); }
  .tag.jp { color: #79c0ff; border-color: rgba(88, 166, 255, 0.34); background: rgba(88, 166, 255, 0.09); }
  .tag.ok { color: var(--ok); border-color: rgba(63, 185, 80, 0.36); background: rgba(63, 185, 80, 0.09); }
  .tag.warn { color: var(--warn); border-color: rgba(210, 153, 34, 0.42); background: rgba(210, 153, 34, 0.11); }
  .tag.bad { color: var(--bad); border-color: rgba(248, 81, 73, 0.38); background: rgba(248, 81, 73, 0.10); }
  .tag.muted { color: var(--muted); border-color: var(--border-soft); }

  /* Subtle footer strip inside main card */
  .card-ft {
    flex: 0 0 auto;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 5px 14px;
    border-top: 1px solid var(--border-soft);
    background: rgba(11, 15, 20, 0.32);
    font-size: 11px;
    color: var(--muted);
  }
  .card-ft-right {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }
  .ws-acc-status {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .ws-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    flex-shrink: 0;
    background: var(--warn);
  }
  .ws-dot.on {
    background: var(--ok);
    box-shadow: 0 0 0 2px rgba(63, 185, 80, 0.22);
  }
  .conn-active {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    margin-left: 4px;
    font-size: 11px;
    color: var(--ok);
    font-weight: 500;
  }
  .conn-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
    background: var(--ok);
    flex-shrink: 0;
  }
  .ck-summary-line {
    flex: 0 0 auto;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 6px 12px;
    border-bottom: 1px solid var(--border-soft);
    background: rgba(22, 30, 43, 0.32);
    font-size: 11.5px;
    color: var(--muted);
  }

  /* Responsive: < 1240px switches smoothly to stacked single-column layout */
  @media (max-width: 1239px) {
    html, body { height: auto; }
    .page {
      height: auto;
      min-height: 100vh;
      padding: 12px;
    }
    .topbar {
      flex-wrap: wrap;
      min-height: 0;
    }
    .brand { flex-wrap: wrap; }
    .span-3 { grid-column: span 6; }
    .kpi-card { height: auto; min-height: 108px; }
    .workspace {
      grid-template-columns: minmax(0, 1fr);
      flex: none;
    }
    .right-stack {
      height: auto;
    }
    .source-card,
    .tab-panel {
      flex: none;
    }
    .main-card .table-wrap,
    .source-card .table-wrap {
      max-height: 460px;
      flex: none;
    }
    .bind-wrap { max-height: 280px; }
    .host-cell { max-width: 240px; }
  }

  @media (max-width: 760px) {
    .span-3 { grid-column: span 12; }
    .top-meta { flex-wrap: wrap; }
    .top-sep { display: none; }
    .card-hd.main-hd {
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
    }
    .filter-wrap, .filter-input { width: 100%; }
    .kpi-pills { flex-wrap: wrap; }
    .src-tabs-bar .seg-tabs { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .host-cell { max-width: 180px; }
    .truncate { max-width: 160px; }
  }
</style>
</head>
<body>
<div class="page">
  <!-- Compact Topbar (~48px) -->
  <header class="topbar">
    <div class="brand">
      <span class="dot" id="liveDot" title="面板连接状态"></span>
      <h1>Mihomo &amp; 代理分流面板</h1>
      <span class="tag jp" id="activeAgyInfo" style="display:none"></span>
      <span class="tag warn" id="telemetryRuleBadge">检测中</span>
    </div>
    <div class="top-meta">
      <span id="portsInfo" class="ports-list"></span>
      <span class="top-sep"></span>
      <span id="updatedAt" class="updated-text">加载中...</span>
      <button class="btn" id="refreshBtn" type="button">立即刷新</button>
    </div>
  </header>

  <!-- Row 1: 4-Column Compact KPI Strip (~112px) -->
  <section class="kpi-grid" aria-label="核心指标概览">
    <article class="kpi-card kpi-sub span-3">
      <div class="kpi-top">
        <span class="kpi-title">悠兔订阅总流量</span>
        <span class="tag jp" id="subPoolTag">独立池</span>
      </div>
      <div class="kpi-main" id="subUsed">--</div>
      <div>
        <div class="bar"><div id="subBar"></div></div>
        <div class="kpi-sublines">
          <div class="kpi-line"><span>↑ / ↓</span><span class="val" id="subDetail">-- / --</span></div>
          <div class="kpi-line"><span id="subRemainMeta">余 -- · --</span><span class="val" id="subPctMeta">--%</span></div>
        </div>
      </div>
    </article>

    <article class="kpi-card kpi-rate span-3">
      <div class="kpi-top">
        <span class="kpi-title">实时速率与本次累计</span>
        <span class="tag ok" id="mihomoBadge">检测中</span>
      </div>
      <div class="kpi-main rate-row" id="liveRate"><span class="rate-pending">测速中…</span></div>
      <div class="kpi-sublines">
        <div class="kpi-line"><span>本次累计</span><span class="val" id="liveTraffic">↑ -- / ↓ --</span></div>
        <div class="kpi-line"><span id="stInfo">独立内核 -- 进程 · -- MB</span></div>
      </div>
    </article>

    <article class="kpi-card kpi-guard is-warn span-3" id="guardCard">
      <div class="kpi-top">
        <span class="kpi-title">遥测防偷跑守卫</span>
        <span class="tag warn" id="guardModeTag">sub-rules</span>
      </div>
      <div class="kpi-main guard-warn" id="guardMain">检测中…</div>
      <div class="kpi-sublines">
        <div class="kpi-line"><span id="telemetryBlockedLabel">累计拦截遥测</span><span id="telemetryBlockedBadge" class="val">0 次</span></div>
        <div class="kpi-line"><span id="topHostPeek" class="top-host-link" title="后台累计 Top 1 上传域名">Top 1: —</span></div>
      </div>
    </article>

    <article class="kpi-card kpi-conc span-3">
      <div class="kpi-top">
        <span class="kpi-title">分流并发概览</span>
        <span class="tag muted" id="liveActiveBadge">19090</span>
      </div>
      <div class="kpi-main"><span class="main-prefix">活跃连接</span><span id="kpiActiveCount">0</span><small>条</small></div>
      <div class="kpi-pills">
        <button type="button" class="mini-pill jp" data-jump-src="jp" id="pillJp">悠兔端口 0</button>
        <button type="button" class="mini-pill tnt" data-jump-src="tnt" id="pillTnt">TNTCloud 0</button>
        <button type="button" class="mini-pill ck" data-jump-src="ck" id="pillCk">Cockpit 0 进程 (0 MB)</button>
      </div>
    </article>
  </section>

  <!-- Row 2: 7:5 Ops Cockpit Workspace -->
  <main class="workspace">
    <!-- Left Span-7: Traffic & Connection Monitoring Center -->
    <section class="card main-card" aria-label="流量与连接监控中心">
      <header class="card-hd main-hd">
        <div class="seg-tabs" role="tablist" aria-label="监控视图切换">
          <button type="button" role="tab" class="seg-tab active" id="tabBtnByHost" data-main-tab="byHost" aria-selected="true">
            域名上传榜（防偷跑） <span class="cnt" id="hostTabCount">(0)</span>
          </button>
          <button type="button" role="tab" class="seg-tab" id="tabBtnConns" data-main-tab="conns" aria-selected="false">
            活跃连接明细 <span class="cnt" id="connTabCount">(0)</span>
          </button>
        </div>
        <div class="card-hd-right">
          <span class="tag muted mono" id="filterMatchTag" style="display:none"></span>
          <div class="filter-wrap">
            <svg class="filter-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
              <circle cx="7" cy="7" r="4.5"></circle>
              <path d="M10.5 10.5L14 14" stroke-linecap="round"></path>
            </svg>
            <input id="connFilter" class="filter-input" type="search" placeholder="筛选域名 / 端口 / 节点..." autocomplete="off" />
            <button id="connFilterClear" class="filter-clear" type="button" title="清空筛选 (Esc)" style="display:none">×</button>
          </div>
        </div>
      </header>

      <!-- Tab 1: By-Host Upload Leaderboard -->
      <div class="tab-panel active" id="panelByHost" role="tabpanel" aria-labelledby="tabBtnByHost">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>域名</th>
                <th class="num">上传占比</th>
                <th class="num">连接数</th>
                <th class="num">上传</th>
                <th class="num">下载</th>
                <th>出口节点</th>
              </tr>
            </thead>
            <tbody id="byHostBody"><tr><td colspan="6" class="empty-cell">暂无累计域名记录</td></tr></tbody>
          </table>
        </div>
        <div class="card-ft">
          <span class="ws-acc-status" id="wsAccStatus" title="提示：点击任意域名行可自动跳转至「活跃连接明细」并填入筛选词"><span class="ws-dot" id="wsAccDot"></span><span id="wsAccText">后台 WS 初始化中…</span></span>
          <span class="card-ft-right">
            <span class="mono" id="byHostTotalMeta">汇总 ↑ 0 B / ↓ 0 B</span>
            <button class="btn btn-xs" id="resetStatsBtn" type="button" title="清空域名上传榜与拦截累计（活跃连接从当前字节重算增量）">清空累计</button>
          </span>
        </div>
      </div>

      <!-- Tab 2: Active Connections Detail -->
      <div class="tab-panel" id="panelConns" role="tabpanel" aria-labelledby="tabBtnConns">
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>目标域名</th>
                <th>入口端口</th>
                <th>当前节点</th>
                <th class="num">流量 (↑ / ↓)</th>
              </tr>
            </thead>
            <tbody id="connBody"><tr><td colspan="4" class="empty-cell">当前无活跃连接</td></tr></tbody>
          </table>
        </div>
        <div class="card-ft">
          <span id="connFootHint">显示独立 Mihomo (19090) 实时目标连接（最多 40 条）</span>
          <span class="tag ok mono" id="connTotal">0 条</span>
        </div>
      </div>
    </section>

    <!-- Right Span-5: Stacked Listener Bindings + 4-in-1 Source Detail -->
    <aside class="right-stack">
      <!-- Right Card 1: Compact Listener Bindings -->
      <section class="card bind-card" aria-label="Mihomo 端口实时节点绑定">
        <header class="card-hd">
          <h2>Mihomo 端口 ↔ 实时节点绑定</h2>
          <div class="card-hd-right">
            <span class="legend-dot" title="绿色圆点代表该端口已挂载 sub-rules 遥测拦截护盾"><span class="shield-dot on" style="margin-right:2px"></span>护盾</span>
            <span class="tag jp" id="bindCount">0 端口</span>
          </div>
        </header>
        <div class="bind-wrap">
          <table>
            <thead>
              <tr>
                <th>端口</th>
                <th>当前节点</th>
                <th>标签</th>
                <th class="num">账号</th>
                <th class="num">连接</th>
              </tr>
            </thead>
            <tbody id="bindBody"><tr><td colspan="5" class="empty-cell">加载中...</td></tr></tbody>
          </table>
        </div>
      </section>

      <!-- Right Card 2: 4-in-1 Segmented Source Detail -->
      <section class="card source-card" aria-label="分流来源明细">
        <header class="card-hd">
          <h2>分流来源明细</h2>
          <div class="card-hd-right">
            <span class="tag muted mono" id="srcMetaBadge">0 条</span>
          </div>
        </header>
        <div class="src-tabs-bar">
          <div class="seg-tabs" role="tablist" aria-label="分流来源切换">
            <button type="button" role="tab" class="seg-tab active" data-src-tab="jp" id="srcTabJp" aria-selected="true">
              悠兔端口 <span class="cnt" id="jpTotal">(0)</span>
            </button>
            <button type="button" role="tab" class="seg-tab" data-src-tab="tnt" id="srcTabTnt" aria-selected="false">
              TNTCloud <span class="cnt" id="tntTotal">(0)</span>
            </button>
            <button type="button" role="tab" class="seg-tab" data-src-tab="gw" id="srcTabGw" aria-selected="false">
              Cookie池 <span class="cnt" id="gwTabCount">(0)</span>
            </button>
            <button type="button" role="tab" class="seg-tab" data-src-tab="ck" id="srcTabCk" aria-selected="false">
              Cockpit隧道 <span class="cnt" id="ckOutTotal">(0)</span>
            </button>
          </div>
        </div>

        <div class="tab-panel active" id="srcPanelJp" role="tabpanel" aria-labelledby="srcTabJp">
          <div class="table-wrap">
            <table>
              <thead><tr><th>进程</th><th>端口</th><th>绑定节点</th><th class="num">连接数</th></tr></thead>
              <tbody id="jpBody"><tr><td colspan="4" class="empty-cell">当前无活跃连接</td></tr></tbody>
            </table>
          </div>
        </div>

        <div class="tab-panel" id="srcPanelTnt" role="tabpanel" aria-labelledby="srcTabTnt">
          <div class="table-wrap">
            <table>
              <thead><tr><th>进程</th><th class="num">连接数</th><th>PID</th></tr></thead>
              <tbody id="tntBody"><tr><td colspan="3" class="empty-cell">当前无活跃连接</td></tr></tbody>
            </table>
          </div>
        </div>

        <div class="tab-panel" id="srcPanelGw" role="tabpanel" aria-labelledby="srcTabGw">
          <div class="ck-summary-line">
            <span>Gemini Web (8083) Cookie 绑定分布</span>
            <span class="mono" id="gwTotal">共 0 个 Cookie</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>代理</th><th>端口</th><th>实时节点</th><th class="num">Cookie</th><th class="num">状态</th></tr></thead>
              <tbody id="gwBody"><tr><td colspan="5" class="empty-cell">加载中...</td></tr></tbody>
            </table>
          </div>
        </div>

        <div class="tab-panel" id="srcPanelCk" role="tabpanel" aria-labelledby="srcTabCk">
          <div class="ck-summary-line">
            <span>Cockpit → 悠兔节点出站隧道</span>
            <span class="mono" id="ckLocalInfo">本地连接 0</span>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>节点入口</th><th class="num">隧道</th><th class="num">PID</th></tr></thead>
              <tbody id="ckOutBody"><tr><td colspan="3" class="empty-cell">当前无出站隧道连接</td></tr></tbody>
            </table>
          </div>
        </div>
      </section>
    </aside>
  </main>
</div>

<script>
const HIGH_UP_BYTES = ${HIGH_UPLOAD_THRESHOLD_BYTES};
const STORAGE_MAIN_TAB = 'mihomo.dash.mainTab';
const STORAGE_SRC_TAB = 'mihomo.dash.srcTab';
const VALID_MAIN_TABS = new Set(['byHost', 'conns']);
const VALID_SRC_TABS = new Set(['jp', 'tnt', 'gw', 'ck']);

const safeGet = (k, fallback) => {
  try { return localStorage.getItem(k) || fallback; } catch { return fallback; }
};
const safeSet = (k, v) => {
  try { localStorage.setItem(k, v); } catch { /* ignore */ }
};

let lastData = null;
let refreshing = false;
let prevTrafficSample = null;
let lastRates = null;
let mainTab = safeGet(STORAGE_MAIN_TAB, 'byHost');
if (!VALID_MAIN_TABS.has(mainTab)) mainTab = 'byHost';
let srcTab = safeGet(STORAGE_SRC_TAB, 'jp');
if (!VALID_SRC_TABS.has(srcTab)) srcTab = 'jp';

const fmtB = (b) => {
  b = Number(b || 0);
  if (b >= 1073741824) return (b / 1073741824).toFixed(3) + ' GB';
  if (b >= 1048576) return (b / 1048576).toFixed(2) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return Math.round(b) + ' B';
};
const fmtBCompact = (b) => {
  b = Number(b || 0);
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return Math.round(b) + ' B';
};
const fmtRate = (bps) => {
  bps = Math.max(0, Number(bps || 0));
  if (bps >= 1073741824) return (bps / 1073741824).toFixed(2) + ' GB/s';
  if (bps >= 1048576) return (bps / 1048576).toFixed(2) + ' MB/s';
  if (bps >= 1024) return (bps / 1024).toFixed(1) + ' KB/s';
  return Math.round(bps) + ' B/s';
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const badgeProc = (name) => {
  const n = String(name || '');
  if (/chatgpt/i.test(n)) return 'ChatGPT';
  if (/codex/i.test(n)) return 'Codex';
  if (/^agy$/i.test(n)) return 'Antigravity (agy)';
  if (/gemini-web2api/i.test(n)) return 'Gemini Web Backend';
  if (/magpie-bun/i.test(n)) return 'Magpie Plugin';
  if (/orca/i.test(n)) return 'Orca';
  return n;
};
const portFromUrl = (u) => {
  const m = String(u || '').match(/:(\\d+)/);
  return m ? m[1] : '';
};
const isTelemetryHost = (host) => /^(play|firebaselogging-pa)\\.googleapis\\.com$/i.test(String(host || ''));
const fmtTimeHM = (ts) => {
  const n = Number(ts || 0);
  if (!Number.isFinite(n) || n <= 0) return '--:--';
  return new Date(n).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
};
const fmtTimeHMS = (ts) => {
  const n = Number(ts || 0);
  if (!Number.isFinite(n) || n <= 0) return '--:--:--';
  return new Date(n).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
};

function getFilterQuery() {
  return (document.getElementById('connFilter')?.value || '').trim();
}

function updateFilterClearUi() {
  const q = getFilterQuery();
  const clearBtn = document.getElementById('connFilterClear');
  if (clearBtn) clearBtn.style.display = q ? 'inline-flex' : 'none';
}

function setMainTab(tab, { persist = true } = {}) {
  if (!VALID_MAIN_TABS.has(tab)) tab = 'byHost';
  mainTab = tab;
  if (persist) safeSet(STORAGE_MAIN_TAB, tab);

  document.querySelectorAll('[data-main-tab]').forEach((btn) => {
    const active = btn.getAttribute('data-main-tab') === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.getElementById('panelByHost').classList.toggle('active', tab === 'byHost');
  document.getElementById('panelConns').classList.toggle('active', tab === 'conns');
  if (lastData) renderMainPanels(lastData);
}

function updateSrcMetaBadge(d) {
  const badge = document.getElementById('srcMetaBadge');
  if (!badge) return;
  if (srcTab === 'jp') {
    badge.textContent = (d?.sys?.jpTotal ?? 0) + ' 条连接';
    badge.className = 'tag jp mono';
  } else if (srcTab === 'tnt') {
    badge.textContent = (d?.sys?.tntTotal ?? 0) + ' 条连接';
    badge.className = 'tag tnt mono';
  } else if (srcTab === 'gw') {
    badge.textContent = (d?.gw?.totalCookies ?? 0) + ' 个 Cookie';
    badge.className = 'tag muted mono';
  } else {
    badge.textContent = (d?.sys?.cockpitOutTotal ?? 0) + ' 条隧道';
    badge.className = 'tag jp mono';
  }
}

function setSrcTab(tab, { persist = true } = {}) {
  if (!VALID_SRC_TABS.has(tab)) tab = 'jp';
  srcTab = tab;
  if (persist) safeSet(STORAGE_SRC_TAB, tab);

  document.querySelectorAll('[data-src-tab]').forEach((btn) => {
    const active = btn.getAttribute('data-src-tab') === tab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  document.getElementById('srcPanelJp').classList.toggle('active', tab === 'jp');
  document.getElementById('srcPanelTnt').classList.toggle('active', tab === 'tnt');
  document.getElementById('srcPanelGw').classList.toggle('active', tab === 'gw');
  document.getElementById('srcPanelCk').classList.toggle('active', tab === 'ck');
  updateSrcMetaBadge(lastData);
}

function drillToHost(host) {
  const clean = String(host || '').trim();
  if (!clean || clean === '(unknown)') return;
  const input = document.getElementById('connFilter');
  if (input) input.value = clean;
  updateFilterClearUi();
  setMainTab('conns');
  if (input) input.focus();
}

function updateLiveRate(live) {
  const rateEl = document.getElementById('liveRate');
  if (!live?.ok) {
    prevTrafficSample = null;
    lastRates = null;
    rateEl.innerHTML = '<span class="rate-pending">等待内核在线…</span>';
    return;
  }
  const now = performance.now();
  const up = Number(live.uploadTotal || 0);
  const down = Number(live.downloadTotal || 0);

  if (!prevTrafficSample || up < prevTrafficSample.up || down < prevTrafficSample.down) {
    prevTrafficSample = { at: now, up, down };
    lastRates = null;
    rateEl.innerHTML = '<span class="rate-pending">测速中…</span>';
    return;
  }

  const dtSec = (now - prevTrafficSample.at) / 1000;
  if (dtSec >= 0.4) {
    lastRates = {
      upBps: (up - prevTrafficSample.up) / dtSec,
      downBps: (down - prevTrafficSample.down) / dtSec,
    };
    prevTrafficSample = { at: now, up, down };
  }

  if (!lastRates) {
    rateEl.innerHTML = '<span class="rate-pending">测速中…</span>';
    return;
  }
  rateEl.innerHTML =
    '<span class="rate-up">↑ ' + esc(fmtRate(lastRates.upBps)) + '</span>'
    + '<span class="rate-down">↓ ' + esc(fmtRate(lastRates.downBps)) + '</span>';
}

function renderConnections(d, qLower) {
  const bind = d?.bindings || { byInbound: {}, byPort: {} };
  const byPort = bind.byPort || {};
  const byInbound = bind.byInbound || {};
  const allConns = d?.live?.connections || [];
  const rows = allConns.map((c) => {
    const b = byInbound[c.inbound] || (c.inboundPort ? byPort[String(c.inboundPort)] : null);
    const portLabel = b ? ':' + b.port : (c.inboundPort ? ':' + c.inboundPort : c.inbound);
    const nodeLabel = c.chain || b?.proxy || '—';
    return {
      host: c.host || '',
      portLabel,
      nodeLabel,
      upload: Number(c.upload || 0),
      download: Number(c.download || 0),
      blocked: Boolean(c.blocked),
    };
  }).filter((r) => !qLower || (r.host + ' ' + r.portLabel + ' ' + r.nodeLabel + (r.blocked ? ' reject' : '')).toLowerCase().includes(qLower));

  const total = d?.live?.activeCount ?? allConns.length;
  document.getElementById('connTabCount').textContent = '(' + total + ')';
  document.getElementById('connTotal').textContent = qLower ? (rows.length + ' / ' + total + ' 条') : (total + ' 条');
  document.getElementById('connBody').innerHTML = rows.length
    ? rows.map((r) => {
        const unblockedTel = !r.blocked && isTelemetryHost(r.host);
        const badge = r.blocked
          ? '<span class="tag ok">REJECT</span>'
          : (unblockedTel ? '<span class="tag bad">遥测未拦</span>' : '');
        const rowCls = r.blocked ? 'conn-blocked' : (unblockedTel ? 'conn-telemetry' : '');
        return '<tr class="' + rowCls + '">'
          + '<td class="mono host-cell"><div class="host-inner"><span class="host-text" title="' + esc(r.host) + '">' + esc(r.host || '(unknown)') + '</span>' + badge + '</div></td>'
          + '<td class="mono muted">' + esc(r.portLabel) + '</td>'
          + '<td class="truncate" title="' + esc(r.nodeLabel) + '">' + esc(r.nodeLabel) + '</td>'
          + '<td class="num mono muted">↑ ' + esc(fmtB(r.upload)) + ' / ↓ ' + esc(fmtB(r.download)) + '</td>'
          + '</tr>';
      }).join('')
    : '<tr><td colspan="4" class="empty-cell">' + (qLower ? '无匹配连接' : '当前无活跃连接') + '</td></tr>';

  return { shown: rows.length, total: allConns.length };
}

function renderByHost(d, qLower) {
  const allRows = d?.live?.byHost || [];
  const totalHostCount = Number(d?.live?.totalHostCount ?? allRows.length);
  const wsConnOnline = Boolean(d?.live?.wsStatus?.connections);
  const startedLabel = fmtTimeHM(d?.live?.startedAt);
  const wsAccDot = document.getElementById('wsAccDot');
  const wsAccText = document.getElementById('wsAccText');
  if (wsAccDot) wsAccDot.className = 'ws-dot' + (wsConnOnline ? ' on' : '');
  if (wsAccText) {
    wsAccText.textContent = (wsConnOnline ? '后台 WS 累计中' : '轮询回落')
      + '（始于 ' + startedLabel + ' · ' + totalHostCount + ' 域名）';
  }

  let sumUp = 0;
  let sumDown = 0;
  for (const h of allRows) {
    sumUp += Number(h.upload || 0);
    sumDown += Number(h.download || 0);
  }

  document.getElementById('hostTabCount').textContent = '(' + totalHostCount + ')';
  document.getElementById('byHostTotalMeta').textContent = '榜单汇总 ↑ ' + fmtB(sumUp) + ' / ↓ ' + fmtB(sumDown);

  const activePortsByHost = new Map();
  const bind = d?.bindings || { byInbound: {}, byPort: {} };
  for (const c of (d?.live?.connections || [])) {
    const hKey = String(c.host || '').trim().toLowerCase();
    if (!hKey) continue;
    const b = bind.byInbound?.[c.inbound] || (c.inboundPort ? bind.byPort?.[String(c.inboundPort)] : null);
    const p = b ? ':' + b.port : (c.inboundPort ? ':' + c.inboundPort : '');
    if (!p) continue;
    if (!activePortsByHost.has(hKey)) activePortsByHost.set(hKey, []);
    activePortsByHost.get(hKey).push(p);
  }

  const rows = allRows.filter((h) => {
    if (!qLower) return true;
    const chainsText = Array.isArray(h.chains) ? h.chains.join(' / ') : '';
    const portsText = (activePortsByHost.get(String(h.host || '').toLowerCase()) || []).join(' ');
    const blockedCnt = Number(h.blockedCount || 0);
    const kw = [
      h.host || '',
      portsText,
      chainsText,
      h.blocked || blockedCnt > 0 ? 'reject 已拦截' : '',
      !h.blocked && isTelemetryHost(h.host) ? '遥测未拦 telemetry' : '',
      !h.blocked && Number(h.upload || 0) >= HIGH_UP_BYTES ? '高上传 high' : '',
    ].join(' ').toLowerCase();
    return kw.includes(qLower);
  });

  document.getElementById('byHostBody').innerHTML = rows.length
    ? rows.map((h) => {
        const up = Number(h.upload || 0);
        const down = Number(h.download || 0);
        const blockedCnt = Number(h.blockedCount || 0);
        const totalCnt = Number(h.count || 0);
        const activeCnt = Number(h.activeCount || 0);
        const pct = sumUp > 0 ? Math.min(100, (up / sumUp) * 100) : 0;
        const isTel = isTelemetryHost(h.host);
        const isHighUp = up >= HIGH_UP_BYTES;
        let rowCls = 'clickable';
        let badge = '';
        let fillCls = '';
        let upCls = '';
        if (h.blocked) {
          rowCls += ' host-blocked';
          badge = '<span class="tag ok">REJECT</span>';
          fillCls = 'blocked';
        } else if (isTel) {
          rowCls += ' host-telemetry';
          badge = '<span class="tag bad">遥测未拦</span>';
          fillCls = 'danger';
          upCls = 'danger';
        } else if (isHighUp) {
          rowCls += ' host-high-up';
          badge = '<span class="tag warn">高上传</span>';
          fillCls = 'high';
          upCls = 'high';
        }
        const blockedBadge = blockedCnt > 0
          ? '<span class="tag ok">已拦截 ' + blockedCnt + ' 次</span>'
          : '';
        const chainsText = Array.isArray(h.chains) && h.chains.length ? h.chains.join(' / ') : '—';
        const hostText = String(h.host || '(unknown)');
        const canDrill = hostText !== '(unknown)';
        const countHtml = activeCnt > 0
          ? totalCnt + ' <span class="conn-active"><span class="conn-dot"></span>(' + activeCnt + ' 活跃)</span>'
          : String(totalCnt);
        const tabAttr = canDrill ? ' tabindex="0" data-host="' + esc(hostText) + '" title="点击查看 ' + esc(hostText) + ' 的活跃连接"' : '';
        return '<tr class="' + (canDrill ? rowCls : rowCls.replace('clickable', '').trim()) + '"' + tabAttr + '>'
          + '<td class="mono host-cell"><div class="host-inner"><span class="host-text" title="' + esc(hostText) + '">' + esc(hostText) + '</span>' + badge + blockedBadge + (canDrill ? '<span class="drill-hint">↗</span>' : '') + '</div></td>'
          + '<td class="num"><div class="pct-cell"><div class="pct-track"><div class="pct-fill ' + fillCls + '" style="width:' + (pct > 0 ? Math.max(2, pct) : 0).toFixed(1) + '%"></div></div><span class="pct-num mono">' + pct.toFixed(1) + '%</span></div></td>'
          + '<td class="num mono">' + countHtml + '</td>'
          + '<td class="num mono"><span class="up-val ' + upCls + '">' + esc(fmtB(up)) + '</span></td>'
          + '<td class="num mono muted">' + esc(fmtB(down)) + '</td>'
          + '<td class="truncate" title="' + esc(chainsText) + '">' + esc(chainsText) + '</td>'
          + '</tr>';
      }).join('')
    : '<tr><td colspan="6" class="empty-cell">' + (qLower ? '无匹配域名' : '暂无累计域名记录') + '</td></tr>';

  return { shown: rows.length, total: allRows.length };
}

function renderMainPanels(d) {
  const qLower = getFilterQuery().toLowerCase();
  const hostRes = renderByHost(d, qLower);
  const connRes = renderConnections(d, qLower);
  const matchTag = document.getElementById('filterMatchTag');
  if (matchTag) {
    if (qLower) {
      const r = mainTab === 'byHost' ? hostRes : connRes;
      matchTag.textContent = '命中 ' + r.shown + ' / ' + r.total;
      matchTag.style.display = 'inline-flex';
    } else {
      matchTag.style.display = 'none';
    }
  }
}

function renderGuard(d) {
  const ruleBadge = document.getElementById('telemetryRuleBadge');
  const blockedLabel = document.getElementById('telemetryBlockedLabel');
  const blockedBadge = document.getElementById('telemetryBlockedBadge');
  const guardCard = document.getElementById('guardCard');
  const guardMain = document.getElementById('guardMain');
  const guardModeTag = document.getElementById('guardModeTag');
  const topHostPeek = document.getElementById('topHostPeek');

  const active = Boolean(d?.live?.subRulesActive);
  const domainCnt = Number(d?.live?.subRulesBlockedDomainCount || 0);
  const domains = Array.isArray(d?.live?.subRulesBlockedDomains) ? d.live.subRulesBlockedDomains : [];
  const blockedCnt = Number(d?.live?.telemetryBlockedCount || 0);
  const logsWsOnline = Boolean(d?.live?.wsStatus?.logs);
  const topBlocked = (d?.live?.blockedByHost || [])[0] || null;
  const lastBlockedTs = Number(d?.live?.lastBlockedAt || topBlocked?.lastBlockedAt || 0);

  ruleBadge.className = 'tag ' + (active ? 'ok' : 'warn');
  ruleBadge.textContent = active
    ? ('遥测拦截已开启' + (domainCnt > 0 ? ' · ' + domainCnt + ' 域名' : ''))
    : '未开启拦截';
  ruleBadge.title = domains.length ? ('已配置 REJECT 域名: ' + domains.join(', ')) : '';

  guardCard.classList.toggle('is-warn', !active);
  guardMain.className = 'kpi-main ' + (active ? 'guard-ok' : 'guard-warn');
  guardMain.textContent = active
    ? ('已保护' + (domainCnt > 0 ? '（' + domainCnt + ' 域名）' : ''))
    : '未开启拦截';
  guardMain.title = domains.length ? ('已配置 REJECT: ' + domains.join(', ')) : '请在 Mihomo sub-rules 中配置遥测 REJECT 规则';

  guardModeTag.className = 'tag ' + (active ? 'ok' : 'warn');
  guardModeTag.textContent = active ? 'sub-rules' : '风险';

  if (blockedCnt > 0) {
    const topPart = topBlocked?.host ? (' · ' + topBlocked.host) : '';
    const timePart = lastBlockedTs > 0 ? (' · ' + fmtTimeHMS(lastBlockedTs)) : '';
    if (blockedLabel) {
      blockedLabel.textContent = '拦截' + topPart + timePart;
      blockedLabel.title = topBlocked?.host
        ? ('Top 拦截: ' + topBlocked.host + ' (' + topBlocked.count + ' 次)' + (lastBlockedTs > 0 ? ' · 最近 ' + fmtTimeHMS(lastBlockedTs) : ''))
        : '累计拦截遥测次数';
    }
    blockedBadge.textContent = blockedCnt + ' 次';
    blockedBadge.style.color = 'var(--ok)';
  } else {
    if (blockedLabel) {
      blockedLabel.textContent = '累计拦截遥测';
      blockedLabel.title = logsWsOnline ? '后台 /logs WS 监听中，暂无拦截记录' : '日志 WS 暂未连接，使用轮询兜底';
    }
    blockedBadge.textContent = (logsWsOnline ? '后台 WS 监听中' : '日志 WS 离线') + ' · 0 次';
    blockedBadge.style.color = 'var(--muted)';
  }

  const topHost = (d?.live?.byHost || [])[0];
  if (topHost && topHost.host) {
    const hName = String(topHost.host);
    const hUp = fmtBCompact(topHost.upload);
    topHostPeek.setAttribute('data-host', hName === '(unknown)' ? '' : hName);
    topHostPeek.title = '累计 Top 1 上传域名: ' + hName + ' · ↑ ' + fmtB(topHost.upload) + (hName !== '(unknown)' ? '（点击查看连接）' : '');
    topHostPeek.innerHTML = '<span>Top 1:</span> <span class="mono">' + esc(hName) + '</span> <span class="muted">· ' + esc(hUp) + '</span>';
  } else {
    topHostPeek.setAttribute('data-host', '');
    topHostPeek.title = '暂无累计上传域名';
    topHostPeek.textContent = 'Top 1: 暂无累计上传';
  }
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const refreshBtn = document.getElementById('refreshBtn');
  if (refreshBtn) refreshBtn.disabled = true;
  try {
    const res = await fetch('/api/status', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    lastData = d;

    const bind = d.bindings || { listeners: [], byInbound: {}, byPort: {} };
    const byPort = bind.byPort || {};
    const liveByPort = d.live?.byPort || {};

    // Topbar
    document.getElementById('liveDot').className = 'dot';
    document.getElementById('updatedAt').textContent = new Date().toLocaleTimeString('zh-CN', { hour12: false }) + ' · 5s';

    const ports = d.sys?.listeningPorts || [];
    document.getElementById('portsInfo').innerHTML = ports.length
      ? ports.map((p) => '<span class="port-pill">:' + p + '</span>').join('')
      : '<span class="muted">无监听端口</span>';

    const agyEl = document.getElementById('activeAgyInfo');
    if (bind.activeAgyUrl) {
      const activePort = portFromUrl(bind.activeAgyUrl);
      const activeNode = activePort && byPort[activePort] ? ' → ' + byPort[activePort].proxy : '';
      agyEl.textContent = 'agy 出口: ' + (bind.activeAgyLabel || bind.activeAgyUrl) + activeNode;
      agyEl.style.display = 'inline-flex';
    } else {
      agyEl.style.display = 'none';
    }

    // KPI 1: Subscription traffic
    const ls = bind.listeners || [];
    document.getElementById('subPoolTag').textContent = ls.length + ' 独立端口';
    if (d.sub?.ok) {
      const pct = d.sub.total ? ((d.sub.used / d.sub.total) * 100) : 0;
      const totalGb = d.sub.total / 1073741824;
      const totalLabel = Math.abs(totalGb - Math.round(totalGb)) < 0.05 ? totalGb.toFixed(0) : totalGb.toFixed(1);
      document.getElementById('subUsed').innerHTML = esc(fmtBCompact(d.sub.used)) + ' <small>/ ' + totalLabel + ' GB</small>';
      const barEl = document.getElementById('subBar');
      barEl.style.width = Math.min(100, Math.max(0.5, pct)).toFixed(2) + '%';
      barEl.className = pct >= 90 ? 'bar-bad' : (pct >= 70 ? 'bar-warn' : '');
      document.getElementById('subDetail').textContent = '↑ ' + fmtBCompact(d.sub.upload) + ' / ↓ ' + fmtBCompact(d.sub.download);
      document.getElementById('subRemainMeta').textContent =
        '余 ' + fmtBCompact(d.sub.remain) + ' · ' + (d.sub.expire ? d.sub.expire.slice(0, 10) : '--');
      document.getElementById('subPctMeta').textContent = pct.toFixed(1) + '%';
    } else {
      document.getElementById('subUsed').innerHTML = '--';
      document.getElementById('subBar').style.width = '0%';
      document.getElementById('subDetail').textContent = d.sub?.error ? String(d.sub.error) : '订阅信息暂不可用';
      document.getElementById('subRemainMeta').textContent = '余 -- · --';
      document.getElementById('subPctMeta').textContent = '--%';
    }

    // KPI 2: Real-time rate & totals
    updateLiveRate(d.live);
    const stN = d.sys?.standaloneMihomoCount ?? 0;
    const stMB = d.sys?.standaloneMihomoMB ?? 0;
    const ckN = d.sys?.cockpitMihomoCount ?? 0;
    const ckMB = d.sys?.cockpitMihomoMB ?? 0;
    document.getElementById('mihomoBadge').textContent = stN > 0 ? '运行中' : '未启动';
    document.getElementById('mihomoBadge').className = 'tag ' + (stN > 0 ? 'ok' : 'bad');
    document.getElementById('liveTraffic').textContent = '↑ ' + fmtB(d.live?.uploadTotal) + ' / ↓ ' + fmtB(d.live?.downloadTotal);
    const stEl = document.getElementById('stInfo');
    stEl.textContent = '独立内核 ' + stN + ' 进程 · ' + stMB + ' MB';
    stEl.title = '独立 Mihomo: ' + stN + ' 进程 / ' + stMB + ' MB；Cockpit 内置内核: ' + ckN + ' 进程 / ' + ckMB + ' MB';

    // KPI 3: Guard
    renderGuard(d);

    // KPI 4: Concurrency overview
    const activeCnt = Number(d.live?.activeCount ?? 0);
    const jpCnt = Number(d.sys?.jpTotal ?? 0);
    const tntCnt = Number(d.sys?.tntTotal ?? 0);
    document.getElementById('kpiActiveCount').textContent = String(activeCnt);
    const liveBadgeEl = document.getElementById('liveActiveBadge');
    const wsConnOn = Boolean(d.live?.wsStatus?.connections);
    liveBadgeEl.textContent = d.live?.ok ? (wsConnOn ? '19090 WS' : '19090 轮询') : '19090 离线';
    liveBadgeEl.className = 'tag ' + (d.live?.ok ? (wsConnOn ? 'ok' : 'warn') : 'bad');
    document.getElementById('pillJp').textContent = '悠兔端口 ' + jpCnt;
    document.getElementById('pillTnt').textContent = 'TNTCloud ' + tntCnt;
    document.getElementById('pillCk').textContent = 'Cockpit ' + ckN + ' 进程 (' + ckMB + ' MB)';

    // Right Card 1: Listener bindings
    document.getElementById('bindCount').textContent = ls.length + ' 端口';
    document.getElementById('bindBody').innerHTML = ls.length
      ? ls.map((l) => {
          const cls = l.isActiveAgy ? 'active-row' : '';
          const tag = l.isActiveAgy ? ' <span class="tag ok">agy</span>' : '';
          const shield = l.telemetryBlocked
            ? '<span class="shield-dot on" title="已开启 sub-rules 遥测拦截护盾"></span>'
            : '<span class="shield-dot off" title="未开启 sub-rules 遥测拦截护盾"></span>';
          const cnt = liveByPort[String(l.port)] || d.live?.byInbound?.[l.name] || 0;
          return '<tr class="' + cls + '">'
            + '<td class="mono">' + shield + '<strong>:' + l.port + '</strong>' + tag + '</td>'
            + '<td class="truncate" style="max-width:170px" title="' + esc(l.proxy || '—') + '">' + esc(l.proxy || '—') + '</td>'
            + '<td class="muted truncate" style="max-width:120px" title="' + esc(l.label || '—') + '">' + esc(l.label || '—') + '</td>'
            + '<td class="num mono">' + l.accounts + '</td>'
            + '<td class="num mono"><strong>' + cnt + '</strong></td>'
            + '</tr>';
        }).join('')
      : '<tr><td colspan="5" class="empty-cell">未读取到 config.yaml listeners</td></tr>';

    // Right Card 2: 4-in-1 Source Detail
    const jpG = d.sys?.jpGroups || [];
    document.getElementById('jpTotal').textContent = '(' + jpCnt + ')';
    document.getElementById('jpBody').innerHTML = jpG.length
      ? jpG.map((g) => {
          const b = byPort[String(g.port)];
          return '<tr>'
            + '<td>' + esc(badgeProc(g.name)) + '</td>'
            + '<td class="mono muted">:' + g.port + '</td>'
            + '<td class="truncate" style="max-width:180px" title="' + esc(b?.proxy || '—') + '">' + esc(b?.proxy || '—') + '</td>'
            + '<td class="num mono"><strong>' + g.count + '</strong></td>'
            + '</tr>';
        }).join('')
      : '<tr><td colspan="4" class="empty-cell">当前无活跃连接</td></tr>';

    const tntG = d.sys?.tntGroups || [];
    document.getElementById('tntTotal').textContent = '(' + tntCnt + ')';
    document.getElementById('tntBody').innerHTML = tntG.length
      ? tntG.map((g) => '<tr>'
          + '<td>' + esc(badgeProc(g.name)) + '</td>'
          + '<td class="num mono"><strong>' + g.count + '</strong></td>'
          + '<td class="mono muted truncate" style="max-width:190px" title="' + esc((g.pids || []).join(', ')) + '">' + esc((g.pids || []).join(', ')) + '</td>'
          + '</tr>').join('')
      : '<tr><td colspan="3" class="empty-cell">当前无活跃连接</td></tr>';

    const gw = d.gw?.items || [];
    document.getElementById('gwTabCount').textContent = '(' + gw.length + ')';
    document.getElementById('gwTotal').textContent = '共 ' + (d.gw?.totalCookies ?? 0) + ' 个 Cookie';
    document.getElementById('gwBody').innerHTML = gw.length
      ? gw.map((p) => {
          const pt = portFromUrl(p.url);
          const b = pt && byPort[pt];
          const nodeName = b ? b.proxy : (pt === '7892' ? 'TNTCloud' : '—');
          return '<tr>'
            + '<td class="truncate" style="max-width:140px" title="' + esc(b?.label || p.name) + '">' + esc(b?.label || p.name) + '</td>'
            + '<td class="mono muted">:' + esc(pt || p.url) + '</td>'
            + '<td class="truncate" style="max-width:150px" title="' + esc(nodeName) + '">' + esc(nodeName) + '</td>'
            + '<td class="num mono"><strong>' + p.cookies + '</strong></td>'
            + '<td class="num"><span class="tag ' + (p.enabled ? 'ok' : 'bad') + '">' + (p.enabled ? '启用' : '禁用') + '</span></td>'
            + '</tr>';
        }).join('')
      : '<tr><td colspan="5" class="empty-cell">' + (d.gw?.error ? esc(d.gw.error) : '无可用代理记录') + '</td></tr>';

    const ckG = d.sys?.cockpitOutGroups || [];
    const ckOutCnt = Number(d.sys?.cockpitOutTotal ?? 0);
    document.getElementById('ckOutTotal').textContent = '(' + ckOutCnt + ')';
    document.getElementById('ckLocalInfo').textContent = '本地连接 ' + (d.sys?.cockpitLocalConns ?? 0);
    document.getElementById('ckOutBody').innerHTML = ckG.length
      ? ckG.map((g) => '<tr>'
          + '<td class="mono">' + esc(g.target) + '</td>'
          + '<td class="num mono"><strong>' + g.count + '</strong></td>'
          + '<td class="num mono muted">' + (g.pids || []).length + '</td>'
          + '</tr>').join('')
      : '<tr><td colspan="3" class="empty-cell">当前无出站隧道连接</td></tr>';

    updateSrcMetaBadge(d);
    renderMainPanels(d);
  } catch (e) {
    document.getElementById('liveDot').className = 'dot off';
    document.getElementById('updatedAt').textContent = '刷新失败';
    document.getElementById('updatedAt').title = String(e);
  } finally {
    refreshing = false;
    if (refreshBtn) refreshBtn.disabled = false;
  }
}

// Event bindings
document.getElementById('refreshBtn').addEventListener('click', refresh);

const resetStatsBtn = document.getElementById('resetStatsBtn');
if (resetStatsBtn) {
  resetStatsBtn.addEventListener('click', async () => {
    if (resetStatsBtn.disabled) return;
    resetStatsBtn.disabled = true;
    const origText = resetStatsBtn.textContent;
    resetStatsBtn.textContent = '清空中…';
    try {
      const res = await fetch('/api/reset-stats', { method: 'POST' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      resetStatsBtn.title = '已清空累计统计';
      await refresh();
      resetStatsBtn.textContent = origText;
    } catch (err) {
      resetStatsBtn.textContent = '清空失败';
      resetStatsBtn.title = String(err);
      setTimeout(() => {
        resetStatsBtn.textContent = origText;
      }, 1800);
    } finally {
      resetStatsBtn.disabled = false;
    }
  });
}

document.querySelectorAll('[data-main-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setMainTab(btn.getAttribute('data-main-tab')));
});

document.querySelectorAll('[data-src-tab]').forEach((btn) => {
  btn.addEventListener('click', () => setSrcTab(btn.getAttribute('data-src-tab')));
});

document.querySelectorAll('[data-jump-src]').forEach((pill) => {
  pill.addEventListener('click', () => setSrcTab(pill.getAttribute('data-jump-src')));
});

document.getElementById('byHostBody').addEventListener('click', (e) => {
  const tr = e.target.closest('tr[data-host]');
  if (tr) drillToHost(tr.getAttribute('data-host'));
});
document.getElementById('byHostBody').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const tr = e.target.closest('tr[data-host]');
  if (!tr) return;
  e.preventDefault();
  drillToHost(tr.getAttribute('data-host'));
});

document.getElementById('topHostPeek').addEventListener('click', (e) => {
  const host = e.currentTarget.getAttribute('data-host');
  if (host) drillToHost(host);
});

const filterInput = document.getElementById('connFilter');
filterInput.addEventListener('input', () => {
  updateFilterClearUi();
  if (lastData) renderMainPanels(lastData);
});
filterInput.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && filterInput.value) {
    filterInput.value = '';
    updateFilterClearUi();
    if (lastData) renderMainPanels(lastData);
  }
});
document.getElementById('connFilterClear').addEventListener('click', () => {
  filterInput.value = '';
  updateFilterClearUi();
  if (lastData) renderMainPanels(lastData);
  filterInput.focus();
});

// Apply persisted tabs before first fetch
setMainTab(mainTab, { persist: false });
setSrcTab(srcTab, { persist: false });
updateFilterClearUi();

refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 5000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
</script>
</body>
</html>`;

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const argPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === argPath.toLowerCase()
    : selfPath === argPath;
}

function isLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(`http://${raw}`);
    const h = parsed.hostname.toLowerCase();
    const isLoop = h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
    if (!isLoop) return false;
    const p = parsed.port || '80';
    return p === String(PORT);
  } catch {
    return false;
  }
}

function isAllowedLocalPost(req) {
  const host = String(req.headers.host || '').trim();
  if (!isLoopbackHostHeader(host)) return false;
  const secFetchSite = String(req.headers['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const origin = req.headers.origin;
  if (origin !== undefined) {
    try {
      const originUrl = new URL(String(origin));
      if (originUrl.protocol !== 'http:') return false;
      if (originUrl.host.toLowerCase() !== host.toLowerCase()) return false;
    } catch {
      return false;
    }
  } else if (req.headers.referer !== undefined) {
    try {
      const refUrl = new URL(String(req.headers.referer));
      if (refUrl.protocol !== 'http:') return false;
      if (refUrl.host.toLowerCase() !== host.toLowerCase()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function startDashboardServer() {
  const stopWs = startMihomoWsClients(statsTracker);
  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url || '/', `http://127.0.0.1:${PORT}`).pathname;
    if (pathname === '/api/reset-stats') {
      if (req.method !== 'POST') {
        res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
        return;
      }
      if (!isAllowedLocalPost(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'Forbidden' }));
        return;
      }
      const { startedAt } = statsTracker.resetStats();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, startedAt }));
      return;
    }
    if (pathname === '/api/status') {
      const bindings = getBindingsInfo();
      const [sub, live, gw, sys] = await Promise.all([
        getSubInfo(),
        getMihomoLive(bindings.subRules),
        getGeminiWebPool(),
        getSystemSnapshot(),
      ]);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ sub, live, gw, sys, bindings }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(HTML);
  });

  const shutdown = () => {
    stopWs();
    server.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Mihomo Dashboard listening at http://127.0.0.1:${PORT}`);
  });
}

if (isMainModule()) {
  startDashboardServer();
}
