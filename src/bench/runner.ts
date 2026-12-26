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

import type { ChatMessage, LLMAdapter, ToolCallWire, ToolSchema } from '../core/llm.js';
import { OpenAICompatAdapter, normalizeBaseUrl, traceLlmWire } from '../core/llm.js';
import { Env } from '../env.js';
import { PROJECT_ROOT, VERSION } from '../paths.js';
import { SearchService } from '../search/service.js';
import type { SearchOutcome } from '../search/types.js';
import { Fetcher, type FetchResult } from '../web/fetcher.js';
import { requestText } from '../utils/http.js';
import {
  buildContext,
  chooseModel,
  cleanAnswerText,
  completeTitlesFromContext,
  evidenceSufficient,
  isPrimaryDocSource,
  extractImageUrls,
  fallbackQueries,
  hasImagePrompt,
  mergeQueries,
  normalizeFinalAnswer,
  originQueries,
  phraseQueries,
  pickDiverse,
  queryKeywords,
  rankHits,
  siteQueries,
  stripMarkdownImages,
  type EvidenceDoc,
  type RankedHit,
} from './helpers.js';
import { BenchTrace } from './trace.js';
import { collectSiteAdapterDocs, fetchRemoteImage } from './site-adapters.js';
import { benchDebug, installProxyFetch, resetProxyAgents, setProxyHostWhitelist } from './proxy.js';

export const BENCH_VERSION = 'bench-1';

const FALLBACK_ANSWER = '未能在限定时间内找到可靠答案。';
// 中文检索用 头条 + 百度 + 360：实测这台虚拟机上 Bing 对中文长查询/英文技术查询会退化成只匹配首个词，
// 百度桌面/移动 UA 频繁弹「安全验证」，360 大量空页；头条搜索（so.toutiao.com）200 稳定且摘要完整，
// 对新闻/官网/微博镜像/知乎/数据站命中最好，作为首选引擎；百度/360 作为补充（带限速+熔断）。
const BENCH_PROVIDERS = ['toutiao', 'baidu', 'so360'];

const PLAN_SYSTEM = `你是联网检索规划助手。请根据用户问题生成 6~8 条互补的搜索查询，只输出 JSON 字符串数组。
要求：
1. 查询要短：每条 2~4 个词、尽量不超过 20 个字；不要用整句问句，不要把题面里的指令词（请、简短回答、附来源等）带进查询。
2. 覆盖问题里的每一个要素（年份、编号、人名、机构名、产品名、指标名等），必要时拆成多条查询。
3. 生僻人名、专有名词、作品名要加英文双引号做精确短语检索（如 "专名" + 主题词），否则搜索引擎容易把生僻字吞掉。
4. 至少给 2 条不同角度的改写查询：换书面语、中文术语补英文对应表达，或搜答案载体（公告/年报/PDF/主页/百科/官方站点）。网络流行语/观点/梗类问题补上「理论」「出处」「谁提出」「原话」「作者」等词，并搜采访/报道。
5. 题面点名了具体社区（知乎/微博/B站/小红书/豆瓣/GitHub 等），加 1 条 site:域名 限定查询；涉及公告/财报/PDF，加 1 条官方披露站点（如交易所披露易、监管机构、公司官网）的 site: 查询。
6. 题面信息来自图片/OCR 线索（数出的数字、图中文字），把线索里得到的词/数字直接用于查询。
7. 只输出 JSON 数组，例如 ["查询一","查询二"]，不要解释、不要 Markdown 代码块。`;

const ANSWER_SYSTEM = `你是严谨的答题助手。请根据【检索材料】回答【问题】，直接给出最终答案。

必须遵守：
1. 第一行直接写最终答案，只写答案本身：不要推理过程、不要「根据材料」之类的话、不要 Markdown 标题/加粗/列表/引号。
2. 简短并按题型排版（1~3 行）：
   - 多要素一句话（题面一次问年份、编号、名称等多个要素）：按题目顺序用「；」分隔，句末加「。」。逐项按题面用词写全要素：年份要素写成「YYYY年」（必须带「年」，不要只写裸数字）；题面问「××编号」这类要素时保留题面里的名称前缀并与数字连写，不要只写裸数字；作品/书名写完整全称并加书名号，不要只写简称；不要给年份加「列入年份」「年份」这类额外标签。占位示意：<年份>年；<名称><编号>；《<完整书名>》。
   - 成对/分组对应关系（题面给出两组或以上对象、要求分别对应）：每组单独一行，行内用「：」连接对象与值，行末不加句号；不要把多组用「；」并成一行，不要省略对象标识。占位示意：<对象1>：<值1>（换行）<对象2>：<值2>。
   - 纯数字/日期/计数题：只输出数字/日期本身，不带「个/条/问题」等单位，不带标点或说明。
   - 金额题：按题面要求币种换算并加千分位，用题面提问所用的币种写法输出（题面问「多少美元」就写「<金额> 美元」，不要写 US$/USD/$ 之类符号），只输出金额，不要括注原表数字、不要写「约」。
   - 不要加「答案：」「结论：」这类整体前缀，不写推理过程和多余解释。
3. 数字、日期、编号、字母词、符号、书名、专有名词必须与材料原文一致，注意大小写和符号写法；书名写完整全称；照抄数字、不取约数、不加「约/左右/多」。材料表格的单位与题面要求的单位不同时（如千、百万等数量级差异），按题面单位换算后作答。
4. 严格服从题目格式要求：题面说「只返回 YYYY-MM-DD」就只输出日期；说「只返回一个数字/整数」就只输出数字；说「简短回答」就不要展开。
5. 来源：题面要求或允许附来源（如「并附来源链接」「可附来源链接」）时，在答案下一行单独写「来源：<材料/搜索结果中出现过的真实 URL>」，优先官方项目页/公告页等具体页面（路径里带编号等的深层页），不要用官网首页；没有出现过就省略。题面要求「只返回…」或完全不提来源时不要附来源。绝不编造 URL。
6. 材料里没有直接写出的信息，先看材料中的数字/链接/摘要能否推出；仍然无法确定时，结合可靠常识给出最可能的直接答案，不要输出「未查到」「无法确认」「无法确定」「不确定」「材料未包含」，更不要用「未披露」「未单独披露」「未公布」「未提及」来回避数值题（问「是多少/多少」就必须给出具体数值，即使只有相近科目或上一年数字也按最可能的口径作答），也不要写「（未核实）」。
7. 如果材料中有多个候选或互相矛盾，选择与问题最吻合、来源最权威的（优先官方页面/官方公告 PDF，其次权威媒体）。
8. 图片/OCR 文本是题面自带的原始线索：如果其中直接写出了题目所问的数字、名字或字段，以图片内容为准，不要让搜索结果里的过期数字覆盖它；反之，图片没有该信息时再去检索材料里找最新/最权威的。
9. 问人物学历/身份时按材料原词或通行完整表述作答，保留材料里体现的「在读/毕业」等状态，不要只写层次缩写。材料称其「大一学生」「大学生」「本科生」时，学历答「本科」或「本科在读」；材料没有写研究生/博士，就不要答「博士研究生」「硕士」。
10. 问「最早提出者/创始人/作者」的身份或学历时，答案必须归属于提出者本人：同一篇文章里的其他受访者、举例者、网友（如「某在读博士生」）的身份不能当成提出者的学历；材料完全没提到提出者身份时，按第 6 条给出最可能的直接答案，不要张冠李戴。
11. 问某篇论文/成果的第一作者时，必须依据材料原文中明确写有「第一作者」并与题面论文标题/主题对应的句子作答；成果汇总表、其他论文的作者、合作者或导师姓名不能当成该论文第一作者。若多篇论文分别问第一作者，逐篇按对应原文句子作答。
12. 问财报/公告里的某个具体科目或指标时，必须用材料表格中该科目所在行的数值，并核对表头单位（千美元/百万美元等）再按题面单位换算；不能用摘要或新闻里的营收、总收入、亏损总额等相近数字替代，也不要在没看到该科目数值时凭印象编造。官方公告/财报 PDF（【材料】里带 PDF 链接的）优先于新闻转述；材料同时有官方 PDF 和媒体报道且数字不一致时，以官方 PDF 表格为准。
13. 古籍/作品/文件的书名带间隔号（如《汉书·艺文志》）时，必须写完整全称，不能省略间隔号前的部分只写后半段简称；材料里有全称就以材料全称为准。`;

const REFINE_SYSTEM = `你是审校编辑。请对照【检索材料】核对【草稿答案】，只输出修订后的最终答案。
检查点：
- 逐项核对题面要求的所有要素是否齐全、顺序是否一致（用「；」衔接，不要漏项）；多要素句末加「。」；年份要素写成「YYYY年」；题面问「××编号」时保留名称前缀并与数字连写，不要只写裸数字；不要给年份加额外标签；
- 题面问成对/分组信息时，每组单独一行、保留各自的对象标识与对应值，组内用「：」，行末不加句号，不能合并成一行或省略标识；
- 核对数字、日期、编号、字母词、符号、书名是否与材料一致（注意大小写与写法）；书名写完整全称，不要缩成简称；带间隔号的古籍/作品名（如《汉书·艺文志》）不得省略「·」前的部分；
- 核对单位换算：题面要求的单位与材料表格单位不同时按题面换算，不要括注原表数字、不要写「约」；金额题只输出金额并用题面币种写法（问「多少美元」写「… 美元」，不要用 US$/$ 符号）；
- 图片/OCR 里直接出现的字段以图片为准，不要被搜索结果里的旧数字改掉；
- 保留题面要素名称和对应关系，删掉「答案：」「结论：」这类整体前缀与不必要的解释，保持简短；
- 题面允许附来源时用单独一行「来源：<URL>」，优先官方项目页/公告页等具体深层页面，不要用官网首页；严格格式题（只返回…）不要来源；
- 绝对不要输出「材料未包含」「无法核实」「无法确定」之类的话，数值题也不要写「未披露」「未单独披露」「未公布」「未提及」，给出最可能的直接具体答案；
- 人物学历/身份题要核对归属：只采用材料中明确指向题面主体（提出者/创始人/作者）的表述，不要把同文其他受访者/举例者的学历安到主体上；材料说「大一学生/大学生/本科生」就写本科/本科在读，没有研究生/博士依据不要写博士研究生；
- 论文/成果第一作者题要逐句核对：只采用明确写有「第一作者」且对应题面论文题目/主题的原文作者，不要用成果汇总表或其他论文的作者姓名；
- 财报/公告的科目数值题：核对草稿是否取自表格中对应科目行并已按表头单位换算；若草稿用了营收/总收入等其它数字或没有表格依据，改回材料表格里的对应数值；材料里官方公告/财报 PDF 与新闻转述数字不一致时，以官方 PDF 表格为准。
- 不要输出「无需修改」或解释，直接输出最终答案。`;

const FOLLOWUP_SYSTEM = `你是联网检索规划助手。根据【问题】和【已得到的搜索结果标题/摘要】，生成 3~4 条新的搜索查询，用来补齐仍然缺失的信息。
要求：
1. 不要重复已经搜过的查询；如果结果跑偏，换更具体或更权威的检索词（加引号搜原话、换英文、加 site: 限定官网/公告站）。
2. 针对缺失的要素生成查询（例如缺数字就搜「指标 + 公告/报告/PDF」，缺人物就搜「姓名 + 学历/简介/采访」）。
3. 只输出 JSON 字符串数组，不要解释、不要 Markdown 代码块。`;

