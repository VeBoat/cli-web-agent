/** 文本小工具：相似度、截断、日期格式化。 */
/** 归一化：小写、去空白、去标点。 */
export function normalizeForCompare(text) {
    return String(text ?? '')
        .toLowerCase()
        .replace(/[\s\u3000]+/g, '')
        .replace(/[，,。.、？！?!；;：:""''“”‘’（）()【】\[\]《》<>]/g, '');
}
/** 字符 bigram Dice 系数（0~1）。用于重复查询检测。 */
export function similarity(a, b) {
    const x = normalizeForCompare(a);
    const y = normalizeForCompare(b);
    if (!x || !y)
        return 0;
    if (x === y)
        return 1;
    if (x.length < 2 || y.length < 2)
        return x === y ? 1 : 0;
    const bigrams = new Map();
    for (let i = 0; i < x.length - 1; i++) {
        const gram = x.slice(i, i + 2);
        bigrams.set(gram, (bigrams.get(gram) ?? 0) + 1);
    }
    let overlap = 0;
    for (let i = 0; i < y.length - 1; i++) {
        const gram = y.slice(i, i + 2);
        const count = bigrams.get(gram) ?? 0;
        if (count > 0) {
            bigrams.set(gram, count - 1);
            overlap++;
        }
    }
    return (2 * overlap) / (x.length - 1 + (y.length - 1));
}
export function truncate(text, max, suffix = '…') {
    const value = String(text ?? '');
    if (value.length <= max)
        return value;
    if (max <= suffix.length)
        return value.slice(0, max);
    return value.slice(0, max - suffix.length) + suffix;
}
export function shortText(value, limit = 60) {
    const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
    const single = (text ?? '').replace(/\s+/g, ' ').trim();
    return single.length <= limit ? single : `${single.slice(0, Math.max(0, limit - 1))}…`;
}
//# sourceMappingURL=text.js.map