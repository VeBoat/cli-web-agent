/**
 * 预设插件：tools-web —— 把搜索服务、抓取器、计算器暴露成模型可调用的工具。
 *
 * 三个插件分开导出，preset 的 YAML 可以单独挑选：
 *   - tool-web-search（inject: tools + search）
 *   - tool-web-fetch （inject: tools + fetcher）
 *   - tool-calculator （inject: tools）
 * 工具只依赖服务名，不关心背后是 Bing 还是 Baidu、是直连还是 Jina。
 */
import type { Plugin } from '../core/context.js';
import type { ToolRegistry } from '../core/tools.js';
import type { SearchService } from '../search/service.js';
import type { SearchOutcome } from '../search/types.js';
import { evaluateExpression, formatNumber } from '../utils/calc.js';
import { shortText } from '../utils/text.js';
import type { Fetcher, FetchResult } from '../web/fetcher.js';

function formatStats(outcome: SearchOutcome): string {
  const parts: string[] = [];
  for (const [name, stat] of Object.entries(outcome.stats)) {
    if (stat.skipped) {
      parts.push(`${name} 跳过`);
    } else if (stat.error) {
      parts.push(`${name} ${stat.error === 'timeout' ? '超时' : `失败(${stat.error})`}`);
    } else {
      parts.push(`${name} ${stat.n}条 ${stat.ms}ms`);
    }
  }
  return parts.join('；');
}

function formatElapsed(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '?';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
}

export function formatSearchOutcome(outcome: SearchOutcome): string {
  const header: string[] = [`搜索「${outcome.query}」`];
  if (outcome.cleaned && outcome.cleaned !== outcome.query) header.push(`重写为「${outcome.cleaned}」`);
  header.push(`共 ${outcome.hits.length} 条，用时 ${formatElapsed(outcome.elapsed)}${outcome.rounds > 1 ? '，已做二轮补充' : ''}${outcome.cached ? '（缓存）' : ''}`);
  const lines: string[] = [header.join('，')];
  const statsLine = formatStats(outcome);
  if (statsLine) lines.push(`引擎：${statsLine}`);

  if (outcome.hits.length === 0) {
    lines.push('没有搜到结果。可以换更短的关键词、去掉引号或换英文实体名再试一次；也可以直接基于常识作答并说明没有查到。');
    return lines.join('\n');
  }

  lines.push('');
  outcome.hits.forEach((hit, index) => {
    const engines = hit.engines && hit.engines.length > 1 ? ` [${hit.engines.join('+')}]` : '';
    lines.push(`${index + 1}. ${hit.title || '（无标题）'}${engines}`);
    lines.push(`   ${hit.url}`);
    const snippet = (hit.snippet || '').replace(/\s+/g, ' ').trim();
    if (snippet) lines.push(`   ${snippet.length > 300 ? `${snippet.slice(0, 300)}…` : snippet}`);
    if (hit.publishedAt) lines.push(`   时间：${hit.publishedAt}`);
  });
  lines.push('');
  lines.push('提示：摘要不足以确认事实时，挑最相关的 2~4 条用 web_fetch 读取正文；信息已经足够就直接作答，不要重复搜索。');
  return lines.join('\n');
}

export function formatFetchResult(result: FetchResult, maxChars: number): string {
  const lines: string[] = [];
  lines.push(`来源：${result.finalUrl}${result.finalUrl !== result.url ? `（原始链接 ${result.url}）` : ''}`);
  if (result.title) lines.push(`标题：${result.title}`);
  const meta: string[] = [`通道 ${result.source}`];
  if (result.contentType) meta.push(result.contentType.split(';')[0]);
  if (result.meta?.publishedAt) meta.push(`发布时间 ${result.meta.publishedAt}`);
  if (result.meta?.siteName) meta.push(`站点 ${result.meta.siteName}`);
  lines.push(`信息：${meta.join('，')}`);
  const text = String(result.text ?? '').trim();
  lines.push('');
  lines.push('正文：');
  if (text.length <= maxChars) {
    lines.push(text);
  } else {
    lines.push(`${text.slice(0, maxChars)}\n…（正文共 ${text.length} 字，已截断到前 ${maxChars} 字）`);
  }
  return lines.join('\n');
}

