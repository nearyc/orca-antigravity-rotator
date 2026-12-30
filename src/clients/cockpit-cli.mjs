import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const SAFE_ID_RE = /^[\w.-]{1,160}$/;

function assertSafeIds(ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw new Error('缺少账号 ID。');
  }
  const clean = [];
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || id === '.' || id === '..' || id.startsWith('-') || !SAFE_ID_RE.test(id)) {
      throw new Error(`无效的账号 ID：${String(raw).slice(0, 40)}`);
    }
    clean.push(id);
  }
  return clean;
}

function cleanArg(value, label) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.startsWith('-') || /[\u0000-\u001f\u007f]/.test(text)) {
    throw new Error(`无效的 ${label} 参数。`);
  }
  return text;
}

export function resolveCockpitCliPath({ cliPath = null, env = process.env, exists = existsSync } = {}) {
  if (typeof cliPath === 'string' && cliPath.trim()) {
    return exists(cliPath.trim()) ? cliPath.trim() : null;
  }
  const envPath = env?.COCKPIT_CLI_PATH?.trim();
  if (envPath && exists(envPath)) return envPath;

  const localAppData = env?.LOCALAPPDATA?.trim();
  if (localAppData) {
    const candidate = join(localAppData, 'Cockpit Tools', 'cockpit-cli-bundled.exe');
    if (exists(candidate)) return candidate;
  }
  const userProfile = env?.USERPROFILE?.trim();
  if (userProfile) {
    const candidate = join(userProfile, 'AppData', 'Local', 'Cockpit Tools', 'cockpit-cli-bundled.exe');
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function defaultExecCli(binaryPath, args, { timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    execFile(binaryPath, args, {
      env,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: MAX_BUFFER_BYTES,
    }, (error, stdout, stderr) => {
      if (error) {
        const stderrText = String(stderr || '').trim();
        const stdoutText = String(stdout || '').trim();
        const detail = stderrText || stdoutText || error.message || 'CLI_ERROR';
        const wrapped = new Error(detail.slice(0, 600));
        wrapped.code = error.code;
        wrapped.stdout = stdoutText;
        wrapped.stderr = stderrText;
        reject(wrapped);
        return;
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

function parseJsonOutput(raw, { allowNull = false } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) return allowNull ? null : {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Cockpit CLI 返回了非 JSON 输出：${text.slice(0, 160)}`);
  }
}

export function createCockpitCli({
  cliPath = null,
  env = process.env,
  execCli = null,
  exists = existsSync,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  async function invoke(args, { allowNull = false, callTimeoutMs = timeoutMs } = {}) {
    const binary = execCli ? (cliPath || 'cockpit-cli-bundled.exe') : resolveCockpitCliPath({ cliPath, env, exists });
    if (!binary) {
      throw new Error('未找到 Cockpit CLI（cockpit-cli-bundled.exe）。');
    }
    const runner = execCli ?? defaultExecCli;
    const result = await runner(binary, args, { timeoutMs: callTimeoutMs, env });
    const stdout = typeof result === 'string' ? result : result?.stdout ?? '';
    return parseJsonOutput(stdout, { allowNull });
  }

  return {
    isAvailable: () => Boolean(execCli || resolveCockpitCliPath({ cliPath, env, exists })),

    async pelicanStartFingerprint(accountId, { model = 'gpt-6.3-astra', concurrency = 1 } = {}) {
      const [id] = assertSafeIds([accountId]);
      const safeModel = cleanArg(model, 'model');
      const conc = Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10 ? concurrency : 1;
      return invoke([
        'pelican', 'start', '--json',
        '--mode', 'fingerprint',
        '--model', safeModel,
        '--concurrency', String(conc),
        id,
      ], { callTimeoutMs: 45_000 });
    },

    async pelicanGet(batchId) {
      const safeBatchId = cleanArg(batchId, 'batchId');
      return invoke(['pelican', 'get', '--json', safeBatchId]);
    },

    async pelicanActive() {
      return invoke(['pelican', 'active', '--json'], { allowNull: true });
    },

    async apiServiceMembers() {
      const data = await invoke(['api-service', 'members', '--json'], { allowNull: true });
      if (Array.isArray(data)) return data;
      if (Array.isArray(data?.members)) return data.members;
      if (Array.isArray(data?.accountIds)) {
        return data.accountIds.map((accountId) => ({ accountId, mode: 'codex', paused: false }));
      }
      return [];
    },

    async apiServiceAdd(ids) {
      const safeIds = assertSafeIds(ids);
      return invoke(['api-service', 'add', '--json', ...safeIds]);
    },

    async apiServiceRemove(ids) {
      const safeIds = assertSafeIds(ids);
      return invoke(['api-service', 'remove', '--json', ...safeIds]);
    },

    async accountTagsUpdate(ids, { add = [], remove = [] } = {}) {
      const safeIds = assertSafeIds(ids);
      const args = ['account', 'tags', '--json'];
      for (const tag of add) {
        const cleaned = typeof tag === 'string' ? tag.trim() : '';
        if (cleaned) args.push('--add', cleaned);
      }
      for (const tag of remove) {
        const cleaned = typeof tag === 'string' ? tag.trim() : '';
        if (cleaned) args.push('--remove', cleaned);
      }
      if (args.length === 3) return { ok: true, skipped: true };
      args.push(...safeIds);
      return invoke(args);
    },

    async accountGroupsList() {
      try {
        const data = await invoke(['account', 'groups', '--json'], { allowNull: true });
        if (Array.isArray(data?.groups)) return { supported: true, groups: data.groups };
        if (Array.isArray(data)) return { supported: true, groups: data };
        return { supported: true, groups: [] };
      } catch (err) {
        return { supported: false, groups: [], reason: err?.message || 'unsupported' };
      }
    },

    async accountGroupAdd(group, ids) {
      const safeGroup = typeof group === 'string' ? group.trim() : '';
      if (!safeGroup) return { ok: false, skipped: true, reason: 'empty_group' };
      try {
        const safeIds = assertSafeIds(ids);
        const res = await invoke(['account', 'group', 'add', '--json', safeGroup, ...safeIds]);
        return { ok: true, result: res };
      } catch (err) {
        // Safe degradation: groups may not exist yet or older CLI builds may not support it.
        return { ok: false, skipped: true, reason: err?.message || 'group_add_failed' };
      }
    },

    async accountGroupRemove(group, ids) {
      const safeGroup = typeof group === 'string' ? group.trim() : '';
      if (!safeGroup) return { ok: false, skipped: true, reason: 'empty_group' };
      try {
        const safeIds = assertSafeIds(ids);
        const res = await invoke(['account', 'group', 'remove', '--json', safeGroup, ...safeIds]);
        return { ok: true, result: res };
      } catch (err) {
        return { ok: false, skipped: true, reason: err?.message || 'group_remove_failed' };
      }
    },
  };
}
