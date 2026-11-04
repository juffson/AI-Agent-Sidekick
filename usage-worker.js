/** Keep transcript accounting off the HTTP and watcher event loop. */
const { parentPort, workerData } = require('worker_threads');
const { getUsage } = require('./usage');
const { getCodexLimits } = require('./codex-limits');

function refresh() {
  let usage;
  try { usage = getUsage(); }
  catch (error) { usage = { error: String(error && error.message || error) }; }
  try { usage.codexLimits = getCodexLimits(); } catch (_) { usage.codexLimits = null; }
  parentPort.postMessage(usage);
}

refresh();
setInterval(refresh, workerData.refreshMs);
