/**
 * search/providers.ts —— 搜索后端目录（Service Provider 实现）。
 *
 * 免 key：bing_cn / bing_intl（RSS 优先，HTML 兜底）、baidu、duckduckgo、wikipedia、
 *         github、hackernews、bilibili、sogou、mock（离线演示/测试）
 * 需 key：tavily、brave、firecrawl、searxng（实例地址）
 *
 * 每个 provider 只负责「查一次、返回 SearchResult[]」；增删引擎/调权重只改 profile 或 .env。
 */
import * as cheerio from 'cheerio';

import type { Env } from '../env.js';
import { DEFAULT_HEADERS, decodeEntities, requestText, stripTags, unescapeCdata } from '../utils/http.js';
import { unwrapRedirectUrl } from './fuse.js';
import { clearCoolDown, coolDown, coolingDown, looksBlocked, pace } from './guard.js';
import type { SearchProvider, SearchResult } from './types.js';

export interface CreateProviderOptions {
  env: Env;
  config?: Record<string, any>;
  fetchImpl?: typeof fetch;
}

export interface ProviderCatalogEntry {
  label: string;
  weight: number;
  needsKey?: string;
  preferCleaned?: boolean;
  create(opts: CreateProviderOptions): SearchProvider | undefined;
}

function item(engine: string, title: string, url: string, snippet: string, rank: number, publishedAt?: string): SearchResult {
  return {
    title: stripTags(title || '').slice(0, 180),
    url: unwrapRedirectUrl(url || ''),
    snippet: stripTags(snippet || '').slice(0, 320),
    engine,
    rank,
    score: 0,
    ...(publishedAt ? { publishedAt } : {}),
  };
}

function compactResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const result of results) {
    if (!result.title || !/^https?:\/\//i.test(result.url)) continue;
    const key = result.url.split('#')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    result.rank = out.length + 1;
    out.push(result);
  }
  return out;
}

// ───────────────────────────── Bing（RSS + HTML 兜底）─────────────────────────────

export function parseBingRss(xml: string, limit: number): Array<{ title: string; url: string; snippet: string; publishedAt?: string }> {
  const out: Array<{ title: string; url: string; snippet: string; publishedAt?: string }> = [];
  const re = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(xml)) !== null && out.length < limit) {
    const body = match[1];
    const pick = (tag: string): string => {
      const m = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(body);
      let value = m ? m[1].trim() : '';
      value = unescapeCdata(value);
      return value;
    };
    const title = stripTags(pick('title'));
    const link = decodeEntities(pick('link'));
    if (!title || !/^https?:\/\//i.test(link)) continue;
    out.push({
      title,
      url: link,
      snippet: stripTags(pick('description')),
      publishedAt: pick('pubDate') || undefined,
    });
  }
  return out;
}

class BingProvider implements SearchProvider {
  readonly name: string;
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = false;
  private readonly endpoint: string;
  private readonly setLang: string;
  private readonly cc?: string;
  private readonly lang: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { name: string; weight: number; endpoint: string; setLang: string; cc?: string; lang: string; fetchImpl?: typeof fetch }) {
    this.name = opts.name;
    this.weight = opts.weight;
    this.endpoint = opts.endpoint;
    this.setLang = opts.setLang;
    this.cc = opts.cc;
    this.lang = opts.lang;
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 20);
    // HTML 结果（li.b_algo）比 RSS 更完整、更尊重 site: 语法，优先尝试；拿不到再用 RSS 兜底。
    let rows: Array<{ title: string; url: string; snippet: string; publishedAt?: string }> = [];
    try {
      rows = await this.htmlSearch(query, limit, opts.signal);
    } catch {
      rows = [];
    }
    if (rows.length === 0) {
      try {
        const params = new URLSearchParams({
          q: query,
          format: 'rss',
          count: String(limit),
          setlang: this.setLang,
        });
        if (this.cc) params.set('cc', this.cc);
        const res = await requestText(`${this.endpoint}?${params.toString()}`, {
          timeoutMs: 7000,
          signal: opts.signal,
          fetchImpl: this.fetchImpl,
          headers: { Accept: 'application/rss+xml, application/xml, text/xml, */*', 'Accept-Language': this.lang },
        });
        if (res.ok) rows = parseBingRss(res.text, limit);
      } catch {
        rows = [];
      }
    }
    return compactResults(rows.map((row, index) => item(this.name, row.title, row.url, row.snippet, index + 1, row.publishedAt))).slice(0, limit);
  }

  private async htmlSearch(query: string, limit: number, signal?: AbortSignal): Promise<Array<{ title: string; url: string; snippet: string }>> {
    const params = new URLSearchParams({ q: query, count: String(limit * 2), setlang: this.setLang });
    if (this.cc) params.set('cc', this.cc);
    if (this.setLang === 'zh-cn') params.set('ensearch', '0');
    const res = await requestText(`${this.endpoint}?${params.toString()}`, {
      timeoutMs: 7000,
      signal,
      fetchImpl: this.fetchImpl,
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': this.lang },
    });
    if (!res.ok) throw new Error(`Bing 返回 HTTP ${res.status}`);
    const $ = cheerio.load(res.text);
    const out: Array<{ title: string; url: string; snippet: string }> = [];
    $('li.b_algo').each((_, element) => {
      if (out.length >= limit) return;
      const link = $(element).find('h2 a').first();
      const href = link.attr('href') ?? '';
      const title = link.text().trim();
      const snippet = $(element).find('.b_caption p, .b_caption, p').first().text().trim();
      if (title && href && /^https?:\/\//i.test(href)) out.push({ title, url: href, snippet });
    });
    return out;
  }
}

