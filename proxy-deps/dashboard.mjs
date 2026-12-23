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

function unquoteYaml(raw) {
  const s = String(raw ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'");
  }
  return s;
}

/**
 * Read only safe non-secret listener bindings from Mihomo config.yaml
 * and merge with Orca rotator labels / account counts from account-proxies.json.
 */
function getBindingsInfo() {
  const listeners = [];
  const byInbound = {};
  const byPort = {};

  try {
    const raw = fs.readFileSync(MIHOMO_CFG, 'utf8').replace(/\r\n/g, '\n');
    const lines = raw.split('\n');
    let inListeners = false;
    let cur = null;
    for (const line of lines) {
      if (/^[a-zA-Z0-9_-]+:\s*/.test(line)) {
        if (cur) { listeners.push(cur); cur = null; }
        inListeners = /^listeners:\s*$/.test(line);
        continue;
      }
      if (!inListeners) continue;
      const sm = line.match(/^\s*-\s*name:\s*(.+)$/);
      if (sm) {
        if (cur) listeners.push(cur);
        cur = { name: unquoteYaml(sm[1]).trim(), port: null, proxy: '', listen: '127.0.0.1' };
        continue;
      }
      if (!cur) continue;
      const kv = line.match(/^\s+([a-zA-Z0-9_-]+):\s*(.+)$/);
      if (!kv) continue;
      const k = kv[1];
      const v = unquoteYaml(kv[2]).trim();
      if (k === 'port') cur.port = Number(v);
      else if (k === 'proxy') cur.proxy = v;
      else if (k === 'listen') cur.listen = v;
    }
    if (cur) listeners.push(cur);
  } catch { /* ignore */ }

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

  const enriched = listeners
    .filter((l) => Number.isFinite(l.port) && l.port > 0)
    .map((l) => {
      const url = `http://127.0.0.1:${l.port}`;
      const rec = {
        name: l.name,
        port: l.port,
        url,
        proxy: l.proxy,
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

async function getMihomoLive() {
  try {
    const res = await fetch(`${MIHOMO_API}/connections`, { signal: AbortSignal.timeout(2000) });
    const j = await res.json();
    const byInbound = {};
    const byPort = {};
    const conns = (j.connections || []).map((c) => {
      const inbound = c.metadata?.inboundName || 'unknown';
      const inboundPort = Number(c.metadata?.inboundPort || 0);
      byInbound[inbound] = (byInbound[inbound] || 0) + 1;
      if (inboundPort > 0) byPort[String(inboundPort)] = (byPort[String(inboundPort)] || 0) + 1;
      return {
        host: c.metadata?.host || c.metadata?.destinationIP || '',
        inbound,
        inboundPort: inboundPort || null,
        chain: (c.chains || []).join(' → '),
        upload: c.upload || 0,
        download: c.download || 0,
      };
    });
    return {
      ok: true,
      uploadTotal: j.uploadTotal || 0,
      downloadTotal: j.downloadTotal || 0,
      activeCount: conns.length,
      byInbound,
      byPort,
      connections: conns.slice(0, 40),
    };
  } catch (err) {
    return { ok: false, error: String(err.message || err), activeCount: 0, byInbound: {}, byPort: {}, connections: [] };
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
<title>Mihomo & 代理分流实时面板</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #0b0f14;
    --surface: #121821;
    --surface-2: #171f2b;
    --border: #253041;
    --border-soft: #1c2432;
    --fg: #e6edf3;
    --muted: #8b98a9;
    --accent: #58a6ff;
    --ok: #3fb950;
    --warn: #d29922;
    --bad: #f85149;
    --tnt: #ffa657;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 16px 20px 28px;
    font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    background: var(--bg);
    color: var(--fg);
    overflow-x: hidden;
  }
  .page { max-width: 1720px; margin: 0 auto; }

  /* Top bar */
  .topbar {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    padding: 12px 16px;
    margin-bottom: 14px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
  }
  .brand { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
  .brand h1 { font-size: 16px; font-weight: 650; margin: 0; letter-spacing: -0.01em; }
  .dot {
    width: 9px; height: 9px; border-radius: 50%; display: inline-block;
    background: var(--ok); box-shadow: 0 0 0 3px rgba(63,185,80,0.18); flex-shrink: 0;
  }
  .dot.off { background: var(--bad); box-shadow: 0 0 0 3px rgba(248,81,73,0.2); }
  .top-meta { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; color: var(--muted); font-size: 12px; }
  .ports-list { display: inline-flex; gap: 4px; flex-wrap: wrap; align-items: center; }
  .port-pill {
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace;
    font-size: 11px; padding: 1px 6px; border-radius: 5px;
    background: var(--surface-2); border: 1px solid var(--border-soft); color: var(--muted);
  }
  button.btn {
    background: var(--surface-2); color: var(--fg); border: 1px solid var(--border);
    border-radius: 7px; padding: 5px 11px; cursor: pointer; font-size: 12px; font-weight: 500;
    transition: background .15s, border-color .15s;
  }
  button.btn:hover { background: #222d3d; border-color: #3a4a63; }

  /* 12-column balanced grid */
  .grid {
    display: grid;
    grid-template-columns: repeat(12, minmax(0, 1fr));
    gap: 12px;
    align-items: stretch;
  }
  .span-3 { grid-column: span 3; }
  .span-4 { grid-column: span 4; }
  .span-5 { grid-column: span 5; }
  .span-6 { grid-column: span 6; }
  .span-8 { grid-column: span 8; }
  .span-12 { grid-column: span 12; }

  @media (max-width: 1320px) {
    .span-3, .span-4 { grid-column: span 6; }
    .span-5, .span-6, .span-8 { grid-column: span 12; }
  }
  @media (max-width: 780px) {
    body { padding: 12px; }
    .span-3, .span-4, .span-5, .span-6, .span-8, .span-12 { grid-column: span 12; }
  }

  /* Cards */
  .card {
    display: flex;
    flex-direction: column;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 14px 16px;
    min-width: 0;
  }
  .card-hd {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 10px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--border-soft);
  }
  .card-hd h2 {
    font-size: 13px; font-weight: 600; margin: 0; color: #c9d4e3;
    display: flex; align-items: center; gap: 6px; min-width: 0;
  }
  .card-hd-right { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }

  /* Metrics */
  .big { font-size: 24px; font-weight: 700; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; margin: 2px 0 6px; }
  .big small { font-size: 13px; font-weight: 500; color: var(--muted); }
  .bar { height: 7px; background: var(--surface-2); border-radius: 99px; overflow: hidden; margin: 4px 0 10px; }
  .bar > div { height: 100%; background: linear-gradient(90deg, #2ea043, #58a6ff); border-radius: 99px; transition: width .25s ease; }
  .kv-list { display: flex; flex-direction: column; gap: 7px; margin-top: 2px; }
  .kv { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 12.5px; }
  .kv .k { color: var(--muted); }
  .kv .v { font-variant-numeric: tabular-nums; }
  .divider { height: 1px; background: var(--border-soft); margin: 8px 0; }

  /* Tags */
  .tag {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 1px 8px; border-radius: 99px; font-size: 11px; font-weight: 500;
    border: 1px solid var(--border); background: var(--surface-2);
    white-space: nowrap; flex-shrink: 0;
  }
  .tag.tnt { color: var(--tnt); border-color: rgba(255,166,87,0.35); background: rgba(255,166,87,0.08); }
  .tag.jp { color: #79c0ff; border-color: rgba(88,166,255,0.35); background: rgba(88,166,255,0.08); }
  .tag.ok { color: var(--ok); border-color: rgba(63,185,80,0.35); background: rgba(63,185,80,0.08); }
  .tag.bad { color: var(--bad); border-color: rgba(248,81,73,0.35); background: rgba(248,81,73,0.08); }
  .tag.muted { color: var(--muted); }

  /* Tables */
  .table-wrap { width: 100%; overflow-x: auto; overflow-y: auto; max-height: 270px; flex: 1; }
  .table-wrap.tall { max-height: 320px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  thead th {
    position: sticky; top: 0; z-index: 1; background: var(--surface);
    color: var(--muted); font-weight: 500; font-size: 11.5px;
    text-align: left; padding: 6px 10px 6px 0; border-bottom: 1px solid var(--border);
    white-space: nowrap;
  }
  tbody td {
    padding: 6px 10px 6px 0; border-bottom: 1px solid var(--border-soft);
    white-space: nowrap; vertical-align: middle;
  }
  tbody tr:last-child td { border-bottom: none; }
  tbody tr:hover td { background: rgba(255,255,255,0.025); }
  tbody tr.active-row td { background: rgba(88,166,255,0.08); }
  th.num, td.num { text-align: right; padding-right: 4px; font-variant-numeric: tabular-nums; }
  th.num + th:not(.num), td.num + td:not(.num) { padding-left: 16px; }
  .empty-cell { color: var(--muted); text-align: center; padding: 18px 0 !important; font-size: 12px; }
  .mono { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-variant-numeric: tabular-nums; }
  .muted { color: var(--muted); }
  .truncate { max-width: 240px; overflow: hidden; text-overflow: ellipsis; }

  /* Filter input */
  .filter-input {
    width: 170px; padding: 3px 8px; border-radius: 6px;
    background: var(--bg); color: var(--fg); border: 1px solid var(--border);
    font-size: 12px; outline: none;
  }
  .filter-input:focus { border-color: var(--accent); }
</style>
</head>
<body>
<div class="page">
  <header class="topbar">
    <div class="brand">
      <span class="dot" id="liveDot"></span>
      <h1>Mihomo &amp; 代理分流实时面板</h1>
      <span class="tag jp" id="activeAgyInfo" style="display:none"></span>
    </div>
    <div class="top-meta">
      <span id="portsInfo" class="ports-list"></span>
      <span id="updatedAt">加载中...</span>
      <button class="btn" onclick="refresh()">立即刷新</button>
    </div>
  </header>

  <main class="grid">
    <!-- Row 1: 3 + 3 + 6 = 12 -->
    <section class="card span-3">
      <div class="card-hd">
        <h2>悠兔订阅总流量</h2>
        <span class="tag jp" id="subPoolTag">独立池</span>
      </div>
      <div class="big" id="subUsed">--</div>
      <div class="bar"><div id="subBar" style="width:0%"></div></div>
      <div class="kv-list">
        <div class="kv"><span class="k">上传 / 下载</span><span class="v mono" id="subDetail">--</span></div>
        <div class="kv"><span class="k">剩余流量</span><span class="v mono" id="subRemain">--</span></div>
        <div class="kv"><span class="k">到期 / 已用占比</span><span class="v mono" id="subExpirePct">--</span></div>
      </div>
    </section>

    <section class="card span-3">
      <div class="card-hd">
        <h2>Mihomo 内核进程状态</h2>
        <span class="tag ok" id="mihomoBadge">检测中</span>
      </div>
      <div class="kv-list">
        <div class="kv"><span class="k">独立 Mihomo (17891–17894)</span><strong class="v mono" id="stInfo">--</strong></div>
        <div class="kv"><span class="k">Cockpit 内置隧道内核</span><strong class="v mono" id="ckInfo">--</strong></div>
        <div class="divider"></div>
        <div class="kv"><span class="k">独立内核本次累计</span><span class="v mono" id="liveTraffic">--</span></div>
        <div class="kv"><span class="k">独立内核活跃连接</span><span class="v mono" id="liveActive">--</span></div>
      </div>
    </section>

    <section class="card span-6">
      <div class="card-hd">
        <h2>Mihomo 端口 ↔ 实时节点绑定 <span class="muted" style="font-weight:400">(同步 config.yaml)</span></h2>
        <span class="tag jp" id="bindCount">0 端口</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>端口</th><th>当前节点</th><th>插件标签</th><th class="num">绑定账号</th><th class="num">连接数</th></tr></thead>
          <tbody id="bindBody"><tr><td colspan="5" class="empty-cell">加载中...</td></tr></tbody>
        </table>
      </div>
    </section>

    <!-- Row 2: 5 + 4 + 3 = 12 -->
    <section class="card span-5">
      <div class="card-hd">
        <h2>Gemini Web (8083) Cookie 绑定分布</h2>
        <span class="tag muted" id="gwTotal">--</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>代理名称</th><th>端口</th><th>实时节点</th><th class="num">Cookie</th><th class="num">状态</th></tr></thead>
          <tbody id="gwBody"><tr><td colspan="5" class="empty-cell">加载中...</td></tr></tbody>
        </table>
      </div>
    </section>

    <section class="card span-4">
      <div class="card-hd">
        <h2>TNTCloud (7892) 实时连接</h2>
        <span class="tag tnt" id="tntTotal">0 条</span>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>进程</th><th class="num">连接数</th><th>PID</th></tr></thead>
          <tbody id="tntBody"><tr><td colspan="3" class="empty-cell">加载中...</td></tr></tbody>
        </table>
      </div>
    </section>

    <section class="card span-3">
      <div class="card-hd">
        <h2>Cockpit → 悠兔节点</h2>
        <div class="card-hd-right">
          <span class="muted mono" style="font-size:11.5px" id="ckLocalInfo"></span>
          <span class="tag jp" id="ckOutTotal">0 条</span>
        </div>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>节点入口</th><th class="num">隧道</th><th class="num">PID</th></tr></thead>
          <tbody id="ckOutBody"><tr><td colspan="3" class="empty-cell">加载中...</td></tr></tbody>
        </table>
      </div>
    </section>

    <!-- Row 3: 4 + 8 = 12 -->
    <section class="card span-4">
      <div class="card-hd">
        <h2>悠兔独立端口 (17891–17894) 实时连接</h2>
        <span class="tag jp" id="jpTotal">0 条</span>
      </div>
      <div class="table-wrap tall">
        <table>
          <thead><tr><th>进程</th><th>端口</th><th>绑定节点</th><th class="num">连接数</th></tr></thead>
          <tbody id="jpBody"><tr><td colspan="4" class="empty-cell">加载中...</td></tr></tbody>
        </table>
      </div>
    </section>

    <section class="card span-8">
      <div class="card-hd">
        <h2>独立 Mihomo (19090) 活跃目标</h2>
        <div class="card-hd-right">
          <input id="connFilter" class="filter-input" type="search" placeholder="筛选域名 / 端口 / 节点..." />
          <span class="tag ok" id="connTotal">0 条</span>
        </div>
      </div>
      <div class="table-wrap tall">
        <table>
          <thead><tr><th>目标域名</th><th>入口端口</th><th>当前节点</th><th class="num">流量 (↑ / ↓)</th></tr></thead>
          <tbody id="connBody"><tr><td colspan="4" class="empty-cell">当前无活跃连接</td></tr></tbody>
        </table>
      </div>
    </section>
  </main>
</div>
<script>
let lastData = null;
const fmtB = (b) => {
  b = Number(b || 0);
  if (b >= 1073741824) return (b / 1073741824).toFixed(3) + ' GB';
  if (b >= 1048576) return (b / 1048576).toFixed(2) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return b + ' B';
};
const esc = (s) => String(s ?? '').replace(/[&<>]/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]));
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

function renderConnections(d) {
  const bind = d?.bindings || { byInbound: {}, byPort: {} };
  const byPort = bind.byPort || {};
  const byInbound = bind.byInbound || {};
  const allConns = d?.live?.connections || [];
  const q = (document.getElementById('connFilter')?.value || '').trim().toLowerCase();
  const rows = allConns.map(c => {
    const b = byInbound[c.inbound] || (c.inboundPort ? byPort[String(c.inboundPort)] : null);
    const portLabel = b ? ':' + b.port : (c.inboundPort ? ':' + c.inboundPort : c.inbound);
    const nodeLabel = c.chain || b?.proxy || '—';
    return { host: c.host || '', portLabel, nodeLabel, upload: c.upload, download: c.download };
  }).filter(r => !q || (r.host + ' ' + r.portLabel + ' ' + r.nodeLabel).toLowerCase().includes(q));

  const total = d?.live?.activeCount ?? allConns.length;
  document.getElementById('connTotal').textContent = q ? (rows.length + ' / ' + total + ' 条') : (total + ' 条');
  document.getElementById('connBody').innerHTML = rows.length
    ? rows.map(r =>
        '<tr>'
        + '<td class="mono truncate" title="' + esc(r.host) + '">' + esc(r.host) + '</td>'
        + '<td class="mono">' + esc(r.portLabel) + '</td>'
        + '<td>' + esc(r.nodeLabel) + '</td>'
        + '<td class="num mono muted">↑ ' + fmtB(r.upload) + ' / ↓ ' + fmtB(r.download) + '</td>'
        + '</tr>'
      ).join('')
    : '<tr><td colspan="4" class="empty-cell">' + (q ? '无匹配连接' : '当前无活跃连接') + '</td></tr>';
}

async function refresh() {
  try {
    const res = await fetch('/api/status');
    const d = await res.json();
    lastData = d;
    const bind = d.bindings || { listeners: [], byInbound: {}, byPort: {} };
    const byPort = bind.byPort || {};
    const liveByPort = d.live?.byPort || {};

    document.getElementById('liveDot').className = 'dot';
    document.getElementById('updatedAt').textContent = '更新于 ' + new Date().toLocaleTimeString() + ' · 5s 自动刷新';

    const ports = d.sys?.listeningPorts || [];
    document.getElementById('portsInfo').innerHTML = ports.length
      ? ports.map(p => '<span class="port-pill">:' + p + '</span>').join('')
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

    const ls = bind.listeners || [];
    document.getElementById('subPoolTag').textContent = ls.length + ' 独立端口';
    document.getElementById('bindCount').textContent = ls.length + ' 端口';
    document.getElementById('bindBody').innerHTML = ls.length
      ? ls.map(l => {
          const cls = l.isActiveAgy ? 'active-row' : '';
          const tag = l.isActiveAgy ? ' <span class="tag ok">agy</span>' : '';
          const cnt = liveByPort[String(l.port)] || d.live?.byInbound?.[l.name] || 0;
          return '<tr class="' + cls + '">'
            + '<td class="mono"><strong>:' + l.port + '</strong>' + tag + '</td>'
            + '<td>' + esc(l.proxy || '—') + '</td>'
            + '<td class="muted">' + esc(l.label || '—') + '</td>'
            + '<td class="num mono">' + l.accounts + '</td>'
            + '<td class="num mono"><strong>' + cnt + '</strong></td>'
            + '</tr>';
        }).join('')
      : '<tr><td colspan="5" class="empty-cell">未读取到 config.yaml listeners</td></tr>';

    if (d.sub?.ok) {
      const pct = d.sub.total ? ((d.sub.used / d.sub.total) * 100) : 0;
      document.getElementById('subUsed').innerHTML = esc(fmtB(d.sub.used)) + ' <small>/ ' + (d.sub.total / 1073741824).toFixed(0) + ' GB</small>';
      document.getElementById('subBar').style.width = Math.min(100, Math.max(0.5, pct)).toFixed(2) + '%';
      document.getElementById('subDetail').textContent = '↑ ' + fmtB(d.sub.upload) + ' / ↓ ' + fmtB(d.sub.download);
      document.getElementById('subRemain').textContent = fmtB(d.sub.remain);
      document.getElementById('subExpirePct').textContent = (d.sub.expire ? d.sub.expire.slice(0, 10) : '--') + ' · ' + pct.toFixed(2) + '%';
    }

    const stN = d.sys?.standaloneMihomoCount ?? 0;
    const ckN = d.sys?.cockpitMihomoCount ?? 0;
    document.getElementById('stInfo').textContent = stN + ' 进程 / ' + (d.sys?.standaloneMihomoMB ?? 0) + ' MB';
    document.getElementById('ckInfo').textContent = ckN + ' 进程 / ' + (d.sys?.cockpitMihomoMB ?? 0) + ' MB';
    document.getElementById('mihomoBadge').textContent = stN > 0 ? '运行中' : '未启动';
    document.getElementById('mihomoBadge').className = 'tag ' + (stN > 0 ? 'ok' : 'bad');
    document.getElementById('liveTraffic').textContent = '↑ ' + fmtB(d.live?.uploadTotal) + ' / ↓ ' + fmtB(d.live?.downloadTotal);
    document.getElementById('liveActive').textContent = (d.live?.activeCount ?? 0) + ' 条';

    const tntG = d.sys?.tntGroups || [];
    document.getElementById('tntTotal').textContent = (d.sys?.tntTotal ?? 0) + ' 条';
    document.getElementById('tntBody').innerHTML = tntG.length
      ? tntG.map(g => '<tr><td>' + esc(badgeProc(g.name)) + '</td><td class="num mono"><strong>' + g.count + '</strong></td><td class="mono muted truncate" title="' + esc((g.pids||[]).join(', ')) + '">' + esc((g.pids||[]).join(', ')) + '</td></tr>').join('')
      : '<tr><td colspan="3" class="empty-cell">当前无活跃连接</td></tr>';

    const ckG = d.sys?.cockpitOutGroups || [];
    document.getElementById('ckOutTotal').textContent = (d.sys?.cockpitOutTotal ?? 0) + ' 条';
    document.getElementById('ckLocalInfo').textContent = '本地 ' + (d.sys?.cockpitLocalConns ?? 0);
    document.getElementById('ckOutBody').innerHTML = ckG.length
      ? ckG.map(g => '<tr><td class="mono">' + esc(g.target) + '</td><td class="num mono"><strong>' + g.count + '</strong></td><td class="num mono muted">' + (g.pids||[]).length + '</td></tr>').join('')
      : '<tr><td colspan="3" class="empty-cell">当前无出站隧道连接</td></tr>';

    const jpG = d.sys?.jpGroups || [];
    document.getElementById('jpTotal').textContent = (d.sys?.jpTotal ?? 0) + ' 条';
    document.getElementById('jpBody').innerHTML = jpG.length
      ? jpG.map(g => {
          const b = byPort[String(g.port)];
          return '<tr><td>' + esc(badgeProc(g.name)) + '</td><td class="mono">:' + g.port + '</td><td>' + esc(b?.proxy || '—') + '</td><td class="num mono"><strong>' + g.count + '</strong></td></tr>';
        }).join('')
      : '<tr><td colspan="4" class="empty-cell">当前无活跃连接</td></tr>';

    const gw = d.gw?.items || [];
    document.getElementById('gwTotal').textContent = '共 ' + (d.gw?.totalCookies ?? 0) + ' 个 Cookie';
    document.getElementById('gwBody').innerHTML = gw.length
      ? gw.map(p => {
          const pt = portFromUrl(p.url);
          const b = pt && byPort[pt];
          const nodeName = b ? b.proxy : (pt === '7892' ? 'TNTCloud' : '—');
          return '<tr>'
            + '<td>' + esc(b?.label || p.name) + '</td>'
            + '<td class="mono muted">:' + esc(pt || p.url) + '</td>'
            + '<td>' + esc(nodeName) + '</td>'
            + '<td class="num mono"><strong>' + p.cookies + '</strong></td>'
            + '<td class="num"><span class="tag ' + (p.enabled ? 'ok' : 'bad') + '">' + (p.enabled ? '启用' : '禁用') + '</span></td>'
            + '</tr>';
        }).join('')
      : '<tr><td colspan="5" class="empty-cell">读取失败</td></tr>';

    renderConnections(d);
  } catch (e) {
    document.getElementById('liveDot').className = 'dot off';
    document.getElementById('updatedAt').textContent = '刷新失败: ' + e;
  }
}
document.getElementById('connFilter').addEventListener('input', () => {
  if (lastData) renderConnections(lastData);
});
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 5000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  if (req.url === '/api/status') {
    const bindings = getBindingsInfo();
    const [sub, live, gw, sys] = await Promise.all([
      getSubInfo(),
      getMihomoLive(),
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

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Mihomo Dashboard listening at http://127.0.0.1:${PORT}`);
});
