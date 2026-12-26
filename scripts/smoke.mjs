#!/usr/bin/env node
/**
 * scripts/smoke.mjs —— 离线端到端冒烟测试（不访问外网，不需要真实 API key）。
 *
 * 做法：在 127.0.0.1 起一个假的 OpenAI 兼容 SSE 服务（第一轮返回 web_search 工具调用，
 * 第二轮在收到工具结果后返回最终答案），搜索引擎用内置 mock provider，
 * 然后真实启动 `dist/main.js ask --plain` 与 `dist/main.js chat`，断言：
 *   1. 模型发起的 web_search 被 Agent 循环执行并回填给模型；
 *   2. 最终答案输出到 stdout，退出码为 0；
 *   3. TUI（管道输入）下能完成一轮对话并渲染「助手 ›」；
 *   4. `presets --json` 中所有内置 preset 均未损坏。
 *
 * 用法：npm run build && npm run smoke
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const mainJs = path.join(root, 'dist', 'main.js');

if (!fs.existsSync(mainJs)) {
  console.error(`找不到 ${mainJs}，请先运行 npm run build`);
  process.exit(1);
}

const STATE = { requests: [], toolResultSeen: false };

function sse(res, deltas, finishReason = 'stop') {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  for (const delta of deltas) res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })}\n\n`);
  // 模拟 stream_options.include_usage 的最后一个用量块
  res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 5 } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.includes('/chat/completions')) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
    return;
  }
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      // ignore
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    STATE.requests.push(body);
    const toolResult = messages.find((m) => m.role === 'tool');
    if (toolResult) STATE.toolResultSeen = true;

    // 没有任何工具结果的第一次请求：模型输出思考 + 工具调用（以增量参数流形式）
    if (!toolResult) {
      const args = JSON.stringify({ query: '冒烟测试 查询' });
      sse(
        res,
        [
          { reasoning_content: '需要先搜索一下。' },
          { tool_calls: [{ index: 0, id: 'call_smoke_1', type: 'function', function: { name: 'web_search', arguments: '' } }] },
          { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 10) } }] },
          { tool_calls: [{ index: 0, function: { arguments: args.slice(10) } }] },
        ],
        'tool_calls',
      );
      return;
    }

    // 第二轮：确认工具结果里确实有 mock 搜索结果，再给最终答案
    const hasMockHit = String(toolResult.content ?? '').includes('example.com');
    const answer = hasMockHit
      ? '冒烟测试通过：web_search 已返回 mock 搜索结果。'
      : '冒烟测试异常：工具结果里没有找到 mock 搜索结果。';
    sse(res, [{ reasoning_content: '整理结果。' }, { content: answer.slice(0, 8) }, { content: answer.slice(8) }]);
  });
});

function runCli(args, { env = {}, input = undefined, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mainJs, ...args], {
      cwd: root,
      env: { ...process.env, NO_COLOR: '1', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`命令超时：${args.join(' ')}\nstdout=${stdout.slice(0, 500)}\nstderr=${stderr.slice(0, 500)}`));
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
  });
}

function check(condition, message) {
  if (!condition) throw new Error(`断言失败：${message}`);
  console.log(`  ✓ ${message}`);
}

async function main() {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cwa-smoke-'));
  const env = {
    LLM_BASE_URL: baseUrl,
    LLM_API_KEY: 'smoke-key',
    LLM_MODEL: 'smoke-model',
    SEARCH_PROVIDERS: 'mock',
    AGENT_HOME: home,
    LLM_TIMEOUT_MS: '20000',
  };

  console.log(`离线冒烟测试（mock LLM: ${baseUrl}，AGENT_HOME=${home}）`);

  try {
    console.log('\n[1/4] ask --plain：应触发 web_search 并输出最终答案');
    const ask = await runCli(['ask', '冒烟问题：请搜索一下', '--plain', '--preset', 'minimal'], { env });
    check(ask.code === 0, `退出码为 0（实际 ${ask.code}）stderr=${ask.stderr.slice(0, 300)}`);
    check(ask.stdout.includes('冒烟测试通过'), `stdout 包含最终答案：${ask.stdout.trim().slice(0, 80)}`);
    check(STATE.requests.length === 2, `模型接口收到 2 次请求（实际 ${STATE.requests.length}）`);
    check(STATE.toolResultSeen, '第二轮请求里带回了 tool 结果');
    const firstTools = (STATE.requests[0].tools ?? []).map((t) => t.function?.name);
    check(firstTools.includes('web_search'), `第一轮请求声明了 web_search 工具（${firstTools.join(', ')}）`);
    const toolMessage = (STATE.requests[1].messages ?? []).find((m) => m.role === 'tool');
    check(String(toolMessage?.content ?? '').includes('搜索「冒烟测试 查询」'), '工具结果来自 SearchService(mock) 的真实格式化输出');

    console.log('\n[2/4] ask --json：输出可解析的 JSON');
    STATE.requests.length = 0;
    STATE.toolResultSeen = false;
    const jsonRun = await runCli(['ask', 'JSON 模式问题', '--json', '--preset', 'minimal'], { env });
    let parsed;
    try {
      parsed = JSON.parse(jsonRun.stdout);
    } catch {
      throw new Error(`--json 输出无法解析：${jsonRun.stdout.slice(0, 300)}`);
    }
    check(jsonRun.code === 0 && parsed.answer.includes('冒烟测试通过'), 'JSON 含 answer 字段');
    check(parsed.preset === 'minimal' && typeof parsed.sessionId === 'string', 'JSON 含 preset 与 sessionId');
    check(parsed.usage && parsed.usage.calls === 2, `usage.calls=2（实际 ${JSON.stringify(parsed.usage)}）`);

    console.log('\n[3/4] TUI（管道输入）：渲染工具调用、结果与最终答案');
    STATE.requests.length = 0;
    STATE.toolResultSeen = false;
    const tui = await runCli(['chat', '--preset', 'minimal'], { env, input: '你好，帮我搜索一下\n/cost\n/quit\n' });
    check(tui.code === 0, `退出码为 0（实际 ${tui.code}）stderr=${tui.stderr.slice(0, 300)}`);
    check(tui.stdout.includes('⚙ web_search'), '显示工具调用行');
    check(tui.stdout.includes('↳ web_search'), '显示工具结果行');
    check(tui.stdout.includes('助手 › '), '显示助手流式输出前缀');
    check(tui.stdout.includes('冒烟测试通过'), '显示最终答案');
    check(tui.stdout.includes('模型调用'), '/cost 命令输出用量');
    check(tui.stdout.includes('命中') || tui.stdout.includes('── 用时'), '显示回合统计');
    const sessionFile = path.join(home, 'sessions');
    const files = fs.existsSync(sessionFile) ? fs.readdirSync(sessionFile).filter((f) => f.endsWith('.jsonl')) : [];
    check(files.length >= 2, `会话日志已落盘（${files.length} 个 jsonl）`);

    console.log('\n[4/4] presets / doctor --no-network');
    const presets = await runCli(['presets', '--json'], { env });
    const roster = JSON.parse(presets.stdout);
    const ids = roster.roster.map((r) => r.id);
    check(['standard', 'deep', 'minimal', 'chat'].every((id) => ids.includes(id)), `内置 preset 全部注册：${ids.join(', ')}`);
    check(roster.roster.every((r) => !r.broken), '所有 preset 挂载成功（无 broken）');
    check(roster.roster.find((r) => r.id === 'standard').rows.every((r) => r.status === 'active'), 'standard 的所有插件行均为 active');

    const doctor = await runCli(['doctor', '--no-network', '--json'], { env });
    const checks = JSON.parse(doctor.stdout);
    check(Array.isArray(checks) && checks.some((c) => c.name === 'Preset' && c.ok), 'doctor 自检通过 Preset 检查');
    check(checks.some((c) => c.name === '宿主装配' && c.ok), 'doctor 自检通过宿主装配检查');

    console.log('\n全部冒烟断言通过 ✅');
  } finally {
    server.close();
    try {
      fs.rmSync(home, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

main().catch((error) => {
  console.error(`\n冒烟测试失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
