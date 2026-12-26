/**
 * search/fuse.ts —— URL 归一化、查询清洗/改写、加权 RRF 融合与域名多样性。
 *
 * 三个关键点：
 *   1. URL 归一化：解开百度 /link、Bing /ck/a、DDG uddg、搜狗 /link 等跳转，
 *      去掉 utm 等跟踪参数；否则同一页面在五个引擎里会被当成五个不同 URL；
 *   2. 加权 RRF（K=60）：每个引擎有自己的可信度权重，多引擎同时命中的结果额外加成；
 *      RRF 只吃名次不吃分数，不同引擎的分数量纲无需对齐；
 *   3. 域名多样性：同一域名最多占 maxPerDomain 席，避免一个站刷屏。
 */
import { decodeEntities, stripTags } from '../utils/http.js';
export const RRF_K = 60;
// ───────────────────────────── URL 归一化 ─────────────────────────────
function tryDecodeBase64Url(value) {
    if (!value.startsWith('a1'))
        return '';
    try {
        const raw = value.slice(2).replace(/-/g, '+').replace(/_/g, '/');
        const padded = raw + '='.repeat((4 - (raw.length % 4)) % 4);
        return Buffer.from(padded, 'base64').toString('utf8');
    }
    catch {
        return '';
    }
}
/**
 * 把结果 URL 里能解开的跳转链接解开（返回绝对 URL）。
 * 解不开的原样返回（仍是可访问的跳转链接）。
 */
