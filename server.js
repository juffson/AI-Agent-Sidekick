#!/usr/bin/env node
/**
 * AI Agent Sidekick — Mac 本地 daemon（每天的 AI agent 助手面板）
 *
 * 作用：
 *   1. 接收 Claude Code / Codex 的 hook 事件 (POST /event)
 *   2. 维护每个 session 的任务状态 (running / waiting / done / failed)
 *   3. 通过 SSE (GET /events) 实时推给 iPad 上的 dashboard
 *   4. 把所有事件追加写入 events.jsonl 做历史留存
 *   5. 托管 public/ 下的静态页面
 *
 * 零外部依赖，只用 Node 内置模块。直接 `node server.js` 即可。
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { URL } = require('url');
const { getUsage } = require('./usage');
const { startWatcher, reportFromTranscripts, listSessions } = require('./watcher');
const { startCodexWatcher } = require('./codex-watcher');
const qrcode = require('./public/vendor/qrcode.js');

const PORT = parseInt(process.env.CC_MONITOR_PORT || '4317', 10);
const USAGE_REFRESH_MS = parseInt(process.env.CC_MONITOR_USAGE_MS || '30000', 10);
const OBSERVE_ONLY = process.argv.includes('--observe') || process.env.CC_MONITOR_MODE === 'observe';

// ---- 远程审批策略 ---------------------------------------------------------
// 哪些工具需要在 iPad 上点确认。默认只拦截敏感工具，避免每个只读操作都要点。
// CC_MONITOR_GATE=all     -> 拦截所有工具（最严格，但会拖慢节奏）
// CC_MONITOR_GATE=off     -> 关闭远程审批
// CC_MONITOR_GATE=Bash,Write,...  -> 自定义工具名列表
// 注意：Bash 默认不拦截（你的要求）。想拦的话用 CC_MONITOR_GATE=Bash,Write,Edit,... 或 =all
// 会真正弹权限框的那批工具，默认都纳入 iPad 审批（不含 Glob/Grep/TodoWrite 这类几乎不弹的）
const SENSITIVE = ['Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch'];
// 默认 = sensitive（上面这批）。off=全自动 / all=全拦 / 逗号列表=自定义。
const GATE_RAW = (process.env.CC_MONITOR_GATE || 'sensitive').trim();
function shouldGate(tool) {
  if (GATE_RAW === 'off') return false;
  if (GATE_RAW === 'all') return true;
  const list = GATE_RAW === 'sensitive' ? SENSITIVE : GATE_RAW.split(',').map((s) => s.trim());
  return list.includes(tool);
}
const APPROVAL_HOLD_MS = parseInt(process.env.CC_MONITOR_APPROVAL_MS || '280000', 10); // 长轮询保持时长
// 默认 0 = 永不自动移除（session 一直保留，由你手动 ✕ 关掉）。
// 想开启自动清理就设 CC_MONITOR_TTL_MIN=30 之类。
const SESSION_TTL_MS = (process.env.CC_MONITOR_TTL_MIN ? parseFloat(process.env.CC_MONITOR_TTL_MIN) : 0) * 60000;
const STALE_RUNNING_MS = 5 * 60000;                                                     // running 超此时长无更新 -> 降级 done（仅在开启清理时）

// ---- 允许名单（"允许且不再询问"记住的规则）-------------------------------
// 结构：{ bash:["cargo"], paths:["/tmp"], domains:["api.github.com"], tools:["WebSearch"] }
// 与 Claude 自带的"allow reading from tmp/"一致：文件类按目录记、Web 按域名记、Bash 按命令首词记。
const ALLOWLIST_FILE = path.join(__dirname, 'allowlist.json');
const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
let allowlist = { bash: [], paths: [], domains: [], tools: [] };
function loadAllowlist() {
  const def = { bash: [], paths: [], domains: [], tools: [] };
  try {
    const j = JSON.parse(fs.readFileSync(ALLOWLIST_FILE, 'utf8'));
    for (const k of Object.keys(def)) if (Array.isArray(j[k])) def[k] = j[k];
  } catch (_) {}
  allowlist = def;
}
function saveAllowlist() {
  try { fs.writeFileSync(ALLOWLIST_FILE, JSON.stringify(allowlist, null, 2)); } catch (_) {}
}
function domainOf(url) {
  try { return new URL(String(url)).hostname; } catch (_) { return ''; }
}
function filePathOf(input) {
  return input && (input.file_path || input.path || input.notebook_path) ? String(input.file_path || input.path || input.notebook_path) : '';
}
// 计算"记住"规则：{ kind, key, label }
function rememberSpec(tool, input) {
  if (tool === 'Bash') {
    const cmd = (input && input.command ? String(input.command) : '').trim();
    const key = cmd.split(/\s+/)[0] || '';
    return { kind: 'bash', key, label: key };
  }
  if (FILE_TOOLS.has(tool)) {
    const fp = filePathOf(input);
    const dir = fp ? path.dirname(fp) : '';
    return { kind: 'path', key: dir, label: dir + '/' };
  }
  if (tool === 'WebFetch') {
    const d = domainOf(input && input.url);
    return { kind: 'domain', key: d, label: d };
  }
  return { kind: 'tool', key: tool, label: tool };
}
// 是否已被记住（命中即自动放行）
function inAllowlist(tool, input) {
  const spec = rememberSpec(tool, input);
  if (spec.kind === 'bash') return !!spec.key && allowlist.bash.includes(spec.key);
  if (spec.kind === 'path') {
    const fp = filePathOf(input);
    if (!fp) return false;
    return allowlist.paths.some(d => d && (fp === d || fp.startsWith(d.endsWith(path.sep) ? d : d + path.sep)));
  }
  if (spec.kind === 'domain') return !!spec.key && allowlist.domains.includes(spec.key);
  return allowlist.tools.includes(tool);
}
// 把待审批 info 里的规则记进名单
function rememberFromInfo(info) {
  if (!info || !info.remember) return;
  const { kind, key } = info.remember;
  const bucket = { bash: 'bash', path: 'paths', domain: 'domains', tool: 'tools' }[kind];
  if (!bucket || !key) return;
  if (!allowlist[bucket].includes(key)) { allowlist[bucket].push(key); saveAllowlist(); }
}
loadAllowlist();
const PUBLIC_DIR = path.join(__dirname, 'public');
const LOG_FILE = path.join(__dirname, 'events.jsonl');

// ---- 内存状态 -------------------------------------------------------------
/** sessionId -> session 对象 */
const sessions = new Map();
/** 当前连接的 SSE 客户端 (dashboard) */
const clients = new Set();
/** 待审批请求 id -> { res, info, timer } （res 是被挂起的 hook HTTP 响应） */
const pending = new Map();
let approvalSeq = 0;

