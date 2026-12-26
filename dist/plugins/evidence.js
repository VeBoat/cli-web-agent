const URL_RE = /https?:\/\/[^\s<>"'）)】」》，。；]+/g;
// 注意量词顺序：「亿元 / 万亿 / 亿股 / 万人」要排在「亿 / 万 / 元」之前，否则会被截短
const NUM_RE = /\d+(?:[.,]\d+)?\s*(?:万亿|亿元|亿股|万人|亿|万|%|％|倍|美元|港元|元)/g;
function normalizeLink(url) {
    return url.trim().replace(/[.,;:!?，。；：！？、)】」》"'）]+$/g, '').toLowerCase();
}
function normalizeNumber(token) {
    return token.replace(/[\s,，]/g, '').toLowerCase();
}
function compact(text) {
    return text.replace(/[\s,，]/g, '').toLowerCase();
}
export const evidencePlugin = {
    name: 'evidence',
    apply(ctx, config = {}) {
        const enabled = config.enabled !== false;
        let urls = new Set();
        let corpus = [];
        ctx.on('turn/start', () => {
            urls = new Set();
            corpus = [];
        });
        ctx.on('tool/result', (result) => {
            const text = String(result?.content ?? '');
            if (!text)
                return;
            corpus.push(text);
            for (const match of text.match(URL_RE) ?? [])
                urls.add(normalizeLink(match));
        });
        ctx.on('answer/verify', (payload, next) => {
            const answer = String(payload?.answer ?? '').trim();
            if (!enabled || !answer || corpus.length === 0) {
                if (payload && typeof payload === 'object')
                    payload.evidence = { ok: true, checked: false };
                return next(payload);
            }
            const body = compact(corpus.join('\n'));
            const badLinks = [];
            for (const match of answer.match(URL_RE) ?? []) {
                const normalized = normalizeLink(match);
                if (!urls.has(normalized))
                    badLinks.push(match.replace(/[.,;:!?，。；：！？、)】」》"'）]+$/g, ''));
            }
            const badNumbers = [];
            for (const match of answer.match(NUM_RE) ?? []) {
                const token = normalizeNumber(match);
                if (token && !body.includes(token))
                    badNumbers.push(match.replace(/\s+/g, ' ').trim());
            }
            const uniqueLinks = [...new Set(badLinks)];
            const uniqueNumbers = [...new Set(badNumbers)];
            if (uniqueLinks.length === 0 && uniqueNumbers.length === 0) {
                payload.evidence = { ok: true };
                return next(payload);
            }
            const lines = ['', '─── 证据核查（自动）───'];
            if (uniqueNumbers.length > 0) {
                lines.push('以下数字没有在本轮检索材料（搜索摘要 + 抓取正文）中直接出现，可能是推算或记忆，引用前请留意：');
                lines.push(`  ${uniqueNumbers.slice(0, 8).join('、')}`);
            }
            if (uniqueLinks.length > 0) {
                lines.push('以下链接不在本轮检索结果与抓取记录里，请确认来源：');
                for (const link of uniqueLinks.slice(0, 5))
                    lines.push(`  ${link}`);
            }
            lines.push('（核查口径：本轮 web_search 返回的摘要 + web_fetch 抓到的正文）');
            payload.answer = `${answer}\n${lines.join('\n')}`;
            payload.evidence = { ok: false, badLinks: uniqueLinks, badNumbers: uniqueNumbers };
            return next(payload);
        });
    },
};
//# sourceMappingURL=evidence.js.map