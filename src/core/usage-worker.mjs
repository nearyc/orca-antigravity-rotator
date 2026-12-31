import { parentPort, workerData } from 'node:worker_threads';
import { createAgyLiveScannerState, readLocalTokenUsage } from './usage-estimator.mjs';

if (parentPort) {
  const state = createAgyLiveScannerState();
  const isPersistent = Boolean(workerData && typeof workerData === 'object' && workerData.persistent);

  const runScan = async (msg) => {
    const {
      id = undefined,
      cockpitDir = null,
      agySessionDirs = null,
      at = Date.now(),
    } = msg && typeof msg === 'object' ? msg : {};
    try {
      const result = await readLocalTokenUsage({
        cockpitDir,
        agySessionDirs,
        now: () => at,
        state,
      });
      parentPort.postMessage(id !== undefined ? { id, ok: true, result } : { ok: true, result });
    } catch (err) {
      const error = err?.code || err?.message || 'USAGE_SCAN_FAILED';
      parentPort.postMessage(id !== undefined ? { id, ok: false, error } : { ok: false, error });
    }
  };

  if (isPersistent) {
    parentPort.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'dispose') {
        parentPort.close();
        return;
      }
      if (msg.type === 'scan') {
        void runScan(msg);
      }
    });
  } else {
    void runScan(workerData);
  }
}
