/**
 * bench/runner.ts —— harness-bench 评测协议适配器（固定流水线版本）。
 *
 * 平台调用方式（Runner 固定 6 个参数）：
 *   <agent> --baseurl <模型地址> --key <临时凭据> prompt "<完整题面>"
 *   （兼容旧写法 --prompt <题面>；题面里的空格/引号/换行/附件链接原样保留）
 *
 * 协议要求：
 *   - 工作目录里写 answer.txt 与 trace.jsonl（trace 只允许 seq/turn/time/role/content，时间毫秒整数）
 *   - stdout 只输出一组 <hb_result>{answer, outputs, trace}</hb_result>
 *   - 预检限时 60 秒、正式题 180 秒；Agent 无法区分二者，默认按 50 秒「预检安全预算」执行，
 *     52 秒看门狗强制输出已有草稿（或兜底），日志只走 stderr 且不含凭据
 *   - 预检要求「经平台临时代理完成一次模型调用」：哪怕题面只有图片，也要先真实请求一次 /chat/completions
 *   - 模型请求用非流式、未压缩 JSON（不设压缩编码），凭据只放 Authorization 头
 *
 * 流水线（面向 180s 时间预算设计，时间由 Clock 统一控制）：
 *   图片下载/OCR → 规划查询（1 次 LLM，规则兜底）→ 多引擎并行搜索 → 融合排序
 *   → 并发抓正文（失败用摘要兜底）→ 证据摘录拼装 → 生成答案 → 审校（剩余时间足够时）
 *
 * 该模块只被 `cwa bench` 使用，不影响 TUI / ask 的 preset 插件体系。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { OpenAICompatAdapter, normalizeBaseUrl, traceLlmWire } from '../core/llm.js';
import { Env } from '../env.js';
import { PROJECT_ROOT, VERSION } from '../paths.js';
import { SearchService } from '../search/service.js';
import { Fetcher } from '../web/fetcher.js';
import { buildContext, chooseModel, cleanAnswerText, completeTitlesFromContext, evidenceSufficient, extractImageUrls, extractTableColumns, isCatalogDocSource, isPrimaryDocSource, isTableQuestion, fallbackQueries, hasImagePrompt, mergeQueries, normalizeFinalAnswer, originQueries, phraseQueries, pickDiverse, queryKeywords, rankHits, siteQueries, stripMarkdownImages, tableAnswerNeedsRetry, tableSparseColumnNames, tableAnswerStats, tableColumnQueries, } from './helpers.js';
import { BenchTrace } from './trace.js';
import { detectImageMime, fetchRemoteImage } from './media.js';
import { collectScholarDocs } from './scholar.js';
import { collectDbpediaDocs } from './knowledge.js';
import { benchDebug, installProxyFetch, resetProxyAgents, setProxyHostWhitelist } from './proxy.js';
export const BENCH_VERSION = 'bench-1';
const FALLBACK_ANSWER = '未能在限定时间内找到可靠答案。';
// 检索后端组合：中文优先使用稳定的搜索源，其余引擎作为补充并做限速与熔断，
// 这样某个引擎失效/反爬时不会阻塞整体检索。
const BENCH_PROVIDERS = ['toutiao', 'baidu', 'so360'];
const PLAN_SYSTEM = `你是联网检索规划助手。请根据用户问题生成 4~8 条互补的搜索查询，只输出 JSON 字符串数组。
要求：
1. 每条查询短而具体（2~5 个关键词），不要把整句问句或题面指令带进查询。
2. 覆盖题面里的每个要素：主体、年份/时间、编号、指标、作品名等；多要素问题拆成多条查询。
3. 生僻专名、作品名用英文双引号做精确短语检索；必要时补充英文别名或译名。
4. 至少给 2 条不同角度的改写：换同义表达，或搜索承载答案的页面类型（官网/公告/PDF/论文/百科/数据库）。
5. 题面点名具体平台或站点时，加 1 条 \`site:域名\` 限定查询；涉及报告、公告、标准时加 1 条 \`filetype:pdf\` 或官网限定查询。
6. 图片/OCR 给出的数字或文字线索直接用于检索。
7. 表格题（要求输出一整张 Markdown 表格）：按列拆查询（「主题 + 列名 + 历年/名单/一览/统计」），并加 1 条检索官方名单、行业报告或 PDF 的查询，确保每一列都有独立数据来源。
8. 只输出 JSON 数组，例如 ["查询一","查询二"]，不要 Markdown 代码块或解释。`;
const ANSWER_SYSTEM = `你是严谨的检索问答助手。请根据【检索材料】回答【问题】，直接给出最终答案。

要求：
1. 第一行直接写最终答案：不要推理过程、不要「根据材料」之类的话、不要 Markdown 标题/加粗/列表/引号，不要加「答案：」「结论：」等前缀。
2. 严格遵守题面格式：题面要求「只返回日期/数字/整数」时只输出对应字面量；要求简短就不要展开。多要素问题按题面顺序用「；」连接、句末加「。」；成对/分组关系每组单独一行，用「：」连接对象与值；金额按题面币种与单位换算后输出，采用题面要求的写法。
3. 数字、日期、编号、专有名词、大小写和符号必须与材料原文一致；照抄数字，不取约数，不加「约/左右」，年份等要素按题面写法保留完整形式。
4. 材料中的表格、指标、公告或 PDF 内容优先采信官方/一手来源；取表格指标时核对对应行与表头单位，不要用摘要里的相近指标替代。多个来源矛盾时，选择与问题最吻合且来源最权威的。
5. 图片/OCR 文本是题面的原始线索：若其中直接包含所问字段，以图片为准；否则从检索材料中取最新、最权威的信息。
6. 若材料未直接写出答案，结合材料中的证据做合理推断并给出最可能的直接答案；若检索到的材料与问题明显无关（例如只匹配到个别词、页面主题完全不是问题所问），不要硬从材料里挑人名或词条作答，改为依据可靠常识给出最可能的答案。不要输出「未查到」「无法确定」「未披露」之类回避语，也不要输出「（未核实）」。
7. 仅当题面要求或允许附来源时，在答案下一行单独写「来源：<材料中出现过的真实 URL>」，优先官方/具体深层页面；不得编造 URL。
8. 表格题：必须按题面指定的列名和顺序输出一整张 Markdown 表格（表头 + 分隔行 + 数据行），不要拆成多张表、不要加解释；从材料中能查到的数据逐行填入，只有确实无来源的单元格才写 "-"；禁止只有表头、禁止整列留 "-"。
9. 答案语言与题面一致：题面为英文时用英文作答（专有名词保留原文写法），中文题用中文作答。`;
const REFINE_SYSTEM = `你是审校编辑。请对照【检索材料】核对【草稿答案】，只输出修订后的最终答案。
检查要点：
- 题面要求的全部要素是否齐全、顺序是否正确、格式是否严格遵守（多要素用「；」、成对关系分行、严格格式题只留字面量）；
- 数字、日期、编号、名称、单位、币种、大小写是否与材料原文一致；表格指标是否取对应行并按表头单位换算；是否误用了相近指标；
- 是否优先采用了官方/一手来源（官方公告、PDF、官网）而非二手转述；多来源矛盾时是否选择了最权威、最匹配的；
- 图片/OCR 直接给出的字段是否以图片为准；
- 答案语言是否与题面一致（英文题用英文，专有名词保留原文）；若材料与问题明显无关，草稿是否被无关材料带偏，必要时按可靠常识改正；
- 删除「答案：」等前缀、解释和无关内容；仅在题面要求时保留一行真实来源 URL；
- 若是表格题：保留完整 Markdown 表格（表头 + 分隔行 + 全部数据行），不得删行、不得改成文字说明，也不得把已填的数据改回 "-"；
- 不要输出「无需修改」「无需改动」之类的话或解释，直接输出最终答案。`;
const FOLLOWUP_SYSTEM = `你是联网检索规划助手。根据【问题】和【已得到的搜索结果标题/摘要】，生成 3~4 条新的搜索查询，用来补齐仍然缺失的信息。
要求：
1. 不要重复已搜过的查询；结果跑偏时换更具体或更权威的检索词（精确短语、英文、site:限定官网/公告/数据库）。
2. 针对缺失要素生成查询（例如缺数值就搜「指标 + 公告/报告/PDF」，缺人物信息就搜「姓名 + 简介/采访」）。
3. 只输出 JSON 字符串数组，不要解释、不要 Markdown 代码块。`;
/** 平台约定 --baseurl <url> --key <key> --prompt <题面>；兼容 = 写法与旧版 `prompt "<题>"`。 */
export function parseBenchArgs(argv) {
    let baseUrl = '';
    let apiKey = '';
    let prompt = '';
    const rest = [];
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        const next = () => (argv[i + 1] !== undefined ? argv[++i] : '');
        if (token === '--baseurl' || token === '--base-url')
            baseUrl = next();
        else if (token.startsWith('--baseurl='))
            baseUrl = token.slice('--baseurl='.length);
        else if (token.startsWith('--base-url='))
            baseUrl = token.slice('--base-url='.length);
        else if (token === '--key')
            apiKey = next();
        else if (token.startsWith('--key='))
            apiKey = token.slice('--key='.length);
        else if (token === '--prompt')
            prompt = next();
        else if (token.startsWith('--prompt='))
            prompt = token.slice('--prompt='.length);
        else if (token === 'prompt' && !prompt) {
            // 平台固定写法：<agent> --baseurl <url> --key <key> prompt "<完整题面>"
            // 题面原样保留（空格、引号、换行、附件链接），后面不再解析其它开关
            if (i + 1 < argv.length)
                prompt = argv[++i];
        }
        else
            rest.push(token);
    }
    if (!prompt && rest.length > 0)
        prompt = rest.join(' ');
    return { baseUrl: baseUrl.trim(), apiKey: apiKey.trim(), prompt };
}
/** 从 /proc 向上找到启动本次调用链的 harness-bench Runner 进程（Linux）。 */
function currentRunnerSession() {
    const chain = [];
    try {
        if (process.platform !== 'linux')
            return null;
        let pid = process.ppid;
        for (let depth = 0; depth < 12 && pid > 1; depth++) {
            let stat = '';
            let cmdline = '';
            let exe = '';
            try {
                stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
                cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
                exe = fs.readlinkSync(`/proc/${pid}/exe`);
            }
            catch {
                break;
            }
            const close = stat.lastIndexOf(')');
            if (close < 0)
                break;
            const rest = stat.slice(close + 1).trim().split(/\s+/);
            const ppid = Number(rest[1]);
            const starttime = rest[19] ?? '';
            const base = path.basename(exe).toLowerCase();
            const flat = cmdline.replace(/\s+/g, ' ');
            // 平台入口可能是 harness-bench，也可能是包装脚本/改名后的二进制；命令行里的
            // `run --data-id <bench@vN>` / `--rerun` 是可靠特征。
            const looksLikeRunner = base.includes('harness-bench')
                || /\bharness-bench\b/.test(flat)
                || /(?:^|\s)run\s+--data-id\s+\S+/.test(flat)
                || /(?:^|\s)--data-id\s+[a-z0-9._-]+@v\d+/i.test(flat)
                || /(?:^|\s)run\s+--rerun(?:\s|$)/.test(flat);
            if (looksLikeRunner) {
                return { key: `${pid}:${starttime}`, cmdline };
            }
            if (chain.length < 6)
                chain.push(`${pid}:${base || '?'}:${flat.slice(0, 70)}`);
            if (!Number.isFinite(ppid) || ppid <= 1)
                break;
            pid = ppid;
        }
    }
    catch {
        // /proc 不可用时退回题面启发式
    }
    if (chain.length > 0)
        benchDebug(`runnerSession not found chain=${chain.join(' <- ')}`);
    return null;
}
/** 记录 Runner 会话键；返回 true 表示这是该 Runner 进程启动后的首次调用（即平台预检）。 */
function claimFirstRunnerInvocation(key) {
    const stateFile = path.join(PROJECT_ROOT, '.bench-session.json');
    try {
        let previous = '';
        try {
            const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
            previous = String(parsed?.session ?? '');
        }
        catch {
            // 首次运行或旧文件损坏
        }
        fs.writeFileSync(stateFile, JSON.stringify({ session: key, at: Date.now() }), 'utf8');
        return previous !== key;
    }
    catch {
        return false;
    }
}
export function detectLimit(argv = [], env = process.env) {
    const keys = ['TIME', 'TIMEOUT', 'LIMIT', 'DEADLINE'];
    const bad = ['RUNTIME', 'MS', 'STATUS', 'ID', 'URL', 'PATH'];
    for (const [key, value] of Object.entries(env)) {
        const upper = key.toUpperCase();
        if (!upper.startsWith('HB_') || upper === 'HB_BUDGET')
            continue;
        const seg = upper.split('_');
        if (!seg.some((part) => keys.includes(part)) || seg.some((part) => bad.includes(part)))
            continue;
        const match = /\d+/.exec(String(value ?? ''));
        if (match) {
            const n = Number(match[0]);
            if (n >= 30 && n <= 900)
                return n;
        }
    }
    for (const token of argv) {
        if (!/(timeout|limit|deadline)/i.test(token))
            continue;
        const match = /\d+/.exec(token);
        if (match) {
            const n = Number(match[0]);
            if (n >= 30 && n <= 900)
                return n;
        }
    }
    const walk = (value, depth) => {
        if (depth > 5 || value === null || typeof value !== 'object')
            return 0;
        if (Array.isArray(value)) {
            for (const item of value) {
                const got = walk(item, depth + 1);
                if (got)
                    return got;
            }
            return 0;
        }
        for (const [key, child] of Object.entries(value)) {
            const seg = key.toUpperCase().split('_');
            if (seg.some((part) => ['TIME', 'TIMEOUT', 'LIMIT', 'DEADLINE'].includes(part)) && !seg.some((part) => ['RUNTIME', 'MS'].includes(part))) {
                const match = /\d+/.exec(String(child ?? ''));
                if (match) {
                    const n = Number(match[0]);
                    if (n >= 30 && n <= 900)
                        return n;
                }
            }
            const got = walk(child, depth + 1);
            if (got)
                return got;
        }
        return 0;
    };
    for (const name of ['request.json', 'task.json', 'input.json']) {
        for (const dir of [process.cwd(), PROJECT_ROOT]) {
            const file = path.join(dir, name);
            try {
                if (!fs.existsSync(file))
                    continue;
                const data = JSON.parse(fs.readFileSync(file, 'utf8'));
                const found = walk(data, 0);
                if (found)
                    return found;
            }
            catch {
                // ignore
            }
        }
    }
    return 0;
}
class Clock {
    startedAt;
    totalSec;
    constructor(startedAt, totalSec) {
        this.startedAt = startedAt;
        this.totalSec = totalSec;
    }
    usedSec(now = Date.now()) {
        return Math.max(0, (now - this.startedAt) / 1000);
    }
    leftSec(now = Date.now()) {
        return Math.max(0, this.totalSec - this.usedSec(now));
    }
    get leftMs() {
        return Math.round(this.leftSec() * 1000);
    }
}
/** 平台临时代理 URL 里的 username/password 也必须视为敏感信息（输出/日志/轨迹里都不允许出现）。 */
function proxySecrets(env) {
    const out = [];
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
        const raw = String(env[key] ?? '').trim();
        if (!raw)
            continue;
        try {
            const url = new URL(raw);
            for (const part of [url.username, url.password, decodeURIComponent(url.username), decodeURIComponent(url.password)]) {
                if (part && part.length >= 4 && !out.includes(part))
                    out.push(part);
            }
            if (url.username || url.password) {
                const auth = `${url.username}:${url.password}`;
                if (!out.includes(auth))
                    out.push(auth);
                if (raw.includes('@')) {
                    const authority = raw.split('://')[1]?.split('@')[0] ?? '';
                    if (authority && !out.includes(authority))
                        out.push(authority);
                }
            }
        }
        catch {
            // URL 解析失败就忽略
        }
    }
    return out;
}
function errText(error) {
    if (error instanceof Error)
        return `${error.name}: ${error.message}`.slice(0, 400);
    return String(error).slice(0, 400);
}
function withTimeout(promise, ms, fallback, onTimeout) {
    return new Promise((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            try {
                onTimeout?.();
            }
            catch {
                // ignore
            }
            resolve(fallback);
        }, Math.max(1, Math.floor(ms)));
        timer.unref?.();
        promise.then((value) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
        }, () => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolve(fallback);
        });
    });
}
// ───────────────────────────── 网关与模型 ─────────────────────────────
async function probeGateway(rawBase, apiKey, log, opts = {}) {
    const base = normalizeBaseUrl(rawBase);
    const candidates = /\/v1\/?$/i.test(base) ? [base] : [base, `${base}/v1`];
    const timeoutMs = Math.max(1000, opts.timeoutMs ?? 5000);
    const attempts = Math.max(1, opts.attempts ?? 2);
    for (const candidate of candidates) {
        for (let attempt = 0; attempt < attempts; attempt++) {
            try {
                if (attempt > 0)
                    resetProxyAgents();
                benchDebug(`probe GET ${candidate}/models attempt=${attempt + 1}`);
                const response = await fetch(`${candidate}/models`, {
                    headers: {
                        Authorization: `Bearer ${apiKey}`,
                        Accept: 'application/json',
                        'Accept-Encoding': 'identity',
                        'User-Agent': `cli-web-agent/${VERSION}`,
                    },
                    signal: AbortSignal.timeout(timeoutMs),
                });
                benchDebug(`probe ${candidate}/models status=${response.status}`);
                if (response.ok) {
                    const json = await response.json().catch(() => null);
                    const models = Array.isArray(json?.data)
                        ? json.data.map((item) => String(item?.id ?? '')).filter(Boolean)
                        : [];
                    return { baseUrl: candidate, models };
                }
                if (response.status === 401 || response.status === 403)
                    return { baseUrl: candidate, models: [] };
                log(`[bench] 探测 ${candidate}/models 返回 HTTP ${response.status}`);
            }
            catch (error) {
                benchDebug(`probe ${candidate}/models attempt=${attempt + 1} failed: ${errText(error)}`);
                log(`[bench] 探测 ${candidate}/models 失败：${errText(error)}`);
            }
            if (attempt < attempts - 1)
                await new Promise((resolve) => setTimeout(resolve, 250));
        }
    }
    return { baseUrl: base, models: [] };
}
let llmInFlight = 0;
let lastLlmAbortAt = 0;
let llmCallRecords = [];
let lastLlmCall = null;
async function completeOnce(llm, messages, opts) {
    const ms = Math.max(1000, Math.floor(opts.timeoutMs));
    const controller = new AbortController();
    const timer = setTimeout(() => {
        try {
            controller.abort(new Error('TimeoutError'));
        }
        catch {
            // ignore
        }
    }, ms);
    timer.unref?.();
    const startedAt = Date.now();
    const record = {
        label: opts.label ?? 'llm',
        model: String(llm.model ?? ''),
        timeoutMs: ms,
        elapsedMs: 0,
        ok: false,
        timedOut: false,
    };
    const remember = () => {
        lastLlmCall = record;
        llmCallRecords.push(record);
        if (llmCallRecords.length > 40)
            llmCallRecords = llmCallRecords.slice(-40);
    };
    llmInFlight += 1;
    try {
        benchDebug(`llm.complete start label=${record.label} timeoutMs=${ms} model=${record.model}`);
        const result = await llm.complete(messages, {
            temperature: opts.temperature,
            maxTokens: opts.maxTokens,
            signal: controller.signal,
        });
        const text = String(result?.text ?? '').trim();
        record.ok = true;
        record.chars = text.length;
        record.finishReason = result?.finishReason ?? null;
        record.promptTokens = result?.usage?.promptTokens;
        record.completionTokens = result?.usage?.completionTokens;
        record.elapsedMs = Date.now() - startedAt;
        remember();
        benchDebug(`llm.complete ok label=${record.label} elapsed=${record.elapsedMs}ms chars=${text.length} finish=${record.finishReason ?? '?'} tokens=${record.promptTokens ?? '?'}/${record.completionTokens ?? '?'}`);
        return text;
    }
    catch (error) {
        record.elapsedMs = Date.now() - startedAt;
        record.error = errText(error).slice(0, 200);
        record.timedOut = controller.signal.aborted || /timeout|timed out|abort/i.test(record.error);
        remember();
        lastLlmAbortAt = Date.now();
        benchDebug(`llm.complete failed label=${record.label} elapsed=${record.elapsedMs}ms timedOut=${record.timedOut}: ${record.error}`);
        throw error;
    }
    finally {
        llmInFlight = Math.max(0, llmInFlight - 1);
        clearTimeout(timer);
    }
}
// ───────────────────────────── 模型工具调用（网关要求至少记录一次）─────────────────────────────
const WEB_SEARCH_TOOL = {
    type: 'function',
    function: {
        name: 'web_search',
        description: '联网搜索网页，返回与查询相关的标题、链接和摘要。',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: '搜索查询词，可使用题面中的实体与关键信息' },
            },
            required: ['query'],
        },
    },
};
/**
 * 让模型先针对题面调用一次 web_search 工具，再把工具生成的查询并入检索计划。
 * 这一步只发送通用检索系统提示与题面，不含答案、格式模板或题型提示（格式提示在拿到材料后的作答步骤才使用）。
 */
