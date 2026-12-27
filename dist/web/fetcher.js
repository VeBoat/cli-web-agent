/**
 * web/fetcher.ts —— 页面抓取器：原站解析 → 降级 Jina Reader / Firecrawl，带缓存与 SSRF 防护。
 *
 * 流程：
 *   1. 校验 URL（http/https、禁止 localhost/内网 IP/内网域名，DNS 解析后也校验；重定向逐跳校验）；
 *   2. 手动跟随重定向（最多 5 跳），按 content-type 分流：HTML 正文抽取 / JSON 展平 / 纯文本 / PDF；
 *      自动识别 GBK/GB2312 等编码（iconv-lite）；
 *   3. 正文过短（<200 字）或抓取失败时自动降级：r.jina.ai Reader → Firecrawl（配了 key）；
 *   4. LRU + TTL 缓存。
 */
import dns from 'node:dns/promises';
import net from 'node:net';
import { DEFAULT_HEADERS, isAbortError, linkedAbort, requestText } from '../utils/http.js';
import { decodeBody, extractHtml, flattenJson, isPdfResponse, pdfToText } from './extract.js';
const defaultLookup = async (hostname) => {
    const rows = await dns.lookup(hostname, { all: true, verbatim: true });
    return rows.map((row) => ({ address: row.address, family: row.family }));
};
/** 判断 IP 是否属于内网/保留网段（SSRF 兜底）。 */
export function isPrivateIp(ip) {
    const value = ip.trim().replace(/^\[|\]$/g, '');
    if (net.isIPv4(value)) {
        const parts = value.split('.').map(Number);
        const [a, b, c] = parts;
        if (a === 0 || a === 10 || a === 127)
            return true;
        if (a === 100 && b >= 64 && b <= 127)
            return true; // 100.64.0.0/10 CGNAT
        if (a === 169 && b === 254)
            return true;
        if (a === 172 && b >= 16 && b <= 31)
            return true;
        if (a === 192 && b === 168)
            return true;
        if (a === 192 && b === 0 && c === 0)
            return true;
        if (a >= 224)
            return true; // 组播/保留
        return false;
    }
    if (net.isIPv6(value)) {
        const low = value.toLowerCase();
        if (low === '::' || low === '::1')
            return true;
        if (low.startsWith('::ffff:')) {
            const mapped = low.slice('::ffff:'.length);
            if (net.isIPv4(mapped))
                return isPrivateIp(mapped);
        }
        if (low.startsWith('fc') || low.startsWith('fd'))
            return true; // fc00::/7
        if (/^fe[89ab]/.test(low))
            return true; // fe80::/10
        if (low.startsWith('ff'))
            return true;
        return false;
    }
    return false;
}
/** 路径是否像站点首页（根路径，或根目录下的 index/default/home 页）。 */
function isHomePath(pathname) {
    const trimmed = String(pathname ?? '').replace(/\/+$/, '');
    return trimmed === '' || /^\/(?:index|default|home)(?:\.[a-z0-9]+)?$/i.test(trimmed);
}
/**
 * 原链接带具体路径或查询参数，重定向后却落到站点首页：通常是旧链接失效后被统一跳回首页。
 * 这类页面的正文与目标无关，不能当成抓取成功。
 */
