/**
 * 预设插件：evidence —— 证据核查。
 *
 * 模型最爱在「抓取失败」的地方编数字/链接：把回答里的每个链接与关键数字，
 * 拿去和本轮真实拿到的材料比对，对不上的在答案末尾标出来——
 * 宁可显示「未在本轮材料中找到」，也不让用户以为那是查到的。
 */
import type { Plugin } from '../core/context.js';

const URL_RE = /https?:\/\/[^\s<>"'）)】」》，。；]+/g;
// 注意量词顺序：「亿元 / 万亿 / 亿股 / 万人」要排在「亿 / 万 / 元」之前，否则会被截短
const NUM_RE = /\d+(?:[.,]\d+)?\s*(?:万亿|亿元|亿股|万人|亿|万|%|％|倍|美元|港元|元)/g;

function normalizeLink(url: string): string {
  return url.trim().replace(/[.,;:!?，。；：！？、)】」》"'）]+$/g, '').toLowerCase();
}

function normalizeNumber(token: string): string {
  return token.replace(/[\s,，]/g, '').toLowerCase();
}

function compact(text: string): string {
  return text.replace(/[\s,，]/g, '').toLowerCase();
}

export const evidencePlugin: Plugin = {
  name: 'evidence',
  apply(ctx, config: Record<string, any> = {}) {
    const enabled = config.enabled !== false;
    let urls = new Set<string>();
    let corpus: string[] = [];

    ctx.on('turn/start', () => {
      urls = new Set<string>();
      corpus = [];
    });

    ctx.on('tool/result', (result: { content?: string }) => {
      const text = String(result?.content ?? '');
      if (!text) return;
      corpus.push(text);
      for (const match of text.match(URL_RE) ?? []) urls.add(normalizeLink(match));
    });

    ctx.on('answer/verify', (payload: any, next: (payload: any) => Promise<any>) => {
      const answer = String(payload?.answer ?? '').trim();
      if (!enabled || !answer || corpus.length === 0) {
        if (payload && typeof payload === 'object') payload.evidence = { ok: true, checked: false };
        return next(payload);
      }

      const body = compact(corpus.join('\n'));
      const badLinks: string[] = [];
      for (const match of answer.match(URL_RE) ?? []) {
        const normalized = normalizeLink(match);
        if (!urls.has(normalized)) badLinks.push(match.replace(/[.,;:!?，。；：！？、)】」》"'）]+$/g, ''));
      }
      const badNumbers: string[] = [];
      for (const match of answer.match(NUM_RE) ?? []) {
        const token = normalizeNumber(match);
        if (token && !body.includes(token)) badNumbers.push(match.replace(/\s+/g, ' ').trim());
      }

      const uniqueLinks = [...new Set(badLinks)];
      const uniqueNumbers = [...new Set(badNumbers)];
      if (uniqueLinks.length === 0 && uniqueNumbers.length === 0) {
        payload.evidence = { ok: true };
        return next(payload);
      }

      const lines: string[] = ['', '─── 证据核查（自动）───'];
      if (uniqueNumbers.length > 0) {
        lines.push('以下数字没有在本轮检索材料（搜索摘要 + 抓取正文）中直接出现，可能是推算或记忆，引用前请留意：');
        lines.push(`  ${uniqueNumbers.slice(0, 8).join('、')}`);
      }
      if (uniqueLinks.length > 0) {
        lines.push('以下链接不在本轮检索结果与抓取记录里，请确认来源：');
        for (const link of uniqueLinks.slice(0, 5)) lines.push(`  ${link}`);
      }
      lines.push('（核查口径：本轮 web_search 返回的摘要 + web_fetch 抓到的正文）');
      payload.answer = `${answer}\n${lines.join('\n')}`;
      payload.evidence = { ok: false, badLinks: uniqueLinks, badNumbers: uniqueNumbers };
      return next(payload);
    });
  },
};
