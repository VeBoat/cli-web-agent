import { Fetcher } from '../web/fetcher.js';
export const webFetcherPlugin = {
    name: 'web-fetcher',
    inject: ['env'],
    apply(ctx, config = {}) {
        const env = ctx.get('env');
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
//# sourceMappingURL=web-fetcher.js.map