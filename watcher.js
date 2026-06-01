/**
 * watcher.js — 监听 Claude Code 的 transcript 文件，推断会话状态。
 *
 * 为什么需要它：桌面端 Claude Code 跑在 server/API 模式，settings.json 的
 * command hook 不会触发，所以拿不到 hook 事件。但桌面端（和 CLI 一样）会把
 * 对话记录写进 ~/.claude/projects/<项目>/<session>.jsonl。我们直接盯这些文件的
 * 增量，就能覆盖"终端 + 桌面端"两种会话，不依赖 hook。
 *
 * 做法：定时轮询（零依赖），记住每个文件已读到的字节偏移，只解析新追加的行，
 * 从最后一条消息推断 running / done，并把摘要、最近工具一起带出来。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

// 监听多个根目录：CLI 写 ~/.claude/projects，桌面端写 App Support 下的 claude-code-sessions。
// 可用 CC_MONITOR_WATCH_DIRS=路径1:路径2 覆盖。
const ROOTS = (process.env.CC_MONITOR_WATCH_DIRS
  ? process.env.CC_MONITOR_WATCH_DIRS.split(':')
  : [
      path.join(os.homedir(), '.claude', 'projects'),                                   // 终端 / CLI
      path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'local-agent-mode-sessions'), // 桌面端 / Cowork
      path.join(os.homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions'),       // 备用
    ]).filter(Boolean);
// 递归时跳过这些目录（体积大且无会话记录）
const SKIP_DIRS = new Set(['subagents', 'node_modules', 'outputs', 'tool-results', '.git']);
// 只把 projects/ 目录下的 jsonl 当会话记录，排除 history/audit 等
function isTranscript(full) {
  if (!full.endsWith('.jsonl')) return false;
  const base = path.basename(full);
  if (base === 'history.jsonl' || base === 'audit.jsonl') return false;
  return full.includes(path.sep + 'projects' + path.sep);
}
const POLL_MS = parseInt(process.env.CC_MONITOR_WATCH_MS || '2500', 10);
const SEED_WINDOW_MS = 15 * 60 * 1000;  // 启动时只为近 15 分钟活跃过的会话建卡
const STALE_MS = 120 * 1000;            // running 超过这么久没动 -> 视为 done

// 文件状态缓存：path -> { offset, id, cwd }
const files = new Map();

function listDir(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;            // 跳过子代理/大目录
      out.push(...listDir(full));
    } else if (e.isFile() && isTranscript(full)) {
      out.push(full);
    }
  }
  return out;
}
// 扫描所有根目录
function listFiles() {
  const out = [];
  for (const r of ROOTS) out.push(...listDir(r));
  return out;
}

// 把 projects 目录名还原成 cwd（兜底用；优先用行里的 cwd 字段）
function cwdFromDir(file) {
  const dir = path.basename(path.dirname(file));      // 形如 -Users-sirius-Desktop-cowork-tsdb
  if (!dir.startsWith('-')) return '';
  return dir.replace(/-/g, '/');
}

// 从一条 transcript 记录推断状态
function deriveFromLine(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const type = obj.type;
  const msg = obj.message || {};
  if (type === 'assistant') {
    const content = Array.isArray(msg.content) ? msg.content : [];
    const toolUse = content.find(c => c && c.type === 'tool_use');
    const text = content.filter(c => c && c.type === 'text').map(c => c.text).join(' ').trim();
    if (toolUse || msg.stop_reason === 'tool_use') {
      return { status: 'running', lastTool: toolUse ? toolUse.name : '',
        summary: toolUse ? ('调用工具: ' + toolUse.name) : (text.slice(0, 120) || '运行中') };
    }
    return { status: 'done', lastTool: '', summary: text.slice(0, 140) || '本轮结束，等待你的下一步' };
  }
  if (type === 'user') {
    const content = msg.content;
    const isToolResult = Array.isArray(content) && content.some(c => c && c.type === 'tool_result');
    if (isToolResult) return { status: 'running', lastTool: '', summary: '工具返回，继续处理…' };
    let text = typeof content === 'string' ? content
      : (Array.isArray(content) ? content.filter(c => c && c.type === 'text').map(c => c.text).join(' ') : '');
    return { status: 'running', lastTool: '', summary: '收到指令: ' + String(text).slice(0, 100) };
  }
  return null; // summary / system / 其它忽略
}

// 解析一段文本里的若干行，返回最后一条可用的派生状态 + 行里的 cwd
function parseChunk(text) {
  let last = null, cwd = '', saw = false;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    let obj; try { obj = JSON.parse(t); } catch (_) { continue; }
    saw = true;
    if (obj.cwd) cwd = obj.cwd;
    const d = deriveFromLine(obj);
    if (d) last = d;
  }
  // 兜底：有新内容但认不出格式（如桌面端 schema 不同），至少标成"活动中"
  if (!last && saw) last = { status: 'running', lastTool: '', summary: '活动中…' };
  return { last, cwd };
}

// 读文件末尾若干字节（用于启动时取最后一条）
function readTail(file, bytes) {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - bytes);
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch (_) { return ''; }
}

// 读文件 [offset, size) 的新增内容，返回 {text, newOffset}（只到最后一个换行）
function readFrom(file, offset, size) {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - offset);
    fs.readSync(fd, buf, 0, buf.length, offset);
    fs.closeSync(fd);
    const lastNl = buf.lastIndexOf(0x0a);
    if (lastNl < 0) return { text: '', newOffset: offset };  // 还没写完整行
    return { text: buf.slice(0, lastNl + 1).toString('utf8'), newOffset: offset + lastNl + 1 };
  } catch (_) { return { text: '', newOffset: offset }; }
}

function startWatcher(onUpdate) {
  if ((process.env.CC_MONITOR_WATCH || 'on') === 'off') return;

  // 启动：登记现有文件偏移；近 15 分钟活跃的会话先建卡
  const now = Date.now();
  for (const f of listFiles()) {
    let st; try { st = fs.statSync(f); } catch (_) { continue; }
    const id = path.basename(f, '.jsonl');
    files.set(f, { offset: st.size, id, cwd: cwdFromDir(f) });
    if (now - st.mtimeMs <= SEED_WINDOW_MS) {
      const { last, cwd } = parseChunk(readTail(f, 65536));
      if (last) emit(f, st, last, cwd, onUpdate);
    }
  }

  setInterval(() => poll(onUpdate), POLL_MS);
}

// 按文件所在目录判定来源：桌面端/Cowork vs 终端
function kindOf(file) {
  return /local-agent-mode-sessions|claude-code-sessions/.test(file) ? 'desktop' : 'terminal';
}
function emit(file, st, derived, cwd, onUpdate) {
  const meta = files.get(file) || {};
  let status = derived.status;
  // running 但很久没动 -> 当作已结束
  if (status === 'running' && Date.now() - st.mtimeMs > STALE_MS) status = 'done';
  onUpdate({
    id: meta.id || path.basename(file, '.jsonl'),
    cwd: cwd || meta.cwd || '',
    status,
    summary: derived.summary,
    lastTool: derived.lastTool || '',
    updatedAt: st.mtimeMs,
    source: 'claude',
    via: 'watch',
    kind: kindOf(file),
  });
}

function poll(onUpdate) {
  // 发现新文件
  for (const f of listFiles()) {
    if (!files.has(f)) {
      let st; try { st = fs.statSync(f); } catch (_) { continue; }
      files.set(f, { offset: 0, id: path.basename(f, '.jsonl'), cwd: cwdFromDir(f) });
    }
  }
  for (const [f, meta] of files) {
    let st; try { st = fs.statSync(f); } catch (_) { continue; }
    if (st.size < meta.offset) meta.offset = 0;          // 文件被截断/轮转
    if (st.size <= meta.offset) continue;                 // 没新增
    const { text, newOffset } = readFrom(f, meta.offset, st.size);
    meta.offset = newOffset;
    if (!text) continue;
    const { last, cwd } = parseChunk(text);
    if (last) emit(f, st, last, cwd, onUpdate);
  }
}

module.exports = { startWatcher };
