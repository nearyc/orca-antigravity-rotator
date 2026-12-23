import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);
const PORT = 19099;
import { fileURLToPath } from 'node:url';
const __dir = path.dirname(fileURLToPath(import.meta.url));
function loadSubUrl() {
  if (process.env.MIHOMO_SUB_URL) return process.env.MIHOMO_SUB_URL.trim();
  const f = path.join(__dir, 'sub-url.txt');
  try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; }
}
const SUB_URL = loadSubUrl();
const MIHOMO_API = 'http://127.0.0.1:19090';
const GW_SECRETS = path.join(os.homedir(), '.local', 'share', 'magpie-gemini-web', 'secrets.json');
const GW_API = 'http://127.0.0.1:8083';

let subCache = { at: 0, data: null };
let gwCache = { at: 0, data: null };
let sysCache = { at: 0, data: null };

async function getSubInfo() {
  const now = Date.now();
  if (!SUB_URL) return { ok: false, error: '未配置 MIHOMO_SUB_URL 或 sub-url.txt' };
  if (subCache.data && now - subCache.at < 60_000) return subCache.data;
  try {
    const res = await fetch(SUB_URL, { method: 'HEAD', headers: { 'User-Agent': 'clash.meta/v1.19' }, signal: AbortSignal.timeout(8000) });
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
    const conns = (j.connections || []).map((c) => {
      const inbound = c.metadata?.inboundName || 'unknown';
      byInbound[inbound] = (byInbound[inbound] || 0) + 1;
      return {
        host: c.metadata?.host || c.metadata?.destinationIP || '',
        inbound,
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
      connections: conns.slice(0, 40),
    };
  } catch (err) {
    return { ok: false, error: String(err.message || err), activeCount: 0, byInbound: {}, connections: [] };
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

async function getSystemSnapshot() {
  const now = Date.now();
  if (sysCache.data && now - sysCache.at < 6000) return sysCache.data;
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
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { timeout: 8000, maxBuffer: 1024 * 1024, windowsHide: true });
    const data = JSON.parse(stdout.trim() || '{}');
    sysCache = { at: now, data };
    return data;
  } catch (err) {
    return sysCache.data ? { ...sysCache.data, stale: true, error: String(err.message || err) } : { error: String(err.message || err) };
  }
}

const HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Mihomo & 代理分流实时面板</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --card:#161b22; --border:#30363d; --fg:#e6edf3; --muted:#8b949e; --accent:#58a6ff; --ok:#3fb950; --warn:#d29922; --bad:#f85149; }
  * { box-sizing: border-box; }
  body { margin:0; padding:18px; font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; background:var(--bg); color:var(--fg); }
  h1 { font-size:16px; margin:0 0 4px; display:flex; align-items:center; gap:10px; }
  .sub { color:var(--muted); font-size:12px; margin-bottom:14px; display:flex; gap:12px; flex-wrap:wrap; align-items:center; }
  .dot { width:8px; height:8px; border-radius:50%; display:inline-block; background:var(--ok); }
  .dot.off { background:var(--bad); }
  .grid { display:grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap:12px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px; }
  .card h2 { font-size:13px; margin:0 0 10px; color:var(--muted); font-weight:600; display:flex; justify-content:space-between; align-items:center; }
  .big { font-size:22px; font-weight:700; margin:2px 0; }
  .bar { height:8px; background:#21262d; border-radius:99px; overflow:hidden; margin:8px 0; }
  .bar > div { height:100%; background:linear-gradient(90deg,#2ea043,#58a6ff); border-radius:99px; }
  table { width:100%; border-collapse:collapse; font-size:12px; }
  th, td { text-align:left; padding:5px 6px; border-bottom:1px solid #21262d; }
  th { color:var(--muted); font-weight:500; }
  .tag { display:inline-block; padding:1px 6px; border-radius:99px; font-size:11px; border:1px solid var(--border); }
  .tag.tnt { color:#ffa657; border-color:#6b411d; }
  .tag.jp { color:#79c0ff; border-color:#1f4f7f; }
  .tag.ok { color:#3fb950; border-color:#235e30; }
  .tag.bad { color:#f85149; border-color:#6e2420; }
  .mono { font-family:ui-monospace,SFMono-Regular,Consolas,monospace; }
  .muted { color:var(--muted); }
  .row { display:flex; justify-content:space-between; align-items:center; margin:4px 0; }
  .full { grid-column: 1 / -1; }
  button { background:#21262d; color:var(--fg); border:1px solid var(--border); border-radius:6px; padding:4px 10px; cursor:pointer; font-size:12px; }
  button:hover { background:#30363d; }
</style>
</head>
<body>
  <h1><span class="dot" id="liveDot"></span>Mihomo &amp; 代理分流实时面板 <button onclick="refresh()">立即刷新</button></h1>
  <div class="sub">
    <span id="updatedAt">加载中...</span>
    <span id="portsInfo"></span>
  </div>
  <div class="grid">
    <div class="card">
      <h2>悠兔订阅总流量 <span class="tag jp">1× 日本池</span></h2>
      <div class="big" id="subUsed">--</div>
      <div class="bar"><div id="subBar" style="width:0%"></div></div>
      <div class="row muted"><span id="subDetail">上传 -- / 下载 --</span><span id="subRemain">剩余 --</span></div>
      <div class="row muted"><span id="subExpire">到期 --</span><span id="subPct">--</span></div>
    </div>

    <div class="card">
      <h2>Mihomo 内核进程状态 <span class="tag ok" id="mihomoBadge">检测中</span></h2>
      <div class="row"><span>独立 Mihomo (17891–17894)</span><strong class="mono" id="stInfo">--</strong></div>
      <div class="row"><span>Cockpit 内置 Mihomo 隧道</span><strong class="mono" id="ckInfo">--</strong></div>
      <div class="row muted"><span>独立内核本次累计</span><span class="mono" id="liveTraffic">--</span></div>
      <div class="row muted"><span>独立内核活跃连接</span><span class="mono" id="liveActive">--</span></div>
    </div>

    <div class="card">
      <h2>TNTCloud (7892) 实时连接 <span class="tag tnt" id="tntTotal">0 条</span></h2>
      <table><thead><tr><th>进程 (识别 ChatGPT/Codex/agy)</th><th>连接数</th><th>PID</th></tr></thead><tbody id="tntBody"><tr><td colspan="3" class="muted">加载中...</td></tr></tbody></table>
    </div>

    <div class="card">
      <h2>Cockpit 内置 Mihomo → 悠兔节点 <span class="tag jp" id="ckOutTotal">0 条</span></h2>
      <div class="row muted" style="margin-bottom:6px"><span>Cockpit 正在使用的 GPT/Codex/AGY 隧道</span><span class="mono" id="ckLocalInfo">--</span></div>
      <table><thead><tr><th>悠兔节点入口 (IP:端口)</th><th>活跃隧道数</th><th>PID 数</th></tr></thead><tbody id="ckOutBody"><tr><td colspan="3" class="muted">加载中...</td></tr></tbody></table>
    </div>

    <div class="card">
      <h2>悠兔独立端口 (17891–17894) 实时连接 <span class="tag jp" id="jpTotal">0 条</span></h2>
      <table><thead><tr><th>进程</th><th>端口</th><th>连接数</th><th>PID</th></tr></thead><tbody id="jpBody"><tr><td colspan="4" class="muted">加载中...</td></tr></tbody></table>
    </div>

    <div class="card">
      <h2>Gemini Web (8083) Cookie 绑定分布 <span class="muted" id="gwTotal">--</span></h2>
      <table><thead><tr><th>代理名称</th><th>URL</th><th>Cookie 数</th><th>状态</th></tr></thead><tbody id="gwBody"><tr><td colspan="4" class="muted">加载中...</td></tr></tbody></table>
    </div>

    <div class="card">
      <h2>独立 Mihomo (19090) 活跃目标</h2>
      <table><thead><tr><th>目标域名</th><th>入口</th><th>节点</th><th>↑/↓</th></tr></thead><tbody id="connBody"><tr><td colspan="4" class="muted">当前无活跃连接</td></tr></tbody></table>
    </div>
  </div>
<script>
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
async function refresh() {
  try {
    const res = await fetch('/api/status');
    const d = await res.json();
    document.getElementById('liveDot').className = 'dot';
    document.getElementById('updatedAt').textContent = '更新于 ' + new Date().toLocaleTimeString() + '（每 3 秒自动刷新）';
    const ports = (d.sys?.listeningPorts || []).map(p => ':' + p).join(' ');
    document.getElementById('portsInfo').textContent = '监听端口: ' + (ports || '无');

    if (d.sub?.ok) {
      const pct = d.sub.total ? ((d.sub.used / d.sub.total) * 100) : 0;
      document.getElementById('subUsed').textContent = fmtB(d.sub.used) + ' / ' + (d.sub.total / 1073741824).toFixed(0) + ' GB';
      document.getElementById('subBar').style.width = Math.min(100, Math.max(0.4, pct)).toFixed(2) + '%';
      document.getElementById('subDetail').textContent = '↑ ' + fmtB(d.sub.upload) + '  ↓ ' + fmtB(d.sub.download);
      document.getElementById('subRemain').textContent = '剩余 ' + fmtB(d.sub.remain);
      document.getElementById('subExpire').textContent = '到期 ' + (d.sub.expire ? d.sub.expire.slice(0, 10) : '--');
      document.getElementById('subPct').textContent = pct.toFixed(2) + '%';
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
      ? tntG.map(g => '<tr><td>' + esc(badgeProc(g.name)) + '</td><td class="mono"><strong>' + g.count + '</strong></td><td class="mono muted">' + esc((g.pids||[]).join(',')) + '</td></tr>').join('')
      : '<tr><td colspan="3" class="muted">当前无活跃连接</td></tr>';

    const ckG = d.sys?.cockpitOutGroups || [];
    document.getElementById('ckOutTotal').textContent = (d.sys?.cockpitOutTotal ?? 0) + ' 条';
    document.getElementById('ckLocalInfo').textContent = 'cockpit-tools 本地连接: ' + (d.sys?.cockpitLocalConns ?? 0);
    document.getElementById('ckOutBody').innerHTML = ckG.length
      ? ckG.map(g => '<tr><td class="mono">' + esc(g.target) + '</td><td class="mono"><strong>' + g.count + '</strong></td><td class="mono muted">' + (g.pids||[]).length + '</td></tr>').join('')
      : '<tr><td colspan="3" class="muted">当前无出站隧道连接</td></tr>';

    const jpG = d.sys?.jpGroups || [];
    document.getElementById('jpTotal').textContent = (d.sys?.jpTotal ?? 0) + ' 条';
    document.getElementById('jpBody').innerHTML = jpG.length
      ? jpG.map(g => '<tr><td>' + esc(badgeProc(g.name)) + '</td><td class="mono">' + g.port + '</td><td class="mono"><strong>' + g.count + '</strong></td><td class="mono muted">' + esc((g.pids||[]).join(',')) + '</td></tr>').join('')
      : '<tr><td colspan="4" class="muted">当前无活跃连接</td></tr>';

    const gw = d.gw?.items || [];
    document.getElementById('gwTotal').textContent = '共 ' + (d.gw?.totalCookies ?? 0) + ' 个 Cookie';
    document.getElementById('gwBody').innerHTML = gw.length
      ? gw.map(p => '<tr><td>' + esc(p.name) + '</td><td class="mono muted">' + esc(p.url) + '</td><td class="mono"><strong>' + p.cookies + '</strong></td><td><span class="tag ' + (p.enabled ? 'ok' : 'bad') + '">' + (p.enabled ? '启用' : '禁用') + '</span></td></tr>').join('')
      : '<tr><td colspan="4" class="muted">读取失败</td></tr>';

    const conns = d.live?.connections || [];
    document.getElementById('connBody').innerHTML = conns.length
      ? conns.map(c => '<tr><td class="mono">' + esc(c.host) + '</td><td class="mono">' + esc(c.inbound) + '</td><td>' + esc(c.chain) + '</td><td class="mono muted">' + fmtB(c.upload) + '/' + fmtB(c.download) + '</td></tr>').join('')
      : '<tr><td colspan="4" class="muted">当前无活跃连接</td></tr>';
  } catch (e) {
    document.getElementById('liveDot').className = 'dot off';
    document.getElementById('updatedAt').textContent = '刷新失败: ' + e;
  }
}
refresh();
let timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refresh();
});
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  if (req.url === '/api/status') {
    const [sub, live, gw, sys] = await Promise.all([
      getSubInfo(),
      getMihomoLive(),
      getGeminiWebPool(),
      getSystemSnapshot(),
    ]);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ sub, live, gw, sys }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HTML);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Mihomo Dashboard listening at http://127.0.0.1:${PORT}`);
});
