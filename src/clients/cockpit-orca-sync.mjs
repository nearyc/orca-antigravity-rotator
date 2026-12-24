import { createDecipheriv, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { cleanText } from '../core/switch-history.mjs';
import { discoverCockpit, normalizedEmail, requestCockpit } from './cockpit-client.mjs';

const RPC_TIMEOUT_MS = 20_000;

function resolveCockpitDataRoot(home = homedir(), env = process.env) {
  const dev = env.COCKPIT_TOOLS_PROFILE?.trim().toLowerCase() === 'dev';
  const suffix = dev ? '_dev' : '';
  let root = env.COCKPIT_TOOLS_DATA_DIR?.trim();
  if (!root) {
    const marker = join(home, `.cockpit_tools${suffix}-data-root.json`);
    if (existsSync(marker)) {
      try {
        const parsed = JSON.parse(readFileSync(marker, 'utf8'));
        if (typeof parsed === 'string') root = parsed.trim();
      } catch { /* Fall back to default directories. */ }
    }
  }
  if (!root) {
    const legacy = join(home, `.antigravity_cockpit${suffix}`);
    if (existsSync(legacy)) root = legacy;
    else root = join(home, `.cockpit_tools${suffix}`);
  }
  if (!root || !isAbsolute(root)) {
    throw new Error('无法定位 Cockpit Tools 本地数据目录。');
  }
  return root;
}

export function resolveOrcaUserDataDir(env = process.env, home = homedir(), platform = process.platform) {
  const explicit = cleanText(env?.ORCA_USER_DATA_DIR);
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

export function readOrcaRuntimeConnection(userDataDir = resolveOrcaUserDataDir()) {
  const runtimePath = join(userDataDir, 'orca-runtime.json');
  let doc;
  try {
    doc = JSON.parse(readFileSync(runtimePath, 'utf8'));
  } catch {
    throw new Error('未检测到运行中的 Orca 本地运行时（orca-runtime.json），请先打开 Orca 桌面端。');
  }
  const transports = Array.isArray(doc?.transports) ? doc.transports : [];
  const preferred = process.platform === 'win32'
    ? transports.find((t) => t?.kind === 'named-pipe' && typeof t?.endpoint === 'string')
    : transports.find((t) => t?.kind === 'unix' && typeof t?.endpoint === 'string');
  if (!preferred?.endpoint || typeof doc?.authToken !== 'string' || !doc.authToken) {
    throw new Error('Orca 本地运行时连接信息不完整，请重启 Orca 后重试。');
  }
  return {
    runtimeId: cleanText(doc.runtimeId) || '',
    endpoint: preferred.endpoint,
    authToken: doc.authToken,
  };
}

export function callOrcaRuntimeRpc(conn, method, params = {}, timeoutMs = RPC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const sock = net.connect(conn.endpoint);
    let settled = false;
    let buf = '';

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err);
      else resolve(result);
    };

    const timer = setTimeout(() => {
      finish(new Error(`Orca 本地 RPC 超时（${method}）。`));
    }, timeoutMs);

    sock.on('error', (err) => {
      finish(new Error(`连接 Orca 本地运行时失败：${err?.message || 'ERR'}`));
    });

    sock.on('connect', () => {
      try {
        sock.write(`${JSON.stringify({ id, authToken: conn.authToken, method, params })}\n`);
      } catch (err) {
        finish(new Error(`发送 Orca RPC 请求失败：${err?.message || 'ERR'}`));
      }
    });

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let frame;
        try { frame = JSON.parse(line); } catch { continue; }
        if (frame?._keepalive || frame?.id !== id) continue;
        if (conn.runtimeId && frame?._meta?.runtimeId && frame._meta.runtimeId !== conn.runtimeId) {
          finish(new Error('Orca 运行时实例不匹配，请重试。'));
          return;
        }
        if (frame?.ok === true) {
          finish(null, frame.result ?? null);
          return;
        }
        finish(new Error(frame?.error?.message || `Orca RPC 调用失败（${method}）。`));
        return;
      }
    });

    sock.on('end', () => {
      if (!settled) finish(new Error('Orca 运行时在响应前关闭了连接。'));
    });
  });
}

export function decryptCockpitAccountFile(filePath, keyBytes) {
  const raw = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!raw || typeof raw !== 'object') throw new Error('账号文件格式无效');
  if (!raw.ciphertext || !raw.nonce) return raw;
  if (!keyBytes || keyBytes.length !== 32) {
    throw new Error('Cockpit 本地加密密钥无效或缺失。');
  }
  const nonce = Buffer.from(raw.nonce, 'base64');
  const buf = Buffer.from(raw.ciphertext, 'base64');
  if (buf.length <= 16) throw new Error('账号密文损坏');
  const ct = buf.subarray(0, buf.length - 16);
  const tag = buf.subarray(buf.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', keyBytes, nonce);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  return JSON.parse(plain);
}

