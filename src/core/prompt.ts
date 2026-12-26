/**
 * core/prompt.ts —— 系统提示词组装。
 *
 * dsh 的 ctx.systemPrompt：提示词按片段拼装，片段由各插件贡献（按 order 排序），
 * 工具 schema 也参与组装。加一个能力 = 加一个插件，而不是去改主流程里的字符串。
 *
 * 分层：host 有根 prompt；每个 preset realm 拿到一个子 SystemPrompt（parent 指向 host），
 * 子片段只对绑定该 preset 的 agent 可见。
 */
import type { ToolSchema } from './llm.js';

export interface PromptSection {
  key: string;
  text: string;
  order: number;
  seq: number;
}

export type Disposer = () => void;

export class SystemPrompt {
  private readonly own = new Map<string, PromptSection>();
  private seq = 0;

  constructor(private readonly parent?: SystemPrompt) {}

  /** 注册一个提示词片段；同一层内 key 不能重复。返回撤销函数。 */
  section(key: string, text: string, order = 100): Disposer {
    if (this.own.has(key)) throw new Error(`提示词片段 ${key} 重复注册`);
    this.own.set(key, { key, text: text.trim(), order, seq: this.seq++ });
    return () => {
      this.own.delete(key);
    };
  }

  /** 合并父层与本层片段（同 key 本层覆盖父层），按 order、再按注册顺序排序。 */
  sections(): PromptSection[] {
    const merged = new Map<string, PromptSection>();
    for (const section of this.parent?.sections() ?? []) merged.set(section.key, section);
    for (const section of this.own.values()) merged.set(section.key, section);
    return [...merged.values()].sort((a, b) => a.order - b.order || a.seq - b.seq);
  }

  assemble(tools?: ToolSchema[] | null): string {
    const parts = this.sections()
      .map((section) => section.text)
      .filter(Boolean);
    if (tools && tools.length > 0) {
      const lines = tools.map((schema) => {
        const fn = schema.function;
        const desc = (fn.description || '').split('\n')[0].slice(0, 120);
        return `- ${fn.name}: ${desc}`;
      });
      parts.push(`可用工具（需要时直接调用，参数见 schema）：\n${lines.join('\n')}`);
    }
    return parts.join('\n\n');
  }
}
