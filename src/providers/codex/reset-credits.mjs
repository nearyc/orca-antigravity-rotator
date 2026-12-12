import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { OrcaFailure } from '../../clients/orca-cli.mjs';
import { cleanText } from '../../core/switch-history.mjs';
import { defaultCodexConfigPath } from './fallback.mjs';

export const AUTO_REDEEM_WINDOW_MS = 10 * 60_000;
const INIT_TIMEOUT_MS = 10_000;
const REDEEM_TIMEOUT_MS = 20_000;
const SAFE_ACCOUNT_ID = /^[A-Za-z0-9._-]+$/;

export function resolveOrcaUserDataDir(env = process.env, platform = process.platform, home = homedir()) {
  const explicit = cleanText(env?.ORCA_USER_DATA_PATH);
  if (explicit) return explicit;
  if (platform === 'win32') {
    const appData = cleanText(env?.APPDATA) || join(home, 'AppData', 'Roaming');
    return join(appData, 'orca');
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca');
  }
  const xdg = cleanText(env?.XDG_CONFIG_HOME) || join(home, '.config');
  return join(xdg, 'orca');
}

function readAuthMode(authPath) {
  let text;
  try {
    text = readFileSync(authPath, 'utf8');
  } catch (err) {
    return err?.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'corrupt';
    const rawMode = typeof parsed.auth_mode === 'string' ? parsed.auth_mode.trim().toLowerCase() : '';
    if (rawMode === 'apikey' || rawMode === 'api_key' || rawMode === 'api-key') return 'apikey';
    if (rawMode === 'chatgpt' || parsed.tokens) return 'chatgpt';
    return parsed.OPENAI_API_KEY ? 'apikey' : 'other';
  } catch {
    return 'corrupt';
  }
}

export function resolveCodexAccountHome(orcaAccountArg, {
  env = process.env,
  platform = process.platform,
  home = homedir(),
  codexConfigPath = defaultCodexConfigPath(home),
  exists = existsSync,
} = {}) {
  const arg = cleanText(orcaAccountArg);
  if (!arg || arg.startsWith('-') || arg.includes('..') || arg.includes('/') || arg.includes('\\') || !SAFE_ACCOUNT_ID.test(arg)) {
    throw new OrcaFailure('无效的 Codex 账号目录标识，无法兑换重置券。');
  }
  const codexHomePath = arg === 'system'
    ? dirname(codexConfigPath)
    : join(resolveOrcaUserDataDir(env, platform, home), 'codex-accounts', arg, 'home');
  const authPath = join(codexHomePath, 'auth.json');
  if (!exists(authPath)) {
    throw new OrcaFailure('未找到该 Codex 账号的登录凭据目录（auth.json），无法兑换重置券。');
  }
  const authMode = readAuthMode(authPath);
  if (authMode === 'apikey') {
    throw new OrcaFailure('该目录当前处于 API Key 保底状态，请先切回 OAuth 账号后再操作重置券。');
  }
  if (authMode !== 'chatgpt') {
    throw new OrcaFailure('该 Codex 账号缺少有效的 ChatGPT OAuth 凭据，无法兑换重置券。');
  }
  return codexHomePath;
}

export function resolveCodexCliCommand({
  env = process.env,
  platform = process.platform,
  home = homedir(),
  exists = existsSync,
  execPath = process.execPath,
} = {}) {
  const pathEnv = env?.PATH || env?.Path || '';
  const dirs = pathEnv.split(delimiter).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean);

  if (platform === 'win32') {
    // 1. Check PATH for codex.exe or npm codex.cmd -> invoke codex.js directly with Node (no cmd.exe flash).
    for (const dir of dirs) {
      const exe = join(dir, 'codex.exe');
      if (exists(exe)) return { command: exe, prefixArgs: [] };
      const npmJs = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (exists(join(dir, 'codex.cmd')) && exists(npmJs)) {
        return { command: execPath, prefixArgs: [npmJs] };
      }
    }
    // 2. Check standard Windows npm global directory.
    const appData = cleanText(env?.APPDATA) || join(home, 'AppData', 'Roaming');
    const globalNpmJs = join(appData, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (exists(globalNpmJs)) return { command: execPath, prefixArgs: [globalNpmJs] };
    // 3. Check Codex Desktop bundled binaries under %LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe.
    const localAppData = cleanText(env?.LOCALAPPDATA) || join(home, 'AppData', 'Local');
    const desktopBinRoot = join(localAppData, 'OpenAI', 'Codex', 'bin');
    try {
      const entries = readdirSync(desktopBinRoot)
        .map((name) => join(desktopBinRoot, name, 'codex.exe'))
        .filter((p) => exists(p))
        .sort((a, b) => {
          try { return statSync(b).mtimeMs - statSync(a).mtimeMs; } catch { return 0; }
        });
      if (entries.length) return { command: entries[0], prefixArgs: [] };
    } catch { /* Desktop bundle optional. */ }
    throw new OrcaFailure('未在本机找到 codex CLI，请确认已安装 Codex CLI。');
  }

  for (const dir of dirs) {
    const candidate = join(dir, 'codex');
    if (exists(candidate)) return { command: candidate, prefixArgs: [] };
  }
  return { command: 'codex', prefixArgs: [] };
}

export function mapResetCreditOutcome(result) {
  const outcome = result && typeof result === 'object' ? result.outcome : null;
  if (outcome === 'reset' || outcome === 'nothingToReset' || outcome === 'noCredit' || outcome === 'alreadyRedeemed') {
    return outcome;
  }
  throw new OrcaFailure(`Codex 返回了未知的重置券兑换结果：${typeof outcome === 'string' ? outcome : 'empty'}。`);
}

