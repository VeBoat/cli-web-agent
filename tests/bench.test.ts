import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseBenchArgs } from '../src/bench/runner.js';
import {
  buildContext,
  completeTitlesFromContext,
  extractTableColumns,
  fallbackQueries,
  isCatalogDocSource,
  isTableQuestion,
  normalizeFinalAnswer,
  originQueries,
  selectPassages,
  tableAnswerNeedsRetry,
  tableAnswerStats,
  tableColumnQueries,
  tableEmptyColumnNames,
  tableSparseColumnNames,
} from '../src/bench/helpers.js';
import { detectImageMime } from '../src/bench/media.js';
import { BenchTrace, validateTraceRow } from '../src/bench/trace.js';
import {
  collectScholarDocs,
  crossrefMonthYear,
  extractJournalNames,
  extractQuotedTerms,
  extractYearRange,
  monthYearLabel,
  reconstructAbstract,
  titleMatchesTerms,
} from '../src/bench/scholar.js';
import {
  extractLookupPhrases,
  isEnglishKnowledgeQuestion,
  pickDbpediaEntities,
  stripLookupMarkup,
} from '../src/bench/knowledge.js';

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
    expect(originQueries('请问“知行合一”是谁提出的')).toEqual(['知行合一 什么梗 提出者']);
    expect(originQueries('请问“某某理论”是谁提出的')).toEqual(['某某理论 什么梗 提出者']);
    expect(originQueries('《红楼梦》的作者是谁？')).toEqual([]);
    expect(originQueries('2024年入选的名录编号')).toEqual([]);
  });

  it('计数类问题去掉单位，只保留数字', () => {
    expect(normalizeFinalAnswer('12345 个', { question: '某人的回答数是多少？' })).toBe('12345');
    expect(normalizeFinalAnswer('12345 个', { question: '某人的粉丝数量' })).toBe('12345');
    expect(normalizeFinalAnswer('1,234,567 美元', { question: '募集多少美元？' })).toBe('1,234,567 美元');
  });

  it('表格条目名与数值被拆成多行时，选中条目名会带上相邻的数值行', () => {
    const filler = Array.from({ length: 40 }, (_, i) => `第 ${i} 段无关正文，用于把表格挤到正文末尾。`).join('\n');
    const text = `${filler}\n非通用指标摘要\n条目甲\n1,234\n567\n条目乙\n(890)\n`;
    const out = selectPassages(text, { maxChars: 600, question: '报告里的条目甲是多少千美元？' });
    expect(out).toContain('条目甲');
    expect(out).toContain('1,234');
    expect(out).toContain('567');
  });

  it('长 PDF 即使排在普通网页后面，也能优先保留中后段的表格行', () => {
    const home = '普通新闻正文。'.repeat(800);
    const pdfText = `${'Cover page. '.repeat(1200)}\nLong-term debt 7,841 3,210\nDeferred tax (412,509)\n${'Notes. '.repeat(1200)}`;
    const web = Array.from({ length: 6 }, (_, i) => ({
      url: `https://news.example.com/${i}`, title: `示例公司 2026 年中期报告 报道${i}`, text: home, source: 'direct',
    }));
    const pdf = { url: 'https://file.example.com/report.pdf', title: 'report.pdf', text: pdfText, source: 'pdf' };
    const ctx = buildContext([...web, pdf], 'How much was long-term debt in the 2026 interim report?', {
      totalChars: 32000, perDocChars: 6000, extraQueries: ['interim report long-term debt'],
    });
    expect(ctx).toContain('Long-term debt 7,841 3,210');
  });

  it('记录列表按整行顺序保留，不被词面打分和后段截断吃掉', () => {
    const lines = Array.from({ length: 30 }, (_, i) => `[Journal of Tests] January 202${i % 5} | 第 ${i + 1} 篇关于移民的研究 | 作者 ${i + 1} | 卷 1 期 2 | 页 1-10`);
    const text = `Journal of Tests 2020-2024 文章列表\n${lines.join('\n')}`;
    const out = selectPassages(text, { maxChars: 1200, question: '整理期刊文章表格', flatRecords: true });
    expect(out).toContain('Journal of Tests 2020-2024 文章列表');
    expect(out).toContain('第 1 篇');
    expect(out).toContain('第 3 篇');
    const kept = out.split('\n');
    expect(kept[1]).toBe(lines[0]);
    expect(kept[2]).toBe(lines[1]);
  });

  it('表格题给结构化目录材料优先占位：排在材料 1 且长目录不被普通网页挤掉', () => {
    const lines = Array.from({ length: 45 }, (_, i) => `[Journal of Tests] January 202${i % 5} | Article ${i + 1} on migration and integration | Author ${i + 1} | 卷 1 期 2 | 页 ${i + 1}-${i + 10} | DOI 10.1/${i}`);
    const catalog = {
      url: 'https://openalex.org/sources/S1',
      title: 'Journal of Tests 2020-2024 文章目录（OpenAlex）',
      text: `Journal of Tests 2020-2024 文章列表\n${lines.join('\n')}`,
      source: 'openalex-journal',
    };
    const web = Array.from({ length: 10 }, (_, i) => ({
      url: `https://news.example.com/${i}`, title: `普通报道 ${i}`, text: '普通网页正文，和题目关系不大。'.repeat(300), source: 'direct',
    }));
    const ctx = buildContext([...web, catalog], '整理期刊 2020-2024 年文章表格', { totalChars: 46_000, perDocChars: 7000, preferCatalog: true });
    expect(isCatalogDocSource('openalex-journal')).toBe(true);
    expect(isCatalogDocSource('crossref-journal')).toBe(true);
    expect(isCatalogDocSource('direct')).toBe(false);
    expect(ctx.startsWith('【材料 1】Journal of Tests 2020-2024 文章目录')).toBe(true);
    expect(ctx).toContain(lines[0]);
    expect(ctx).toContain(lines[lines.length - 1]);
    expect(ctx).toContain('普通报道 0');
  });

  it('规划失败时的规则兜底：长英文多跳题按句拆出多个检索面，短题与中文题干仍可用', () => {
    const longQ = 'A senior communications official appointed in early 2026 to lead a U.S. diplomatic public affairs bureau, while maintaining a White House role coordinating national security messaging, works closely with a political figure. This political figure was profiled in a 2026 article by a journalist who shared a prestigious team award for reporting on conflict economies. The award-winning coverage detailed how an insurgent group generated revenue through control of a specific natural resource extraction site. Based on this historical revenue model, what is the projected annual revenue that the group\'s de facto government expects to receive from its most recent long-term extraction contract?';
    const qs = fallbackQueries(longQ);
    expect(qs.length).toBeGreaterThanOrEqual(4);
    expect(qs.length).toBeLessThanOrEqual(6);
    expect(qs[0]).toContain('senior communications official');
    expect(qs.some((q) => q.includes('senior communications official'))).toBe(true);
    expect(qs.some((q) => q.includes('insurgent group generated'))).toBe(true);
    expect(qs.some((q) => q.includes('article journalist'))).toBe(true);
    expect(qs.some((q) => q.includes('projected annual'))).toBe(true);
    // 每条查询都应是短查询，而不是整段 60 字截断
    expect(qs.every((q) => q.length <= 80)).toBe(true);
    expect(fallbackQueries('请根据材料回答：2024年某省粮食总产量是多少？').length).toBeGreaterThanOrEqual(1);
    expect(fallbackQueries('列表题：包含 "migrate" 与 "immigrate" 的文章')).toContain('"migrate"');
  });

  it('按文件头校验图片内容，拦截过期链接返回的 XML/HTML 错误页', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
    expect(detectImageMime(png)).toBe('image/png');
    expect(detectImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe('image/jpeg');
    expect(detectImageMime(Buffer.from('GIF89a....'))).toBe('image/gif');
    expect(detectImageMime(Buffer.from('RIFF0000WEBPxxxx'))).toBe('image/webp');
    expect(detectImageMime(Buffer.from([0x42, 0x4d, 0x00, 0x00]))).toBe('image/bmp');
    expect(detectImageMime(Buffer.from('<?xml version="1.0" encoding="UTF-8"?><Error><Code>AccessDenied</Code></Error>'))).toBe('');
    expect(detectImageMime(Buffer.from('<html><body>403 Forbidden</body></html>'))).toBe('');
    expect(detectImageMime(Buffer.alloc(0))).toBe('');
  });

  it('材料中有带间隔号的作品全称时，把答案里的简称补全（或纠正错写的前缀）', () => {
    expect(completeTitlesFromContext('春秋时期；《逍遥游》。', '课文选自《庄子·逍遥游》'))
      .toBe('春秋时期；《庄子·逍遥游》。');
    expect(completeTitlesFromContext('《庄周·逍遥游》', '课文选自《庄子·逍遥游》'))
      .toBe('《庄子·逍遥游》');
    expect(completeTitlesFromContext('《庄子·逍遥游》', '课文选自《庄子·逍遥游》'))
      .toBe('《庄子·逍遥游》');
  });
});