function resolveApproval(id, decision) {
  const p = pending.get(id);
  if (!p) return false;
  clearTimeout(p.timer);
  pending.delete(id);
  try {
    p.res.writeHead(200, { 'Content-Type': 'application/json' });
    p.res.end(JSON.stringify({ decision }));
  } catch (_) {}
  broadcast('approval-resolved', { id, decision });
  // 把对应 session 状态从 waiting 拉回 running
  const s = sessions.get(p.info.session_id);
  if (s) {
    s.status = decision === 'deny' ? 'failed' : 'running';
    s.summary = decision === 'deny' ? `已拒绝: ${p.info.tool_name}` : `已允许: ${p.info.tool_name}`;
    s.pending = null;
    s.updatedAt = Date.now();
    broadcast('session', s);
  }
  return true;
}

// 事件名 -> 状态映射。覆盖 Claude Code 与 Codex 常见 hook 事件。
function statusFromEvent(evt) {
  switch (evt) {
    case 'SessionStart':
    case 'UserPromptSubmit':
    case 'PreToolUse':
    case 'PostToolUse':
    case 'SubagentStart':
      return 'running';
    case 'Notification':       // Claude 需要你确认权限 / 输入
      return 'waiting';
    case 'Stop':
    case 'SubagentStop':
      return 'done';
    case 'Error':
    case 'SessionEnd':
      return evt === 'Error' ? 'failed' : 'done';
    default:
      return 'running';
  }
}

