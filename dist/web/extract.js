/**
 * web/extract.ts —— 正文抽取：HTML → 干净文本 / JSON → 路径展平 / PDF → 文本 / 编码识别。
 */
import * as cheerio from 'cheerio';
import iconv from 'iconv-lite';
import { decodeEntities } from '../utils/http.js';
/** 从 content-type 或 HTML 头部 meta 里探测字符集。 */
export function detectCharset(buffer, contentType) {
    const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '');
    if (fromHeader)
        return fromHeader[1].toLowerCase();
    const head = Buffer.from(buffer.subarray(0, 4096)).toString('latin1');
    const metaCharset = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
    if (metaCharset)
        return metaCharset[1].toLowerCase();
    const metaHttp = /content\s*=\s*["'][^"']*charset\s*=\s*([\w-]+)/i.exec(head);
    if (metaHttp)
        return metaHttp[1].toLowerCase();
    return 'utf-8';
}
export function decodeBody(buffer, contentType) {
    const charset = detectCharset(buffer, contentType);
    if (!charset || charset === 'utf-8' || charset === 'utf8') {
        return new TextDecoder('utf-8').decode(buffer);
    }
    try {
        if (iconv.encodingExists(charset)) {
            return iconv.decode(Buffer.from(buffer), charset);
        }
    }
    catch {
        // fall through to utf-8
    }
    return new TextDecoder('utf-8').decode(buffer);
}
function htmlFragmentToText(html) {
    let text = html
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|section|article|li|ul|ol|h[1-6]|tr|blockquote|pre|figure|figcaption|dd|dt|dl|header|footer|main|aside|table)>/gi, '\n')
        .replace(/<(?:td|th)[^>]*>/gi, ' | ')
        .replace(/<\/(?:td|th)>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');
    text = decodeEntities(text);
    const lines = [];
    let previous = '';
    for (const raw of text.split('\n')) {
        const line = raw.replace(/[ \t\u00a0\u3000]+/g, ' ').trim();
        if (!line)
            continue;
        if (line === previous)
            continue;
        lines.push(line);
        previous = line;
    }
    return lines.join('\n');
}
const STRIP_SELECTORS = [
    'script', 'style', 'noscript', 'svg', 'iframe', 'canvas', 'template',
    'form', 'button', 'select', 'textarea',
    'nav', 'footer', 'aside',
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[aria-hidden="true"]',
    '.ad', '.ads', '.advert', '.advertisement', '.sidebar', '.comment', '.comments',
    '.cookie', '.share', '.related', '.recommend',
].join(', ');
const CONTENT_SELECTORS = [
    'article', 'main', '[role="main"]',
    '#content', '#main', '#article', '#post', '#js_content',
    '.article', '.article-content', '.article-body', '.post-content', '.entry-content',
    '.content', '.markdown-body', '.rich_media_content', '.story-body',
];
function metaContent($, selectors) {
    for (const selector of selectors) {
        const value = $(selector).first().attr('content');
        if (value && value.trim())
            return value.trim();
    }
    return '';
}
export function extractHtml(html, url) {
    const $ = cheerio.load(html);
    const ogTitle = metaContent($, ['meta[property="og:title"]', 'meta[name="twitter:title"]']);
    const title = (ogTitle || $('title').first().text() || '').replace(/\s+/g, ' ').trim() || url;
    const description = metaContent($, [
        'meta[name="description"]', 'meta[property="og:description"]', 'meta[name="twitter:description"]',
    ]);
    const siteName = metaContent($, ['meta[property="og:site_name"]', 'meta[name="application-name"]']);
    const publishedAt = metaContent($, [
        'meta[property="article:published_time"]', 'meta[name="pubdate"]', 'meta[name="publishdate"]',
        'meta[name="date"]', 'meta[itemprop="datePublished"]',
    ]) || $('time[datetime]').first().attr('datetime') || '';
    $(STRIP_SELECTORS).remove();
    const bodyHtml = $('body').html() ?? html;
    const bodyText = htmlFragmentToText(bodyHtml);
    // 在显式正文容器（article/main/#content/...）里取文本最多的那个；
    // 如果显式容器还不如 body 的 30%，说明页面没有语义化结构，退回 body。
    let bestHtml = bodyHtml;
    let bestText = bodyText;
    let bestExplicitLength = 0;
    for (const selector of CONTENT_SELECTORS) {
        $(selector).each((_, element) => {
            const candidateHtml = $(element).html() ?? '';
            const candidateText = htmlFragmentToText(candidateHtml);
            if (candidateText.length > bestExplicitLength) {
                bestExplicitLength = candidateText.length;
                bestHtml = candidateHtml;
                bestText = candidateText;
            }
        });
    }
    if (bestExplicitLength < Math.max(140, bodyText.length * 0.3)) {
        bestHtml = bodyHtml;
        bestText = bodyText;
    }
    void bestHtml;
    const text = bestText;
    return {
        title,
        text,
        ...(description ? { description } : {}),
        ...(siteName ? { siteName } : {}),
        ...(publishedAt ? { publishedAt } : {}),
    };
}
/** 把 JSON 接口响应展平成「路径: 值」，比一整行转义文本好读得多。 */
export function flattenJson(raw) {
    let data;
    try {
        data = JSON.parse(raw);
    }
    catch {
        return raw;
    }
    const lines = [];
    const walk = (node, prefix, depth) => {
        if (lines.length > 400 || depth > 6)
            return;
        if (node === null || node === undefined || node === '')
            return;
        if (Array.isArray(node)) {
            const limit = Math.min(node.length, 30);
            for (let i = 0; i < limit; i++)
                walk(node[i], `${prefix}[${i}]`, depth + 1);
            if (node.length > limit)
                lines.push(`${prefix}: …（共 ${node.length} 项）`);
            return;
        }
        if (typeof node === 'object') {
            for (const [key, value] of Object.entries(node)) {
                walk(value, prefix ? `${prefix}.${key}` : key, depth + 1);
            }
            return;
        }
        let text = String(node).replace(/\\n/g, '\n');
        if (text.length > 1200)
            text = `${text.slice(0, 1200)}…`;
        lines.push(`${prefix}: ${text}`);
    };
    walk(data, '', 0);
    return lines.join('\n');
}
export function isPdfResponse(url, contentType, head) {
    if (/pdf/i.test(contentType || ''))
        return true;
    const signature = Buffer.from(head.subarray(0, 5)).toString('latin1');
    if (signature === '%PDF-')
        return true;
    return /\.pdf$/i.test(url.split('?')[0]);
}
/** PDF → 纯文本（unpdf，延迟加载，避免启动开销）。 */
export async function pdfToText(buffer) {
    const { extractText } = await import('unpdf');
    const result = await extractText(new Uint8Array(buffer), { mergePages: true });
    const text = typeof result.text === 'string' ? result.text : result.text.join('\n');
    return { text: text.replace(/\n{3,}/g, '\n\n').trim(), pages: Number(result.totalPages ?? 0) };
}
//# sourceMappingURL=extract.js.map