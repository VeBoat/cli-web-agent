/**
 * search/service.ts —— 搜索能力 seam（Service Definition + 扇出/融合/缓存）。
 *
 *   Provider        —— 具体引擎（providers.ts 里的 Bing/百度/DDG/Tavily...）
 *   SearchService   —— 注册表 + 并发扇出 + 截止时间 + 加权 RRF + 二轮改写 + 缓存
 *   Consumer        —— tool-web-search 的 web_search 工具，只认 ctx.search，不认具体引擎
 *
 * 换引擎 = profile 里加一行；调权重 = 改权重；工具代码一行不用动。
 */
import type { Env } from '../env.js';
import { cleanQuery, fuse, rewriteQuery } from './fuse.js';
import { PROVIDER_CATALOG, createProvider } from './providers.js';
import type { ProviderStat, SearchBatch, SearchOutcome, SearchProvider } from './types.js';

export interface ProviderConfigItem {
  name: string;
  weight?: number;
  enabled?: boolean;
  api_key?: string;
  instance?: string;
  lang?: string;
  token?: string;
  [key: string]: any;
}

export interface SearchServiceOptions {
  env: Env;
  providers: Array<string | ProviderConfigItem>;
  deadlineMs?: number;
  perProviderTimeoutMs?: number;
  cacheTtlMs?: number;
  cacheSize?: number;
  maxPerDomain?: number;
  fetchImpl?: typeof fetch;
}

export interface SearchOptions {
  topK?: number;
  perProvider?: number;
  only?: string[];
  fresh?: boolean;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface ProviderDescription {
  name: string;
  label: string;
  weight: number;
  enabled: boolean;
  preferCleaned: boolean;
  requiresKey?: string;
  reason?: string;
}

const DEFAULT_PROVIDERS: string[] = ['bing_cn', 'baidu', 'duckduckgo', 'wikipedia', 'github', 'hackernews'];

export class SearchService {
  private readonly providers = new Map<string, SearchProvider>();
  private readonly skipped: ProviderDescription[] = [];
  private readonly cache = new Map<string, { at: number; outcome: SearchOutcome }>();
  private readonly deadlineMs: number;
  private readonly perProviderTimeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly cacheSize: number;
  private readonly maxPerDomain: number;

  constructor(opts: SearchServiceOptions) {
    this.deadlineMs = opts.deadlineMs ?? 9000;
    this.perProviderTimeoutMs = opts.perProviderTimeoutMs ?? 7000;
    this.cacheTtlMs = opts.cacheTtlMs ?? 5 * 60_000;
    this.cacheSize = opts.cacheSize ?? 40;
    this.maxPerDomain = opts.maxPerDomain ?? 3;

    const configured = (opts.providers && opts.providers.length > 0 ? opts.providers : DEFAULT_PROVIDERS);
    for (const item of configured) {
      const config: ProviderConfigItem = typeof item === 'string' ? { name: item } : { ...item };
      const name = String(config.name ?? '').trim();
      if (!name) continue;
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
      if (this.providers.has(name)) continue;
      // 不直接改实例字段，包一层代理以保留类方法并应用配置里的权重
      const wrapped: SearchProvider = {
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

  register(provider: SearchProvider): () => void {
    if (this.providers.has(provider.name)) throw new Error(`搜索 provider ${provider.name} 重复注册`);
    this.providers.set(provider.name, provider);
    return () => {
      if (this.providers.get(provider.name) === provider) this.providers.delete(provider.name);
    };
  }

  names(): string[] {
    return [...this.providers.keys()].sort();
  }

  describe(): ProviderDescription[] {
    const enabled: ProviderDescription[] = [...this.providers.values()].map((provider) => ({
      name: provider.name,
      label: PROVIDER_CATALOG[provider.name]?.label ?? provider.name,
      weight: provider.weight,
      enabled: true,
      preferCleaned: Boolean(provider.preferCleaned),
      requiresKey: provider.requiresKey ?? PROVIDER_CATALOG[provider.name]?.needsKey,
    }));
    return [...enabled, ...this.skipped].sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.name.localeCompare(b.name));
  }

  clearCache(): void {
    this.cache.clear();
  }

  async search(query: string, opts: SearchOptions = {}): Promise<SearchOutcome> {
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
    let batches: SearchBatch[] = [...first.batches];
    const stats: Record<string, ProviderStat> = { ...first.stats };
    let hits = fuse(batches, topK, { maxPerDomain: this.maxPerDomain });
    let rounds = 1;

    // 首轮太惨（<3 条）就换一版短查询再扇出一次；两轮结果一起融合，而不是覆盖
    if (hits.length < Math.min(3, topK)) {
      const alt = rewriteQuery(original);
      if (alt && alt !== original) {
        const second = await this.fanOut(providers, alt, alt, perProvider, deadlineMs, opts.signal);
        batches = batches.concat(second.batches);
        for (const [name, stat] of Object.entries(second.stats)) stats[`${name}·2`] = stat;
        hits = fuse(batches, topK, { maxPerDomain: this.maxPerDomain });
        rounds = 2;
      }
    }

    const outcome: SearchOutcome = {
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
        if (oldest !== undefined) this.cache.delete(oldest);
      }
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, { at: Date.now(), outcome });
    }
    return outcome;
  }

  private async fanOut(
    providers: SearchProvider[],
    query: string,
    cleaned: string,
    perProvider: number,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<{ batches: SearchBatch[]; stats: Record<string, ProviderStat> }> {
    const batches: SearchBatch[] = [];
    const stats: Record<string, ProviderStat> = {};
    const startedAll = Date.now();
    if (providers.length === 0) return { batches, stats };

    await new Promise<void>((resolve) => {
      const shared = new AbortController();
      let finished = false;
      let remaining = providers.length;
      let deadlineTimer: NodeJS.Timeout | undefined;
      let onParentAbort: (() => void) | undefined;

      const finish = () => {
        if (finished) return;
        finished = true;
        if (deadlineTimer) clearTimeout(deadlineTimer);
        if (signal && onParentAbort) signal.removeEventListener('abort', onParentAbort);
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
        if (!shared.signal.aborted) shared.abort(signal?.reason);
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
          if (!local.signal.aborted) local.abort(shared.signal.reason);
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
            if (finished) return;
            const list = Array.isArray(hits) ? hits : [];
            batches.push({ engine: provider.name, weight: provider.weight, hits: list });
            stats[provider.name] = { n: list.length, ms: Date.now() - started, error: null };
          } catch (error) {
            if (finished) return;
            let message: string;
            if (local.signal.aborted) {
              const reason = local.signal.reason as { name?: string; message?: string } | undefined;
              if (signal?.aborted) message = 'cancelled';
              else if (reason?.name === 'TimeoutError' && reason?.message === 'timeout') message = 'timeout';
              else message = reason instanceof Error ? reason.message.slice(0, 160) : 'timeout';
            } else {
              message = (error instanceof Error ? error.message : String(error)).slice(0, 180);
            }
            stats[provider.name] = { n: 0, ms: Date.now() - started, error: message };
          } finally {
            clearTimeout(timer);
            shared.signal.removeEventListener('abort', onShared);
            remaining--;
            if (remaining === 0) finish();
          }
        })();
      }
    });

    return { batches, stats };
  }
}