// ───────────────────────────── 百度 ─────────────────────────────

class BaiduProvider implements SearchProvider {
  readonly name = 'baidu';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = false;
  private cookie = '';
  private warmed = false;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.fetchImpl = opts.fetchImpl;
  }

  private async warm(signal?: AbortSignal): Promise<void> {
    if (this.warmed) return;
    this.warmed = true;
    try {
      const res = await requestText('https://www.baidu.com/', { timeoutMs: 5000, signal, fetchImpl: this.fetchImpl });
      const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      this.cookie = cookies.map((line) => line.split(';')[0]).join('; ');
    } catch {
      // 预热失败不致命，直接尝试搜索
    }
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    if (coolingDown(this.name)) throw new Error('百度处于安全验证冷却期');
    await pace(this.name, Number(process.env.BENCH_BAIDU_GAP_MS || 1100), opts.signal);
    await this.warm(opts.signal).catch(() => undefined);
    const limit = Math.min(Math.max(1, opts.limit), 20);
    // 百度对带 site: 的查询极易弹安全验证；改写成普通关键词 + 域名
    const safeQuery = query.replace(/\bsite:([^\s]+)/gi, ' $1 ').replace(/\s+/g, ' ').trim() || query;
    const params = new URLSearchParams({ wd: safeQuery, rn: String(limit) });
    const url = `https://www.baidu.com/s?${params.toString()}`;
    // 移动版百度页面（iPhone UA）命中率明显好于桌面版，且桌面版经常被「百度安全验证」拦；
    // 先取移动版，再回退桌面版。
    const attempts: Array<{ mobile: boolean }> = [{ mobile: true }, { mobile: false }];
    let lastError: Error | null = null;
    for (const attempt of attempts) {
      try {
        const headers: Record<string, string> = { 'Accept-Language': 'zh-CN,zh;q=0.9' };
        if (attempt.mobile) {
          headers['User-Agent'] = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
        } else if (this.cookie) {
          headers.Cookie = this.cookie;
        }
        const res = await requestText(url, { timeoutMs: 8000, signal: opts.signal, fetchImpl: this.fetchImpl, headers });
        if (looksBlocked(res.text, res.url)) {
          coolDown(this.name, Number(process.env.BENCH_COOLDOWN_MS || 180000), 'captcha');
          lastError = new Error('被百度安全验证拦截');
          break;
        }
        if (!res.ok) {
          lastError = new Error(`百度返回 HTTP ${res.status}`);
          continue;
        }
        const rows = attempt.mobile ? this.parseMobile(res.text, limit) : this.parseDesktop(res.text, limit);
        if (rows.length > 0) {
          clearCoolDown(this.name);
          return compactResults(rows).slice(0, limit);
        }
        lastError = lastError ?? new Error('百度未返回结果');
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw lastError ?? new Error('百度搜索失败');
  }

  private parseDesktop(html: string, limit: number): SearchResult[] {
    const $ = cheerio.load(html);
    const out: SearchResult[] = [];
    $('div.result, div.result-op, div.c-container').each((_, element) => {
      if (out.length >= limit) return;
      const box = $(element);
      const anchor = box.find('h3 a').first();
      if (!anchor.length) return;
      let href = box.attr('mu') || box.attr('data-url') || anchor.attr('href') || '';
      if (href.startsWith('/')) href = `https://www.baidu.com${href}`;
      if (!/^https?:\/\//i.test(href)) return;
      const snippet = box
        .find('.c-abstract, [class*=content-right], .c-span-last')
        .first()
        .text()
        .replace(/\s+/g, ' ')
        .trim();
      out.push(item(this.name, anchor.text(), href, snippet, out.length + 1));
    });
    return out;
  }

  /** 移动版百度页面（iPhone UA）：结果块为 div.c-result，真实 URL 在 data-log JSON 的 mu 字段。 */
  private parseMobile(html: string, limit: number): SearchResult[] {
    const $ = cheerio.load(html);
    const out: SearchResult[] = [];
    $('div.c-result').each((_, element) => {
      if (out.length >= limit) return;
      const box = $(element);
      const title = box.find('h3').first().text().replace(/\s+/g, ' ').trim();
      if (!title) return;
      let href = '';
      const rawLog = box.attr('data-log') || box.find('[data-log]').first().attr('data-log') || '';
      if (rawLog) {
        try {
          const meta = JSON.parse(rawLog);
          if (typeof meta?.mu === 'string') href = meta.mu;
        } catch {
          // ignore malformed data-log
        }
      }
      if (!href) href = box.attr('data-url') || box.find('[data-url]').first().attr('data-url') || box.attr('mu') || '';
      if (!/^https?:\/\//i.test(href)) return;
      const fullText = box.text().replace(/\s+/g, ' ').trim();
      const snippet = fullText.startsWith(title) ? fullText.slice(title.length).trim() : fullText;
      out.push(item(this.name, title, href, snippet.slice(0, 400), out.length + 1));
    });
    return out;
  }
}

// ───────────────────────────── DuckDuckGo ─────────────────────────────

class DuckDuckGoProvider implements SearchProvider {
  readonly name = 'duckduckgo';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = false;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 20);
    let rows = await this.htmlSearch(query, limit, opts.signal);
    if (rows.length === 0) rows = await this.liteSearch(query, limit, opts.signal);
    return compactResults(rows).slice(0, limit);
  }

  private async htmlSearch(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const res = await requestText('https://html.duckduckgo.com/html/', {
      method: 'POST',
      timeoutMs: 8000,
      signal,
      fetchImpl: this.fetchImpl,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'text/html,application/xhtml+xml',
        Referer: 'https://html.duckduckgo.com/',
      },
      body: new URLSearchParams({ q: query, kl: 'wt-wt' }).toString(),
    });
    if (!res.ok) throw new Error(`DuckDuckGo 返回 HTTP ${res.status}`);
    const $ = cheerio.load(res.text);
    const out: SearchResult[] = [];
    $('.result').each((_, element) => {
      if (out.length >= limit) return;
      const box = $(element);
      if (box.hasClass('result--ad')) return;
      const anchor = box.find('.result__a').first();
      if (!anchor.length) return;
      const href = anchor.attr('href') ?? '';
      const snippet = box.find('.result__snippet').first().text().trim();
      out.push(item(this.name, anchor.text(), href, snippet, out.length + 1));
    });
    return out;
  }

  private async liteSearch(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
    const res = await requestText(`https://lite.duckduckgo.com/lite/?${new URLSearchParams({ q: query }).toString()}`, {
      timeoutMs: 8000,
      signal,
      fetchImpl: this.fetchImpl,
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    if (!res.ok) throw new Error(`DuckDuckGo lite 返回 HTTP ${res.status}`);
    const $ = cheerio.load(res.text);
    const out: SearchResult[] = [];
    $('a.result-link').each((_, element) => {
      if (out.length >= limit) return;
      const anchor = $(element);
      const href = anchor.attr('href') ?? '';
      const row = anchor.closest('tr');
      const snippet = row.next('tr').find('.result-snippet').text().trim() || row.parent().find('.result-snippet').first().text().trim();
      out.push(item(this.name, anchor.text(), href, snippet, out.length + 1));
    });
    return out;
  }
}

// ───────────────────────────── Wikipedia ─────────────────────────────

class WikipediaProvider implements SearchProvider {
  readonly name = 'wikipedia';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = false;
  private readonly lang: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; lang?: string; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.lang = opts.lang ?? 'auto';
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 10);
    const lang = this.lang === 'auto' ? (/[\u3400-\u9fff]/.test(query) ? 'zh' : 'en') : this.lang;
    const params = new URLSearchParams({
      action: 'query', list: 'search', srsearch: query, format: 'json', utf8: '1', srlimit: String(limit),
    });
    const res = await requestText(`https://${lang}.wikipedia.org/w/api.php?${params.toString()}`, {
      timeoutMs: 6000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Wikipedia 返回 HTTP ${res.status}`);
    const json = JSON.parse(res.text) as { query?: { search?: Array<{ title: string; snippet: string; timestamp?: string }> } };
    const rows = json.query?.search ?? [];
    const out = rows.slice(0, limit).map((row, index) => {
      const url = `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(row.title.replace(/ /g, '_'))}`;
      return item(this.name, row.title, url, row.snippet, index + 1, row.timestamp);
    });
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── GitHub ─────────────────────────────

class GitHubProvider implements SearchProvider {
  readonly name = 'github';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = false;
  private readonly token: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; token?: string; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.token = opts.token ?? '';
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 10);
    const params = new URLSearchParams({ q: query, sort: 'stars', order: 'desc', per_page: String(limit) });
    const res = await requestText(`https://api.github.com/search/repositories?${params.toString()}`, {
      timeoutMs: 7000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: {
        Accept: 'application/vnd.github+json',
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
      },
    });
    if (!res.ok) throw new Error(`GitHub 返回 HTTP ${res.status}`);
    const json = JSON.parse(res.text) as { items?: Array<Record<string, any>> };
    const out = (json.items ?? []).slice(0, limit).map((repo, index) => {
      const stars = Number(repo.stargazers_count ?? 0);
      const language = repo.language ? String(repo.language) : '未知语言';
      return item(
        this.name,
        `${repo.full_name ?? ''}  ★${stars}`,
        String(repo.html_url ?? ''),
        `[${language} ★${stars}] ${repo.description ?? ''}`,
        index + 1,
      );
    });
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── Hacker News (Algolia) ─────────────────────────────

class HackerNewsProvider implements SearchProvider {
  readonly name = 'hackernews';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = false;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 10);
    const params = new URLSearchParams({ query, hitsPerPage: String(limit) });
    const res = await requestText(`https://hn.algolia.com/api/v1/search?${params.toString()}`, {
      timeoutMs: 6000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HackerNews 返回 HTTP ${res.status}`);
    const json = JSON.parse(res.text) as { hits?: Array<Record<string, any>> };
    const out = (json.hits ?? []).slice(0, limit).map((hit, index) => {
      const url = typeof hit.url === 'string' && hit.url ? hit.url : `https://news.ycombinator.com/item?id=${hit.objectID}`;
      const title = String(hit.title ?? hit.story_title ?? '');
      const points = Number(hit.points ?? 0);
      return item(this.name, `${title}  ·  HN ${points}▲`, url, hit.story_text ?? '', index + 1, hit.created_at);
    });
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── Bilibili ─────────────────────────────

class BilibiliProvider implements SearchProvider {
  readonly name = 'bilibili';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = true;
  private cookie = '';
  private warmed = false;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.fetchImpl = opts.fetchImpl;
  }

  private async warm(signal?: AbortSignal): Promise<void> {
    if (this.warmed) return;
    this.warmed = true;
    try {
      const res = await requestText('https://www.bilibili.com/', { timeoutMs: 5000, signal, fetchImpl: this.fetchImpl });
      const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
      this.cookie = cookies.map((line) => line.split(';')[0]).join('; ');
    } catch {
      // ignore
    }
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    await this.warm(opts.signal);
    const limit = Math.min(Math.max(1, opts.limit), 10);
    const params = new URLSearchParams({ search_type: 'video', keyword: query, page: '1', page_size: String(limit) });
    const res = await requestText(`https://api.bilibili.com/x/web-interface/search/type?${params.toString()}`, {
      timeoutMs: 7000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: {
        Accept: 'application/json, text/plain, */*',
        Referer: 'https://www.bilibili.com/',
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
    });
    if (!res.ok) throw new Error(`B站返回 HTTP ${res.status}`);
    const json = JSON.parse(res.text) as { code?: number; message?: string; data?: { result?: Array<Record<string, any>> } };
    if (json.code !== 0) throw new Error(`B站接口 code=${json.code} ${json.message ?? ''}`.trim());
    const rows = json.data?.result ?? [];
    const out = rows.slice(0, limit).map((video, index) => {
      const bvid = String(video.bvid ?? '');
      const url = bvid ? `https://www.bilibili.com/video/${bvid}` : '';
      const title = stripTags(String(video.title ?? ''));
      const snippet = `[播放 ${video.play ?? 0}] ${stripTags(String(video.description ?? '')).slice(0, 160)}`;
      return item(this.name, title, url, snippet, index + 1);
    });
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── Sogou ─────────────────────────────

class SogouProvider implements SearchProvider {
  readonly name = 'sogou';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = true;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 10);
    const res = await requestText(`https://www.sogou.com/web?${new URLSearchParams({ query }).toString()}`, {
      timeoutMs: 7000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: { 'Accept-Language': 'zh-CN,zh;q=0.9' },
    });
    if (!res.ok) throw new Error(`搜狗返回 HTTP ${res.status}`);
    if (res.text.includes('antispider') || res.text.includes('验证码')) throw new Error('被搜狗反爬拦截');
    const $ = cheerio.load(res.text);
    const out: SearchResult[] = [];
    $('div.vrwrap, div.rb, div.result').each((_, element) => {
      if (out.length >= limit) return;
      const box = $(element);
      const anchor = box.find('h3 a').first();
      if (!anchor.length) return;
      let href = anchor.attr('href') ?? '';
      if (href.startsWith('/')) href = `https://www.sogou.com${href}`;
      if (!/^https?:\/\//i.test(href)) return;
      const snippet = box.find('.str-text, .ft, p').first().text().trim();
      out.push(item(this.name, anchor.text(), href, snippet, out.length + 1));
    });
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── 360 搜索（so.com）─────────────────────────────

class So360Provider implements SearchProvider {
  readonly name = 'so360';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = true;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.fetchImpl = opts.fetchImpl;
  }

  private emptyStreak = 0;

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    if (coolingDown(this.name)) throw new Error('360 搜索处于冷却期');
    await pace(this.name, Number(process.env.BENCH_SO360_GAP_MS || 1200), opts.signal);
    const limit = Math.min(Math.max(1, opts.limit), 20);
    // 360 对带引号/^ 的长查询容易返回空页，先做一轮温和清洗
    const cleanedQuery = query.replace(/["“”]/g, '').replace(/\s+/g, ' ').trim();
    const queries = cleanedQuery && cleanedQuery !== query ? [cleanedQuery, query] : [query];
    const uas = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    ];
    const run = async (q: string, ua: string): Promise<SearchResult[]> => {
      const params = new URLSearchParams({ q });
      const res = await requestText(`https://www.so.com/s?${params.toString()}`, {
        timeoutMs: 8000,
        signal: opts.signal,
        fetchImpl: this.fetchImpl,
        headers: {
          'User-Agent': ua,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });
      if (!res.ok) throw new Error(`360 搜索返回 HTTP ${res.status}`);
      // 旧版本 Chrome UA（如 124）会被 302 到 qcaptcha 验证码页；换新版本 UA 可恢复。
      if (/qcaptcha\.so\.com/i.test(res.url) || looksBlocked(res.text, res.url)) {
        coolDown(this.name, Number(process.env.BENCH_COOLDOWN_MS || 180000), 'captcha');
        throw new Error('360 搜索触发验证码');
      }
      const $ = cheerio.load(res.text);
      const out: SearchResult[] = [];
      $('li.res-list').each((_, element) => {
        if (out.length >= limit) return;
        const box = $(element);
        const anchor = box.find('h3 a').first();
        if (!anchor.length) return;
        // 360 的结果链接是站内跳转，真实地址在 data-mdurl 上
        const href = (anchor.attr('data-mdurl') || box.attr('data-mdurl') || '').trim();
        if (!/^https?:\/\//i.test(href)) return;
        if (/^https?:\/\/(?:[^/]*\.)?so\.com(?::\d+)?\//i.test(href)) return;
        const snippet = box.find('.res-desc').first().text().replace(/\s+/g, ' ').trim()
          || box.find('p').first().text().replace(/\s+/g, ' ').trim();
        out.push(item(this.name, anchor.text(), href, snippet, out.length + 1));
      });
      return compactResults(out).slice(0, limit);
    };
    let out: SearchResult[] = [];
    outer: for (const q of queries) {
      for (const ua of uas) {
        out = await run(q, ua).catch((error) => {
          if (error instanceof Error && /冷却|验证码/.test(error.message)) throw error;
          return [];
        });
        if (out.length > 0) break outer;
        await pace(this.name, 500, opts.signal).catch(() => undefined);
      }
    }
    if (out.length > 0) {
      this.emptyStreak = 0;
      clearCoolDown(this.name);
    } else {
      this.emptyStreak += 1;
      // 连续空页通常意味着被临时限流：短暂冷却，避免继续空耗请求
      if (this.emptyStreak >= 2) coolDown(this.name, 90000, 'empty');
    }
    return out;
  }
}

// ───────────────────────────── 头条搜索（so.toutiao.com）─────────────────────────────

class ToutiaoProvider implements SearchProvider {
  readonly name = 'toutiao';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = true;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.fetchImpl = opts.fetchImpl;
  }

  /** 把头条的 /search/jump?...&url=<zlink?h5_url=目标> 还原成目标页面 URL。 */
  private resolveTarget(href: string): string {
    let target = '';
    try {
      const wrapper = new URL(href, 'https://so.toutiao.com');
      const raw = wrapper.searchParams.get('url') || '';
      if (raw) {
        try {
          const inner = new URL(raw);
          const h5 = inner.searchParams.get('h5_url') || inner.searchParams.get('url') || '';
          target = h5 || raw;
        } catch {
          target = raw;
        }
      }
    } catch {
      target = '';
    }
    if (!/^https?:\/\//i.test(target) && /^https?:\/\//i.test(href)) target = href;
    return target;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    if (coolingDown(this.name)) throw new Error('头条搜索处于冷却期');
    await pace(this.name, Number(process.env.BENCH_TOUTIAO_GAP_MS || 1100), opts.signal);
    const limit = Math.min(Math.max(1, opts.limit), 20);
    const uas = [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    ];
    let lastError: Error | null = null;
    for (const ua of uas) {
      try {
        const res = await requestText(`https://so.toutiao.com/search?keyword=${encodeURIComponent(query)}`, {
          timeoutMs: 9000,
          signal: opts.signal,
          fetchImpl: this.fetchImpl,
          headers: {
            'User-Agent': ua,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
        });
        if (!res.ok) {
          lastError = new Error(`头条搜索返回 HTTP ${res.status}`);
          continue;
        }
        const $ = cheerio.load(res.text);
        const out: SearchResult[] = [];
        const seen = new Set<string>();
        $('a[class*="l-card-title"]').each((_, element) => {
          if (out.length >= limit) return;
          const anchor = $(element);
          const title = anchor.text().replace(/\s+/g, ' ').trim();
          const href = anchor.attr('href') || '';
          const target = this.resolveTarget(href);
          if (!title || !/^https?:\/\//i.test(target) || seen.has(target)) return;
          if (/^https?:\/\/(?:[^/]*\.)?toutiao\.com\/search/i.test(target)) return;
          seen.add(target);
          const card = anchor.closest('div[class*="card"]');
          const cardText = (card.length ? card.text() : anchor.parent().parent().text()).replace(/\s+/g, ' ').trim();
          const snippet = (cardText.startsWith(title) ? cardText.slice(title.length) : cardText).trim();
          out.push(item(this.name, title, target, snippet.slice(0, 320), out.length + 1));
        });
        if (out.length > 0) {
          clearCoolDown(this.name);
          return compactResults(out).slice(0, limit);
        }
        // 没有解析到结果时，才判断是否被重定向到验证/风控页（正常结果页也可能带 bxpunish 埋点字样，不能误判）
        const title = ($('title').first().text() || '').trim();
        const onVerifyPage = /punish|verify|captcha|wappass|qcaptcha/i.test(res.url)
          || /验证码|安全验证|访问异常/.test(title)
          || (res.text.length < 20_000 && /_____tmd_____|x5secdata|访问异常页面/.test(res.text));
        if (onVerifyPage) {
          coolDown(this.name, Number(process.env.BENCH_COOLDOWN_MS || 180000), 'punish');
          lastError = new Error('头条搜索触发风控');
          break;
        }
        // 没有风控但也没有解析到结果：可能页面结构变化，换 UA 重试一次
        lastError = lastError ?? new Error('头条搜索未返回结果');
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    throw lastError ?? new Error('头条搜索失败');
  }
}

// ───────────────────────────── Tavily（需 key）─────────────────────────────

class TavilyProvider implements SearchProvider {
  readonly name = 'tavily';
  readonly weight: number;
  readonly enabled = true;
  readonly requiresKey = 'TAVILY_API_KEY';
  readonly preferCleaned = false;
  private readonly apiKey: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; apiKey: string; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 12);
    const res = await requestText('https://api.tavily.com/search', {
      method: 'POST',
      timeoutMs: 12_000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ api_key: this.apiKey, query, max_results: limit, search_depth: 'basic' }),
    });
    if (!res.ok) throw new Error(`Tavily 返回 HTTP ${res.status}: ${res.text.slice(0, 120)}`);
    const json = JSON.parse(res.text) as { results?: Array<Record<string, any>> };
    const out = (json.results ?? []).slice(0, limit).map((row, index) =>
      item(this.name, String(row.title ?? ''), String(row.url ?? ''), String(row.content ?? ''), index + 1, row.published_date),
    );
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── Brave（需 key）─────────────────────────────

class BraveProvider implements SearchProvider {
  readonly name = 'brave';
  readonly weight: number;
  readonly enabled = true;
  readonly requiresKey = 'BRAVE_API_KEY';
  readonly preferCleaned = false;
  private readonly apiKey: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; apiKey: string; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 20);
    const params = new URLSearchParams({ q: query, count: String(limit) });
    const res = await requestText(`https://api.search.brave.com/res/v1/web/search?${params.toString()}`, {
      timeoutMs: 9000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: { Accept: 'application/json', 'X-Subscription-Token': this.apiKey },
    });
    if (!res.ok) throw new Error(`Brave 返回 HTTP ${res.status}`);
    const json = JSON.parse(res.text) as { web?: { results?: Array<Record<string, any>> } };
    const out = (json.web?.results ?? []).slice(0, limit).map((row, index) =>
      item(this.name, String(row.title ?? ''), String(row.url ?? ''), String(row.description ?? ''), index + 1, row.age ?? row.page_age),
    );
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── SearXNG ─────────────────────────────

class SearXNGProvider implements SearchProvider {
  readonly name = 'searxng';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = false;
  private readonly instance: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; instance: string; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.instance = opts.instance.replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 20);
    const params = new URLSearchParams({ q: query, format: 'json', language: 'zh-CN' });
    const res = await requestText(`${this.instance}/search?${params.toString()}`, {
      timeoutMs: 9000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`SearXNG 返回 HTTP ${res.status}`);
    let json: { results?: Array<Record<string, any>> };
    try {
      json = JSON.parse(res.text);
    } catch {
      throw new Error('SearXNG 实例未开启 JSON 输出（需在 settings.yml 的 search.formats 加 json）');
    }
    const out = (json.results ?? []).slice(0, limit).map((row, index) =>
      item(this.name, String(row.title ?? ''), String(row.url ?? ''), String(row.content ?? ''), index + 1, row.publishedDate),
    );
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── Firecrawl（需 key）─────────────────────────────

class FirecrawlProvider implements SearchProvider {
  readonly name = 'firecrawl';
  readonly weight: number;
  readonly enabled = true;
  readonly requiresKey = 'FIRECRAWL_API_KEY';
  readonly preferCleaned = false;
  private readonly apiKey: string;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: { weight: number; apiKey: string; fetchImpl?: typeof fetch }) {
    this.weight = opts.weight;
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetchImpl;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const limit = Math.min(Math.max(1, opts.limit), 10);
    const res = await requestText('https://api.firecrawl.dev/v2/search', {
      method: 'POST',
      timeoutMs: 15_000,
      signal: opts.signal,
      fetchImpl: this.fetchImpl,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ query, limit, sources: [{ type: 'web' }] }),
    });
    if (!res.ok) throw new Error(`Firecrawl 返回 HTTP ${res.status}: ${res.text.slice(0, 160)}`);
    const json = JSON.parse(res.text) as Record<string, any>;
    if (json.success === false) {
      throw new Error(`Firecrawl 失败：${json.code ?? ''} ${json.error ?? ''}`.trim().slice(0, 180));
    }
    let rows: Array<Record<string, any>> = [];
    if (Array.isArray(json.data)) rows = json.data;
    else if (Array.isArray(json.data?.web)) rows = json.data.web;
    else if (Array.isArray(json.data?.data)) rows = json.data.data;
    const out = rows.slice(0, limit).map((row, index) =>
      item(this.name, String(row.title ?? ''), String(row.url ?? ''), String(row.description ?? row.snippet ?? row.markdown ?? ''), index + 1),
    );
    return compactResults(out).slice(0, limit);
  }
}

// ───────────────────────────── Mock（离线演示 / smoke 测试）─────────────────────────────

class MockProvider implements SearchProvider {
  readonly name = 'mock';
  readonly weight: number;
  readonly enabled = true;
  readonly preferCleaned = false;
  constructor(weight: number) {
    this.weight = weight;
  }

  async search(query: string, opts: { limit: number; signal?: AbortSignal }): Promise<SearchResult[]> {
    const slug = encodeURIComponent(query.replace(/\s+/g, '-'));
    const rows = [
      { title: `${query} - 官方资料与公告`, url: `https://example.com/${slug}/official`, snippet: `这是关于「${query}」的示例搜索结果：官方页面给出了关键事实、日期与数据说明。` },
      { title: `${query} - 百科条目`, url: `https://example.com/${slug}/wiki`, snippet: `「${query}」的背景、定义、发展历程与相关概念整理。` },
      { title: `${query} - 最新报道`, url: `https://news.example.com/${slug}/report`, snippet: `围绕「${query}」的最新报道与多方观点汇总，包含统计数字。` },
    ];
    return rows.slice(0, Math.max(1, opts.limit)).map((row, index) => item('mock', row.title, row.url, row.snippet, index + 1));
  }
}

// ───────────────────────────── Catalog ─────────────────────────────

export const PROVIDER_CATALOG: Record<string, ProviderCatalogEntry> = {
  bing_cn: {
    label: 'Bing 中文（HTML/RSS）',
    weight: 1.2,
    create: ({ env, config, fetchImpl }) =>
      new BingProvider({
        name: 'bing_cn', weight: Number(config?.weight ?? 1.2),
        endpoint: 'https://www.bing.com/search', setLang: 'zh-cn', lang: 'zh-CN,zh;q=0.9',
        fetchImpl,
      }),
  },
  bing_intl: {
    label: 'Bing 国际（HTML/RSS）',
    weight: 1.1,
    create: ({ config, fetchImpl }) =>
      new BingProvider({
        name: 'bing_intl', weight: Number(config?.weight ?? 1.1),
        endpoint: 'https://www.bing.com/search', setLang: 'en-US', cc: 'US', lang: 'en-US,en;q=0.9',
        fetchImpl,
      }),
  },
  baidu: {
    label: '百度网页搜索',
    weight: 1.0,
    create: ({ config, fetchImpl }) => new BaiduProvider({ weight: Number(config?.weight ?? 1.0), fetchImpl }),
  },
  duckduckgo: {
    label: 'DuckDuckGo（免 key）',
    weight: 1.0,
    create: ({ config, fetchImpl }) => new DuckDuckGoProvider({ weight: Number(config?.weight ?? 1.0), fetchImpl }),
  },
  wikipedia: {
    label: 'Wikipedia API（免 key）',
    weight: 1.0,
    create: ({ config, fetchImpl }) => new WikipediaProvider({ weight: Number(config?.weight ?? 1.0), lang: config?.lang, fetchImpl }),
  },
  github: {
    label: 'GitHub 仓库搜索 API',
    weight: 1.1,
    create: ({ env, config, fetchImpl }) => new GitHubProvider({ weight: Number(config?.weight ?? 1.1), token: config?.token || env.get('GITHUB_TOKEN'), fetchImpl }),
  },
  hackernews: {
    label: 'Hacker News (Algolia)',
    weight: 0.9,
    create: ({ config, fetchImpl }) => new HackerNewsProvider({ weight: Number(config?.weight ?? 0.9), fetchImpl }),
  },
  bilibili: {
    label: 'B 站视频搜索',
    weight: 1.2,
    preferCleaned: true,
    create: ({ config, fetchImpl }) => new BilibiliProvider({ weight: Number(config?.weight ?? 1.2), fetchImpl }),
  },
  so360: {
    label: '360 网页搜索',
    weight: 1.25,
    preferCleaned: true,
    create: ({ config, fetchImpl }) => new So360Provider({ weight: Number(config?.weight ?? 1.25), fetchImpl }),
  },
  toutiao: {
    label: '头条搜索（so.toutiao.com）',
    weight: 1.15,
    preferCleaned: true,
    create: ({ config, fetchImpl }) => new ToutiaoProvider({ weight: Number(config?.weight ?? 1.15), fetchImpl }),
  },
  sogou: {
    label: '搜狗网页搜索',
    weight: 1.0,
    preferCleaned: true,
    create: ({ config, fetchImpl }) => new SogouProvider({ weight: Number(config?.weight ?? 1.0), fetchImpl }),
  },
  tavily: {
    label: 'Tavily Search API（需 TAVILY_API_KEY）',
    weight: 1.3,
    needsKey: 'TAVILY_API_KEY',
    create: ({ env, config, fetchImpl }) => {
      const apiKey = String(config?.api_key || env.get('TAVILY_API_KEY')).trim();
      if (!apiKey) return undefined;
      return new TavilyProvider({ weight: Number(config?.weight ?? 1.3), apiKey, fetchImpl });
    },
  },
  brave: {
    label: 'Brave Search API（需 BRAVE_API_KEY）',
    weight: 1.2,
    needsKey: 'BRAVE_API_KEY',
    create: ({ env, config, fetchImpl }) => {
      const apiKey = String(config?.api_key || env.get('BRAVE_API_KEY')).trim();
      if (!apiKey) return undefined;
      return new BraveProvider({ weight: Number(config?.weight ?? 1.2), apiKey, fetchImpl });
    },
  },
  searxng: {
    label: 'SearXNG 实例（需 SEARXNG_INSTANCE）',
    weight: 1.0,
    create: ({ env, config, fetchImpl }) => {
      const instance = String(config?.instance || env.get('SEARXNG_INSTANCE') || 'https://searx.be').trim();
      if (!instance) return undefined;
      return new SearXNGProvider({ weight: Number(config?.weight ?? 1.0), instance, fetchImpl });
    },
  },
  firecrawl: {
    label: 'Firecrawl Search（需 FIRECRAWL_API_KEY）',
    weight: 1.2,
    needsKey: 'FIRECRAWL_API_KEY',
    create: ({ env, config, fetchImpl }) => {
      const apiKey = String(config?.api_key || env.get('FIRECRAWL_API_KEY')).trim();
      if (!apiKey) return undefined;
      return new FirecrawlProvider({ weight: Number(config?.weight ?? 1.2), apiKey, fetchImpl });
    },
  },
  mock: {
    label: '离线示例搜索（仅测试/演示）',
    weight: 1.0,
    create: ({ config }) => new MockProvider(Number(config?.weight ?? 1.0)),
  },
};

export function createProvider(name: string, opts: CreateProviderOptions): SearchProvider | undefined {
  const entry = PROVIDER_CATALOG[name];
  if (!entry) return undefined;
  return entry.create(opts);
}
