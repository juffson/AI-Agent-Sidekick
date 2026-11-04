# AI Agent Sidekick

你每天的 AI agent **副手（Sidekick）**。用 **iPad 当副屏**，实时盯着 Mac 上 **Claude Code / Codex** 的任务状态：哪个在跑、哪个卡在等你确认权限、哪个跑完了、哪个挂了，还能直接在 iPad 上远程批准操作。

零依赖，只用 Node 内置模块。架构很简单：

```
Claude / Codex hooks ──curl──> Mac daemon (server.js) ──SSE──> iPad Safari dashboard
                                      ▲
              ~/.claude transcript ───┘  (覆盖桌面端 / Cowork)
```

## 快速开始

### 只读观测（推荐先用这个）

```bash
npm run observe
# 等价于 node server.js --observe
```

打开终端显示的地址即可。此模式只读取 Claude 的本地 transcript 和 Codex 的
`~/.codex/sessions/` rollout 记录；不需要运行 `setup-claude-hooks.js`，也不会向会话发事件、改变权限决定或等待审批。Claude token/等效成本在后台统计，首次需要读取近期记录，之后只解析新增内容；Codex 的剩余额度百分比来自本地记录中的最近一次限额快照，可能滞后。今日战报的全量扫描仍关闭。

只读观测能显示会话活动、最近工具和本轮结束；Claude 的状态有时需要靠最后一条记录推断。权限弹窗本身不会完整写入 transcript，因此**不能可靠地判断“待确认”或从 iPad 远程批准**。Codex 本地记录格式可能随版本变化，读不到时不会影响原会话。

如果之前已运行过本项目的 hook 安装脚本，旧 hook 仍会在 Claude 侧执行；想彻底避免它们参与会话，先运行 `node setup-claude-hooks.js --remove`。只读模式下即使旧 hook 仍在，本服务也会立即放行，不处理审批。

### hook 接入与远程审批

```bash
cd sidekick   # 你的文件夹（当前叫 cc-monitor，可重命名为 sidekick）

# 1. 启动 daemon（一直开着）
node server.js
#   终端会打印 iPad 访问地址，并直接画一个可扫的 QR 码——用 iPad 相机扫一下就打开

# 2. 接入 Claude Code（把上报 hook 写进 ~/.claude/settings.json，自动备份）
node setup-claude-hooks.js

# 3. iPad 和 Mac 连同一个 Wi-Fi，扫终端的 QR（或在面板右上角点"📱 连接 iPad"弹出 QR）
#    （想要全屏：分享 → 添加到主屏幕，会变成一个 App 图标）
```

> 连接方式：终端启动时会打印 QR；面板里也有"📱 连接 iPad"按钮随时弹出二维码。两个都是离线生成的（QR 库已 vendor 进 `public/vendor/`），不依赖外网。

之后开一个新的 Claude Code 会话，跑任务，iPad 上就会冒出卡片。

> 先不接真任务也能看效果：开着 `node server.js`，另开终端 `node simulate.js`，dashboard 会出现 3 张演示卡片。

## 状态怎么来的

daemon 监听 Claude/Codex 的 hook 生命周期事件，映射成 4 种状态：

| 状态 | 触发事件 | 含义 |
|---|---|---|
| 🔵 运行中 | SessionStart / UserPromptSubmit / PreToolUse / PostToolUse | 正在干活 |
| 🟡 待确认 | Notification | **需要你点确认/输入**（卡片会脉冲高亮，排在最前面） |
| 🟢 空闲 | Stop / SubagentStop | 本轮结束，等你下一步 |
| 🔴 失败 | Error | 出错了 |

卡片显示：来源（Claude/Codex）、项目目录、最近一句摘要、最近用的工具、更新时间，展开还能看最近 8 条活动。

## 额度 / 成本卡

dashboard 顶部会显示一条用量条：**今日 tokens、今日成本、近 5h tokens/成本、燃烧速率、近 7 日成本**。

数据来自 Claude Code 自己写的对话记录 `~/.claude/projects/**/*.jsonl`（和 ccusage / claude-monitor 同一份），daemon 每 30 秒在后台重算一次，更新时只解析新增字节。按 `message.id` 全局去重，避免 subagent 记录重复计数。

成本是**等效 API 成本**——如果你是 Max/Pro 订阅，实际不按 token 计费，这里只是按官方 API 单价估算的价值参考。价格表内置在 `usage.js`，按模型 family（opus/sonnet/haiku）匹配，认不出的新模型默认按 sonnet 档。想自定义价格，在项目根目录放一个 `pricing.json`：

