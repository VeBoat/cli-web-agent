/** 宿主插件：共享网页抓取器（带缓存、SSRF 防护与降级通道）。 */
import type { Plugin } from '../core/context.js';
import type { Env } from '../env.js';
import { Fetcher } from '../web/fetcher.js';

export const webFetcherPlugin: Plugin = {
  name: 'web-fetcher',
  inject: ['env'],
  apply(ctx, config: Record<string, any> = {}) {
    const env = ctx.get<Env>('env');
    const fetcher = new Fetcher({
      timeoutMs: Number(config.timeoutMs ?? 12_000),
      cacheSize: Number(config.cacheSize ?? 48),
      cacheTtlMs: Number(config.cacheTtlMs ?? 10 * 60_000),
      jinaFallback: config.jinaFallback !== false,
      firecrawlApiKey: String(config.firecrawlApiKey || env.get('FIRECRAWL_API_KEY', '')),
    });
    ctx.provide('fetcher', fetcher);
  },
};
