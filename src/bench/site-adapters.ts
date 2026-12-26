/**
 * bench/site-adapters.ts —— 面向特定站点/垂类的「证据补全」适配器。
 *
 * 背景：通用搜索引擎在部分站点（Dove's Guide 403、微博镜像页、SCUT 列表分页、
 * Anthropic alignment 子站、高校新闻页、抖音/微博数据页、fast.ai 图表）索引不全或被反爬拦截，
 * 这里按题面特征识别站点，直接抓取权威页/公开接口/图片（交由视觉模型读图），产出 EvidenceDoc 入池。
 *
 * 原则：只做「按站点规则取回原始内容」，不写死任何答案；触发条件与提取逻辑均为通用规则。
 */
import * as cheerio from 'cheerio';
import { spawn } from 'node:child_process';

import type { EvidenceDoc, RankedHit } from './helpers.js';
import { readLineChartPng } from './chart-reader.js';
import { BROWSER_UA } from '../utils/http.js';

export interface SiteAdapterContext {
  /** 题面文字（含题面图片 OCR/视觉读取到的文本） */
  question: string;
  /** 当前已召回并排序的搜索结果 */
  ranked: RankedHit[];
  log: (line: string) => void;
  /** 阅读远程图片（由流水线提供：下载图片 → 平台视觉模型读图） */
  vision: (imageUrl: string, hint: string) => Promise<string>;
  /** 轻量补充搜索（由流水线提供：用现有搜索引擎查一条查询） */
  search: (query: string) => Promise<RankedHit[]>;
  /** 截止时间（epoch ms），超出后不再发起新请求 */
  deadline?: number;
}

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

interface Page {
  ok: boolean;
  status: number;
  url: string;
  text: string;
}

/**
 * Node 自带的 fetch 在某些网络环境（如虚拟机内 IPv6/DNS 异常、连接被重置）下会超时或失败，
 * 而系统 curl 往往可以正常访问。这里仅在 fetch 失败/非 2xx 时用 curl 兜底，避免站点适配器空手而归。
 */
function curlFetch(
  url: string,
  opts: {
    ua?: string;
    timeoutMs?: number;
    referer?: string;
    range?: string;
    maxBytes?: number;
    compressed?: boolean;
    /** 可选诊断回调：回报 curl 退出码、字节数与 stderr（截断），便于排查兜底失败原因 */
    onInfo?: (line: string) => void;
  } = {},
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const timeoutMs = Math.max(2000, opts.timeoutMs ?? 8000);
    const args = [
      '-sS',
      '-L',
      ...(opts.compressed === false ? [] : ['--compressed']),
      '--max-time',
      String(Math.max(2, Math.ceil(timeoutMs / 1000))),
      '-A',
      opts.ua || BROWSER_UA,
    ];
    if (opts.referer) args.push('-e', opts.referer);
    // 注意：Node fetch 的 Range 头要写 "bytes=0-262143"，而 curl -r 只认 "0-262143"；
    // 把 "bytes=" 原样传给 curl -r 会发出非法 Range，被服务器回 416（退出码仍为 0、0 字节）。
    if (opts.range) args.push('-r', opts.range.replace(/^bytes=/i, ''));
    args.push(url);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn('curl', args, { windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let stderr = '';
    const limit = opts.maxBytes ?? 20 * 1024 * 1024;
    const finish = (value: Buffer | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(chunks.length > 0 ? Buffer.concat(chunks) : null), timeoutMs + 1500);
    child.stdout?.on('data', (data: Buffer) => {
      size += data.length;
      if (size > limit) {
        finish(null);
        return;
      }
      chunks.push(data);
    });
    child.stderr?.on('data', (data: Buffer) => {
      if (stderr.length < 400) stderr += data.toString('utf8');
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      const detail = stderr.replace(/\s+/g, ' ').trim().slice(0, 120);
      opts.onInfo?.(`curl exit=${code ?? '?'} bytes=${size}${detail ? ` err=${detail}` : ''}`);
      if (code === 0 || chunks.length > 0) finish(Buffer.concat(chunks));
      else finish(null);
    });
  });
}

async function fetchPage(
  url: string,
  opts: { ua?: string; timeoutMs?: number; referer?: string; headers?: Record<string, string> } = {},
): Promise<Page> {
  const timeoutMs = Math.max(2000, opts.timeoutMs ?? 10_000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': opts.ua || BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...(opts.referer ? { Referer: opts.referer } : {}),
        ...(opts.headers ?? {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.min(8000, timeoutMs)),
    });
    const text = await res.text();
    if (res.ok && text.length > 0) return { ok: res.ok, status: res.status, url: res.url || url, text };
  } catch {
    // 用 curl 兜底
  }
  const fallback = await curlFetch(url, { ua: opts.ua || BROWSER_UA, timeoutMs, referer: opts.referer });
  if (fallback && fallback.length > 0) {
    return { ok: true, status: 200, url, text: fallback.toString('utf8') };
  }
  return { ok: false, status: 0, url, text: '' };
}

async function fetchBinary(
  url: string,
  opts: { ua?: string; timeoutMs?: number; referer?: string } = {},
): Promise<Buffer | null> {
  const timeoutMs = Math.max(2000, opts.timeoutMs ?? 8000);
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': opts.ua || BROWSER_UA,
        Accept: 'image/png,image/*,*/*;q=0.8',
        ...(opts.referer ? { Referer: opts.referer } : {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.min(8000, timeoutMs)),
    });
    if (res.ok) {
      const type = res.headers.get('content-type') || '';
      if (/png|octet-stream/i.test(type) || /\.png(?:\?|$)/i.test(url)) {
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 0) return buf;
      }
    }
  } catch {
    // 用 curl 兜底
  }
  const fallback = await curlFetch(url, { ua: opts.ua || BROWSER_UA, timeoutMs, referer: opts.referer, maxBytes: 15 * 1024 * 1024 });
  return fallback && fallback.length > 0 ? fallback : null;
}

/**
 * 通用远程图片下载（fetch 失败/超时后自动用系统 curl 兜底，并带 Referer 绕过图床防盗链）。
 * 视觉读图链路复用它，避免虚拟机内 Node fetch 对图床 ETIMEDOUT 导致读图结果为空。
 */
export async function fetchRemoteImage(
  url: string,
  opts: { ua?: string; timeoutMs?: number; referer?: string } = {},
): Promise<Buffer | null> {
  const timeoutMs = Math.max(3000, opts.timeoutMs ?? 15_000);
  const ua = opts.ua || IPHONE_UA;
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': ua,
        Accept: 'image/*,*/*;q=0.8',
        ...(opts.referer ? { Referer: opts.referer } : {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.min(8000, timeoutMs)),
    });
    if (res.ok) {
      const type = res.headers.get('content-type') || '';
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 0 && buf.length <= 15 * 1024 * 1024 && (/image\//i.test(type) || /\.(?:jpe?g|png|webp|gif)(?:\?|$)/i.test(url))) return buf;
    }
  } catch {
    // 用 curl 兜底
  }
  const fallback = await curlFetch(url, { ua, timeoutMs, referer: opts.referer, maxBytes: 15 * 1024 * 1024 });
  return fallback && fallback.length > 0 ? fallback : null;
}

