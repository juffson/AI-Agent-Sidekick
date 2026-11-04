/** Read Codex's local rollout files without attaching hooks or controlling a session. */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = process.env.CC_MONITOR_CODEX_DIR || path.join(os.homedir(), '.codex', 'sessions');
const POLL_MS = Math.max(1000, parseInt(process.env.CC_MONITOR_WATCH_MS || '2500', 10) || 2500);
const SEED_WINDOW_MS = 15 * 60 * 1000;
const STALE_MS = 2 * 60 * 1000;
const MAX_READ = 1024 * 1024;
const files = new Map();

function listFiles(dir = ROOT) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return []; }
  const out = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) out.push(full);
  }
  return out;
}

function sessionId(file) {
  const match = path.basename(file).match(/([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i);
  return match ? match[1] : path.basename(file, '.jsonl');
}

function readBytes(file, start, length) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(length);
    const count = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, count);
  } catch (_) { return Buffer.alloc(0); }
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
}

function readMeta(file) {
  const first = readBytes(file, 0, 32768).toString('utf8').split('\n', 1)[0];
  try {
    const p = JSON.parse(first).payload || {};
    const desktop = /desktop/i.test(p.originator || '') || p.source === 'vscode';
    return { id: p.id || p.session_id || sessionId(file), cwd: p.cwd || '', kind: desktop ? 'desktop' : 'terminal' };
  } catch (_) { return { id: sessionId(file), cwd: '', kind: 'terminal' }; }
}

function derive(obj) {
  const p = obj && obj.payload || {};
  if (obj.type === 'event_msg') {
    if (p.type === 'task_started') return { status: 'running', summary: '正在处理任务', lastTool: '' };
    if (p.type === 'task_complete') return { status: 'done', summary: '本轮结束，等待你的下一步', lastTool: '' };
    if (p.type === 'turn_aborted') return { status: 'failed', summary: '本轮已中断', lastTool: '' };
  }
  if (obj.type === 'response_item' && (p.type === 'function_call' || p.type === 'custom_tool_call')) {
    const tool = p.name || p.namespace || '工具';
    return { status: 'running', summary: `调用工具: ${tool}`, lastTool: tool };
  }
  return null;
}

function parseChunk(buf, skipFirstLine = false) {
  const text = buf.toString('utf8');
  const lines = text.split('\n');
  if (skipFirstLine) lines.shift();
  if (!text.endsWith('\n')) lines.pop();
  let last = null;
  for (const line of lines) {
    if (!line) continue;
    try { last = derive(JSON.parse(line)) || last; } catch (_) {}
  }
  return last;
}

function emit(file, st, state, onUpdate) {
  const meta = files.get(file);
  if (!meta || !state) return;
  const status = state.status === 'running' && Date.now() - st.mtimeMs > STALE_MS ? 'done' : state.status;
  onUpdate({ id: meta.id, cwd: meta.cwd, kind: meta.kind, source: 'codex', via: 'watch',
    status, summary: state.summary, lastTool: state.lastTool, updatedAt: st.mtimeMs });
}

function poll(onUpdate) {
  for (const file of listFiles()) {
    let st;
    try { st = fs.statSync(file); } catch (_) { continue; }
    let meta = files.get(file);
    if (!meta) {
      meta = { ...readMeta(file), offset: 0 };
      files.set(file, meta);
    }
    if (st.size < meta.offset) meta.offset = 0;
    if (st.size <= meta.offset) continue;
    const start = Math.max(meta.offset, st.size - MAX_READ);
    const truncated = start > meta.offset;
    const buf = readBytes(file, start, st.size - start);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) continue;
    meta.offset = start + lastNl + 1;
    emit(file, st, parseChunk(buf.subarray(0, lastNl + 1), truncated), onUpdate);
  }
}

function startCodexWatcher(onUpdate) {
  if (process.env.CC_MONITOR_CODEX === 'off') return;
  const now = Date.now();
  for (const file of listFiles()) {
    let st;
    try { st = fs.statSync(file); } catch (_) { continue; }
    files.set(file, { ...readMeta(file), offset: st.size });
    if (now - st.mtimeMs > SEED_WINDOW_MS) continue;
    const start = Math.max(0, st.size - MAX_READ);
    const buf = readBytes(file, start, st.size - start);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) continue;
    files.get(file).offset = start + lastNl + 1;
    emit(file, st, parseChunk(buf.subarray(0, lastNl + 1), start > 0), onUpdate);
  }
  setInterval(() => poll(onUpdate), POLL_MS);
}

module.exports = { startCodexWatcher };
