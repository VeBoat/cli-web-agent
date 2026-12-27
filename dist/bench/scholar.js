const OPENALEX = 'https://api.openalex.org';
const CROSSREF = 'https://api.crossref.org';
const MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
];
function errText(error) {
    return error instanceof Error ? error.message : String(error);
}
function remainingMs(opts) {
    if (!opts.deadline)
        return opts.timeoutMs ?? 7000;
    return Math.max(0, opts.deadline - Date.now());
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jsonCache = new Map();
async function getJson(url, opts, label = 'OpenAlex') {
    if (jsonCache.has(url))
        return jsonCache.get(url);
    let lastError = '';
    for (let attempt = 0; attempt < 3; attempt++) {
        const budget = Math.min(opts.timeoutMs ?? 7000, remainingMs(opts));
        if (budget < 800)
            break;
        let withKey = url;
        if (opts.apiKey)
            withKey += `${url.includes('?') ? '&' : '?'}api_key=${encodeURIComponent(opts.apiKey)}`;
        try {
            const res = await fetch(withKey, {
                headers: {
                    Accept: 'application/json',
                    'User-Agent': 'cli-web-agent/2.0 (scholarly metadata lookup)',
                },
                signal: AbortSignal.timeout(budget),
            });
            if (res.status === 429 || res.status === 503 || res.status === 502) {
                lastError = `HTTP ${res.status}`;
                const waitMs = 350 * (attempt + 1);
                if (attempt < 2 && remainingMs(opts) > waitMs + 1200) {
                    await sleep(waitMs);
                    continue;
                }
                opts.log?.(`[bench] ${label} 限流/不可用（HTTP ${res.status}），跳过`);
                return null;
            }
            if (!res.ok) {
                if (res.status === 403)
                    opts.log?.(`[bench] ${label} 不可用（HTTP ${res.status}），跳过`);
                return null;
            }
            const json = await res.json();
            jsonCache.set(url, json);
            return json;
        }
        catch (error) {
            lastError = errText(error).slice(0, 100);
            if (attempt < 2 && remainingMs(opts) > 1600) {
                await sleep(300);
                continue;
            }
            opts.log?.(`[bench] ${label} 请求失败：${lastError}`);
            return null;
        }
    }
    if (lastError)
        opts.log?.(`[bench] ${label} 请求未成功：${lastError}`);
    return null;
}
/** 从 OpenAlex 反转索引还原摘要文本（截断到 maxChars）。 */
export function reconstructAbstract(inverted, maxChars = 1400) {
    if (!inverted || typeof inverted !== 'object')
        return '';
    const slots = [];
    for (const [word, positions] of Object.entries(inverted)) {
        if (!Array.isArray(positions))
            continue;
        for (const pos of positions) {
            if (typeof pos === 'number' && pos >= 0 && pos < 4000)
                slots[pos] = word;
        }
    }
    const text = slots.filter((item) => typeof item === 'string').join(' ').replace(/\s+/g, ' ').trim();
    return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}
function authorNames(authorships, limit = 10) {
    if (!Array.isArray(authorships))
        return [];
    const names = [];
    for (const item of authorships) {
        const a = item;
        const name = String(a?.author?.display_name || a?.display_name || '').trim();
        if (name && !names.includes(name))
            names.push(name);
        if (names.length >= limit)
            break;
    }
    return names;
}
/** 把公开日期/年份格式化成题面常见的「June 2024」样式。 */
export function monthYearLabel(date, year) {
    const raw = String(date ?? '');
    const m = /^(\d{4})-(\d{2})/.exec(raw);
    if (m) {
        const month = Number(m[2]);
        if (month >= 1 && month <= 12)
            return `${MONTHS[month - 1]} ${m[1]}`;
    }
    const y = /^\d{4}/.exec(raw)?.[0] || String(year ?? '').trim();
    return y;
}
/** 从英文题面中提取期刊/杂志名称片段（如 American Journal of Sociology）。 */
export function extractJournalNames(question) {
    const text = String(question ?? '').replace(/\s+/g, ' ');
    const re = /(?<![A-Za-z])((?:(?:[A-Z][A-Za-z&'’-]*\s+){1,4})?(?:Journal|Review|Quarterly|Letters|Transactions|Proceedings|Bulletin|Annals|Magazine)(?:\s+of\s+(?:[A-Z][A-Za-z&'’-]+\s*){1,6})?)/g;
    const out = [];
    let match;
    while ((match = re.exec(text)) !== null) {
        const name = match[1].replace(/[\s,;:.]+$/g, '').trim();
        if (name.length >= 8 && !out.some((item) => item.toLowerCase() === name.toLowerCase()))
            out.push(name);
        if (out.length >= 5)
            break;
    }
    return out;
}
/** 解析题面中的年份区间（from X to Y / between X and Y / X-Y / X至Y）。 */
export function extractYearRange(question) {
    const text = String(question ?? '');
    const patterns = [
        /from\s+(\d{4})\s+to\s+(\d{4})/i,
        /between\s+(\d{4})\s+and\s+(\d{4})/i,
        /(\d{4})\s*(?:-|–|—|~|to|至|到)\s*(\d{4})/i,
        /(\d{4})\s*年?\s*(?:到|至|-|–|—)\s*(\d{4})\s*年?/,
    ];
    for (const re of patterns) {
        const m = re.exec(text);
        if (!m)
            continue;
        let from = Number(m[1]);
        let to = Number(m[2]);
        if (from > to)
            [from, to] = [to, from];
        if (from >= 1800 && to <= 2100 && to - from <= 60)
            return { from, to };
    }
    return null;
}
/** 题面里引号括起来的必须词（如 "migrate"、"immigrate"）。 */
export function extractQuotedTerms(question) {
    const out = [];
    const re = /["“”'‘’]([^"“”'‘’\n]{2,48})["“”'‘’]/g;
    let match;
    while ((match = re.exec(String(question ?? ''))) !== null) {
        const term = match[1].replace(/\s+/g, ' ').trim();
        if (!term || /^https?:\/\//i.test(term))
            continue;
        if (!out.some((item) => item.toLowerCase() === term.toLowerCase()))
            out.push(term);
        if (out.length >= 6)
            break;
    }
    return out;
}
/** 标题是否命中题面要求的关键词（含词形变化：migrate → migrat… 命中 migration/migrant 等）。 */
export function titleMatchesTerms(title, terms) {
    const lower = String(title ?? '').toLowerCase();
    for (const term of terms) {
        const t = term.toLowerCase().trim();
        if (!t)
            continue;
        if (/^[a-z]+$/i.test(t)) {
            const stems = new Set([t]);
            if (t.endsWith('e'))
                stems.add(t.slice(0, -1));
            if (t.endsWith('ate'))
                stems.add(t.slice(0, -2));
            for (const stem of stems) {
                if (stem.length >= 4 && lower.includes(stem))
                    return true;
            }
        }
        else if (lower.includes(t)) {
            return true;
        }
    }
    return false;
}
function normalizeName(name) {
    return String(name ?? '')
        .toLowerCase()
        .replace(/^the\s+/, '')
        .replace(/&/g, 'and')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}
async function findSourceId(journal, opts) {
    const data = await getJson(`${OPENALEX}/sources?search=${encodeURIComponent(journal)}&per_page=5`, opts);
    const rows = Array.isArray(data?.results) ? data.results : [];
    const wanted = normalizeName(journal);
    let best = null;
    for (const row of rows) {
        const name = normalizeName(String(row?.display_name ?? ''));
        if (!name)
            continue;
        const score = name === wanted ? 3 : name.includes(wanted) || wanted.includes(name) ? 2 : 0;
        if (score > 0 && (!best || score > best.score))
            best = { row, score };
    }
    if (!best)
        return null;
    const shortId = String(best.row.id ?? '').split('/').pop() ?? '';
    if (!shortId)
        return null;
    return {
        id: shortId,
        name: String(best.row.display_name ?? journal),
        issn: String(best.row.issn_l ?? ''),
    };
}
/**
 * 期刊文章目录：对题面出现的每种期刊，拉取年份区间内的作品元数据，
 * 按题面引号词过滤标题后整理成结构化行（日期、标题、作者、卷期页）。
 */
export async function openAlexJournalDocs(question, opts = {}) {
    const journals = extractJournalNames(question);
    const range = extractYearRange(question);
    if (journals.length === 0 || !range)
        return [];
    const terms = extractQuotedTerms(question);
    const docs = [];
    for (const journal of journals.slice(0, 4)) {
        if (remainingMs(opts) < 2500)
            break;
        const source = await findSourceId(journal, opts);
        if (!source) {
            opts.log?.(`[bench] OpenAlex 未找到期刊：${journal}`);
            continue;
        }
        const filter = [
            `primary_location.source.id:${source.id}`,
            `from_publication_date:${range.from}-01-01`,
            `to_publication_date:${range.to}-12-31`,
        ].join(',');
        const lines = [];
        const pageParams = (pageNo) => new URLSearchParams({
            filter,
            per_page: '200',
            page: String(pageNo),
            select: 'id,doi,title,publication_date,publication_year,authorships,biblio,primary_location',
        });
        const firstPage = await getJson(`${OPENALEX}/works?${pageParams(1).toString()}`, opts);
        const rows0 = Array.isArray(firstPage?.results) ? firstPage.results : [];
        if (rows0.length === 0) {
            opts.log?.(`[bench] OpenAlex 期刊 ${source.name} 未返回作品`);
            continue;
        }
        const totalCount = Number(firstPage?.meta?.count ?? rows0.length) || rows0.length;
        const totalPages = Math.max(1, Math.min(6, Math.ceil(totalCount / 200)));
        const restPages = await Promise.all(Array.from({ length: totalPages - 1 }, (_, i) => getJson(`${OPENALEX}/works?${pageParams(i + 2).toString()}`, opts)));
        const rows = [...rows0, ...restPages.flatMap((data) => (Array.isArray(data?.results) ? data.results : []))];
        let total = 0;
        for (const row of rows) {
            const title = String(row?.title ?? '').replace(/\s+/g, ' ').trim();
            if (!title)
                continue;
            total += 1;
            const matched = terms.length === 0 || titleMatchesTerms(title, terms);
            if (!matched)
                continue;
            const authors = authorNames(row?.authorships);
            const biblio = row?.biblio ?? {};
            const volume = String(biblio?.volume ?? '').trim();
            const issue = String(biblio?.issue ?? '').trim();
            const first = String(biblio?.first_page ?? '').trim();
            const last = String(biblio?.last_page ?? '').trim();
            const pages = first && last && last !== first ? `${first}-${last}` : first;
            const parts = [
                `[${source.name}] ${monthYearLabel(row?.publication_date, row?.publication_year)}`,
                title,
                `作者: ${authors.length > 0 ? authors.join('; ') : '-'}`,
            ];
            const volIssue = [volume ? `卷 ${volume}` : '', issue ? `期 ${issue}` : ''].filter(Boolean).join(' ');
            if (volIssue)
                parts.push(volIssue);
            if (pages)
                parts.push(`页 ${pages}`);
            if (row?.doi)
                parts.push(`DOI ${String(row.doi).replace(/^https?:\/\/doi\.org\//i, '')}`);
            lines.push({ label: parts.join(' | '), title, matched });
        }
        opts.log?.(`[bench] OpenAlex 期刊 ${source.name} ${range.from}-${range.to}：收录 ${total} 篇，标题命中 ${lines.length} 篇`);
        if (lines.length === 0)
            continue;
        lines.sort((a, b) => a.label.localeCompare(b.label));
        const header = `${source.name}${source.issn ? `（ISSN ${source.issn}）` : ''} ${range.from}-${range.to} 文章列表（OpenAlex 收录 ${total} 篇；${terms.length > 0 ? `标题匹配 ${terms.join(' / ')} 共 ${lines.length} 篇` : '未指定筛选词'}）\n每行格式：期刊 | 出版月份年份 | 文章标题 | 作者 | 卷期 | 页码 | DOI\n`;
        docs.push({
            url: `https://openalex.org/sources/${source.id}`,
            title: `${source.name} ${range.from}-${range.to} 文章目录（OpenAlex）`,
            text: `${header}${lines.map((line) => line.label).join('\n')}`.slice(0, 24_000),
            source: 'openalex-journal',
        });
    }
    return docs;
}
/** 学术关键词题：用 OpenAlex works 检索论文元数据，返回可直接入池的证据文档。 */
export async function openAlexWorkDocs(queries, opts = {}) {
    const docs = [];
    const seen = new Set();
    const picked = queries
        .map((q) => String(q ?? '').trim())
        .filter((q) => q.length >= 8 && !/site:/i.test(q))
        .slice(0, 3);
    for (const query of picked) {
        if (remainingMs(opts) < 2500 || docs.length >= 8)
            break;
        const params = new URLSearchParams({
            search: query.slice(0, 240),
            per_page: '4',
            select: 'id,doi,title,publication_year,publication_date,primary_location,authorships,abstract_inverted_index',
        });
        const data = await getJson(`${OPENALEX}/works?${params.toString()}`, opts);
        const rows = Array.isArray(data?.results) ? data.results : [];
        for (const row of rows) {
            if (docs.length >= 8)
                break;
            const title = String(row?.title ?? '').replace(/\s+/g, ' ').trim();
            if (!title)
                continue;
            const url = String(row?.doi || row?.primary_location?.landing_page_url || row?.id || '').trim();
            if (!url || seen.has(url))
                continue;
            seen.add(url);
            const authors = authorNames(row?.authorships, 6);
            const venue = String(row?.primary_location?.source?.display_name ?? '').trim();
            const year = String(row?.publication_year ?? '').trim();
            const abstract = reconstructAbstract(row?.abstract_inverted_index);
            const lines = [
                `标题：${title}`,
                `作者：${authors.length > 0 ? authors.join('; ') : '-'}`,
                `发表来源：${venue || '-'}（${year || '年份未知'}）`,
            ];
            if (abstract)
                lines.push(`摘要：${abstract}`);
            if (row?.doi)
                lines.push(`DOI：${row.doi}`);
            docs.push({
                url,
                title: `${title}${venue ? `（${venue}${year ? `, ${year}` : ''}）` : year ? `（${year}）` : ''}`,
                text: lines.join('\n'),
                source: 'openalex',
            });
        }
    }
    return docs;
}
// ───────────────────────────── Crossref（DOI 注册元数据，免 key）─────────────────────────────
function stripHtml(text) {
    return String(text ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}
function crossrefAuthors(list, limit = 10) {
    if (!Array.isArray(list))
        return [];
    const out = [];
    for (const item of list) {
        const a = item;
        const name = `${String(a?.given ?? '').trim()} ${String(a?.family ?? '').trim()}`.trim() || String(a?.name ?? '').trim();
        if (name && !out.includes(name))
            out.push(name);
        if (out.length >= limit)
            break;
    }
    return out;
}
/** Crossref 日期（date-parts）→ { label: 'June 2024', year: 2024 }。 */
export function crossrefMonthYear(item) {
    const parts = item?.published?.['date-parts']?.[0] ?? item?.issued?.['date-parts']?.[0] ?? [];
    const year = Number(parts?.[0]) || 0;
    const month = Number(parts?.[1]) || 0;
    const label = year && month >= 1 && month <= 12 ? `${MONTHS[month - 1]} ${year}` : String(year || '');
    return { label, year };
}
async function findCrossrefJournal(journal, opts) {
    const data = await getJson(`${CROSSREF}/journals?query=${encodeURIComponent(journal)}&rows=5`, opts, 'Crossref');
    const rows = Array.isArray(data?.message?.items) ? data.message.items : [];
    const wanted = normalizeName(journal);
    let best = null;
    for (const row of rows) {
        const name = normalizeName(String(row?.title ?? ''));
        const issns = Array.isArray(row?.ISSN) ? row.ISSN.map((v) => String(v)) : [];
        if (!name || issns.length === 0)
            continue;
        const score = name === wanted ? 3 : name.includes(wanted) || wanted.includes(name) ? 2 : 0;
        if (score > 0 && (!best || score > best.score))
            best = { row, score };
    }
    if (!best)
        return null;
    const issns = best.row.ISSN.map((v) => String(v));
    return { issn: issns[0], name: String(best.row.title ?? journal) };
}
/** 期刊文章目录（Crossref 版）：按 ISSN + 出版日期区间分页拉取文章元数据。 */
export async function crossrefJournalDocs(question, opts = {}, onlyJournals) {
    const extracted = extractJournalNames(question);
    const journals = (onlyJournals && onlyJournals.length > 0 ? onlyJournals : extracted).slice(0, 4);
    const range = extractYearRange(question);
    if (journals.length === 0 || !range)
        return [];
    const terms = extractQuotedTerms(question);
    const docs = [];
    // 各期刊并行拉取：单刊需要「查 ISSN + 分页」多次请求，串行在 12s 预算内只能跑完一两刊
    const tasks = journals.map(async (journal) => {
        if (remainingMs(opts) < 2500)
            return null;
        const source = await findCrossrefJournal(journal, opts);
        if (!source) {
            opts.log?.(`[bench] Crossref 未找到期刊：${journal}`);
            return null;
        }
        const lines = [];
        const select = 'DOI,title,author,volume,issue,page,published,issued,container-title';
        const pageUrl = (offset) => {
            const params = new URLSearchParams({
                filter: `from-pub-date:${range.from}-01-01,until-pub-date:${range.to}-12-31`,
                rows: '200',
                offset: String(offset),
                select,
            });
            return `${CROSSREF}/journals/${encodeURIComponent(source.issn)}/works?${params.toString()}`;
        };
        const firstPage = await getJson(pageUrl(0), opts, 'Crossref');
        const rows0 = Array.isArray(firstPage?.message?.items) ? firstPage.message.items : [];
        if (rows0.length === 0) {
            opts.log?.(`[bench] Crossref 期刊 ${source.name} 未返回作品`);
            return null;
        }
        const totalCount = Number(firstPage?.message?.['total-results'] ?? rows0.length) || rows0.length;
        const totalPages = Math.max(1, Math.min(6, Math.ceil(totalCount / 200)));
        const restPages = await Promise.all(Array.from({ length: totalPages - 1 }, (_, i) => getJson(pageUrl((i + 1) * 200), opts, 'Crossref')));
        const rows = [
            ...rows0,
            ...restPages.flatMap((data) => (Array.isArray(data?.message?.items) ? data.message.items : [])),
        ];
        let total = 0;
        for (const row of rows) {
            const title = stripHtml(Array.isArray(row?.title) ? row.title[0] ?? '' : row?.title ?? '');
            if (!title)
                continue;
            total += 1;
            if (terms.length > 0 && !titleMatchesTerms(title, terms))
                continue;
            const authors = crossrefAuthors(row?.author);
            const volume = String(row?.volume ?? '').trim();
            const issue = String(row?.issue ?? '').trim();
            const pages = String(row?.page ?? '').trim();
            const date = crossrefMonthYear(row);
            const volIssue = [volume ? `卷 ${volume}` : '', issue ? `期 ${issue}` : ''].filter(Boolean).join(' ');
            const parts = [
                `[${source.name}] ${date.label || '-'}`,
                title,
                `作者: ${authors.length > 0 ? authors.join('; ') : '-'}`,
            ];
            if (volIssue)
                parts.push(volIssue);
            if (pages)
                parts.push(`页 ${pages}`);
            if (row?.DOI)
                parts.push(`DOI ${String(row.DOI)}`);
            lines.push({ label: parts.join(' | '), title, matched: true });
        }
        opts.log?.(`[bench] Crossref 期刊 ${source.name} ${range.from}-${range.to}：收录 ${total} 篇，标题命中 ${lines.length} 篇`);
        if (lines.length === 0)
            return null;
        lines.sort((a, b) => a.label.localeCompare(b.label));
        const header = `${source.name}（ISSN ${source.issn}）${range.from}-${range.to} 文章列表（Crossref 收录 ${total} 篇；${terms.length > 0 ? `标题匹配 ${terms.join(' / ')} 共 ${lines.length} 篇` : '未指定筛选词'}）\n每行格式：期刊 | 出版月份年份 | 文章标题 | 作者 | 卷期 | 页码 | DOI\n`;
        return {
            url: `https://api.crossref.org/journals/${encodeURIComponent(source.issn)}/works`,
            title: `${source.name} ${range.from}-${range.to} 文章目录（Crossref）`,
            text: `${header}${lines.map((line) => line.label).join('\n')}`.slice(0, 24_000),
            source: 'crossref-journal',
        };
    });
    for (const doc of await Promise.all(tasks)) {
        if (doc)
            docs.push(doc);
    }
    return docs;
}
/** 学术关键词题（Crossref 版）：按 query.bibliographic 检索作品元数据。 */
export async function crossrefWorkDocs(queries, opts = {}, maxDocs = 6) {
    const docs = [];
    const seen = new Set();
    const picked = queries
        .map((q) => String(q ?? '').trim())
        .filter((q) => q.length >= 8 && !/site:/i.test(q))
        .slice(0, 3);
    for (const query of picked) {
        if (remainingMs(opts) < 2500 || docs.length >= maxDocs)
            break;
        const params = new URLSearchParams({
            'query.bibliographic': query.slice(0, 240),
            rows: '4',
            select: 'DOI,title,author,container-title,published,issued,abstract,volume,issue,page',
        });
        const data = await getJson(`${CROSSREF}/works?${params.toString()}`, opts, 'Crossref');
        const rows = Array.isArray(data?.message?.items) ? data.message.items : [];
        for (const row of rows) {
            if (docs.length >= maxDocs)
                break;
            const title = stripHtml(Array.isArray(row?.title) ? row.title[0] ?? '' : row?.title ?? '');
            const doi = String(row?.DOI ?? '').trim();
            if (!title || !doi || seen.has(doi))
                continue;
            seen.add(doi);
            const authors = crossrefAuthors(row?.author, 6);
            const venue = stripHtml(Array.isArray(row?.['container-title']) ? row['container-title'][0] ?? '' : row?.['container-title'] ?? '');
            const date = crossrefMonthYear(row);
            const abstract = stripHtml(String(row?.abstract ?? '').replace(/^Abstract\s*/i, '')).slice(0, 1400);
            const lines = [
                `标题：${title}`,
                `作者：${authors.length > 0 ? authors.join('; ') : '-'}`,
                `发表来源：${venue || '-'}（${date.label || '年份未知'}）`,
            ];
            const volIssue = [row?.volume ? `卷 ${row.volume}` : '', row?.issue ? `期 ${row.issue}` : ''].filter(Boolean).join(' ');
            if (volIssue)
                lines.push(`卷期：${volIssue}`);
            if (row?.page)
                lines.push(`页码：${row.page}`);
            if (abstract)
                lines.push(`摘要：${abstract}`);
            lines.push(`DOI：${doi}`);
            docs.push({
                url: `https://doi.org/${doi}`,
                title: `${title}${venue ? `（${venue}${date.year ? `, ${date.year}` : ''}）` : date.year ? `（${date.year}）` : ''}`,
                text: lines.join('\n'),
                source: 'crossref',
            });
        }
    }
    return docs;
}
/** 目录文档标题是否已覆盖某本期刊（OpenAlex/Crossref 目录标题都以期刊名开头）。 */
function journalCovered(title, journal) {
    const t = normalizeName(title ?? '');
    const j = normalizeName(journal);
    return Boolean(t && j && t.includes(j));
}
/** 是否为学术文献类题面（触发文献补充检索）。 */
export function isAcademicQuestion(question) {
    return /\b(?:paper|journal|article|study|published|publication|doi|citation|authors?|preprint|proceedings|thesis)\b|论文|期刊|文献|学报|doi/i.test(String(question ?? ''));
}
/**
 * 统一入口：表格题里出现「期刊名 + 年份区间」时拉期刊目录（OpenAlex 优先，缺刊/超时用 Crossref 补齐）；
 * 学术题时按查询词检索作品（Crossref 优先，结果不足再补 OpenAlex）。
 * 返回 [] 表示没有可用补充（接口失败/不适用）。
 */
export async function collectScholarDocs(question, queries, opts = {}) {
    const docs = [];
    let journalListed = false;
    const journals = extractJournalNames(question);
    const range = extractYearRange(question);
    if (journals.length > 0 && range) {
        // OpenAlex 单页更快但匿名额度共享（易 429/超时）；给它大部分预算，同时给 Crossref 兜底预留时间，
        // 这样某本期刊超时/缺刊时仍能换源补齐目录，而不是拿到部分目录就停。
        const totalLeft = remainingMs(opts);
        const reserve = totalLeft > 6000 ? Math.min(6000, Math.floor(totalLeft * 0.4)) : 0;
        const openOpts = reserve > 0 && opts.deadline ? { ...opts, deadline: opts.deadline - reserve } : opts;
        const openDocs = await openAlexJournalDocs(question, openOpts);
        docs.push(...openDocs);
        const missing = journals.filter((name) => !openDocs.some((doc) => journalCovered(doc.title, name))).slice(0, 4);
        if (missing.length > 0 && remainingMs(opts) > 1500) {
            opts.log?.(`[bench] OpenAlex 目录未覆盖：${missing.join('、')}，改用 Crossref 补齐`);
            docs.push(...(await crossrefJournalDocs(question, opts, missing)));
        }
        journalListed = docs.length > 0;
    }
    // 已拿到期刊目录时不再做零散论文检索：表格题要的是完整目录，零散作品只会挤占上下文
    if (!journalListed && isAcademicQuestion(question)) {
        const crossrefDocs = await crossrefWorkDocs(queries, opts, 6);
        docs.push(...crossrefDocs);
        // Crossref 命中不足时才消耗 OpenAlex 配额（其匿名额度为网络共享，容易 429）
        if (crossrefDocs.length < 2 && remainingMs(opts) > 2500) {
            docs.push(...await openAlexWorkDocs(queries, opts));
        }
    }
    if (docs.length > 0)
        opts.log?.(`[bench] 文献补充材料 ${docs.length} 条`);
    return docs;
}
//# sourceMappingURL=scholar.js.map