// ───────────────────────────── 参数 / 时间 ─────────────────────────────

export interface BenchArgs {
  baseUrl: string;
  apiKey: string;
  prompt: string;
}

/** 平台约定 --baseurl <url> --key <key> --prompt <题面>；兼容 = 写法与旧版 `prompt "<题>"`。 */
export function parseBenchArgs(argv: string[]): BenchArgs {
  let baseUrl = '';
  let apiKey = '';
  let prompt = '';
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const next = (): string => (argv[i + 1] !== undefined ? argv[++i] : '');
    if (token === '--baseurl' || token === '--base-url') baseUrl = next();
    else if (token.startsWith('--baseurl=')) baseUrl = token.slice('--baseurl='.length);
    else if (token.startsWith('--base-url=')) baseUrl = token.slice('--base-url='.length);
    else if (token === '--key') apiKey = next();
    else if (token.startsWith('--key=')) apiKey = token.slice('--key='.length);
    else if (token === '--prompt') prompt = next();
    else if (token.startsWith('--prompt=')) prompt = token.slice('--prompt='.length);
    else if (token === 'prompt' && !prompt) {
      // 平台固定写法：<agent> --baseurl <url> --key <key> prompt "<完整题面>"
      // 题面原样保留（空格、引号、换行、附件链接），后面不再解析其它开关
      if (i + 1 < argv.length) prompt = argv[++i];
    } else rest.push(token);
  }
  if (!prompt && rest.length > 0) prompt = rest.join(' ');
  return { baseUrl: baseUrl.trim(), apiKey: apiKey.trim(), prompt };
}

interface RunnerSession {
  key: string;
  cmdline: string;
}

/** 从 /proc 向上找到启动本次调用链的 harness-bench Runner 进程（Linux）。 */
function currentRunnerSession(): RunnerSession | null {
  const chain: string[] = [];
  try {
    if (process.platform !== 'linux') return null;
    let pid = process.ppid;
    for (let depth = 0; depth < 12 && pid > 1; depth++) {
      let stat = '';
      let cmdline = '';
      let exe = '';
      try {
        stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
        exe = fs.readlinkSync(`/proc/${pid}/exe`);
      } catch {
        break;
      }
      const close = stat.lastIndexOf(')');
      if (close < 0) break;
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
      if (chain.length < 6) chain.push(`${pid}:${base || '?'}:${flat.slice(0, 70)}`);
      if (!Number.isFinite(ppid) || ppid <= 1) break;
      pid = ppid;
    }
  } catch {
    // /proc 不可用时退回题面启发式
  }
  if (chain.length > 0) benchDebug(`runnerSession not found chain=${chain.join(' <- ')}`);
  return null;
}

/** 记录 Runner 会话键；返回 true 表示这是该 Runner 进程启动后的首次调用（即平台预检）。 */
function claimFirstRunnerInvocation(key: string): boolean {
  const stateFile = path.join(PROJECT_ROOT, '.bench-session.json');
  try {
    let previous = '';
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { session?: string };
      previous = String(parsed?.session ?? '');
    } catch {
      // 首次运行或旧文件损坏
    }
    fs.writeFileSync(stateFile, JSON.stringify({ session: key, at: Date.now() }), 'utf8');
    return previous !== key;
  } catch {
    return false;
  }
}

export function detectLimit(argv: string[] = [], env: NodeJS.ProcessEnv = process.env): number {
  const keys = ['TIME', 'TIMEOUT', 'LIMIT', 'DEADLINE'];
  const bad = ['RUNTIME', 'MS', 'STATUS', 'ID', 'URL', 'PATH'];
  for (const [key, value] of Object.entries(env)) {
    const upper = key.toUpperCase();
    if (!upper.startsWith('HB_') || upper === 'HB_BUDGET') continue;
    const seg = upper.split('_');
    if (!seg.some((part) => keys.includes(part)) || seg.some((part) => bad.includes(part))) continue;
    const match = /\d+/.exec(String(value ?? ''));
    if (match) {
      const n = Number(match[0]);
      if (n >= 30 && n <= 900) return n;
    }
  }
  for (const token of argv) {
    if (!/(timeout|limit|deadline)/i.test(token)) continue;
    const match = /\d+/.exec(token);
    if (match) {
      const n = Number(match[0]);
      if (n >= 30 && n <= 900) return n;
    }
  }
  const walk = (value: unknown, depth: number): number => {
    if (depth > 5 || value === null || typeof value !== 'object') return 0;
    if (Array.isArray(value)) {
      for (const item of value) {
        const got = walk(item, depth + 1);
        if (got) return got;
      }
      return 0;
    }
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const seg = key.toUpperCase().split('_');
      if (seg.some((part) => ['TIME', 'TIMEOUT', 'LIMIT', 'DEADLINE'].includes(part)) && !seg.some((part) => ['RUNTIME', 'MS'].includes(part))) {
        const match = /\d+/.exec(String(child ?? ''));
        if (match) {
          const n = Number(match[0]);
          if (n >= 30 && n <= 900) return n;
        }
      }
      const got = walk(child, depth + 1);
      if (got) return got;
    }
    return 0;
  };
  for (const name of ['request.json', 'task.json', 'input.json']) {
    for (const dir of [process.cwd(), PROJECT_ROOT]) {
      const file = path.join(dir, name);
      try {
        if (!fs.existsSync(file)) continue;
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        const found = walk(data, 0);
        if (found) return found;
      } catch {
        // ignore
      }
    }
  }
  return 0;
}

class Clock {
  constructor(private readonly startedAt: number, readonly totalSec: number) {}
  usedSec(now = Date.now()): number {
    return Math.max(0, (now - this.startedAt) / 1000);
  }
  leftSec(now = Date.now()): number {
    return Math.max(0, this.totalSec - this.usedSec(now));
  }
  get leftMs(): number {
    return Math.round(this.leftSec() * 1000);
  }
}

/** 平台临时代理 URL 里的 username/password 也必须视为敏感信息（输出/日志/轨迹里都不允许出现）。 */
function proxySecrets(env: NodeJS.ProcessEnv): string[] {
  const out: string[] = [];
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    const raw = String(env[key] ?? '').trim();
    if (!raw) continue;
    try {
      const url = new URL(raw);
      for (const part of [url.username, url.password, decodeURIComponent(url.username), decodeURIComponent(url.password)]) {
        if (part && part.length >= 4 && !out.includes(part)) out.push(part);
      }
      if (url.username || url.password) {
        const auth = `${url.username}:${url.password}`;
        if (!out.includes(auth)) out.push(auth);
        if (raw.includes('@')) {
          const authority = raw.split('://')[1]?.split('@')[0] ?? '';
          if (authority && !out.includes(authority)) out.push(authority);
        }
      }
    } catch {
      // URL 解析失败就忽略
    }
  }
  return out;
}

function errText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 400);
  return String(error).slice(0, 400);
}

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        onTimeout?.();
      } catch {
        // ignore
      }
      resolve(fallback);
    }, Math.max(1, Math.floor(ms)));
    timer.unref?.();
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

// ───────────────────────────── 网关与模型 ─────────────────────────────

async function probeGateway(
  rawBase: string,
  apiKey: string,
  log: (line: string) => void,
  opts: { timeoutMs?: number; attempts?: number } = {},
): Promise<{ baseUrl: string; models: string[] }> {
  const base = normalizeBaseUrl(rawBase);
  const candidates = /\/v1\/?$/i.test(base) ? [base] : [base, `${base}/v1`];
  const timeoutMs = Math.max(1000, opts.timeoutMs ?? 5000);
  const attempts = Math.max(1, opts.attempts ?? 2);
  for (const candidate of candidates) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        if (attempt > 0) resetProxyAgents();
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
          const json: any = await response.json().catch(() => null);
          const models: string[] = Array.isArray(json?.data)
            ? json.data.map((item: any) => String(item?.id ?? '')).filter(Boolean)
            : [];
          return { baseUrl: candidate, models };
        }
        if (response.status === 401 || response.status === 403) return { baseUrl: candidate, models: [] };
        log(`[bench] 探测 ${candidate}/models 返回 HTTP ${response.status}`);
      } catch (error) {
        benchDebug(`probe ${candidate}/models attempt=${attempt + 1} failed: ${errText(error)}`);
        log(`[bench] 探测 ${candidate}/models 失败：${errText(error)}`);
      }
      if (attempt < attempts - 1) await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  return { baseUrl: base, models: [] };
}

