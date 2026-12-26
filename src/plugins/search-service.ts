/** 宿主插件：搜索服务（按 profile / 环境变量装配搜索引擎）。 */
import type { Plugin } from '../core/context.js';
import type { Env } from '../env.js';
import { SearchService } from '../search/service.js';

export const searchServicePlugin: Plugin = {
  name: 'search-service',
  inject: ['env'],
  apply(ctx, config: Record<string, any> = {}) {
    const env = ctx.get<Env>('env');
    const fromEnv = env
      .get('SEARCH_PROVIDERS')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean);
    const configured = fromEnv.length > 0
      ? fromEnv
      : Array.isArray(config.providers) && config.providers.length > 0
        ? config.providers
        : ['bing_cn', 'baidu', 'duckduckgo', 'wikipedia', 'github', 'hackernews'];

    const service = new SearchService({
      env,
      providers: configured,
      deadlineMs: config.deadlineMs,
      perProviderTimeoutMs: config.perProviderTimeoutMs,
      cacheTtlMs: config.cacheTtlMs,
      cacheSize: config.cacheSize,
      maxPerDomain: config.maxPerDomain,
    });
    ctx.provide('search', service);
    ctx.emit('search/ready', service.names());
  },
};
