/**
 * core/tools.ts —— 工具注册表 + 带把关的执行流水线（对照 dsh ctx.tools.execute）。
 *
 * 流水线：
 *   tool/call -> tools/pre-execute（权限/去重/额度，可 deny）
 *   -> [串行工具先跑，并行工具并发] tools/execute（around：超时、取消、计时）
 *   -> tools/post-execute（可改写/补充）
 *   -> tool/result（落会话日志 + 通知 UI）
 *
 * 守卫和目标工具解耦：工具不知道有额度，策略也不知道工具怎么实现。
 * 注册表分层：preset 的 tools 是 root tools 的子注册表，可注册/覆盖自己的工具，
 * 但只对绑定该 preset 的 agent 可见（same idea as dsh scoped tool registries）。
 */
import type { Context } from './context.js';
import type { ToolSchema } from './llm.js';
import type { Session } from './session.js';

export interface ToolRuntime {
  ctx: Context;
  callId: string;
  session?: Session;
  signal?: AbortSignal;
}

export type ToolHandler = (args: any, runtime: ToolRuntime) => Promise<string> | string;

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema（type: object） */
  parameters: Record<string, any>;
  execute: ToolHandler;
  /** 同一批调用里能否与其他工具并发，默认 true */
  parallel?: boolean;
  /** 超时毫秒，默认 45000；<=0 表示不限时 */
  timeoutMs?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, any>;
  rawArgs: string;
  parseError?: string;
}

export interface ToolResult {
  callId: string;
  name: string;
  content: string;
  isError: boolean;
  meta: Record<string, any>;
}

export interface ToolDecision {
  action: 'allow' | 'deny' | 'ask';
  reason?: string;
}

export function parseToolCall(raw: any): ToolCall {
  const fn = raw?.function ?? {};
  const id = String(raw?.id ?? '');
  const name = String(fn.name ?? raw?.name ?? '');
  const rawArgs = typeof fn.arguments === 'string'
    ? fn.arguments
    : JSON.stringify(fn.arguments ?? raw?.arguments ?? {});
  if (!rawArgs.trim()) return { id, name, args: {}, rawArgs };
  try {
    const parsed = JSON.parse(rawArgs);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { id, name, args: {}, rawArgs, parseError: '参数必须是 JSON 对象' };
    }
    return { id, name, args: parsed as Record<string, any>, rawArgs };
  } catch (error) {
    return { id, name, args: {}, rawArgs, parseError: error instanceof Error ? error.message : String(error) };
  }
}

/** 把模型偶尔写错的类型顺手掰正（"5" -> 5），并丢掉 schema 之外的参数。 */
export function prepareArgs(
  tool: Pick<ToolDefinition, 'parameters' | 'name'>,
  input: Record<string, any>,
): { args: Record<string, any>; error?: string } {
  const schema = tool.parameters ?? {};
  const properties: Record<string, any> = schema.properties ?? {};
  const args: Record<string, any> = {};
  for (const [key, def] of Object.entries(properties)) {
    if (!(key in input)) continue;
    let value = input[key];
    const type = def?.type;
    if (type === 'integer' || type === 'number') {
      if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
        value = type === 'integer' ? Number.parseInt(value, 10) : Number(value);
      }
    } else if (type === 'boolean') {
      if (value === 'true' || value === 'false') value = value === 'true';
    } else if (type === 'array') {
      if (typeof value === 'string') value = value.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
    }
    args[key] = value;
  }

  const required: string[] = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (args[key] === undefined || args[key] === null || args[key] === '') {
      return { args, error: `缺少必填参数 ${key}` };
    }
  }
  for (const [key, def] of Object.entries(properties)) {
    if (!(key in args)) continue;
    const value = args[key];
    const type = def?.type;
    if (type === 'string' && typeof value !== 'string') return { args, error: `参数 ${key} 必须是字符串` };
    if (type === 'integer' && !(typeof value === 'number' && Number.isInteger(value))) return { args, error: `参数 ${key} 必须是整数` };
    if (type === 'number' && !(typeof value === 'number' && Number.isFinite(value))) return { args, error: `参数 ${key} 必须是数字` };
    if (type === 'boolean' && typeof value !== 'boolean') return { args, error: `参数 ${key} 必须是布尔值` };
    if (type === 'array' && !Array.isArray(value)) return { args, error: `参数 ${key} 必须是数组` };
    if (type === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value))) {
      return { args, error: `参数 ${key} 必须是对象` };
    }
    if (def?.enum && !def.enum.includes(value)) {
      return { args, error: `参数 ${key} 只能是 ${def.enum.join(' / ')} 之一` };
    }
  }
  return { args };
}