export function consumeCodexResetCredit({
  codexHomePath,
  idempotencyKey = randomUUID(),
  env = process.env,
  platform = process.platform,
  home = homedir(),
  timeoutMs = REDEEM_TIMEOUT_MS,
  spawnProcess = spawn,
  resolveCli = resolveCodexCliCommand,
}) {
  if (!cleanText(codexHomePath)) return Promise.reject(new OrcaFailure('缺少 Codex 账号运行目录。'));
  const key = cleanText(idempotencyKey);
  if (!key) return Promise.reject(new OrcaFailure('缺少幂等请求标识。'));

  let cli;
  try {
    cli = resolveCli({ env, platform, home });
  } catch (err) {
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    const child = spawnProcess(cli.command, [...cli.prefixArgs, 'app-server'], {
      env: { ...env, CODEX_HOME: codexHomePath },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let settled = false;
    let buffer = '';
    let stderr = '';
    let timer = null;
    const initId = 1;
    const redeemId = 2;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(value);
    };

    const armTimer = (ms, label) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => finish(new OrcaFailure(label)), ms);
    };
    armTimer(INIT_TIMEOUT_MS, '启动 codex app-server 超时，请重试。');

    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });
    child.on('error', (err) => {
      finish(new OrcaFailure(err?.code === 'ENOENT' ? '未找到 codex 可执行文件。' : `无法启动 codex：${err?.message || 'unknown'}`));
    });
    child.stdin?.on('error', () => {});
    child.on('close', (code) => {
      if (!settled) {
        finish(new OrcaFailure(`codex 进程意外退出（退出码 ${code ?? 'unknown'}）${stderr.trim() ? `：${stderr.trim().slice(0, 160)}` : ''}。`));
      }
    });

    child.stdout?.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === initId) {
          if (msg.error) {
            finish(new OrcaFailure(`Codex 初始化失败：${msg.error.message || msg.error.code}`));
            return;
          }
          armTimer(timeoutMs, '兑换 Codex 重置券超时，请在稍后刷新确认是否已生效。');
          try {
            child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} })}\n`);
            child.stdin.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: redeemId,
              method: 'account/rateLimitResetCredit/consume',
              params: { idempotencyKey: key },
            })}\n`);
          } catch (err) {
            finish(new OrcaFailure(`发送重置券请求失败：${err?.message || 'write error'}`));
          }
        } else if (msg.id === redeemId) {
          if (msg.error) {
            const msgText = msg.error.message || String(msg.error.code);
            if (msg.error.code === -32601 || msgText.includes('unknown variant')) {
              finish(new OrcaFailure('当前 Codex CLI 版本过旧，不支持通过 RPC 兑换重置券，请升级 Codex CLI。'));
            } else {
              finish(new OrcaFailure(`兑换重置券失败：${msgText}`));
            }
            return;
          }
          try {
            finish(null, { outcome: mapResetCreditOutcome(msg.result) });
          } catch (err) {
            finish(err);
          }
          return;
        }
      }
    });

    try {
      child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id: initId,
        method: 'initialize',
        params: { clientInfo: { name: 'orca-rotator-plugin', version: '1.1.0' } },
      })}\n`);
    } catch (err) {
      finish(new OrcaFailure(`写入 Codex 初始化请求失败：${err?.message || 'write error'}`));
    }
  });
}

export function resetCreditLedgerKey(accountKey, expiresAt) {
  if (!accountKey || !Number.isFinite(expiresAt)) return null;
  // Round to nearest minute to absorb minor timestamp jitter between Orca & Cockpit sources.
  return `${accountKey}:${Math.round(expiresAt / 60_000)}`;
}

export function accountHasConsumedQuota(account) {
  if (!account) return false;
  if (account.monthlyOnly) {
    return Boolean(account.monthly?.valid && account.monthly.remaining < 100);
  }
  const fiveUsed = Boolean(account.fiveHour?.valid && account.fiveHour.remaining < 100);
  const weekUsed = Boolean(account.weekly?.valid && account.weekly.remaining < 100);
  return fiveUsed || weekUsed;
}

export function findExpiringResetCreditCandidate(accounts, {
  now,
  windowMs = AUTO_REDEEM_WINDOW_MS,
  getKey = (acc) => acc.identityKey || acc.id,
  ledger = {},
} = {}) {
  if (!Array.isArray(accounts) || !Number.isFinite(now)) return null;
  let best = null;
  for (const account of accounts) {
    if (!account?.switchable || !account?.orcaAccountArg) continue;
    const credits = account.resetCredits;
    if (!credits || !(credits.availableCount > 0) || !Number.isFinite(credits.nextExpiresAt)) continue;
    const msLeft = credits.nextExpiresAt - now;
    if (msLeft <= 0 || msLeft > windowMs) continue;
    // Never waste a credit on an account whose quota is already 100% full (or unknown).
    if (!accountHasConsumedQuota(account)) continue;
    const key = resetCreditLedgerKey(getKey(account), credits.nextExpiresAt);
    const entry = key ? ledger[key] : null;
    if (entry && (entry.status === 'done' || entry.status === 'failed')) continue;
    if (!best || credits.nextExpiresAt < best.expiresAt) {
      best = { account, expiresAt: credits.nextExpiresAt, msLeft, ledgerKey: key };
    }
  }
  return best;
}
