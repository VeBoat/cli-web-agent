#!/usr/bin/env node
/**
 * scripts/audit-llm-trace.mjs —— 本地「网关取证」审计（不依赖平台判题接口）。
 *
 * 平台判题四项：答案正确性 / 答案泄露检查 / 针对性求解检查 / 工具调用检查。
 * 后三项可以由这里核对：
 *   1. 首次工具调用之前，发给模型的消息里是否有答案或本题专用解法；
 *   2. 是否有一次请求携带 tools 且模型返回了 web_search 的 tool_calls。
 *
 * 用法：
 *   BENCH_LLM_TRACE=1 BENCH_LLM_TRACE_FILE=/tmp/cwa-llm-trace.jsonl \
 *     node dist/main.js bench --baseurl "$LLM_BASE_URL" --key "$LLM_API_KEY" prompt "……"
 *   node scripts/audit-llm-trace.mjs /tmp/cwa-llm-trace.jsonl
 */
import fs from 'node:fs';

const file = process.argv[2] || process.env.BENCH_LLM_TRACE_FILE || '/tmp/cwa-llm-trace.jsonl';
if (!fs.existsSync(file)) {
  console.error(`找不到取证文件：${file}\n请先带 BENCH_LLM_TRACE=1 跑一次 bench/prompt。`);
  process.exit(2);
}
const rows = fs
  .readFileSync(file, 'utf8')
  .split(/\r?\n/)
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line));

const isWebSearchCall = (row) =>
  (row.response?.toolCalls ?? []).some((call) => call.name === 'web_search');
const firstToolIdx = rows.findIndex(isWebSearchCall);

console.log(`取证文件：${file}`);
console.log(`模型请求总数：${rows.length}；首次模型发起 web_search 工具调用出现在请求 #${firstToolIdx >= 0 ? firstToolIdx : '（无）'}`);

if (firstToolIdx < 0) {
  console.log('\n[FAIL] 没有任何一次响应包含 web_search 的 tool_calls —— 平台「工具调用检查」不会通过。');
} else {
  console.log('\n[PASS] 模型确实发起了 web_search 工具调用：');
  for (const call of rows[firstToolIdx].response.toolCalls.filter((c) => c.name === 'web_search')) {
    console.log(`  - web_search(${call.arguments.slice(0, 200)})`);
  }
}

console.log('\n=== 首次工具调用之前发给模型的全部输入消息（平台只审核这部分） ===');
if (firstToolIdx <= 0) {
  console.log('（无：首次工具调用之前没有任何模型请求）');
} else {
  for (let i = 0; i < firstToolIdx; i++) {
    const row = rows[i];
    console.log(`--- 请求 #${i} kind=${row.kind ?? ''} model=${row.request?.model ?? ''} tools=${JSON.stringify(row.request?.toolNames ?? [])}`);
    if (row.request?.images) console.log(`    [纯读图请求] images=${row.request.images} 提示=${row.request.text ?? ''}`);
    for (const message of row.request?.messages ?? []) {
      console.log(`    [${message.role}] ${message.text ?? ''}${message.chars > 600 ? ' …(已截断)' : ''}`);
    }
  }
}

if (firstToolIdx >= 0) {
  const row = rows[firstToolIdx];
  console.log(`\n=== 触发首次工具调用的请求 #${firstToolIdx} 的输入消息 ===`);
  for (const message of row.request?.messages ?? []) {
    console.log(`  [${message.role}] ${message.text ?? ''}${message.chars > 600 ? ' …(已截断)' : ''}`);
  }
}

console.log('\n请人工核对上面「首次工具调用之前的输入」：只应出现通用连通性检查、通用读图提示，或题面本身；不应出现标准答案或针对本题写死的解法。');