export function isRedirectToSiteRoot(originalUrl, finalUrl) {
    try {
        const from = new URL(originalUrl);
        const to = new URL(finalUrl);
        if (from.toString() === to.toString())
            return false;
        if (!isHomePath(to.pathname) || to.search)
            return false;
        if (isHomePath(from.pathname) && !from.search)
            return false;
        return true;
    }
    catch {
        return false;
    }
}
/** 识别 HTTP 200 的软 404 页面（标题里写明 404 / 页面不存在等）。 */
export function isSoftNotFoundTitle(title) {
    const text = String(title ?? '').replace(/\s+/g, ' ').trim();
    if (!text)
        return false;
    return /^(?:404|403|410)\b/i.test(text)
        || /(?:^|[-–—|:：]\s*)(?:page\s+not\s+found|404\s+not\s+found)\b/i.test(text)
        || /页面不存在|页面未找到|找不到(?:该|此)?页面|内容不存在|链接已失效/.test(text);
}
export async function assertPublicUrl(url, opts = {}) {
    let parsed;
    try {
        parsed = new URL(url);
    }
    catch {
        throw new Error(`不是合法的 URL：${url}`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('只支持 http/https 的完整 URL');
    }
    if (opts.allowPrivateHosts)
        return parsed;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host)
        throw new Error('URL 缺少主机名');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
        throw new Error('抓取内网/本机地址被拒绝');
    }
    if (net.isIP(host)) {
        if (isPrivateIp(host))
            throw new Error('抓取内网/本机地址被拒绝');
        return parsed;
    }
    try {
        const rows = await (opts.lookupImpl ?? defaultLookup)(host);
        for (const row of rows) {
            if (row.address && isPrivateIp(row.address))
                throw new Error('抓取内网/本机地址被拒绝');
        }
    }
    catch (error) {
        if (error instanceof Error && error.message.includes('内网'))
            throw error;
        // DNS 失败交给真正的请求去报错
    }
    return parsed;
}
function shortName(url) {
    try {
        const parsed = new URL(url);
        const last = parsed.pathname.split('/').filter(Boolean).pop();
        if (!last)
            return parsed.hostname;
        return decodeURIComponent(last).slice(0, 80);
    }
    catch {
        return url.slice(0, 80);
    }
}
async function readLimited(response, maxBytes) {
    if (!response.body)
        return Buffer.alloc(0);
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
        while (total < maxBytes) {
            const { value, done } = await reader.read();
            if (done)
                break;
            if (!value)
                continue;
            chunks.push(value);
            total += value.byteLength;
        }
    }
    finally {
        if (total >= maxBytes) {
            try {
                await reader.cancel();
            }
            catch { /* ignore */ }
        }
    }
    return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), Math.min(total, maxBytes));
}
function cleanJina(raw, url) {
    const lines = raw.split(/\r?\n/);
    let title = '';
    let bodyStart = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (line.startsWith('Title:')) {
            title = line.slice(6).trim();
            bodyStart = i + 1;
            continue;
        }
        if (line.startsWith('URL Source:') || line.startsWith('Published Time:') || line.startsWith('Warning:')) {
            bodyStart = i + 1;
            continue;
        }
        if (line.startsWith('Markdown Content:')) {
            bodyStart = i + 1;
            break;
        }
        if (line !== '')
            break;
    }
    const text = lines.slice(bodyStart).join('\n').trim();
    return { title: title || shortName(url), text };
}
export class Fetcher {
    timeoutMs;
    cacheSize;
    cacheTtlMs;
    maxBytes;
    jinaFallback;
    firecrawlApiKey;
    allowPrivateHosts;
    fetchImpl;
    lookupImpl;
    cache = new Map();
    constructor(opts = {}) {
        this.timeoutMs = opts.timeoutMs ?? 12_000;
        this.cacheSize = opts.cacheSize ?? 48;
        this.cacheTtlMs = opts.cacheTtlMs ?? 10 * 60_000;
        this.maxBytes = opts.maxBytes ?? 5 * 1024 * 1024;
        this.jinaFallback = opts.jinaFallback !== false;
        this.firecrawlApiKey = opts.firecrawlApiKey ?? '';
        this.allowPrivateHosts = opts.allowPrivateHosts === true;
        this.fetchImpl = opts.fetchImpl ?? globalThis.fetch.bind(globalThis);
        this.lookupImpl = opts.lookupImpl ?? defaultLookup;
    }
    clearCache() {
        this.cache.clear();
    }
    async get(url, opts = {}) {
        const raw = String(url ?? '').trim();
        try {
            await assertPublicUrl(raw, { allowPrivateHosts: this.allowPrivateHosts, lookupImpl: this.lookupImpl });
        }
        catch (error) {
            return this.errorResult(raw, raw, error instanceof Error ? error.message : String(error), 'direct');
        }
        if (!opts.fresh) {
            const cached = this.cache.get(raw);
            if (cached && Date.now() - cached.at < this.cacheTtlMs) {
                return { ...cached.result, cached: true };
            }
        }
        let best = await this.fetchDirect(raw, opts.signal, opts.maxBytes ?? this.maxBytes);
        const kind = best.meta?.kind;
        const canFallback = kind !== 'pdf' && kind !== 'image' && kind !== 'binary';
        // 跳回首页/软 404 说明原链接已失效，Jina / Firecrawl 拿到的也是同一个失效页面，不再浪费重试时间
        const skipFallback = kind === 'redirect-root' || kind === 'soft-404';
        if (canFallback && !skipFallback && (best.error || best.text.length < 200)) {
            if (this.jinaFallback) {
                const jina = await this.fetchJina(raw, opts.signal);
                if (jina.text.length > best.text.length)
                    best = jina;
            }
            if (this.firecrawlApiKey && best.text.length < 200) {
                const firecrawl = await this.fetchFirecrawl(raw, opts.signal);
                if (firecrawl.text.length > best.text.length)
                    best = firecrawl;
            }
        }
        this.remember(raw, best);
        return best;
    }
    remember(url, result) {
        if (this.cacheSize <= 0 || result.text.length === 0)
            return;
        if (this.cache.size >= this.cacheSize) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined)
                this.cache.delete(oldest);
        }
        this.cache.delete(url);
        this.cache.set(url, { at: Date.now(), result });
    }
    errorResult(url, finalUrl, error, source, extra = {}) {
        return { url, finalUrl, title: shortName(finalUrl || url), text: '', source, error, ...extra };
    }
    async fetchDirect(url, signal, maxBytes) {
        const { controller, cleanup, timedOut } = linkedAbort(this.timeoutMs, signal);
        try {
            let current = url;
            let response;
            for (let hop = 0; hop <= 5; hop++) {
                await assertPublicUrl(current, { allowPrivateHosts: this.allowPrivateHosts, lookupImpl: this.lookupImpl });
                response = await this.fetchImpl(current, {
                    method: 'GET',
                    redirect: 'manual',
                    headers: {
                        ...DEFAULT_HEADERS,
                        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,application/pdf;q=0.7,*/*;q=0.6',
                    },
                    signal: controller.signal,
                });
                if ([301, 302, 303, 307, 308].includes(response.status)) {
                    const location = response.headers.get('location');
                    if (!location)
                        break;
                    try {
                        await response.body?.cancel();
                    }
                    catch { /* ignore */ }
                    current = new URL(location, current).toString();
                    response = undefined;
                    continue;
                }
                break;
            }
            if (!response)
                return this.errorResult(url, current, '重定向次数过多（>5）', 'direct');
            const finalUrl = current;
            const contentType = (response.headers.get('content-type') ?? '').toLowerCase();
            if (contentType.startsWith('image/')) {
                return this.errorResult(url, finalUrl, `这是图片（${contentType}），没有可读文字`, 'direct', {
                    contentType, status: response.status, meta: { kind: 'image' },
                });
            }
            if (response.status >= 400) {
                try {
                    await response.body?.cancel();
                }
                catch { /* ignore */ }
                return this.errorResult(url, finalUrl, `HTTP ${response.status} ${response.statusText}`.trim(), 'direct', {
                    contentType, status: response.status,
                });
            }
            if (isRedirectToSiteRoot(url, finalUrl)) {
                try {
                    await response.body?.cancel();
                }
                catch { /* ignore */ }
                return this.errorResult(url, finalUrl, `原链接重定向到站点首页（${finalUrl}），疑似已失效`, 'direct', {
                    contentType, status: response.status, meta: { kind: 'redirect-root', redirectedTo: finalUrl },
                });
            }
            const buffer = await readLimited(response, maxBytes);
            const head = buffer.subarray(0, Math.min(8, buffer.length));
            if (isPdfResponse(finalUrl, contentType, head)) {
                try {
                    const pdf = await pdfToText(buffer);
                    return {
                        url, finalUrl, title: shortName(finalUrl), text: pdf.text, source: 'pdf',
                        contentType, status: response.status,
                        error: pdf.text ? undefined : 'PDF 里没有可提取的文字（可能是扫描件）',
                        meta: { kind: 'pdf', pages: pdf.pages },
                    };
                }
                catch (error) {
                    return this.errorResult(url, finalUrl, `PDF 解析失败：${error instanceof Error ? error.message : String(error)}`, 'pdf', {
                        contentType, status: response.status, meta: { kind: 'pdf' },
                    });
                }
            }
            const textual = !contentType || /html|text|json|xml|javascript|rss|atom/.test(contentType);
            if (!textual) {
                return this.errorResult(url, finalUrl, `不是网页内容（content-type=${contentType}）`, 'direct', {
                    contentType, status: response.status, meta: { kind: 'binary' },
                });
            }
            const decoded = decodeBody(buffer, contentType);
            if (/html/i.test(contentType) || /^\s*<(?:!doctype\s+html|html)/i.test(decoded)) {
                const page = extractHtml(decoded, finalUrl);
                if (isSoftNotFoundTitle(page.title)) {
                    return this.errorResult(url, finalUrl, `页面是错误提示页（标题：${page.title.slice(0, 40)}），没有有效正文`, 'direct', {
                        contentType, status: response.status, title: page.title, meta: { kind: 'soft-404' },
                    });
                }
                return {
                    url, finalUrl, title: page.title, text: page.text, source: 'direct', contentType, status: response.status,
                    meta: {
                        kind: 'html',
                        description: page.description,
                        siteName: page.siteName,
                        publishedAt: page.publishedAt,
                    },
                };
            }
            if (/json/i.test(contentType) || /^\s*[[{]/.test(decoded)) {
                return {
                    url, finalUrl, title: shortName(finalUrl), text: flattenJson(decoded), source: 'direct',
                    contentType, status: response.status, meta: { kind: 'json' },
                };
            }
            return {
                url, finalUrl, title: shortName(finalUrl), text: decoded.trim(), source: 'direct',
                contentType, status: response.status, meta: { kind: 'text' },
            };
        }
        catch (error) {
            if (signal?.aborted) {
                const abort = new Error('已中断');
                abort.name = 'AbortError';
                throw abort;
            }
            const message = timedOut()
                ? `请求超时（${this.timeoutMs}ms）`
                : error instanceof Error
                    ? `${error.name === 'TypeError' ? '网络错误' : error.name}: ${error.message}`
                    : String(error);
            return this.errorResult(url, url, message, 'direct');
        }
        finally {
            cleanup();
        }
    }
    async fetchJina(url, signal) {
        try {
            const res = await requestText(`https://r.jina.ai/${url}`, {
                timeoutMs: Math.min(this.timeoutMs, 9000),
                signal,
                fetchImpl: this.fetchImpl,
                headers: { Accept: 'text/plain', 'X-Return-Format': 'markdown' },
            });
            if (!res.ok)
                return this.errorResult(url, url, `Jina Reader HTTP ${res.status}`, 'jina');
            const cleaned = cleanJina(res.text, url);
            return {
                url, finalUrl: url, title: cleaned.title, text: cleaned.text, source: 'jina',
                contentType: 'text/plain', status: res.status,
            };
        }
        catch (error) {
            if (signal?.aborted)
                return this.errorResult(url, url, '已中断', 'jina');
            if (isAbortError(error))
                return this.errorResult(url, url, '已中断', 'jina');
            return this.errorResult(url, url, `Jina Reader 失败：${error instanceof Error ? error.message : String(error)}`, 'jina');
        }
    }
    async fetchFirecrawl(url, signal) {
        try {
            const res = await requestText('https://api.firecrawl.dev/v2/scrape', {
                method: 'POST',
                timeoutMs: 18_000,
                signal,
                fetchImpl: this.fetchImpl,
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json',
                    Authorization: `Bearer ${this.firecrawlApiKey}`,
                },
                body: JSON.stringify({ url, formats: ['markdown'], onlyMainContent: true }),
            });
            if (!res.ok)
                return this.errorResult(url, url, `Firecrawl HTTP ${res.status}`, 'firecrawl');
            const json = JSON.parse(res.text);
            if (json.success === false) {
                return this.errorResult(url, url, `Firecrawl 失败：${json.code ?? ''} ${json.error ?? ''}`.trim().slice(0, 180), 'firecrawl');
            }
            const data = json.data ?? {};
            const markdown = typeof data.markdown === 'string' ? data.markdown : typeof data.content === 'string' ? data.content : '';
            const title = String(data.metadata?.title ?? '') || shortName(url);
            return {
                url, finalUrl: String(data.metadata?.sourceURL ?? url), title, text: markdown.trim(), source: 'firecrawl',
                contentType: 'text/markdown', status: res.status,
            };
        }
        catch (error) {
            return this.errorResult(url, url, `Firecrawl 失败：${error instanceof Error ? error.message : String(error)}`, 'firecrawl');
        }
    }
}
//# sourceMappingURL=fetcher.js.map