describe('表格题支持', () => {
  const q = '整理某系列年鉴 2010-2024 年的数据，包括年份、总产量、总导演、冠名商。请以一整个Markdown表格的格式输出整理后的数据，不要拆分。表格中的列名依次为：年份、总产量、总导演、冠名商。';

  it('识别表格题并解析列名', () => {
    expect(isTableQuestion(q)).toBe(true);
    expect(isTableQuestion('普通的简答题，只要一个整数')).toBe(false);
    expect(extractTableColumns(q)).toEqual(['年份', '总产量', '总导演', '冠名商']);
  });

  it('生成逐列定向查询', () => {
    const qs = tableColumnQueries(q);
    expect(qs.length).toBeGreaterThanOrEqual(3);
    expect(qs.join(' ')).toContain('总导演');
    expect(qs.join(' ')).toContain('冠名商');
  });

  it('统计表格完整性并判断是否需要补表', () => {
    const empty = '| 年份 | 总产量 | 总导演 | 冠名商 |\n|---|---|---|---|';
    expect(tableAnswerStats(empty).rows).toBe(0);
    expect(tableAnswerNeedsRetry(empty)).toBe(true);
    const partial = '| 年份 | 总产量 | 总导演 | 冠名商 |\n|---|---|---|---|\n| 2010 | - | 张三 | 某品牌 |\n| 2011 | - | 李四 | 某品牌 |';
    const stats = tableAnswerStats(partial);
    expect(stats.rows).toBe(2);
    expect(stats.emptyColumns).toBe(1);
    expect(tableAnswerNeedsRetry(partial)).toBe(true);
    const full = '| 年份 | 总产量 | 总导演 | 冠名商 |\n|---|---|---|---|\n| 2010 | 120 | 张三 | 某品牌 |\n| 2011 | 135 | 李四 | 某品牌 |';
    expect(tableAnswerNeedsRetry(full)).toBe(false);
  });
});