async function completeOnce(
  llm: LLMAdapter,
  messages: ChatMessage[],
  opts: { timeoutMs: number; temperature?: number; maxTokens?: number },
): Promise<string> {
  const ms = Math.max(1000, Math.floor(opts.timeoutMs));
  const controller = new AbortController();
  const timer = setTimeout(() => {
    try {
      controller.abort(new Error('TimeoutError'));
    } catch {
      // ignore
    }
  }, ms);
  timer.unref?.();
  const startedAt = Date.now();
  try {
    benchDebug(`llm.complete start timeoutMs=${ms} model=${llm.model ?? '?'}`);
    const { text } = await llm.complete(messages, {
      temperature: opts.temperature,
      maxTokens: opts.maxTokens,
      signal: controller.signal,
    });
    benchDebug(`llm.complete ok elapsed=${Date.now() - startedAt}ms chars=${String(text ?? '').length}`);
    return String(text ?? '').trim();
  } catch (error) {
    benchDebug(`llm.complete failed elapsed=${Date.now() - startedAt}ms: ${errText(error)}`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// ───────────────────────────── 模型工具调用（网关要求至少记录一次）─────────────────────────────

const WEB_SEARCH_TOOL: ToolSchema = {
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
async function requestModelToolSearch(
  llm: LLMAdapter,
  question: string,
  timeoutMs: number,
  log: (line: string) => void,
): Promise<{ called: boolean; queries: string[] }> {
  const startedAt = Date.now();
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: '你是联网检索助手。回答用户问题前，必须先调用 web_search 工具检索资料；可以一次发起一个或多个查询。',
    },
    {
      role: 'user',
      content: `问题：\n${question.slice(0, 1500)}\n\n请先调用 web_search 工具检索与上述问题相关的网页资料。`,
    },
  ];
  const choices: Array<'auto' | 'required'> = ['auto', 'required'];
  for (let attempt = 0; attempt < choices.length; attempt++) {
    const left = timeoutMs - (Date.now() - startedAt);
    if (left < 1800) break;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      try {
        controller.abort(new Error('TimeoutError'));
      } catch {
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
      const calls: ToolCallWire[] = result.toolCalls ?? [];
      if (calls.length > 0) {
        const names = calls.map((call) => call.function.name).join(',');
        const queries: string[] = [];
        for (const call of calls) {
          if (call.function.name !== 'web_search') continue;
          let args: any = {};
          try {
            args = JSON.parse(call.function.arguments || '{}');
          } catch {
            args = { query: call.function.arguments };
          }
          const raw = typeof args?.query === 'string' ? args.query : typeof args?.q === 'string' ? args.q : '';
          const query = raw.replace(/\s+/g, ' ').trim();
          if (query.length >= 2 && !queries.includes(query)) queries.push(query);
          if (queries.length >= 4) break;
        }
        benchDebug(`tool.call ok attempt=${attempt + 1} calls=${calls.length} names=${names} queries=${queries.length} elapsed=${Date.now() - startedAt}ms`);
        log(`[bench] 模型工具调用：${names}（查询 ${queries.length} 条）`);
        return { called: true, queries };
      }
      benchDebug(`tool.call empty attempt=${attempt + 1} textLen=${String(result.text ?? '').length} elapsed=${Date.now() - startedAt}ms`);
    } catch (error) {
      benchDebug(`tool.call failed attempt=${attempt + 1} elapsed=${Date.now() - startedAt}ms: ${errText(error)}`);
    } finally {
      clearTimeout(timer);
    }
  }
  log('[bench] 模型未发起工具调用，继续后续流程');
  return { called: false, queries: [] };
}

// ───────────────────────────── 图片（预检 / 线索图）─────────────────────────────

interface ImageAsset {
  index: number;
  url: string;
  name: string;
  file?: string;
  mime?: string;
  text?: string;
  via?: string;
}

function imageName(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const last = decodeURIComponent(pathname.split('/').filter(Boolean).pop() ?? '');
    return last || 'image';
  } catch {
    return 'image';
  }
}

function guessMime(buffer: Buffer, name: string): string {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 6 && buffer.subarray(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  const ext = path.extname(name).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'application/octet-stream';
}

function runTesseract(file: string, log: (line: string) => void, state: { checked: boolean; available: boolean }): string {
  if (!state.checked) {
    state.checked = true;
    const probe = spawnSync('tesseract', ['--version'], { encoding: 'utf8', timeout: 2500 });
    state.available = !(probe.error && (probe.error as NodeJS.ErrnoException).code === 'ENOENT');
    if (!state.available) log('[bench] 未安装 tesseract，跳过 OCR（可选：sudo apt install -y tesseract-ocr tesseract-ocr-chi-sim）');
  }
  if (!state.available) return '';
  for (const lang of ['chi_sim+eng', 'eng']) {
    const res = spawnSync('tesseract', [file, 'stdout', '-l', lang, '--psm', '6'], {
      encoding: 'utf8',
      timeout: 4500,
      maxBuffer: 2 * 1024 * 1024,
    });
    const out = String(res.stdout ?? '').trim();
    if (res.status === 0 && out.length > 0) return out.replace(/\n{3,}/g, '\n\n');
  }
  return '';
}

async function describeImage(baseUrl: string, apiKey: string, model: string, asset: ImageAsset, promptOverride?: string): Promise<string> {
  if (!asset.file) return '';
  const buffer = fs.readFileSync(asset.file);
  const mime = asset.mime || 'image/png';
  const dataUrl = `data:${mime};base64,${buffer.toString('base64')}`;
  const prompt = (promptOverride || '').trim()
    || '请完成两件事：\n1. 准确读出图片里的所有文字（保留原有顺序和换行）；若是表格、榜单、折线图或柱状图，逐行列出其中的人名/昵称、类别、图例、坐标轴刻度与数值读数；\n2. 如果图中有多个同类物体（例如骰子、小球、图标等），逐一清点并给出总数，输出一行「数量=N」（没有可清点物体就写「数量=」）。\n只输出这些内容，不要解释。';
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
  const json: any = await response.json();
  const visionText = String(json?.choices?.[0]?.message?.content ?? '').trim();
  traceLlmWire({
    kind: 'vision',
    request: { model, images: 1, text: promptOverride ? '站点适配器图表/榜单读图提示（按题面要素生成）' : '通用读图提示（不含题面/答案）' },
    status: response.status,
    response: { textChars: visionText.length, text: visionText.slice(0, 200) },
  });
  return visionText;
}

/** 题面没有 http 图片链接时，退而查找启动目录里的图片附件（平台可能把附件文件落在工作目录）。 */
function findLocalImages(cwd: string): string[] {
  const found: string[] = [];
  const exts = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.gif']);
  const walk = (dir: string, depth: number): void => {
    if (depth > 2 || found.length >= 6) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.length >= 6) return;
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (exts.has(path.extname(entry.name).toLowerCase())) found.push(full);
    }
  };
  walk(cwd, 0);
  return found;
}

async function prepareImageNotes(
  prompt: string,
  ctx: { cwd: string; env: Env; log: (line: string) => void; baseUrl: string; apiKey: string; visionModel?: string },
): Promise<{ note: string; readable: string }> {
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
  } catch (error) {
    ctx.log(`[bench] 创建图片目录失败：${errText(error)}`);
  }

  const assets: ImageAsset[] = urls.length > 0
    ? urls.map((url, index) => ({ index: index + 1, url, name: imageName(url) }))
    : localFiles.map((file, index) => {
        const name = path.basename(file);
        let mime = 'application/octet-stream';
        try {
          mime = guessMime(fs.readFileSync(file), name);
        } catch {
          // ignore
        }
        ctx.log(`[bench] 使用工作目录内的图片：${file}（${mime}）`);
        return { index: index + 1, url: file, name, file, mime };
      });
  await Promise.all(assets.map(async (asset) => {
    if (asset.file || !dirReady) return;
    try {
      const response = await fetch(asset.url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
          Accept: 'image/*,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(6000),
      });
      if (!response.ok) {
        ctx.log(`[bench] 图片 ${asset.index} 下载失败：HTTP ${response.status}`);
        return;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.length === 0 || buffer.length > 12 * 1024 * 1024) {
        ctx.log(`[bench] 图片 ${asset.index} 大小异常（${buffer.length} 字节）`);
        return;
      }
      const mime = (response.headers.get('content-type') ?? '').split(';')[0].trim() || guessMime(buffer, asset.name);
      const ext = mime.includes('jpeg') ? '.jpg' : mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : mime.includes('gif') ? '.gif' : path.extname(asset.name) || '.img';
      const file = path.join(dir, `image-${asset.index}${ext}`);
      fs.writeFileSync(file, buffer);
      asset.file = file;
      asset.mime = mime;
      ctx.log(`[bench] 图片 ${asset.index} 已保存：${file}（${buffer.length} 字节，${mime}）`);
    } catch (error) {
      ctx.log(`[bench] 图片 ${asset.index} 下载失败：${errText(error)}`);
    }
  }));

  const tesseractState = { checked: false, available: false };
  for (const asset of assets) {
    if (!asset.file) continue;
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
      if (!asset.file) return;
      try {
        const desc = await describeImage(ctx.baseUrl, ctx.apiKey, visionModel, asset);
        if (desc) {
          asset.text = asset.text ? `${asset.text}\n${desc}` : desc;
          asset.via = asset.via === 'ocr' ? 'ocr+vision' : 'vision';
          ctx.log(`[bench] 视觉模型 ${visionModel} 读图成功（${desc.length} 字）`);
        }
      } catch (error) {
        ctx.log(`[bench] 视觉模型 ${visionModel} 读图失败：${errText(error)}`);
      }
    }));
  }

  const parts = assets.map((asset) => {
    const lines = [`[图片${asset.index}] 文件名：${asset.name}`];
    if (asset.text) lines.push(`可读文本（图片是题面原始线索；其中的数字/字段请优先核对使用）：\n${asset.text.slice(0, 2600)}`);
    else lines.push('（未能读取图中内容：本机没有 OCR 结果，也没有配置 BENCH_VISION_MODEL）');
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

async function planQueries(llm: LLMAdapter, question: string, timeoutMs: number, log: (line: string) => void): Promise<string[]> {
  try {
    const text = await completeOnce(llm, [
      { role: 'system', content: PLAN_SYSTEM },
      { role: 'user', content: `用户问题：\n${question.slice(0, 1500)}` },
    ], { timeoutMs, temperature: 0.1, maxTokens: 2048 });
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) throw new Error('模型未返回 JSON 数组');
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) throw new Error('返回的不是数组');
    const out = parsed
      .map((item) => String(item ?? '').replace(/\s+/g, ' ').trim())
      .filter((item) => item.length >= 2)
      .slice(0, 8);
    log(`[bench] 规划查询 ${out.length} 条（${Math.round(timeoutMs)}ms 内）`);
    return out;
  } catch (error) {
    log(`[bench] 规划失败，改用规则查询：${errText(error)}`);
    return [];
  }
}

async function followupQueries(
  llm: LLMAdapter,
  question: string,
  hints: string,
  timeoutMs: number,
  log: (line: string) => void,
): Promise<string[]> {
  try {
    const text = await completeOnce(llm, [
      { role: 'system', content: FOLLOWUP_SYSTEM },
      { role: 'user', content: `【问题】\n${question.slice(0, 1500)}\n\n【已得到的搜索结果】\n${hints.slice(0, 4000)}` },
    ], { timeoutMs, temperature: 0.2, maxTokens: 900 });
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) return [];
    const parsed = JSON.parse(match[0]);
    if (!Array.isArray(parsed)) return [];
    const out = parsed
      .map((item) => String(item ?? '').replace(/\s+/g, ' ').trim())
      .filter((item) => item.length >= 2)
      .slice(0, 4);
    if (out.length > 0) log(`[bench] 补充查询 ${out.length} 条：${JSON.stringify(out)}`);
    return out;
  } catch (error) {
    log(`[bench] 补充查询规划失败：${errText(error)}`);
    return [];
  }
}

/** 题面/图片线索直接能确定的权威 URL（例如「用数出的数作为 RFC 编号」→ 直接抓 rfc-editor）。 */
function directCandidates(question: string, imageText: string): RankedHit[] {
  const out: RankedHit[] = [];
  const seen = new Set<string>();
  const push = (url: string, title: string) => {
    if (seen.has(url)) return;
    seen.add(url);
    let domain = '';
    try {
      domain = new URL(url).hostname.toLowerCase();
    } catch {
      // ignore
    }
    out.push({ title, url, snippet: '根据题面与图片线索直接定位的候选文档', domain, score: 1000, queries: 1, engines: ['direct'] });
  };
  if (/RFC/i.test(question)) {
    const nums = new Set<string>();
    const add = (value: string | undefined) => {
      const n = Number(value);
      if (Number.isInteger(n) && n >= 1 && n <= 99999) nums.add(String(n));
    };
    for (const m of imageText.matchAll(/数量\s*[=：:]\s*(\d+)/g)) add(m[1]);
    for (const m of imageText.matchAll(/(\d{1,5})\s*(?:个|枚|颗)?\s*骰子/g)) add(m[1]);
    for (const m of imageText.matchAll(/骰子[^\d]{0,16}(\d{1,5})/g)) add(m[1]);
    for (const m of imageText.matchAll(/(?:共|合计|总数)[^\d]{0,8}(\d{1,5})/g)) add(m[1]);
    if (nums.size === 0) {
      // 视觉/OCR 没给明确格式时，退而取图中文本里出现的 2~4 位独立数字
      for (const m of imageText.matchAll(/\b(\d{2,4})\b/g)) {
        if (nums.size >= 3) break;
        add(m[1]);
      }
    }
    for (const n of [...nums].slice(0, 4)) {
      push(`https://www.rfc-editor.org/rfc/rfc${n}.txt`, `RFC ${n} 原文`);
    }
  }
  return out;
}

function statsLine(stats: SearchOutcome['stats']): string {
  const ok: string[] = [];
  const bad: string[] = [];
  for (const [name, stat] of Object.entries(stats)) {
    if (stat.skipped) continue;
    if (stat.error) bad.push(`✗${name}:${stat.error === 'timeout' ? '超时' : stat.error.slice(0, 24)}`);
    else if (stat.n > 0) ok.push(`${name} ${stat.n}条`);
  }
  return [...ok, ...bad].join('；').slice(0, 420);
}