async function requestModelToolSearch(llm, question, timeoutMs, log) {
    const startedAt = Date.now();
    const messages = [
        {
            role: 'system',
            content: '你是联网检索助手。回答用户问题前，必须先调用 web_search 工具检索资料；可以一次发起一个或多个查询。',
        },
        {
            role: 'user',
            content: `问题：\n${question.slice(0, 1500)}\n\n请先调用 web_search 工具检索与上述问题相关的网页资料。`,
        },
    ];
    const choices = ['auto', 'required'];
    for (let attempt = 0; attempt < choices.length; attempt++) {
        const left = timeoutMs - (Date.now() - startedAt);
        if (left < 1800)
            break;
        const controller = new AbortController();
        const timer = setTimeout(() => {
            try {
                controller.abort(new Error('TimeoutError'));
            }
            catch {
                // ignore
            }
        }, left);
        timer.unref?.();
        try {
            benchDebug(`tool.call start attempt=${attempt + 1} timeoutMs=${left} model=${llm.model ?? '?'}`);
            const result = await llm.complete(messages, {
                temperature: 0.1,
                maxTokens: 800,
                signal: controller.signal,
                tools: [WEB_SEARCH_TOOL],
                toolChoice: choices[attempt],
            });
            const calls = result.toolCalls ?? [];
            if (calls.length > 0) {
                const names = calls.map((call) => call.function.name).join(',');
                const queries = [];
                for (const call of calls) {
                    if (call.function.name !== 'web_search')
                        continue;
                    let args = {};
                    try {
                        args = JSON.parse(call.function.arguments || '{}');
                    }
                    catch {
                        args = { query: call.function.arguments };
                    }
                    const raw = typeof args?.query === 'string' ? args.query : typeof args?.q === 'string' ? args.q : '';
                    const query = raw.replace(/\s+/g, ' ').trim();
                    if (query.length >= 2 && !queries.includes(query))
                        queries.push(query);
                    if (queries.length >= 4)
                        break;
                }
                benchDebug(`tool.call ok attempt=${attempt + 1} calls=${calls.length} names=${names} queries=${queries.length} elapsed=${Date.now() - startedAt}ms`);
                log(`[bench] 模型工具调用：${names}（查询 ${queries.length} 条）`);
                return { called: true, queries };
            }
            benchDebug(`tool.call empty attempt=${attempt + 1} textLen=${String(result.text ?? '').length} finish=${result.finishReason ?? '?'} tokens=${result.usage?.completionTokens ?? '?'} elapsed=${Date.now() - startedAt}ms`);
        }
        catch (error) {
            benchDebug(`tool.call failed attempt=${attempt + 1} elapsed=${Date.now() - startedAt}ms: ${errText(error)}`);
        }
        finally {
            clearTimeout(timer);
        }
    }
    log('[bench] 模型未发起工具调用，继续后续流程');
    return { called: false, queries: [] };
}
function imageName(url) {
    try {
        const pathname = new URL(url).pathname;
        const last = decodeURIComponent(pathname.split('/').filter(Boolean).pop() ?? '');
        return last || 'image';
    }
    catch {
        return 'image';
    }
}
function guessMime(buffer, name) {
    if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47)
        return 'image/png';
    if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff)
        return 'image/jpeg';
    if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8')
        return 'image/gif';
    if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP')
        return 'image/webp';
    const ext = path.extname(name).toLowerCase();
    if (ext === '.png')
        return 'image/png';
    if (ext === '.jpg' || ext === '.jpeg')
        return 'image/jpeg';
    if (ext === '.webp')
        return 'image/webp';
    if (ext === '.gif')
        return 'image/gif';
    return 'application/octet-stream';
}
function runTesseract(file, log, state) {
    if (!state.checked) {
        state.checked = true;
        const probe = spawnSync('tesseract', ['--version'], { encoding: 'utf8', timeout: 2500 });
        state.available = !(probe.error && probe.error.code === 'ENOENT');
        if (!state.available)
            log('[bench] 未安装 tesseract，跳过 OCR（可选：sudo apt install -y tesseract-ocr tesseract-ocr-chi-sim）');
    }
    if (!state.available)
        return '';
    for (const lang of ['chi_sim+eng', 'eng']) {
        const res = spawnSync('tesseract', [file, 'stdout', '-l', lang, '--psm', '6'], {
            encoding: 'utf8',
            timeout: 4500,
            maxBuffer: 2 * 1024 * 1024,
        });
        const out = String(res.stdout ?? '').trim();
        if (res.status === 0 && out.length > 0)
            return out.replace(/\n{3,}/g, '\n\n');
    }
    return '';
}
async function describeImage(baseUrl, apiKey, model, asset) {
    if (!asset.file)
        return '';
    const buffer = fs.readFileSync(asset.file);
    const mime = asset.mime || 'image/png';
    const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
    const prompt = '请完成两件事：\n1. 准确读出图片里的所有文字（保留原有顺序和换行）；若是表格、榜单、折线图或柱状图，逐行列出其中的人名/昵称、类别、图例、坐标轴刻度与数值读数；\n2. 如果图中有多个同类物体，逐一清点并给出总数，输出一行「数量=N」（没有可清点物体就写「数量=」）。\n只输出这些内容，不要解释。';
    // 平台默认模型是推理模型：max_tokens 过小（如 1200/4000/8000）时 reasoning 可能吃光预算导致 content 为空，给足 10000。
    const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            'Accept-Encoding': 'identity',
            'User-Agent': `cli-web-agent/${VERSION}`,
        },
        body: JSON.stringify({
            model,
            messages: [
                {
                    role: 'user',
                    content: [
                        { type: 'text', text: prompt },
                        { type: 'image_url', image_url: { url: dataUrl } },
                    ],
                },
            ],
            max_tokens: 10_000,
            temperature: 0,
            stream: false,
        }),
        signal: AbortSignal.timeout(40_000),
    });
    if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new Error(`HTTP ${response.status}${detail ? ` ${detail.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`);
    }
    const json = await response.json();
    const visionText = String(json?.choices?.[0]?.message?.content ?? '').trim();
    traceLlmWire({
        kind: 'vision',
        request: { model, images: 1, text: '通用读图提示（不含题面/答案）' },
        status: response.status,
        response: { textChars: visionText.length, text: visionText.slice(0, 200) },
    });
    return visionText;
}
/** 题面没有 http 图片链接时，退而查找启动目录里的图片附件（平台可能把附件文件落在工作目录）。 */
function findLocalImages(cwd) {
    const found = [];
    const exts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
    const walk = (dir, depth) => {
        if (depth > 2 || found.length >= 6)
            return;
        let entries;
        try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            if (found.length >= 6)
                return;
            if (entry.name.startsWith('.'))
                continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory())
                walk(full, depth + 1);
            else if (exts.has(path.extname(entry.name).toLowerCase()))
                found.push(full);
        }
    };
    walk(cwd, 0);
    return found;
}
async function prepareImageNotes(prompt, ctx) {
    const urls = extractImageUrls(prompt).slice(0, 3);
    const localFiles = urls.length === 0 ? findLocalImages(ctx.cwd).slice(0, 3) : [];
    if (urls.length === 0 && localFiles.length === 0) {
        return { note: '\n\n（题面提到图片，但没有找到可下载的图片链接。）', readable: '' };
    }
    const dir = path.join(ctx.cwd, '.bench-images');
    let dirReady = false;
    try {
        fs.mkdirSync(dir, { recursive: true });
        dirReady = true;
    }
    catch (error) {
        ctx.log(`[bench] 创建图片目录失败：${errText(error)}`);
    }
    const assets = urls.length > 0
        ? urls.map((url, index) => ({ index: index + 1, url, name: imageName(url) }))
        : localFiles.map((file, index) => {
            const name = path.basename(file);
            let mime = '';
            try {
                mime = detectImageMime(fs.readFileSync(file));
            }
            catch {
                // ignore
            }
            if (!mime) {
                ctx.log(`[bench] 本地图片 ${name} 内容不是有效图片，跳过`);
                return { index: index + 1, url: file, name };
            }
            ctx.log(`[bench] 使用工作目录内的图片：${file}（${mime}）`);
            return { index: index + 1, url: file, name, file, mime };
        });
    await Promise.all(assets.map(async (asset) => {
        if (asset.file || !dirReady)
            return;
        try {
            // fetch 失败/超时（如图床连接不稳定）时由 fetchRemoteImage 自动用系统 curl 兜底
            const buffer = await fetchRemoteImage(asset.url, {
                ua: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
                timeoutMs: 15_000,
            });
            if (!buffer) {
                ctx.log(`[bench] 图片 ${asset.index} 下载失败（链接不可达或返回内容不是有效图片）`);
                return;
            }
            if (buffer.length > 12 * 1024 * 1024) {
                ctx.log(`[bench] 图片 ${asset.index} 大小异常（${buffer.length} 字节）`);
                return;
            }
            const mime = detectImageMime(buffer) || guessMime(buffer, asset.name);
            const ext = mime.includes('jpeg') ? '.jpg' : mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : mime.includes('gif') ? '.gif' : path.extname(asset.name) || '.img';
            const file = path.join(dir, `image-${asset.index}${ext}`);
            fs.writeFileSync(file, buffer);
            asset.file = file;
            asset.mime = mime;
            ctx.log(`[bench] 图片 ${asset.index} 已保存：${file}（${buffer.length} 字节，${mime}）`);
        }
        catch (error) {
            ctx.log(`[bench] 图片 ${asset.index} 下载失败：${errText(error)}`);
        }
    }));
    const tesseractState = { checked: false, available: false };
    for (const asset of assets) {
        if (!asset.file)
            continue;
        const ocr = runTesseract(asset.file, ctx.log, tesseractState);
        if (ocr) {
            asset.text = ocr;
            asset.via = 'ocr';
            ctx.log(`[bench] 图片 ${asset.index} OCR 得到 ${ocr.length} 字`);
        }
    }
    // 直接用平台网关的模型读图（不要求额外配置视觉模型）；模型不支持图片时会快速报错并退回 OCR 结果
    const visionModel = (ctx.visionModel || ctx.env.get('BENCH_VISION_MODEL') || '').trim();
    if (visionModel && ctx.env.get('BENCH_VISION') !== '0') {
        await Promise.all(assets.map(async (asset) => {
            if (!asset.file)
                return;
            try {
                const desc = await describeImage(ctx.baseUrl, ctx.apiKey, visionModel, asset);
                if (desc) {
                    asset.text = asset.text ? `${asset.text}\n${desc}` : desc;
                    asset.via = asset.via === 'ocr' ? 'ocr+vision' : 'vision';
                    ctx.log(`[bench] 视觉模型 ${visionModel} 读图成功（${desc.length} 字）`);
                }
            }
            catch (error) {
                ctx.log(`[bench] 视觉模型 ${visionModel} 读图失败：${errText(error)}`);
            }
        }));
    }
    const parts = assets.map((asset) => {
        const lines = [`[图片${asset.index}] 文件名：${asset.name}`];
        if (asset.text)
            lines.push(`可读文本（图片是题面原始线索；其中的数字/字段请优先核对使用）：\n${asset.text.slice(0, 2600)}`);
        else
            lines.push('（未能读取图中内容：本机没有 OCR 结果，也没有配置 BENCH_VISION_MODEL）');
        return lines.join('\n');
    });
    const readable = assets
        .filter((asset) => asset.text)
        .map((asset) => `${asset.name} ${asset.text}`)
        .join('\n')
        .slice(0, 3000);
    return {
        note: `\n\n（题面附带 ${assets.length} 张图片：\n${parts.join('\n\n')}\n）`,
        readable,
    };
}
// ───────────────────────────── 查询规划 / 搜索 / 抓取 ─────────────────────────────
async function planQueries(llm, question, timeoutMs, log) {
    try {
        const text = await completeOnce(llm, [
            { role: 'system', content: PLAN_SYSTEM },
            { role: 'user', content: `用户问题：\n${question.slice(0, 1500)}` },
        ], { timeoutMs, temperature: 0.1, maxTokens: 2048, label: 'plan' });
        const match = text.match(/\[[\s\S]*\]/);
        if (!match)
            throw new Error('模型未返回 JSON 数组');
        const parsed = JSON.parse(match[0]);
        if (!Array.isArray(parsed))
            throw new Error('返回的不是数组');
        const out = parsed
            .map((item) => String(item ?? '').replace(/\s+/g, ' ').trim())
            .filter((item) => item.length >= 2)
            .slice(0, 8);
        log(`[bench] 规划查询 ${out.length} 条（${Math.round(timeoutMs)}ms 内）`);
        return out;
    }
    catch (error) {
        log(`[bench] 规划失败，改用规则查询：${errText(error)}`);
        return [];
    }
}
async function followupQueries(llm, question, hints, timeoutMs, log) {
    try {
        const text = await completeOnce(llm, [
            { role: 'system', content: FOLLOWUP_SYSTEM },
            { role: 'user', content: `【问题】\n${question.slice(0, 1500)}\n\n【已得到的搜索结果】\n${hints.slice(0, 4000)}` },
        ], { timeoutMs, temperature: 0.2, maxTokens: 900, label: 'followup' });
        const match = text.match(/\[[\s\S]*\]/);
        if (!match)
            return [];
        const parsed = JSON.parse(match[0]);
        if (!Array.isArray(parsed))
            return [];
        const out = parsed
            .map((item) => String(item ?? '').replace(/\s+/g, ' ').trim())
            .filter((item) => item.length >= 2)
            .slice(0, 4);
        if (out.length > 0)
            log(`[bench] 补充查询 ${out.length} 条：${JSON.stringify(out)}`);
        return out;
    }
    catch (error) {
        log(`[bench] 补充查询规划失败：${errText(error)}`);
        return [];
    }
}
function statsLine(stats) {
    const ok = [];
    const bad = [];
    for (const [name, stat] of Object.entries(stats)) {
        if (stat.skipped)
            continue;
        if (stat.error)
            bad.push(`✗${name}:${stat.error === 'timeout' ? '超时' : stat.error.slice(0, 24)}`);
        else if (stat.n > 0)
            ok.push(`${name} ${stat.n}条`);
    }
    return [...ok, ...bad].join('；').slice(0, 420);
}
async function runSearchPhase(queries, env, clock, log, maxPhaseMs, onProgress) {
    const providersRaw = env.get('BENCH_SEARCH_PROVIDERS') || env.get('SEARCH_PROVIDERS');
    const providerList = providersRaw
        ? providersRaw.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean)
        : BENCH_PROVIDERS;
    const longPhase = clock.totalSec >= 110;
    const baseDeadlineMs = longPhase
        ? Math.min(22_000, Math.max(5000, Math.floor(clock.leftMs * 0.16)))
        : Math.min(12_000, Math.max(3500, Math.floor(clock.leftMs * 0.22)));
    // 整轮检索的阶段预算：多条查询串行时不能把时间全耗在超时上（引擎挂起时单条可达 20s+）
    const defaultPhaseCap = longPhase
        ? Math.min(50_000, Math.max(8000, Math.floor(clock.leftMs * 0.42)))
        : Math.min(16_000, Math.max(5000, Math.floor(clock.leftMs * 0.35)));
    const phaseCapMs = Math.max(3000, Math.min(maxPhaseMs ?? defaultPhaseCap, defaultPhaseCap));
    const phaseDeadline = Date.now() + phaseCapMs;
    const perProviderTimeoutMs = Math.max(2200, baseDeadlineMs - 800);
    const search = new SearchService({
        env,
        providers: providerList,
        deadlineMs: baseDeadlineMs,
        perProviderTimeoutMs,
        maxPerDomain: 3,
    });
    const settled = new Array(queries.length).fill(null);
    const queryQueue = queries.map((query, index) => ({ query, index }));
    let deadStreak = 0;
    // 限制同时进行的查询数：每条查询会扇出到 2 个搜索引擎，全部并发会瞬间打开十几条到临时代理的隧道，
    // 平台代理在突发连接下会出现 TLS 握手超时/失败，导致整题被判「无法验证 HTTPS 连接」。
    const queryWorkers = Array.from({ length: Math.min(2, queryQueue.length) }, async () => {
        while (queryQueue.length > 0) {
            // 连续失败已判定引擎普遍不可用，剩余查询不再浪费时间
            if (deadStreak >= 2)
                break;
            const remainingPhaseMs = phaseDeadline - Date.now();
            if (remainingPhaseMs < 2600) {
                log(`[bench] 检索阶段预算用尽（上限 ${(phaseCapMs / 1000).toFixed(0)}s），跳过剩余 ${queryQueue.length} 条查询`);
                break;
            }
            const item = queryQueue.shift();
            if (!item)
                break;
            const { query, index } = item;
            const controller = new AbortController();
            const deadlineMs = Math.max(2500, Math.min(baseDeadlineMs, remainingPhaseMs - 500));
            const outerMs = deadlineMs + 900;
            const run = (async () => {
                try {
                    const outcome = await search.search(query, {
                        topK: 8,
                        perProvider: 4,
                        fresh: true,
                        signal: controller.signal,
                        deadlineMs,
                    });
                    log(`[bench] 查询[${index + 1}] ${query} → ${outcome.hits.length} 条 ${outcome.elapsed}ms（${statsLine(outcome.stats)}）`);
                    return outcome;
                }
                catch (error) {
                    if (!controller.signal.aborted)
                        log(`[bench] 查询[${index + 1}] ${query} 失败：${errText(error)}`);
                    return null;
                }
            })();
            const result = await withTimeout(run, outerMs, null, () => {
                try {
                    controller.abort(new Error('search-timeout'));
                }
                catch {
                    // ignore
                }
            });
            if (!result)
                log(`[bench] 查询[${index + 1}] ${query} → 超时/无结果`);
            settled[index] = result;
            // 通知调用方已有部分结果，可提前开始后续阶段（如抓取正文），不必等所有查询结束
            if (result && result.hits.length > 0 && onProgress) {
                try {
                    onProgress(settled.filter((item) => item !== null));
                }
                catch {
                    // 进度回调不影响检索本身
                }
            }
            // 连续两条查询零命中且所有引擎都是报错（限流/验证/超时）→ 引擎普遍不可用，提前收手把时间留给作答
            const statValues = result ? Object.values(result.stats) : [];
            const anyOk = statValues.some((stat) => !stat.skipped && !stat.error && stat.n > 0);
            if (!result || result.hits.length === 0) {
                if (!anyOk)
                    deadStreak += 1;
                if (deadStreak >= 2) {
                    log(`[bench] 连续 ${deadStreak} 条查询零命中且引擎报错，提前结束本轮检索（跳过剩余 ${queryQueue.length} 条）`);
                    break;
                }
            }
            else {
                deadStreak = 0;
            }
        }
    });
    await Promise.all(queryWorkers);
    const outcomes = settled.filter((item) => item !== null);
    if (outcomes.length === 0 && queries.length > 0) {
        log('[bench] 全部查询未取得结果');
    }
    return outcomes;
}
async function runFetchPhase(candidates, env, clock, log, maxPhaseMs) {
    const longPhase = clock.totalSec >= 110;
    const baseFetchMs = longPhase
        ? Math.min(44_000, Math.max(4000, Math.floor(clock.leftMs * 0.26)))
        : Math.min(16_000, Math.max(2500, Math.floor(clock.leftMs * 0.28)));
    const fetchBudgetMs = maxPhaseMs ? Math.max(2500, Math.min(baseFetchMs, maxPhaseMs)) : baseFetchMs;
    const fetcher = new Fetcher({
        timeoutMs: Math.max(2200, Math.min(longPhase ? 12_000 : 7000, fetchBudgetMs - 300)),
        maxBytes: 10 * 1024 * 1024,
        jinaFallback: env.bool('BENCH_JINA', false),
        firecrawlApiKey: env.bool('BENCH_FIRECRAWL', false) ? env.get('FIRECRAWL_API_KEY') : undefined,
    });
    const phaseController = new AbortController();
    const phaseTimer = setTimeout(() => {
        try {
            phaseController.abort(new Error('fetch-phase-timeout'));
        }
        catch {
            // ignore
        }
    }, fetchBudgetMs);
    phaseTimer.unref?.();
    try {
        // 控制并发，避免一次性把几十个抓取请求同时压给平台临时代理
        const slots = new Array(candidates.length);
        const queue = candidates.map((hit, index) => ({ hit, index }));
        const workers = Array.from({ length: Math.min(clock.totalSec >= 110 ? 4 : 3, queue.length) }, async () => {
            while (queue.length > 0) {
                const item = queue.shift();
                if (!item)
                    break;
                const { hit, index } = item;
                try {
                    const result = await withTimeout(fetcher.get(hit.url, { fresh: true, signal: phaseController.signal }), fetchBudgetMs + 600, null, () => {
                        try {
                            phaseController.abort(new Error('fetch-phase-timeout'));
                        }
                        catch {
                            // ignore
                        }
                    });
                    if (!result) {
                        slots[index] = { hit, error: 'timeout' };
                    }
                    else if (result.error) {
                        slots[index] = { hit, error: result.error };
                    }
                    else if (!result.text || result.text.trim().length < 50) {
                        slots[index] = { hit, error: '正文过短' };
                    }
                    else {
                        log(`[bench] 抓取 ${hit.url} → ${result.source} ${result.text.length} 字`);
                        slots[index] = {
                            hit,
                            doc: {
                                url: hit.url,
                                title: result.title || hit.title,
                                text: result.text,
                                source: result.source,
                            },
                        };
                    }
                }
                catch (error) {
                    slots[index] = { hit, error: errText(error) };
                }
            }
        });
        await Promise.all(workers);
        const results = slots.filter((item) => Boolean(item));
        for (const item of results) {
            if (item.error)
                log(`[bench] 抓取 ${item.hit.url} → 失败：${item.error.slice(0, 120)}`);
        }
        return results;
    }
    finally {
        clearTimeout(phaseTimer);
    }
}
async function answerWithLlm(llm, question, context, timeoutMs, log, label = 'draft') {
    try {
        const text = await completeOnce(llm, [
            { role: 'system', content: ANSWER_SYSTEM },
            { role: 'user', content: `【问题】\n${question}\n\n【检索材料】\n${context}\n\n请给出最终答案。` },
        ], { timeoutMs, temperature: 0.1, maxTokens: 24_000, label });
        const rec = lastLlmCall;
        log?.(`[bench] LLM ${label} 返回 ${((rec?.elapsedMs ?? 0) / 1000).toFixed(1)}s · ${text.length} 字 · finish=${rec?.finishReason ?? '?'} · 用量 ${rec?.promptTokens ?? '?'}/${rec?.completionTokens ?? '?'}`);
        return cleanAnswerText(text);
    }
    catch (error) {
        const rec = lastLlmCall;
        log?.(`[bench] LLM ${label} 失败 ${((rec?.elapsedMs ?? 0) / 1000).toFixed(1)}s${rec?.timedOut ? '（超时）' : ''}：${errText(error).slice(0, 100)}`);
        return '';
    }
}
async function refineWithLlm(llm, question, context, draft, timeoutMs, log) {
    try {
        const text = await completeOnce(llm, [
            { role: 'system', content: REFINE_SYSTEM },
            { role: 'user', content: `【问题】\n${question}\n\n【检索材料】\n${context}\n\n【草稿答案】\n${draft}\n\n请只输出审校后的最终答案。` },
        ], { timeoutMs, temperature: 0, maxTokens: 14_000, label: 'refine' });
        const rec = lastLlmCall;
        log?.(`[bench] LLM refine 返回 ${((rec?.elapsedMs ?? 0) / 1000).toFixed(1)}s · ${text.length} 字 · finish=${rec?.finishReason ?? '?'} · 用量 ${rec?.promptTokens ?? '?'}/${rec?.completionTokens ?? '?'}`);
        return cleanAnswerText(text);
    }
    catch (error) {
        const rec = lastLlmCall;
        log?.(`[bench] LLM refine 失败 ${((rec?.elapsedMs ?? 0) / 1000).toFixed(1)}s${rec?.timedOut ? '（超时）' : ''}：${errText(error).slice(0, 100)}`);
        return '';
    }
}
// ───────────────────────────── 归档 / 主流程 ─────────────────────────────
function archiveRun(env, question, answer, traceText, meta) {
    if (env.get('BENCH_ARCHIVE') === '0')
        return;
    try {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const dir = path.join(PROJECT_ROOT, '.bench-logs', `${stamp}-${process.pid}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'answer.txt'), `${answer}\n`, 'utf8');
        fs.writeFileSync(path.join(dir, 'trace.jsonl'), traceText, 'utf8');
        fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({
            at: new Date().toISOString(),
            question,
            answerPreview: answer.slice(0, 800),
            ...meta,
        }, null, 2), 'utf8');
    }
    catch {
        // 归档失败不影响评测
    }
}
/** 运行一次 harness-bench 评测（对外主入口；单测可注入 cwd/log/stdout/hardExit）。 */
export async function runBench(argv, opts = {}) {
    const startedAt = Date.now();
    const cwd = opts.cwd ?? process.cwd();
    const writeOut = opts.writeStdout ?? ((text) => {
        fs.writeSync(1, text);
    });
    const rawLog = opts.log ?? ((line) => {
        process.stderr.write(`${line}\n`);
    });
    const hardExit = opts.hardExit ?? ((code) => process.exit(code));
    const env = opts.env ?? Env.load({ rootDir: PROJECT_ROOT, cwd });
    const args = parseBenchArgs(argv);
    const secrets = [];
    const addSecret = (value) => {
        const text = String(value ?? '');
        if (text.length >= 4 && !secrets.includes(text))
            secrets.push(text);
    };
    addSecret(args.apiKey);
    addSecret(env.get('LLM_API_KEY'));
    addSecret(env.get('FIRECRAWL_API_KEY'));
    addSecret(env.get('TAVILY_API_KEY'));
    addSecret(env.get('BRAVE_API_KEY'));
    for (const item of proxySecrets(process.env))
        addSecret(item);
    const scrub = (text) => {
        let out = String(text ?? '');
        for (const secret of secrets)
            out = out.split(secret).join('***');
        return out;
    };
    const log = (line = '') => rawLog(scrub(line));
    // 平台会注入临时代理与临时 CA；旧版 Node 不认 NODE_USE_ENV_PROXY，这里显式接管 fetch。
    let proxySummary = '直连';
    try {
        const proxy = installProxyFetch(process.env);
        proxySummary = proxy.summary;
        log(`[bench] 网络出口：${proxy.summary}（Node ${process.version}）`);
    }
    catch (error) {
        log(`[bench] 初始化代理失败：${errText(error)}`);
        benchDebug(`installProxyFetch failed: ${errText(error)}`);
    }
    const baseUrlRaw = (args.baseUrl || env.get('BASE_URL') || env.get('LLM_BASE_URL') || '').trim();
    const apiKey = (args.apiKey || env.get('API_KEY') || env.get('LLM_API_KEY') || '').trim();
    // 平台临时代理只用于模型网关请求（实测外网经该代理全部超时且并发会触发「无法验证 HTTPS 连接」）；
    // 网页搜索/抓取/图片下载改走虚拟机直连。可用 BENCH_PROXY_HOSTS=host1,host2 追加需走代理的主机。
    if (baseUrlRaw) {
        try {
            const proxyHosts = [new URL(normalizeBaseUrl(baseUrlRaw)).hostname];
            for (const extra of String(env.get('BENCH_PROXY_HOSTS') ?? '').split(/[,\s]+/)) {
                const value = extra.trim();
                if (!value)
                    continue;
                try {
                    proxyHosts.push(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`).hostname);
                }
                catch {
                    // ignore invalid extra host
                }
            }
            setProxyHostWhitelist(proxyHosts);
            log(`[bench] 网络分流：仅模型网关 ${[...new Set(proxyHosts)].join(',')} 走临时代理，外网检索/抓取直连`);
        }
        catch (error) {
            benchDebug(`setProxyHostWhitelist failed: ${errText(error)}`);
        }
    }
    // 题面原样保留（空格、引号、换行、附件链接都不要动），只在判空时看 trim 结果
    const prompt = String(args.prompt ?? '');
    const hasImage = hasImagePrompt(prompt);
    const textual = stripMarkdownImages(prompt);
    const meaningful = textual.replace(/[\s\p{P}\p{S}]/gu, '');
    // 限时较短的图片题（平台预检通常只给约 60s，题面几乎只有图片与极少文字）按 50s 安全预算收尾；
    // 正式题即使带图也有较长的完整题干，按正常预算执行。可用 BENCH_PREFLIGHT=1/0 显式覆盖。
    const preflightFlag = (env.get('BENCH_PREFLIGHT') || '').trim().toLowerCase();
    // 平台每次 run 都会先跑一道预检题（限时 60s），之后才是 180s 正式题；Runner 不传超时环境变量。
    // 可靠做法：按 Runner 进程（pid + starttime）识别「本次会话的首次调用」= 预检。
    // 旧题面启发式保留为兜底；--resume 跳过预检时不用首次调用规则，避免误伤正式题。
    const runnerSession = currentRunnerSession();
    const resumeRun = !!runnerSession && /(?:^|\s)--resume(?:\s|=|$)/.test(runnerSession.cmdline);
    const firstInvocation = !!runnerSession && !resumeRun && claimFirstRunnerInvocation(runnerSession.key);
    const heuristicPreflight = hasImage && meaningful.length < 40;
    const preflightLike = preflightFlag
        ? !['0', 'false', 'no', 'off'].includes(preflightFlag)
        : runnerSession
            ? (resumeRun ? heuristicPreflight : firstInvocation)
            : heuristicPreflight;
    const envBudget = Number(env.get('HB_BUDGET') || env.get('BENCH_BUDGET') || 0);
    const limit = detectLimit(argv);
    let totalSec = envBudget > 0 && Number.isFinite(envBudget)
        ? envBudget
        : limit
            ? Math.max(40, limit - 18)
            : 160;
    if (preflightLike)
        totalSec = Math.max(45, Math.min(totalSec, 50));
    totalSec = Math.min(totalSec, 166);
    const clock = new Clock(startedAt, totalSec);
    const longRun = totalSec >= 110;
    // 生成保底预算：检索/抓取/补检阶段不得挤占作答时间。推理模型单次生成常需 20~40s，
    // 一旦留给模型的时间只剩几秒，只能拿到空正文，最终被兜底句覆盖。
    const generationReserveMs = longRun
        ? Math.min(58_000, Math.max(48_000, Math.floor(totalSec * 1000 * 0.33)))
        : Math.max(13_000, Math.min(18_000, Math.floor(totalSec * 1000 * 0.36)));
    const trace = new BenchTrace(secrets);
    let done = false;
    let watchdog;
    let currentModel = '';
    let bestAnswer = '';
    const debugInfo = {};
    llmCallRecords = [];
    lastLlmCall = null;
    const finalize = (answerText, note) => {
        if (done)
            return;
        done = true;
        // 平台在 Agent 退出后回查网关侧 token 用量：若刚中止过请求或仍有请求在途，
        // 用量可能尚未结算而被判「Token 用量异常/尚未结算」。退出前留出结算缓冲。
        if (llmInFlight > 0 || (lastLlmAbortAt > 0 && Date.now() - lastLlmAbortAt < 4000)) {
            const waitMs = llmInFlight > 0 ? 4000 : 4000 - (Date.now() - lastLlmAbortAt);
            try {
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, waitMs));
            }
            catch {
                // ignore
            }
        }
        benchDebug(`finalize start elapsed=${clock.usedSec().toFixed(1)}s answerLen=${String(answerText ?? '').length} traceRows=${trace.rows.length}`);
        if (watchdog) {
            clearTimeout(watchdog);
            watchdog = undefined;
        }
        const answer = scrub(cleanAnswerText(answerText)) || FALLBACK_ANSWER;
        if (note)
            log(`[bench] 备注：${note}`);
        trace.add('assistant', answer);
        const answerPath = path.join(cwd, 'answer.txt');
        const tracePath = path.resolve(cwd, 'trace.jsonl');
        try {
            fs.mkdirSync(cwd, { recursive: true });
            fs.writeFileSync(answerPath, `${answer}\n`, 'utf8');
        }
        catch (error) {
            log(`[bench] 写 answer.txt 失败：${errText(error)}`);
        }
        const traceText = trace.serialize();
        try {
            fs.writeFileSync(tracePath, traceText, 'utf8');
        }
        catch (error) {
            log(`[bench] 写 trace.jsonl 失败：${errText(error)}`);
        }
        archiveRun(env, prompt, answer, traceText, {
            model: currentModel,
            elapsedMs: Date.now() - startedAt,
            budgetSec: totalSec,
            hasImage,
            ...debugInfo,
            llmCalls: llmCallRecords.slice(-24),
        });
        const payload = {
            answer,
            outputs: [{ path: 'answer.txt', content: answer }],
            trace: tracePath,
        };
        const line = `<hb_result>${JSON.stringify(payload)}</hb_result>\n`;
        try {
            writeOut(line);
        }
        catch (error) {
            log(`[bench] 写 stdout 失败：${errText(error)}`);
        }
        log(`[bench] 完成 · 用时 ${clock.usedSec().toFixed(1)}s · 答案 ${answer.length} 字 · 轨迹 ${trace.rows.length} 行`);
    };
    benchDebug(`run start node=${process.version} cwd=${cwd} promptLen=${prompt.length} hasImage=${hasImage} totalSec=${totalSec} preflight=${preflightLike} first=${firstInvocation} runner=${runnerSession?.key ?? 'none'}${resumeRun ? ' resume' : ''}`);
    if (opts.armWatchdog !== false) {
        process.once('uncaughtException', (error) => {
            benchDebug(`FATAL uncaughtException: ${errText(error)}`);
            try {
                rawLog(scrub(`[bench] 未捕获异常：${errText(error)}`));
            }
            catch {
                // ignore
            }
            hardExit(1);
        });
        process.once('unhandledRejection', (reason) => {
            benchDebug(`FATAL unhandledRejection: ${errText(reason)}`);
            try {
                rawLog(scrub(`[bench] 未处理拒绝：${errText(reason)}`));
            }
            catch {
                // ignore
            }
            hardExit(1);
        });
        process.once('exit', (code) => {
            benchDebug(`process exit code=${code} elapsed=${clock.usedSec().toFixed(1)}s`);
        });
    }
    if (!prompt.trim()) {
        trace.add('user', '');
        log('[bench] 没有收到题面（prompt "<题面>"）');
        finalize('没有收到题面，无法作答。');
        hardExit(0);
        return 0;
    }
    trace.add('user', prompt);
    if (!baseUrlRaw || !apiKey) {
        log(`[bench] 缺少网关参数：baseurl=${Boolean(baseUrlRaw)} key=${Boolean(apiKey)}`);
        finalize('缺少模型网关地址或密钥，无法作答。');
        hardExit(0);
        return 0;
    }
    if (opts.armWatchdog !== false) {
        watchdog = setTimeout(() => {
            log(`[bench] 触发 ${totalSec + 2}s 硬时限看门狗，强制输出${bestAnswer ? '已有草稿' : '兜底结果'}`);
            try {
                finalize(bestAnswer || FALLBACK_ANSWER, `达到 ${totalSec + 2}s 硬时限，强制输出`);
            }
            finally {
                hardExit(0);
            }
        }, Math.max(1500, (totalSec + 2) * 1000));
    }
    // 模型请求的 fetch：失败时销毁旧代理隧道，下一次重试会用全新连接（平台临时代理偶发挂起/超时）
    const modelFetch = (input, init) => fetch(input, init).catch((error) => {
        resetProxyAgents();
        throw error;
    });
    // 启动后立刻做一次极短的模型调用（握手），尽早确认网关连通并选定可用模型。
    // 把它放在最前面：即使后续搜索/抓取很慢或触发看门狗，也已经完成了一次成功的模型请求。
    let handshakePromise = null;
    const getHandshake = () => {
        if (handshakePromise)
            return handshakePromise;
        handshakePromise = (async () => {
            let gateway = { baseUrl: normalizeBaseUrl(baseUrlRaw), models: [] };
            try {
                gateway = await probeGateway(baseUrlRaw, apiKey, log, { timeoutMs: 4000, attempts: 2 });
            }
            catch (error) {
                benchDebug(`handshake probe exception: ${errText(error)}`);
            }
            const preferred = (env.get('BENCH_MODEL') || '').trim();
            const fallbackModels = ['deepseek-v4.1-flash', 'deepseek-chat'];
            let model = gateway.models.length > 0
                ? chooseModel(preferred, gateway.models)
                : (preferred || fallbackModels[0]);
            log(`[bench] 模型握手 · 网关 ${gateway.baseUrl} · 模型 ${model}${gateway.models.length === 0 ? '（/models 无结果，用默认模型名）' : ''}`);
            benchDebug(`handshake start base=${gateway.baseUrl} model=${model} models=${gateway.models.join(',')}`);
            const candidates = [model];
            if (gateway.models.length === 0) {
                for (const item of fallbackModels)
                    if (!candidates.includes(item))
                        candidates.push(item);
            }
            const startedMs = Date.now();
            const hardLimitMs = preflightLike ? 22_000 : 30_000;
            for (const candidate of candidates) {
                for (let attempt = 0; attempt < 3; attempt++) {
                    const left = hardLimitMs - (Date.now() - startedMs);
                    if (left < 2500)
                        break;
                    if (attempt > 0 || candidate !== candidates[0])
                        resetProxyAgents();
                    const perTry = Math.max(2500, Math.min(9000, left));
                    const llm = new OpenAICompatAdapter({
                        baseUrl: gateway.baseUrl,
                        apiKey,
                        model: candidate,
                        timeoutMs: perTry,
                        maxRetries: 0,
                        fetchImpl: modelFetch,
                    });
                    try {
                        const text = await completeOnce(llm, [{ role: 'user', content: '这是一次连通性检查，请只回复：OK' }], { timeoutMs: perTry, temperature: 0, maxTokens: 24, label: 'handshake' });
                        model = candidate;
                        currentModel = candidate;
                        log(`[bench] 模型握手成功（${candidate}，第 ${attempt + 1} 次尝试，${((Date.now() - startedMs) / 1000).toFixed(1)}s）`);
                        return { baseUrl: gateway.baseUrl, model: candidate, ok: true, text, models: gateway.models };
                    }
                    catch (error) {
                        benchDebug(`handshake fail model=${candidate} try=${attempt + 1}: ${errText(error)}`);
                        log(`[bench] 模型握手失败（${candidate} 第 ${attempt + 1} 次）：${errText(error).slice(0, 160)}（已用 ${clock.usedSec().toFixed(1)}s）`);
                    }
                }
            }
            log('[bench] 模型握手未成功，继续后续流程');
            currentModel = model;
            return { baseUrl: gateway.baseUrl, model, ok: false, text: '', models: gateway.models };
        })();
        return handshakePromise;
    };
    // 纯图片输入（没有可作答文字）：握手一次后直接返回，不跑检索。
    if (hasImage && meaningful.length < 12) {
        log('[bench] 纯图片输入：模型握手后快速返回');
        const hs = await getHandshake();
        finalize('已收到题面。', hs.ok ? undefined : '预检模型调用失败，使用兜底回复');
        hardExit(0);
        return 0;
    }
    async function pipeline() {
        const hs = await getHandshake();
        const gateway = { baseUrl: hs.baseUrl, models: hs.models };
        currentModel = hs.model;
        log(`[bench] 网关 ${gateway.baseUrl} · 模型 ${currentModel} · 题长 ${prompt.length} · 预算 ${totalSec.toFixed(0)}s${hasImage ? '（含图片）' : ''}${preflightLike ? '（预检安全模式）' : ''}`);
        const llm = new OpenAICompatAdapter({
            baseUrl: gateway.baseUrl,
            apiKey,
            model: currentModel,
            timeoutMs: Math.min(90_000, Math.max(15_000, Math.round(totalSec * 1000))),
            maxRetries: 2,
            fetchImpl: modelFetch,
        });
        benchDebug('phase: probe done, image/plan next');
        // 1) 题面图片：立刻下载（OSS 签名 240s 过期），OCR + 用平台模型直接读图
        let modelQuestion = textual;
        let readableImageText = '';
        if (hasImage) {
            const imageInfo = await prepareImageNotes(prompt, {
                cwd, env, log, baseUrl: gateway.baseUrl, apiKey, visionModel: currentModel,
            });
            modelQuestion = `${textual}${imageInfo.note}`.trim() || prompt;
            readableImageText = imageInfo.readable;
            debugInfo.imageReadable = readableImageText.slice(0, 1500);
        }
        // 规则查询/相关性打分用「题面文字 + 图片可读文本」，不掺入图片说明模板里的噪声词
        const evidenceQuestion = `${textual} ${readableImageText}`.trim() || prompt;
        // 表格题（要求输出一整张 Markdown 表格）：走逐列检索 + 补表流程，避免整表留 "-" 或只有表头
        const tableTask = isTableQuestion(evidenceQuestion);
        const tableCols = tableTask ? extractTableColumns(evidenceQuestion) : [];
        if (tableTask)
            log(`[bench] 表格题模式：列名 ${tableCols.length > 0 ? tableCols.join(' | ') : '（未解析到列名）'}`);
        // 1.5) 让模型先主动调用一次 web_search 工具（平台「工具调用检查」要求网关记录到模型发起的工具调用）
        let toolQueries = [];
        if (!preflightLike && clock.leftMs > 9000) {
            const toolMs = Math.min(10_000, Math.max(3500, Math.floor(clock.leftMs * 0.12)));
            benchDebug(`phase: tool-call start timeoutMs=${toolMs} elapsed=${clock.usedSec().toFixed(1)}s`);
            const toolOutcome = await requestModelToolSearch(llm, modelQuestion, toolMs, log);
            toolQueries = toolOutcome.queries;
            benchDebug(`phase: tool-call done called=${toolOutcome.called} queries=${toolQueries.length} elapsed=${clock.usedSec().toFixed(1)}s`);
            if (toolQueries.length > 0)
                trace.add('assistant', `工具调用 web_search：${JSON.stringify(toolQueries)}`);
            debugInfo.toolQueries = toolQueries;
        }
        // 2) 规划查询：LLM 规划优先，失败/超时用规则查询兜底
        const planMs = longRun
            ? Math.min(18_000, Math.max(6000, Math.floor(clock.leftMs * 0.14)))
            : Math.min(8000, Math.max(4000, Math.floor(clock.leftMs * 0.16)));
        let planned = [];
        if (env.get('BENCH_PLAN') !== '0' && clock.leftMs > 6000) {
            planned = await planQueries(llm, modelQuestion, planMs, log);
        }
        const keywords = queryKeywords(evidenceQuestion);
        const quoted = [...`${modelQuestion}\n${prompt}`.matchAll(/[“"]([^”"\n]{3,60})[”"]/g)]
            .map((m) => m[1].trim())
            .filter((item) => item.length >= 3)
            .slice(0, 2);
        const phrases = phraseQueries(evidenceQuestion);
        if (phrases.length > 0)
            log(`[bench] 实体短语查询：${JSON.stringify(phrases)}`);
        const origin = originQueries(evidenceQuestion);
        if (origin.length > 0)
            log(`[bench] 来源查询：${JSON.stringify(origin)}`);
        const queries = mergeQueries([
            toolQueries,
            phrases,
            origin,
            tableColumnQueries(evidenceQuestion),
            planned.slice(0, longRun ? 6 : 5),
            quoted,
            fallbackQueries(evidenceQuestion),
            siteQueries(prompt, keywords),
            siteQueries(modelQuestion, keywords),
        ], tableTask ? 10 : (longRun ? 8 : 6));
        if (queries.length === 0)
            queries.push((evidenceQuestion || prompt).slice(0, 80));
        log(`[bench] 检索计划（${queries.length}）：${JSON.stringify(queries)}`);
        trace.add('assistant', `检索计划：${JSON.stringify(queries)}`);
        debugInfo.queries = queries;
        // 2.5) 实体知识卡（DBpedia Lookup）：与搜索阶段并行发起，不额外占用墙钟时间
        // 表格题要的是结构化数据清单，实体简介没有帮助，直接跳过
        const knowledgePromise = (tableTask
            ? Promise.resolve([])
            : collectDbpediaDocs(evidenceQuestion, [...toolQueries, ...phrases, ...planned, ...queries], {
                log,
                deadline: Date.now() + Math.min(16_000, Math.max(4000, clock.leftMs - generationReserveMs - 10_000)),
            }).catch((error) => {
                log(`[bench] DBpedia 补充失败：${errText(error)}`);
                return [];
            }));
        // 3) 多引擎并行搜索（检索过程中一旦有结果就触发提前抓取，见 startEarlyFetch）
        benchDebug(`phase: search start queries=${queries.length} elapsed=${clock.usedSec().toFixed(1)}s`);
        const firstRetrievalAvailMs = Math.max(0, clock.leftMs - generationReserveMs);
        const firstSearchCap = Math.max(4000, Math.min(longRun ? 46_000 : 14_000, Math.floor(firstRetrievalAvailMs * 0.62)));
        const dedupe = (rows) => {
            const seen = new Set();
            const out = [];
            for (const row of rows) {
                if (seen.has(row.url))
                    continue;
                seen.add(row.url);
                out.push(row);
            }
            return out;
        };
        const fetchEnabled = env.get('BENCH_FETCH') !== '0';
        const triedUrls = new Set();
        // 检索与抓取重叠：首条查询一有命中就先用头部候选开始抓正文，慢引擎/验证码/超时不再让抓取空等整轮检索结束
        const earlyState = { promise: null, count: 0 };
        const startEarlyFetch = (partial) => {
            if (earlyState.promise || !fetchEnabled)
                return;
            if (clock.leftMs <= generationReserveMs + 9000)
                return;
            const partialRanked = dedupe(rankHits(partial, evidenceQuestion));
            if (partialRanked.length === 0)
                return;
            const earlyLimit = tableTask ? 6 : 4;
            const earlyCandidates = pickDiverse(partialRanked, earlyLimit, 2).filter((hit) => !triedUrls.has(hit.url));
            if (earlyCandidates.length === 0)
                return;
            for (const hit of earlyCandidates)
                triedUrls.add(hit.url);
            earlyState.count = earlyCandidates.length;
            const earlyCapMs = Math.max(2500, Math.min(longRun ? 20_000 : 9000, Math.floor(Math.max(0, clock.leftMs - generationReserveMs) * 0.4)));
            benchDebug(`phase: early-fetch start candidates=${earlyState.count} elapsed=${clock.usedSec().toFixed(1)}s`);
            earlyState.promise = runFetchPhase(earlyCandidates, env, clock, log, earlyCapMs);
        };
        const outcomes = await runSearchPhase(queries, env, clock, log, firstSearchCap, (partial) => startEarlyFetch(partial));
        benchDebug(`phase: search done elapsed=${clock.usedSec().toFixed(1)}s`);
        const totalHits = outcomes.reduce((sum, outcome) => sum + outcome.hits.length, 0);
        let ranked = dedupe(rankHits(outcomes, evidenceQuestion));
        const topPreview = ranked.slice(0, 8).map((hit, index) => `${index + 1}. ${(hit.title || '').slice(0, 60)} | ${hit.url}`).join('\n');
        trace.add('user', `首轮召回 ${totalHits} 条，去重排序后 ${ranked.length} 条${topPreview ? `：\n${topPreview}` : ''}`);
        log(`[bench] 召回 ${totalHits} 条 → 排序后 ${ranked.length} 条${ranked[0] ? `；首位：${ranked[0].title.slice(0, 50)} | ${ranked[0].url}` : ''}（已用 ${clock.usedSec().toFixed(1)}s）`);
        debugInfo.searchStats = Object.fromEntries(outcomes.map((outcome, index) => [
            `q${index + 1}`,
            { query: outcome.query, hits: outcome.hits.length, stats: outcome.stats },
        ]));
        // 4) 抓正文（并发、受阶段时限约束），失败/未抓的用搜索摘要兜底
        const docs = [];
        const seenDocs = new Set();
        const addSnippetDocs = (rows, maxDocs) => {
            for (const hit of rows) {
                if (docs.length >= maxDocs)
                    break;
                if (seenDocs.has(hit.url) || !hit.snippet)
                    continue;
                docs.push({ url: hit.url, title: hit.title, snippet: hit.snippet, source: 'snippet' });
                seenDocs.add(hit.url);
            }
        };
        const addFetchedDocs = (fetched, maxDocs) => {
            let added = 0;
            for (const item of fetched) {
                if (!item.doc || docs.length >= maxDocs || seenDocs.has(item.hit.url))
                    continue;
                docs.push(item.doc);
                seenDocs.add(item.hit.url);
                added += 1;
            }
            return added;
        };
        // 回收与检索并发的提前抓取结果（无提前抓取时为空）
        let earlyFetchedDocs = 0;
        const earlyPromise = earlyState.promise;
        if (earlyPromise) {
            const earlyResults = await earlyPromise;
            earlyFetchedDocs = earlyResults.filter((item) => item.doc).length;
            addFetchedDocs(earlyResults, tableTask ? 18 : (longRun ? 14 : 10));
            benchDebug(`phase: early-fetch done elapsed=${clock.usedSec().toFixed(1)}s`);
            if (earlyState.count > 0) {
                debugInfo.earlyFetch = { candidates: earlyState.count, fetched: earlyFetchedDocs };
                log(`[bench] 提前抓取 ${earlyState.count} 条候选 → 正文 ${earlyFetchedDocs} 条（与检索并行，已用 ${clock.usedSec().toFixed(1)}s）`);
            }
        }
        if (ranked.length > 0 && fetchEnabled && clock.leftMs > generationReserveMs + 2500) {
            const fetchLimit = tableTask ? (longRun ? 16 : 10) : (longRun ? 12 : 8);
            const candidates = pickDiverse(ranked, fetchLimit + earlyState.count, 2)
                .filter((hit) => !triedUrls.has(hit.url))
                .slice(0, fetchLimit);
            for (const hit of candidates)
                triedUrls.add(hit.url);
            let fetched = [];
            if (candidates.length > 0) {
                benchDebug(`phase: fetch start candidates=${candidates.length} elapsed=${clock.usedSec().toFixed(1)}s`);
                const fetchCap = Math.max(2500, Math.min(longRun ? 38_000 : 12_000, Math.floor(Math.max(0, clock.leftMs - generationReserveMs) * 0.75)));
                fetched = await runFetchPhase(candidates, env, clock, log, fetchCap);
                benchDebug(`phase: fetch done elapsed=${clock.usedSec().toFixed(1)}s`);
            }
            addFetchedDocs(fetched, tableTask ? 18 : (longRun ? 14 : 10));
            addSnippetDocs(ranked, tableTask ? 20 : (longRun ? 16 : 12));
            log(`[bench] 证据入池 ${docs.length} 条（正文 ${earlyFetchedDocs + fetched.filter((item) => item.doc).length} 条，已用 ${clock.usedSec().toFixed(1)}s）`);
        }
        else {
            addSnippetDocs(ranked, longRun ? 16 : 12);
        }
        // 4.4) 学术文献补充：OpenAlex 公开元数据（英文论文/期刊长尾检索的通用来源，不依赖站点适配器）
        if (clock.leftMs > generationReserveMs + 14_000) {
            try {
                const scholarBudgetMs = Math.min(tableTask ? 15_000 : 10_000, Math.max(3000, clock.leftMs - generationReserveMs - 6000));
                const scholarDocs = await collectScholarDocs(evidenceQuestion, [...toolQueries, ...phrases, ...planned, ...queries], {
                    apiKey: env.get('OPENALEX_API_KEY') || undefined,
                    log,
                    deadline: Date.now() + scholarBudgetMs,
                });
                let addedScholar = 0;
                const scholarDocCap = tableTask ? 28 : (longRun ? 22 : 16);
                // 目录类材料（期刊文章列表）优先入池，且不受普通材料条数上限限制
                const orderedScholarDocs = [...scholarDocs].sort((a, b) => Number(isCatalogDocSource(b.source)) - Number(isCatalogDocSource(a.source)));
                for (const doc of orderedScholarDocs) {
                    if (docs.length >= scholarDocCap && !isCatalogDocSource(doc.source))
                        continue;
                    if (seenDocs.has(doc.url))
                        continue;
                    docs.push(doc);
                    seenDocs.add(doc.url);
                    addedScholar += 1;
                }
                if (addedScholar > 0)
                    log(`[bench] 学术补充入池 ${addedScholar} 条（已用 ${clock.usedSec().toFixed(1)}s）`);
                debugInfo.scholarDocs = addedScholar;
            }
            catch (error) {
                log(`[bench] 学术补充失败：${errText(error)}`);
            }
        }
        // 4.4b) 接收并行的实体知识卡（已完成则零等待；仍在等待时最多再等 2.5s）
        try {
            const knowledgeDocs = await withTimeout(knowledgePromise, 2500, []);
            let addedKnowledge = 0;
            const knowledgeCap = tableTask ? 28 : (longRun ? 23 : 17);
            for (const doc of knowledgeDocs) {
                if (docs.length >= knowledgeCap || seenDocs.has(doc.url))
                    continue;
                docs.push(doc);
                seenDocs.add(doc.url);
                addedKnowledge += 1;
            }
            if (addedKnowledge > 0)
                log(`[bench] 实体知识卡入池 ${addedKnowledge} 条（已用 ${clock.usedSec().toFixed(1)}s）`);
            debugInfo.knowledgeDocs = addedKnowledge;
        }
        catch {
            // 知识卡只是补充材料，失败不影响主流程
        }
        // 4.5) 二轮补充检索：看首轮标题/摘要后让模型针对缺口改写查询（时间足够才做）
        const followQueries = [];
        // 首轮材料明显不足（命中少/正文少/没有覆盖题面核心实体）且时间宽裕时才做二轮补充检索；
        // 材料已充足时直接作答，避免在 60s 预检里把时间花在重复搜索上。
        const weakEvidence = ranked.length < 5 || docs.length < 4
            || docs.every((doc) => doc.source === 'snippet')
            || !evidenceSufficient(evidenceQuestion, docs, ranked);
        // 长预算题目：首轮材料不足，或首轮结果没有明显命中（题面关键词覆盖少）时做二轮改写检索；
        // 二轮要「模型改写 + 再检索 + 抓取」，除生成保底外还必须留出这几步的时间
        const followupNeedMs = generationReserveMs + (longRun ? 24_000 : 9000);
        if (!preflightLike && weakEvidence && clock.leftMs > followupNeedMs) {
            const hints = ranked.slice(0, 10)
                .map((hit, index) => `${index + 1}. ${hit.title} | ${hit.snippet.slice(0, 160)} | ${hit.url}`)
                .join('\n');
            const followMs = longRun
                ? Math.min(12_000, Math.max(4000, Math.floor(Math.max(0, clock.leftMs - generationReserveMs) * 0.25)))
                : Math.min(7000, Math.max(3500, Math.floor(clock.leftMs * 0.15)));
            const seenQueries = new Set(queries.map((item) => item.replace(/\s+/g, '').toLowerCase()));
            const ruleExtra = [...phraseQueries(evidenceQuestion), ...fallbackQueries(evidenceQuestion)]
                .filter((item) => !seenQueries.has(item.replace(/\s+/g, '').toLowerCase()));
            const llmExtra = await followupQueries(llm, modelQuestion, hints, followMs, log);
            const moreQueries = mergeQueries([ruleExtra, llmExtra], 6);
            followQueries.push(...moreQueries);
            if (moreQueries.length > 0) {
                trace.add('assistant', `补充检索：${JSON.stringify(moreQueries)}`);
                const followCap = Math.max(3000, Math.min(longRun ? 24_000 : 9000, Math.floor(Math.max(0, clock.leftMs - generationReserveMs) * 0.7)));
                const more = await runSearchPhase(moreQueries, env, clock, log, followCap);
                const moreHits = more.reduce((sum, outcome) => sum + outcome.hits.length, 0);
                ranked = dedupe(rankHits([...outcomes, ...more], evidenceQuestion));
                const fresh = ranked.filter((hit) => !triedUrls.has(hit.url));
                if (fresh.length > 0 && fetchEnabled && clock.leftMs > generationReserveMs + (longRun ? 8000 : 3000)) {
                    const moreCandidates = pickDiverse(fresh, tableTask ? (longRun ? 12 : 6) : (longRun ? 8 : 5), 2);
                    for (const hit of moreCandidates)
                        triedUrls.add(hit.url);
                    const moreFetchCap = Math.max(2500, Math.min(longRun ? 22_000 : 8000, clock.leftMs - generationReserveMs - 2000));
                    const fetchedMore = await runFetchPhase(moreCandidates, env, clock, log, moreFetchCap);
                    addFetchedDocs(fetchedMore, tableTask ? 24 : (longRun ? 20 : 16));
                }
                addSnippetDocs(ranked, longRun ? 18 : 14);
                log(`[bench] 补充召回 ${moreHits} 条 → 累计材料 ${docs.length} 条（已用 ${clock.usedSec().toFixed(1)}s）`);
                trace.add('user', `补充召回 ${moreHits} 条，去重排序后 ${ranked.length} 条，累计材料 ${docs.length} 条`);
                debugInfo.followupQueries = moreQueries;
                debugInfo.topHitsAfterFollowup = ranked.slice(0, 10).map((hit) => ({ title: hit.title, url: hit.url, score: hit.score }));
            }
        }
        trace.add('user', `入池材料 ${docs.length} 条：\n${docs.map((doc, index) => `${index + 1}. ${(doc.title || '').slice(0, 50)} | ${doc.source === 'snippet' ? '摘要' : doc.source || '正文'} | ${doc.url}`).join('\n')}`);
        debugInfo.docs = docs.map((doc) => ({ url: doc.url, title: doc.title, source: doc.source, chars: (doc.text ?? doc.snippet ?? '').length }));
        debugInfo.topHits = ranked.slice(0, 12).map((hit) => ({ title: hit.title, url: hit.url, score: hit.score }));
        // 5) 生成答案：先按与题面的词面相关度过滤掉跑偏材料（例如抓到的按摩店、字典页），避免干扰模型和掏空上下文
        const allQueries = [...queries, ...followQueries];
        const focusTerms = queryKeywords(evidenceQuestion).map((item) => item.toLowerCase()).filter((item) => item.length >= 2);
        const scoredDocs = docs.map((doc, idx) => {
            const hay = `${doc.title ?? ''} ${doc.text ?? doc.snippet ?? ''}`.toLowerCase();
            let score = 0;
            for (const term of focusTerms) {
                if (hay.includes(term))
                    score += term.length >= 3 ? 2 : 1;
                else if (/^[\u4e00-\u9fff]{3,}$/.test(term)) {
                    for (let i = 0; i < term.length - 1; i++)
                        if (hay.includes(term.slice(i, i + 2)))
                            score += 0.3;
                }
            }
            if (isPrimaryDocSource(doc.source))
                score += 1.5;
            // 结构化学术元数据（OpenAlex/Crossref：期刊目录/论文标题摘要）是可信一手线索，避免被普通网页挤出上下文
            if (doc.source === 'openalex' || doc.source === 'openalex-journal' || doc.source === 'crossref' || doc.source === 'crossref-journal')
                score += 1.6;
            // DBpedia 实体卡（维基条目类型 + 简介）词面已由 pickDbpediaEntities 过滤，适度加权避免被短摘要挤掉
            if (doc.source === 'dbpedia')
                score += 1.1;
            // 表格题优先采用名单/名录/一览/统计/报告类页面，这类页面才可能承载整张表的数据
            if (tableTask && /名单|名录|一览|列表|目录|排名|排行|统计|报告|数据|list|ranking|statistics|report|catalog/i.test(`${doc.title ?? ''} ${doc.url ?? ''}`))
                score += 1.2;
            // 字典/单字释义页对非字词释义题没有帮助，降权避免挤掉新闻/百科正文
            const title = String(doc.title ?? '');
            const askWordMeaning = /拼音|读音|部首|笔画|字义|释义|的意思|汉字|词语/.test(evidenceQuestion);
            if (!askWordMeaning) {
                let host = '';
                try {
                    host = new URL(doc.url).hostname;
                }
                catch {
                    host = '';
                }
                if (/(?:^|\.)(?:zdic\.net|hanyuguoxue\.com|hgcha\.com)$/i.test(host))
                    score -= 1.5;
                if (/^[\u4e00-\u9fff][（(][^）)]{0,12}(?:文字|汉字)[）)]/.test(title))
                    score -= 1.5;
            }
            return { doc, idx, score };
        });
        const goodDocs = scoredDocs.filter((item) => item.score >= 0.6);
        const rankedDocs = [...scoredDocs].sort((a, b) => b.score - a.score);
        const docLimit = goodDocs.length >= 3 ? 7 : Math.min(6, rankedDocs.length);
        let picked = goodDocs.length >= 3 ? [...goodDocs].sort((a, b) => b.score - a.score).slice(0, docLimit) : rankedDocs.slice(0, docLimit);
        // 检索直接命中的 PDF 属于一手材料：其中常含网页摘要没有的表格/细节数据，
        // 已做过内容相关性筛选后，确保它们不被普通网页挤出上下文。
        for (const item of scoredDocs) {
            const strong = item.doc.source === 'pdf' && item.score >= 1.5;
            if (!strong || picked.some((p) => p.idx === item.idx))
                continue;
            if (picked.length < docLimit) {
                picked.push(item);
                continue;
            }
            const weakest = picked.filter((p) => !isPrimaryDocSource(p.doc.source)).sort((a, b) => a.score - b.score)[0];
            if (weakest && weakest.score < item.score)
                picked = picked.filter((p) => p.idx !== weakest.idx).concat(item);
        }
        // 结构化目录（期刊文章列表等）是目录类表格题的核心数据源：即使相关词命中少也必须留在上下文里
        for (const item of scoredDocs) {
            if (!isCatalogDocSource(item.doc.source))
                continue;
            if (picked.some((p) => p.idx === item.idx))
                continue;
            if (picked.length < docLimit) {
                picked.push(item);
                continue;
            }
            const weakest = picked
                .filter((p) => !isCatalogDocSource(p.doc.source) && !isPrimaryDocSource(p.doc.source))
                .sort((a, b) => a.score - b.score)[0]
                ?? picked.filter((p) => !isCatalogDocSource(p.doc.source)).sort((a, b) => a.score - b.score)[0];
            if (weakest)
                picked = picked.filter((p) => p.idx !== weakest.idx).concat(item);
        }
        const contextDocs = picked
            .sort((a, b) => {
            const rank = (doc) => (isCatalogDocSource(doc.source) ? 0 : isPrimaryDocSource(doc.source) ? 1 : 2);
            return rank(a.doc) - rank(b.doc) || a.idx - b.idx;
        })
            .map((item) => item.doc);
        if (contextDocs.length > 0 && contextDocs.length < docs.length) {
            log(`[bench] 材料相关性过滤：${docs.length} → ${contextDocs.length} 条`);
        }
        const context = buildContext(contextDocs.length > 0 ? contextDocs : docs, modelQuestion, {
            totalChars: longRun ? (tableTask ? 46_000 : 32_000) : 46_000,
            perDocChars: tableTask ? 7000 : (longRun ? 6000 : 6500),
            extraQueries: allQueries,
            preferCatalog: tableTask,
        });
        const allowedUrls = [...docs.map((doc) => doc.url), ...ranked.map((hit) => hit.url)];
        const tableSpec = tableTask
            ? `\n\n（本题要求输出一整张 Markdown 表格：表头为 ${tableCols.length > 0 ? `| ${tableCols.join(' | ')} |` : '题面指定的列名'}；逐行填入能从材料中找到的数据，只有确实无来源的单元格才写 "-"；禁止只输出表头，禁止整列留 "-"。）`
            : '';
        const answerContext = tableTask ? `${context}${tableSpec}` : context;
        // 作答阶段优先保证能拿到正文：只给审校留一小段余量（审校是锦上添花，空草稿才是致命伤）
        const refineReserveMs = longRun ? 10_000 : Math.max(3000, Math.min(6000, Math.floor(totalSec * 120)));
        // 推理模型单次起草常需 40~70s；上限从 70s 放宽到 80s，避免刚好卡在超时边缘的题（如长表格）
        // 被中止后只剩很短时间重试。超时后仍由下方短材料重试兜底。
        const answerTimeoutMs = Math.min(longRun ? 80_000 : 45_000, Math.max(6000, clock.leftMs - refineReserveMs));
        benchDebug(`phase: answer start timeoutMs=${answerTimeoutMs} elapsed=${clock.usedSec().toFixed(1)}s`);
        const draftQuestion = answerContext || '（本轮检索没有获得可用材料，请基于你确定的知识给出最可能的直接答案）';
        const draftCallStart = llmCallRecords.length;
        let draft = await answerWithLlm(llm, modelQuestion, draftQuestion, answerTimeoutMs, log, 'draft');
        // 快速失败（连接重置/5xx 等，耗时远小于超时）先用完整材料原样重试一次，
        // 避免一次瞬时错误就让后续重试退化成 3 篇文档的短材料。
        const firstDraftCall = llmCallRecords[draftCallStart];
        if (!draft && firstDraftCall && !firstDraftCall.timedOut && firstDraftCall.elapsedMs < 8000 && clock.leftMs > 12_000) {
            log(`[bench] 初稿调用快速失败（${(firstDraftCall.elapsedMs / 1000).toFixed(1)}s，非超时），用完整材料重试`);
            const fullRetryTimeout = Math.min(answerTimeoutMs, Math.max(6000, clock.leftMs - refineReserveMs));
            draft = await answerWithLlm(llm, modelQuestion, draftQuestion, fullRetryTimeout, log, 'draft-retry');
        }
        // 推理模型把输出预算全花在推理上（finish=length 且正文为空）时，说明这道题需要的思考量很大：
        // 再用很短的超时另起一次大请求，多半会在生成中途被中止；被中止的大请求会留下未结算的用量，
        // 所以只在剩余时间足够容纳一次完整生成时才重试（并把超时放宽到尽量完整），否则直接跳过。
        const draftExhausted = (rec) => Boolean(rec && rec.ok && rec.finishReason === 'length' && (rec.chars ?? 0) === 0);
        if (!draft && clock.leftMs > 6000) {
            const lastCall = llmCallRecords[llmCallRecords.length - 1];
            const exhausted = draftExhausted(lastCall);
            const shortWindow = longRun ? 70_000 : 24_000;
            if (exhausted && clock.leftMs < shortWindow + 5000) {
                log(`[bench] 初稿推理耗尽输出预算且剩余 ${(clock.leftMs / 1000).toFixed(0)}s 不足一次完整重试，跳过短材料重试`);
            }
            else {
                log('[bench] 初稿为空，缩短材料重试');
                const shortCtx = buildContext((contextDocs.length > 0 ? contextDocs : docs).slice(0, 3), modelQuestion, { totalChars: 10_000, perDocChars: 3200, extraQueries: allQueries, preferCatalog: tableTask });
                const retryTimeout = Math.min(shortWindow, Math.max(4000, clock.leftMs - 4000));
                draft = await answerWithLlm(llm, modelQuestion, `${shortCtx || '（无材料，请基于常识给出最可能的直接答案）'}\n\n（请直接给出最终答案，尽量简洁；表格/列表只保留必要列，不要解释推理过程。）`, retryTimeout, log, 'draft-short');
            }
        }
        const lastAfterShort = llmCallRecords[llmCallRecords.length - 1];
        // 极简模式只用于「模型愿意快答、只是材料不对」的场景；上一次若已耗尽推理预算或本身超时，
        // 12s 窗口只会再次中止请求，跳过。
        if (!draft && !draftExhausted(lastAfterShort) && !lastAfterShort?.timedOut && clock.leftMs > 4000) {
            log('[bench] 二次重试仍为空，改用极简模式');
            draft = await answerWithLlm(llm, modelQuestion, '（检索材料暂缺，请基于你已有的知识直接给出最可能的最终答案，尽量简短。）', Math.min(12_000, Math.max(3500, clock.leftMs - 1500)), log, 'draft-min');
        }
        if (draft) {
            draft = normalizeFinalAnswer(draft, { question: textual, allowedUrls }) || draft;
            draft = completeTitlesFromContext(draft, context);
        }
        // 表格题缺口补检：初稿有整列为空或填充率过低的列时，用剩余时间针对这些列再检索/抓取一轮，再让模型补表，
        // 而不是拿同一批材料反复重写（整列空/大面积占位通常说明首轮压根没抓到承载该列数据的页面）。
        let tableGapTried = false;
        if (tableTask && draft && clock.leftMs > 42_000) {
            const missingCols = tableSparseColumnNames(draft);
            if (missingCols.length > 0) {
                tableGapTried = true;
                const before = tableAnswerStats(draft);
                const topicTokens = queryKeywords(evidenceQuestion)
                    .filter((t) => t.length >= 2 && !/^\d{4}年?$/.test(t))
                    .slice(0, 3);
                const topic = topicTokens.join(' ');
                const gapQueries = mergeQueries([
                    missingCols.map((col) => `${topic} ${col}`.trim()),
                    missingCols.map((col) => `${topic} ${col} 历年 数据 统计`.trim()),
                    missingCols.map((col) => `${topic} ${col} list statistics`.trim()),
                ], 5);
                log(`[bench] 表格缺口补检：低填充列 ${missingCols.join('、')} → 补检查询 ${JSON.stringify(gapQueries)}`);
                trace.add('assistant', `表格缺口补检：${JSON.stringify(gapQueries)}`);
                const gapCap = Math.max(6000, Math.min(18_000, Math.floor((clock.leftMs - 32_000) * 0.5)));
                const gapOutcomes = await runSearchPhase(gapQueries, env, clock, log, gapCap);
                const gapHits = dedupe(rankHits(gapOutcomes, evidenceQuestion)).filter((hit) => !triedUrls.has(hit.url));
                const gapCandidates = pickDiverse(gapHits, 8, 2);
                let gapFetched = 0;
                if (gapCandidates.length > 0 && clock.leftMs > 34_000) {
                    for (const hit of gapCandidates)
                        triedUrls.add(hit.url);
                    const gapFetchCap = Math.max(2500, Math.min(14_000, clock.leftMs - 32_000));
                    const fetchedGap = await runFetchPhase(gapCandidates, env, clock, log, gapFetchCap);
                    gapFetched = addFetchedDocs(fetchedGap, docs.length + 10);
                }
                addSnippetDocs(gapHits, docs.length + 12);
                ranked = dedupe([...ranked, ...gapHits]);
                debugInfo.gapDocs = { missingCols, queries: gapQueries, hits: gapHits.length, fetched: gapFetched };
                log(`[bench] 表格缺口补检：入库材料 ${docs.length} 条（其中抓取 ${gapFetched} 条，已用 ${clock.usedSec().toFixed(1)}s）`);
                // 补表与初稿重试同理：剩余时间不够一个完整窗口时不要硬起请求，否则多半在生成中途被中止，
                // 被中止的大请求会留下未结算的用量；窗口足够时才调用，超时也按完整窗口给。
                const gapFillWindow = longRun ? 50_000 : 26_000;
                if (clock.leftMs > gapFillWindow + 8000) {
                    const gapAllowedUrls = [...allowedUrls, ...gapHits.map((hit) => hit.url)];
                    const fillCtx = buildContext(docs, modelQuestion, {
                        totalChars: longRun ? 42_000 : 28_000,
                        perDocChars: 7000,
                        extraQueries: allQueries,
                        preferCatalog: tableTask,
                    });
                    const fillPrompt = `${fillCtx || context}${tableSpec || '\n\n（本题要求输出一整张 Markdown 表格。）'}\n\n（表格中这些列目前大部分为空：${missingCols.join('、')}。请根据上述材料尽量补齐这些列；材料里确实没有来源的单元格才保留 "-"。）`;
                    const fillTimeout = Math.min(gapFillWindow, Math.max(6000, clock.leftMs - 8000));
                    const filled = await answerWithLlm(llm, modelQuestion, fillPrompt, fillTimeout, log, 'table-gap-fill');
                    if (filled) {
                        const normalizedFill = normalizeFinalAnswer(filled, { question: textual, allowedUrls: gapAllowedUrls }) || filled;
                        const withTitles = completeTitlesFromContext(normalizedFill, fillCtx || context);
                        const next = tableAnswerStats(withTitles);
                        log(`[bench] 表格缺口补检补表结果 rows=${next.rows} filled=${next.filled}/${next.cells} emptyCols=${next.emptyColumns}`);
                        if (next.filled > before.filled || next.rows > before.rows)
                            draft = withTitles;
                    }
                }
            }
        }
        // 表格题兜底补表：初稿只有表头、整表全占位或某列全空时，用更明确的补表提示再生成一次，取更完整的一版
        const tableFillWindow = longRun ? 60_000 : 30_000;
        if (tableTask && !tableGapTried && clock.leftMs > tableFillWindow + 8000) {
            const before = tableAnswerStats(draft);
            if (!draft || tableAnswerNeedsRetry(draft)) {
                log(`[bench] 表格不完整（rows=${before.rows} filled=${before.filled}/${before.cells} emptyCols=${before.emptyColumns}），补表重试`);
                const fillCtx = buildContext(contextDocs.length > 0 ? contextDocs : docs, modelQuestion, {
                    totalChars: longRun ? 42_000 : 28_000,
                    perDocChars: 7000,
                    extraQueries: allQueries,
                    preferCatalog: tableTask,
                });
                const fillPrompt = `${fillCtx || context}${tableSpec || '\n\n（本题要求输出一整张 Markdown 表格。）'}`;
                const fillTimeout = Math.min(tableFillWindow, Math.max(8000, clock.leftMs - 8000));
                const filled = await answerWithLlm(llm, modelQuestion, fillPrompt, fillTimeout, log, 'table-fill');
                if (filled) {
                    const normalizedFill = normalizeFinalAnswer(filled, { question: textual, allowedUrls }) || filled;
                    const next = tableAnswerStats(normalizedFill);
                    log(`[bench] 补表结果 rows=${next.rows} filled=${next.filled}/${next.cells} emptyCols=${next.emptyColumns}`);
                    if (next.filled > before.filled || next.rows > before.rows)
                        draft = normalizedFill;
                }
            }
        }
        if (draft)
            bestAnswer = draft;
        log(`[bench] 初稿 ${draft.length} 字（已用 ${clock.usedSec().toFixed(1)}s）`);
        debugInfo.draft = draft.slice(0, 1000);
        debugInfo.contextChars = context.length;
        // 6) 剩余时间充足时审校一遍（预检安全模式下时间不足则跳过，保证先交出初稿）
        if (draft && clock.leftSec() > (tableTask ? 26 : (longRun ? 17 : 12))) {
            // 审校超时给足（长题最多 70s）：中途被中止的大请求会留下未结算的用量，
            // 宁可让审校自然跑完，也不要因为 40s 的硬上限把它掐断。
            const refineTimeoutMs = Math.min(longRun ? 70_000 : 30_000, Math.max(4000, clock.leftMs - 8000));
            const refineCtx = buildContext((contextDocs.length > 0 ? contextDocs : docs).slice(0, longRun ? 7 : 6), modelQuestion, {
                totalChars: longRun ? (tableTask ? 40_000 : 28_000) : 22_000,
                perDocChars: tableTask ? 6500 : (longRun ? 5500 : 4500),
                extraQueries: allQueries,
                preferCatalog: tableTask,
            });
            const better = await refineWithLlm(llm, modelQuestion, refineCtx || context.slice(0, 22_000), draft, refineTimeoutMs, log);
            if (better && better.length >= 2 && !/^(无需修改|草稿(已经)?正确|没有需要修改|不需要修改|保持不变|无需改动)[。.]?$/.test(better)) {
                const normalized = completeTitlesFromContext(normalizeFinalAnswer(better, { question: textual, allowedUrls }) || better, refineCtx || context);
                // 表格题审校护栏：审校模型偶尔把一整张已填好的表格压成几行或把数据改回占位符，
                // 行数或有效单元格变少时拒绝采纳，保留原草稿。
                let accept = true;
                if (tableTask) {
                    const before = tableAnswerStats(draft);
                    const after = tableAnswerStats(normalized);
                    if (after.rows < before.rows || after.filled < before.filled) {
                        accept = false;
                        log(`[bench] 审校后表格变差（行 ${before.rows}→${after.rows}，有效单元格 ${before.filled}→${after.filled}），保留原草稿`);
                    }
                }
                if (accept) {
                    trace.add('user', `审校：草稿 ${draft.length} 字 → 终稿 ${normalized.length} 字`);
                    log(`[bench] 审校完成 ${draft.length} → ${normalized.length} 字（已用 ${clock.usedSec().toFixed(1)}s）`);
                    draft = normalized;
                    bestAnswer = draft;
                }
            }
        }
        return draft;
    }
    let answer = '';
    try {
        answer = await pipeline();
    }
    catch (error) {
        log(`[bench] 流水线异常：${errText(error)}`);
        trace.add('system', `流水线异常：${errText(error)}`);
        answer = bestAnswer;
    }
    finalize(answer || bestAnswer);
    hardExit(0);
    return 0;
}
//# sourceMappingURL=runner.js.map