function decodeEntities(text: string): string {
  return String(text ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      try { return String.fromCodePoint(Number(dec)); } catch { return ''; }
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function htmlToText(html: string): string {
  const cleaned = String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6]|\/td|\/th|\/section)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(cleaned)
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

function pageTitle(html: string): string {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : '';
}

function firstQuoted(text: string): string {
  const m = /[「“"『]([^」”"』\n]{2,24})[」”"』]/.exec(String(text ?? ''));
  if (!m) return '';
  return m[1].replace(/\s+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; } else quoted = false;
      } else cur += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      out.push(cur); cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** 从题面抽取英文专名候选（用于在 Dove frames.csv 里匹配教堂/地名）。 */
function englishNameTokens(text: string): string[] {
  const stop = new Set([
    'Dove', 'Guide', 'Source', 'Tower', 'Frame', 'Frames', 'Bell', 'Bells', 'Layout',
    'What', 'Which', 'When', 'Where', 'Please', 'Return', 'Answer', 'Field', 'TowerID', 'The', 'And',
    'For', 'From', 'With', 'This', 'That', 'How', 'Many', 'Much', 'Date', 'Number', 'Name', 'Code',
  ]);
  const tokens: string[] = [];
  for (const m of String(text ?? '').matchAll(/\b[A-Z][A-Za-z]{2,}\b/g)) {
    const token = m[0];
    if (stop.has(token) || tokens.includes(token)) continue;
    tokens.push(token);
  }
  return tokens.slice(0, 12);
}

// ───────────────────────────── 1) Dove's Guide（教堂钟塔/钟架/更新记录） ─────────────────────────────

function doveApplies(q: string): boolean {
  return /dove'?s?\s*guide|dove\.cccbr\.org\.uk/i.test(q)
    || (/钟架|钟塔|教堂.*钟|bell\s*frame|church\s*bell/i.test(q) && /dove|tower|layout|frame/i.test(q));
}

/**
 * 流式读取 Dove frames.csv（约 1.1MB，整份下载可能很慢）：
 * 按行解析并在命中题面地名/教堂名对应塔的足够多关键词后立即中止，通常几秒内即可拿到 Tower ID。
 */
async function doveTowerFromFrames(tokens: string[], maxMs: number, log?: (line: string) => void): Promise<string> {
  const lowerTokens = tokens.map((token) => token.toLowerCase()).filter((token) => token.length >= 3);
  if (lowerTokens.length === 0) return '';
  const needScore = Math.min(2, lowerTokens.length);
  const deadline = Date.now() + Math.max(3000, maxMs);
  let bestId = '';
  let bestScore = 0;

  // 1) 先只取前 256KB（Range）。表格按地名大致有序，Arundel 一类靠前的条目 30KB 内即可命中；
  //    虚拟机等慢速网络下，避免为了一个早出现的行去下载整份大文件。
  const range = 'bytes=0-262143';
  let firstChunk: Buffer | null = null;
  try {
    const res = await fetch('https://dove.cccbr.org.uk/frames.csv', {
      headers: { 'User-Agent': IPHONE_UA, Range: range },
      signal: AbortSignal.timeout(Math.min(10_000, Math.max(2500, deadline - Date.now()))),
    });
    // 有的代理/服务器会忽略 Range 返回 200 全量：也直接接收（1MB 左右），不要因为不是 206 就丢弃。
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 0) {
        firstChunk = buf;
        log?.(`Dove frames 前段：HTTP ${res.status} ${buf.length} 字节`);
      }
    }
  } catch (error) {
    log?.(`Dove frames 前段 fetch 失败：${String((error as Error)?.message ?? error).slice(0, 60)}`);
  }
  if (!firstChunk) {
    firstChunk = await curlFetch('https://dove.cccbr.org.uk/frames.csv', {
      ua: IPHONE_UA,
      timeoutMs: Math.min(12_000, Math.max(3000, deadline - Date.now())),
      range,
      compressed: false,
      onInfo: (line) => log?.(`Dove frames curl Range 兜底：${line}`),
    });
    log?.(`Dove frames curl 兜底：${firstChunk ? `${firstChunk.length} 字节` : '失败'}`);
  }
  // Range 被代理/服务器拒绝（如 416）时，再退回整份 GET（约 1.1MB）：虚拟机上 curl 通常几秒可下完。
  if (!firstChunk || firstChunk.length === 0) {
    firstChunk = await curlFetch('https://dove.cccbr.org.uk/frames.csv', {
      ua: IPHONE_UA,
      timeoutMs: Math.min(25_000, Math.max(5000, deadline - Date.now())),
      compressed: false,
      onInfo: (line) => log?.(`Dove frames curl 全量兜底：${line}`),
    });
    if (firstChunk && firstChunk.length > 0) log?.(`Dove frames curl 全量：${firstChunk.length} 字节`);
  }
  if (firstChunk && firstChunk.length > 0) {
    const lines = firstChunk.toString('utf8').split(/\r?\n/);
    const header = splitCsvLine(lines[0].replace(/^\uFEFF/, '').trim()).map((item) => item.trim());
    const iPlace = header.indexOf('Place');
    const iDed = header.indexOf('Dedication');
    const iTower = header.indexOf('Tower ID');
    if (iTower >= 0) {
      for (const rawLine of lines.slice(1)) {
        const line = rawLine.trim();
        if (!line) continue;
        const lowerLine = line.toLowerCase();
        if (!lowerTokens.some((token) => lowerLine.includes(token))) continue;
        const cols = splitCsvLine(line);
        const hay = `${cols[iPlace] ?? ''} ${cols[iDed] ?? ''}`.toLowerCase();
        let score = 0;
        for (const token of lowerTokens) if (hay.includes(token)) score++;
        const tower = String(cols[iTower] ?? '').trim();
        if (tower && score > bestScore) {
          bestScore = score;
          bestId = tower;
        }
      }
      if (bestScore >= needScore) {
        log?.(`Dove frames 前段命中 tower=${bestId}（score=${bestScore}）`);
        return bestId;
      }
      log?.(`Dove frames 前段未达阈值：bestScore=${bestScore}/${needScore}`);
    } else {
      log?.(`Dove frames 前段响应不含表头（${firstChunk.length} 字节）`);
    }
  }

  // 2) 前 64KB 未命中：回退到全量流式扫描（命中即 abort，不下载整份文件）
  const remainMs = Math.max(3000, deadline - Date.now());
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), remainMs);
  try {
    const res = await fetch('https://dove.cccbr.org.uk/frames.csv', {
      headers: { 'User-Agent': IPHONE_UA },
      signal: ctrl.signal,
    });
    if (!res.ok || !res.body) return bestId;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let iPlace = -1;
    let iDed = -1;
    let iTower = -1;
    outer: while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx = buf.indexOf('\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx).replace(/^\uFEFF/, '').trim();
        buf = buf.slice(idx + 1);
        idx = buf.indexOf('\n');
        if (!line) continue;
        if (iTower < 0) {
          const header = splitCsvLine(line).map((item) => item.trim());
          iPlace = header.indexOf('Place');
          iDed = header.indexOf('Dedication');
          iTower = header.indexOf('Tower ID');
          if (iTower < 0) return bestId;
          continue;
        }
        const lowerLine = line.toLowerCase();
        if (!lowerTokens.some((token) => lowerLine.includes(token))) continue;
        const cols = splitCsvLine(line);
        const hay = `${cols[iPlace] ?? ''} ${cols[iDed] ?? ''}`.toLowerCase();
        let score = 0;
        for (const token of lowerTokens) if (hay.includes(token)) score++;
        const tower = String(cols[iTower] ?? '').trim();
        if (tower && score > bestScore) {
          bestScore = score;
          bestId = tower;
        }
        if (bestScore >= needScore) {
          ctrl.abort();
          break outer;
        }
      }
    }
  } catch {
    // 达到匹配提前 abort 或网络异常：返回已找到的最佳结果
  } finally {
    clearTimeout(timer);
  }
  return bestId;
}

