import { describe, expect, it } from 'vitest';

import { parseBenchArgs } from '../src/bench/runner.js';
import { buildContext, completeTitlesFromContext, normalizeFinalAnswer, originQueries, selectPassages } from '../src/bench/helpers.js';
import { BenchTrace, validateTraceRow } from '../src/bench/trace.js';

describe('harness-bench 协议适配', () => {
  it('解析平台固定参数：--baseurl / --key / prompt "<题面>"', () => {
    const prompt = '第一行 "带引号"\n第二行 ![附件 1](https://example.com/a.png?x=1)';
    const args = parseBenchArgs(['--baseurl', 'https://gw.example/v1', '--key', 'k-123', 'prompt', prompt]);
    expect(args.baseUrl).toBe('https://gw.example/v1');
    expect(args.apiKey).toBe('k-123');
    expect(args.prompt).toBe(prompt);
  });

  it('兼容旧写法 --prompt 与 --key= 形式', () => {
    const args = parseBenchArgs(['--baseurl=https://gw.example', '--key=abc', '--prompt', '你好 世界']);
    expect(args).toEqual({ baseUrl: 'https://gw.example', apiKey: 'abc', prompt: '你好 世界' });
  });

  it('trace 行合规：seq 连续、毫秒整数时间、脱敏、末行 assistant', () => {
    const trace = new BenchTrace(['secret-key-123456', 'proxy-pass']);
    trace.add('user', '问题 secret-key-123456 与 proxy-pass');
    trace.add('assistant', '答案');
    const rows = trace.serialize().trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    rows.forEach((row, index) => {
      expect(validateTraceRow(row, index, rows.length)).toBeNull();
    });
    expect(rows[0].content).not.toContain('secret-key-123456');
    expect(rows[0].content).not.toContain('proxy-pass');
    expect(Number.isInteger(rows[0].time)).toBe(true);
    expect(rows[0].time).toBeGreaterThan(1_000_000_000_000);
    expect(rows.at(-1).role).toBe('assistant');
    expect(validateTraceRow({ ...rows[0], extra: 1 }, 0, 2)).toContain('多余字段');
  });

  it('来源类问题生成口语化「什么梗+提出者」查询，避免整句被拆成单字', () => {
    expect(originQueries('喝大水 练薄肌 睡大觉 最早提出者学历是什么？')).toEqual(['喝大水 练薄肌 睡大觉 什么梗 提出者']);
    expect(originQueries('请问“某某理论”是谁提出的')).toEqual(['某某理论 什么梗 提出者']);
    expect(originQueries('《红楼梦》的作者是谁？')).toEqual([]);
    expect(originQueries('2024年入选的名录编号')).toEqual([]);
  });

  it('计数类问题去掉单位，只保留数字', () => {
    expect(normalizeFinalAnswer('21578 个', { question: '某人的回答数是多少？' })).toBe('21578');
    expect(normalizeFinalAnswer('21578 个', { question: '某人的粉丝数量' })).toBe('21578');
    expect(normalizeFinalAnswer('5,733,000 美元', { question: '募集多少美元？' })).toBe('5,733,000 美元');
  });

  it('表格科目名与数值被拆成多行时，选中科目名会带上相邻的数值行', () => {
    const filler = Array.from({ length: 40 }, (_, i) => `第 ${i} 段无关正文，用于把表格挤到正文末尾。`).join('\n');
    const text = `${filler}\n非国际财务报告准则指标\n研发开支\n1,234\n567\n调整后净利润\n(890)\n`;
    const out = selectPassages(text, { maxChars: 600, question: '年报里的研发开支是多少千美元？' });
    expect(out).toContain('研发开支');
    expect(out).toContain('1,234');
    expect(out).toContain('567');
  });

  it('英文财报 PDF 即使排在普通网页后面，也能保留中后段的科目表格行', () => {
    const home = '普通新闻正文。'.repeat(800);
    const pdfText = `${'Cover page. '.repeat(1200)}\nListing expenses 5,733 2,943\nAdjusted net loss (293,031)\n${'Notes. '.repeat(1200)}`;
    const web = Array.from({ length: 6 }, (_, i) => ({
      url: `https://news.example.com/${i}`, title: `MiniMax 2026 年中期业绩 报道${i}`, text: home, source: 'direct',
    }));
    const pdf = { url: 'https://file.example.com/minimax-results.pdf', title: 'results.pdf', text: pdfText, source: 'pdf' };
    const ctx = buildContext([...web, pdf], 'minimax 2026 年中期业绩当中，上市开支是多少美元？', {
      totalChars: 32000, perDocChars: 6000, extraQueries: ['MiniMax 中期业绩 上市开支'],
    });
    expect(ctx).toContain('Listing expenses 5,733 2,943');
  });

  it('材料中有带间隔号的书名全称时，把答案里的简称补全（或纠正错写的前缀）', () => {
    expect(completeTitlesFromContext('2024年；名录编号1714；《考工记》。', '规划理念源自《周礼·考工记》'))
      .toBe('2024年；名录编号1714；《周礼·考工记》。');
    expect(completeTitlesFromContext('《周公·考工记》', '《周礼·考工记》'))
      .toBe('《周礼·考工记》');
    expect(completeTitlesFromContext('《周礼·考工记》', '《周礼·考工记》'))
      .toBe('《周礼·考工记》');
  });
});