```json
{
  "opus":   { "in": 15,  "out": 75, "cacheWrite": 18.75, "cacheRead": 1.5 },
  "sonnet": { "in": 3,   "out": 15, "cacheWrite": 3.75,  "cacheRead": 0.3 },
  "haiku":  { "in": 0.8, "out": 4,  "cacheWrite": 1.0,   "cacheRead": 0.08 }
}
```

单独调试：`node usage.js` 会直接打印一次完整用量 JSON。环境变量 `CC_MONITOR_LOOKBACK_DAYS`（默认 8）控制回溯天数，`CC_MONITOR_USAGE_MS`（默认 30000）控制刷新间隔。

## iPad 远程确认权限（三按钮 + 记住）

当 Claude 要跑被纳入审批的工具时，**终端不再弹 `1/2/3`，请求直接出现在 iPad 卡片上**，给三个按钮，完全对应 Claude 自带的那个框：

- **允许** — 放行这一次（对应 `1. Yes`）
- **允许，且不再询问「cargo」** — 放行并把命令前缀写进允许名单，以后同类命令自动放行（对应 `2. Yes, don't ask again`）
- **拒绝** — 拦下这次调用（对应 `3. No`）

原理：`PreToolUse` 用一个**阻塞式 hook**（`approve-hook.js`），它在 Claude 自己的权限框出现之前拦截，把决定权交给 iPad。所以是"用 iPad 取代终端那个框"，不是镜像它（Claude Code 没有开放接口让外部回答它自己的交互框）。**daemon 没开、超时（约5分钟）、或网络出错都会自动回退到终端正常弹窗**，绝不会卡死。

**默认拦截会真正弹权限框的那批工具**：`Bash, Read, Write, Edit, MultiEdit, NotebookEdit, WebFetch, WebSearch`（不含 Glob/Grep/TodoWrite 这种几乎不弹的）。拦截范围用环境变量控制，**可热改、不用碰 settings.json**：

```bash
node server.js                       # 默认：上面那批走 iPad 三按钮
CC_MONITOR_GATE=off node server.js   # 全自动，不弹任何审批
CC_MONITOR_GATE=all node server.js   # 拦截所有工具
CC_MONITOR_GATE=Bash,Read node server.js   # 自定义工具名列表
```

**"记住"和 Claude 自带的选项一致**（比如它的"allow reading from tmp/"）：

- 文件类（Read/Write/Edit/…）按**文件所在目录**记 —— 记住 `/tmp` 后，`/tmp` 及其子目录下的文件都自动放行
- WebFetch 按**域名**记 —— 记住 `api.github.com` 后该域名都放行
- Bash 按**命令首词**记 —— 记住 `cargo` 后所有 cargo 命令放行
- 其它工具按工具名记

都存在 `allowlist.json`：`{ "bash":["cargo"], "paths":["/tmp"], "domains":["api.github.com"], "tools":[] }`，想撤销信任删掉对应项重启即可。等你在 iPad 上点的最长时间由 hook 的 `timeout`（setup 脚本里设为 300 秒）和 `CC_MONITOR_APPROVAL_MS`（默认 280s）共同决定。

> 安全提示：只有当你确实点了「允许」，工具才会被批准；否则走 Claude 原本的终端确认流程。这不会绕过或放宽 Claude 的权限模型，只是把"确认"这一步搬到了 iPad。

## 桌面端覆盖（transcript 监听）

终端 Claude Code 靠 hook 上报；但**桌面端 Claude Code 跑在 server/API 模式，settings.json 的 command hook 不触发**，拿不到 hook 事件。为此 daemon 内置了一个 **transcript 监听器**，盯着两个目录的 `*.jsonl` 增量，从最后一条消息推断状态：

- `~/.claude/projects/` —— 终端 / CLI 的会话记录
- `~/Library/Application Support/Claude/local-agent-mode-sessions/` —— **桌面端 / Cowork** 的会话记录（嵌套在各 session 的 `.claude/projects/` 里，递归扫描）

只认 `projects/` 目录下的 `*.jsonl`，自动排除 `audit.jsonl`/`history.jsonl` 及 `outputs`/`tool-results`/`subagents` 等目录。于是面板**同时覆盖终端 + 桌面端**，认不出的格式兜底显示"活动中"。写在别处就用 `CC_MONITOR_WATCH_DIRS=路径1:路径2` 指定。

**区分来源**：每张卡片按 transcript 所在目录标注 `⌨️ 终端` 或 `🖥️ 桌面`（hook 来的必为终端）；顶栏有 `全部 / 终端 / 桌面` 筛选。注意只有终端会话支持 iPad 远程审批。

- 不依赖 hook，daemon 重启也能从文件恢复近期活跃会话。
- 终端会话仍以 hook 为准（更实时、且只有 hook 能做远程审批）；同一会话 60 秒内有 hook 更新时，监听器不抢它的状态。
- **限制**：桌面端会话**不支持远程确认权限**——审批必须靠阻塞式 PreToolUse hook，而桌面端不触发它。桌面端只读状态。
- 关闭/调参：`CC_MONITOR_WATCH=off` 关掉；`CC_MONITOR_WATCH_MS`（默认 2500）改轮询间隔。

