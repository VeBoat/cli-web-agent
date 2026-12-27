import { describe, expect, it } from 'vitest';

import { LLMError, OpenAICompatAdapter, parseDsml, type StreamChunk } from '../src/core/llm.js';
import { Env } from '../src/env.js';
import { cleanQuery, fuse, normalizeUrl, rewriteQuery, unwrapRedirectUrl } from '../src/search/fuse.js';
import { SearchService } from '../src/search/service.js';
import type { SearchProvider, SearchResult } from '../src/search/types.js';
import { evaluateExpression, formatNumber } from '../src/utils/calc.js';
import { sseFromDeltas } from './helpers.js';

// ───────────────────────────── LLM 适配器 ─────────────────────────────

describe('OpenAICompatAdapter：SSE 解析与重试', () => {
  it('把文本、reasoning_content、流式 tool_calls 参数与 usage 聚合成统一词汇', async () => {
    const sse = [
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: '先想一想' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '结论：' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '可以搜索' } }] })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{"que' } }] } }] })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: 'ry":"x"}' } }] } }] })}`,
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 12, completion_tokens: 7 } })}`,
      'data: [DONE]',
      '',
    ].join('\n');

    let called = 0;
    let requestBody: any;
    const fetchImpl = (async (_url: any, init: any) => {
      called++;
      requestBody = JSON.parse(init.body);
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch;

    const adapter = new OpenAICompatAdapter({ baseUrl: 'https://example.test/v1/', apiKey: 'k', model: 'm', fetchImpl });
    const chunks: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      model: 'm',
      messages: [{ role: 'user', content: '你好' }],
      tools: [{ type: 'function', function: { name: 'web_search', description: 'd', parameters: { type: 'object', properties: {} } } }],
    })) {
      chunks.push(chunk);
    }
    expect(called).toBe(1);
    expect(requestBody.model).toBe('m');
    expect(requestBody.stream).toBe(true);
    expect(requestBody.stream_options).toEqual({ include_usage: true });
    expect(requestBody.tools).toHaveLength(1);
    expect(requestBody.tool_choice).toBe('auto');

    const kinds = chunks.map((c) => c.type);
    expect(kinds.filter((k) => k === 'reasoning')).toEqual(['reasoning']);
    expect(chunks.filter((c) => c.type === 'text').map((c: any) => c.text).join('')).toBe('结论：可以搜索');
    const toolChunks = chunks.filter((c) => c.type === 'tool_call') as any[];
    expect(toolChunks[0]).toMatchObject({ index: 0, id: 'call_1', name: 'web_search' });
    expect(toolChunks.map((c) => c.args ?? '').join('')).toBe('{"query":"x"}');
    expect(chunks.find((c) => c.type === 'usage')).toMatchObject({ promptTokens: 12, completionTokens: 7 });
    expect(chunks.at(-1)).toMatchObject({ type: 'finish', reason: 'tool_calls' });
  });

  it('工具调用被写成 DSML 文本时自动还原为 tool_call chunk', async () => {
    const dsml = '<||DSML|| invoke name="web_search"><||DSML|| parameter name="query" string="true">DeepSeek 价格</||DSML|| parameter><||DSML|| parameter name="top_k" string="false">5</||DSML|| parameter></||DSML|| invoke>';
    const sse = sseFromDeltas([{ content: '我查一下' }, { content: dsml }]);
    const fetchImpl = (async () => new Response(sse, { status: 200 })) as typeof fetch;
    const adapter = new OpenAICompatAdapter({ baseUrl: 'https://example.test', apiKey: 'k', model: 'm', fetchImpl });
    const chunks: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      model: 'm',
      messages: [{ role: 'user', content: 'q' }],
      tools: [{ type: 'function', function: { name: 'web_search', description: 'd', parameters: { type: 'object', properties: {} } } }],
    })) {
      chunks.push(chunk);
    }
    const text = chunks.filter((c) => c.type === 'text').map((c: any) => c.text).join('');
    expect(text).toBe('我查一下');
    const tool = chunks.find((c) => c.type === 'tool_call') as any;
    expect(tool.name).toBe('web_search');
    expect(JSON.parse(tool.args)).toEqual({ query: 'DeepSeek 价格', top_k: 5 });
    // 没有工具时不做 DSML 识别，文本原样输出
  });

  it('parseDsml 直接解析多参数与类型转换', () => {
    const calls = parseDsml('<|DSML|invoke name="calc"><|DSML|parameter name="n" string="false">42<|DSML|parameter name="ok" string="true">true</|DSML|invoke>');
    expect(calls).toEqual([{ name: 'calc', args: { n: 42, ok: true } }]);
    expect(parseDsml('普通文本')).toEqual([]);
  });

  it('429 等可重试错误指数退避后成功；缺少 key 抛 LLMError；4xx 不重试', async () => {
    const okJson = JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 2 } });
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      if (calls === 1) return new Response('rate limited', { status: 429 });
      return new Response(okJson, { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const adapter = new OpenAICompatAdapter({ baseUrl: 'https://example.test', apiKey: 'k', model: 'm', timeoutMs: 5000, maxRetries: 1, fetchImpl });
    const result = await adapter.complete([{ role: 'user', content: 'hi' }]);
    expect(calls).toBe(2);
    expect(result.text).toBe('ok');
    expect(result.usage).toEqual({ promptTokens: 1, completionTokens: 2 });

    const noKey = new OpenAICompatAdapter({ baseUrl: 'https://example.test', apiKey: '', model: 'm', fetchImpl });
    await expect(noKey.complete([{ role: 'user', content: 'hi' }])).rejects.toThrow(LLMError);

    let badCalls = 0;
    const badFetch = (async () => {
      badCalls++;
      return new Response('bad request', { status: 400 });
    }) as typeof fetch;
    const bad = new OpenAICompatAdapter({ baseUrl: 'https://example.test', apiKey: 'k', model: 'm', maxRetries: 2, fetchImpl: badFetch });
    await expect(bad.complete([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({ status: 400, retryable: false });
    expect(badCalls).toBe(1);
  });

  it('complete 返回 finishReason 与用量，供空回复/超时诊断使用', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({
      choices: [{ message: { content: '' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 120, completion_tokens: 24000 },
    }), { status: 200 })) as typeof fetch;
    const adapter = new OpenAICompatAdapter({ baseUrl: 'https://example.test', apiKey: 'k', model: 'm', fetchImpl });
    const result = await adapter.complete([{ role: 'user', content: 'hi' }], { maxTokens: 24000 });
    expect(result.text).toBe('');
    expect(result.finishReason).toBe('length');
    expect(result.usage).toEqual({ promptTokens: 120, completionTokens: 24000 });
  });

  it('listModels 读取 /models 并返回模型 id', async () => {
    const fetchImpl = (async (url: any) => {
      expect(String(url)).toBe('https://example.test/v1/models');
      return new Response(JSON.stringify({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }] }), { status: 200 });
    }) as typeof fetch;
    const adapter = new OpenAICompatAdapter({ baseUrl: 'https://example.test/v1/chat/completions', apiKey: 'k', model: 'm', fetchImpl });
    expect(await adapter.listModels()).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  });
});

// ───────────────────────────── 搜索融合 ─────────────────────────────

describe('URL 归一化与查询改写', () => {
  it('去掉跟踪参数、www、hash 与尾斜杠，并排序 query', () => {
    expect(normalizeUrl('https://www.Example.com/path/?utm_source=x&b=2&a=1#hash')).toBe('example.com/path?a=1&b=2');
    expect(normalizeUrl('http://example.com/')).toBe('example.com/');
    expect(normalizeUrl('ftp://example.com/x')).toBe('');
    expect(normalizeUrl('not a url')).toBe('');
  });

  it('解开百度 / 搜狗 / DuckDuckGo / Bing 跳转链接', () => {
    const target = 'https%3A%2F%2Fexample.com%2Fa';
    expect(unwrapRedirectUrl(`https://www.baidu.com/link?url=${target}`)).toBe('https://example.com/a');
    expect(unwrapRedirectUrl(`https://www.sogou.com/link?url=${target}`)).toBe('https://example.com/a');
    expect(normalizeUrl(`https://duckduckgo.com/l/?uddg=${encodeURIComponent('https://example.com/x?utm_source=ddg')}`)).toBe('example.com/x');
    const bingTarget = `a1${Buffer.from('https://example.com/page').toString('base64').replace(/=+$/, '')}`;
    expect(normalizeUrl(`https://www.bing.com/ck/a?!&&p=abc&u=${bingTarget}&ntb=1`)).toBe('example.com/page');
  });

  it('cleanQuery / rewriteQuery 抽掉引号、疑问词与停用词', () => {
    expect(cleanQuery('「DeepSeek」是什么梗')).toBe('DeepSeek');
    expect(rewriteQuery('DeepSeek V4 的价格是什么？')).toBe('DeepSeek V4 价格');
    expect(rewriteQuery('   ')).toBe('');
  });
});