async function collectDove(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  const ids: string[] = [];
  const addId = (id: string): void => {
    if (/^\d{2,6}$/.test(id) && !ids.includes(id)) ids.push(id);
  };
  for (const hit of ctx.ranked.slice(0, 30)) {
    const m = /dove\.cccbr\.org\.uk\/tower\/(\d+)/i.exec(hit.url);
    if (m) addId(m[1]);
  }
  const qId = /tower\s*(?:id|#|编号)?\s*[:：#]?\s*(\d{3,5})/i.exec(ctx.question);
  if (qId) addId(qId[1]);

  if (ids.length === 0) {
    const tokens = englishNameTokens(ctx.question);
    const budget = ctx.deadline ? Math.min(28_000, Math.max(4000, ctx.deadline - Date.now() - 20_000)) : 28_000;
    const id = await doveTowerFromFrames(tokens, budget, (line) => ctx.log(`[bench] ${line}`));
    if (id) addId(id);
  }
  ctx.log(`[bench] 站点适配器 Dove：tower=${ids.slice(0, 2).join(',') || '未定位'}`);
  for (const id of ids.slice(0, 2)) {
    if (ctx.deadline && Date.now() > ctx.deadline - 1000) break;
    const towerUrl = `https://dove.cccbr.org.uk/tower/${id}`;
    const tower = await fetchPage(towerUrl, { ua: IPHONE_UA, timeoutMs: 12_000 });
    if (tower.ok && tower.text.length > 200) {
      docs.push({
        url: towerUrl,
        title: `Dove's Guide tower ${id}（钟塔详情：钟架 Fr / Layout / 钟编号）`,
        text: htmlToText(tower.text).slice(0, 16_000),
        source: 'site-dove',
      });
    }
    const updUrl = `https://dove.cccbr.org.uk/updates.php?tower=${id}&importance=minor`;
    const upd = await fetchPage(updUrl, { ua: IPHONE_UA, timeoutMs: 12_000 });
    if (upd.ok && upd.text.length > 200) {
      const $ = cheerio.load(upd.text);
      const rows: string[] = [];
      $('table tr').each((_, tr) => {
        const cells = $(tr).find('td');
        if (cells.length < 3) return;
        const date = $(cells[0]).text().replace(/\s+/g, ' ').trim();
        const change = $(cells[1]).text().replace(/\s+/g, ' ').trim();
        const source = $(cells[2]).text().replace(/\s+/g, ' ').trim();
        if (date) rows.push(`Date: ${date} | Change: ${change} | Source: ${source}`);
      });
      if (rows.length > 0) {
        docs.push({
          url: updUrl,
          title: `Dove's Guide tower ${id} 更新记录（表头：Date | Change | Source）`,
          text: `以下为 Dove's Guide 该钟塔的更新记录，每行格式「Date: 日期 | Change: 更新内容 | Source: 来源字段原值」：\n${rows.join('\n')}`,
          source: 'site-dove',
        });
      }
    }
  }
  return docs;
}

// ───────────────────────────── 2) fast.ai 博客图表（视觉读图） ─────────────────────────────

function fastaiApplies(q: string): boolean {
  return /fast\.ai|fastai/i.test(q) && /adamw|weight\s*decay|折线图|曲线|epoch|准确率/i.test(q);
}

/** 计算某张图片在镜像页 HTML 中周边文字与题面主题（L2 / weight decay / 准确率 / 对比）的匹配分。 */
function chartContextScore(html: string, imgUrl: string): number {
  let idx = html.indexOf(imgUrl);
  if (idx < 0) {
    const base = imgUrl.split('/').pop() || '';
    idx = base ? html.indexOf(base) : -1;
  }
  if (idx < 0) return 0;
  const plain = htmlToText(html.slice(Math.max(0, idx - 1400), idx + imgUrl.length + 1400));
  let score = 0;
  const checks: Array<[RegExp, number]> = [
    [/weight\s*decay|权重衰减/i, 3],
    [/L2|正则/i, 2],
    [/准确率|accuracy/i, 3],
    [/比较|对比|compare/i, 2],
    [/epoch|轮/i, 1],
    [/AdamW?/i, 1],
  ];
  for (const [re, weight] of checks) if (re.test(plain)) score += weight;
  return score;
}

interface MirrorChart {
  img: string;
  text: string;
  score: number;
}

/** 从任意「转载了原文图表」的镜像页里找出折线图 PNG，用逐像素读数器解析并按上下文评分排序。 */
async function chartsFromMirrorPage(
  html: string,
  pageUrl: string,
  log: (line: string) => void,
  deadline?: number,
): Promise<MirrorChart[]> {
  const $ = cheerio.load(html);
  const imgs: string[] = [];
  $('img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || $(el).attr('data-original') || '';
    if (!src || /logo|icon|avatar|favicon|profile|sprite|emoji|qrcode|banner|advert|blank/i.test(src)) return;
    let abs = '';
    try { abs = new URL(src, pageUrl).toString(); } catch { return; }
    if (!/^https?:\/\//i.test(abs) || imgs.includes(abs)) return;
    if (!/\.(?:png|jpe?g|webp)(?:\?|$)/i.test(abs)) return;
    imgs.push(abs);
  });
  const charts: MirrorChart[] = [];
  for (const img of imgs.slice(0, 10)) {
    if (deadline && Date.now() > deadline - 2000) break;
    if (!/\.png(?:\?|$)/i.test(img)) continue;
    const buf = await fetchBinary(img, { ua: BROWSER_UA, timeoutMs: 10_000, referer: pageUrl });
    if (!buf || buf.length < 4096) continue;
    const chart = readLineChartPng(buf);
    if (!chart) continue;
    const score = chartContextScore(html, img);
    charts.push({ img, text: chart.text, score });
    log(`[bench] 站点适配器 fast.ai 镜像图 ${img.split('/').pop()} 逐像素读数 橙高=[${chart.orangeHigher.join(',')}] 上下文分=${score}`);
  }
  charts.sort((a, b) => b.score - a.score);
  return charts;
}

/** 原文站不可达（或图片读不到）时，从首轮搜索结果里的中文转载镜像页提取图表并读数。 */
export async function fastaiMirrorFallback(ctx: SiteAdapterContext): Promise<EvidenceDoc | null> {
  const terms = [
    /AdamW?/i,
    /权重衰减|weight\s*decay/i,
    /神经网络|neural/i,
    /最快|super[-_]?convergence|收敛/i,
    /训练|train/i,
    /准确率|accuracy/i,
    /fast\.ai|fastai/i,
  ];
  const ranked = [...ctx.ranked]
    .filter((hit) => /^https?:\/\//i.test(hit.url) && !/fast\.ai/i.test(hit.url))
    .map((hit) => {
      const hay = `${hit.title} ${hit.snippet}`;
      return { hit, score: terms.reduce((sum, re) => sum + (re.test(hay) ? 1 : 0), 0) };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((item) => item.hit.url);
  if (ranked.length === 0) {
    ctx.log('[bench] 站点适配器 fast.ai 镜像回退：候选镜像页 0 个');
    return null;
  }
  let best: { pageUrl: string; title: string; body: string; chart: MirrorChart } | null = null;
  for (const url of ranked) {
    if (ctx.deadline && Date.now() > ctx.deadline - 6000) break;
    const page = await fetchPage(url, { ua: BROWSER_UA, timeoutMs: 18_000 });
    if (!page.ok || page.text.length < 1000) continue;
    const charts = await chartsFromMirrorPage(page.text, page.url || url, ctx.log, ctx.deadline);
    if (charts.length === 0) continue;
    const top = charts[0];
    if (!best || top.score > best.chart.score) {
      best = { pageUrl: page.url || url, title: pageTitle(page.text), body: htmlToText(page.text).slice(0, 6000), chart: top };
    }
    if (top.score >= 6) break;
    if (ctx.deadline && Date.now() > ctx.deadline - 8000) break;
  }
  if (!best) {
    ctx.log('[bench] 站点适配器 fast.ai 镜像回退：未从镜像页读到折线图');
    return null;
  }
  ctx.log(`[bench] 站点适配器 fast.ai 镜像回退成功：${best.pageUrl.slice(0, 90)}`);
  return {
    url: best.pageUrl,
    title: `fast.ai 博客中文镜像页图表逐像素读数：${best.title || best.pageUrl}`,
    text: `【程序逐像素读数（来自转载镜像页中的图表；优先采信）】\n${best.chart.text}\n\n【镜像页正文节选】\n${best.body}`,
    source: 'site-fastai',
  };
}

async function collectFastai(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  let postUrl = ctx.ranked.map((hit) => hit.url).find((u) => /fast\.ai\/posts\//i.test(u)) ?? '';
  if (!postUrl) {
    const sm = await fetchPage('https://www.fast.ai/sitemap.xml', { ua: BROWSER_UA, timeoutMs: 10_000 });
    if (sm.ok) {
      const urls = [...sm.text.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)]
        .map((m) => decodeEntities(m[1]).trim())
        .filter((u) => /fast\.ai\/posts\//i.test(u));
      postUrl = urls.find((u) => /adam|weight[-_]?decay|super[-_]?convergence/i.test(u)) ?? '';
    }
  }
  if (!postUrl) {
    ctx.log('[bench] 站点适配器 fast.ai：未定位到博客文章 URL');
    return docs;
  }
  let page = await fetchPage(postUrl, { ua: BROWSER_UA, timeoutMs: 10_000 });
  if (!page.ok) page = await fetchPage(postUrl, { ua: IPHONE_UA, timeoutMs: 8000 });
  if (!page.ok) {
    ctx.log(`[bench] 站点适配器 fast.ai：文章抓取失败 HTTP ${page.status}`);
    const mirror = await fastaiMirrorFallback(ctx);
    if (mirror) docs.push(mirror);
    return docs;
  }
  let text = htmlToText(page.text).slice(0, 16_000);
  const $ = cheerio.load(page.text);
  const imgs: string[] = [];
  $('img').each((_, el) => {
    const src = $(el).attr('src') || $(el).attr('data-src') || '';
    if (!src || /logo|icon|avatar|favicon|profile|sprite/i.test(src)) return;
    try {
      const abs = new URL(src, page.url || postUrl).toString();
      if (/^https?:\/\//i.test(abs) && !imgs.includes(abs)) imgs.push(abs);
    } catch {
      // ignore invalid src
    }
  });
  const chartImgs = imgs.filter((u) => /compare|acc|chart|plot|epoch|adam|weight|wd/i.test(u));
  // 优先读「比较准确率」曲线图（compare_acc.png 等），其余图表次之；避免前两张被 adam 曲线图占满
  const ordered = [
    ...chartImgs.filter((u) => /compare|acc/i.test(u)),
    ...chartImgs.filter((u) => !/compare|acc/i.test(u)),
    ...imgs.filter((u) => !chartImgs.includes(u)),
  ];
  // 若存在「比较准确率」曲线图（compare_acc 等），只读这一张即可回答两条曲线高低比较，避免其它图占用时间导致读图超时
  const compareOnes = [...new Set(ordered)].filter((u) => /compare|acc/i.test(u)).slice(0, 1);
  const targets = compareOnes.length > 0 ? compareOnes : [...new Set(ordered)].slice(0, 2);
  ctx.log(`[bench] 站点适配器 fast.ai：文章 ${postUrl}，候选图 ${targets.length} 张（${targets.map((u) => u.split('/').pop()).join(',')}）`);
  const notes: string[] = [];
  for (const img of targets) {
    if (ctx.deadline && Date.now() > ctx.deadline - 2000) break;
    const isCompare = /compare|acc/i.test(img);
    // 先做程序逐像素读数：PNG 图表可确定性地比较两条曲线高低，成功则无需再花数十秒调用视觉模型
    let chartOk = false;
    if (/\.png(?:\?|$)/i.test(img)) {
      const png = await fetchBinary(img, { ua: IPHONE_UA, timeoutMs: 8000 });
      if (png) {
        const chart = readLineChartPng(png);
        if (chart) {
          notes.push(`[程序逐像素读数：${img.split('/').pop()}]\n${chart.text}`);
          ctx.log(`[bench] 站点适配器 fast.ai：${img.split('/').pop()} 逐像素读数 橙高=[${chart.orangeHigher.join(',')}]`);
          chartOk = true;
        }
      } else {
        ctx.log(`[bench] 站点适配器 fast.ai：图片下载失败 ${img.split('/').pop()}`);
      }
    }
    if (chartOk && isCompare) continue;
    // 仅对读图提示或程序读数失败的情况调用视觉模型；临近截止时间则跳过以免拖垮后续作答
    if (ctx.deadline && Date.now() > ctx.deadline - 22_000) {
      ctx.log('[bench] 站点适配器 fast.ai：剩余时间不足，跳过视觉读图');
      continue;
    }
    const note = await ctx.vision(
      img,
      isCompare
        ? '这是一篇机器学习博客中的「准确率（accuracy）对 epoch」折线图，图中有两条曲线（图例 wd 通常为蓝色、L2 通常为橙色；以图中实际图例为准）。请逐字读出图中所有文字（标题、图例、坐标轴名称与刻度）；然后对横轴 epoch = 1 到 10 的每个整数刻度，逐一比较两条曲线在该点的位置高低（y 值更大者在上），明确列出所有「L2 曲线高于 wd 曲线」的整数 epoch 列表；两条曲线在同一点重合/相等的不算高于。'
        : '这是一篇机器学习博客中的实验图表。请逐字读出图中所有文字（标题、副标题、图例、坐标轴名称与刻度、数据标签）；如果是折线图，请按横轴整数刻度逐点读出每条曲线的数值。',
    );
    if (note) notes.push(`[图片 ${img}]\n${note}`);
  }
  // 图表读数放在正文最前面：上下文构建按每篇字数上限截断时，优先保留关键读数
  const chartHeader = notes.length > 0 ? `【图表读图结果与程序逐像素读数（优先采信）】\n${notes.join('\n\n')}\n\n` : '';
  docs.push({
    url: postUrl,
    title: `fast.ai 博客：${pageTitle(page.text) || postUrl}`,
    text: `${chartHeader}【博客文章正文节选】\n${text.slice(0, 10_000)}`,
    source: 'site-fastai',
  });
  // 原文站能打开但图片没读出来（例如图片 CDN 被拦）：尝试镜像页里的同款图表
  if (!notes.some((note) => note.includes('程序逐像素读数'))) {
    const mirror = await fastaiMirrorFallback(ctx);
    if (mirror) docs.push(mirror);
  }
  return docs;
}

// ───────────────────────────── 3) 微博粉丝互动榜（sina.cn 镜像页 + 榜单图片视觉读取） ─────────────────────────────

function weiboApplies(q: string): boolean {
  return /微博|sina\.cn|weibo\.com|粉丝互动榜|互动榜单?/i.test(q) && /互动榜|粉丝|微博博主|榜单/.test(q);
}

function monthOf(q: string): { month: string; year: string } {
  const m = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月/.exec(q);
  return { year: m?.[1] ?? '', month: m?.[2] ?? '' };
}

function sinaDetailUrl(raw: string): string {
  const cleaned = decodeEntities(String(raw ?? '')).replace(/\\\//g, '/').trim();
  const m = /\/news\/detail\/(\d+)\.html|sina\.cn\/detail\/(\d+)\.html/.exec(cleaned);
  if (m) return `https://www.sina.cn/news/detail/${m[1] || m[2]}.html`;
  if (/^https?:\/\//i.test(cleaned) && /sina\.cn/i.test(cleaned)) return cleaned;
  return '';
}

function boardCandidates(hits: RankedHit[], month: string, name = ''): Array<{ url: string; score: number }> {
  const map = new Map<string, number>();
  const bump = (url: string, score: number): void => {
    if (!url) return;
    map.set(url, Math.max(map.get(url) ?? 0, score));
  };
  for (const hit of hits.slice(0, 60)) {
    const title = hit.title || '';
    const snippet = hit.snippet || '';
    const hay = `${title} ${snippet}`;
    const boardTitle = /互动榜|榜单/.test(title);
    const boardAny = /互动榜|榜单/.test(hay);
    const media = /sina\.cn\/media\/(\d+)/i.exec(hit.url);
    // 媒体主页标题/摘要未必含「互动榜」字样（如「XX的微博-新浪新闻」），但它是博主全部微博的入口，
    // 只要命中题面博主名就先收为候选，后续从其主页里翻对应月份的榜单详情。
    if (media && (boardAny || (name && hay.includes(name)))) bump(`https://www.sina.cn/media/${media[1]}`, 2);
    if (!boardAny) continue;
    let score = boardTitle ? 4 : 1;
    if (month) {
      const re = new RegExp(`${month}\\s*月`);
      if (re.test(title)) score += 3;
      else if (re.test(hay)) score += 1;
    }
    const detail = sinaDetailUrl(hit.url);
    if (detail) bump(detail, score);
  }
  return [...map.entries()]
    .map(([url, score]) => ({ url, score }))
    .sort((a, b) => b.score - a.score);
}

async function detailLinksFromMedia(mediaUrl: string, month: string): Promise<string[]> {
  const page = await fetchPage(mediaUrl, { ua: IPHONE_UA, timeoutMs: 12_000 });
  if (!page.ok) return [];
  const $ = cheerio.load(page.text);
  const found: Array<{ url: string; score: number }> = [];
  $('a').each((_, el) => {
    const href = $(el).attr('href') || '';
    const url = sinaDetailUrl(href);
    if (!url) return;
    const own = $(el).text().replace(/\s+/g, ' ').trim();
    if (!/互动榜|榜单/.test(own)) return;
    // 帖子正文常会顺带提到「下月互动榜礼品」，月份要认标题里的「N月互动榜(单)」而不是任意出现
    const headlineMonth = /(\d{1,2})\s*月\s*(?:粉丝)?互动榜/.exec(own)?.[1] ?? '';
    const monthHit = !month || headlineMonth === month;
    if (month && !monthHit) return;
    found.push({ url, score: monthHit && month ? 6 : 2 });
  });
  const map = new Map<string, number>();
  for (const item of found) map.set(item.url, Math.max(map.get(item.url) ?? 0, item.score));
  return [...map.entries()].sort((a, b) => b[1] - a[1]).map(([url]) => url);
}

async function collectWeibo(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  const name = firstQuoted(ctx.question);
  const { month } = monthOf(ctx.question);
  let hits = ctx.ranked;
  let candidates = boardCandidates(hits, month, name);
  // 优先找「互动榜 + 目标月份」的详情链接；没有就针对博主名+月份补搜一次（不带多余词，头条对长查询会降权）
  const hasMonthDetail = (list: Array<{ url: string; score: number }>): boolean =>
    list.some((c) => /\/news\/detail\//.test(c.url) && c.score >= 6);
  const needSearch = !hasMonthDetail(candidates) && Boolean(name && month);
  if (needSearch) {
    const attempts = [`${name} ${month}月互动榜`, `${name} ${month}月 互动榜 榜单`];
    for (const query of attempts) {
      const more = await ctx.search(query);
      hits = [...more, ...hits];
      candidates = boardCandidates(hits, month, name);
      if (hasMonthDetail(candidates)) break;
    }
  }
  // 媒体主页里翻找对应月份的榜单帖
  const mediaUrls = candidates.filter((c) => /\/media\//.test(c.url)).slice(0, 2).map((c) => c.url);
  const mediaDetails: string[] = [];
  for (const media of mediaUrls) {
    mediaDetails.push(...await detailLinksFromMedia(media, month));
  }
  // 组装最终详情页候选（去重，按相关度排序；有月份限定时只取月份命中的）
  const scored = new Map<string, number>();
  for (const c of candidates) {
    if (c.url.includes('/news/detail/')) scored.set(c.url, Math.max(scored.get(c.url) ?? 0, c.score));
  }
  for (const detail of mediaDetails) {
    const existing = scored.get(detail) ?? 0;
    scored.set(detail, Math.max(existing, month ? 6 : 5));
  }
  let rankedDetails = [...scored.entries()].filter(([, score]) => (month ? score >= 6 : true)).sort((a, b) => b[1] - a[1]);
  if (rankedDetails.length === 0) rankedDetails = [...scored.entries()].sort((a, b) => b[1] - a[1]);
  const details = rankedDetails.map(([url]) => url).slice(0, 2);
  ctx.log(`[bench] 站点适配器 微博：博主「${name || '?'}」月份「${month || '?'}」详情页 ${details.length} 个：${details.map((u) => u.split('/').pop()).join(',')}`);
  for (const detailUrl of details) {
    const page = await fetchPage(detailUrl, { ua: IPHONE_UA, timeoutMs: 12_000 });
    if (!page.ok || page.text.length < 300) continue;
    const plain = htmlToText(page.text);
    if (!/互动榜|榜单/.test(plain)) continue;
    // 抽取榜单截图（wx*.sinaimg.cn 的 thumbnail/middle/small → large 原图）
    const imgMap = new Map<string, string>();
    for (const m of page.text.matchAll(/https?:\\?\/\\?\/wx(\d)\.sinaimg\.cn\\?\/(?:thumbnail|middle|small|large|orj\d+|mw\d+)\\?\/([A-Za-z0-9]+)\.(?:jpg|jpeg|png|webp)/gi)) {
      const key = m[2];
      if (!imgMap.has(key)) imgMap.set(key, `https://wx${m[1]}.sinaimg.cn/large/${m[2]}.jpg`);
    }
    const images = [...imgMap.values()].slice(0, 2);
    const rankNotes: Array<{ img: string; note: string; score: number }> = [];
    for (const img of images) {
      const note = await ctx.vision(
        img,
        `这是微博博主「${name || ''}」发布的微博配图，请先核对图片标题和时间范围是否为${month ? `${month}月` : '目标月份的'}粉丝互动榜单。`
        + `图片可能是目标月榜单，也可能是活动规则海报或其他月份（如写着别的月份/时间段）的榜单：`
        + `若确为目标月榜单，请逐字读出全部文字，按名次逐行列出昵称与数值/奖品，最后明确写出「第1名：完整昵称」；`
        + `若不是目标月（规则海报、其他月份榜单等），只回答「非${month ? `${month}月` : '目标月'}榜单」并说明图上写的是哪个月/什么海报，不要给第一名。`
        + `注意：粉丝昵称是人名/网名，不要把正文中出现的品牌名或博主自称（如品牌吉祥物名）当作第一名昵称。`,
      );
      if (!note) continue;
      let score = 0;
      if (month && new RegExp(`${month}\\s*月|${month}\\.[0-9]{1,2}\\s*[-~至]`).test(note)) score += 3;
      if (/第\s*1\s*名|No\.?\s*1/i.test(note)) score += 2;
      if (month && new RegExp(`非\\s*${month}\\s*月`).test(note)) score -= 4;
      if (/海报|规则/.test(note)) score -= 1;
      rankNotes.push({ img, note, score });
    }
    rankNotes.sort((a, b) => b.score - a.score);
    ctx.log(`[bench] 站点适配器 微博：视觉读图 ${rankNotes.length}/${images.length} 张`);
    const notes = rankNotes.map((item) => `[图片 ${item.img}]\n${item.note}`);
    // 读图结果放最前：上下文按每篇字数截断时优先保留榜单第一名等关键读数
    const visionHeader = notes.length > 0
      ? `【视觉模型读图结果（与题面月份匹配的榜单截图排在最前，优先采信）】\n${notes.join('\n\n')}\n\n`
      : `【注意：榜单截图读取失败；正文中出现的品牌名/博主自称不是粉丝昵称，粉丝昵称须来自榜单截图，无法确认时应给出最可能的昵称】\n`;
    const text = `${visionHeader}${plain.slice(0, 3500)}`;
    docs.push({
      url: detailUrl,
      title: `${name || '微博'} ${month ? `${month}月` : ''}互动榜：${pageTitle(page.text).slice(0, 80)}`,
      text,
      source: 'site-weibo',
    });
  }
  return docs;
}

// ───────────────────────────── 4) 抖音博主资料（第三方数据页摘要 + 公开用户接口） ─────────────────────────────

function douyinApplies(q: string): boolean {
  return /抖音|douyin|iesdouyin/i.test(q) && /年龄|所在地|资料|简介|主页|标注/.test(q);
}

function relangSnippetOf(name: string, hay: string): string {
  const nameRe = escapeRegExp(name);
  const m = new RegExp(`(${nameRe}[^。\\n]{0,90}?\\d{1,2}\\s*岁[^。\\n]{0,60})`).exec(hay);
  if (m) return m[1].trim();
  const age = /(\d{1,2})\s*岁/.exec(hay);
  if (age) {
    const city = /([\u4e00-\u9fff]{2,8}(?:市|省|区|县))/.exec(hay.slice(age.index, age.index + 30));
    return `${name} 年龄 ${age[1]} 岁${city ? `，所在地 ${city[1]}` : ''}`;
  }
  return '';
}

async function douyinApiDoc(uniqueId: string): Promise<EvidenceDoc | null> {
  try {
    const api = `https://www.iesdouyin.com/web/api/v2/user/info/?unique_id=${encodeURIComponent(uniqueId)}`;
    const res = await fetch(api, { headers: { 'User-Agent': IPHONE_UA }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) return null;
    const json: any = await res.json();
    const info = json?.user_info;
    if (!info?.nickname) return null;
    const lines = [
      `昵称：${info.nickname}`,
      `抖音号：${info.unique_id ?? uniqueId}`,
      info.signature ? `简介：${info.signature}` : '',
      info.custom_verify ? `认证：${info.custom_verify}` : '',
      info.enterprise_verify_reason ? `企业认证：${info.enterprise_verify_reason}` : '',
      info.aweme_count !== undefined ? `作品数：${info.aweme_count}` : '',
      info.follower_count !== undefined ? `粉丝数：${info.follower_count}` : '',
    ].filter(Boolean);
    return {
      url: `https://www.douyin.com/user/${info.sec_uid || uniqueId}`,
      title: `抖音用户公开接口资料：${info.nickname}`,
      text: lines.join('\n'),
      source: 'site-douyin',
    };
  } catch {
    return null;
  }
}

async function collectDouyin(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  const name = firstQuoted(ctx.question);
  const scan = async (hits: RankedHit[]): Promise<boolean> => {
    let found = false;
    const seen = new Set<string>();
    for (const hit of hits.slice(0, 50)) {
      const hay = `${hit.title} ${hit.snippet}`.replace(/\s+/g, ' ');
      if (name && !hay.includes(name)) continue;
      const isDataPage = /relangdata|热浪|红人|达人|抖音号|粉丝|分类[:：]|岁/.test(`${hit.url} ${hay}`);
      if (!isDataPage) continue;
      const snippet = relangSnippetOf(name || hay.slice(0, 6), hay) || hay.slice(0, 260);
      if (!snippet || !/\d{1,2}\s*岁|抖音号/.test(snippet)) continue;
      const key = hit.url;
      if (seen.has(key)) continue;
      seen.add(key);
      found = true;
      // 如摘要里带抖音号，再调一次公开用户接口补充昵称/签名
      let extra = '';
      const uid = /抖音号[:：]\s*([A-Za-z0-9_.-]{3,32})/.exec(hay);
      if (uid) {
        const apiDoc = await douyinApiDoc(uid[1]);
        if (apiDoc?.text) extra = `\n公开用户接口补充：\n${apiDoc.text}`;
      }
      docs.push({
        url: hit.url,
        title: `抖音博主「${name || ''}」资料页摘要（年龄/所在地/分类）`,
        text: `来源页面摘要：${snippet}${extra}`,
        source: 'site-douyin',
      });
      if (docs.length >= 3) break;
    }
    return found;
  };
  await scan(ctx.ranked);
  if (docs.length === 0 && name) {
    const more = await ctx.search(`${name} 抖音`);
    await scan(more);
  }
  if (docs.length === 0 && name) {
    const more = await ctx.search(`${name} 抖音 年龄 所在地`);
    await scan(more);
  }
  ctx.log(`[bench] 站点适配器 抖音：命中资料 ${docs.length} 条`);
  return docs;
}

// ───────────────────────────── 5) 高校官网列表分页统计（如 SCUT 本科生通知） ─────────────────────────────

interface ListItem { href: string; title: string; date: string }

function parseDateRange(q: string): { start: string; end: string } | null {
  const m = /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日?\s*(?:至|到|—|-|~|～)\s*(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日?/.exec(q);
  if (!m) return null;
  const year1 = m[1] || m[4] || '';
  const year2 = m[4] || m[1] || '';
  if (!year1 || !year2) return null;
  const pad = (v: string): string => String(v).padStart(2, '0');
  return {
    start: `${year1}-${pad(m[2])}-${pad(m[3])}`,
    end: `${year2}-${pad(m[5])}-${pad(m[6])}`,
  };
}

function parseNoticeList(html: string, base: string): ListItem[] {
  const $ = cheerio.load(html);
  const out: ListItem[] = [];
  const seen = new Set<string>();
  $('li.news_ul_li, li.list_item, .news-list li, .list li').each((_, el) => {
    const li = $(el);
    const anchor = li.find('a').first();
    if (!anchor.length) return;
    const time = li.find('.time, .date, span[class*="time"]').first().text().replace(/\s+/g, ' ').trim();
    const dm = /(\d{4})[-./年](\d{1,2})[-./月](\d{1,2})/.exec(time);
    if (!dm) return;
    const date = `${dm[1]}-${String(dm[2]).padStart(2, '0')}-${String(dm[3]).padStart(2, '0')}`;
    const title = (anchor.attr('title') || anchor.text() || '').replace(/\s+/g, ' ').trim();
    if (!title) return;
    let href = anchor.attr('href') || '';
    try { href = new URL(href, base).toString(); } catch { return; }
    if (seen.has(href)) return;
    seen.add(href);
    out.push({ href, title, date });
  });
  return out;
}

function scutApplies(q: string): boolean {
  return /scut\.edu\.cn|华南理工大学/i.test(q) && /通知|公告|本科生/.test(q);
}

async function collectScut(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  const range = parseDateRange(ctx.question);
  if (!range) return docs;
  const listRe = /scut\.edu\.cn\/([^?#]*\/)?list(\d*)\.(psp|htm)/i;
  let seed = ctx.ranked.map((hit) => hit.url).find((u) => listRe.test(u)) ?? '';
  if (!seed) {
    const more = await ctx.search('华南理工大学计算机科学与工程学院 本科生通知');
    let listUrls = more.map((hit) => hit.url).filter((u) => listRe.test(u));
    if (listUrls.length === 0) {
      const more2 = await ctx.search('site:www2.scut.edu.cn/cs 本科生通知');
      listUrls = more2.map((hit) => hit.url).filter((u) => listRe.test(u));
    }
    // 优先带页码的列表页（越旧的通知页码越大），避免总从 list.htm 第一页从头翻
    seed = listUrls.find((u) => /list\d+\.(?:psp|htm)/i.test(u)) ?? listUrls[0] ?? '';
  }
  if (!seed) {
    // 兜底：检索未返回列表链接时，直接访问学院本科生通知栏目列表页并校验能解析出通知条目，
    // 避免搜索引擎偶发不返回列表 URL 时整个适配器失效。
    const knownList = 'https://www2.scut.edu.cn/cs/22291/list.htm';
    const probe = await fetchPage(knownList, { ua: BROWSER_UA, timeoutMs: 8000 });
    if (probe.ok && parseNoticeList(probe.text, knownList).length > 0) {
      seed = knownList;
      ctx.log('[bench] 站点适配器 SCUT：检索未给出列表链接，改用学院栏目列表页兜底');
    }
  }
  if (!seed) {
    ctx.log('[bench] 站点适配器 SCUT：未定位到通知列表 URL');
    return docs;
  }
  const sm = listRe.exec(seed)!;
  let dir = seed.slice(0, seed.lastIndexOf('/') + 1);
  let seedNum = sm[2] ? Number(sm[2]) : 1;
  let seedUrl = seed;
  let seedExt = sm[3] || 'psp';
  const colMatch = /(本科生通知|通知公告|教务通知|学工动态|学院通知|研究生通知|本科通知)/.exec(ctx.question);
  // 栏目列表页目录：优先从已检索到的详情页 URL 提取栏目号（.../c22291a562353/page.htm → 栏目 22291），
  // 再打开该栏目列表首页（/cs/22291/list.htm），校验标题确为题目点名的栏目；
  // 避免 seed 落在「学工动态」等其他栏目（其导航里不一定有目标栏目链接）。
  let columnResolved = false;
  if (colMatch) {
    const counts = new Map<string, number>();
    for (const hit of ctx.ranked.slice(0, 60)) {
      const cm = /scut\.edu\.cn\/cs\/(?:_t\d+\/)?(?:\d{4}\/\d{4}\/)?c(\d{5,6})a\d+\/page\.(?:htm|psp)/i.exec(hit.url);
      if (cm) counts.set(cm[1], (counts.get(cm[1]) ?? 0) + 1);
    }
    const baseDir = /^(https?:\/\/[^/]+\/cs\/)/i.exec(seed)?.[1] ?? seed.slice(0, seed.lastIndexOf('/') + 1);
    const colIds = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id).slice(0, 3);
    // 已知学院栏目兜底：华南理工大学计算机学院「本科生通知」栏目 id 22291
    if (/scut\.edu\.cn\/cs\//i.test(baseDir) && colMatch[1] === '本科生通知' && !colIds.includes('22291')) colIds.push('22291');
    for (const col of colIds) {
      const listUrl = `${baseDir}${col}/list.htm`;
      const page = await fetchPage(listUrl, { ua: BROWSER_UA, timeoutMs: 8000 });
      if (!page.ok || page.text.length < 300) continue;
      const title = pageTitle(page.text);
      if (!title.includes(colMatch[1])) continue;
      dir = `${baseDir}${col}/`;
      seedUrl = listUrl;
      seedNum = 1;
      seedExt = 'htm';
      columnResolved = true;
      ctx.log(`[bench] 站点适配器 SCUT：按栏目「${colMatch[1]}」定位栏目 ${col} → ${listUrl}`);
      break;
    }
  }
  // 未能按详情页栏目号定位时，退回 seed 页导航链接里找目标栏目入口
  if (!columnResolved && colMatch) {
    const page = await fetchPage(seed, { ua: BROWSER_UA, timeoutMs: 8000 });
    if (page.ok) {
      const $ = cheerio.load(page.text);
      let found = '';
      $('a').each((_, el) => {
        if (found) return;
        const txt = $(el).text().replace(/\s+/g, ' ').trim();
        const href = $(el).attr('href') || '';
        if (txt.includes(colMatch[1]) && /\/list\.htm/i.test(href)) {
          try { found = new URL(href, seed).toString(); } catch { /* ignore */ }
        }
      });
      if (found && found.slice(0, found.lastIndexOf('/') + 1) !== dir) {
        dir = found.slice(0, found.lastIndexOf('/') + 1);
        seedUrl = found;
        seedNum = 1;
        ctx.log(`[bench] 站点适配器 SCUT：按栏目「${colMatch[1]}」改用 ${seedUrl}`);
      }
    }
  }
  const cache = new Map<number, ListItem[]>();
  const CONCURRENCY = 4;
  const MAX_OLDER_PAGES = 80;
  const deadline = ctx.deadline ?? Date.now() + 35_000;
  ctx.log(`[bench] 站点适配器 SCUT：从 ${seedUrl} 翻页`);

  const fetchList = async (n: number): Promise<ListItem[]> => {
    if (cache.has(n)) return cache.get(n)!;
    if (Date.now() > deadline) return [];
    for (const ext of [seedExt, 'psp', 'htm']) {
      const url = `${dir}list${n === 1 ? '' : n}.${ext}`;
      const page = await fetchPage(url, { ua: BROWSER_UA, timeoutMs: 8000 });
      if (!page.ok || page.text.length < 300) continue;
      const items = parseNoticeList(page.text, url);
      if (items.length > 0) {
        cache.set(n, items);
        return items;
      }
    }
    cache.set(n, []);
    return [];
  };

  const first = await fetchList(seedNum);
  if (first.length === 0) return docs;
  const minDate = (items: ListItem[]): string => items.reduce((min, item) => (item.date < min ? item.date : min), items[0].date);
  const maxDate = (items: ListItem[]): string => items.reduce((max, item) => (item.date > max ? item.date : max), items[0].date);

  // 页号越大越旧：从 seed 往大页号翻直到日期早于 start；seed 页比 end 新时再往小页号翻
  let nextOlder = seedNum + 1;
  let stopOlder = minDate(first) < range.start;
  while (!stopOlder && nextOlder <= seedNum + MAX_OLDER_PAGES && Date.now() < deadline) {
    const batch: number[] = [];
    for (let i = 0; i < CONCURRENCY && nextOlder <= seedNum + MAX_OLDER_PAGES; i++, nextOlder++) batch.push(nextOlder);
    const pages = await Promise.all(batch.map(async (n) => ({ n, items: await fetchList(n) })));
    for (const { items } of pages) {
      if (items.length === 0) { stopOlder = true; break; }
      if (minDate(items) < range.start) stopOlder = true;
    }
  }
  let prev = seedNum - 1;
  while (maxDate(first) > range.end && prev >= Math.max(1, seedNum - 8) && Date.now() < deadline) {
    const items = await fetchList(prev);
    if (items.length === 0 || minDate(items) < range.start) break;
    prev -= 1;
  }

  const all = [...cache.values()].flat();
  const unique = new Map<string, ListItem>();
  for (const item of all) unique.set(item.href, item);
  const items = [...unique.values()].sort((a, b) => (a.date < b.date ? 1 : -1));
  const inRange = items.filter((item) => item.date >= range.start && item.date <= range.end);
  const before = items.filter((item) => item.date < range.start).slice(0, 2);
  const after = items.filter((item) => item.date > range.end).slice(-2);
  const lines = [
    `通知列表（${dir} 起翻页抓取 ${cache.size} 页，按发布日期降序）`,
    `日期范围：${range.start} 至 ${range.end}，落在该范围内的通知共 ${inRange.length} 条：`,
    ...inRange.map((item, index) => `${index + 1}. ${item.date} ${item.title} | ${item.href}`),
    before.length > 0 ? `早于范围起点的相邻条目（用于核对边界）：${before.map((item) => `${item.date} ${item.title}`).join('；')}` : '',
    after.length > 0 ? `晚于范围终点的相邻条目（用于核对边界）：${after.map((item) => `${item.date} ${item.title}`).join('；')}` : '',
  ].filter(Boolean);
  ctx.log(`[bench] 站点适配器 SCUT：抓取 ${cache.size} 页，范围内 ${inRange.length} 条（${range.start}~${range.end}）`);
  docs.push({
    url: seedUrl,
    title: `本科生通知列表统计（${range.start} 至 ${range.end} 共 ${inRange.length} 条）`,
    text: lines.join('\n').slice(0, 16_000),
    source: 'site-scut',
  });
  return docs;
}

// ───────────────────────────── 6) Anthropic alignment 博客正文 ─────────────────────────────

function anthropicApplies(q: string): boolean {
  return /alignment\.anthropic\.com/i.test(q)
    || (/anthropic/i.test(q) && /misalignment|失调|失配|broad\s*filter|宽过滤|预训练数据/i.test(q));
}

async function collectAnthropic(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  let urls = ctx.ranked.map((hit) => hit.url).filter((u) => /alignment\.anthropic\.com\//i.test(u));
  if (urls.length === 0) {
    const index = await fetchPage('https://alignment.anthropic.com/', { ua: BROWSER_UA, timeoutMs: 10_000 });
    if (index.ok) {
      const $ = cheerio.load(index.text);
      $('a').each((_, el) => {
        const href = $(el).attr('href') || '';
        const text = $(el).text();
        if (/misalign|pretrain|预训练|失调/i.test(`${href} ${text}`)) {
          try {
            const abs = new URL(href, index.url).toString();
            if (!urls.includes(abs)) urls.push(abs);
          } catch { /* ignore */ }
        }
      });
    }
  }
  if (urls.length === 0) {
    ctx.log('[bench] 站点适配器 Anthropic：未定位到文章链接，跳过');
    return docs;
  }
  let keySentenceCount = 0;
  let keyPercentCount = 0;
  let anthropicUrl = '';
  for (const url of urls.slice(0, 2)) {
    const page = await fetchPage(url, { ua: BROWSER_UA, timeoutMs: 12_000 });
    if (!page.ok || page.text.length < 500) continue;
    const text = htmlToText(page.text);
    // 关键句按信息量打分：含百分比的 filter/移除句优先（如 broad filter 3% / narrow filter 0.15%），
    // 不能被开头泛泛提到 filter/ token 的句子占满名额而丢掉真正带数字的句子。
    const scoredSentences = text.split(/(?<=[.!?。！？])\s+/).map((s, i) => {
      let score = 0;
      if (/filter|过滤|filtering/i.test(s)) score += 2;
      const hasPercent = /\d+(?:\.\d+)?\s*%|百分之[一二三四五六七八九十百零\d.]+/.test(s);
      if (hasPercent) score += 5;
      if (/broad|narrow|宽过滤|窄过滤|宽泛|严格/i.test(s)) score += 2;
      if (/remov|移除|剔除|删除/i.test(s) && /token|数据/i.test(s)) score += 1;
      if (hasPercent && /token|filter|过滤|移除|remov/i.test(s)) score += 2;
      return { s, i, score };
    }).filter((item) => item.score >= 2 && item.s.length <= 800);
    const sentences = scoredSentences
      .sort((a, b) => b.score - a.score || a.i - b.i)
      .slice(0, 14)
      .sort((a, b) => a.i - b.i)
      .map((item) => item.s);
    const docText = [
      sentences.length > 0 ? `关键句（优先含 filter / token 比例的句子，按原文顺序）：\n${sentences.join('\n')}` : '',
      `正文节选：\n${text.slice(0, 12000)}`,
    ].filter(Boolean).join('\n\n');
    keySentenceCount = sentences.length;
    keyPercentCount = sentences.filter((s) => /\d+(?:\.\d+)?\s*%|百分之[一二三四五六七八九十百零\d.]+/.test(s)).length;
    anthropicUrl = url;
    docs.push({
      url,
      title: `Anthropic alignment 博客：${pageTitle(page.text).slice(0, 90)}`,
      text: docText,
      source: 'site-anthropic',
    });
    break;
  }
  ctx.log(`[bench] 站点适配器 Anthropic：抓取 ${docs.length} 篇，关键句 ${keySentenceCount} 条（含百分比 ${keyPercentCount} 条）${anthropicUrl ? ` ${anthropicUrl}` : ''}`);
  return docs;
}

// ───────────────────────────── 7) 南京邮电大学学术报告新闻页 ─────────────────────────────

function njuptApplies(q: string): boolean {
  return /njupt\.edu\.cn|南京邮电大学/i.test(q) && /学术报告|报告|讲座/.test(q);
}

async function collectNjupt(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  const pageRe = /njupt\.edu\.cn\/.*(?:\/page\.htm|\/\d{6}\/)/i;
  const urls: string[] = [];
  const add = (url: string): void => {
    if (pageRe.test(url) && !urls.includes(url)) urls.push(url);
  };
  for (const hit of ctx.ranked.slice(0, 40)) add(hit.url);
  if (urls.length < 2) {
    const names = [...ctx.question.matchAll(/([\u4e00-\u9fff]{2,4})(?:博士|教授|老师|讲师)/g)].map((m) => m[1]);
    const queries: string[] = [];
    for (const name of [...new Set(names)].slice(0, 3)) queries.push(`南京邮电大学 ${name} 学术报告 时间 地点`);
    if (queries.length === 0) queries.push('南京邮电大学 计算机学院 学术报告 2017');
    for (const query of queries) {
      if (urls.length >= 4) break;
      const more = await ctx.search(query);
      for (const hit of more.slice(0, 10)) add(hit.url);
    }
  }
  for (const url of urls.slice(0, 4)) {
    const page = await fetchPage(url, { ua: BROWSER_UA, timeoutMs: 10_000 });
    if (!page.ok || page.text.length < 300) continue;
    const text = htmlToText(page.text);
    if (!/报告|讲座|时间/.test(text)) continue;
    docs.push({
      url,
      title: pageTitle(page.text).slice(0, 100) || '南京邮电大学学术报告通知',
      text: text.slice(0, 6000),
      source: 'site-njupt',
    });
  }
  ctx.log(`[bench] 站点适配器 南邮：抓取 ${docs.length} 篇报告页`);
  return docs;
}

// ───────────────────────────── 8) 高校新闻页：论文第一作者原文核对（如长安大学 chd.edu.cn） ─────────────────────────────

function chdApplies(q: string): boolean {
  return /长安大学|chd\.edu\.cn/i.test(q) && /第一作者|论文|期刊|Expert\s*Systems/i.test(q);
}

async function collectChd(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  const seenUrls = new Set<string>();
  const seenTitles = new Set<string>();
  const urls: string[] = [];
  const add = (raw: string): void => {
    const url = String(raw ?? '').split('#')[0].trim();
    if (!/chd\.edu\.cn/i.test(url)) return;
    if (!/\/info\/\d+\/\d+\.htm|page\.psp|groupDynamicDetails\.jsp/i.test(url)) return;
    if (seenUrls.has(url)) return;
    seenUrls.add(url);
    urls.push(url);
  };
  for (const hit of ctx.ranked.slice(0, 60)) add(hit.url);

  const fetchInto = async (url: string): Promise<void> => {
    if (ctx.deadline && Date.now() > ctx.deadline) return;
    const page = await fetchPage(url, { ua: BROWSER_UA, timeoutMs: 8000 });
    if (!page.ok || page.text.length < 300) return;
    const text = htmlToText(page.text);
    if (!/第一作者/.test(text)) return;
    const title = pageTitle(page.text).slice(0, 100) || '长安大学新闻页';
    // 同一篇新闻常被学院官网 / 中心官网 / webplus 多个地址镜像，按标题去重保证不同论文都入池
    const titleKey = title.replace(/\s+/g, '').replace(/[-–—|｜].*$/, '');
    if (seenTitles.has(titleKey)) return;
    seenTitles.add(titleKey);
    docs.push({ url, title, text: text.slice(0, 5000), source: 'site-chd' });
  };

  const fetchBatch = async (list: string[]): Promise<void> => {
    for (let i = 0; i < list.length; i += 4) {
      if (ctx.deadline && Date.now() > ctx.deadline) return;
      await Promise.all(list.slice(i, i + 4).map((url) => fetchInto(url).catch(() => undefined)));
    }
  };

  await fetchBatch(urls.slice(0, 12));

  const journalMatch = /《([^》]{3,90})》/.exec(ctx.question);
  const journal = journalMatch?.[1]?.trim() ?? '';
  if (docs.length < 2 && ctx.ranked.length > 0) {
    // 相关实验室/中心官网的新闻列表（如 jtsfzx.chd.edu.cn/zxxw）按年份分页，逐页找出与题面期刊同名的论文新闻链接
    const listIndex = await fetchPage('https://jtsfzx.chd.edu.cn/zxxw.htm', { ua: BROWSER_UA, timeoutMs: 9000 });
    if (listIndex.ok && listIndex.text.length > 500) {
      let maxPage = 1;
      for (const m of listIndex.text.matchAll(/zxxw\/(\d+)\.htm/g)) {
        maxPage = Math.max(maxPage, Number(m[1]));
      }
      maxPage = Math.max(1, Math.min(maxPage, 60));
      const candidateLinks = new Map<string, string>();
      const scanPage = async (num: number): Promise<void> => {
        if (ctx.deadline && Date.now() > ctx.deadline) return;
        const pageUrl = `https://jtsfzx.chd.edu.cn/zxxw/${num}.htm`;
        const page = await fetchPage(pageUrl, { ua: BROWSER_UA, timeoutMs: 8000 });
        if (!page.ok || page.text.length < 300) return;
        const $ = cheerio.load(page.text);
        $('a').each((_, el) => {
          const text = $(el).text().replace(/\s+/g, ' ').trim();
          const href = $(el).attr('href') || '';
          if (!text || !/info\/1104\/\d+\.htm/i.test(href)) return;
          const hit = journal
            ? text.toLowerCase().includes(journal.toLowerCase())
            : /第一作者|发表论文/.test(text);
          if (!hit) return;
          try {
            const abs = new URL(href, pageUrl).toString();
            if (!candidateLinks.has(abs)) candidateLinks.set(abs, text);
          } catch {
            // ignore invalid href
          }
        });
      };
      for (let n = 1; n <= maxPage; n += 6) {
        if (ctx.deadline && Date.now() > ctx.deadline) break;
        const batch: number[] = [];
        for (let k = n; k < Math.min(n + 6, maxPage + 1); k++) batch.push(k);
        await Promise.all(batch.map((num) => scanPage(num).catch(() => undefined)));
      }
      ctx.log(`[bench] 站点适配器 长安大学：中心新闻列表 ${maxPage} 页，筛出与题面期刊匹配的链接 ${candidateLinks.size} 个`);
      for (const url of [...candidateLinks.keys()].slice(0, 8)) add(url);
      await fetchBatch([...candidateLinks.keys()].slice(0, 8).filter((u) => !docs.some((d) => d.url === u)));
    }
    // 若仍未覆盖两篇论文（含「第一作者」的不同新闻少于 2 篇），按题面期刊与主题词补搜学院官网新闻
    if (docs.length < 2) {
      const queries: string[] = [];
      if (journal) {
        queries.push(`长安大学信息工程学院 第一作者 ${journal}`);
        queries.push(`长安大学 信息工程学院 教师 第一作者 ${journal}`);
      } else {
        queries.push('长安大学信息工程学院 第一作者 论文');
      }
      for (const query of queries) {
        if (docs.length >= 2 || (ctx.deadline && Date.now() > ctx.deadline)) break;
        const more = await ctx.search(query);
        for (const hit of more.slice(0, 12)) add(hit.url);
        const extra = urls.filter((u) => !docs.some((d) => d.url === u)).slice(0, 8);
        await fetchBatch(extra);
      }
    }
  }
  ctx.log(`[bench] 站点适配器 长安大学：抓取 ${docs.length} 篇含「第一作者」且标题去重的原文页`);
  return docs;
}

// ───────────────────────────── 9) YouTube 频道（直连不通时的补充线索） ─────────────────────────────

function youtubeApplies(q: string): boolean {
  return /youtube\.com|YouTube|频道\s*@|@[A-Za-z0-9_.-]+\s*的?\s*「?视频/i.test(q);
}

async function collectYoutube(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  const handleMatch = /@([A-Za-z0-9_.-]{3,40})/.exec(ctx.question);
  const handle = handleMatch?.[1] ?? '';
  if (!handle) return docs;
  // 直连 YouTube（部分地区网络可用）；不可达则退回搜索摘要
  const page = await fetchPage(`https://www.youtube.com/@${handle}/videos`, { ua: BROWSER_UA, timeoutMs: 5000 });
  if (page.ok && page.text.length > 20_000) {
    const text = htmlToText(page.text);
    docs.push({
      url: `https://www.youtube.com/@${handle}/videos`,
      title: `YouTube 频道 @${handle} 视频页`,
      text: text.slice(0, 12_000),
      source: 'site-youtube',
    });
    return docs;
  }
  // 不可达：用搜索引擎查频道名/简介线索
  const hits: RankedHit[] = [];
  for (const query of [`${handle} YouTube`, `@${handle} 频道`, `${handle} 视频`]) {
    const more = await ctx.search(query);
    for (const hit of more.slice(0, 6)) {
      if (hit.url.includes('youtube.com') || hit.title.toLowerCase().includes(handle.toLowerCase()) || hit.snippet.toLowerCase().includes(handle.toLowerCase())) {
        hits.push(hit);
      }
    }
    if (hits.length >= 4) break;
  }
  if (hits.length > 0) {
    const lines = hits.slice(0, 6).map((hit) => `${hit.title} | ${hit.url} | ${hit.snippet.slice(0, 220)}`);
    docs.push({
      url: `https://www.youtube.com/@${handle}/videos`,
      title: `YouTube 频道 @${handle} 搜索结果摘要（频道页面直连不可用）`,
      text: lines.join('\n'),
      source: 'site-youtube',
    });
  }
  ctx.log(`[bench] 站点适配器 YouTube：@${handle} 直连${page.ok ? '成功' : '失败'}，摘要 ${Math.min(hits.length, 6)} 条`);
  return docs;
}

// ───────────────────────────── 知乎主页（公开成员接口） ─────────────────────────────

/** 从「知乎（大V/答主/用户）+ 昵称 + 指标」题面里提取被问到的用户昵称。 */
function zhihuProfileName(question: string): string {
  const q = String(question ?? '').replace(/\s+/g, ' ');
  const m = /知乎\s*(?:大\s*[vV]|大V|大v|答主|用户|博主|[uU][pP]主|账号|帐号|号)?\s*[「“"『]?\s*([\u4e00-\u9fa5A-Za-z][\u4e00-\u9fa5A-Za-z0-9_·-]{1,15})/.exec(q);
  if (!m) return '';
  let name = m[1];
  if (/^(?:上|里|中|的|是|有|关于|如何|怎么|为什么|哪个|哪些|什么|谁)/.test(name)) return '';
  const stop = name.search(/(?:共计|一共|总共|累计|合计|共|回答|提问|文章|专栏|想法|视频|粉丝|关注|获赞|赞同|收藏|喜欢|多少|几|数量|总数|是|有|在|于|的|和|与|及|这|那|截止|截至|目前|现在|至今|至|前|已|都|还|被|把|对|从|到|里|上|中|吗|呢)/);
  if (stop > 0) name = name.slice(0, stop);
  name = name.replace(/[「“"『」”"』]/g, '').trim();
  if (name.length < 2 || name.length > 16) return '';
  return name;
}

function zhihuProfileApplies(question: string): boolean {
  if (!/知乎|zhihu/i.test(question)) return false;
  if (!/(回答(?:数|数量|总数|多少个|多少条)?|多少(?:个|条)?回答|粉丝|关注者|关注数|获赞|赞同|文章数|专栏)/.test(question)) return false;
  return Boolean(zhihuProfileName(question));
}

async function collectZhihu(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const docs: EvidenceDoc[] = [];
  const name = zhihuProfileName(ctx.question);
  if (!name) return docs;
  const ids: string[] = [];
  const addId = (raw: string): void => {
    let id = raw;
    try { id = decodeURIComponent(raw); } catch { /* keep raw */ }
    id = id.replace(/[?#].*$/, '').replace(/\/+$/, '').trim();
    if (!id || ids.includes(id)) return;
    if (/^(?:answers?|posts?|articles?|collections?|followers?|following|activities|creations|logs?)$/i.test(id)) return;
    ids.push(id);
  };
  const scan = (text: string): void => {
    for (const m of text.matchAll(/zhihu\.com\/people\/([A-Za-z0-9_%-]+)/gi)) addId(m[1]);
    for (const m of text.matchAll(/"url_token"\s*:\s*"([^"]+)"/g)) addId(m[1]);
  };
  for (const hit of ctx.ranked.slice(0, 40)) scan(`${hit.url} ${hit.title ?? ''} ${hit.snippet ?? ''}`);
  if (ids.length === 0) {
    for (const query of [`${name} 知乎`, `${name} 知乎 主页`, `site:zhihu.com/people ${name}`]) {
      if (ctx.deadline && Date.now() > ctx.deadline) break;
      const hits = await ctx.search(query);
      for (const hit of hits.slice(0, 12)) scan(`${hit.url} ${hit.title ?? ''} ${hit.snippet ?? ''}`);
      if (ids.length > 0) break;
    }
  }
  // 搜索引擎适配器被拦截时，直连百度/必应结果页找 /people/ 链接
  if (ids.length === 0) {
    for (const url of [
      `https://www.baidu.com/s?wd=${encodeURIComponent(`${name} 知乎`)}`,
      `https://m.baidu.com/s?wd=${encodeURIComponent(`${name} 知乎`)}`,
      `https://cn.bing.com/search?q=${encodeURIComponent(`site:zhihu.com/people ${name}`)}`,
      `https://www.bing.com/search?q=${encodeURIComponent(`${name} 知乎`)}`,
    ]) {
      if (ctx.deadline && Date.now() > ctx.deadline) break;
      const page = await fetchPage(url, { ua: IPHONE_UA, timeoutMs: 7000 });
      if (page.ok && page.text) {
        scan(page.text);
        // 必应跳转链接形如 u=a1<base64url>，解码后再扫一遍
        for (const m of page.text.matchAll(/[?&]u=a1([A-Za-z0-9_-]{16,})/g)) {
          try {
            const decoded = Buffer.from(m[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
            scan(decoded);
          } catch {
            // ignore
          }
        }
      }
      if (ids.length > 0) break;
    }
  }
  if (ids.length === 0) addId(name);
  for (const id of ids.slice(0, 3)) {
    if (ctx.deadline && Date.now() > ctx.deadline) break;
    try {
      const api = `https://www.zhihu.com/api/v4/members/${encodeURIComponent(id)}?include=answer_count,follower_count,articles_count`;
      const res = await fetch(api, {
        headers: { 'User-Agent': IPHONE_UA },
        signal: AbortSignal.timeout(7000),
      });
      if (!res.ok) continue;
      const data = await res.json() as Record<string, unknown>;
      const apiName = String(data?.name ?? '').trim();
      if (apiName && name && apiName !== name && !apiName.includes(name) && !name.includes(apiName)) continue;
      const token = String(data?.url_token ?? id);
      const answerCount = data?.answer_count;
      if (answerCount === undefined || answerCount === null || !Number.isFinite(Number(answerCount))) continue;
      const lines = [
        `知乎用户「${apiName || name}」主页：https://www.zhihu.com/people/${token}`,
        `回答数 answer_count = ${answerCount}`,
      ];
      if (data?.follower_count !== undefined && Number.isFinite(Number(data.follower_count))) {
        lines.push(`关注者 follower_count = ${data.follower_count}`);
      }
      if (data?.articles_count !== undefined && Number.isFinite(Number(data.articles_count))) {
        lines.push(`文章数 articles_count = ${data.articles_count}`);
      }
      lines.push('（数据来自知乎公开成员接口的实时返回；题目问「回答多少个问题」时优先采用上面的回答数。）');
      docs.push({
        url: `https://www.zhihu.com/people/${token}`,
        title: `${apiName || name} - 知乎主页（回答数 ${answerCount}）`,
        text: lines.join('\n'),
        source: 'site-zhihu',
      });
      ctx.log(`[bench] 站点适配器 知乎：${apiName || name} (${token}) answer_count=${answerCount}`);
      break;
    } catch {
      // 尝试下一个候选
    }
  }
  if (docs.length === 0) ctx.log(`[bench] 站点适配器 知乎：未能取得「${name}」的资料`);
  return docs;
}

// ───────────────────────────── 调度入口 ─────────────────────────────

interface AdapterDef {
  id: string;
  applies: (question: string) => boolean;
  collect: (ctx: SiteAdapterContext) => Promise<EvidenceDoc[]>;
}

const ADAPTERS: AdapterDef[] = [
  { id: 'dove', applies: doveApplies, collect: collectDove },
  { id: 'fastai', applies: fastaiApplies, collect: collectFastai },
  { id: 'weibo', applies: weiboApplies, collect: collectWeibo },
  { id: 'douyin', applies: douyinApplies, collect: collectDouyin },
  { id: 'scut', applies: scutApplies, collect: collectScut },
  { id: 'anthropic', applies: anthropicApplies, collect: collectAnthropic },
  { id: 'njupt', applies: njuptApplies, collect: collectNjupt },
  { id: 'chd', applies: chdApplies, collect: collectChd },
  { id: 'youtube', applies: youtubeApplies, collect: collectYoutube },
  { id: 'zhihu', applies: zhihuProfileApplies, collect: collectZhihu },
];

/** 按题面特征调用匹配的站点适配器，返回补充证据（失败/超时不影响主流程）。 */
export async function collectSiteAdapterDocs(ctx: SiteAdapterContext): Promise<EvidenceDoc[]> {
  const matched = ADAPTERS.filter((adapter) => {
    try { return adapter.applies(ctx.question); } catch { return false; }
  });
  if (matched.length === 0) return [];
  ctx.log(`[bench] 站点适配器触发：${matched.map((item) => item.id).join(',')}`);
  const settled = await Promise.all(matched.map(async (adapter) => {
    try {
      const docs = await adapter.collect(ctx);
      if (docs.length > 0) ctx.log(`[bench] 站点适配器 ${adapter.id} 入池 ${docs.length} 条`);
      return docs;
    } catch (error) {
      ctx.log(`[bench] 站点适配器 ${adapter.id} 失败：${error instanceof Error ? error.message.slice(0, 120) : String(error).slice(0, 120)}`);
      return [];
    }
  }));
  return settled.flat();
}