export function unwrapRedirectUrl(input) {
    if (!input)
        return '';
    let href = input.trim();
    if (href.startsWith('//'))
        href = `https:${href}`;
    try {
        const url = new URL(href);
        const host = url.hostname.toLowerCase();
        if ((host === 'duckduckgo.com' || host.endsWith('.duckduckgo.com')) && url.pathname.startsWith('/l/')) {
            const target = url.searchParams.get('uddg');
            if (target)
                return unwrapRedirectUrl(decodeURIComponent(target));
        }
        if (host.endsWith('bing.com') && url.pathname.startsWith('/ck/')) {
            const target = tryDecodeBase64Url(url.searchParams.get('u') ?? '');
            if (target && /^https?:\/\//i.test(target))
                return unwrapRedirectUrl(target);
        }
        if (host.endsWith('baidu.com') && url.pathname.startsWith('/link')) {
            const target = url.searchParams.get('url');
            if (target && /^https?:\/\//i.test(target))
                return unwrapRedirectUrl(decodeURIComponent(target));
        }
        if (host.endsWith('sogou.com') && url.pathname.startsWith('/link')) {
            const target = url.searchParams.get('url');
            if (target && /^https?:\/\//i.test(target))
                return unwrapRedirectUrl(decodeURIComponent(target));
        }
        return url.toString();
    }
    catch {
        return href;
    }
}
const TRACKING_PARAMS = new Set([
    'spm', 'from', 'source', 'ref', 'referer', 'referrer', 'share', 'share_source',
    'share_medium', 'share_plat', 'share_tag', 'timestamp', 'vd_source', 'is_story_h5',
    'fbclid', 'gclid', 'msclkid', 'mc_cid', 'mc_eid', 'igshid', 'yclid',
]);
/** 去重键：host(不带 www) + path(去尾斜杠) + 必要 query，去掉 #hash 与跟踪参数。 */
export function normalizeUrl(raw) {
    if (!raw)
        return '';
    const absolute = unwrapRedirectUrl(raw);
    let url;
    try {
        url = new URL(absolute);
    }
    catch {
        return '';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        return '';
    let host = url.hostname.toLowerCase();
    if (host.startsWith('www.'))
        host = host.slice(4);
    const kept = [];
    for (const [key, value] of url.searchParams.entries()) {
        const lower = key.toLowerCase();
        if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower))
            continue;
        kept.push([key, value]);
    }
    kept.sort(([a], [b]) => a.localeCompare(b));
    const search = kept.length > 0 ? `?${new URLSearchParams(kept).toString()}` : '';
    const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    return `${host}${pathname}${search}`;
}
export function domainOf(url) {
    try {
        return new URL(url.startsWith('//') ? `https:${url}` : url).hostname.toLowerCase().replace(/^www\./, '');
    }
    catch {
        return '';
    }
}
// ───────────────────────────── 查询清洗 / 改写 ─────────────────────────────
const QUOTES_RE = /["“”「」『』《》'`]/g;
const NOISE_RE = /(原视频|原版|出处|是什么梗|什么梗|这个词|链接)/g;
export function cleanQuery(query) {
    const text = query.replace(QUOTES_RE, ' ').replace(NOISE_RE, ' ').replace(/\s+/g, ' ').trim();
    return text || query.trim();
}
const STOP_WORDS = new Set([
    '的', '了', '吗', '呢', '啊', '呀', '吧', '是', '在', '和', '与', '及', '或',
    '什么', '什么意思', '是什么', '啥', '啥意思', '怎么', '怎么办', '如何', '为什么',
    '哪个', '哪些', '哪里', '谁', '介绍', '一下', '请问', '帮我', '查', '查一下', '搜', '搜索',
    '最新', '现在', '目前', '今年', '今天',
    'the', 'a', 'an', 'of', 'is', 'are', 'what', 'how', 'why', 'who', 'which', 'to', 'in', 'on', 'for', 'and', 'or',
]);
/** 中文停用词常粘在实体词上（如「的价格是什么」），按子串剥离后再分 token。 */
const CJK_STOP_PARTS = [
    '什么意思', '是什么', '为什么', '怎么办', '什么', '怎么', '如何', '哪个', '哪些', '哪里',
    '介绍', '一下', '请问', '帮我', '查一下', '搜索', '最新', '现在', '目前', '今年', '今天',
    '的', '了', '吗', '呢', '啊', '呀', '吧', '是', '和', '与', '及', '或', '谁', '查', '搜',
];
export function rewriteQuery(query) {
    const tokens = [];
    for (const rawPart of cleanQuery(query).split(/[\s，,。.、？?！!：:；;（）()\[\]【】"“”]+/)) {
        const part = rawPart.trim();
        if (!part)
            continue;
        if (STOP_WORDS.has(part.toLowerCase()))
            continue;
        let pieces = [part];
        if (/[\u4e00-\u9fff]/.test(part)) {
            let stripped = part;
            for (const word of CJK_STOP_PARTS)
                stripped = stripped.split(word).join(' ');
            pieces = stripped.split(/\s+/);
        }
        for (const piece of pieces) {
            const token = piece.trim();
            if (token && !STOP_WORDS.has(token.toLowerCase()))
                tokens.push(token);
        }
    }
    if (tokens.length === 0)
        return '';
    const alt = tokens.slice(0, 4).join(' ');
    return alt !== query.trim() ? alt : '';
}
export function fuse(batches, topK = 8, opts = {}) {
    const buckets = new Map();
    for (const batch of batches) {
        for (const hit of batch.hits ?? []) {
            if (!hit || !hit.url || !/^https?:\/\//i.test(hit.url))
                continue;
            const key = normalizeUrl(hit.url);
            if (!key)
                continue;
            const rank = Math.max(1, Math.floor(hit.rank || 1));
            let bucket = buckets.get(key);
            if (!bucket) {
                bucket = { meta: { ...hit, engines: [] }, bestRank: rank, ranks: [], engines: new Set() };
                buckets.set(key, bucket);
            }
            bucket.ranks.push({ engine: batch.engine, weight: batch.weight, rank });
            bucket.engines.add(batch.engine);
            bucket.bestRank = Math.min(bucket.bestRank, rank);
            if ((hit.snippet ?? '').length > (bucket.meta.snippet ?? '').length && hit.engine === batch.engine) {
                bucket.meta.snippet = hit.snippet;
            }
            if ((hit.title ?? '').length > (bucket.meta.title ?? '').length * 1.5 && hit.engine === batch.engine) {
                bucket.meta.title = hit.title;
            }
            if (hit.publishedAt && !bucket.meta.publishedAt)
                bucket.meta.publishedAt = hit.publishedAt;
        }
    }
    const fused = [];
    for (const bucket of buckets.values()) {
        const engines = [...bucket.engines].sort();
        const rrf = bucket.ranks.reduce((sum, item) => sum + item.weight / (RRF_K + item.rank), 0);
        const score = rrf * 100 + 4 * (engines.length - 1);
        const meta = bucket.meta;
        meta.rank = bucket.bestRank;
        meta.score = Math.round(score * 1000) / 1000;
        meta.engines = engines;
        meta.snippet = (meta.snippet ?? '').trim().slice(0, 340);
        meta.title = (meta.title ?? '').trim() || meta.url;
        fused.push(meta);
    }
    fused.sort((a, b) => b.score - a.score || a.rank - b.rank);
    const cap = opts.maxPerDomain ?? 3;
    if (cap <= 0)
        return fused.slice(0, topK);
    const picked = [];
    const overflow = [];
    const perDomain = new Map();
    for (const hit of fused) {
        const domain = domainOf(hit.url) || 'unknown';
        const count = perDomain.get(domain) ?? 0;
        if (count >= cap) {
            overflow.push(hit);
            continue;
        }
        perDomain.set(domain, count + 1);
        picked.push(hit);
        if (picked.length >= topK)
            break;
    }
    if (picked.length < topK) {
        for (const hit of overflow) {
            picked.push(hit);
            if (picked.length >= topK)
                break;
        }
    }
    return picked.slice(0, topK);
}
/** 清洗 RSS/HTML 片段里的标签与实体（供 provider 用）。 */
export function cleanSnippet(input) {
    return stripTags(decodeEntities(input || '')).slice(0, 320);
}
//# sourceMappingURL=fuse.js.map