describe('表格空列识别', () => {
  it('列出整列为空的列名，跳过占位符', () => {
    const table = '| 年份 | 收视率 | 导演 | 冠名商 |\n|---|---|---|---|\n| 2001 | - | 王冼平 | - |\n| 2002 | - | 陈雨露 | - |';
    expect(tableEmptyColumnNames(table)).toEqual(['收视率', '冠名商']);
  });
  it('表头不完整或只有表头时返回空数组', () => {
    expect(tableEmptyColumnNames('| 年份 | 收视率 |\n|---|---|')).toEqual([]);
    expect(tableEmptyColumnNames('')).toEqual([]);
  });
  it('稀疏列：填充率低于阈值时列出列名', () => {
    const table = '| 年份 | 收视率 | 导演 | 冠名商 |\n|---|---|---|---|\n| 2001 | - | 王冼平 | 甲 |\n| 2002 | - | 陈雨露 | 乙 |\n| 2003 | - | 金越 | - |\n| 2004 | - | 袁德旺 | - |';
    expect(tableSparseColumnNames(table)).toEqual(['收视率']);
  });
});

describe('学术文献检索（OpenAlex 通用能力）', () => {
  it('从题面提取期刊名与年份区间', () => {
    const q = 'Please find articles published in the Journal of Applied Physics and the American Journal of Sociology from 2020 to 2024, with titles including "migrate" and "immigrate".';
    expect(extractJournalNames(q)).toEqual(['Journal of Applied Physics', 'American Journal of Sociology']);
    expect(extractYearRange(q)).toEqual({ from: 2020, to: 2024 });
    expect(extractQuotedTerms(q)).toEqual(['migrate', 'immigrate']);
    expect(extractYearRange('统计2015-2024年的数据')).toEqual({ from: 2015, to: 2024 });
    expect(extractJournalNames('普通题目没有期刊')).toEqual([]);
  });

  it('标题关键词匹配覆盖常见词形变化', () => {
    expect(titleMatchesTerms('Internal Migration and Urban Growth', ['migrate', 'immigrate'])).toBe(true);
    expect(titleMatchesTerms('Immigrants and the Welfare State', ['migrate', 'immigrate'])).toBe(true);
    expect(titleMatchesTerms('The Network Society', ['migrate', 'immigrate'])).toBe(false);
  });

  it('还原摘要与月份年份标签', () => {
    expect(reconstructAbstract({ Machine: [0], learning: [1], works: [2] })).toBe('Machine learning works');
    expect(reconstructAbstract(null)).toBe('');
    expect(monthYearLabel('2024-06-01', 2024)).toBe('June 2024');
    expect(monthYearLabel('', 2021)).toBe('2021');
    expect(crossrefMonthYear({ published: { 'date-parts': [[2024, 6, 1]] } })).toEqual({ label: 'June 2024', year: 2024 });
    expect(crossrefMonthYear({ issued: { 'date-parts': [[2020]] } })).toEqual({ label: '2020', year: 2020 });
  });

  it('OpenAlex 超时/缺刊时仅对缺失期刊用 Crossref 补齐目录', async () => {
    const question = 'Please list articles in Journal of Alpha and Journal of Beta from 2020 to 2022 with titles including "migration". Output one Markdown table.';
    expect(extractJournalNames(question)).toEqual(['Journal of Alpha', 'Journal of Beta']);
    const json = (data: unknown, status = 200): Response =>
      new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
    const crossrefUrls: string[] = [];
    const mockFetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('https://api.openalex.org/sources')) {
        if (url.includes('Alpha')) {
          return json({ results: [{ id: 'https://openalex.org/S1', display_name: 'Journal of Alpha', issn_l: '1111-2222' }] });
        }
        return json({ error: 'rate limited' }, 429);
      }
      if (url.startsWith('https://api.openalex.org/works')) {
        return json({
          meta: { count: 1 },
          results: [{
            id: 'https://openalex.org/W1',
            doi: 'https://doi.org/10.1/alpha',
            title: 'Migration and Integration in Alpha',
            publication_date: '2021-03-01',
            publication_year: 2021,
            authorships: [{ author: { display_name: 'Alice Smith' } }],
            biblio: { volume: '10', issue: '2', first_page: '1', last_page: '20' },
          }],
        });
      }
      if (url.startsWith('https://api.crossref.org')) {
        crossrefUrls.push(url);
        if (url.includes('/journals?')) {
          return json({ message: { items: [{ title: 'Journal of Beta', ISSN: ['3333-4444'] }] } });
        }
        if (url.includes('/journals/3333-4444/works')) {
          return json({
            message: {
              'total-results': 1,
              items: [{
                title: ['Migration and Integration in Beta'],
                author: [{ given: 'Bob', family: 'Jones' }],
                volume: '5',
                issue: '1',
                page: '11-30',
                published: { 'date-parts': [[2020, 6]] },
                DOI: '10.1/beta',
              }],
            },
          });
        }
        return json({ message: { items: [] } });
      }
      return json({}, 404);
    });
    vi.stubGlobal('fetch', mockFetch);
    try {
      const docs = await collectScholarDocs(question, [question], { deadline: Date.now() + 8000, log: () => {} });
      expect(docs.map((doc) => doc.source)).toEqual(['openalex-journal', 'crossref-journal']);
      expect(docs[0].title).toContain('Journal of Alpha');
      expect(docs[0].text).toContain('Migration and Integration in Alpha');
      expect(docs[1].title).toContain('Journal of Beta');
      expect(docs[1].text).toContain('Migration and Integration in Beta');
      // 已由 OpenAlex 覆盖的期刊不再重复请求 Crossref
      expect(crossrefUrls.length).toBeGreaterThan(0);
      expect(crossrefUrls.some((url) => url.includes('Alpha'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('DBpedia 实体知识卡（通用能力）', () => {
  it('清理高亮标记与 HTML 实体', () => {
    expect(stripLookupMarkup('<B>Hugo</B> <B>Award</B>')).toBe('Hugo Award');
    expect(stripLookupMarkup('A &amp; B &quot;quoted&quot;')).toBe('A & B "quoted"');
  });

  it('只对英文为主的题面启用', () => {
    expect(isEnglishKnowledgeQuestion('Who is the most recurring Hugo Award winner?')).toBe(true);
    expect(isEnglishKnowledgeQuestion('请统计从2001年到2025年每年的春晚收视率，并说明数据来源')).toBe(false);
    expect(isEnglishKnowledgeQuestion('What is the capital? 请回答')).toBe(false);
  });

  it('从题面提取专有名词短语（引号短语、首字母大写词组、英文短查询）', () => {
    const q = 'Who is the most recurring Hugo Award winner from 2016 to 2022 in the Allegheny County library catalogues?';
    const phrases = extractLookupPhrases(q, ['Hugo Award most wins']);
    expect(phrases[0]).toBe('Hugo Award');
    expect(phrases).toContain('Allegheny County');
    // 含疑问/泛化词的查询不当作实体名；干净的短英文查询可以作为补充
    expect(phrases).not.toContain('Hugo Award most wins');
    expect(extractLookupPhrases('请解释一下。', ['Hugo Award', 'most wins'])).toEqual(['Hugo Award']);
    // 句子开头的疑问词/冠词不会被当成实体
    expect(extractLookupPhrases('The Black Sea is a sea. What is its depth?', [])).toContain('Black Sea');
  });

  it('过滤检索词、占位符与月份尾巴', () => {
    // 引号里的单个小写检索词不是实体
    expect(extractLookupPhrases('find titles including "migrate" and "immigrate"', [])).toEqual([]);
    // 占位符与全大写代号跳过
    expect(extractLookupPhrases('A player (Person A) in Sports Season B won.', [])).toEqual([]);
    expect(extractLookupPhrases('Date format is MM YYYY in the doc.', [])).toEqual([]);
    // 月份不被连接词带进实体名
    expect(extractLookupPhrases('Prime Minister Modi made a visit to the UAE on May 15th.', [])).toEqual(['Prime Minister Modi']);
  });

  it('实体候选需与题面词面高度吻合，并要求覆盖率', () => {
    const context = 'Who is the most recurring Hugo Award winner from 2016 to 2022 in the Allegheny County library catalogues?';
    const entities = pickDbpediaEntities([
      {
        resource: ['http://dbpedia.org/resource/Hugo_Award'],
        label: ['<B>Hugo</B> <B>Award</B>'],
        typeName: ['Award'],
        comment: ['The <B>Hugo</B> <B>Award</B> is an annual literary award.'],
        refCount: ['43'],
      },
      {
        resource: ['http://dbpedia.org/resource/Hugo_Award_for_Best_Dramatic_Presentation'],
        label: ['<B>Hugo</B> <B>Award</B> for Best Dramatic Presentation'],
        refCount: ['18'],
      },
      {
        resource: ['http://dbpedia.org/resource/United_States'],
        label: ['United States'],
        refCount: ['151658'],
      },
    ], context);
    expect(entities.map((item) => item.label)).toEqual(['Hugo Award']);
    expect(entities[0].comment).toBe('The Hugo Award is an annual literary award.');
    expect(entities[0].typeName).toBe('Award');
    // 同一实体多条结果去重
    const dup = pickDbpediaEntities([
      { resource: ['http://dbpedia.org/resource/Hugo_Award'], label: ['Hugo Award'], comment: ['short'] },
      { resource: ['http://dbpedia.org/resource/Hugo_Award'], label: ['Hugo Award'], comment: ['longer description'] },
    ], context);
    expect(dup).toHaveLength(1);
    expect(dup[0].comment).toBe('longer description');
  });

  it('过滤空泛单词与占位符实体', () => {
    const context = 'A senior official works with the White House on policy.';
    const entities = pickDbpediaEntities([
      { resource: ['http://dbpedia.org/resource/White_House'], label: ['White House'], typeName: ['Building'], comment: ['Official residence.'], refCount: ['500'] },
      { resource: ['http://dbpedia.org/resource/White'], label: ['White'], typeName: ['Colour'], comment: ['White is a color.'], refCount: ['90'] },
      { resource: ['http://dbpedia.org/resource/Person_A'], label: ['Person A'], comment: ['placeholder'] },
      { resource: ['http://dbpedia.org/resource/Furthermore'], label: ['Furthermore'] },
    ], context);
    // 有多词命中时单词命中的泛化实体（White）被丢掉
    expect(entities.map((item) => item.label)).toEqual(['White House']);
    const onlySingle = pickDbpediaEntities([
      { resource: ['http://dbpedia.org/resource/China'], label: ['China'], typeName: ['Place'], comment: ['Country in East Asia.'], refCount: ['10000'] },
    ], 'What happened in China in 1997?');
    expect(onlySingle.map((item) => item.label)).toEqual(['China']);
  });
});
