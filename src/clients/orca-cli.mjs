import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { mapOrcaCliError } from '../core/redact.mjs';

const exec = promisify(execFile);
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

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
        if (typeof msg === 'string' && msg.trim()) return mapOrcaCliError(parsed);
      } catch { /* ignore non-JSON lines */ }
    }
  }
  const stderr = typeof error?.stderr === 'string' ? error.stderr.trim() : '';
  if (stderr) {
    const first = stderr.split(/\r?\n/).find((l) => l.trim());
    if (first) return mapOrcaCliError(first);
  }
  return null;
}

function execWithStdin(bin, args, { cwd, env, timeoutMs, stdin }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);

    const finish = (err, stdout) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve({ stdout });
    };

    child.stdout.on('data', (chunk) => {
      outBytes += chunk.length;
      if (outBytes > MAX_OUTPUT_BYTES) {
        try { child.kill(); } catch { /* ignore */ }
        finish(Object.assign(new Error('maxBuffer exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }));
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      errBytes += chunk.length;
      if (errBytes <= MAX_OUTPUT_BYTES) errChunks.push(chunk);
    });
    child.stdin.on('error', () => { /* Child may exit early; close handler reports error. */ });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (timedOut) {
        finish(Object.assign(new Error('Command timed out'), { killed: true, stdout, stderr }));
        return;
      }
      if (code !== 0) {
        finish(Object.assign(new Error(`Exited with code ${code}`), { code, stdout, stderr }));
        return;
      }
      finish(null, stdout);
    });

    child.stdin.end(String(stdin ?? ''), 'utf8');
  });
}

export async function runOrca(args, { timeoutMs = 15_000, stdin = undefined } = {}) {
  const bin = resolveOrcaBinary();
  if (!bin) throw new OrcaFailure('找不到 Orca 的原生命令行程序（orca.exe）。');
  const env = orcaCommandEnv();
  // Account commands resolve their runtime from cwd; never inherit a focused WSL workspace.
  const cwd = isAbsolute(bin) ? dirname(bin) : homedir();
  let stdout;
  try {
    if (stdin !== undefined) {
      ({ stdout } = await execWithStdin(bin, args, { cwd, env, timeoutMs, stdin }));
    } else {
      ({ stdout } = await exec(bin, args, { cwd, env, encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: MAX_OUTPUT_BYTES }));
    }
  } catch (error) {
    if (error.killed) throw new OrcaFailure('Orca 命令超时。');
    const detail = extractOrcaCliError(error);
    if (detail) throw new OrcaFailure(detail);
    throw new OrcaFailure(mapOrcaCliError(error, 'Orca 命令执行失败，请确认 Orca 正在运行。'));
  }
  let reply;
  try { reply = JSON.parse(stdout); } catch { throw new OrcaFailure('无法解析 Orca 的返回结果。'); }
  if (reply?.ok !== true) {
    throw new OrcaFailure(mapOrcaCliError(reply, 'Orca 拒绝执行该操作。'));
  }
  return reply.result;
}
