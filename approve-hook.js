#!/usr/bin/env node
/**
 * approve-hook.js — Claude Code 的 PreToolUse 阻塞 hook。
 *
 * 流程：读 stdin 的事件 JSON -> POST 到本地 daemon /approve -> 等 daemon 返回决定：
 *   decision = "pass"  -> 不拦截，输出空，Claude 走正常流程（包括它自己的权限弹窗）
 *   decision = "allow" -> 输出 permissionDecision:allow，自动放行
 *   decision = "deny"  -> 输出 permissionDecision:deny，拦下这次工具调用
 *
 * 任何异常（daemon 没开、网络错误、超时）都"安全回退"：输出空 + exit 0，
 * 于是 Claude 照常在终端里弹权限确认，绝不会把你卡死。
 */
const http = require('http');

const PORT = parseInt(process.env.CC_MONITOR_PORT || '4317', 10);
const TIMEOUT_MS = parseInt(process.env.CC_MONITOR_HOOK_TIMEOUT_MS || '290000', 10);

function passThrough() { process.stdout.write(''); process.exit(0); }

let raw = '';
process.stdin.on('data', (c) => (raw += c));
process.stdin.on('end', () => {
  let payload = raw;
  // 透传原始事件给 daemon（daemon 自己解析 tool_name/tool_input/session_id/cwd）
  const req = http.request(
    {
      host: '127.0.0.1', port: PORT, method: 'POST', path: '/approve',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload || '{}') },
      timeout: TIMEOUT_MS,
    },
    (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        let decision = 'pass';
        try { decision = (JSON.parse(d).decision) || 'pass'; } catch (_) {}
        if (decision === 'allow') {
          process.stdout.write(JSON.stringify({
            hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'iPad 上已允许' },
          }));
        } else if (decision === 'deny') {
          process.stdout.write(JSON.stringify({
            hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'iPad 上已拒绝' },
          }));
        }
        // pass / timeout / 其它 -> 空输出，正常流程
        process.exit(0);
      });
    }
  );
  req.on('error', passThrough);   // daemon 没开 -> 回退
  req.on('timeout', () => { req.destroy(); passThrough(); });
  req.write(payload || '{}');
  req.end();
});
process.stdin.on('error', passThrough);
// stdin 完全没有数据时也别卡住
setTimeout(() => { if (!raw) passThrough(); }, 1000);
