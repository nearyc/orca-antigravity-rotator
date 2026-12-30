import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export class OrcaFailure extends Error {}

export const refusal = (reason) => ({ success: false, reason });
export const explain = (err, fallback) => err instanceof OrcaFailure ? err.message : fallback;

export function resolveOrcaBinary(platform = process.platform, env = process.env, home = homedir(), exists = existsSync) {
  const override = env.ORCA_CLI_COMMAND;
  if (platform === 'win32') {
    const explicit = win32.isAbsolute(override || '') ? override.replace(/\.(cmd|bat)$/i, '.exe') : '';
    const local = env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local');
    const dirs = (env.Path ?? env.PATH ?? '').split(';').map((dir) => dir.trim().replace(/^"|"$/g, ''));
    return [
      /\.exe$/i.test(explicit) && explicit,
      win32.join(local, 'Programs', 'Orca', 'resources', 'bin', 'orca.exe'),
      ...dirs.filter((dir) => win32.isAbsolute(dir)).map((dir) => win32.join(dir, 'orca.exe')),
    ].find((candidate) => candidate && exists(candidate)) ?? null;
  }
  return [
    override && isAbsolute(override) && override,
    join(home, '.config', 'orca', 'linux-orca-cli-shim', 'orca'),
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca',
  ].find((candidate) => candidate && exists(candidate)) ?? (platform === 'linux' ? 'orca-ide' : 'orca');
}

export function orcaCommandEnv(platform = process.platform, inherited = process.env, home = homedir()) {
  const env = { ...inherited };
  // Orca's Windows worker allowlist omits APPDATA, but its CLI needs it to find the local runtime.
  if (platform === 'win32' && !env.APPDATA) env.APPDATA = win32.join(home, 'AppData', 'Roaming');
  delete env.ORCA_ENVIRONMENT;
  delete env.ORCA_PAIRING_CODE;
  return env;
}

function extractOrcaCliError(error) {
  const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : '';
  if (stdout) {
    for (const line of [stdout, ...stdout.split(/\r?\n/)]) {
      try {
        const parsed = JSON.parse(line);
        const msg = parsed?.error?.message || (typeof parsed?.error === 'string' ? parsed.error : '');
        if (typeof msg === 'string' && msg.trim()) return msg.trim().slice(0, 260);
      } catch { /* ignore non-JSON lines */ }
    }
  }
  const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
  if (stderr) {
    const first = stderr.split(/\r?\n/).find((l) => l.trim());
    if (first) return first.replace(/^error:\s*/i, '').trim().slice(0, 260);
  }
  return null;
}

export async function runOrca(args, { timeoutMs = 15_000 } = {}) {
  const bin = resolveOrcaBinary();
  if (!bin) throw new OrcaFailure('找不到 Orca 的原生命令行程序（orca.exe）。');
  const env = orcaCommandEnv();
  // Account commands resolve their runtime from cwd; never inherit a focused WSL workspace.
  const cwd = isAbsolute(bin) ? dirname(bin) : homedir();
  let stdout;
  try {
    ({ stdout } = await exec(bin, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }));
  } catch (error) {
    if (error.killed) throw new OrcaFailure('Orca 命令超时。');
    const detail = extractOrcaCliError(error);
    if (detail) throw new OrcaFailure(detail);
    throw new OrcaFailure('Orca 命令执行失败，请确认 Orca 正在运行。');
  }
  let reply;
  try { reply = JSON.parse(stdout); } catch { throw new OrcaFailure('无法解析 Orca 的返回结果。'); }
  if (reply?.ok !== true) {
    const detail = typeof reply?.error?.message === 'string' ? reply.error.message.trim() : '';
    throw new OrcaFailure(detail || 'Orca 拒绝执行该操作。');
  }
  return reply.result;
}
