/**
 * 预设插件：compaction —— 上下文压力处理：先剪旧工具输出，再让模型摘要素，长会话不撞窗口。
 * 挂在 agent/pre-step 瀑布钩子上：压缩只改发给模型的消息投影，不改 loop。
 */
import type { Plugin } from '../core/context.js';
import type { LLMAdapter } from '../core/llm.js';
import type { Session } from '../core/session.js';

function messagesSize(messages: Array<Record<string, any>>): number {
  let size = 0;
  for (const message of messages) {
    size += String(message.content ?? '').length;
    if (message.tool_calls) size += JSON.stringify(message.tool_calls).length;
  }
  return size;
}

function pruneToolOutputs(messages: Array<Record<string, any>>, keep: number): Array<Record<string, any>> {
  const toolIndexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'tool') toolIndexes.push(i);
  }
  const stale = new Set(keep > 0 ? toolIndexes.slice(0, Math.max(0, toolIndexes.length - keep)) : toolIndexes);
  return messages.map((message, index) => {
    if (!stale.has(index)) return message;
    const content = String(message.content ?? '');
    if (content.length <= 400) return message;
    return { ...message, content: `${content.slice(0, 200)}\n…（上下文压缩：后续已省略）` };
  });
}

function cutSeq(session: Session, keepRecent: number): number {
  if (session.events.length <= keepRecent + 2) return 0;
  const target = session.events[session.events.length - keepRecent];
  return target ? target.seq - 1 : 0;
}

function digest(session: Session, cut: number): string {
  const lines: string[] = [];
  for (const event of session.events) {
    if (event.seq > cut) break;
    if (event.type === 'user/message') {
      lines.push(`用户：${String(event.data.content ?? '').slice(0, 400)}`);
    } else if (event.type === 'assistant/message') {
      const content = String(event.data.content ?? '').trim();
      if (content) lines.push(`助手：${content.slice(0, 600)}`);
    } else if (event.type === 'tool/result') {
      lines.push(`[${event.data.name}] ${String(event.data.content ?? '').slice(0, 300)}`);
    }
  }
  return lines.join('\n');
}

export const compactionPlugin: Plugin = {
  name: 'compaction',
  inject: ['llm'],
  apply(ctx, config: Record<string, any> = {}) {
    const maxChars = Number(config.maxChars ?? 48_000);
    const keepRecentEvents = Number(config.keepRecentEvents ?? 10);
    const keepToolOutputs = Number(config.keepToolOutputs ?? 3);

    ctx.on('agent/pre-step', async (payload: any, next: (payload: any) => Promise<any>) => {
      const session: Session | undefined = payload.session;
      const messages: Array<Record<string, any>> = payload.messages ?? [];
      const size = messagesSize(messages);
      if (!session || size <= maxChars) return next(payload);

      const pruned = pruneToolOutputs(messages, keepToolOutputs);
      if (messagesSize(pruned) <= maxChars) {
        payload.messages = pruned;
        return next(payload);
      }

      const cut = cutSeq(session, keepRecentEvents);
      if (cut <= 0) {
        payload.messages = pruned;
        return next(payload);
      }

      try {
        const llm = ctx.get<LLMAdapter>('llm');
        const text = digest(session, cut).slice(0, 12_000);
        const result = await llm.complete(
          [
            {
              role: 'system',
              content: '把下面的对话压成一段中文事实摘要：保留用户目标、已确认的结论、关键 URL 和数字、尚未解决的问题。不要寒暄，不超过 400 字。',
            },
            { role: 'user', content: text },
          ],
          { maxTokens: 600, temperature: 0.2, signal: AbortSignal.timeout(30_000) },
        );
        const summary = result.text.trim();
        if (!summary) {
          payload.messages = pruned;
          return next(payload);
        }
        if (result.usage) session.addUsage(result.usage.promptTokens, result.usage.completionTokens);
        session.append('context/compacted', { summary, upTo: cut });
        ctx.emit('context/compacted', summary, session);
        payload.messages = session.deriveMessages();
      } catch {
        payload.messages = pruned;
      }
      return next(payload);
    });
  },
};
