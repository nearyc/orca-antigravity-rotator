import { execFile, spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, readSync, closeSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DEFAULT_AGY_PROXY_URL, getAgyShimStatus, probeProxyExit } from '../antigravity/proxy-pool.mjs';
import {
  applyMihomoListeners,
  classifyScanResult,
  formatShortNodeLabel,
  pickRecommendedAssignments,
  probeCurrentMihomoListeners as defaultProbeCurrentListeners,
  probeWithRetries,
  readMihomoState,
  regionLockLabel,
  scanMihomoNodes as defaultScanMihomoNodes,
} from './mihomo-nodes.mjs';

const execFileAsync = promisify(execFile);
const SETTINGS_KEY = 'proxy-monitor-settings';
const CACHE_KEY = 'proxy-monitor-cache-v1';

export const DEFAULT_PROXY_MONITOR_SETTINGS = {
  mihomoDir: 'C:\\NeeProject\\magpieSource\\mihomo',
  dashboardUrl: 'http://127.0.0.1:19099/',
  dashboardScript: 'C:\\NeeProject\\magpieSource\\mihomo\\dashboard.mjs',
  mihomoStartScript: 'C:\\NeeProject\\magpieSource\\mihomo\\start.ps1',
  mihomoUpdateScript: 'C:\\NeeProject\\magpieSource\\mihomo\\update-sub.ps1',
  proxyBridgeProfile: 'C:\\NeeProject\\magpieSource\\mihomo\\proxybridge\\skydive-jp.pbprofile',
  proxyBridgeTask: 'ProxyBridge-Skydive-JP',
  proxyBridgeLog: 'C:\\NeeProject\\magpieSource\\mihomo\\proxybridge\\proxybridge.log',
  autoHealEnabled: false,
  autoHealIntervalHours: 6,
  mihomoRegionLock: 'JP',
};

function normalizeRegionLock(value, fallback = 'JP') {
  const s = String(value ?? '').trim();
  if (!s) return fallback;
  const lower = s.toLowerCase();
  if (lower === 'any') return 'any';
  if (lower === 'same') return 'same';
  if (/^[a-z]{2}$/i.test(s)) return s.toUpperCase();
  return fallback;
}

function sanitizeSettings(input, fallback = DEFAULT_PROXY_MONITOR_SETTINGS) {
  const s = (v, fb) => (typeof v === 'string' ? v.trim() : fb);
  const url = s(input?.dashboardUrl, fallback.dashboardUrl) || DEFAULT_PROXY_MONITOR_SETTINGS.dashboardUrl;
  const mihomoDir = s(input?.mihomoDir, fallback.mihomoDir || '');
  const derive = (explicit, relParts) => (explicit || (mihomoDir ? join(mihomoDir, ...relParts) : ''));
  const rawHours = Number(input?.autoHealIntervalHours ?? fallback.autoHealIntervalHours ?? 6);
  const autoHealIntervalHours = Number.isFinite(rawHours) ? Math.max(1, Math.min(48, Math.round(rawHours))) : 6;
  return {
    mihomoDir,
    dashboardUrl: /^https?:\/\//i.test(url) ? url : DEFAULT_PROXY_MONITOR_SETTINGS.dashboardUrl,
    dashboardScript: derive(s(input?.dashboardScript, fallback.dashboardScript), ['dashboard.mjs']),
    mihomoStartScript: derive(s(input?.mihomoStartScript, fallback.mihomoStartScript), ['start.ps1']),
    mihomoUpdateScript: derive(s(input?.mihomoUpdateScript, fallback.mihomoUpdateScript), ['update-sub.ps1']),
    proxyBridgeProfile: derive(s(input?.proxyBridgeProfile, fallback.proxyBridgeProfile), ['proxybridge', 'skydive-jp.pbprofile']),
    proxyBridgeTask: s(input?.proxyBridgeTask, fallback.proxyBridgeTask),
    proxyBridgeLog: derive(s(input?.proxyBridgeLog, fallback.proxyBridgeLog), ['proxybridge', 'proxybridge.log']),
    autoHealEnabled: Boolean(input?.autoHealEnabled ?? fallback.autoHealEnabled ?? false),
    autoHealIntervalHours,
    mihomoRegionLock: normalizeRegionLock(input?.mihomoRegionLock, fallback.mihomoRegionLock || 'JP'),
  };
}