## 会话清理

**默认不自动清理**——session 一直保留，由你自己关掉，免得还开着、只是暂时不活跃的会话被误删丢了追踪。

- **手动移除**：每张卡片右上角 `✕`，随手点掉你确认已经不要的。
- **会话结束**：收到 `SessionEnd`（`/exit`、`/clear`）时，卡片**不删除**，只标成"会话已结束"并略微变暗，留着等你 ✕。

想要自动清理的话再开（可选）：设 `CC_MONITOR_TTL_MIN=30` 即"超过 30 分钟无活动自动移除"，`CC_MONITOR_SWEEP_MS` 调清扫频率。不设就是永久保留。

## 🎮 RPG 视图（实验）

把每天的工作当成一场冒险来记录。访问 `/rpg.html`（标准面板右上角有 🎮 RPG 入口），像素 RPG 风格：

- **冒险小队**：每个会话 = 一名冒险者在某副本（项目）里。状态映射 ⚔️战斗中 / ❗待命 / 🏕️休整 / 💀阵亡，配像素 HP 条；工具 = ✨施放技能；审批 = 「⚠️遭遇事件」选择框（准许 / 拒绝 / ★永久结盟）。
- **今日战报**（页面底部）：从 transcript 统一聚合当天战绩——出击次数、副本数、委托数、技能次数、经验(tokens)/金币(成本)、终端/桌面拆分、各副本工具明细。
- **冒险日志**：进页面先灌入近 7 天历史会话，之后实时事件继续叠加。
- **resume**：每条日志、每张卡片都带 `⟲ <session-id前8位>` 按钮，点一下复制 `claude --resume <完整id>`（http 局域网剪贴板受限时回退到手动复制）。

像素字体已 vendor 到 `public/vendor/fonts/`（Press Start 2P + Zpix），**零外部依赖、完全离线可用**；这是独立页面，不影响标准面板。

## 接入 Codex

Codex 的 hook 配置随版本变化，原理一样：让它在事件发生时把 JSON POST 到 daemon。命令模板：

```bash
curl -s -m 2 -X POST -H 'Content-Type: application/json' --data-binary @- \
  'http://127.0.0.1:4317/event?type=PreToolUse&source=codex' >/dev/null 2>&1 || true
```

把 `type=` 换成对应事件名（PreToolUse / PostToolUse / Notification / Stop 等），加到 Codex 的 hooks 配置里即可。daemon 对未知事件也能优雅降级。

## 常用命令

```bash
node server.js                      # 启动 daemon（端口默认 4317，可用 CC_MONITOR_PORT 改）
node setup-claude-hooks.js          # 写入 Claude Code hooks（自动备份）
node setup-claude-hooks.js --print  # 只打印要写入的内容，不落盘
node setup-claude-hooks.js --remove # 移除 cc-monitor 的 hook
node simulate.js                    # 发送演示事件
```

改端口：`CC_MONITOR_PORT=5000 node server.js`，setup 脚本要用同一个端口跑一次。

## 文件说明

- `server.js` — Mac 本地 daemon（HTTP + SSE + 状态机 + JSONL 历史 + 用量轮询）
- `usage.js` — 解析 ~/.claude transcript，算 token 用量与等效成本
- `watcher.js` — 监听 ~/.claude transcript，覆盖桌面端（hook 不触发）的会话状态
- `public/index.html` — iPad dashboard（单文件 PWA，深色、大触控区、断线自动重连）
- `public/rpg.html` — 像素 RPG 视图（冒险小队 / 今日战报 / 冒险日志 / resume）
- `public/vendor/qrcode.js` — vendored QR 生成库（MIT，离线生成扫码）
- `setup-claude-hooks.js` — 一键把 hook 写进 Claude Code 设置
- `approve-hook.js` — PreToolUse 阻塞 hook，把权限确认搬到 iPad
- `allowlist.json` — "不再询问"记住的命令前缀 / 工具名（自动维护，可手改）
- `simulate.js` — 不接真任务也能演示
- `events.jsonl` — 全部事件历史（自动追加）

## 注意

- iPad 和 Mac 必须**同一局域网**。不在同一网络时，可以用 Tailscale 之类的内网穿透，把 daemon 地址换成 Tailscale IP。
- daemon 没开不影响 Claude 正常使用——hook 里的 curl 失败会被忽略。
- 这是 MVP：目前只读状态。后续可加「点卡片唤起对应终端」「iPad 上直接点确认权限」「接 claude-monitor 显示额度/成本」。

MIT