export function readCockpitCodexAccountsFromDisk(home = homedir(), env = process.env) {
  const root = resolveCockpitDataRoot(home, env);
  const dir = join(root, 'codex_accounts');
  if (!existsSync(dir)) return [];
  const keyPath = join(root, 'secure-account-storage.key');
  const keyBytes = existsSync(keyPath) ? Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64') : null;

  const accounts = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const doc = decryptCockpitAccountFile(join(dir, name), keyBytes);
      const authMode = cleanText(doc?.auth_mode).toLowerCase();
      if (authMode === 'api_key' || authMode === 'apikey') continue;
      const accessToken = cleanText(doc?.tokens?.access_token);
      const refreshToken = cleanText(doc?.tokens?.refresh_token);
      const idToken = cleanText(doc?.tokens?.id_token);
      if (!accessToken || (!refreshToken && !idToken)) continue;
      const email = cleanText(doc?.email) || null;
      const accountId = cleanText(doc?.account_id) || cleanText(doc?.tokens?.account_id) || null;
      accounts.push({
        cockpitId: cleanText(doc?.id) || name.replace(/\.json$/, ''),
        email,
        accountId,
        tokens: {
          access_token: accessToken,
          ...(accountId ? { account_id: accountId } : {}),
          ...(idToken ? { id_token: idToken } : {}),
          ...(refreshToken ? { refresh_token: refreshToken } : {}),
        },
        lastRefresh: cleanText(doc?.token_updated_at) || new Date().toISOString(),
      });
    } catch { /* Skip unreadable or corrupt account files without crashing the whole sync. */ }
  }
  return accounts;
}

function matchCodexAccount(cockpitAcc, orcaHostAccounts) {
  if (cockpitAcc.accountId) {
    const byPid = orcaHostAccounts.find((o) => cleanText(o?.providerAccountId) === cockpitAcc.accountId);
    if (byPid) return byPid;
  }
  const email = normalizedEmail(cockpitAcc.email);
  if (!email) return null;
  const byEmail = orcaHostAccounts.filter((o) => normalizedEmail(o?.email) === email);
  return byEmail.length === 1 ? byEmail[0] : null;
}

function toLowerKeySet(value) {
  const out = new Set();
  if (!value) return out;
  for (const item of value) {
    const cleaned = cleanText(item).toLowerCase();
    if (cleaned) out.add(cleaned);
  }
  return out;
}

function isFilteredSyncAccount(acc, excludedKeys, expiredKeys) {
  const candidates = [
    cleanText(acc?.id).toLowerCase(),
    cleanText(acc?.cockpitId).toLowerCase(),
    cleanText(acc?.accountId).toLowerCase(),
    normalizedEmail(acc?.email),
  ].filter(Boolean);
  const excluded = candidates.some((key) => excludedKeys.has(key));
  const expired = !excluded && candidates.some((key) => expiredKeys.has(key));
  return { excluded, expired };
}

export function planCodexCockpitSync(cockpitAccounts, orcaState, options = {}) {
  const excludedKeys = toLowerKeySet(options?.excludedKeys);
  const expiredKeys = toLowerKeySet(options?.expiredKeys);
  const hostAccounts = (Array.isArray(orcaState?.accounts) ? orcaState.accounts : [])
    .filter((item) => item && item.managedHomeRuntime !== 'wsl');
  const matchedOrcaIds = new Set();
  const toAdd = [];
  let ignoredExcludedCount = 0;
  let ignoredExpiredCount = 0;
  for (const cAcc of cockpitAccounts) {
    const match = matchCodexAccount(cAcc, hostAccounts);
    if (match) {
      matchedOrcaIds.add(match.id);
      continue;
    }
    const status = isFilteredSyncAccount(cAcc, excludedKeys, expiredKeys);
    if (status.excluded) { ignoredExcludedCount += 1; continue; }
    if (status.expired) { ignoredExpiredCount += 1; continue; }
    toAdd.push(cAcc);
  }
  const toRemove = hostAccounts.filter((oAcc) => !matchedOrcaIds.has(oAcc.id));
  return {
    platform: 'codex',
    cockpitCount: cockpitAccounts.length,
    orcaCount: hostAccounts.length,
    toAdd,
    toRemove,
    ignoredExcludedCount,
    ignoredExpiredCount,
    alreadySynced: toAdd.length === 0 && toRemove.length === 0,
  };
}