function hit(url: string, title = 't', snippet = 's'): SearchResult {
  return { title, url, snippet, engine: 'x', rank: 1, score: 0 };
}

describe('fuse：加权 RRF 与域名多样性', () => {
  it('同一 URL 跨引擎合并，多引擎命中排在单引擎之前，同域最多 maxPerDomain 条', () => {
    const batches = [
      { engine: 'a', weight: 1.2, hits: [hit('https://www.a.com/x?utm_source=1', 'AX'), hit('https://a.com/y', 'AY')] },
      { engine: 'b', weight: 1.0, hits: [hit('https://a.com/x/', 'AX2'), hit('https://b.com/z', 'BZ')] },
      { engine: 'c', weight: 1.0, hits: [hit('https://a.com/w', 'AW'), hit('https://c.com/q', 'CQ')] },
    ];
    const fused = fuse(batches, 2, { maxPerDomain: 2 });
    const ax = fused.find((r) => r.url === 'https://www.a.com/x?utm_source=1') ?? fused.find((r) => r.url.includes('/x'));
    const allX = fuse(batches, 10, { maxPerDomain: 2 }).filter((r) => r.url.replace(/^https?:\/\/(www\.)?/, '').startsWith('a.com/x'));
    expect(allX).toHaveLength(1);
    expect(allX[0].engines?.slice().sort()).toEqual(['a', 'b']);
    expect(fused[0].url).toContain('/x');
    expect(fused.map((r) => r.url)).toEqual(['https://www.a.com/x?utm_source=1', 'https://a.com/y']);
    expect(ax).toBeTruthy();

    // maxPerDomain=1：先取每个域名各一条，再在名额没满时用溢出的结果补足
    const strict = fuse(batches, 5, { maxPerDomain: 1 });
    expect(strict.slice(0, 3).map((r) => r.url)).toEqual([
      'https://www.a.com/x?utm_source=1',
      'https://b.com/z',
      'https://c.com/q',
    ]);
    expect(strict).toHaveLength(5);
  });
});

