import { curlFetch } from './media.js';
const LOOKUP = 'https://lookup.dbpedia.org/api/search';
const USER_AGENT = 'cli-web-agent/2.0 (bench entity lookup)';
const MAX_PHRASES = 3;
const MAX_RESULTS = 5;
const CONNECTORS = new Set(['of', 'the', 'and', 'for', 'in', 'on', 'at', 'de', 'la', 'von', 'van', 'da', 'du', 'al']);
const LABEL_STOP = new Set(['of', 'the', 'and', 'for', 'in', 'on', 'at', 'de', 'la', 'von', 'van', 'da', 'du', 'al', 'a', 'an']);
const SENTENCE_STOP = new Set([
    'The', 'A', 'An', 'What', 'Who', 'Which', 'Where', 'When', 'Why', 'How', 'Identify', 'Find', 'List',
    'Please', 'In', 'On', 'At', 'Of', 'Start', 'Using', 'Some', 'This', 'That', 'It', 'He', 'She', 'They',
    'We', 'I', 'If', 'From', 'With', 'During', 'After', 'Before', 'Between', 'Among', 'Under', 'Over',
    'To', 'For', 'And', 'But', 'One', 'Two', 'Suppose', 'Assume', 'Consider', 'Give', 'Name', 'Tell',
    // 句首/从句首的虚词、连接副词与常见动词（避免当成实体名）
    'Furthermore', 'Moreover', 'However', 'Additionally', 'Meanwhile', 'Therefore', 'Thus', 'Hence',
    'Overall', 'Instead', 'Besides', 'Also', 'Then', 'Next', 'Finally', 'First', 'Second', 'Third',
    'Last', 'Recently', 'Typically', 'Generally', 'Specifically', 'Notably', 'Importantly',
    'Interestingly', 'According', 'Unlike', 'Despite', 'Although', 'While', 'Whereas', 'Because',
    'Since', 'Unless', 'Both', 'Each', 'Every', 'All', 'Many', 'Most', 'No', 'Not', 'Only', 'Other',
    'Another', 'Such', 'These', 'Those', 'Its', 'Their', 'His', 'Her', 'Our', 'Your', 'My', 'Based',
    'Given', 'Following', 'Including', 'Excluding', 'Regarding', 'Concerning', 'Here', 'There',
    'Date', 'Format', 'Note', 'Step', 'Example', 'Question', 'Answer', 'Source', 'Table', 'Figure',
]);
const MONTHS = new Set([
    'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
    'October', 'November', 'December',
]);
// 单字实体里明显不是题面主体的词（颜色、连接副词等）
const JUNK_SINGLE = new Set([
    'furthermore', 'moreover', 'however', 'based', 'white', 'black', 'red', 'green', 'blue', 'yellow',
    'orange', 'purple', 'pink', 'brown', 'grey', 'gray', 'white', 'colour', 'color',
]);
const QUERY_STOP = new Set([
    'how', 'many', 'much', 'who', 'what', 'when', 'where', 'which', 'why', 'does', 'did', 'is', 'are',
    'was', 'were', 'the', 'of', 'most', 'number', 'list', 'first', 'last', 'name', 'find', 'identify',
]);
function first(value) {
    if (Array.isArray(value))
        return String(value[0] ?? '');
    return value === undefined || value === null ? '' : String(value);
}
function errText(error) {
    return error instanceof Error ? error.message : String(error);
}
function remainingMs(opts) {
    if (!opts.deadline)
        return 9000;
    return Math.max(0, opts.deadline - Date.now());
}
/** 去掉 DBpedia 高亮标记（`<B>` 等）与常见 HTML 实体。 */
export function stripLookupMarkup(input) {
    return String(input ?? '')
        .replace(/<[^>]+>/g, '')
        .replace(/&quot;/g, '"')
        .replace(/&#39;|&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/\s+/g, ' ')
        .trim();
}
/** 是否为以英文为主、适合查询英文维基数据的题面。 */
export function isEnglishKnowledgeQuestion(question) {
    const text = String(question ?? '');
    const latin = (text.match(/[A-Za-z]/g) ?? []).length;
    const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length;
    if (latin < 24)
        return false;
    return cjk === 0 || latin >= cjk * 2;
}
function nameTokens(text) {
    return stripLookupMarkup(text)
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
        .split(/\s+/)
        .filter((token) => token.length >= 2 && !LABEL_STOP.has(token));
}
function tokenInSet(token, hay) {
    if (hay.has(token))
        return true;
    const stem = token.replace(/(?:ies|es|s)$/, '');
    if (stem.length >= 3 && hay.has(stem))
        return true;
    if (/^(?:ies|es|s)$/.test(token) || token.length < 4)
        return false;
    for (const item of hay) {
        if (item.length < 4)
            continue;
        if (item.startsWith(stem) || token.startsWith(item.replace(/(?:ies|es|s)$/, '')))
            return true;
    }
    return false;
}
/**
 * 从题面与查询里提取适合做实体检索的名词短语：
 * 引号内短语 → 连续首字母大写词组（允许 of/and/for 等连接词）→ 规划出的短英文查询。
 */
export function extractLookupPhrases(question, queries = []) {
    const out = [];
    const push = (raw) => {
        const text = String(raw ?? '')
            .replace(/[“”‘’"']/g, '')
            .replace(/\s+/g, ' ')
            .replace(/^[\s.,;:]+|[\s.,;:]+$/g, '')
            .trim();
        if (text.length < 2 || text.length > 80)
            return;
        if (!/[A-Za-z]/.test(text))
            return;
        // 单个小写词多是被引用的检索词/普通词（如 "migrate"），不是实体名
        if (!/\s/.test(text) && text === text.toLowerCase())
            return;
        // 占位符与全大写代号（如 Person A、Sports Season B、MM YYYY）不是可查实体
        if (/\b(?:person|player|team|season|city|country|company|character|school|club|event|place|location)\s+[A-Z0-9]\b/i.test(text))
            return;
        if (/^[A-Z0-9]{2,}(?:\s+[A-Z0-9]{2,})+$/.test(text))
            return;
        if (out.some((item) => item.toLowerCase() === text.toLowerCase()))
            return;
        if (out.length < MAX_PHRASES)
            out.push(text);
    };
    const text = String(question ?? '').replace(/!\[[^\]]*\]\([^)]*\)/g, ' ');
    for (const match of text.matchAll(/[“"'‘]([^“”"'‘’]{2,60})[”"'’]/g))
        push(match[1]);
    const tokens = text.replace(/[^A-Za-z0-9'&.-]+/g, ' ').split(/\s+/).filter(Boolean);
    let run = [];
    const flush = () => {
        while (run.length > 0 && CONNECTORS.has(run[run.length - 1].toLowerCase()))
            run.pop();
        while (run.length > 0 && SENTENCE_STOP.has(run[0]))
            run.shift();
        // 去掉尾部被连接词带上的月份（如 "UAE on May" → "UAE"）
        while (run.length > 1 && MONTHS.has(run[run.length - 1])) {
            run.pop();
            if (run.length > 0 && CONNECTORS.has(run[run.length - 1].toLowerCase()))
                run.pop();
        }
        if (run.length >= 2 || (run.length === 1 && run[0].length >= 4))
            push(run.join(' '));
        run = [];
    };
    for (const token of tokens) {
        const capitalized = /^[A-Z][A-Za-z0-9'&.-]*$/.test(token);
        const connector = CONNECTORS.has(token.toLowerCase());
        if (capitalized || (connector && run.length > 0)) {
            run.push(token);
        }
        else {
            flush();
        }
    }
    flush();
    for (const query of queries.slice(0, 8)) {
        const clean = String(query ?? '').replace(/\s+/g, ' ').trim();
        if (!clean || !/^[A-Za-z0-9\s'&.,:-]+$/.test(clean))
            continue;
        const words = clean.split(' ').filter(Boolean);
        if (words.length === 0 || words.length > 4)
            continue;
        if (words.some((word) => QUERY_STOP.has(word.toLowerCase())))
            continue;
        push(clean);
    }
    return out;
}
/**
 * 从 Lookup 结果里挑出与题面/查询词面高度吻合的实体（至少一半词元在题面出现）。
 * 排序优先级：词元覆盖率 → 匹配词元数（更具体）→ 维基引用量。
 */
export function pickDbpediaEntities(docs, context, maxEntities = 2) {
    const hay = new Set(nameTokens(context));
    const picked = new Map();
    for (const doc of docs) {
        const resource = first(doc.resource).trim();
        const label = stripLookupMarkup(first(doc.label));
        if (!resource || !label)
            continue;
        if (/^(?:person|player|team|season|city|country|company|character|school|club|event|place|location)\s+[A-Z0-9]$/i.test(label))
            continue;
        const tokens = nameTokens(label);
        if (tokens.length === 0 || tokens.length > 8)
            continue;
        if (tokens.length === 1 && JUNK_SINGLE.has(tokens[0]))
            continue;
        if (/^[A-Z0-9]{2,}(?:\s+[A-Z0-9]{2,})+$/.test(label))
            continue;
        const matchedTokens = tokens.filter((token) => tokenInSet(token, hay)).length;
        const coverage = matchedTokens / tokens.length;
        if (matchedTokens === 0 || coverage < 0.5)
            continue;
        if (tokens.length === 1 && tokens[0].length < 4)
            continue;
        const typeName = stripLookupMarkup(first(doc.typeName)).slice(0, 80);
        const comment = stripLookupMarkup(first(doc.comment)).slice(0, 400);
        if (!typeName && !comment)
            continue;
        const refCount = Number(first(doc.refCount)) || 0;
        const entity = { resource, label, typeName, comment, matchedTokens, coverage, refCount };
        const prev = picked.get(resource);
        if (!prev || entity.coverage > prev.coverage || (entity.coverage === prev.coverage && entity.comment.length > prev.comment.length)) {
            picked.set(resource, entity);
        }
    }
    const sorted = [...picked.values()].sort((a, b) => b.coverage - a.coverage
        || b.matchedTokens - a.matchedTokens
        || b.refCount - a.refCount);
    // 有「多词命中」的实体时，不再把单词命中的泛化实体塞进第二张卡（如 White House 之后的 White）
    const hasMultiWord = sorted.some((item) => item.matchedTokens >= 2);
    const filtered = hasMultiWord ? sorted.filter((item) => item.matchedTokens >= 2) : sorted;
    return filtered.slice(0, Math.max(1, maxEntities));
}
async function lookupPhrase(phrase, opts) {
    const budget = Math.min(6000, remainingMs(opts));
    if (budget < 800)
        return [];
    const url = `${LOOKUP}?query=${encodeURIComponent(phrase)}&format=JSON&maxResults=${MAX_RESULTS}`;
    const parse = (raw) => {
        try {
            const json = JSON.parse(raw);
            return Array.isArray(json?.docs) ? json.docs : [];
        }
        catch {
            return [];
        }
    };
    try {
        const res = await fetch(url, {
            headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
            signal: AbortSignal.timeout(budget),
        });
        if (!res.ok)
            return [];
        return parse(await res.text());
    }
    catch {
        // Node fetch 在部分网络环境下连接超时，退回系统 curl
        const left = Math.min(5000, remainingMs(opts));
        if (left < 1000)
            return [];
        const buf = await curlFetch(url, { timeoutMs: left, maxBytes: 512 * 1024 });
        return buf ? parse(buf.toString('utf8')) : [];
    }
}
function formatEntityDoc(entity) {
    const lines = [`DBpedia 维基实体卡：${entity.label}`];
    if (entity.typeName)
        lines.push(`类型：${entity.typeName}`);
    if (entity.comment)
        lines.push(`简介：${entity.comment}`);
    return {
        url: entity.resource,
        title: `${entity.label} - DBpedia`,
        text: lines.join('\n'),
        source: 'dbpedia',
    };
}
/**
 * 统一入口：英文题面 → 提取实体短语 → DBpedia Lookup → 高置信实体知识卡。
 * 返回 [] 表示不适用或接口不可用。
 */
export async function collectDbpediaDocs(question, queries = [], opts = {}) {
    if (!isEnglishKnowledgeQuestion(question))
        return [];
    const phrases = extractLookupPhrases(question, queries).slice(0, MAX_PHRASES);
    if (phrases.length === 0 || remainingMs(opts) < 1500)
        return [];
    opts.log?.(`[bench] DBpedia lookup：${JSON.stringify(phrases)}`);
    let docs = [];
    try {
        const results = await Promise.all(phrases.map((phrase) => lookupPhrase(phrase, opts)));
        docs = results.flat();
    }
    catch (error) {
        opts.log?.(`[bench] DBpedia lookup 失败：${errText(error).slice(0, 100)}`);
        return [];
    }
    const context = `${question}\n${queries.join('\n')}`;
    const entities = pickDbpediaEntities(docs, context, opts.maxEntities ?? 2);
    const out = entities.map(formatEntityDoc);
    if (out.length > 0) {
        opts.log?.(`[bench] DBpedia 实体 ${out.length} 个：${out.map((doc) => doc.title).join('；')}`);
    }
    else {
        opts.log?.(`[bench] DBpedia 无高置信实体（返回 ${docs.length} 条候选）`);
    }
    return out;
}
//# sourceMappingURL=knowledge.js.map