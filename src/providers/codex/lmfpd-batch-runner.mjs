import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const REQUIRED_EXPORTS = [
  'runDetection',
  'readDetector',
  'serializeResult',
  'parseOptions',
  'supportsSharedDetector',
];
const CHUNK_FILE_RE = /^fpd-[a-z0-9]+\.js$/i;

function scrubSecret(text, secret) {
  const s = String(text ?? '');
  if (!secret) return s;
  return s.replaceAll(secret, '[redacted]');
}

function findExportedNamesInSource(source, targets) {
  const matched = new Set();
  if (!source || !/\bexport\b/.test(source)) return matched;
  const targetSet = new Set(targets);

  for (const m of source.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    const parts = m[1].split(',');
    for (const part of parts) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const asMatch = cleaned.match(/\bas\s+([A-Za-z0-9_$]+)$/);
      const exportedName = asMatch ? asMatch[1] : cleaned;
      if (targetSet.has(exportedName)) matched.add(exportedName);
    }
  }

  for (const m of source.matchAll(/\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)\b/g)) {
    if (targetSet.has(m[1])) matched.add(m[1]);
  }
  return matched;
}

export function findLatestLmfpdPackageDir(explicitDir, { cacheRoot = tmpdir() } = {}) {
  if (explicitDir && existsSync(join(explicitDir, 'data', 'unified_bank.json')) && existsSync(join(explicitDir, 'bin'))) {
    return explicitDir;
  }
  const nodePkg = join(cacheRoot, 'orca-rotator-lmfpd', 'node_modules', 'lmfpd');
  if (existsSync(join(nodePkg, 'data', 'unified_bank.json')) && existsSync(join(nodePkg, 'bin'))) {
    return nodePkg;
  }
  let entries = [];
  try {
    entries = readdirSync(cacheRoot);
  } catch {
    return null;
  }
  const candidates = [];
  for (const name of entries) {
    if (!/^bunx-.*-lmfpd/i.test(name)) continue;
    const pkgDir = join(cacheRoot, name, 'node_modules', 'lmfpd');
    const bankPath = join(pkgDir, 'data', 'unified_bank.json');
    const binDir = join(pkgDir, 'bin');
    if (existsSync(bankPath) && existsSync(binDir)) {
      let mtimeMs = 0;
      try { mtimeMs = statSync(pkgDir).mtimeMs; } catch { /* ignore */ }
      candidates.push({ pkgDir, mtimeMs });
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.pkgDir ?? null;
}

export async function loadLmfpdExports(pkgDir) {
  const binDir = join(pkgDir, 'bin');
  const files = readdirSync(binDir).filter((f) => CHUNK_FILE_RE.test(f)).sort();
  const resolved = {};
  const needed = new Set(REQUIRED_EXPORTS);

  for (const file of files) {
    if (needed.size === 0) break;
    const fullPath = join(binDir, file);
    let source;
    try {
      source = readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }
    const candidateNames = findExportedNamesInSource(source, needed);
    if (candidateNames.size === 0) continue;

    let mod;
    try {
      mod = await import(pathToFileURL(fullPath).href);
    } catch {
      continue;
    }
    for (const name of [...needed]) {
      if (typeof mod[name] === 'function') {
        resolved[name] = mod[name];
        needed.delete(name);
      }
    }
  }

  if (needed.size > 0) {
    throw new Error(`Could not resolve required lmfpd exports (${[...needed].join(', ')}) in package bin directory.`);
  }
  return resolved;
}

async function main() {
  const apiKey = process.env.API_KEY || '';
  if (!apiKey) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'API_KEY is not set' }) + '\n');
    process.exitCode = 1;
    return;
  }
  const endpoint = (process.env.LMFPD_ENDPOINT || '').trim();
  if (!endpoint) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'LMFPD_ENDPOINT is not set' }) + '\n');
    process.exitCode = 1;
    return;
  }
  const model = (process.env.LMFPD_MODEL || 'gpt-6.3-astra').trim();
  const effort = (process.env.LMFPD_EFFORT || 'medium').trim();
  const samples = Math.max(1, Math.min(20, Math.round(Number(process.env.LMFPD_SAMPLES) || 5)));

  const pkgDir = findLatestLmfpdPackageDir(process.env.LMFPD_PACKAGE_DIR);
  if (!pkgDir) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'lmfpd cache directory not found' }) + '\n');
    process.exitCode = 2;
    return;
  }

  const { runDetection, readDetector, serializeResult, parseOptions, supportsSharedDetector } =
    await loadLmfpdExports(pkgDir);

  const [bank, detector] = await Promise.all([
    Promise.resolve().then(() => JSON.parse(readFileSync(join(pkgDir, 'data', 'unified_bank.json'), 'utf8'))),
    readDetector(),
  ]);
  if (!supportsSharedDetector(bank, detector)) {
    throw new Error('Detector and reference bank do not match');
  }

  const settings = parseOptions([
    '-b', endpoint,
    '-a', 'responses',
    '-m', model,
    '-e', effort,
    '--count', '1',
    '--parallel', '1',
    '--repeat', '1',
    '--retries', '0',
    '--json',
    '--no-update-check',
  ]);

  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());

  const tasks = Array.from({ length: samples }, async () => {
    try {
      const state = await runDetection(settings, bank, detector, () => {}, controller.signal);
      const parsed = JSON.parse(serializeResult(state, settings, bank));
      const round0 = parsed?.rounds?.[0];
      const analysis = round0?.analysis ?? null;
      const sample0 = round0?.samples?.[0] ?? null;
      return {
        prediction: analysis?.prediction ?? null,
        decision: analysis?.decision ?? null,
        reason: analysis?.evidence?.reason ?? null,
        error: sample0?.error ? scrubSecret(sample0.error, apiKey) : null,
        firstByteMs: Number.isFinite(sample0?.firstByteMs) ? sample0.firstByteMs : null,
        throughput: Number.isFinite(sample0?.throughput) ? sample0.throughput : null,
        responseModel: sample0?.responseModel ?? null,
      };
    } catch (err) {
      return {
        prediction: null,
        decision: null,
        reason: null,
        error: scrubSecret(err?.message || String(err), apiKey),
        firstByteMs: null,
        throughput: null,
        responseModel: null,
      };
    }
  });

  const settled = await Promise.allSettled(tasks);
  const results = settled.map((item) => item.status === 'fulfilled'
    ? item.value
    : {
        prediction: null,
        decision: null,
        reason: null,
        error: scrubSecret(item.reason?.message || String(item.reason), apiKey),
        firstByteMs: null,
        throughput: null,
        responseModel: null,
      });

  process.stdout.write(JSON.stringify({ ok: true, results }) + '\n');
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const entryUrl = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === 'win32'
    ? entryUrl.toLowerCase() === import.meta.url.toLowerCase()
    : entryUrl === import.meta.url;
}

if (isMainModule()) {
  main().catch((err) => {
    const secret = process.env.API_KEY || '';
    process.stdout.write(JSON.stringify({ ok: false, error: scrubSecret(err?.message || String(err), secret) }) + '\n');
    process.exitCode = 1;
  });
}
