#!/usr/bin/env node
/**
 * 不接真 Claude 也能演示：模拟几个 session 的事件流，打到本地 daemon。
 * 用法：先 `node server.js`，另开终端 `node simulate.js`，再在 iPad/浏览器看 dashboard。
 */
const http = require('http');
const PORT = parseInt(process.env.CC_MONITOR_PORT || '4317', 10);

function post(type, source, body) {
  const data = JSON.stringify(body);
  const req = http.request({
    host: '127.0.0.1', port: PORT, method: 'POST',
    path: `/event?type=${type}&source=${source}`,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
  });
  req.on('error', () => {});
  req.write(data); req.end();
}

const A = { session_id: 'sess-aaa', cwd: process.env.HOME + '/code/demo-api' };
const B = { session_id: 'sess-bbb', cwd: process.env.HOME + '/code/web-frontend' };
const C = { session_id: 'sess-ccc', cwd: process.env.HOME + '/code/data-pipeline' };

const script = [
  [0,    () => post('SessionStart', 'claude', A)],
  [300,  () => post('UserPromptSubmit', 'claude', { ...A, prompt: '帮我重构鉴权中间件' })],
  [800,  () => post('PreToolUse', 'claude', { ...A, tool_name: 'Edit' })],
  [1400, () => post('PostToolUse', 'claude', { ...A, tool_name: 'Edit' })],
  [1700, () => post('Notification', 'claude', { ...A, message: '需要你确认是否允许运行 `npm test`' })],

  [500,  () => post('SessionStart', 'codex', B)],
  [1000, () => post('PreToolUse', 'codex', { ...B, tool_name: 'Bash' })],
  [2200, () => post('Stop', 'codex', B)],

  [1200, () => post('SessionStart', 'claude', C)],
  [1900, () => post('PreToolUse', 'claude', { ...C, tool_name: 'Grep' })],
  [2600, () => post('Error', 'claude', { ...C, message: '测试失败: 3 个用例未通过' })],
];

console.log(`模拟事件发送中 -> http://127.0.0.1:${PORT} (打开 dashboard 观察)`);
script.forEach(([t, fn]) => setTimeout(fn, t));
setTimeout(() => console.log('演示事件已发完。'), 2800);
