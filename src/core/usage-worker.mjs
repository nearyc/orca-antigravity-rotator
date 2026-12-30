import { parentPort, workerData } from 'node:worker_threads';
import { readLocalTokenUsage } from './usage-estimator.mjs';

if (parentPort) {
  const { cockpitDir = null, at = Date.now() } = workerData && typeof workerData === 'object' ? workerData : {};
  readLocalTokenUsage({ cockpitDir, now: () => at })
    .then((result) => {
      parentPort.postMessage({ ok: true, result });
    })
    .catch((err) => {
      parentPort.postMessage({ ok: false, error: err?.code || err?.message || 'USAGE_SCAN_FAILED' });
    });
}
