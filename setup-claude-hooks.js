#!/usr/bin/env node
/**
 * 一键把 cc-monitor 的上报 hook 写入 Claude Code 设置。
 *
 *   node setup-claude-hooks.js            # 写入 ~/.claude/settings.json
 *   node setup-claude-hooks.js --remove   # 移除 cc-monitor 的 hook
 *   node setup-claude-hooks.js --print    # 只打印要写入的内容，不落盘
 *
 * 会先备份原 settings.json。每次 Claude 触发事件时，会用 curl 把事件 JSON
 * POST 到本地 daemon。daemon 没开也不影响 Claude 正常使用（curl 失败即忽略）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = parseInt(process.env.CC_MONITOR_PORT || '4317', 10);
const SETTINGS = path.join(os.homedir(), '.claude', 'settings.json');
// 上报类事件（fire-and-forget）
const REPORT_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Notification', 'Stop', 'SubagentStop', 'SessionEnd'];
const MARK = 'cc-monitor'; // 用来识别哪些 hook 是我们加的（命令里都带这个串）
const APPROVE_HOOK = path.join(__dirname, 'approve-hook.js'); // 绝对路径，Claude 在任意目录都能跑

function reportCmd(evt) {
  return `# cc-monitor\ncurl -s -m 2 -X POST -H 'Content-Type: application/json' --data-binary @- ` +
    `'http://127.0.0.1:${PORT}/event?type=${evt}&source=claude' >/dev/null 2>&1 || true`;
}
// PreToolUse 用阻塞式 node hook：可能弹到 iPad 等你确认
function approveCmd() {
  return `# cc-monitor\nCC_MONITOR_PORT=${PORT} node '${APPROVE_HOOK}'`;
}

function buildHooks() {
  const hooks = {};
  for (const evt of REPORT_EVENTS) {
    hooks[evt] = [{ matcher: '', hooks: [{ type: 'command', command: reportCmd(evt) }] }];
  }
  // PreToolUse：阻塞审批 hook，匹配所有工具（拦不拦由 daemon 策略决定）。
  // timeout 给足时间等你在 iPad 上点（秒）。
  hooks.PreToolUse = [{ matcher: '*', hooks: [{ type: 'command', command: approveCmd(), timeout: 300 }] }];
  return hooks;
}
const EVENTS = REPORT_EVENTS.concat(['PreToolUse']);

const args = process.argv.slice(2);
if (args.includes('--print')) {
  console.log(JSON.stringify({ hooks: buildHooks() }, null, 2));
  process.exit(0);
}

// 读现有设置
let settings = {};
if (fs.existsSync(SETTINGS)) {
  try { settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); }
  catch (e) { console.error('⚠️  现有 settings.json 解析失败，请手动检查：', SETTINGS); process.exit(1); }
} else {
  fs.mkdirSync(path.dirname(SETTINGS), { recursive: true });
}

// 备份
if (fs.existsSync(SETTINGS)) {
  const bak = SETTINGS + '.bak.' + Date.now();
  fs.copyFileSync(SETTINGS, bak);
  console.log('📦 已备份原设置 ->', bak);
}

settings.hooks = settings.hooks || {};

// 先清掉我们之前加过的 cc-monitor hook（避免重复）。兼容旧版标记。
const isOurs = (c) => {
  c = c || '';
  return c.includes('cc-monitor') || c.includes('/event?type=') || c.includes('approve-hook.js');
};
for (const evt of Object.keys(settings.hooks)) {
  const groups = settings.hooks[evt];
  if (!Array.isArray(groups)) continue;
  settings.hooks[evt] = groups
    .map(g => ({ ...g, hooks: (g.hooks || []).filter(h => !isOurs(h.command)) }))
    .filter(g => (g.hooks || []).length > 0);
  if (settings.hooks[evt].length === 0) delete settings.hooks[evt];
}

if (args.includes('--remove')) {
  fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
  console.log('🧹 已移除 cc-monitor 的 hook。');
  process.exit(0);
}

// 合并写入：保留用户已有的其它 hook
const mine = buildHooks();
for (const evt of EVENTS) {
  settings.hooks[evt] = (settings.hooks[evt] || []).concat(mine[evt]);
}

fs.writeFileSync(SETTINGS, JSON.stringify(settings, null, 2));
console.log('✅ 已写入 Claude Code hooks ->', SETTINGS);
console.log('   监听事件:', EVENTS.join(', '));
console.log('   上报端口:', PORT);
console.log('   PreToolUse 走远程审批 hook（敏感工具会弹到 iPad 等你确认，超时/未开自动回退终端）');
console.log('\n下一步：保证 daemon 在跑 (node server.js)，然后开个新的 Claude Code 会话即可看到卡片。');