export const toolWebSearchPlugin: Plugin = {
  name: 'tool-web-search',
  inject: ['tools', 'search'],
  apply(ctx, config: Record<string, any> = {}) {
    const tools = ctx.get<ToolRegistry>('tools');
    const search = ctx.get<SearchService>('search');
    const defaultTopK = Math.min(12, Math.max(1, Number(config.topK ?? 8)));
    const defaultFresh = Boolean(config.fresh);

    ctx.effect(() =>
      tools.register({
        name: 'web_search',
        description:
          '联网搜索：并发查询 Bing / 百度 / DuckDuckGo / 维基百科 / GitHub / Hacker News 等多个引擎，按相关度融合去重，返回标题、URL 和摘要。' +
          '适合查询新闻、实时数据、价格、版本、人物动态、事实核查等。query 用简洁的实体词（主体 + 属性/时间），一次可以发多个不同角度的查询。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '搜索关键词，尽量用实体词而不是整句问句' },
            top_k: { type: 'integer', description: `返回条数，1~12，默认 ${defaultTopK}` },
            only: { type: 'string', description: '只用指定引擎，逗号分隔，如 "bing_cn,baidu"（一般不用填）' },
            fresh: { type: 'boolean', description: '跳过缓存重新搜索' },
          },
          required: ['query'],
        },
        timeoutMs: 30_000,
        execute: async (args, runtime) => {
          const query = String(args.query ?? '').trim();
          if (!query) return '搜索词为空，请提供 query。';
          const topK = Math.min(12, Math.max(1, Number(args.top_k ?? defaultTopK)));
          const only = typeof args.only === 'string' && args.only.trim()
            ? args.only.split(/[,，]/).map((item: string) => item.trim()).filter(Boolean)
            : undefined;
          const fresh = args.fresh === true || defaultFresh;
          const outcome = await search.search(query, { topK, only, fresh, signal: runtime.signal });
          return formatSearchOutcome(outcome);
        },
      }),
    );
  },
};

export const toolWebFetchPlugin: Plugin = {
  name: 'tool-web-fetch',
  inject: ['tools', 'fetcher'],
  apply(ctx, config: Record<string, any> = {}) {
    const tools = ctx.get<ToolRegistry>('tools');
    const fetcher = ctx.get<Fetcher>('fetcher');
    const defaultMaxChars = Math.max(1_000, Math.min(30_000, Number(config.maxChars ?? 6_000)));

    ctx.effect(() =>
      tools.register({
        name: 'web_fetch',
        description:
          '抓取一个网页并提取正文（支持 HTML 正文抽取、JSON 展平、PDF 文字提取，自动处理 GBK 等编码）。' +
          '当搜索摘要不足以确认事实、需要读原文细节时使用；同一 URL 不要重复抓取；抓取失败可以换一个来源。',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: '要抓取的完整 URL（http/https）' },
            max_chars: { type: 'integer', description: `返回正文的最大字数，默认 ${defaultMaxChars}` },
          },
          required: ['url'],
        },
        timeoutMs: 45_000,
        execute: async (args, runtime) => {
          const url = String(args.url ?? '').trim();
          if (!/^https?:\/\//i.test(url)) {
            return `URL 不合法：${shortText(url)}（需要以 http:// 或 https:// 开头）`;
          }
          const maxChars = Math.max(500, Math.min(30_000, Number(args.max_chars ?? defaultMaxChars)));
          const result = await fetcher.get(url, { signal: runtime.signal });
          if (result.error) {
            const hint = /SSRF|内网|私有|localhost/i.test(result.error)
              ? '（出于安全考虑，不抓取本机或内网地址）'
              : '。可以换一条搜索结果再试。';
            return `抓取失败：${result.error}${hint}`;
          }
          return formatFetchResult(result, maxChars);
        },
      }),
    );
  },
};

export const toolCalculatorPlugin: Plugin = {
  name: 'tool-calculator',
  inject: ['tools'],
  apply(ctx, _config: Record<string, any> = {}) {
    const tools = ctx.get<ToolRegistry>('tools');
    ctx.effect(() =>
      tools.register({
        name: 'calculator',
        description:
          '安全计算算术表达式（不使用 eval）。支持 + - * / % ^、括号，函数 sqrt/abs/round/floor/ceil/ln/log/log2/log10/exp/sin/cos/tan/min/max/pow，常量 pi/e。复杂或大数运算时使用。',
        parameters: {
          type: 'object',
          properties: {
            expression: { type: 'string', description: '算术表达式，例如 "(1234.5 * 0.07) / 12" 或 "sqrt(2)*100"' },
          },
          required: ['expression'],
        },
        timeoutMs: 5_000,
        execute: (args) => {
          const expression = String(args.expression ?? '').trim();
          if (!expression) return '表达式为空。';
          try {
            const value = evaluateExpression(expression);
            return `${expression} = ${formatNumber(value)}`;
          } catch (error) {
            return `无法计算：${error instanceof Error ? error.message : String(error)}`;
          }
        },
      }),
    );
  },
};