export async function previewCodexCockpitSync({
  home = homedir(),
  env = process.env,
  userDataDir = resolveOrcaUserDataDir(env, home),
  rpcCall = callOrcaRuntimeRpc,
  excludedKeys,
  expiredKeys,
} = {}) {
  const cockpitAccounts = readCockpitCodexAccountsFromDisk(home, env);
  const conn = readOrcaRuntimeConnection(userDataDir);
  const listRes = await rpcCall(conn, 'accounts.list', { refreshUsage: false });
  return planCodexCockpitSync(cockpitAccounts, listRes?.codex ?? { accounts: [] }, { excludedKeys, expiredKeys });
}

export async function executeCodexCockpitSync({
  home = homedir(),
  env = process.env,
  userDataDir = resolveOrcaUserDataDir(env, home),
  rpcCall = callOrcaRuntimeRpc,
  excludedKeys,
  expiredKeys,
} = {}) {
  const cockpitAccounts = readCockpitCodexAccountsFromDisk(home, env);
  const conn = readOrcaRuntimeConnection(userDataDir);
  const initialList = await rpcCall(conn, 'accounts.list', { refreshUsage: false });
  const plan = planCodexCockpitSync(cockpitAccounts, initialList?.codex ?? { accounts: [] }, { excludedKeys, expiredKeys });
  if (plan.alreadySynced) {
    return { added: 0, removed: 0, errors: [], plan };
  }

  let added = 0;
  let removed = 0;
  const errors = [];

  for (const acc of plan.toAdd) {
    const tmpHome = mkdtempSync(join(tmpdir(), 'orca-rotator-codex-sync-'));
    try {
      writeFileSync(join(tmpHome, 'auth.json'), `${JSON.stringify({
        OPENAI_API_KEY: null,
        auth_mode: 'chatgpt',
        last_refresh: acc.lastRefresh || new Date().toISOString(),
        tokens: acc.tokens,
      }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rpcCall(conn, 'accounts.addCodexFromHome', { sourceHome: tmpHome, runtime: 'host' });
      added += 1;
    } catch (err) {
      errors.push(`添加 ${acc.email || acc.cockpitId} 失败：${err?.message || 'ERR'}`);
    } finally {
      try { rmSync(tmpHome, { recursive: true, force: true }); } catch { /* Best-effort cleanup. */ }
    }
  }

  for (const orcaAcc of plan.toRemove) {
    try {
      await rpcCall(conn, 'accounts.removeCodex', { accountId: orcaAcc.id });
      removed += 1;
    } catch (err) {
      errors.push(`移除 ${orcaAcc.email || orcaAcc.id} 失败：${err?.message || 'ERR'}`);
    }
  }

  return { added, removed, errors, plan };
}

export function planAntigravityCockpitSync(cockpitAccounts, orcaState, options = {}) {
  const excludedKeys = toLowerKeySet(options?.excludedKeys);
  const expiredKeys = toLowerKeySet(options?.expiredKeys);
  const orcaAccounts = Array.isArray(orcaState?.accounts) ? orcaState.accounts : [];
  const orcaByEmail = new Map();
  for (const acc of orcaAccounts) {
    const email = normalizedEmail(acc?.email);
    if (email && !orcaByEmail.has(email)) orcaByEmail.set(email, acc);
  }
  const cockpitEmails = new Set();
  const toAdd = [];
  let ignoredExcludedCount = 0;
  let ignoredExpiredCount = 0;
  for (const cAcc of cockpitAccounts) {
    const email = normalizedEmail(cAcc?.email);
    if (!email) continue;
    cockpitEmails.add(email);
    if (orcaByEmail.has(email)) continue;
    const status = isFilteredSyncAccount(cAcc, excludedKeys, expiredKeys);
    if (status.excluded) { ignoredExcludedCount += 1; continue; }
    if (status.expired) { ignoredExpiredCount += 1; continue; }
    toAdd.push(cAcc);
  }
  const toRemove = orcaAccounts.filter((oAcc) => {
    const email = normalizedEmail(oAcc?.email);
    return !email || !cockpitEmails.has(email);
  });
  return {
    platform: 'antigravity',
    cockpitCount: cockpitAccounts.length,
    orcaCount: orcaAccounts.length,
    toAdd,
    toRemove,
    ignoredExcludedCount,
    ignoredExpiredCount,
    alreadySynced: toAdd.length === 0 && toRemove.length === 0,
  };
}

function extractCockpitRoster(listRes) {
  if (Array.isArray(listRes)) return listRes;
  if (Array.isArray(listRes?.accounts)) return listRes.accounts;
  return [];
}

export async function previewAntigravityCockpitSync({
  home = homedir(),
  env = process.env,
  userDataDir = resolveOrcaUserDataDir(env, home),
  rpcCall = callOrcaRuntimeRpc,
  cockpitDiscover = () => discoverCockpit(home, env),
  cockpitRequest = requestCockpit,
  excludedKeys,
  expiredKeys,
} = {}) {
  const server = await cockpitDiscover();
  const listRes = await cockpitRequest(server, { platform: 'antigravity', operation: 'list' }, 6000);
  const cockpitAccounts = extractCockpitRoster(listRes);
  const conn = readOrcaRuntimeConnection(userDataDir);
  const orcaState = await rpcCall(conn, 'accounts.antigravityList', { runtime: 'host' });
  return planAntigravityCockpitSync(cockpitAccounts, orcaState, { excludedKeys, expiredKeys });
}

export async function executeAntigravityCockpitSync({
  home = homedir(),
  env = process.env,
  userDataDir = resolveOrcaUserDataDir(env, home),
  rpcCall = callOrcaRuntimeRpc,
  cockpitDiscover = () => discoverCockpit(home, env),
  cockpitRequest = requestCockpit,
  excludedKeys,
  expiredKeys,
} = {}) {
  const server = await cockpitDiscover();
  const listRes = await cockpitRequest(server, { platform: 'antigravity', operation: 'list' }, 6000);
  const cockpitAccounts = extractCockpitRoster(listRes);
  const conn = readOrcaRuntimeConnection(userDataDir);
  const initialOrca = await rpcCall(conn, 'accounts.antigravityList', { runtime: 'host' });
  const plan = planAntigravityCockpitSync(cockpitAccounts, initialOrca, { excludedKeys, expiredKeys });
  if (plan.alreadySynced) {
    return { added: 0, removed: 0, errors: [], plan };
  }
  if (cockpitAccounts.length === 0 && plan.toRemove.length > 0) {
    throw new Error('Cockpit 返回的 Antigravity 账号列表为空，已中止同步以防误删 Orca 账号。');
  }

  const originalActiveId = cleanText(initialOrca?.selectedAccountId || initialOrca?.activeAccountId) || null;
  const originalActiveEmail = originalActiveId
    ? normalizedEmail(initialOrca?.accounts?.find((a) => a?.id === originalActiveId)?.email)
    : '';

  let added = 0;
  let removed = 0;
  const errors = [];

  for (const cAcc of plan.toAdd) {
    try {
      await cockpitRequest(
        server,
        { platform: 'antigravity', operation: 'switch', accountId: cAcc.id },
        15_000,
        globalThis.WebSocket,
        { allowWrite: true },
      );
      await rpcCall(conn, 'accounts.antigravityAddCurrent', { runtime: 'host' });
      added += 1;
    } catch (err) {
      errors.push(`添加 ${cAcc.email || cAcc.id} 失败：${err?.message || 'ERR'}`);
    }
  }

  if (plan.toRemove.length > 0) {
    let latestOrca = null;
    try {
      latestOrca = await rpcCall(conn, 'accounts.antigravityList', { runtime: 'host' });
    } catch { /* Fall back to direct removal if list refresh fails. */ }
    const removeIds = new Set(plan.toRemove.map((a) => a.id));
    const currentSelected = cleanText(latestOrca?.selectedAccountId || latestOrca?.activeAccountId) || null;
    if (currentSelected && removeIds.has(currentSelected)) {
      const survivor = (latestOrca?.accounts ?? []).find((a) => a?.id && !removeIds.has(a.id));
      if (survivor) {
        try {
          await rpcCall(conn, 'accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: survivor.id });
        } catch { /* Let remove report if select failed. */ }
      }
    }
  }

  for (const oAcc of plan.toRemove) {
    try {
      await rpcCall(conn, 'accounts.antigravityRemove', { target: { runtime: 'host' }, accountId: oAcc.id });
      removed += 1;
    } catch (err) {
      errors.push(`移除 ${oAcc.email || oAcc.id} 失败：${err?.message || 'ERR'}`);
    }
  }

  // Restore original active account (if still present) so sync doesn't silently drift the user's active account.
  if (added > 0 && originalActiveEmail) {
    try {
      const finalOrca = await rpcCall(conn, 'accounts.antigravityList', { runtime: 'host' });
      const restoreTarget = (finalOrca?.accounts ?? []).find((a) => normalizedEmail(a?.email) === originalActiveEmail);
      if (restoreTarget && restoreTarget.id !== (finalOrca?.selectedAccountId || finalOrca?.activeAccountId)) {
        await rpcCall(conn, 'accounts.antigravitySelect', { target: { runtime: 'host' }, accountId: restoreTarget.id });
      }
    } catch { /* Best-effort restore of original selection. */ }
  }

  return { added, removed, errors, plan };
}
