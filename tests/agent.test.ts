import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { createApp } from '../src/app.js';
import { Context, mountPlugin } from '../src/core/context.js';
import type { StreamChunk } from '../src/core/llm.js';
import type { ToolRegistry } from '../src/core/tools.js';
import { Env } from '../src/env.js';
import { evidencePlugin } from '../src/plugins/evidence.js';
import { guardPlugin } from '../src/plugins/guard.js';
import { analyzeQuestion } from '../src/plugins/planner.js';
import { ScriptedLLM, makeTempDir, removeDir } from './helpers.js';

function testEnv(dir: string): Env {
  return new Env({
    SEARCH_PROVIDERS: 'mock',
    AGENT_HOME: dir,
    LLM_API_KEY: 'test-key',
    LLM_BASE_URL: 'https://example.test',
    LLM_MODEL: 'scripted-model',
  });
}

describe('Agent 循环端到端（离线：脚本模型 + mock 搜索）', () => {
  it('minimal preset：模型发起 web_search → 工具结果回填 → 最终回答；事件与用量被记录', async () => {
    const dir = makeTempDir();
    const llm = new ScriptedLLM([
      {
        reasoning: '这个问题需要搜索',
        toolCalls: [{ id: 'call_search_1', name: 'web_search', args: { query: 'DeepSeek V4 价格' } }],
        usage: { promptTokens: 100, completionTokens: 20 },
      },
      { text: '根据搜索结果，答案就在这里。', usage: { promptTokens: 150, completionTokens: 10 } },
    ]);
    const app = await createApp({ env: testEnv(dir), llm, sessionsDir: path.join(dir, 'sessions') });
    try {
      const events: Record<string, any[]> = {};
      for (const name of ['step/start', 'step/end', 'tool/call', 'tool/result', 'turn/start', 'turn/end']) {
        app.root.on(name, (...args: any[]) => {
          (events[name] ??= []).push(args);
        });
      }
      let streamed = '';
      const chunkTypes: string[] = [];
      app.root.on('agent/assistant-stream', (chunk: StreamChunk) => {
        chunkTypes.push(chunk.type);
        if (chunk.type === 'text') streamed += chunk.text;
      });

      const agent = app.createAgent({ presetId: 'minimal' });
      expect(agent.ctx.get<ToolRegistry>('tools').names()).toEqual(['web_search']);
      expect(agent.session.preset()).toBe('minimal');

      const answer = await agent.runTurn('DeepSeek V4 的价格是多少？');
      expect(answer).toBe('根据搜索结果，答案就在这里。');
      expect(streamed).toBe('根据搜索结果，答案就在这里。');
      expect(chunkTypes).toContain('reasoning');
      expect(chunkTypes).toContain('end');

      expect(events['step/start'].length).toBe(2);
      expect(events['tool/call'][0][0]).toMatchObject({ name: 'web_search', args: { query: 'DeepSeek V4 价格' } });
      const result = events['tool/result'][0][0];
      expect(result.name).toBe('web_search');
      expect(result.isError).toBe(false);
      expect(result.content).toContain('搜索「DeepSeek V4 价格」');
      expect(result.content).toContain('example.com');
      expect(events['turn/end'][0][2]).toBe('stop');

      // 请求检查：第一次带 web_search 工具；第二次回填了 tool 结果
      expect(llm.requests.length).toBe(2);
      const firstTools = llm.requests[0].tools?.map((t) => t.function.name) ?? [];
      expect(firstTools).toEqual(['web_search']);
      const firstSystem = llm.requests[0].messages[0].content ?? '';
      expect(firstSystem).toContain('cli-web-agent');
      expect(firstSystem).toContain('运行时事实');
      expect(firstSystem).toContain('web_search');
      const secondMessages = llm.requests[1].messages;
      const toolMessage = secondMessages.find((m) => m.role === 'tool');
      expect(toolMessage?.tool_call_id).toBe('call_search_1');
      expect(toolMessage?.content).toContain('example.com');
      const assistantWithCalls = secondMessages.find((m) => m.role === 'assistant' && m.tool_calls?.length);
      expect(assistantWithCalls?.tool_calls?.[0].function.name).toBe('web_search');

      // 会话日志与用量
      const types = agent.session.events.map((e) => e.type);
      expect(types[0]).toBe('agent-preset/selected');
      expect(types).toContain('tool/call');
      expect(types).toContain('tool/result');
      expect(types.filter((t) => t === 'step/start').length).toBe(2);
      expect(agent.session.usage).toMatchObject({ promptTokens: 250, completionTokens: 30, calls: 2 });
      expect(app.root.errorLog).toEqual([]);
    } finally {
      await app.close();
      removeDir(dir);
    }
  });

  it('standard preset：挂载完整工具集；guard 拦截重复搜索并返回可读拒绝理由', async () => {
    const dir = makeTempDir();
    const llm = new ScriptedLLM([
      { toolCalls: [{ id: 'c1', name: 'web_search', args: { query: '重复的查询词' } }] },
      { toolCalls: [{ id: 'c2', name: 'web_search', args: { query: '重复的查询词' } }] },
      { text: '好吧，用已有结果回答。' },
    ]);
    const app = await createApp({ env: testEnv(dir), llm, sessionsDir: path.join(dir, 'sessions') });
    try {
      const agent = app.createAgent({ presetId: 'standard' });
      expect(agent.ctx.get<ToolRegistry>('tools').names().sort()).toEqual(['calculator', 'web_fetch', 'web_search']);
      const system = agent.ctx.get<{ assemble(): string }>('systemPrompt').assemble();
      expect(system).toContain('解题方法');
      expect(system).toContain('web_search');

      const results: any[] = [];
      app.root.on('tool/result', (r: any) => results.push(r));
      const answer = await agent.runTurn('查一下这个');
      expect(answer).toBe('好吧，用已有结果回答。');
      expect(results.length).toBe(2);
      expect(results[0].isError).toBe(false);
      expect(results[1].isError).toBe(true);
      expect(results[1].content).toContain('刚搜过');
      expect(results[1].content).toContain('调用被策略拒绝');
    } finally {
      await app.close();
      removeDir(dir);
    }
  });

  it('calculator 与 web_fetch 参数校验：非法 URL 返回提示而非抛异常；计算表达式有结果', async () => {
    const dir = makeTempDir();
    const llm = new ScriptedLLM([
      {
        toolCalls: [
          { id: 'c1', name: 'calculator', args: { expression: '(1234.5 * 0.07) / 12' } },
          { id: 'c2', name: 'web_fetch', args: { url: 'not-a-url' } },
        ],
      },
      { text: '完成' },
    ]);
    const app = await createApp({ env: testEnv(dir), llm, sessionsDir: path.join(dir, 'sessions') });
    try {
      const results: any[] = [];
      app.root.on('tool/result', (r: any) => results.push(r));
      const agent = app.createAgent({ presetId: 'standard' });
      expect(await agent.runTurn('算一下')).toBe('完成');
      expect(results[0].content).toContain('7.20125');
      expect(results[1].isError).toBe(false); // 工具自己返回可读提示，不算执行异常
      expect(results[1].content).toContain('URL 不合法');
    } finally {
      await app.close();
      removeDir(dir);
    }
  });
});

