import { cleanQuery, fuse, rewriteQuery } from './fuse.js';
import { PROVIDER_CATALOG, createProvider } from './providers.js';
const DEFAULT_PROVIDERS = ['bing_cn', 'baidu', 'duckduckgo', 'wikipedia', 'github', 'hackernews'];
export class SearchService {
    providers = new Map();
    skipped = [];
    cache = new Map();
    deadlineMs;
    perProviderTimeoutMs;
    cacheTtlMs;
    cacheSize;
    maxPerDomain;
    constructor(opts) {
        this.deadlineMs = opts.deadlineMs ?? 9000;
        this.perProviderTimeoutMs = opts.perProviderTimeoutMs ?? 7000;
        this.cacheTtlMs = opts.cacheTtlMs ?? 5 * 60_000;
        this.cacheSize = opts.cacheSize ?? 40;
        this.maxPerDomain = opts.maxPerDomain ?? 3;
        const configured = (opts.providers && opts.providers.length > 0 ? opts.providers : DEFAULT_PROVIDERS);
        for (const item of configured) {
            const config = typeof item === 'string' ? { name: item } : { ...item };
            const name = String(config.name ?? '').trim();
            if (!name)
                continue;
            const entry = PROVIDER_CATALOG[name];
            if (!entry) {
                this.skipped.push({
                    name, label: name, weight: 0, enabled: false, preferCleaned: false,
                    reason: `未知引擎（可用：${Object.keys(PROVIDER_CATALOG).join(', ')}）`,
                });
                continue;
            }
            if (config.enabled === false) {
                this.skipped.push({
                    name, label: entry.label, weight: entry.weight, enabled: false,
                    preferCleaned: Boolean(entry.preferCleaned), requiresKey: entry.needsKey, reason: '配置中禁用',
                });
                continue;
            }
            const provider = createProvider(name, { env: opts.env, config, fetchImpl: opts.fetchImpl });
            if (!provider) {
                this.skipped.push({
                    name, label: entry.label, weight: entry.weight, enabled: false,
                    preferCleaned: Boolean(entry.preferCleaned), requiresKey: entry.needsKey,
                    reason: entry.needsKey ? `缺少 ${entry.needsKey}` : '初始化失败',
                });
                continue;
            }
            if (this.providers.has(name))
                continue;
            // 不直接改实例字段，包一层代理以保留类方法并应用配置里的权重
            const wrapped = {
                name,
                weight: Number(config.weight ?? provider.weight),
                enabled: provider.enabled,
                preferCleaned: provider.preferCleaned,
                requiresKey: provider.requiresKey,
                search: (q, options) => provider.search(q, options),
            };
            this.providers.set(name, wrapped);
        }
    }
    register(provider) {
        if (this.providers.has(provider.name))
            throw new Error(`搜索 provider ${provider.name} 重复注册`);
        this.providers.set(provider.name, provider);
        return () => {
            if (this.providers.get(provider.name) === provider)
                this.providers.delete(provider.name);
        };
    }
    names() {
        return [...this.providers.keys()].sort();
    }
    describe() {
        const enabled = [...this.providers.values()].map((provider) => ({
            name: provider.name,
            label: PROVIDER_CATALOG[provider.name]?.label ?? provider.name,
            weight: provider.weight,
            enabled: true,
            preferCleaned: Boolean(provider.preferCleaned),
            requiresKey: provider.requiresKey ?? PROVIDER_CATALOG[provider.name]?.needsKey,
        }));
        return [...enabled, ...this.skipped].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
    }
    clearCache() {
        this.cache.clear();
    }
    async search(query, opts = {}) {
        const original = String(query ?? '').trim().replace(/\s+/g, ' ');
        const topK = Math.min(Math.max(1, Math.floor(opts.topK ?? 8)), 12);
        const perProvider = Math.min(Math.max(1, Math.floor(opts.perProvider ?? 6)), 10);
        if (!original) {
            return { query: '', cleaned: '', topK, hits: [], stats: {}, elapsed: 0, rounds: 0 };
        }
        const only = opts.only && opts.only.length > 0 ? new Set(opts.only.map((name) => name.trim()).filter(Boolean)) : undefined;
        const providers = [...this.providers.values()].filter((provider) => provider.enabled && (!only || only.has(provider.name)));
        if (providers.length === 0) {
            return { query: original, cleaned: cleanQuery(original), topK, hits: [], stats: {}, elapsed: 0, rounds: 0 };
        }
        const cleaned = cleanQuery(original);
        const cacheKey = `${original.toLowerCase()}|${topK}|${[...(only ?? [])].sort().join(',')}`;
        if (!opts.fresh) {
            const cached = this.cache.get(cacheKey);
            if (cached && Date.now() - cached.at < this.cacheTtlMs) {
                return { ...cached.outcome, cached: true };
            }
        }
        const started = Date.now();
        const deadlineMs = opts.deadlineMs ?? this.deadlineMs;
        const first = await this.fanOut(providers, original, cleaned, perProvider, deadlineMs, opts.signal);
        let batches = [...first.batches];
        const stats = { ...first.stats };
        let hits = fuse(batches, topK, { maxPerDomain: this.maxPerDomain });
        let rounds = 1;
        // 首轮太惨（<3 条）就换一版短查询再扇出一次；两轮结果一起融合，而不是覆盖
        if (hits.length < Math.min(3, topK)) {
            const alt = rewriteQuery(original);
            if (alt && alt !== original) {
                const second = await this.fanOut(providers, alt, alt, perProvider, deadlineMs, opts.signal);
                batches = batches.concat(second.batches);
                for (const [name, stat] of Object.entries(second.stats))
                    stats[`${name}·2`] = stat;
                hits = fuse(batches, topK, { maxPerDomain: this.maxPerDomain });
                rounds = 2;
            }
        }
        const outcome = {
            query: original,
            cleaned,
            topK,
            hits,
            stats,
            elapsed: Date.now() - started,
            rounds,
        };
        if (this.cacheSize > 0) {
            if (this.cache.size >= this.cacheSize) {
                const oldest = this.cache.keys().next().value;
                if (oldest !== undefined)
                    this.cache.delete(oldest);
            }
            this.cache.delete(cacheKey);
            this.cache.set(cacheKey, { at: Date.now(), outcome });
        }
        return outcome;
    }
    async fanOut(providers, query, cleaned, perProvider, deadlineMs, signal) {
        const batches = [];
        const stats = {};
        const startedAll = Date.now();
        if (providers.length === 0)
            return { batches, stats };
        await new Promise((resolve) => {
            const shared = new AbortController();
            let finished = false;
            let remaining = providers.length;
            let deadlineTimer;
            let onParentAbort;
            const finish = () => {
                if (finished)
                    return;
                finished = true;
                if (deadlineTimer)
                    clearTimeout(deadlineTimer);
                if (signal && onParentAbort)
                    signal.removeEventListener('abort', onParentAbort);
                for (const provider of providers) {
                    if (!stats[provider.name]) {
                        stats[provider.name] = {
                            n: 0,
                            ms: Date.now() - startedAll,
                            error: signal?.aborted ? 'cancelled' : 'timeout',
                        };
                    }
                }
                if (!shared.signal.aborted) {
                    const error = new Error('搜索截止');
                    error.name = 'TimeoutError';
                    shared.abort(error);
                }
                resolve();
            };
            onParentAbort = () => {
                if (!shared.signal.aborted)
                    shared.abort(signal?.reason);
                finish();
            };
            if (signal) {
                if (signal.aborted) {
                    onParentAbort();
                    return;
                }
                signal.addEventListener('abort', onParentAbort, { once: true });
            }
            deadlineTimer = setTimeout(finish, Math.max(1, deadlineMs));
            deadlineTimer.unref?.();
            for (const provider of providers) {
                const started = Date.now();
                const q = provider.preferCleaned ? cleaned : query;
                const local = new AbortController();
                const onShared = () => {
                    if (!local.signal.aborted)
                        local.abort(shared.signal.reason);
                };
                shared.signal.addEventListener('abort', onShared, { once: true });
                const timer = setTimeout(() => {
                    const error = new Error('timeout');
                    error.name = 'TimeoutError';
                    local.abort(error);
                }, this.perProviderTimeoutMs);
                timer.unref?.();
                void (async () => {
                    try {
                        const hits = await provider.search(q, { limit: perProvider, signal: local.signal });
                        if (finished)
                            return;
                        const list = Array.isArray(hits) ? hits : [];
                        batches.push({ engine: provider.name, weight: provider.weight, hits: list });
                        stats[provider.name] = { n: list.length, ms: Date.now() - started, error: null };
                    }
                    catch (error) {
                        if (finished)
                            return;
                        let message;
                        if (local.signal.aborted) {
                            const reason = local.signal.reason;
                            if (signal?.aborted)
                                message = 'cancelled';
                            else if (reason?.name === 'TimeoutError' && reason?.message === 'timeout')
                                message = 'timeout';
                            else
                                message = reason instanceof Error ? reason.message.slice(0, 160) : 'timeout';
                        }
                        else {
                            message = (error instanceof Error ? error.message : String(error)).slice(0, 180);
                        }
                        stats[provider.name] = { n: 0, ms: Date.now() - started, error: message };
                    }
                    finally {
                        clearTimeout(timer);
                        shared.signal.removeEventListener('abort', onShared);
                        remaining--;
                        if (remaining === 0)
                            finish();
                    }
                })();
            }
        });
        return { batches, stats };
    }
}
//# sourceMappingURL=service.js.map