// 从 hook 的 payload 里尽量挖出一句"最近在干嘛"的摘要
function summarize(evt, body) {
  if (body.message) return String(body.message);                 // Notification
  if (body.prompt) return '提问: ' + String(body.prompt).slice(0, 120);
  if (body.tool_name) {
    const verb = evt === 'PreToolUse' ? '调用' : '完成';
    return `${verb}工具: ${body.tool_name}`;
  }
  if (evt === 'Stop' || evt === 'SubagentStop') return '本轮结束，等待你的下一步';
  if (evt === 'SessionStart') return '会话开始';
  return evt;
}

// 从 tool_input 里抽一句可读的预览（命令 / 文件路径 / URL）
function previewOf(tool, input) {
  if (!input || typeof input !== 'object') return '';
  if (input.command) return String(input.command);                 // Bash
  if (input.file_path) return String(input.file_path);             // Write/Edit
  if (input.url) return String(input.url);                         // WebFetch
  if (input.query) return String(input.query);                     // WebSearch
  if (input.pattern) return String(input.pattern);                 // Grep
  try { return JSON.stringify(input).slice(0, 200); } catch (_) { return ''; }
}

// 把长路径压成可读的项目名
function shortCwd(cwd) {
  if (!cwd) return '';
  const home = os.homedir();
  const p = cwd.startsWith(home) ? '~' + cwd.slice(home.length) : cwd;
  return p;
}

function applyEvent(evt, body, source) {
  const id =
    body.session_id ||
    (body.session && body.session.id) ||
    body.cwd ||
    'unknown';

  const now = Date.now();
  let s = sessions.get(id);
  if (!s) {
    s = {
      id,
      source: source || 'claude',
      cwd: body.cwd || '',
      status: 'running',
      lastEvent: evt,
      summary: '',
      lastTool: '',
      updatedAt: now,
      startedAt: now,
      recent: [], // 最近几条事件
    };
    sessions.set(id, s);
  }

  s.source = source || s.source;
  if (body.cwd) s.cwd = body.cwd;
  s.lastEvent = evt;
  s.status = statusFromEvent(evt);
  s.summary = summarize(evt, body);
  if (body.tool_name) s.lastTool = body.tool_name;
  s.updatedAt = now;
  s.hookSeenAt = now;   // 标记：此会话由 hook 驱动，watch 不要抢
  s.via = 'hook';
  s.kind = 'terminal';  // 只有 CLI 终端会触发 hook
  s.recent.unshift({ evt, summary: s.summary, at: now });
  s.recent = s.recent.slice(0, 8);

  return s;
}

// ---- SSE 广播 -------------------------------------------------------------
function broadcast(type, payload) {
  const msg = `data: ${JSON.stringify({ type, payload })}\n\n`;
  for (const res of clients) {
    try { res.write(msg); } catch (_) { /* 客户端已断开 */ }
  }
}