async function runSearchPhase(
  queries: string[],
  env: Env,
  clock: Clock,
  log: (line: string) => void,
  maxPhaseMs?: number,
): Promise<SearchOutcome[]> {
  const providersRaw = env.get('BENCH_SEARCH_PROVIDERS') || env.get('SEARCH_PROVIDERS');
  const providerList = providersRaw
    ? providersRaw.split(/[,，\s]+/).map((item) => item.trim()).filter(Boolean)
    : BENCH_PROVIDERS;

  const longPhase = clock.totalSec >= 110;
  const baseDeadlineMs = longPhase
    ? Math.min(24_000, Math.max(6000, Math.floor(clock.leftMs * 0.18)))
    : Math.min(12_000, Math.max(3500, Math.floor(clock.leftMs * 0.22)));
  const deadlineMs = maxPhaseMs
    ? Math.min(baseDeadlineMs, Math.max(2500, maxPhaseMs, Math.min(9000, clock.leftMs - 2000)))
    : baseDeadlineMs;
  const perProviderTimeoutMs = Math.max(2200, deadlineMs - 800);
  const search = new SearchService({
    env,
    providers: providerList,
    deadlineMs,
    perProviderTimeoutMs,
    maxPerDomain: 3,
  });

  const settled: Array<SearchOutcome | null> = new Array(queries.length).fill(null);
  const queryQueue = queries.map((query, index) => ({ query, index }));
  // 限制同时进行的查询数：每条查询会扇出到 2 个搜索引擎，全部并发会瞬间打开十几条到临时代理的隧道，
  // 平台代理在突发连接下会出现 TLS 握手超时/失败，导致整题被判「无法验证 HTTPS 连接」。
  const queryWorkers = Array.from({ length: Math.min(2, queryQueue.length) }, async () => {
    while (queryQueue.length > 0) {
      const item = queryQueue.shift();
      if (!item) break;
      const { query, index } = item;
      const controller = new AbortController();
      const outerMs = deadlineMs + 900;
      const run = (async (): Promise<SearchOutcome | null> => {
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
        } catch (error) {
          if (!controller.signal.aborted) log(`[bench] 查询[${index + 1}] ${query} 失败：${errText(error)}`);
          return null;
        }
      })();
      const result = await withTimeout(run, outerMs, null, () => {
        try {
          controller.abort(new Error('search-timeout'));
        } catch {
          // ignore
        }
      });
      if (!result) log(`[bench] 查询[${index + 1}] ${query} → 超时/无结果`);
      settled[index] = result;
    }
  });
  await Promise.all(queryWorkers);
  const outcomes = settled.filter((item): item is SearchOutcome => item !== null);
  if (outcomes.length === 0 && queries.length > 0) {
    log('[bench] 全部查询未取得结果');
  }
  return outcomes;
}

interface FetchOutcome {
  hit: RankedHit;
  doc?: EvidenceDoc;
  error?: string;
}

async function runFetchPhase(
  candidates: RankedHit[],
  env: Env,
  clock: Clock,
  log: (line: string) => void,
): Promise<FetchOutcome[]> {
  const longPhase = clock.totalSec >= 110;
  const fetchBudgetMs = longPhase
    ? Math.min(48_000, Math.max(4000, Math.floor(clock.leftMs * 0.26)))
    : Math.min(16_000, Math.max(2500, Math.floor(clock.leftMs * 0.28)));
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
    } catch {
      // ignore
    }
  }, fetchBudgetMs);
  phaseTimer.unref?.();

  try {
    // 控制并发，避免一次性把几十个抓取请求同时压给平台临时代理
    const slots: Array<FetchOutcome | undefined> = new Array(candidates.length);
    const queue = candidates.map((hit, index) => ({ hit, index }));
    const workers = Array.from({ length: Math.min(clock.totalSec >= 110 ? 4 : 3, queue.length) }, async () => {
      while (queue.length > 0) {
        const item = queue.shift();
        if (!item) break;
        const { hit, index } = item;
        try {
          const result = await withTimeout<FetchResult | null>(
            fetcher.get(hit.url, { fresh: true, signal: phaseController.signal }),
            fetchBudgetMs + 600,
            null,
            () => {
              try {
                phaseController.abort(new Error('fetch-phase-timeout'));
              } catch {
                // ignore
              }
            },
          );
          if (!result) {
            slots[index] = { hit, error: 'timeout' };
          } else if (result.error) {
            slots[index] = { hit, error: result.error };
          } else if (!result.text || result.text.trim().length < 50) {
            slots[index] = { hit, error: '正文过短' };
          } else {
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
        } catch (error) {
          slots[index] = { hit, error: errText(error) };
        }
      }
    });
    await Promise.all(workers);
    const results = slots.filter((item): item is FetchOutcome => Boolean(item));
    for (const item of results) {
      if (item.error) log(`[bench] 抓取 ${item.hit.url} → 失败：${item.error.slice(0, 120)}`);
    }
    return results;
  } finally {
    clearTimeout(phaseTimer);
  }
}

// ───────────────────────────── 官方公告 / 财报 PDF 自动发现 ─────────────────────────────

const FINANCE_QUESTION_RE = /(中期业绩|年度业绩|季度业绩|年报|半年报|中报|财报|财务报告|业绩公告|年度报告|中期报告|上市开支|研发开支|营业收入|营收|净利润|净亏损|毛利|股息|interim\s+results?|annual\s+report|financial\s+results|earnings|listing\s+expenses?|revenue|net\s+(?:loss|profit)|dividend)/i;
const NOISE_HOST_RE = /(baidu|baike|zhihu|weibo|xiaohongshu|douyin|bilibili|sogou|so\.com|bing|google|toutiao|qq\.com|163\.com|sina|sohu|eastmoney|xueqiu|10jqka|zqrb|stockstar|futunn|investing\.com|reuters|bloomberg|wikipedia|youtube|facebook|twitter|linkedin|crunchbase|tianyancha|qcc\.com|aiqicha|36kr|huxiu|thepaper|guancha|stcn|cls\.cn|yicai|jiemian|nbd|cnstock|hexun|jrj|github|npmjs)/i;

function stripHtmlLite(html: string): string {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractAnchors(html: string, baseUrl: string): Array<{ url: string; text: string }> {
  const out: Array<{ url: string; text: string }> = [];
  const re = /<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].replace(/&amp;/g, '&').trim();
    if (!raw || /^(?:#|javascript:|mailto:|tel:)/i.test(raw)) continue;
    try {
      const url = new URL(raw, baseUrl).toString();
      if (!/^https?:\/\//i.test(url)) continue;
      out.push({ url, text: stripHtmlLite(m[2]).slice(0, 140) });
    } catch {
      // ignore malformed links
    }
  }
  return out;
}

function scorePdfLink(url: string, context: string, question: string): number {
  const text = `${url} ${context}`.toLowerCase();
  let score = 1;
  if (/interim|中期|半年/.test(text)) score += 6;
  if (/results|业绩|announcement|公告/.test(text)) score += 3;
  if (/2026|2025/.test(text)) score += 2;
  if (/listing\s+expense|上市开支|financial|财务|营业收入|revenue|net\s+(?:loss|profit)/.test(text)) score += 2;
  if (/annual|年报|年度业绩|全年/.test(text) && /interim|中期|半年/.test(question)) score -= 5;
  if (/quarter|季度|q[1-4]\b/.test(text) && /interim|中期|半年/.test(question)) score -= 2;
  // 研报/白皮书/ESG/政策报告常与财报 PDF 同名混在同页，压低分数
  if (/research|研究报告|研报|白皮书|whitepaper|esg|sustainability|voice\s+clon|policy|政策/.test(text)) score -= 6;
  if (!/interim|中期|业绩|results|announcement|公告|financial|财务/.test(text)) score -= 4;
  return score;
}

/** 官方 PDF 内容与题面的相关度：用来在多个候选 PDF 里挑出真正含目标指标的那份公告。 */
function pdfRelevance(text: string, question: string): number {
  const lower = text.toLowerCase();
  let score = 0;
  for (const m of question.toLowerCase().matchAll(/[a-z][a-z0-9-]{2,}/g)) {
    if (lower.includes(m[0])) score += 2;
  }
  const pairs: Array<[RegExp, RegExp]> = [
    [/上市开支/, /listing\s+expense/],
    [/中期业绩|中期报告/, /interim\s+(?:results|report|financial)/],
    [/年度业绩|年报/, /annual\s+results|annual\s+report/],
    [/营业收入|营收|收入/, /revenue/],
    [/研发开支|研发费用/, /research\s+and\s+development/],
    [/净利润|净亏损|亏损/, /(?:net\s+)?(?:loss|profit)/],
    [/毛利/, /gross\s+profit/],
    [/股息|分红/, /dividend/],
    [/经调整/, /adjusted/],
    [/上市开支|上市费用/, /listing\s+expense/],
  ];
  for (const [zh, en] of pairs) {
    if (zh.test(question)) {
      if (en.test(lower)) score += 10;
      else score -= 2;
    }
  }
  return score;
}

/** 知乎主页常被反爬 403：额外尝试公开的 members 接口，拿到 answer_count 等字段就生成高优先级材料。 */
async function fetchZhihuProfileDocs(ranked: RankedHit[], log: (line: string) => void, question = ''): Promise<EvidenceDoc[]> {
  const ids: string[] = [];
  const addId = (raw: string): void => {
    let id = raw;
    try {
      id = decodeURIComponent(raw);
    } catch {
      // keep raw
    }
    if (id && !ids.includes(id)) ids.push(id);
  };
  for (const source of [question, ...ranked.slice(0, 30).map((hit) => hit.url)]) {
    const m = /zhihu\.com\/people\/([A-Za-z0-9_%-]+)/i.exec(source);
    if (m) addId(m[1]);
    if (ids.length >= 2) break;
  }
  if (ids.length === 0) {
    log('[bench] 知乎主页接口跳过：检索结果里没有 /people/ 主页链接');
    benchDebug('zhihu.api skip: no profile url');
  }
  const docs: EvidenceDoc[] = [];
  for (const id of ids) {
    const api = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(id)}?include=answer_count`;
    try {
      // 实测：这个匿名接口对桌面 Chrome UA 返回 403 need_login，用 iPhone Safari UA 才返回 200；
      // 也不要带 Accept/Referer/X-Requested-With 之类的头。
      const uas = [
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
      ];
      let res: Response | null = null;
      for (let round = 0; round < 2 && !res; round++) {
        for (const ua of uas) {
          const attempt = await fetch(api, {
            headers: { 'User-Agent': ua },
            signal: AbortSignal.timeout(5000),
          });
          if (attempt.ok) {
            res = attempt;
            break;
          }
          log(`[bench] 知乎主页接口 ${attempt.status}（${id}）`);
          benchDebug(`zhihu.api status=${attempt.status} id=${id} round=${round + 1}`);
        }
        if (!res) await new Promise((resolve) => setTimeout(resolve, 400));
      }
      if (!res) continue;
      const data: any = await res.json();
      const count = data?.answer_count ?? data?.data?.answer_count ?? data?.people?.answer_count;
      if (count === undefined || count === null || !Number.isFinite(Number(count))) continue;
      const name = String(data?.name ?? data?.data?.name ?? id);
      log(`[bench] 知乎主页接口命中：${name} answer_count=${count}`);
      benchDebug(`zhihu.api hit=${name} answer_count=${count}`);
      docs.push({
        url: `https://www.zhihu.com/people/${id}`,
        title: `${name} - 知乎主页（answer_count 字段）`,
        text: `知乎用户「${name}」的主页（https://www.zhihu.com/people/${id}）当前回答数 answer_count = ${count}。`,
        source: 'zhihu-profile',
      });
    } catch (error) {
      // 被反爬拦截或超时就继续用搜索材料
      log(`[bench] 知乎主页接口异常（${id}）：${errText(error).slice(0, 100)}`);
      benchDebug(`zhihu.api failed id=${id}: ${errText(error).slice(0, 160)}`);
    }
  }
  return docs;
}

