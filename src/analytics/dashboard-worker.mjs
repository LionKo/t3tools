import { parentPort, workerData } from 'node:worker_threads';
import { createDashboardReader } from '../core/telemetry-store.mjs';
import { createAnalyticsEngine } from './engine.mjs';

const reader = createDashboardReader(workerData.dbPath);
let job;
const engine = createAnalyticsEngine({
  store: {
    getRevision: () => job.revision,
    readHistory: (previous, label) => reader.read(previous, job.sources, label)
  },
  folderSync: { getLocalMachineLabel: () => job.inputs.localLabel },
  antigravityAdapter: {}, codexAdapter: {}
});

parentPort.on('message', request => {
  job = request;
  try {
    const { query, now, inputs } = job;
    const data = engine.getDashboardData(query, { now, inputs });
    parentPort.postMessage({ data });
  } catch (err) {
    parentPort.postMessage({ error: err.message });
  } finally {
    job = null;
  }
});
