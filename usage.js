/**
 * usage.js — 解析 Claude Code 的本地 transcript，算出 token 用量与等效成本。
 *
 * 数据源：~/.claude/projects/<项目>/<session>.jsonl （Claude Code 自己写的对话记录，
 * 每个 assistant 消息里带 message.usage = {input_tokens, output_tokens,
 * cache_creation_input_tokens, cache_read_input_tokens} 和 message.model）。
 * 这和 ccusage / claude-monitor 用的是同一份数据。
 *
 * 解析是防御式的：字段缺了就当 0，认不出的模型按 family(opus/sonnet/haiku) 兜底定价。
 * 成本是"等效 API 成本"——如果你是 Max/Pro 订阅，实际不按 token 付费，这里只是估算价值。
 *
 * 价格可改：在本文件同级放一个 pricing.json 覆盖默认价格（单位：美元/百万 token）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLAUDE_DIR = process.env.CC_MONITOR_CLAUDE_DIR || path.join(os.homedir(), '.claude', 'projects');
const LOOKBACK_DAYS = parseInt(process.env.CC_MONITOR_LOOKBACK_DAYS || '8', 10);
const BLOCK_HOURS = 5; // Claude 的滚动计费窗口

// 默认价格（美元 / 百万 token）。按模型 family 匹配，认不出就用 sonnet 档。
const DEFAULT_PRICING = {
  opus:   { in: 15,   out: 75,  cacheWrite: 18.75, cacheRead: 1.5 },
  sonnet: { in: 3,    out: 15,  cacheWrite: 3.75,  cacheRead: 0.3 },
  haiku:  { in: 0.8,  out: 4,   cacheWrite: 1.0,   cacheRead: 0.08 },
};

function loadPricing() {
  const f = path.join(__dirname, 'pricing.json');
  if (fs.existsSync(f)) {
    try { return { ...DEFAULT_PRICING, ...JSON.parse(fs.readFileSync(f, 'utf8')) }; }
    catch (_) {}
  }
  return DEFAULT_PRICING;
}

function priceFor(model, pricing) {
  const m = (model || '').toLowerCase();
  if (m.includes('opus')) return pricing.opus;
  if (m.includes('haiku')) return pricing.haiku;
  return pricing.sonnet; // 默认/未知 -> sonnet 档
}

function costOf(tokens, model, pricing) {
  const p = priceFor(model, pricing);
  return (
    (tokens.input || 0) * p.in +
    (tokens.output || 0) * p.out +
    (tokens.cacheWrite || 0) * p.cacheWrite +
    (tokens.cacheRead || 0) * p.cacheRead
  ) / 1e6;
}

// 递归列出所有 jsonl（含 subagents 子目录）
function listFiles(dir) {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(full));
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(full);
  }
  return out;
}

// 解析单行 -> 一条用量记录或 null
function parseLine(line) {
  if (!line) return null;
  let o;
  try { o = JSON.parse(line); } catch (_) { return null; }
  const msg = o.message || o;
  const u = msg.usage || o.usage;
  if (!u) return null;
  const tokens = {
    input: u.input_tokens || 0,
    output: u.output_tokens || 0,
    cacheWrite: u.cache_creation_input_tokens || 0,
    cacheRead: u.cache_read_input_tokens || 0,
  };
  if (!(tokens.input || tokens.output || tokens.cacheWrite || tokens.cacheRead)) return null;
  // 去重 key：优先 message.id，其次 requestId
  const id = msg.id || o.requestId || o.uuid || null;
  const ts = Date.parse(o.timestamp || msg.timestamp || 0) || 0;
  const model = msg.model || o.model || '';
  return { id, ts, model, tokens };
}

// 文件级缓存：只解析新增字节，避免活跃 transcript 每 30 秒被整份重读。
const cache = new Map();
const READ_CHUNK_BYTES = 1024 * 1024;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

function readFileRecords(file) {
  let st;
  try { st = fs.statSync(file); } catch (_) { return []; }
  let entry = cache.get(file);
  if (!entry || entry.ino !== st.ino || st.size < entry.offset || (st.size === entry.offset && st.mtimeMs !== entry.mtimeMs)) {
    entry = { ino: st.ino, offset: 0, mtimeMs: 0, records: [], partial: Buffer.alloc(0), dropping: false };
    cache.set(file, entry);
  }
  if (st.size === entry.offset) return entry.records;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const cutoff = Date.now() - LOOKBACK_DAYS * 86400e3;
    while (entry.offset < st.size) {
      const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, st.size - entry.offset));
      const count = fs.readSync(fd, buf, 0, buf.length, entry.offset);
      if (!count) break;
      entry.offset += count;
      const data = entry.partial.length ? Buffer.concat([entry.partial, buf.subarray(0, count)]) : buf.subarray(0, count);
      let start = 0;
      for (let nl = data.indexOf(0x0a, start); nl >= 0; nl = data.indexOf(0x0a, start)) {
        const line = data.subarray(start, nl);
        if (!entry.dropping && line.length <= MAX_LINE_BYTES && line.includes('"usage"')) {
          const r = parseLine(line.toString('utf8'));
          if (r && r.ts >= cutoff) entry.records.push(r);
        }
        entry.dropping = false;
        start = nl + 1;
      }
      entry.partial = data.subarray(start);
      if (entry.partial.length > MAX_LINE_BYTES) {
        entry.partial = Buffer.alloc(0);
        entry.dropping = true;
      }
    }
  } catch (_) {}
  finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (_) {} }
  entry.mtimeMs = st.mtimeMs;
  return entry.records;
}

function emptySummary() {
  return { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, cost: 0 };
}
function addInto(sum, r, pricing) {
  sum.input += r.tokens.input;
  sum.output += r.tokens.output;
  sum.cacheWrite += r.tokens.cacheWrite;
  sum.cacheRead += r.tokens.cacheRead;
  sum.total += r.tokens.input + r.tokens.output + r.tokens.cacheWrite + r.tokens.cacheRead;
  sum.cost += costOf(r.tokens, r.model, pricing);
}

/** 计算用量汇总。返回 today / block(近5h) / week(近7日) 三个维度 + 元信息。 */
function getUsage() {
  const pricing = loadPricing();
  const now = Date.now();
  const cutoff = now - LOOKBACK_DAYS * 86400e3;
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const dayStart = startOfToday.getTime();
  const blockStart = now - BLOCK_HOURS * 3600e3;
  const weekStart = now - 7 * 86400e3;

  const files = listFiles(CLAUDE_DIR).filter((f) => {
    try { return fs.statSync(f).mtimeMs >= cutoff; } catch (_) { return false; }
  });

  const seen = new Set();
  const today = emptySummary();
  const block = emptySummary();
  const week = emptySummary();
  let lastTs = 0;
  let models = new Set();

  for (const f of files) {
    for (const r of readFileRecords(f)) {
      if (r.id) { if (seen.has(r.id)) continue; seen.add(r.id); } // 全局去重
      if (r.ts && r.ts > lastTs) lastTs = r.ts;
      if (r.model) models.add(r.model);
      if (r.ts >= weekStart) addInto(week, r, pricing);
      if (r.ts >= dayStart) addInto(today, r, pricing);
      if (r.ts >= blockStart) addInto(block, r, pricing);
    }
  }

  // 燃烧速率：近5h窗口里的 token / 分钟
  const elapsedMin = Math.max(1, Math.min(BLOCK_HOURS * 60, (now - blockStart) / 60000));
  const burnPerMin = Math.round(block.total / elapsedMin);

  return {
    today, block, week,
    burnPerMin,
    blockHours: BLOCK_HOURS,
    lastActivity: lastTs || null,
    models: Array.from(models),
    files: files.length,
    pricingNote: '等效 API 成本（订阅用户不按此计费，仅供参考）',
  };
}

module.exports = { getUsage };

// 直接 `node usage.js` 可打印一次结果，方便调试
if (require.main === module) {
  console.log(JSON.stringify(getUsage(), null, 2));
}
