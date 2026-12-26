/**
 * 预设插件：planner —— 让 Agent「先想清楚怎么答，再动手」。
 *
 * 1. 在系统提示里追加一段「解题方法」：判断题型 → 拆子问题 → 多角度检索 → 交叉验证 → 自检缺项。
 * 2. 每一步根据最新的用户问题给出确定性的策略提示（时效性、多要点、计算、对比等），
 *    不额外调用模型，不拖慢首字延迟。
 */
import type { Plugin } from '../core/context.js';
import type { SystemPrompt } from '../core/prompt.js';

const METHOD = `解题方法（内部执行，不要把方法本身输出给用户）：
A. 先判断题型：
   - 直接可答：定义、翻译、写作、代码、改写、简单常识 → 直接作答，不必搜索。
   - 必须核实：新闻、实时数据、价格、股价/汇率、版本发布、赛事、人物近况、政策法规、产品参数 → 先 web_search。
   - 需要原文：用户要求引用、细节、条款、完整名单、原文表述 → 搜索结果挑来源 web_fetch 读正文。
   - 需要计算：涉及多步数字运算 → calculator。
B. 拆子问题：把问题拆成必须逐项回答的清单（每个问号、并列项、限定词各算一项），再决定哪些项需要检索。
C. 多角度检索：对复杂问题列出 2~4 个互补的查询角度（例如「主体 + 官方数据」「主体 + 时间」「主体 + 争议/对比」），一次并行发出；不要用同一句话反复搜。
D. 交叉验证：关键数字、日期、结论至少要有摘要或正文支撑；来源冲突时列出分歧与各自口径；查不到就写「未查到」，不要补全。
E. 自检：提交答案前对照清单逐项确认——每项都有出处或明确说明未查到、没有超出材料的推断、没有虚构链接或数字。`;

function latestUserMessage(messages: Array<Record<string, any>>): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === 'user' && typeof message.content === 'string') {
      // 跳过 loop 自己注入的收敛提示
      if (message.content.startsWith('（检索预算已用完）') || message.content.startsWith('（继续）')) continue;
      return message.content;
    }
  }
  return '';
}

export function analyzeQuestion(text: string): string[] {
  const question = String(text ?? '').trim();
  if (!question) return [];
  const hints: string[] = [];

  const timeSensitive = /最新|现在|目前|今天|昨日|昨天|本周|今年|去年|\b20[2-9]\d\b|实时|当前|新闻|发布|上市|股价|市值|汇率|油价|金价|天气|赛程|比分|排名|财报|业绩|季度|月报|年报/.test(question);
  if (timeSensitive) {
    hints.push('这个问题涉及时效或实时信息：请先用 web_search 查证最新情况，注意核对信息的时间。');
  }
  const asksForSource = /原文|引用|出处|来源|条款|全文|细则|官方|公告|名单|列表|参数|配置|价格表|对比表/.test(question);
  if (asksForSource) {
    hints.push('这个问题需要细节或原文：搜索后挑权威来源用 web_fetch 读正文，不要只凭摘要作答。');
  }
  const parts = (question.match(/[？?]/g) ?? []).length;
  const enumerations = (question.match(/以及|分别|各自|还有|另外|和|与|对比|区别|各/g) ?? []).length;
  if (parts >= 2 || enumerations >= 2 || question.length > 80) {
    hints.push('这个问题包含多个要点：先在心里列清单，逐项作答，不要遗漏任何一项。');
  }
  if (/\d+(\.\d+)?\s*[%％]|多少|几倍|增长率|年均|合计|总计|利息|复利|换算/.test(question) && /算|计算|增长率|合计|总计|换算|多少|几倍/.test(question)) {
    hints.push('如果涉及精确数字运算，请使用 calculator，不要心算。');
  }
  return hints;
}

export const plannerPlugin: Plugin = {
  name: 'planner',
  inject: ['systemPrompt'],
  apply(ctx, config: Record<string, any> = {}) {
    const prompt = ctx.get<SystemPrompt>('systemPrompt');
    const method = config.method ? String(config.method) : METHOD;
    ctx.effect(() => prompt.section('method', method, 30));
    if (config.hints === false) return;

    ctx.on('agent/pre-step', (payload: any, next: (payload: any) => Promise<any>) => {
      const text = latestUserMessage(payload.messages ?? []);
      const hints = analyzeQuestion(text);
      if (hints.length > 0) {
        payload.system = `${payload.system ?? ''}\n\n针对当前问题的提示：\n${hints.map((hint) => `- ${hint}`).join('\n')}`;
      }
      return next(payload);
    });
  },
};
