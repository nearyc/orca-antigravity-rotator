import { readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

function scrubSecret(text, secret) {
  const s = String(text ?? '');
  if (!secret) return s;
  return s.replaceAll(secret, '[redacted]');
}

function findLatestLmfpdPackageDir(explicitDir) {
  if (explicitDir && existsSync(join(explicitDir, 'data', 'unified_bank.json'))) {
    return explicitDir;
  }
  const root = tmpdir();
  let entries = [];
  try {
    entries = readdirSync(root);
  } catch {
    return null;
  }
  const candidates = [];
  for (const name of entries) {
    if (!/^bunx-.*-lmfpd/i.test(name)) continue;
    const pkgDir = join(root, name, 'node_modules', 'lmfpd');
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

async function loadLmfpdExports(pkgDir) {
  const binDir = join(pkgDir, 'bin');
  const files = readdirSync(binDir).filter((f) => f.endsWith('.js'));
  let runDetection;
  let readDetector;
  let serializeResult;
  let parseOptions;
  let supportsSharedDetector;

  for (const file of files) {
    let mod;
    try {
      mod = await import(pathToFileURL(join(binDir, file)).href);
    } catch {
      continue;
    }
    if (!runDetection && typeof mod.runDetection === 'function') runDetection = mod.runDetection;
    if (!readDetector && typeof mod.readDetector === 'function') readDetector = mod.readDetector;
    if (!serializeResult && typeof mod.serializeResult === 'function') serializeResult = mod.serializeResult;
    if (!parseOptions && typeof mod.parseOptions === 'function') parseOptions = mod.parseOptions;
    if (!supportsSharedDetector && typeof mod.supportsSharedDetector === 'function') supportsSharedDetector = mod.supportsSharedDetector;
  }

  if (!runDetection || !readDetector || !serializeResult || !parseOptions || !supportsSharedDetector) {
    throw new Error('Could not resolve required lmfpd exports in package bin directory.');
  }
  return { runDetection, readDetector, serializeResult, parseOptions, supportsSharedDetector };
}

async function main() {
  const apiKey = process.env.API_KEY || '';
  if (!apiKey) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'API_KEY is not set' }) + '\n');
    process.exitCode = 1;
    return;
  }
  const endpoint = (process.env.LMFPD_ENDPOINT || 'https://chat-test.q1.com/v1').trim();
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
    Bun.file(join(pkgDir, 'data', 'unified_bank.json')).json(),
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

main().catch((err) => {
  const secret = process.env.API_KEY || '';
  process.stdout.write(JSON.stringify({ ok: false, error: scrubSecret(err?.message || String(err), secret) }) + '\n');
  process.exitCode = 1;
});