describe('治理与增强插件', () => {
  it('guard：相似查询去重、额度限制与 pre-step 注入剩余额度', async () => {
    const ctx = new Context(undefined, 'host', 'root');
    await mountPlugin(ctx, guardPlugin, { maxSearch: 2, maxFetch: 1, maxSteps: 5 });
    const allow = (query: string) =>
      ctx.waterfall<any>('tools/pre-execute', { name: 'web_search', args: { query } }, () => ({ action: 'allow' }));

    expect((await allow('DeepSeek 价格')).action).toBe('allow');
    expect((await allow('deepseek 价格！')).action).toBe('deny'); // 归一化后相似
    expect((await allow('完全不同的另一个主题')).action).toBe('allow');
    const quota = await allow('第三个主题查询');
    expect(quota.action).toBe('deny');
    expect(quota.reason).toContain('额度');

    const fetchAllow = () =>
      ctx.waterfall<any>('tools/pre-execute', { name: 'web_fetch', args: { url: 'https://example.com/a' } }, () => ({ action: 'allow' }));
    expect((await fetchAllow()).action).toBe('allow');
    expect((await fetchAllow()).reason).toContain('已经抓过');
    const otherFetch = await ctx.waterfall<any>('tools/pre-execute', { name: 'web_fetch', args: { url: 'https://example.com/b' } }, () => ({ action: 'allow' }));
    expect(otherFetch.action).toBe('deny');
    expect(otherFetch.reason).toContain('抓取额度');

    const payload: any = { step: 0, maxSteps: 12, system: 'BASE' };
    const out = await ctx.waterfall<any>('agent/pre-step', payload, (p: any) => p);
    expect(out.maxSteps).toBe(5);
    expect(out.system).toContain('web_search 剩余 0 次');
    expect(out.system).toContain('web_fetch 剩余 0 次');

    // 新一轮额度重置
    ctx.emit('turn/start');
    expect((await allow('新的查询')).action).toBe('allow');
    await ctx.dispose();
  });

  it('evidence：回答中的链接与数字必须出现在本轮材料里，否则追加核查说明', async () => {
    const ctx = new Context(undefined, 'host', 'root');
    await mountPlugin(ctx, evidencePlugin, {});
    ctx.emit('turn/start');
    ctx.emit('tool/result', {
      content: '材料：DeepSeek 发布新模型，定价 100 亿元，来源 https://example.com/a 。',
    });
    const verified = await ctx.waterfall<any>(
      'answer/verify',
      { answer: '据报道定价 100 亿元（https://example.com/a），另传闻 999 亿元（https://evil.example/fake）。' },
      (p: any) => p,
    );
    expect(verified.answer).toContain('证据核查');
    expect(verified.answer).toContain('999 亿元');
    expect(verified.answer).toContain('https://evil.example/fake');
    expect(verified.evidence.ok).toBe(false);
    expect(verified.evidence.badLinks).toEqual(['https://evil.example/fake']);
    expect(verified.evidence.badNumbers).toContain('999 亿元');

    ctx.emit('turn/start');
    const clean = await ctx.waterfall<any>('answer/verify', { answer: '没有材料的回答' }, (p: any) => p);
    expect(clean.evidence).toMatchObject({ ok: true, checked: false });
    await ctx.dispose();
  });

  it('planner.analyzeQuestion 给出确定性的策略提示', () => {
    expect(analyzeQuestion('今天 DeepSeek 股价是多少？').join('\n')).toContain('web_search');
    expect(analyzeQuestion('请给出官方公告原文和细则').join('\n')).toContain('web_fetch');
    expect(analyzeQuestion('A 和 B 有什么区别？各自的价格是多少？').join('\n')).toContain('清单');
    expect(analyzeQuestion('帮我计算复利增长率和合计').join('\n')).toContain('calculator');
    expect(analyzeQuestion('你好')).toEqual([]);
  });
});