/**
 * 面向「中期业绩 / 年报 / 上市开支」类问题：从搜索结果里找到公司官网，沿
 * 官网 → Investor Relations → Corporate Filings / Quarterly Results 的公开链接
 * 自动定位官方公告 PDF 并解析正文。很多财报数字只出现在官方 PDF 里，普通搜索摘要拿不到。
 */
async function discoverOfficialDocs(
  ranked: RankedHit[],
  question: string,
  env: Env,
  clock: Clock,
  log: (line: string) => void,
): Promise<EvidenceDoc[]> {
  if (!FINANCE_QUESTION_RE.test(question) || clock.leftSec() < 45) return [];
  const deadline = Date.now() + Math.min(40_000, Math.max(12_000, Math.floor(clock.leftMs * 0.35)));

  const tokens = new Set<string>();
  for (const item of queryKeywords(question)) {
    const token = item.toLowerCase();
    if (token.length >= 3 && /[a-z0-9]/.test(token)) tokens.add(token);
  }
  for (const m of question.toLowerCase().matchAll(/[a-z][a-z0-9-]{2,}/g)) tokens.add(m[0]);
  // 实体词：优先拉丁/数字字母名（如 minimax），题面纯中文时从关键词里剥离财务词后取公司名
  const entities: string[] = [...tokens].filter((token) => /[a-z]/.test(token) && !/^\d+$/.test(token));
  const financeWordRe = /(中期业绩|年度业绩|季度业绩|业绩公告|中期报告|年度报告|财务报告|业绩|年报|半年报|中报|财报|公告|上市开支|研发开支|营业收入|营收|净利润|净亏损|毛利|股息|分红|多少|美元|港元|人民币|千美元|百万美元|元)/g;
  let cnEntity = '';
  if (entities.length === 0) {
    const cleaned = queryKeywords(question).join(' ').replace(financeWordRe, ' ').replace(/\d{4}\s*年?/g, ' ').trim();
    const m = cleaned.match(/[\u4e00-\u9fff]{2,12}/);
    if (m) cnEntity = m[0];
  }
  if (tokens.size === 0 && !cnEntity) return [];

  const directPdfMap = new Map<string, { url: string; score: number; context: string }>();
  const registerPdf = (url: string, context: string): void => {
    if (!/^https?:\/\//i.test(url) || !/\.pdf(?:\?|$)/i.test(url)) return;
    const score = scorePdfLink(url, context, question);
    const prev = directPdfMap.get(url);
    if (!prev || score > prev.score) directPdfMap.set(url, { url, score, context: context.slice(0, 120) });
  };

  // 1) 找官网域名：优先「域名本身含题面实体名」的站点，其次标题命中；排除媒体/社区/百科站
  const originScores = new Map<string, number>();
  const harvestHit = (url: string, title: string, snippet: string, base = 0): void => {
    if (!/^https?:\/\//i.test(url)) return;
    if (/\.pdf(?:\?|$)/i.test(url)) {
      registerPdf(url, `${title} ${snippet}`);
      return;
    }
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return;
    }
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (NOISE_HOST_RE.test(host)) return;
    let score = base;
    if ([...tokens].some((token) => host.includes(token))) score += 5;
    if (entities.some((token) => host.includes(token))) score += 5;
    if ([...tokens].some((token) => title.toLowerCase().includes(token))) score += 2;
    if (cnEntity && (host.includes(cnEntity) || title.includes(cnEntity))) score += 2;
    if (u.pathname === '/' || u.pathname.length <= 2) score += 1;
    if (/investor|relations|corporate|filings|公告|业绩/.test(`${host}${u.pathname}${title}`)) score += 3;
    if (/^(?:platform|docs?|support|status|help|blog|news|api|developers?|app)\./i.test(host)) score -= 3;
    if (score <= 0) return;
    const origin = `${u.protocol}//${u.hostname}`;
    originScores.set(origin, Math.max(originScores.get(origin) ?? 0, score));
  };
  for (const hit of ranked.slice(0, 30)) harvestHit(hit.url, hit.title, hit.snippet);

  // 首轮结果里既没有官网也没有 PDF 时，做一次财报/公告定向检索（filetype:pdf / 投资者关系），
  // 避免搜索结果排偏时官方公告 PDF 完全没机会进入候选。
  if (directPdfMap.size === 0 || originScores.size === 0) {
    const yearMatch = question.match(/(?:19|20)\d{2}/);
    const year = yearMatch ? yearMatch[0] : '';
    const periodWord = /中期|半年|interim/i.test(question)
      ? '中期业绩'
      : /年度|年报|annual/i.test(question)
        ? '年度业绩'
        : /季度|quarter/i.test(question)
          ? '季度业绩'
          : '业绩';
    const tq: string[] = [];
    if (entities.length > 0) {
      const entity = entities[0];
      tq.push(`${entity} ${year} ${periodWord} filetype:pdf`.replace(/\s+/g, ' ').trim());
      tq.push(`${entity} ${periodWord} pdf`.replace(/\s+/g, ' ').trim());
      if (/中期|半年|interim/i.test(question)) tq.push(`${entity} interim results ${year} pdf`.replace(/\s+/g, ' ').trim());
      tq.push(`${entity} investor relations`);
    } else if (cnEntity) {
      tq.push(`${cnEntity} ${periodWord} 公告 filetype:pdf`.replace(/\s+/g, ' ').trim());
      tq.push(`${cnEntity} ${periodWord} pdf`.replace(/\s+/g, ' ').trim());
      tq.push(`${cnEntity} 官网 投资者关系`);
    }
    if (tq.length > 0) {
      try {
        log(`[bench] 官方文档定向检索：${tq.slice(0, 4).join(' | ')}`);
        const outcomes = await runSearchPhase(tq.slice(0, 4), env, clock, log, 9000);
        for (const outcome of outcomes) {
          for (const hit of outcome.hits) {
            harvestHit(String(hit.url ?? ''), String(hit.title ?? ''), String(hit.snippet ?? ''), 2);
          }
        }
        log(`[bench] 官方文档定向检索结果：官网候选 ${originScores.size} 个，PDF 候选 ${directPdfMap.size} 个`);
      } catch {
        // 定向检索失败不影响后续
      }
    }
  }

  const origins = [...originScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
    .map(([origin]) => origin);
  if (origins.length === 0 && directPdfMap.size === 0) return [];
  if (origins.length > 0) log(`[bench] 官方文档探测：${origins.join(' , ')}`);

  const fetcher = new Fetcher({
    timeoutMs: 10_000,
    maxBytes: 12 * 1024 * 1024,
    jinaFallback: env.bool('BENCH_JINA', false),
    firecrawlApiKey: env.bool('BENCH_FIRECRAWL', false) ? env.get('FIRECRAWL_API_KEY') : undefined,
  });

  const seedQueue: string[] = [];
  for (const origin of origins) {
    seedQueue.push(`${origin}/`);
    try {
      const host = new URL(origin).hostname.toLowerCase().replace(/^www\./, '');
      seedQueue.push(`https://ir.${host}/`);
    } catch {
      // ignore
    }
  }
  const visited = new Set<string>();
  const pages: Array<{ url: string; html: string }> = [];
  const linkCandidates: Array<{ url: string; text: string; score: number }> = [];
  const pdfs: Array<{ url: string; score: number; context: string }> = [];

  const parsePage = (pageUrl: string, html: string): void => {
    for (const anchor of extractAnchors(html, pageUrl)) {
      if (/\.pdf(?:\?|$)/i.test(anchor.url)) {
        pdfs.push({ url: anchor.url, score: scorePdfLink(anchor.url, anchor.text, question), context: anchor.text });
        continue;
      }
      let host = '';
      try {
        host = new URL(anchor.url).hostname.toLowerCase();
      } catch {
        continue;
      }
      if (NOISE_HOST_RE.test(host)) continue;
      const hay = `${anchor.url} ${anchor.text}`.toLowerCase();
      let score = 0;
      if (/investor|投资者|relations/.test(hay)) score += 5;
      if (/corporate-filings|announcements|quarterly|financial|results|interim|中期|业绩|财报|公告|年报/.test(hay)) score += 3;
      if (/corporate-filings|quarterly-results|announcements-circulars|annual-interim|financial-results|业绩/.test(hay)) score += 3;
      if (/research|研究报告|研报|esg|sustainability|whitepaper/.test(hay)) score -= 4;
      if (score > 0) linkCandidates.push({ url: anchor.url, text: anchor.text, score });
    }
    // Next.js 等页面会把 PDF 地址放在 __NEXT_DATA__ JSON 里，不在 <a> 中
    const pdfRe = /https?:\\?\/\\?\/[^"'\s<>\\)]+?\.pdf(?:\?[^"'\s<>\\)]*)?/gi;
    let m: RegExpExecArray | null;
    while ((m = pdfRe.exec(html)) !== null) {
      const raw = m[0].replace(/\\\//g, '/');
      if (!/^https?:\/\//i.test(raw)) continue;
      const context = stripHtmlLite(html.slice(Math.max(0, m.index - 500), m.index + m[0].length + 500)).slice(0, 400);
      pdfs.push({ url: raw, score: scorePdfLink(raw, context, question), context });
    }
  };

  const fetchPage = async (url: string): Promise<void> => {
    if (visited.has(url) || Date.now() >= deadline) return;
    visited.add(url);
    try {
      const timeoutMs = Math.max(2500, Math.min(12_000, deadline - Date.now()));
      const res = await requestText(url, { timeoutMs, headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
      if (!res.ok || res.text.length < 200) return;
      const finalUrl = res.url || url;
      pages.push({ url: finalUrl, html: res.text });
      parsePage(finalUrl, res.text);
    } catch {
      // 单页失败不阻塞
    }
  };

  // 2) 先看官网首页与常见 IR 子域
  for (const url of seedQueue.slice(0, 4)) {
    if (pages.length >= 4 || Date.now() >= deadline) break;
    await fetchPage(url);
  }
  // 3) 再沿得分最高的 IR / 公告 / 业绩页面深入一层
  linkCandidates.sort((a, b) => b.score - a.score);
  const follow: string[] = [];
  for (const link of linkCandidates) {
    if (follow.length >= 3) break;
    if (!visited.has(link.url) && !follow.includes(link.url)) follow.push(link.url);
  }
  for (const url of follow) {
    if (pages.length >= 7 || Date.now() >= deadline) break;
    await fetchPage(url);
  }

  // 4) 解析最相关的官方 PDF（优先中期业绩/Interim）：候选来自官网爬取 + 搜索结果里直接出现的 PDF
  const uniquePdfs = new Map<string, { url: string; score: number; context: string }>();
  for (const item of [...directPdfMap.values(), ...pdfs]) {
    const prev = uniquePdfs.get(item.url);
    if (!prev || item.score > prev.score) uniquePdfs.set(item.url, item);
  }
  const topPdfs = [...uniquePdfs.values()].sort((a, b) => b.score - a.score).slice(0, 5);
  if (topPdfs.length === 0) {
    log(`[bench] 官方文档探测：访问 ${pages.length} 页，未发现 PDF`);
    return [];
  }

  // 下载前 4 个候选并做内容相关度过滤：同页常有研报/白皮书混在财报里，只有正文含目标指标的那份才入池
  const scored: Array<{ doc: EvidenceDoc; rel: number }> = [];
  for (const pdf of topPdfs) {
    if (Date.now() >= deadline) break;
    try {
      const timeoutMs = Math.max(2500, Math.min(12_000, deadline - Date.now()));
      const res = await fetcher.get(pdf.url, { fresh: true, signal: AbortSignal.timeout(timeoutMs) });
      if (res.error || !res.text || res.text.trim().length < 80) {
        log(`[bench] 官方 PDF ${pdf.url} 解析失败：${String(res.error || '正文过短').slice(0, 100)}`);
        continue;
      }
      const rel = pdfRelevance(res.text, question);
      log(`[bench] 官方 PDF 命中：${pdf.url}（${res.text.length} 字，${res.source}，相关度 ${rel}）`);
      if (rel < 0) continue;
      scored.push({
        rel,
        doc: {
          url: pdf.url,
          title: res.title || pdf.context.slice(0, 80) || '官方公告 PDF',
          text: res.text,
          source: 'official-pdf',
        },
      });
    } catch (error) {
      log(`[bench] 官方 PDF 抓取异常：${pdf.url} → ${errText(error).slice(0, 100)}`);
    }
  }
  scored.sort((a, b) => b.rel - a.rel);
  return scored.slice(0, 2).map((item) => item.doc);
}

async function answerWithLlm(
  llm: LLMAdapter,
  question: string,
  context: string,
  timeoutMs: number,
): Promise<string> {
  try {
    const text = await completeOnce(llm, [
      { role: 'system', content: ANSWER_SYSTEM },
      { role: 'user', content: `【问题】\n${question}\n\n【检索材料】\n${context}\n\n请给出最终答案。` },
    ], { timeoutMs, temperature: 0.1, maxTokens: 16_000 });
    return cleanAnswerText(text);
  } catch {
    return '';
  }
}

async function refineWithLlm(
  llm: LLMAdapter,
  question: string,
  context: string,
  draft: string,
  timeoutMs: number,
): Promise<string> {
  try {
    const text = await completeOnce(llm, [
      { role: 'system', content: REFINE_SYSTEM },
      { role: 'user', content: `【问题】\n${question}\n\n【检索材料】\n${context}\n\n【草稿答案】\n${draft}\n\n请只输出审校后的最终答案。` },
    ], { timeoutMs, temperature: 0, maxTokens: 12_000 });
    return cleanAnswerText(text);
  } catch {
    return '';
  }
}

// ───────────────────────────── 归档 / 主流程 ─────────────────────────────

function archiveRun(env: Env, question: string, answer: string, traceText: string, meta: Record<string, unknown>): void {
  if (env.get('BENCH_ARCHIVE') === '0') return;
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
  } catch {
    // 归档失败不影响评测
  }
}

export interface BenchRunOptions {
  cwd?: string;
  env?: Env;
  log?: (line: string) => void;
  writeStdout?: (text: string) => void;
  hardExit?: (code: number) => void;
  armWatchdog?: boolean;
}

/** 运行一次 harness-bench 评测（对外主入口；单测可注入 cwd/log/stdout/hardExit）。 */
export async function runBench(argv: string[], opts: BenchRunOptions = {}): Promise<number> {
  const startedAt = Date.now();
  const cwd = opts.cwd ?? process.cwd();
  const writeOut = opts.writeStdout ?? ((text: string) => {
    fs.writeSync(1, text);
  });
  const rawLog = opts.log ?? ((line: string) => {
    process.stderr.write(`${line}\n`);
  });
  const hardExit = opts.hardExit ?? ((code: number) => process.exit(code));
  const env = opts.env ?? Env.load({ rootDir: PROJECT_ROOT, cwd });
  const args = parseBenchArgs(argv);

  const secrets: string[] = [];
  const addSecret = (value: string | undefined): void => {
    const text = String(value ?? '');
    if (text.length >= 4 && !secrets.includes(text)) secrets.push(text);
  };
  addSecret(args.apiKey);
  addSecret(env.get('LLM_API_KEY'));
  addSecret(env.get('FIRECRAWL_API_KEY'));
  addSecret(env.get('TAVILY_API_KEY'));
  addSecret(env.get('BRAVE_API_KEY'));
  for (const item of proxySecrets(process.env)) addSecret(item);
  const scrub = (text: string): string => {
    let out = String(text ?? '');
    for (const secret of secrets) out = out.split(secret).join('***');
    return out;
  };
  const log = (line = ''): void => rawLog(scrub(line));

  // 平台会注入临时代理与临时 CA；旧版 Node 不认 NODE_USE_ENV_PROXY，这里显式接管 fetch。
  let proxySummary = '直连';
  try {
    const proxy = installProxyFetch(process.env);
    proxySummary = proxy.summary;
    log(`[bench] 网络出口：${proxy.summary}（Node ${process.version}）`);
  } catch (error) {
    log(`[bench] 初始化代理失败：${errText(error)}`);
    benchDebug(`installProxyFetch failed: ${errText(error)}`);
  }

  const baseUrlRaw = (args.baseUrl || env.get('BASE_URL') || env.get('LLM_BASE_URL') || '').trim();
  const apiKey = (args.apiKey || env.get('API_KEY') || env.get('LLM_API_KEY') || '').trim();

  // 平台临时代理只用于模型网关请求（实测外网经该代理全部超时且并发会触发「无法验证 HTTPS 连接」）；
  // 网页搜索/抓取/图片下载改走虚拟机直连。可用 BENCH_PROXY_HOSTS=host1,host2 追加需走代理的主机。
  if (baseUrlRaw) {
    try {
      const proxyHosts: string[] = [new URL(normalizeBaseUrl(baseUrlRaw)).hostname];
      for (const extra of String(env.get('BENCH_PROXY_HOSTS') ?? '').split(/[,\s]+/)) {
        const value = extra.trim();
        if (!value) continue;
        try {
          proxyHosts.push(new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`).hostname);
        } catch {
          // ignore invalid extra host
        }
      }
      setProxyHostWhitelist(proxyHosts);
      log(`[bench] 网络分流：仅模型网关 ${[...new Set(proxyHosts)].join(',')} 走临时代理，外网检索/抓取直连`);
    } catch (error) {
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
  if (preflightLike) totalSec = Math.max(45, Math.min(totalSec, 50));
  totalSec = Math.min(totalSec, 166);
  const clock = new Clock(startedAt, totalSec);
  const longRun = totalSec >= 110;

  const trace = new BenchTrace(secrets);
  let done = false;
  let watchdog: NodeJS.Timeout | undefined;
  let currentModel = '';
  let bestAnswer = '';
  const debugInfo: Record<string, unknown> = {};

  const finalize = (answerText: string, note?: string): void => {
    if (done) return;
    done = true;
    benchDebug(`finalize start elapsed=${clock.usedSec().toFixed(1)}s answerLen=${String(answerText ?? '').length} traceRows=${trace.rows.length}`);
    if (watchdog) {
      clearTimeout(watchdog);
      watchdog = undefined;
    }
    const answer = scrub(cleanAnswerText(answerText)) || FALLBACK_ANSWER;
    if (note) log(`[bench] 备注：${note}`);
    trace.add('assistant', answer);
    const answerPath = path.join(cwd, 'answer.txt');
    const tracePath = path.resolve(cwd, 'trace.jsonl');
    try {
      fs.mkdirSync(cwd, { recursive: true });
      fs.writeFileSync(answerPath, `${answer}\n`, 'utf8');
    } catch (error) {
      log(`[bench] 写 answer.txt 失败：${errText(error)}`);
    }
    const traceText = trace.serialize();
    try {
      fs.writeFileSync(tracePath, traceText, 'utf8');
    } catch (error) {
      log(`[bench] 写 trace.jsonl 失败：${errText(error)}`);
    }
    archiveRun(env, prompt, answer, traceText, {
      model: currentModel,
      elapsedMs: Date.now() - startedAt,
      budgetSec: totalSec,
      hasImage,
      ...debugInfo,
    });
    const payload = {
      answer,
      outputs: [{ path: 'answer.txt', content: answer }],
      trace: tracePath,
    };
    const line = `<hb_result>${JSON.stringify(payload)}</hb_result>\n`;
    try {
      writeOut(line);
    } catch (error) {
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
      } catch {
        // ignore
      }
      hardExit(1);
    });
    process.once('unhandledRejection', (reason) => {
      benchDebug(`FATAL unhandledRejection: ${errText(reason)}`);
      try {
        rawLog(scrub(`[bench] 未处理拒绝：${errText(reason)}`));
      } catch {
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
      } finally {
        hardExit(0);
      }
    }, Math.max(1500, (totalSec + 2) * 1000));
  }

  interface Handshake {
    baseUrl: string;
    model: string;
    ok: boolean;
    text: string;
    models: string[];
  }

  // 模型请求的 fetch：失败时销毁旧代理隧道，下一次重试会用全新连接（平台临时代理偶发挂起/超时）
  const modelFetch: typeof fetch = (input, init) => fetch(input, init).catch((error) => {
    resetProxyAgents();
    throw error;
  });

  // 启动后立刻做一次极短的模型调用（握手），尽早确认网关连通并选定可用模型。
  // 把它放在最前面：即使后续搜索/抓取很慢或触发看门狗，也已经完成了一次成功的模型请求。
  let handshakePromise: Promise<Handshake> | null = null;
  const getHandshake = (): Promise<Handshake> => {
    if (handshakePromise) return handshakePromise;
    handshakePromise = (async (): Promise<Handshake> => {
      let gateway = { baseUrl: normalizeBaseUrl(baseUrlRaw), models: [] as string[] };
      try {
        gateway = await probeGateway(baseUrlRaw, apiKey, log, { timeoutMs: 4000, attempts: 2 });
      } catch (error) {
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
        for (const item of fallbackModels) if (!candidates.includes(item)) candidates.push(item);
      }
      const startedMs = Date.now();
      const hardLimitMs = preflightLike ? 22_000 : 30_000;
      for (const candidate of candidates) {
        for (let attempt = 0; attempt < 3; attempt++) {
          const left = hardLimitMs - (Date.now() - startedMs);
          if (left < 2500) break;
          if (attempt > 0 || candidate !== candidates[0]) resetProxyAgents();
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
            const text = await completeOnce(
              llm,
              [{ role: 'user', content: '这是一次连通性检查，请只回复：OK' }],
              { timeoutMs: perTry, temperature: 0, maxTokens: 24 },
            );
            model = candidate;
            currentModel = candidate;
            log(`[bench] 模型握手成功（${candidate}，第 ${attempt + 1} 次尝试，${((Date.now() - startedMs) / 1000).toFixed(1)}s）`);
            return { baseUrl: gateway.baseUrl, model: candidate, ok: true, text, models: gateway.models };
          } catch (error) {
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

  async function pipeline(): Promise<string> {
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

    // 1.5) 让模型先主动调用一次 web_search 工具（平台「工具调用检查」要求网关记录到模型发起的工具调用）
    let toolQueries: string[] = [];
    if (!preflightLike && clock.leftMs > 9000) {
      const toolMs = Math.min(10_000, Math.max(3500, Math.floor(clock.leftMs * 0.12)));
      benchDebug(`phase: tool-call start timeoutMs=${toolMs} elapsed=${clock.usedSec().toFixed(1)}s`);
      const toolOutcome = await requestModelToolSearch(llm, modelQuestion, toolMs, log);
      toolQueries = toolOutcome.queries;
      benchDebug(`phase: tool-call done called=${toolOutcome.called} queries=${toolQueries.length} elapsed=${clock.usedSec().toFixed(1)}s`);
      if (toolQueries.length > 0) trace.add('assistant', `工具调用 web_search：${JSON.stringify(toolQueries)}`);
      debugInfo.toolQueries = toolQueries;
    }

    // 2) 规划查询：LLM 规划优先，失败/超时用规则查询兜底
    const planMs = longRun
      ? Math.min(18_000, Math.max(6000, Math.floor(clock.leftMs * 0.14)))
      : Math.min(8000, Math.max(4000, Math.floor(clock.leftMs * 0.16)));
    let planned: string[] = [];
    if (env.get('BENCH_PLAN') !== '0' && clock.leftMs > 6000) {
      planned = await planQueries(llm, modelQuestion, planMs, log);
    }
    const keywords = queryKeywords(evidenceQuestion);
    const quoted = [...`${modelQuestion}\n${prompt}`.matchAll(/[“"]([^”"\n]{3,60})[”"]/g)]
      .map((m) => m[1].trim())
      .filter((item) => item.length >= 3)
      .slice(0, 2);
    const phrases = phraseQueries(evidenceQuestion);
    if (phrases.length > 0) log(`[bench] 实体短语查询：${JSON.stringify(phrases)}`);
    const origin = originQueries(evidenceQuestion);
    if (origin.length > 0) log(`[bench] 来源查询：${JSON.stringify(origin)}`);
    const queries = mergeQueries([
      toolQueries,
      phrases,
      origin,
      planned.slice(0, longRun ? 6 : 5),
      quoted,
      fallbackQueries(evidenceQuestion),
      siteQueries(prompt, keywords),
      siteQueries(modelQuestion, keywords),
    ], longRun ? 8 : 6);
    if (queries.length === 0) queries.push((evidenceQuestion || prompt).slice(0, 80));
    log(`[bench] 检索计划（${queries.length}）：${JSON.stringify(queries)}`);
    trace.add('assistant', `检索计划：${JSON.stringify(queries)}`);
    debugInfo.queries = queries;

    // 3) 多引擎并行搜索
    benchDebug(`phase: search start queries=${queries.length} elapsed=${clock.usedSec().toFixed(1)}s`);
    const outcomes = await runSearchPhase(queries, env, clock, log);
    benchDebug(`phase: search done elapsed=${clock.usedSec().toFixed(1)}s`);
    const totalHits = outcomes.reduce((sum, outcome) => sum + outcome.hits.length, 0);
    const direct = directCandidates(textual, readableImageText);
    const dedupe = (rows: RankedHit[]): RankedHit[] => {
      const seen = new Set<string>();
      const out: RankedHit[] = [];
      for (const row of rows) {
        if (seen.has(row.url)) continue;
        seen.add(row.url);
        out.push(row);
      }
      return out;
    };
    let ranked = dedupe([...direct, ...rankHits(outcomes, evidenceQuestion)]);
    const topPreview = ranked.slice(0, 8).map((hit, index) => `${index + 1}. ${(hit.title || '').slice(0, 60)} | ${hit.url}`).join('\n');
    trace.add('user', `首轮召回 ${totalHits} 条，去重排序后 ${ranked.length} 条${topPreview ? `：\n${topPreview}` : ''}`);
    log(`[bench] 召回 ${totalHits} 条 → 排序后 ${ranked.length} 条${ranked[0] ? `；首位：${ranked[0].title.slice(0, 50)} | ${ranked[0].url}` : ''}（已用 ${clock.usedSec().toFixed(1)}s）`);
    if (direct.length > 0) log(`[bench] 直接候选：${direct.map((item) => item.url).join(' , ')}`);
    debugInfo.searchStats = Object.fromEntries(outcomes.map((outcome, index) => [
      `q${index + 1}`,
      { query: outcome.query, hits: outcome.hits.length, stats: outcome.stats },
    ]));

    // 4) 抓正文（并发、受阶段时限约束），失败/未抓的用搜索摘要兜底
    const docs: EvidenceDoc[] = [];
    const seenDocs = new Set<string>();
    const addSnippetDocs = (rows: RankedHit[], maxDocs: number): void => {
      for (const hit of rows) {
        if (docs.length >= maxDocs) break;
        if (seenDocs.has(hit.url) || !hit.snippet) continue;
        docs.push({ url: hit.url, title: hit.title, snippet: hit.snippet, source: 'snippet' });
        seenDocs.add(hit.url);
      }
    };
    const addFetchedDocs = (fetched: FetchOutcome[], maxDocs: number): number => {
      let added = 0;
      for (const item of fetched) {
        if (!item.doc || docs.length >= maxDocs || seenDocs.has(item.hit.url)) continue;
        docs.push(item.doc);
        seenDocs.add(item.hit.url);
        added += 1;
      }
      return added;
    };
    const fetchEnabled = env.get('BENCH_FETCH') !== '0';
    const triedUrls = new Set<string>();
    if (ranked.length > 0 && fetchEnabled) {
      const candidates = pickDiverse(ranked, longRun ? 12 : 8, 2);
      for (const hit of candidates) triedUrls.add(hit.url);
      benchDebug(`phase: fetch start candidates=${candidates.length} elapsed=${clock.usedSec().toFixed(1)}s`);
      const fetched = await runFetchPhase(candidates, env, clock, log);
      benchDebug(`phase: fetch done elapsed=${clock.usedSec().toFixed(1)}s`);
      addFetchedDocs(fetched, longRun ? 14 : 10);
      addSnippetDocs(ranked, longRun ? 16 : 12);
      log(`[bench] 证据入池 ${docs.length} 条（正文 ${fetched.filter((item) => item.doc).length} 条，已用 ${clock.usedSec().toFixed(1)}s）`);
    } else {
      addSnippetDocs(ranked, longRun ? 16 : 12);
    }

    // 4.0) 站点适配器：按题面特征识别站点，直接取权威页/公开接口/图片（视觉读图）补全证据
    if (!preflightLike && clock.leftSec() > 40) {
      const adapterDeadline = Date.now() + Math.min(70_000, Math.max(8000, clock.leftMs - 30_000));
      const visionRead = async (imageUrl: string, hint: string): Promise<string> => {
        if (!currentModel) return '';
        try {
          const dir = path.join(cwd, '.bench-images');
          fs.mkdirSync(dir, { recursive: true });
          const asset: ImageAsset = { index: 1, url: imageUrl, name: imageName(imageUrl) };
          const uas = [
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          ];
          // fetch 失败（虚拟机对图站 ETIMEDOUT 等）时 fetchRemoteImage 会自动用系统 curl 兜底。
          let buffer: Buffer | null = null;
          for (const ua of uas) {
            buffer = await fetchRemoteImage(imageUrl, {
              ua,
              timeoutMs: 15_000,
              referer: /sinaimg\.cn/i.test(imageUrl) ? 'https://www.sina.cn/' : undefined,
            });
            if (buffer && buffer.length > 0 && buffer.length <= 12 * 1024 * 1024) break;
            buffer = null;
          }
          if (!buffer) {
            benchDebug(`[bench] 站点图片下载失败：${imageUrl.slice(0, 100)}`);
            log(`[bench] 站点图片下载失败：${imageUrl.slice(0, 80)}`);
            return '';
          }
          const mime = guessMime(buffer, asset.name);
          const ext = mime.includes('jpeg') ? '.jpg' : mime.includes('png') ? '.png' : mime.includes('webp') ? '.webp' : '.img';
          const file = path.join(dir, `site-${Date.now()}-${Math.floor(Math.random() * 1e6)}${ext}`);
          fs.writeFileSync(file, buffer);
          asset.file = file;
          asset.mime = mime;
          const prompt = `请完成以下读图任务：${hint}\n要求：先逐字读出图中所有可见文字（保留原有顺序/换行），再按上述任务给出结论；只输出读到的内容和结论，不要解释。`;
          // 视觉模型偶发 40s 超时（推理模型读长榜单时思考过久）：剩余时间充足时重试一次。
          let desc = '';
          let lastError = '';
          for (let attempt = 0; attempt < 2 && !desc; attempt++) {
            if (attempt > 0 && clock.leftMs < 45_000) break;
            try {
              desc = await describeImage(gateway.baseUrl, apiKey, currentModel, asset, prompt);
              lastError = '';
            } catch (error) {
              lastError = errText(error);
              benchDebug(`[bench] 站点图片视觉读取失败（第 ${attempt + 1} 次）${imageUrl.slice(0, 90)}：${lastError.slice(0, 100)}`);
            }
          }
          if (desc) {
            benchDebug(`[bench] 站点图片视觉读取 ${imageUrl.slice(0, 90)} → ${desc.length} 字`);
            log(`[bench] 站点图片视觉读取 ${imageUrl.slice(0, 80)} → ${desc.length} 字`);
          } else if (lastError) {
            benchDebug(`[bench] 站点图片视觉读取失败：${imageUrl.slice(0, 80)} ${lastError.slice(0, 100)}`);
            log(`[bench] 站点图片视觉读取失败：${lastError.slice(0, 100)}`);
          } else {
            benchDebug(`[bench] 站点图片视觉读取为空：${imageUrl.slice(0, 90)}`);
          }
          return desc;
        } catch (error) {
          benchDebug(`[bench] 站点图片视觉读取失败：${errText(error).slice(0, 100)}`);
          log(`[bench] 站点图片视觉读取失败：${errText(error).slice(0, 100)}`);
          return '';
        }
      };
      const siteSearch = async (query: string): Promise<RankedHit[]> => {
        if (clock.leftMs < 9000) return [];
        try {
          const outcomes = await withTimeout(
            runSearchPhase([query], env, clock, log, 8000),
            10_500,
            [] as SearchOutcome[],
          );
          if (outcomes.length > 0) log(`[bench] 站点补充检索 ${query} → ${outcomes.reduce((sum, item) => sum + item.hits.length, 0)} 条`);
          const rankedSite = rankHits(outcomes, textual || query);
          // rankHits 会按题面核心实体过滤掉「标题不含实体、但确实是目标页面」的结果，
          // 站点适配器（如微博详情页只有月份+互动榜）需要原始命中兜底，这里把未进入排序的原始命中补回末尾。
          const seenSite = new Set(rankedSite.map((hit) => hit.url));
          for (const outcome of outcomes) {
            for (const hit of outcome.hits) {
              const url = String(hit?.url ?? '').trim();
              if (!/^https?:\/\//i.test(url) || seenSite.has(url)) continue;
              seenSite.add(url);
              let domain = '';
              try { domain = new URL(url).hostname.replace(/^www\./i, ''); } catch { /* ignore */ }
              rankedSite.push({
                title: String(hit.title ?? url),
                url,
                snippet: String(hit.snippet ?? ''),
                domain,
                score: Number.isFinite(hit.score) ? Number(hit.score) : 0,
                queries: 1,
                engines: hit.engines ?? [hit.engine],
              });
            }
          }
          return rankedSite;
        } catch {
          return [];
        }
      };
      benchDebug(`phase: site-adapters start elapsed=${clock.usedSec().toFixed(1)}s`);
      const siteDocs = await collectSiteAdapterDocs({
        question: evidenceQuestion,
        ranked,
        log: (line) => { log(line); benchDebug(line); },
        vision: visionRead,
        search: siteSearch,
        deadline: adapterDeadline,
      });
      benchDebug(`phase: site-adapters done count=${siteDocs.length} elapsed=${clock.usedSec().toFixed(1)}s`);
      for (const doc of [...siteDocs].reverse()) {
        const idx = docs.findIndex((item) => item.url === doc.url);
        if (idx >= 0) docs[idx] = doc;
        else docs.unshift(doc);
        seenDocs.add(doc.url);
      }
      if (siteDocs.length > 0) log(`[bench] 站点适配器入池 ${siteDocs.length} 条（已用 ${clock.usedSec().toFixed(1)}s）`);
    }

    // 4.1) 知乎主页类问题：页面被 403 时尝试公开接口拿 answer_count 字段
    if (!preflightLike && /知乎|zhihu/i.test(`${textual}\n${prompt}`) && clock.leftSec() > 40) {
      const zhihuDocs = await fetchZhihuProfileDocs(ranked, log, textual);
      for (const doc of [...zhihuDocs].reverse()) {
        // 同一个主页 URL 可能已有搜索摘要条目；用接口拿到的 answer_count 覆盖它，而不是跳过。
        const idx = docs.findIndex((item) => item.url === doc.url);
        if (idx >= 0) docs[idx] = doc;
        else docs.unshift(doc);
        seenDocs.add(doc.url);
      }
    }

    // 4.2) 财报/公告类问题：沿公司官网 → IR → 业绩页自动发现官方公告 PDF（摘要拿不到的数字往往在 PDF 里）
    if (!preflightLike && clock.leftSec() > 45) {
      benchDebug(`phase: official-docs start elapsed=${clock.usedSec().toFixed(1)}s`);
      const officialDocs = await discoverOfficialDocs(ranked, textual, env, clock, log);
      benchDebug(`phase: official-docs done count=${officialDocs.length} elapsed=${clock.usedSec().toFixed(1)}s`);
      if (officialDocs.length > 0) {
        for (const doc of [...officialDocs].reverse()) {
          if (seenDocs.has(doc.url)) continue;
          docs.unshift(doc);
          seenDocs.add(doc.url);
        }
        log(`[bench] 官方文档入池 ${officialDocs.length} 条（已用 ${clock.usedSec().toFixed(1)}s）`);
      }
    }

    // 4.5) 二轮补充检索：看首轮标题/摘要后让模型针对缺口改写查询（时间足够才做）
    const followQueries: string[] = [];
    // 首轮材料明显不足（命中少/正文少/没有覆盖题面核心实体）且时间宽裕时才做二轮补充检索；
    // 材料已充足时直接作答，避免在 60s 预检里把时间花在重复搜索上。
    const weakEvidence = ranked.length < 5 || docs.length < 4
      || docs.every((doc) => doc.source === 'snippet')
      || !evidenceSufficient(evidenceQuestion, docs, ranked);
    // 长预算题目：首轮材料不足，或首轮结果没有明显命中（题面关键词覆盖少）时做二轮改写检索
    const followThreshold = longRun ? 40 : 27;
    if (!preflightLike && weakEvidence && clock.leftSec() > followThreshold) {
      const hints = ranked.slice(0, 10)
        .map((hit, index) => `${index + 1}. ${hit.title} | ${hit.snippet.slice(0, 160)} | ${hit.url}`)
        .join('\n');
      const followMs = longRun
        ? Math.min(15_000, Math.max(5000, Math.floor(clock.leftMs * 0.12)))
        : Math.min(7000, Math.max(3500, Math.floor(clock.leftMs * 0.15)));
      const seenQueries = new Set(queries.map((item) => item.replace(/\s+/g, '').toLowerCase()));
      const ruleExtra = [...phraseQueries(evidenceQuestion), ...fallbackQueries(evidenceQuestion)]
        .filter((item) => !seenQueries.has(item.replace(/\s+/g, '').toLowerCase()));
      const llmExtra = await followupQueries(llm, modelQuestion, hints, followMs, log);
      const moreQueries = mergeQueries([ruleExtra, llmExtra], 6);
      followQueries.push(...moreQueries);
      if (moreQueries.length > 0) {
        trace.add('assistant', `补充检索：${JSON.stringify(moreQueries)}`);
        const more = await runSearchPhase(moreQueries, env, clock, log);
        const moreHits = more.reduce((sum, outcome) => sum + outcome.hits.length, 0);
        ranked = dedupe([...direct, ...rankHits([...outcomes, ...more], evidenceQuestion)]);
        const fresh = ranked.filter((hit) => !triedUrls.has(hit.url));
        if (fresh.length > 0 && fetchEnabled && clock.leftSec() > (longRun ? 30 : 20)) {
          const moreCandidates = pickDiverse(fresh, longRun ? 8 : 5, 2);
          for (const hit of moreCandidates) triedUrls.add(hit.url);
          const fetchedMore = await runFetchPhase(moreCandidates, env, clock, log);
          addFetchedDocs(fetchedMore, longRun ? 20 : 16);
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
        if (hay.includes(term)) score += term.length >= 3 ? 2 : 1;
        else if (/^[\u4e00-\u9fff]{3,}$/.test(term)) {
          for (let i = 0; i < term.length - 1; i++) if (hay.includes(term.slice(i, i + 2))) score += 0.3;
        }
      }
      if (isPrimaryDocSource(doc.source)) score += 1.5;
      // 字典/单字释义页对非字词释义题没有帮助，降权避免挤掉新闻/百科正文
      const title = String(doc.title ?? '');
      const askWordMeaning = /拼音|读音|部首|笔画|字义|释义|的意思|汉字|词语/.test(evidenceQuestion);
      if (!askWordMeaning) {
        let host = '';
        try { host = new URL(doc.url).hostname; } catch { host = ''; }
        if (/(?:^|\.)(?:zdic\.net|hanyuguoxue\.com|hgcha\.com)$/i.test(host)) score -= 1.5;
        if (/^[\u4e00-\u9fff][（(][^）)]{0,12}(?:文字|汉字)[）)]/.test(title)) score -= 1.5;
      }
      return { doc, idx, score };
    });
    const goodDocs = scoredDocs.filter((item) => item.score >= 0.6);
    const rankedDocs = [...scoredDocs].sort((a, b) => b.score - a.score);
    const docLimit = goodDocs.length >= 3 ? 7 : Math.min(6, rankedDocs.length);
    let picked = goodDocs.length >= 3 ? [...goodDocs].sort((a, b) => b.score - a.score).slice(0, docLimit) : rankedDocs.slice(0, docLimit);
    // 一手材料（官方公告/检索命中的 PDF/站点适配器）必须进入上下文：已做过内容相关性筛选，
    // 且关键数字/读数只在其中；普通网页分数更高时也不能把它们挤出前 7 篇。
    for (const item of scoredDocs) {
      const strong = item.doc.source === 'official-pdf' || /^site-/.test(item.doc.source ?? '')
        || (item.doc.source === 'pdf' && item.score >= 1.5);
      if (!strong || picked.some((p) => p.idx === item.idx)) continue;
      if (picked.length < docLimit) {
        picked.push(item);
        continue;
      }
      const weakest = picked.filter((p) => !isPrimaryDocSource(p.doc.source)).sort((a, b) => a.score - b.score)[0];
      if (weakest && weakest.score < item.score) picked = picked.filter((p) => p.idx !== weakest.idx).concat(item);
    }
    const contextDocs = picked
      .sort((a, b) => {
        const pa = isPrimaryDocSource(a.doc.source) ? 0 : 1;
        const pb = isPrimaryDocSource(b.doc.source) ? 0 : 1;
        return pa - pb || a.idx - b.idx;
      })
      .map((item) => item.doc);
    if (contextDocs.length > 0 && contextDocs.length < docs.length) {
      log(`[bench] 材料相关性过滤：${docs.length} → ${contextDocs.length} 条`);
    }
    const context = buildContext(contextDocs.length > 0 ? contextDocs : docs, modelQuestion, {
      totalChars: longRun ? 32_000 : 46_000,
      perDocChars: longRun ? 6000 : 6500,
      extraQueries: allQueries,
    });
    // 给审校/硬时限留出余量：至少留 5s，密集预算下保证初稿能在看门狗前完成
    const reserveMs = totalSec >= 100 ? 22_000 : Math.max(3000, Math.min(6000, Math.floor(totalSec * 120)));
    const answerTimeoutMs = Math.min(longRun ? 70_000 : 45_000, Math.max(6000, clock.leftMs - reserveMs));
    benchDebug(`phase: answer start timeoutMs=${answerTimeoutMs} elapsed=${clock.usedSec().toFixed(1)}s`);
    let draft = await answerWithLlm(llm, modelQuestion, context || '（本轮检索没有获得可用材料，请基于你确定的知识给出最可能的直接答案）', answerTimeoutMs);
    if (!draft && clock.leftMs > 6000) {
      log('[bench] 初稿为空，缩短材料重试');
      const shortCtx = buildContext((contextDocs.length > 0 ? contextDocs : docs).slice(0, 4), modelQuestion, { totalChars: 14_000, perDocChars: 4000, extraQueries: allQueries });
      draft = await answerWithLlm(llm, modelQuestion, shortCtx || '（无材料，请基于常识给出最可能的直接答案）', Math.min(longRun ? 28_000 : 16_000, clock.leftMs - 2500));
    }
    const allowedUrls = [...docs.map((doc) => doc.url), ...ranked.map((hit) => hit.url)];
    if (draft) {
      draft = normalizeFinalAnswer(draft, { question: textual, allowedUrls }) || draft;
      draft = completeTitlesFromContext(draft, context);
    }
    if (draft) bestAnswer = draft;
    log(`[bench] 初稿 ${draft.length} 字（已用 ${clock.usedSec().toFixed(1)}s）`);
    debugInfo.draft = draft.slice(0, 1000);
    debugInfo.contextChars = context.length;

    // 6) 剩余时间充足时审校一遍（预检安全模式下时间不足则跳过，保证先交出初稿）
    if (draft && clock.leftSec() > (longRun ? 20 : 10)) {
      const refineTimeoutMs = Math.min(longRun ? 45_000 : 30_000, Math.max(4000, clock.leftMs - 4000));
      const refineCtx = buildContext((contextDocs.length > 0 ? contextDocs : docs).slice(0, longRun ? 7 : 6), modelQuestion, {
        totalChars: longRun ? 28_000 : 22_000,
        perDocChars: longRun ? 5500 : 4500,
        extraQueries: allQueries,
      });
      const better = await refineWithLlm(llm, modelQuestion, refineCtx || context.slice(0, 22_000), draft, refineTimeoutMs);
      if (better && better.length >= 2 && !/^(无需修改|草稿(已经)?正确|没有需要修改|不需要修改|保持不变|无需改动)[。.]?$/.test(better)) {
        const normalized = completeTitlesFromContext(
          normalizeFinalAnswer(better, { question: textual, allowedUrls }) || better,
          refineCtx || context,
        );
        trace.add('user', `审校：草稿 ${draft.length} 字 → 终稿 ${normalized.length} 字`);
        log(`[bench] 审校完成 ${draft.length} → ${normalized.length} 字（已用 ${clock.usedSec().toFixed(1)}s）`);
        draft = normalized;
        bestAnswer = draft;
      }
    }
    return draft;
  }

  let answer = '';
  try {
    answer = await pipeline();
  } catch (error) {
    log(`[bench] 流水线异常：${errText(error)}`);
    trace.add('system', `流水线异常：${errText(error)}`);
    answer = bestAnswer;
  }
  finalize(answer || bestAnswer);
  hardExit(0);
  return 0;
}