function snapshot() {
  return Array.from(sessions.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

// ---- HTTP 服务 ------------------------------------------------------------
const server = http.createServer((req, res) => {
  const u = new URL(req.url, `http://${req.headers.host}`);
  const pathname = u.pathname;

  // CORS：方便 iPad / 其他设备访问
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  // 只读模式不接收事件，也不参与工具审批。即使旧 hook 尚在，立即交还原会话。
  if (OBSERVE_ONLY && req.method === 'POST' && pathname === '/approve') {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ decision: 'pass' }));
  }
  if (OBSERVE_ONLY && req.method === 'POST' && (pathname === '/event' || pathname === '/approve/decision')) {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: false, observeOnly: true }));
  }

  // 1) hook 上报事件
  if (req.method === 'POST' && pathname === '/event') {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1e6) req.destroy(); });
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) { body = { raw }; }
      const evt = u.searchParams.get('type') || body.hook_event_name || 'unknown';
      const source = u.searchParams.get('source') || body.source || 'claude';
      // 会话结束：保留卡片，只标成"已结束"，由用户自己 ✕ 关掉
      if (evt === 'SessionEnd') {
        const id = body.session_id || (body.session && body.session.id) || body.cwd || 'unknown';
        const ended = sessions.get(id);
        if (ended) {
          ended.status = 'done';
          ended.summary = '会话已结束';
          ended.ended = true;
          ended.updatedAt = Date.now();
          broadcast('session', ended);
        }
        try { fs.appendFileSync(LOG_FILE, JSON.stringify({ at: Date.now(), evt, source, body }) + '\n'); } catch (_) {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      }
      const s = applyEvent(evt, body, source);
      // 落盘历史
      try {
        fs.appendFileSync(LOG_FILE, JSON.stringify({ at: Date.now(), evt, source, body }) + '\n');
      } catch (_) {}
      broadcast('session', s);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // 2) dashboard 拉全量快照
  if (req.method === 'GET' && pathname === '/api/state') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ sessions: snapshot() }));
  }

  // 2b) 额度/成本用量
  if (req.method === 'GET' && pathname === '/api/usage') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(lastUsage || safeUsage()));
  }

  // 2b2) 今日战报：聚合 events.jsonl 里今天的活动
  if (req.method === 'GET' && pathname === '/api/report') {
    if (OBSERVE_ONLY) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ disabled: true, sessions: [], usage: { disabled: true } }));
    }
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
    const dayStart = startOfToday.getTime();
    // 从 transcript 统一聚合：终端 + 桌面端都覆盖，天然不重复
    let bySession = {};
    try { bySession = reportFromTranscripts(dayStart); } catch (_) {}
    const sessions = Object.entries(bySession).map(([id, s]) => ({ id, ...s }));
    const totals = {
      sessions: sessions.length,
      projects: new Set(sessions.map((s) => s.project)).size,
      prompts: sessions.reduce((a, s) => a + s.prompts, 0),
      toolCalls: sessions.reduce((a, s) => a + s.toolCalls, 0),
      terminal: sessions.filter((s) => s.kind !== 'desktop').length,
      desktop: sessions.filter((s) => s.kind === 'desktop').length,
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ date: startOfToday.toLocaleDateString(), totals, sessions, usage: safeUsage() }));
  }

  // 2b3) 历史会话列表（冒险日志 + resume 用）
  if (req.method === 'GET' && pathname === '/api/history') {
    const days = Math.max(1, Math.min(60, parseInt(u.searchParams.get('days') || '7', 10)));
    let list = [];
    try { list = listSessions(Date.now() - days * 86400e3, 80); } catch (_) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ sessions: list }));
  }

  // 2c) 连接信息（给 dashboard 生成 QR 用）
  if (req.method === 'GET' && pathname === '/api/info') {
    const ips = localIPs();
    const url = ips.length ? `http://${ips[0]}:${PORT}` : `http://localhost:${PORT}`;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ url, port: PORT, ips, gate: OBSERVE_ONLY ? 'off' : GATE_RAW, observeOnly: OBSERVE_ONLY }));
  }

  // 2d) PreToolUse 阻塞 hook 走这里：决定是否需要 iPad 确认
  if (req.method === 'POST' && pathname === '/approve') {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 2e6) req.destroy(); });
    req.on('end', () => {
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch (_) {}
      const tool = body.tool_name || (body.tool_input && body.tool_input.tool) || '';
      // 不需要拦截的工具：照常上报成 running，然后立刻放行
      if (!shouldGate(tool)) {
        const s = applyEvent('PreToolUse', body, body.source || 'claude');
        broadcast('session', s);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ decision: 'pass' }));
      }
      // 命中允许名单（之前点过"不再询问"）：自动放行，不打扰
      if (inAllowlist(tool, body.tool_input)) {
        const s = applyEvent('PreToolUse', body, body.source || 'claude');
        broadcast('session', s);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ decision: 'allow', remembered: true }));
      }
      // 需要拦截：登记一条待审批，挂起响应，推给 iPad
      const id = 'apv-' + (++approvalSeq) + '-' + Date.now();
      const spec = rememberSpec(tool, body.tool_input);
      const info = {
        id,
        session_id: body.session_id || body.cwd || 'unknown',
        cwd: body.cwd || '',
        tool_name: tool,
        preview: previewOf(tool, body.tool_input),
        rememberKey: spec.label,   // iPad 按钮上显示的"记住"对象
        remember: spec,            // {kind,key,label}，决定记进哪个名单桶
        at: Date.now(),
      };
      // 把 session 标成 waiting，并附上待审批信息
      const s = applyEvent('Notification', { ...body, message: `待授权: ${tool}` }, body.source || 'claude');
      s.pending = info;
      broadcast('session', s);
      broadcast('approval', info);

      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          try {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ decision: 'pass', timeout: true })); // 超时回退到终端
          } catch (_) {}
          broadcast('approval-resolved', { id, decision: 'timeout' });
        }
      }, APPROVAL_HOLD_MS);

      pending.set(id, { res, info, timer });
      // 注意：要监听 res 的 close（连接真正断开），而不是 req 的 close
      // —— req 的 close 在请求体读完时就触发，会过早清掉待审批。
      res.on('close', () => {            // hook 端断开（如 Claude 杀掉超时 hook）
        if (pending.has(id)) { clearTimeout(timer); pending.delete(id); broadcast('approval-resolved', { id, decision: 'closed' }); }
      });
    });
    return;
  }

  // 2e) iPad 上点了 允许 / 拒绝
  if (req.method === 'POST' && pathname === '/approve/decision') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let ok = false;
      try {
        const { id, decision } = JSON.parse(raw || '{}');
        // always = 允许且不再询问：先把规则记进名单，再按 allow 放行
        if (decision === 'always') {
          const p = pending.get(id);
          if (p) rememberFromInfo(p.info);
        }
        const d = decision === 'deny' ? 'deny' : 'allow';
        ok = resolveApproval(id, d);
      } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok }));
    });
    return;
  }

  // 3) dashboard 主动操作（占位：清理某个 session）
  if (req.method === 'POST' && pathname === '/api/dismiss') {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      try {
        const { id } = JSON.parse(raw || '{}');
        sessions.delete(id);
        broadcast('removed', { id });
      } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  // 4) SSE 实时流
  if (req.method === 'GET' && pathname === '/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write('retry: 3000\n\n');
    res.write(`data: ${JSON.stringify({ type: 'init', payload: snapshot() })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'usage', payload: lastUsage || safeUsage() })}\n\n`);
    clients.add(res);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) {} }, 15000);
    req.on('close', () => { clearInterval(ping); clients.delete(res); });
    return;
  }

  // 5) 静态文件
  let file = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
      '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf' };
    res.writeHead(200, { 'Content-Type': types[ext] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---- 用量轮询 -------------------------------------------------------------
let lastUsage = null;
function safeUsage() {
  if (OBSERVE_ONLY) return lastUsage || { loading: true };
  try { return getUsage(); } catch (e) { return { error: String(e && e.message || e) }; }
}
function refreshUsage() {
  const u = safeUsage();
  lastUsage = u;
  broadcast('usage', u);
}

// 定时清扫：结束/卡死的会话自动消失
function sweepSessions() {
  const now = Date.now();
  for (const [id, s] of sessions) {
    const idle = now - s.updatedAt;
    if (idle > SESSION_TTL_MS) {            // 太久没动 -> 移除
      sessions.delete(id);
      broadcast('removed', { id });
    } else if (s.status === 'running' && idle > STALE_RUNNING_MS && !s.pending) {
      s.status = 'done';                    // running 但很久没动 -> 多半已结束，降级
      s.summary = s.summary + '（已静默）';
      broadcast('session', s);
    }
  }
}

// 来自 transcript watcher 的会话更新（覆盖终端 + 桌面端）
function upsertFromWatch(p) {
  const now = Date.now();
  let s = sessions.get(p.id);
  // hook 优先：60s 内有 hook 更新过的会话，watch 不抢它的状态（hook 更实时、还带审批）
  if (s && s.hookSeenAt && now - s.hookSeenAt < 60000) return;
  if (!s) {
    s = { id: p.id, source: p.source || 'claude', cwd: p.cwd || '', status: p.status,
      summary: p.summary, lastTool: p.lastTool || '', lastEvent: 'transcript',
      updatedAt: p.updatedAt || now, startedAt: now, recent: [], via: 'watch', kind: p.kind || 'terminal' };
    sessions.set(p.id, s);
  } else {
    if (p.cwd) s.cwd = p.cwd;
    s.status = p.status; s.summary = p.summary;
    if (p.lastTool) s.lastTool = p.lastTool;
    s.updatedAt = p.updatedAt || now; s.via = 'watch';
    if (p.kind) s.kind = p.kind;
  }
  s.recent.unshift({ evt: 'transcript', summary: p.summary, at: s.updatedAt });
  s.recent = s.recent.slice(0, 8);
  broadcast('session', s);
}

function localIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name in ifs) {
    for (const a of ifs[name]) {
      if (a.family === 'IPv4' && !a.internal) out.push(a.address);
    }
  }
  return out;
}