function toSchema(tool: ToolDefinition): ToolSchema {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();

  constructor(private readonly parent?: ToolRegistry) {}

  /** 注册工具；同一层重名报错。返回撤销函数（由插件 ctx.effect 负责生命周期）。 */
  register(tool: ToolDefinition): () => void {
    if (!tool?.name) throw new Error('工具必须有 name');
    if (this.tools.has(tool.name)) throw new Error(`工具 ${tool.name} 重复注册`);
    this.tools.set(tool.name, tool);
    return () => {
      if (this.tools.get(tool.name) === tool) this.tools.delete(tool.name);
    };
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name) ?? this.parent?.get(name);
  }

  has(name: string): boolean {
    return Boolean(this.get(name));
  }

  /** 全部可见工具（父层在前，本层覆盖同名）。 */
  entries(): ToolDefinition[] {
    const merged = new Map<string, ToolDefinition>();
    for (const tool of this.parent?.entries() ?? []) merged.set(tool.name, tool);
    for (const [name, tool] of this.tools) merged.set(name, tool);
    return [...merged.values()];
  }

  names(): string[] {
    return this.entries().map((tool) => tool.name);
  }

  schema(): ToolSchema[] | null {
    const all = this.entries();
    return all.length > 0 ? all.map(toSchema) : null;
  }

  describe(): Array<{ name: string; parallel: boolean; timeoutMs: number; description: string }> {
    return this.entries().map((tool) => ({
      name: tool.name,
      parallel: tool.parallel !== false,
      timeoutMs: tool.timeoutMs ?? 45_000,
      description: tool.description,
    }));
  }

  /**
   * 执行一批工具调用。结果严格按输入顺序返回；单个工具失败/被拒绝不会抛异常。
   */
  async runBatch(
    calls: ToolCall[],
    opts: { ctx: Context; session?: Session; signal?: AbortSignal },
  ): Promise<ToolResult[]> {
    const { ctx, session, signal } = opts;
    const results: Array<ToolResult | undefined> = new Array(calls.length);
    const runnable: Array<{ index: number; call: ToolCall; tool: ToolDefinition; args: Record<string, any> }> = [];

    for (let index = 0; index < calls.length; index++) {
      const call = calls[index];
      session?.append('tool/call', { callId: call.id, name: call.name, arguments: call.args });
      ctx.emit('tool/call', call);

      const tool = this.get(call.name);
      if (!tool) {
        const available = this.names().join(', ') || '（无）';
        results[index] = {
          callId: call.id,
          name: call.name,
          content: `没有名为 ${call.name} 的工具。可用工具：${available}`,
          isError: true,
          meta: {},
        };
        continue;
      }
      if (call.parseError) {
        results[index] = {
          callId: call.id,
          name: call.name,
          content: `参数不是合法 JSON（${call.parseError}），请按 schema 重新调用`,
          isError: true,
          meta: {},
        };
        continue;
      }

      const decision = await ctx.waterfall<any>('tools/pre-execute', call, () => ({ action: 'allow' }));
      if (decision && typeof decision === 'object' && decision.action === 'deny') {
        results[index] = {
          callId: call.id,
          name: call.name,
          content: `调用被策略拒绝：${decision.reason ?? '未说明原因'}。请调整策略，或基于已有信息作答。`,
          isError: true,
          meta: { denied: true },
        };
        continue;
      }
      if (decision && typeof decision === 'object' && decision.action === 'ask' && !decision.approved) {
        results[index] = {
          callId: call.id,
          name: call.name,
          content: `调用需要用户批准但未获批准：${decision.reason ?? ''}`,
          isError: true,
          meta: { denied: true },
        };
        continue;
      }

      const prepared = prepareArgs(tool, call.args);
      if (prepared.error) {
        results[index] = {
          callId: call.id,
          name: call.name,
          content: `参数不符合 schema：${prepared.error}。请按工具 schema 重新调用。`,
          isError: true,
          meta: {},
        };
        continue;
      }
      runnable.push({ index, call, tool, args: prepared.args });
    }

    // 串行工具先跑，并行工具并发（dsh：ordered pre, concurrent execute）
    const serial = runnable.filter((item) => item.tool.parallel === false);
    const parallel = runnable.filter((item) => item.tool.parallel !== false);

    const dispatch = async (item: { index: number; call: ToolCall; tool: ToolDefinition; args: Record<string, any> }) => {
      const result = await this.dispatch(item.call, item.tool, item.args, { ctx, session, signal });
      results[item.index] = result;
    };

    for (const item of serial) {
      if (signal?.aborted) break;
      await dispatch(item);
    }
    if (parallel.length > 0 && !signal?.aborted) {
      await Promise.all(parallel.map((item) => dispatch(item)));
    }

    const ordered: ToolResult[] = [];
    for (let index = 0; index < calls.length; index++) {
      const call = calls[index];
      let result = results[index];
      if (!result) {
        result = {
          callId: call.id,
          name: call.name,
          content: signal?.aborted ? '调用已中断' : '未执行',
          isError: true,
          meta: {},
        };
      }
      const posted = await ctx.waterfall<ToolResult>('tools/post-execute', result);
      if (posted && typeof posted === 'object') result = posted;
      session?.append('tool/result', {
        callId: result.callId,
        name: result.name,
        content: result.content,
        isError: result.isError,
      });
      ctx.emit('tool/result', result);
      ordered.push(result);
    }
    return ordered;
  }

  private async dispatch(
    call: ToolCall,
    tool: ToolDefinition,
    args: Record<string, any>,
    runtime: { ctx: Context; session?: Session; signal?: AbortSignal },
  ): Promise<ToolResult> {
    const started = Date.now();
    const payload = { call, tool, args, signal: runtime.signal, session: runtime.session };
    const raw = await runtime.ctx.waterfall<any>('tools/execute', payload, async (p) => {
      try {
        const content = await this.invoke(p.tool, p.args, {
          ctx: runtime.ctx,
          callId: call.id,
          session: runtime.session,
          signal: runtime.signal,
        });
        return { content: String(content ?? ''), isError: false };
      } catch (error) {
        if (isAbortError(error) || runtime.signal?.aborted) {
          return { content: '调用已中断', isError: true };
        }
        return {
          content: `执行出错 ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
          isError: true,
        };
      }
    });
    const content = typeof raw === 'string' ? raw : String(raw?.content ?? '');
    const isError = typeof raw === 'object' && raw !== null ? Boolean(raw.isError) : false;
    return {
      callId: call.id,
      name: call.name,
      content,
      isError,
      meta: { ms: Date.now() - started },
    };
  }

  private async invoke(tool: ToolDefinition, args: Record<string, any>, runtime: ToolRuntime): Promise<string> {
    const timeoutMs = tool.timeoutMs ?? 45_000;
    if (runtime.signal?.aborted) {
      const error = new Error('已中断');
      error.name = 'AbortError';
      throw error;
    }
    if (timeoutMs <= 0) return await tool.execute(args, runtime);

    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`工具 ${tool.name} 执行超时（${timeoutMs}ms）`)), timeoutMs);
      timer.unref?.();
      if (runtime.signal) {
        onAbort = () => {
          const error = new Error('已中断');
          error.name = 'AbortError';
          reject(error);
        };
        runtime.signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([Promise.resolve(tool.execute(args, runtime)), guard]);
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) runtime.signal?.removeEventListener('abort', onAbort);
    }
  }
}