function readPbProfile(profilePath) {
  if (!profilePath || !fileExists(profilePath)) return null;
  try {
    const raw = readFileSync(profilePath, 'utf8').replace(/^\uFEFF/, '');
    const data = JSON.parse(raw);
    const configs = Array.isArray(data?.ProxyConfigs)
      ? data.ProxyConfigs.map((c) => ({
          id: Number(c?.Id),
          name: String(c?.Name || `${c?.Host}:${c?.Port}`),
          type: String(c?.Type || 'SOCKS5'),
          host: String(c?.Host || ''),
          port: String(c?.Port || ''),
        }))
      : [];
    const rule = Array.isArray(data?.ProxyRules) && data.ProxyRules.length > 0 ? data.ProxyRules[0] : null;
    return {
      configs,
      activeConfigId: rule ? Number(rule.ProxyConfigId) : null,
      processName: rule ? String(rule.ProcessName || '') : '',
      enabled: rule ? rule.IsEnabled !== false : false,
    };
  } catch {
    return null;
  }
}

function readMixedLogTail(logPath, maxBytes = 16384, maxLines = 12) {
  if (!logPath || !fileExists(logPath)) return '';
  let fd = null;
  try {
    const st = statSync(logPath);
    const size = st.size;
    if (size <= 0) return '';
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    fd = openSync(logPath, 'r');
    readSync(fd, buf, 0, len, start);
    // Strip NUL bytes from UTF-16LE segments so mixed UTF-8 + UTF-16LE logs render cleanly.
    const text = buf.toString('utf8').replace(/\u0000/g, '').replace(/\r/g, '');
    const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

function fileExists(filePath) {
  if (!filePath) return false;
  try { return existsSync(filePath); } catch { return false; }
}

async function probeDashboard(dashboardUrl) {
  const base = String(dashboardUrl || '').replace(/\/+$/, '');
  if (!base) return { online: false, summary: null };
  try {
    const res = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { online: false, summary: null };
    const data = await res.json();
    return {
      online: true,
      summary: {
        subUsed: data?.sub?.used ?? null,
        subTotal: data?.sub?.total ?? null,
        tntTotal: data?.sys?.tntTotal ?? 0,
        jpTotal: data?.sys?.jpTotal ?? 0,
        cockpitOutTotal: data?.sys?.cockpitOutTotal ?? 0,
        cockpitMihomoCount: data?.sys?.cockpitMihomoCount ?? 0,
        standaloneMihomoCount: data?.sys?.standaloneMihomoCount ?? 0,
      },
    };
  } catch {
    try {
      const res = await fetch(base, { method: 'GET', signal: AbortSignal.timeout(1500) });
      return { online: res.ok, summary: null };
    } catch {
      return { online: false, summary: null };
    }
  }
}

function openExternalUrl(url, platform = process.platform) {
  try {
    if (platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return true;
    }
    const cmd = platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export function createProxyMonitorController(orca, {
  exists = fileExists,
  probe = probeDashboard,
  openUrl = openExternalUrl,
  spawnProc = spawn,
  execProc = execFileAsync,
  antigravity = null,
  probeExit = probeProxyExit,
  readShim = getAgyShimStatus,
  readMihomo = readMihomoState,
  scanMihomo = defaultScanMihomoNodes,
  probeListeners = defaultProbeCurrentListeners,
  applyMihomo = applyMihomoListeners,
  schedule = setInterval,
  cancel = clearInterval,
  notify = (title, body) => { try { orca?.notifications?.show?.({ title, body }); } catch { /* ignore */ } },
} = {}) {
  let settings = { ...DEFAULT_PROXY_MONITOR_SETTINGS };
  let lastMessage = null;
  let lastMihomoScan = null;
  let proxyProbes = {};
  let scanProgress = null;
  let mihomoScanning = false;
  let autoHealTimer = null;
  let disposed = false;

  function persistCache() {
    return Promise.resolve()
      .then(() => orca.storage.set(CACHE_KEY, { proxyProbes, lastMihomoScan }))
      .catch(() => {});
  }

  function pushProbesToAntigravity() {
    try { antigravity?.setProxyProbes?.(proxyProbes); } catch { /* ignore */ }
  }

  function syncAutoHealTimer() {
    if (autoHealTimer) {
      cancel(autoHealTimer);
      autoHealTimer = null;
    }
    if (disposed || !settings.autoHealEnabled) return;
    const intervalMs = Math.max(60_000, settings.autoHealIntervalHours * 3600_000);
    autoHealTimer = schedule(() => {
      if (disposed || mihomoScanning) return;
      void runAutoHealCheck();
    }, intervalMs);
    autoHealTimer?.unref?.();
  }

  const ready = Promise.resolve()
    .then(async () => {
      const [saved, cached] = await Promise.all([
        orca.storage.get(SETTINGS_KEY).catch(() => null),
        orca.storage.get(CACHE_KEY).catch(() => null),
      ]);
      if (saved && typeof saved === 'object') {
        settings = sanitizeSettings(saved, DEFAULT_PROXY_MONITOR_SETTINGS);
      }
      if (cached && typeof cached === 'object') {
        if (cached.proxyProbes && typeof cached.proxyProbes === 'object' && !Array.isArray(cached.proxyProbes)) {
          proxyProbes = { ...cached.proxyProbes };
          pushProbesToAntigravity();
        }
        if (cached.lastMihomoScan && typeof cached.lastMihomoScan === 'object') {
          lastMihomoScan = cached.lastMihomoScan;
        }
      }
      syncAutoHealTimer();
    })
    .catch(() => {});

  async function checkProxyBridgeRunning() {
    if (process.platform !== 'win32') return false;
    try {
      const { stdout } = await execProc(
        'powershell.exe',
        ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', "if (Get-Process -Name 'ProxyBridge_CLI' -ErrorAction SilentlyContinue) { '1' } else { '0' }"],
        { timeout: 5_000, windowsHide: true },
      );
      return String(stdout || '').trim() === '1';
    } catch {
      return false;
    }
  }

  async function buildSnapshot() {
    const [status, health, pbRunning] = await Promise.all([
      probe(settings.dashboardUrl),
      antigravity?.refreshProxyHealth ? antigravity.refreshProxyHealth(false).catch(() => ({})) : Promise.resolve({}),
      settings.proxyBridgeProfile ? checkProxyBridgeRunning() : Promise.resolve(false),
    ]);
    const poolCfg = antigravity?.getProxyConfig ? antigravity.getProxyConfig() : { proxyPool: [], defaultProxyUrl: '' };
    const pb = readPbProfile(settings.proxyBridgeProfile);
    const mihomoState = readMihomo(settings);
    const scanByName = new Map((lastMihomoScan?.results || []).map((r) => [r.name, r]));
    return {
      settings: { ...settings },
      files: {
        dashboardScript: exists(settings.dashboardScript),
        mihomoStartScript: exists(settings.mihomoStartScript),
        mihomoUpdateScript: exists(settings.mihomoUpdateScript),
        proxyBridgeProfile: exists(settings.proxyBridgeProfile),
        proxyBridgeLog: exists(settings.proxyBridgeLog),
      },
      online: status.online,
      summary: status.summary,
      proxyPool: poolCfg.proxyPool || [],
      defaultProxyUrl: poolCfg.defaultProxyUrl ?? '',
      proxyHealth: health || {},
      proxyProbes: { ...proxyProbes },
      shim: readShim(),
      mihomo: {
        available: Boolean(mihomoState?.available),
        reason: mihomoState?.reason || null,
        configPath: mihomoState?.paths?.configPath || '',
        controllerUrl: mihomoState?.controllerUrl || '',
        scanning: mihomoScanning,
        scanProgress,
        listeners: (mihomoState?.listeners || []).map((l) => ({
          ...l,
          scan: scanByName.get(l.proxy) || null,
          probe: proxyProbes[`http://127.0.0.1:${l.port}`] || null,
        })),
        candidates: mihomoState?.candidates || [],
        lastScan: lastMihomoScan,
      },
      proxyBridge: {
        configured: Boolean(settings.proxyBridgeProfile),
        exists: Boolean(pb),
        running: pbRunning,
        taskName: settings.proxyBridgeTask || '',
        configs: pb?.configs || [],
        activeConfigId: pb?.activeConfigId ?? null,
        processName: pb?.processName || '',
        enabled: pb?.enabled ?? false,
      },
      lastMessage,
      checkedAt: Date.now(),
    };
  }

  async function controlProxyBridge(action = 'restart') {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    if (process.platform !== 'win32') {
      lastMessage = { tone: 'warn', text: 'ProxyBridge 计划任务仅支持 Windows。' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    const task = String(settings.proxyBridgeTask || '').trim();
    if (!task) {
      lastMessage = { tone: 'warn', text: '未配置 ProxyBridge 计划任务名。' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    const safeTask = task.replace(/'/g, "''");
    let cmd = '';
    if (action === 'start') cmd = `Start-ScheduledTask -TaskName '${safeTask}'`;
    else if (action === 'stop') cmd = `Stop-ScheduledTask -TaskName '${safeTask}' -ErrorAction SilentlyContinue; Stop-Process -Name 'ProxyBridge_CLI' -Force -ErrorAction SilentlyContinue`;
    else cmd = `Stop-ScheduledTask -TaskName '${safeTask}' -ErrorAction SilentlyContinue; Stop-Process -Name 'ProxyBridge_CLI' -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 600; Start-ScheduledTask -TaskName '${safeTask}'`;
    try {
      await execProc('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', cmd], { timeout: 15_000, windowsHide: true });
      await new Promise((r) => setTimeout(r, 800));
      const label = action === 'start' ? '已启动 ProxyBridge 计划任务。' : action === 'stop' ? '已停止 ProxyBridge。' : '已重载 ProxyBridge 计划任务。';
      lastMessage = { tone: 'good', text: label };
      return { success: true, state: await buildSnapshot() };
    } catch (err) {
      lastMessage = { tone: 'warn', text: `ProxyBridge 操作失败：${err?.message || err}` };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
  }

  async function setProxyBridgeTarget(configId) {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    const profilePath = settings.proxyBridgeProfile;
    if (!profilePath || !exists(profilePath)) {
      lastMessage = { tone: 'warn', text: '未找到 ProxyBridge profile 文件。' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    const targetId = Number(configId);
    if (!Number.isFinite(targetId)) {
      lastMessage = { tone: 'warn', text: '无效的代理配置 ID。' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    try {
      const raw = readFileSync(profilePath, 'utf8').replace(/^\uFEFF/, '');
      const data = JSON.parse(raw);
      if (!Array.isArray(data.ProxyConfigs) || !data.ProxyConfigs.some((c) => Number(c.Id) === targetId)) {
        lastMessage = { tone: 'warn', text: `profile 中不存在 id=${targetId} 的节点。` };
        return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
      }
      if (!Array.isArray(data.ProxyRules) || data.ProxyRules.length === 0) {
        lastMessage = { tone: 'warn', text: 'profile 中没有 ProxyRules。' };
        return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
      }
      data.ProxyRules[0].ProxyConfigId = targetId;
      const tmp = `${profilePath}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(data, null, 4)}\n`, 'utf8');
      renameSync(tmp, profilePath);
    } catch (err) {
      lastMessage = { tone: 'warn', text: `更新 profile 失败：${err?.message || err}` };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    return controlProxyBridge('restart');
  }

  async function readProxyBridgeLog() {
    await ready;
    const text = readMixedLogTail(settings.proxyBridgeLog);
    return { success: true, log: text || '（暂无日志或未找到日志文件）' };
  }

  async function saveProxyPool(input) {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    if (!antigravity?.setProxyPoolConfig) return { success: false, reason: '未连接账号控制器。' };
    const res = await antigravity.setProxyPoolConfig(input || {});
    if (!res?.success) {
      lastMessage = { tone: 'warn', text: res?.reason || '保存出口池失败。' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    lastMessage = {
      tone: 'good',
      text: input?.reset ? '已恢复默认 5 个出口并同步到 Antigravity 卡片。' : '已保存出口池并实时同步到 Antigravity 卡片。',
    };
    return { success: true, state: await buildSnapshot() };
  }

  async function probePoolProxy(url) {
    await ready;
    const cleanUrl = String(url || '').trim();
    const result = await probeWithRetries(cleanUrl, {
      probeExit,
      timeoutSec: 8,
      maxRetries: 2,
      checkTcp: true,
    });
    if (url && result) {
      const checkedAt = result.checkedAt ?? Date.now();
      proxyProbes = { ...proxyProbes, [cleanUrl]: { ...result, checkedAt } };
      // Keep lastMihomoScan in sync when the user manually re-probes a listener port from the pool card.
      const mihomoState = readMihomo(settings);
      const matchedListener = (mihomoState?.listeners || []).find((l) => `http://127.0.0.1:${l.port}` === cleanUrl);
      if (matchedListener && lastMihomoScan?.results?.length) {
        const status = classifyScanResult(result);
        const nextResults = lastMihomoScan.results.map((r) => (
          r.name === matchedListener.proxy
            ? {
                ...r,
                status,
                ip: result.ip || null,
                country: result.country || null,
                googleCountry: result.googleCountry || null,
                googleSearchStatus: result.googleSearchStatus || null,
                googleSupported: result.googleSupported ?? null,
                googleFlaggedReason: result.googleFlaggedReason || null,
                latencyMs: result.ok ? (result.latencyMs ?? null) : null,
                error: result.ok ? null : (result.error || '超时或不可达'),
                retried: Boolean(result.retried),
                checkedAt,
              }
            : r
        ));
        lastMihomoScan = {
          ...lastMihomoScan,
          results: nextResults,
          summary: {
            total: nextResults.length,
            ok: nextResults.filter((r) => r.status === 'ok').length,
            blocked: nextResults.filter((r) => r.status === 'blocked').length,
            unknown: nextResults.filter((r) => r.status === 'unknown').length,
            dead: nextResults.filter((r) => r.status === 'dead').length,
            uniqueCleanIps: new Set(nextResults.filter((r) => r.status === 'ok' && r.ip).map((r) => r.ip)).size,
          },
        };
      }
      pushProbesToAntigravity();
      void persistCache();
    }
    if (antigravity?.refreshProxyHealth) {
      await antigravity.refreshProxyHealth(true).catch(() => {});
    }
    return { success: result.ok, result, state: await buildSnapshot() };
  }

  async function runProbeMihomoListeners() {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    if (mihomoScanning) {
      lastMessage = { tone: 'warn', text: '正在检测中，请稍候…' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    mihomoScanning = true;
    scanProgress = { done: 0, total: 0, current: '', phase: 'quick' };
    try {
      const res = await probeListeners({
        settings,
        probeExit,
        onProgress: (p) => {
          scanProgress = { ...p, phase: 'quick' };
          try { orca?.panels?.post?.('proxyMonitor.progress', scanProgress); } catch { /* ignore */ }
        },
      });
      if (!res?.success) {
        lastMessage = { tone: 'warn', text: res?.reason || '快速检测失败。' };
        return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
      }
      const nextProbes = { ...proxyProbes };
      const byName = new Map((lastMihomoScan?.results || []).map((r) => [r.name, r]));
      for (const r of res.results || []) {
        nextProbes[r.url] = { ...r.probe, checkedAt: r.checkedAt ?? Date.now() };
        byName.set(r.name, {
          name: r.name,
          status: r.status,
          ip: r.ip,
          country: r.country,
          googleCountry: r.googleCountry,
          googleSearchStatus: r.googleSearchStatus,
          googleSupported: r.googleSupported,
          googleFlaggedReason: r.googleFlaggedReason,
          latencyMs: r.latencyMs,
          error: r.error,
          checkedAt: r.checkedAt,
        });
      }
      proxyProbes = nextProbes;
      if (lastMihomoScan) {
        const results = Array.from(byName.values());
        lastMihomoScan = {
          ...lastMihomoScan,
          results,
          summary: {
            total: results.length,
            ok: results.filter((r) => r.status === 'ok').length,
            blocked: results.filter((r) => r.status === 'blocked').length,
            unknown: results.filter((r) => r.status === 'unknown').length,
            dead: results.filter((r) => r.status === 'dead').length,
            uniqueCleanIps: new Set(results.filter((r) => r.status === 'ok' && r.ip).map((r) => r.ip)).size,
          },
        };
      }
      pushProbesToAntigravity();
      void persistCache();
      const s = res.summary || {};
      lastMessage = {
        tone: (s.blocked || 0) === 0 && (s.dead || 0) === 0 ? 'good' : 'warn',
        text: `快测完成：${s.ok || 0} 正常、${s.blocked || 0} 送中、${s.dead || 0} 超时。`,
      };
      return { success: true, result: res, state: await buildSnapshot() };
    } finally {
      mihomoScanning = false;
      scanProgress = null;
    }
  }

  async function runAutoHealCheck() {
    await ready;
    if (disposed || mihomoScanning) return { success: false, skipped: true };
    const quick = await runProbeMihomoListeners();
    if (!quick?.success) return quick;
    const badListeners = (quick.result?.results || []).filter((r) => r.status === 'blocked' || r.status === 'dead');
    if (badListeners.length === 0) return { success: true, healed: false, badCount: 0 };

    const scanRes = await runMihomoScan({ includeHk: false });
    if (!scanRes?.success) {
      notify('Mihomo 巡检异常', `发现 ${badListeners.length} 个端口异常，但扫描新节点失败。`);
      return scanRes;
    }
    const current = readMihomo(settings);
    const lock = settings.mihomoRegionLock || 'JP';
    const recommended = pickRecommendedAssignments(scanRes.scan.results, current?.listeners || [], {
      preferUniqueIp: true,
      regionLock: lock,
    });
    const badPorts = new Set(badListeners.map((b) => Number(b.port)));
    const targetAssignments = recommended.filter((a) => badPorts.has(Number(a.port)));
    if (targetAssignments.length === 0) {
      notify('Mihomo 巡检告警', `端口 ${Array.from(badPorts).join(', ')} 异常，且无符合锁区（${regionLockLabel(lock)}）的干净节点，已保持原状未跨区切换。`);
      return { success: false, healed: false, badCount: badListeners.length };
    }
    const applied = await applyMihomoNodes({ assignments: targetAssignments, syncPoolLabels: true });
    if (applied?.success) {
      notify('Mihomo 已自动换节点', `已按锁区（${regionLockLabel(lock)}）将端口 ${targetAssignments.map((a) => a.port).join(', ')} 切换为干净节点（7892 未改动）。`);
    }
    return applied;
  }

  async function syncPoolLabelsFromListeners(listeners) {
    if (!antigravity?.getProxyConfig || !antigravity?.setProxyPoolConfig) return;
    const cfg = antigravity.getProxyConfig();
    const pool = Array.isArray(cfg?.proxyPool) ? cfg.proxyPool : [];
    if (pool.length === 0) return;
    const byPortUrl = new Map(
      (Array.isArray(listeners) ? listeners : []).map((l) => [`http://127.0.0.1:${l.port}`, l.proxy]),
    );
    let changed = false;
    const nextPool = pool.map((entry) => {
      const url = String(entry?.url || '').trim();
      // Always keep TNTCloud 7892 default label untouched; only update Mihomo listener labels.
      if (url === DEFAULT_AGY_PROXY_URL || !byPortUrl.has(url)) return { ...entry };
      const nextLabel = formatShortNodeLabel(byPortUrl.get(url));
      if (entry.label !== nextLabel) changed = true;
      return { ...entry, label: nextLabel };
    });
    if (changed) {
      await antigravity.setProxyPoolConfig({
        pool: nextPool,
        defaultUrl: cfg.defaultProxyUrl ?? DEFAULT_AGY_PROXY_URL,
      }).catch(() => {});
    }
  }

  async function runMihomoScan(input = {}) {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    if (mihomoScanning) {
      lastMessage = { tone: 'warn', text: 'Mihomo 节点检测正在进行中，请稍候…' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    mihomoScanning = true;
    scanProgress = { done: 0, total: 0, current: '', phase: 'scan' };
    try {
      const res = await scanMihomo({
        settings,
        includeHk: Boolean(input?.includeHk),
        probeExit,
        onProgress: (p) => {
          scanProgress = p;
          try { orca?.panels?.post?.('proxyMonitor.progress', p); } catch { /* ignore */ }
        },
      });
      if (!res?.success) {
        lastMessage = { tone: 'warn', text: res?.reason || 'Mihomo 节点检测失败。' };
        return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
      }
      lastMihomoScan = res;
      const nextProbes = { ...proxyProbes };
      for (const l of res.listeners || []) {
        if (l.scan) {
          nextProbes[`http://127.0.0.1:${l.port}`] = {
            ok: l.scan.status !== 'dead',
            url: `http://127.0.0.1:${l.port}`,
            ip: l.scan.ip,
            country: l.scan.country,
            googleCountry: l.scan.googleCountry,
            googleSearchStatus: l.scan.googleSearchStatus,
            googleSupported: l.scan.googleSupported,
            googleFlaggedReason: l.scan.googleFlaggedReason,
            latencyMs: l.scan.latencyMs,
            error: l.scan.error,
            checkedAt: l.scan.checkedAt ?? res.scannedAt,
          };
        }
      }
      proxyProbes = nextProbes;
      pushProbesToAntigravity();
      void persistCache();
      const s = res.summary || {};
      lastMessage = {
        tone: (s.ok || 0) > 0 ? 'good' : 'warn',
        text: `节点检测完成：${s.ok || 0} 个正常（${s.uniqueCleanIps || 0} 个独立 IP）、${s.blocked || 0} 个送中/不支持、${s.dead || 0} 个超时。`,
      };
      const finalState = await buildSnapshot();
      try { orca?.panels?.post?.('proxyMonitor.changed', finalState); } catch { /* ignore */ }
      return { success: true, scan: res, state: finalState };
    } finally {
      mihomoScanning = false;
      scanProgress = null;
    }
  }

  async function applyMihomoNodes(input = {}) {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    const assignments = Array.isArray(input?.assignments) ? input.assignments : [];
    if (assignments.length === 0) {
      lastMessage = { tone: 'warn', text: '没有需要切换的 Mihomo 端口。' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    const res = await applyMihomo({ settings, assignments });
    if (!res?.success) {
      lastMessage = { tone: 'warn', text: res?.reason || '切换 Mihomo 节点失败。' };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    if (lastMihomoScan?.results?.length) {
      const byName = new Map(lastMihomoScan.results.map((r) => [r.name, r]));
      const nextProbes = { ...proxyProbes };
      for (const a of assignments) {
        const sc = byName.get(a.proxy);
        if (!sc) continue;
        nextProbes[`http://127.0.0.1:${a.port}`] = {
          ok: sc.status !== 'dead',
          url: `http://127.0.0.1:${a.port}`,
          ip: sc.ip,
          country: sc.country,
          googleCountry: sc.googleCountry,
          googleSearchStatus: sc.googleSearchStatus,
          googleSupported: sc.googleSupported,
          googleFlaggedReason: sc.googleFlaggedReason,
          latencyMs: sc.latencyMs,
          error: sc.error,
          checkedAt: sc.checkedAt ?? lastMihomoScan.scannedAt,
        };
      }
      proxyProbes = nextProbes;
      pushProbesToAntigravity();
      void persistCache();
    }
    if (input?.syncPoolLabels !== false) {
      await syncPoolLabelsFromListeners(res.listeners);
    }
    if (antigravity?.refreshProxyHealth) {
      await antigravity.refreshProxyHealth(true).catch(() => {});
    }
    lastMessage = {
      tone: 'good',
      text: `已更新 Mihomo 端口 ${res.updatedPorts.join(', ')}${res.reloadNote || ''}（新启动的 agy 会话立即生效，7892 未改动）。`,
    };
    return { success: true, result: res, state: await buildSnapshot() };
  }

  async function autoAssignMihomoNodes(input = {}) {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    let scan = lastMihomoScan;
    if (!scan || input?.rescan) {
      const scanRes = await runMihomoScan({ includeHk: false });
      if (!scanRes?.success) return scanRes;
      scan = scanRes.scan;
    }
    const current = readMihomo(settings);
    const lock = normalizeRegionLock(input?.regionLock, settings.mihomoRegionLock || 'JP');
    const assignments = pickRecommendedAssignments(scan.results, current?.listeners || [], {
      preferUniqueIp: true,
      regionLock: lock,
    });
    if (assignments.length === 0) {
      lastMessage = { tone: 'warn', text: `未找到符合锁区（${regionLockLabel(lock)}）的干净 Mihomo 节点，已保持原绑定，未跨区切换。` };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    return applyMihomoNodes({ assignments, syncPoolLabels: input?.syncPoolLabels !== false });
  }

  async function read() {
    await ready;
    return buildSnapshot();
  }

  async function saveSettings(input) {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    const next = sanitizeSettings(input, settings);
    try {
      await orca.storage.set(SETTINGS_KEY, next);
      settings = next;
      syncAutoHealTimer();
      lastMessage = { tone: 'good', text: '已保存监控路径配置。' };
      return { success: true, state: await buildSnapshot() };
    } catch {
      return { success: false, reason: '无法保存监控配置。' };
    }
  }

  async function startAndOpen() {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    let status = await probe(settings.dashboardUrl);
    let started = false;
    if (!status.online) {
      if (!settings.dashboardScript || !exists(settings.dashboardScript)) {
        lastMessage = { tone: 'warn', text: '监控面板未在线，且未找到 dashboard.mjs 脚本（请在下方检查路径）。' };
        return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
      }
      try {
        const child = spawnProc('node', [settings.dashboardScript], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref?.();
        started = true;
      } catch (err) {
        lastMessage = { tone: 'warn', text: `启动监控脚本失败：${err?.message || err}` };
        return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
      }
      for (let i = 0; i < 8; i++) {
        await new Promise((r) => setTimeout(r, 400));
        status = await probe(settings.dashboardUrl);
        if (status.online) break;
      }
    }
    openUrl(settings.dashboardUrl);
    lastMessage = {
      tone: status.online ? 'good' : 'warn',
      text: status.online
        ? (started ? '已启动监控面板并在浏览器中打开。' : '监控面板已在线，已在浏览器中打开。')
        : '已尝试启动并打开浏览器，面板仍在初始化，请稍后点“检测状态”。',
    };
    return { success: true, started, online: status.online, state: await buildSnapshot() };
  }

  async function openOnly() {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    const ok = openUrl(settings.dashboardUrl);
    lastMessage = ok
      ? { tone: 'good', text: `已在浏览器打开 ${settings.dashboardUrl}` }
      : { tone: 'warn', text: '无法唤起系统浏览器。' };
    return { success: ok, state: await buildSnapshot() };
  }

  async function runPsScript(scriptPath, okText) {
    if (!scriptPath || !exists(scriptPath)) {
      lastMessage = { tone: 'warn', text: `未找到脚本文件：${scriptPath || '（未配置）'}` };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
    try {
      await execProc('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], { timeout: 30_000, windowsHide: true });
      if (antigravity?.refreshProxyHealth) {
        await antigravity.refreshProxyHealth(true).catch(() => {});
      }
      lastMessage = { tone: 'good', text: okText };
      return { success: true, state: await buildSnapshot() };
    } catch (err) {
      lastMessage = { tone: 'warn', text: `执行失败：${err?.message || err}` };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
  }

  async function stopDashboard() {
    await ready;
    if (disposed) return { success: false, reason: '插件已停止。' };
    try {
      if (process.platform === 'win32') {
        const ps = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*dashboard.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
        await execProc('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { timeout: 10_000, windowsHide: true });
      } else {
        await execProc('pkill', ['-f', 'dashboard.mjs'], { timeout: 5_000 });
      }
      await new Promise((r) => setTimeout(r, 300));
      lastMessage = { tone: 'good', text: '已停止 19099 监控面板进程。' };
      return { success: true, state: await buildSnapshot() };
    } catch (err) {
      lastMessage = { tone: 'warn', text: `停止失败：${err?.message || err}` };
      return { success: false, reason: lastMessage.text, state: await buildSnapshot() };
    }
  }

  return {
    read,
    saveSettings,
    saveProxyPool,
    probePoolProxy,
    probeMihomoListeners: runProbeMihomoListeners,
    scanMihomoNodes: runMihomoScan,
    applyMihomoNodes,
    autoAssignMihomoNodes,
    runAutoHealCheck,
    startAndOpen,
    openOnly,
    stopDashboard,
    setProxyBridgeTarget,
    controlProxyBridge,
    readProxyBridgeLog,
    startMihomo: async () => { await ready; return runPsScript(settings.mihomoStartScript, '已执行 Mihomo 启动脚本并刷新端口状态。'); },
    updateMihomo: async () => { await ready; return runPsScript(settings.mihomoUpdateScript, '已执行订阅更新与热重载并刷新状态。'); },
    dispose() {
      disposed = true;
      if (autoHealTimer) { cancel(autoHealTimer); autoHealTimer = null; }
    },
  };
}