// 在终端用半块字符打印一个可扫的 QR 码
function printQR(text) {
  try {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    const pad = 2; // 静默区
    const dark = (r, c) => (r >= 0 && r < n && c >= 0 && c < n ? qr.isDark(r, c) : false);
    let lines = '';
    for (let r = -pad; r < n + pad; r += 2) {
      let line = '  ';
      for (let c = -pad; c < n + pad; c++) {
        const t = dark(r, c), b = dark(r + 1, c);
        line += t && b ? '█' : t ? '▀' : b ? '▄' : ' ';
      }
      lines += line + '\n';
    }
    console.log(lines);
  } catch (e) {
    console.log('  (QR 生成失败，直接用上面的地址)');
  }
}

server.listen(PORT, () => {
  const ips = localIPs();
  console.log('\n  AI Agent Sidekick 已启动 ✅');
  console.log('  ───────────────────────────────');
  console.log(`  本机访问:   http://localhost:${PORT}`);
  ips.forEach((ip) => console.log(`  iPad 访问:  http://${ip}:${PORT}   <- 在 iPad Safari 打开这个`));
  if (!ips.length) console.log('  (未检测到局域网 IP，iPad 需与 Mac 同一网络)');
  console.log('  ───────────────────────────────');
  if (ips.length) {
    console.log('  用 iPad 相机扫下面的码直接打开：\n');
    printQR(`http://${ips[0]}:${PORT}`);
  }
  if (!OBSERVE_ONLY) console.log(`  hook 上报地址: http://127.0.0.1:${PORT}/event`);
  if (OBSERVE_ONLY) console.log('  模式: 只读观测（不处理 hook、审批；用量后台增量读取）');
  const gateDesc = GATE_RAW === 'off' ? '关闭'
    : GATE_RAW === 'all' ? '全部工具'
    : GATE_RAW === 'sensitive' ? '敏感工具 (' + SENSITIVE.join('/') + ')'
    : GATE_RAW;
  console.log(`  远程审批: ${OBSERVE_ONLY ? '关闭' : gateDesc}`);
  console.log(OBSERVE_ONLY ? '  等待本地会话记录更新...\n' : '  等待事件中... (先运行 setup-claude-hooks.js 接入 Claude Code)\n');
  // 首次立刻算一遍，之后定时刷新用量
  if (OBSERVE_ONLY) {
    const usageWorker = new Worker(path.join(__dirname, 'usage-worker.js'), { workerData: { refreshMs: USAGE_REFRESH_MS } });
    usageWorker.on('message', (u) => { lastUsage = u; broadcast('usage', u); });
    usageWorker.on('error', (error) => { lastUsage = { error: String(error && error.message || error) }; broadcast('usage', lastUsage); });
    usageWorker.on('exit', (code) => {
      if (code !== 0) { lastUsage = { error: `用量统计进程退出 (${code})` }; broadcast('usage', lastUsage); }
    });
  } else {
    refreshUsage();
    setInterval(refreshUsage, USAGE_REFRESH_MS);
  }
  // 仅当显式开启 TTL 时才自动清扫；默认 session 一直保留，手动 ✕ 关掉
  if (SESSION_TTL_MS > 0) {
    setInterval(sweepSessions, parseInt(process.env.CC_MONITOR_SWEEP_MS || '60000', 10));
    console.log(`  会话自动清理: 开启 (>${process.env.CC_MONITOR_TTL_MIN} 分钟无活动移除)`);
  } else {
    console.log('  会话自动清理: 关闭 (一直保留，手动 ✕ 关掉)');
  }
  // 启动 transcript watcher：覆盖桌面端（hook 不触发）的会话
  const watchDesc = (process.env.CC_MONITOR_WATCH || 'on') === 'off' ? '关闭' : `开启 (轮询 ${parseInt(process.env.CC_MONITOR_WATCH_MS || '2500', 10)}ms)`;
  console.log(`  transcript 监听: ${watchDesc}  <- 桌面端会话靠它`);
  startWatcher(upsertFromWatch);
  if ((process.env.CC_MONITOR_WATCH || 'on') !== 'off') startCodexWatcher(upsertFromWatch);
});