function stubProvider(name: string, weight: number, impl: SearchProvider['search'], extra: Partial<SearchProvider> = {}): SearchProvider {
  return { name, weight, enabled: true, search: impl, ...extra };
}

describe('SearchService：扇出、超时隔离、二轮改写与缓存', () => {
  it('并发扇出 + 融合 + 缓存命中不重复请求', async () => {
    let alphaCalls = 0;
    let betaCalls = 0;
    const service = new SearchService({ env: new Env({}), providers: ['mock'] });
    service.register(
      stubProvider('alpha', 1.2, async () => {
        alphaCalls++;
        await new Promise((r) => setTimeout(r, 10));
        return [hit('https://www.example.com/1?utm_campaign=x', 'One', 'first snip'), hit('https://example.com/2', 'Two')];
      }),
    );
    service.register(
      stubProvider('beta', 1.0, async () => {
        betaCalls++;
        return [hit('https://example.com/1', 'One B'), hit('https://other.org/3', 'Three')];
      }),
    );

    const outcome = await service.search('测试查询', { topK: 5, only: ['alpha', 'beta'] });
    expect(alphaCalls).toBe(1);
    expect(betaCalls).toBe(1);
    expect(outcome.stats.alpha).toMatchObject({ n: 2 });
    expect(outcome.stats.beta).toMatchObject({ n: 2 });
    expect(outcome.stats.alpha.ms).toBeGreaterThanOrEqual(0);
    expect(outcome.hits.length).toBe(3);
    const first = outcome.hits[0];
    expect(first.url).toBe('https://example.com/1');
    expect(first.engines?.sort()).toEqual(['alpha', 'beta']);
    expect(outcome.cached).toBeUndefined();

    const cached = await service.search('测试查询', { topK: 5, only: ['alpha', 'beta'] });
    expect(cached.cached).toBe(true);
    expect(alphaCalls).toBe(1);

    const fresh = await service.search('测试查询', { topK: 5, only: ['alpha', 'beta'], fresh: true });
    expect(fresh.cached).toBeUndefined();
    expect(alphaCalls).toBe(2);
  });

  it('单个引擎超时不影响其它引擎；全局 deadline 截断慢引擎', async () => {
    const service = new SearchService({
      env: new Env({}),
      providers: ['mock'],
      deadlineMs: 300,
      perProviderTimeoutMs: 80,
    });
    service.register(
      stubProvider('fast', 1, async () => {
        await new Promise((r) => setTimeout(r, 10));
        return [hit('https://fast.example/1', 'Fast')];
      }),
    );
    service.register(
      stubProvider('slow', 1, async (_q, opts) => {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 3000);
          opts.signal?.addEventListener('abort', () => {
            clearTimeout(timer);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
        return [];
      }),
    );
    service.register(
      stubProvider('boom', 1, async () => {
        throw new Error('boom happened');
      }),
    );

    const started = Date.now();
    const outcome = await service.search('q-slow', { topK: 3, only: ['fast', 'slow', 'boom'] });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(outcome.stats.fast.n).toBe(1);
    expect(outcome.stats.slow.error).toBe('timeout');
    expect(outcome.stats.boom.error).toContain('boom happened');
    expect(outcome.hits.map((h) => h.url)).toEqual(['https://fast.example/1']);
  });

  it('首轮结果太少时用改写后的查询补一轮（stats 标记 ·2）', async () => {
    const queries: string[] = [];
    const service = new SearchService({ env: new Env({}), providers: ['mock'] });
    service.register(
      stubProvider('alpha', 1, async (query) => {
        queries.push(query);
        if (query.includes('什么')) return [];
        return [hit('https://rewritten.example/1', 'Rewritten')];
      }),
    );
    const outcome = await service.search('DeepSeek V4 的价格是什么？', { topK: 5, only: ['alpha'] });
    expect(queries.length).toBe(2);
    expect(queries[1]).toBe('DeepSeek V4 价格');
    expect(outcome.rounds).toBe(2);
    expect(outcome.hits).toHaveLength(1);
    expect(outcome.stats['alpha·2']).toMatchObject({ n: 1 });
  });

  it('未知引擎与缺少 key 的引擎进入 skipped，不参与扇出', async () => {
    const service = new SearchService({ env: new Env({}), providers: ['no_such_engine', 'tavily', 'mock'] });
    const desc = service.describe();
    expect(desc.find((d) => d.name === 'no_such_engine')?.enabled).toBe(false);
    expect(desc.find((d) => d.name === 'tavily')?.reason).toContain('TAVILY_API_KEY');
    expect(service.names()).toEqual(['mock']);
  });
});

// ───────────────────────────── 计算器 ─────────────────────────────

describe('安全算术求值器', () => {
  it('支持四则运算、括号、幂、函数、常量与全角符号', () => {
    expect(evaluateExpression('1 + 2 * 3')).toBe(7);
    expect(evaluateExpression('(1234.5 * 0.07) / 12')).toBeCloseTo(7.20125, 10);
    expect(evaluateExpression('2 ^ 3 ^ 2')).toBe(512);
    expect(evaluateExpression('sqrt(16) + abs(-3) - 1')).toBe(6);
    expect(evaluateExpression('round(3.14159, 2)')).toBe(3.14);
    expect(evaluateExpression('log(100, 10)')).toBeCloseTo(2, 10);
    expect(evaluateExpression('max(1, 5, 3) + min(2, 4)')).toBe(7);
    expect(evaluateExpression('10 % 3')).toBe(1);
    expect(evaluateExpression('（1＋2）×3÷9')).toBeCloseTo(1, 10);
    expect(evaluateExpression('−5 + 2')).toBe(-3);
    expect(evaluateExpression('1,234 + 1')).toBe(1235);
    expect(evaluateExpression('-2 ^ 2')).toBe(-4);
  });

  it('非法表达式抛出可读错误', () => {
    expect(() => evaluateExpression('')).toThrow('表达式为空');
    expect(() => evaluateExpression('1 / 0')).toThrow('除数不能为 0');
    expect(() => evaluateExpression('1 / (2 - 2)')).toThrow('除数不能为 0');
    expect(() => evaluateExpression('foo + 1')).toThrow('未知标识符');
    expect(() => evaluateExpression('1 +')).toThrow();
    expect(() => evaluateExpression('(1 + 2')).toThrow('缺少右括号');
    expect(() => evaluateExpression('1 + 2)')).toThrow();
    expect(() => evaluateExpression('1 & 2')).toThrow('不支持的字符');
    expect(() => evaluateExpression('nope(1)')).toThrow('不支持的函数');
  });

  it('formatNumber 去掉浮点噪声', () => {
    expect(formatNumber(7.20125)).toBe('7.20125');
    expect(formatNumber(0.1 + 0.2)).toBe('0.3');
    expect(formatNumber(42)).toBe('42');
  });
});
