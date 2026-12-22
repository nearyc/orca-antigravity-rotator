import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { getAgyShimStatus, probeProxyExit } from '../antigravity/proxy-pool.mjs';

const execFileAsync = promisify(execFile);
const SETTINGS_KEY = 'proxy-monitor-settings';

export const DEFAULT_PROXY_MONITOR_SETTINGS = {
  dashboardUrl: 'http://127.0.0.1:19099/',
  dashboardScript: 'C:\\NeeProject\\magpieSource\\mihomo\\dashboard.mjs',
  mihomoStartScript: 'C:\\NeeProject\\magpieSource\\mihomo\\start.ps1',
  mihomoUpdateScript: 'C:\\NeeProject\\magpieSource\\mihomo\\update-sub.ps1',
};

function sanitizeSettings(input, fallback = DEFAULT_PROXY_MONITOR_SETTINGS) {
  const s = (v, fb) => (typeof v === 'string' ? v.trim() : fb);
  const url = s(input?.dashboardUrl, fallback.dashboardUrl) || DEFAULT_PROXY_MONITOR_SETTINGS.dashboardUrl;
  return {
    dashboardUrl: /^https?:\/\//i.test(url) ? url : DEFAULT_PROXY_MONITOR_SETTINGS.dashboardUrl,
    dashboardScript: s(input?.dashboardScript, fallback.dashboardScript),
    mihomoStartScript: s(input?.mihomoStartScript, fallback.mihomoStartScript),
    mihomoUpdateScript: s(input?.mihomoUpdateScript, fallback.mihomoUpdateScript),
  };
}

function fileExists(filePath) {
  if (!filePath) return false;
  try { return existsSync(filePath); } catch { return false; }
}

async function probeDashboard(dashboardUrl) {
  const base = String(dashboardUrl || '').replace(/\/+$/, '');
  if (!base) return { online: false, summary: null };
  try {
    const res = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(2500) });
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
} = {}) {
  let settings = { ...DEFAULT_PROXY_MONITOR_SETTINGS };
  let lastMessage = null;
  let disposed = false;

  const ready = Promise.resolve()
    .then(() => orca.storage.get(SETTINGS_KEY))
    .then((saved) => {
      if (saved && typeof saved === 'object') {
        settings = sanitizeSettings(saved, DEFAULT_PROXY_MONITOR_SETTINGS);
      }
    })
    .catch(() => {});

  async function buildSnapshot() {
    const [status, health] = await Promise.all([
      probe(settings.dashboardUrl),
      antigravity?.refreshProxyHealth ? antigravity.refreshProxyHealth(false).catch(() => ({})) : Promise.resolve({}),
    ]);
    const poolCfg = antigravity?.getProxyConfig ? antigravity.getProxyConfig() : { proxyPool: [], defaultProxyUrl: '' };
    return {
      settings: { ...settings },
      files: {
        dashboardScript: exists(settings.dashboardScript),
        mihomoStartScript: exists(settings.mihomoStartScript),
        mihomoUpdateScript: exists(settings.mihomoUpdateScript),
      },
      online: status.online,
      summary: status.summary,
      proxyPool: poolCfg.proxyPool || [],
      defaultProxyUrl: poolCfg.defaultProxyUrl ?? '',
      proxyHealth: health || {},
      shim: readShim(),
      lastMessage,
      checkedAt: Date.now(),
    };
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
    const result = await probeExit(url);
    if (antigravity?.refreshProxyHealth) {
      await antigravity.refreshProxyHealth(true).catch(() => {});
    }
    return { success: result.ok, result, state: await buildSnapshot() };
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
    startAndOpen,
    openOnly,
    stopDashboard,
    startMihomo: async () => { await ready; return runPsScript(settings.mihomoStartScript, '已执行 Mihomo 启动脚本。'); },
    updateMihomo: async () => { await ready; return runPsScript(settings.mihomoUpdateScript, '已执行订阅更新与热重载脚本。'); },
    dispose() { disposed = true; },
  };
}
