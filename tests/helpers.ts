/** 测试公共工具：脚本化的假 LLM、SSE 构造、临时目录。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ChatMessage, LLMAdapter, LLMRequest, StreamChunk } from '../src/core/llm.js';

export interface ScriptStep {
  reasoning?: string;
  text?: string;
  /** 工具调用（JSON 字符串或对象） */
  toolCalls?: Array<{ id?: string; name: string; args?: Record<string, any> | string }>;
  usage?: { promptTokens: number; completionTokens: number };
}

/** 按脚本依次返回响应的 LLM 适配器；脚本用完后重复最后一步。 */
export class ScriptedLLM implements LLMAdapter {
  readonly model = 'scripted-model';
  readonly requests: LLMRequest[] = [];
  private index = 0;
  completeCalls = 0;

  constructor(private readonly script: ScriptStep[]) {}

  private nextStep(): ScriptStep {
    const step = this.script[Math.min(this.index, this.script.length - 1)] ?? { text: '（脚本为空）' };
    this.index++;
    return step;
  }

  stream(req: LLMRequest): AsyncIterable<StreamChunk> {
    this.requests.push(req);
    const step = this.nextStep();
    return (async function* () {
      if (step.reasoning) yield { type: 'reasoning', text: step.reasoning };
      if (step.text) {
        // 分词流式输出，覆盖增量拼接逻辑
        for (let i = 0; i < step.text.length; i += 4) {
          yield { type: 'text', text: step.text.slice(i, i + 4) };
        }
      }
      const calls = step.toolCalls ?? [];
      for (let i = 0; i < calls.length; i++) {
        const call = calls[i];
        const args = typeof call.args === 'string' ? call.args : JSON.stringify(call.args ?? {});
        yield { type: 'tool_call', index: i, id: call.id ?? `call_${i}`, name: call.name, args: '' };
        yield { type: 'tool_call', index: i, args: args.slice(0, Math.ceil(args.length / 2)) };
        if (args.length > 1) yield { type: 'tool_call', index: i, args: args.slice(Math.ceil(args.length / 2)) };
      }
      if (step.usage) yield { type: 'usage', promptTokens: step.usage.promptTokens, completionTokens: step.usage.completionTokens };
      yield { type: 'finish', reason: calls.length > 0 ? 'tool_calls' : 'stop' };
    })();
  }

  async complete(messages: ChatMessage[], _opts?: any): Promise<{ text: string; usage?: { promptTokens: number; completionTokens: number } }> {
    this.completeCalls++;
    this.lastCompleteMessages = messages;
    return { text: '（压缩摘要）', usage: { promptTokens: 10, completionTokens: 5 } };
  }

  lastCompleteMessages: ChatMessage[] = [];
}

/** 把若干 delta 拼成一段 OpenAI 兼容的 SSE 文本。 */
export function sseFromDeltas(deltas: Array<Record<string, any>>, opts: { usage?: Record<string, number>; done?: boolean } = {}): string {
  const lines: string[] = [];
  for (const delta of deltas) {
    const payload: Record<string, any> = { choices: [{ index: 0, delta }] };
    if (opts.usage && delta === deltas[deltas.length - 1]) payload.usage = opts.usage;
    lines.push(`data: ${JSON.stringify(payload)}`);
    lines.push('');
  }
  if (opts.usage && deltas.length === 0) {
    lines.push(`data: ${JSON.stringify({ choices: [], usage: opts.usage })}`);
    lines.push('');
  }
  if (opts.done !== false) lines.push('data: [DONE]');
  lines.push('');
  return lines.join('\n');
}

export function makeTempDir(prefix = 'cwa-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}
