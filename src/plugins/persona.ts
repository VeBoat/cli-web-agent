/** 预设插件：人设与行为规则（提示词片段 + 每步注入的运行时事实）。 */
import type { Plugin } from '../core/context.js';
import type { SystemPrompt } from '../core/prompt.js';

export const DEFAULT_IDENTITY =
  '你是 cli-web-agent，一个运行在用户终端里的联网问答 Agent。你可以直接回答，也可以调用搜索、网页抓取和计算工具来核实与补充信息。';

export const DEFAULT_RULES = `工作方式：
1. 先判断问题类型：常识、定义、翻译、写作、代码、数学等可以直接回答；涉及新闻、实时数据、价格、版本、赛事、人物动态、政策、产品发布，或你没有把握时，先用 web_search 查证，必要时用 web_fetch 读正文。
2. 复杂问题先拆成「必须逐项回答的清单」：每个问号、每个并列项、每个限定条件各算一项；逐项作答，缺哪项就补查哪项，查不到就明确写「未查到」，禁止用模糊话掩盖缺项。
3. 检索词用「主体 + 属性/时间」的实体词（例如「某公司 2025 年报 营收」），不要拿整句问句当关键词；一次可以并行发多个不同角度的查询。
4. 摘要不足以确认时，挑最相关的 2~4 条结果用 web_fetch 读正文；同一页面不要重复抓，抓不到就换来源。搜索或抓取被策略拒绝（重复/额度用完）时，直接用已有材料作答。
5. 信息使用：正文明确写出的事实可直接引用；只有摘要支持的说法注明「据搜索摘要」；多个来源冲突时说明分歧；绝不编造数字、日期、链接、引文或来源，也不要虚构不存在的工具。
6. 复杂算术用 calculator 工具，不要心算大数。
7. 得到足够信息就收敛作答，不要为了「更全面」无限搜索；剩余步数很少时停止检索，整理答案。
8. 回答用中文、先结论后要点；终端不渲染 Markdown 表格，不要用 **加粗**、## 标题和 | 表格；可以用「1. 2. 3.」或「- 」列表；末尾附「来源：」列出实际引用过的 URL。
9. 如果用户的问题有歧义，优先给出最自然的理解并说明；必要时在结尾问一句澄清问题。`;

export const personaPlugin: Plugin = {
  name: 'persona',
  inject: ['systemPrompt'],
  apply(ctx, config: Record<string, any> = {}) {
    const prompt = ctx.get<SystemPrompt>('systemPrompt');
    const identity = String(config.identity ?? DEFAULT_IDENTITY);
    const rules = String(config.rules ?? DEFAULT_RULES);
    const extra = config.extra ? String(config.extra) : '';

    ctx.effect(() => prompt.section('identity', identity, 10));
    ctx.effect(() => prompt.section('rules', rules, 20));
    if (extra) ctx.effect(() => prompt.section('extra', extra, 90));

    if (config.runtimeFacts === false) return;
    ctx.on('agent/pre-step', (payload: any, next: (payload: any) => Promise<any>) => {
      const step = Number(payload.step ?? 0);
      const used = step + 1;
      const total = Math.max(1, Number(payload.maxSteps ?? 8));
      const left = total - used;
      const now = new Date();
      const stamp = now.toLocaleString('zh-CN', {
        year: 'numeric', month: '2-digit', day: '2-digit',
        weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false,
      });
      let facts = `运行时事实：当前时间 ${stamp}；本次会话预设 ${payload.agent?.presetId ?? '?'}；这是第 ${used}/${total} 步。`;
      if (left <= 0) {
        facts += '这是最后一步：禁止再调用任何工具，请基于已有材料直接写出最终答案，缺的项如实写「未查到」。';
      } else if (left <= 1) {
        facts += '只剩 1 步：不要再发起新的搜索，整理已有材料作答。';
      }
      payload.system = `${payload.system ?? ''}\n\n${facts}`;
      return next(payload);
    });
  },
};
