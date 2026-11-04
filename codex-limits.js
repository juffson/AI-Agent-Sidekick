/** Read the most recent rate-limit snapshot already written in Codex rollout logs. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = process.env.CC_MONITOR_CODEX_DIR || path.join(os.homedir(), '.codex', 'sessions');
const TAIL_BYTES = 1024 * 1024;
const cache = new Map();

function listFiles(dir = ROOT) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
      try { out.push({ file: full, stat: fs.statSync(full) }); } catch (_) {}
    }
  }
  return out;
}

function windowOf(value) {
  if (!value || !Number.isFinite(Number(value.used_percent))) return null;
  const usedPercent = Math.max(0, Math.min(100, Number(value.used_percent)));
  return { usedPercent, remainingPercent: 100 - usedPercent,
    windowDurationMins: Number(value.window_minutes) || null,
    resetsAt: Number(value.resets_at) || null };
}

function readLatest(file, stat) {
  const hit = cache.get(file);
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) return hit.value;
  let value = null, fd;
  try {
    const start = Math.max(0, stat.size - TAIL_BYTES);
    const buf = Buffer.alloc(stat.size - start);
    fd = fs.openSync(file, 'r');
    const count = fs.readSync(fd, buf, 0, buf.length, start);
    const text = buf.subarray(0, count).toString('utf8');
    const lines = text.split('\n');
    if (start > 0) lines.shift();
    if (!text.endsWith('\n')) lines.pop();
    for (const line of lines) {
      if (!line.includes('"rate_limits"')) continue;
      let obj;
      try { obj = JSON.parse(line); } catch (_) { continue; }
      const p = obj.payload || {};
      if (obj.type !== 'event_msg' || p.type !== 'token_count' || !p.rate_limits) continue;
      const primary = windowOf(p.rate_limits.primary);
      const secondary = windowOf(p.rate_limits.secondary);
      if (primary || secondary) value = { primary, secondary,
        limitId: p.rate_limits.limit_id || 'codex', observedAt: Date.parse(obj.timestamp) || stat.mtimeMs };
    }
  } catch (_) {}
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
  cache.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, value });
  return value;
}

function getCodexLimits() {
  const files = listFiles().sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, 8);
  let latest = null;
  for (const { file, stat } of files) {
    const value = readLatest(file, stat);
    if (value && (!latest || value.observedAt > latest.observedAt)) latest = value;
  }
  if (latest && latest.primary && latest.primary.resetsAt && latest.primary.resetsAt * 1000 < Date.now()) return null;
  return latest;
}

module.exports = { getCodexLimits };
