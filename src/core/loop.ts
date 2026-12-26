/**
 * core/loop.ts —— Agent / AgentLoop / AgentRegistry。
 *
 * dsh 的 turn / step 模型：
 *   step = 一次模型请求 + 它发起的工具调用
 *   turn = 0..n 个 step，从领取用户输入开始，到不再欠工作为止
 *
 * 一轮的形状：
 *   turn/start -> [step/start -> 组装上下文(agent/pre-step) -> 流式请求(llm/stream)
 *                  -> 工具批次(tools/*) -> step/end]* -> agent/turn-stopping
 *                  -> answer/verify -> turn/end
 *
 * 所有关键节点都发事件；UI 只订阅事件，不参与调度。
 * agent-loop 自己也是一个宿主插件（inject 依赖 + apply），整套换掉只改 profile。
 */
import type { Context, Disposer, Plugin } from './context.js';
import type {
  ChatMessage,
  LLMAdapter,
  LLMRequest,
  StreamChunk,
  ToolCallWire,
  ToolSchema,
} from './llm.js';
import type { SystemPrompt } from './prompt.js';
import type { Session, SessionStore } from './session.js';
import { parseToolCall, type ToolRegistry } from './tools.js';

export interface AgentBinding {
  presetId: string;
  ctx: Context;
  release(): Promise<void>;
}

/** presets 服务需要满足的最小接口（由 preset/registry.ts 实现）。 */
export interface PresetBinder {
  bindAgent(presetId?: string): AgentBinding;
  readonly defaultId?: string;
}

export class AgentError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AgentError';
    this.code = code;
  }
}

export interface PreStepPayload {
  agent: Agent;
  session: Session;
  step: number;
  maxSteps: number;
  last: boolean;
  system: string;
  messages: ChatMessage[];
  tools: ToolSchema[] | null;
}

export interface AgentLoopConfig {
  /** 硬上限：preset 可把 maxSteps 调小，但不能超过它 */
  maxSteps: number;
  temperature: number;
  maxTokens?: number;
}

export interface AgentOptions {
  sessionId?: string;
  presetId?: string;
  resume?: boolean;
}

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const error = new Error(typeof reason === 'string' ? reason : '已中断');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError');
}

export class Agent {
  readonly session: Session;
  private binding: AgentBinding;
  private readonly registry: AgentRegistry;
  private running = false;
  private abortController?: AbortController;
  private disposed = false;

  constructor(registry: AgentRegistry, session: Session, binding: AgentBinding) {
    this.registry = registry;
    this.session = session;
    this.binding = binding;
  }

  get ctx(): Context {
    return this.binding.ctx;
  }

  get presetId(): string {
    return this.binding.presetId;
  }

  get busy(): boolean {
    return this.running;
  }

  /** 在当前绑定上运行一个 turn。 */
  async runTurn(text: string, opts: { signal?: AbortSignal } = {}): Promise<string> {
    if (this.disposed) throw new AgentError('agent-disposed', 'Agent 已关闭');
    if (this.running) throw new AgentError('agent-busy', '该 Agent 正在处理上一个问题');
    this.running = true;
    const controller = new AbortController();
    this.abortController = controller;
    const onExternalAbort = () => {
      const error = new Error('已中断');
      error.name = 'AbortError';
      controller.abort(error);
    };
    if (opts.signal) {
      if (opts.signal.aborted) onExternalAbort();
      else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    try {
      return await this.registry.runTurn(this, text, controller.signal);
    } finally {
      opts.signal?.removeEventListener('abort', onExternalAbort);
      this.abortController = undefined;
      this.running = false;
    }
  }

  /** 中断当前 turn（Ctrl+C）。 */
  abort(reason = '用户中断'): void {
    if (!this.abortController) return;
    const error = new Error(reason);
    error.name = 'AbortError';
    this.abortController.abort(error);
  }

  /** 切换 preset：只有会话尚未开始过 turn 时才允许（dsh: agent-preset/locked）。 */
  async selectPreset(presetId: string): Promise<string> {
    if (this.disposed) throw new AgentError('agent-disposed', 'Agent 已关闭');
    if (this.running) throw new AgentError('agent-busy', '当前回合进行中，不能切换 preset');
    const presetService = this.ctx.get<PresetBinder & { list?: unknown }>('presets');
    return this.registry.selectPreset(this, presetService, presetId);
  }

  /** 替换 preset 绑定（由 AgentRegistry.selectPreset 调用，旧绑定由调用方释放）。 */
  replaceBinding(next: AgentBinding): AgentBinding {
    const previous = this.binding;
    this.binding = next;
    return previous;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const binding = this.binding;
    this.registry.forget(this);
    await binding.release();
  }
}

export class AgentRegistry {
  private readonly agents = new Set<Agent>();

  constructor(
    private readonly ctx: Context,
    private readonly config: AgentLoopConfig,
  ) {}

  create(opts: AgentOptions = {}): Agent {
    const store = this.ctx.get<SessionStore>('sessions');
    const presets = this.ctx.get<PresetBinder>('presets');

    let session: Session;
    let presetId: string;
    const wantsResume = opts.resume || Boolean(opts.sessionId);

    if (wantsResume) {
      let sessionId = opts.sessionId;
      if (!sessionId) {
        const latest = store.latest();
        if (!latest) throw new AgentError('session-not-found', '还没有可恢复的会话');
        sessionId = latest.id;
      }
      session = store.load(sessionId);
      const recorded = session.preset();
      presetId = recorded ?? opts.presetId ?? presets.defaultId ?? '';
      if (!presetId) {
        throw new AgentError('agent-preset/no-default', '该会话没有记录 preset，且未指定默认 preset');
      }
      if (!recorded) session.append('agent-preset/selected', { agentPreset: presetId });
    } else {
      session = store.create();
      presetId = opts.presetId ?? presets.defaultId ?? '';
      if (!presetId) {
        throw new AgentError('agent-preset/no-default', '未指定 preset，也没有配置默认 preset');
      }
      // 校验 preset 存在且可用（bindAgent 内部会 resolve）
      const binding = presets.bindAgent(presetId);
      session.append('agent-preset/selected', { agentPreset: binding.presetId });
      presetId = binding.presetId;
      const agent = new Agent(this, session, binding);
      this.agents.add(agent);
      binding.ctx.emit('agent/created', agent);
      return agent;
    }

    const binding = presets.bindAgent(presetId);
    const agent = new Agent(this, session, binding);
    this.agents.add(agent);
    binding.ctx.emit('agent/created', agent);
    return agent;
  }

  resume(sessionId?: string, opts: Omit<AgentOptions, 'resume'> = {}): Agent {
    return this.create({ ...opts, sessionId, resume: true });
  }

  forget(agent: Agent): void {
    this.agents.delete(agent);
  }

  list(): Agent[] {
    return [...this.agents];
  }

  async selectPreset(
    agent: Agent,
    presets: PresetBinder & { list?: unknown; resolvePreset?: (id: string) => any },
    presetId: string,
  ): Promise<string> {
    if (agent.session.hasStartedTurn()) {
      throw new AgentError(
        'agent-preset/locked',
        `本会话已经开始过对话，preset 已锁定（当前 ${agent.presetId}）。用 /new ${presetId} 开一个新会话。`,
      );
    }
    if (agent.presetId === presetId) return presetId;
    // 先解析目标 preset 是否可用，避免释放旧绑定后才发现目标损坏
    if (typeof presets.resolvePreset === 'function') {
      const row = presets.resolvePreset(presetId);
      if (row?.broken) throw new AgentError('agent-preset/invalid', `preset ${presetId} 不可用：${row.broken}`);
    }
    const newBinding = presets.bindAgent(presetId);
    const oldBinding = agent.replaceBinding(newBinding);
    await oldBinding.release();
    agent.session.append('agent-preset/selected', { agentPreset: newBinding.presetId });
    newBinding.ctx.emit('tools/change');
    return newBinding.presetId;
  }

  // ───────────────────────────── turn 执行 ─────────────────────────────

  async runTurn(agent: Agent, text: string, signal: AbortSignal): Promise<string> {
    let ctx = agent.ctx;
    const session = agent.session;
    const record = (type: string, data: Record<string, any> = {}) => {
      const event = session.append(type, data);
      ctx.emit('session/event', session, event);
      return event;
    };

    record('turn/start', { preset: agent.presetId });
    record('user/message', { content: text });
    ctx.emit('turn/start', agent, session);

    let answer = '';
    let reason = 'stop';
    try {
      answer = await this.runSteps(agent, signal);
      const verdict = await ctx.waterfall<any>('answer/verify', { answer, session, agent });
      if (verdict && typeof verdict === 'object' && typeof verdict.answer === 'string') {
        answer = verdict.answer;
      }
    } catch (error) {
      if (isAbortError(error) || signal.aborted) {
        reason = 'cancelled';
        answer = '（已中断）';
      } else {
        reason = 'error';
        answer = `出错了：${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
      }
    }

    record('turn/end', { answer, reason });
    ctx.emit('turn/end', agent, session, reason);
    return answer;
  }

  private modelFor(ctx: Context): string {
    const explicit = this.config as unknown as { model?: string };
    return explicit.model || ctx.optional<string>('model') || ctx.get<LLMAdapter>('llm').model;
  }

  private async runSteps(agent: Agent, signal: AbortSignal): Promise<string> {
    const ctx = agent.ctx;
    const session = agent.session;
    const record = (type: string, data: Record<string, any> = {}) => {
      const event = session.append(type, data);
      ctx.emit('session/event', session, event);
      return event;
    };

    const ceiling = Math.max(1, this.config.maxSteps || 12);
    let maxSteps = ceiling;
    let step = 0;

    for (; step < maxSteps; step++) {
      if (signal.aborted) throw abortError(signal);
      const tools = ctx.get<ToolRegistry>('tools');
      const prompt = ctx.get<SystemPrompt>('systemPrompt');
      const toolSchemas = tools.schema();
      let last = step === maxSteps - 1;
      const payload: PreStepPayload = {
        agent,
        session,
        step,
        maxSteps,
        last,
        system: prompt.assemble(toolSchemas),
        messages: session.deriveMessages(),
        tools: toolSchemas,
      };

      let entered = await ctx.waterfall<PreStepPayload>('agent/pre-step', payload);
      if (!entered || typeof entered !== 'object') entered = payload;
      // 允许 preset 插件（如 guard）在 pre-step 里收紧 maxSteps
      if (typeof entered.maxSteps === 'number' && Number.isFinite(entered.maxSteps) && entered.maxSteps >= 1) {
        const wanted = Math.min(Math.floor(entered.maxSteps), ceiling);
        if (wanted !== maxSteps) {
          maxSteps = wanted;
          last = step === maxSteps - 1;
          entered.last = last;
          entered.maxSteps = maxSteps;
        }
      }

      record('step/start', { step, last });
      ctx.emit('step/start', step, last, agent);

      const request: LLMRequest = {
        model: this.modelFor(ctx),
        messages: [{ role: 'system', content: entered.system }, ...entered.messages],
        tools: entered.tools ?? null,
        temperature: this.config.temperature,
        maxTokens: this.config.maxTokens,
        signal,
      };

      const message = await this.consumeStream(agent, ctx, request);
      record('assistant/message', {
        content: message.content,
        toolCalls: message.toolCalls.length > 0 ? message.toolCalls : undefined,
        reasoning: message.reasoning || undefined,
      });
      ctx.emit('assistant/message', message, agent);

      if (message.toolCalls.length === 0) {
        record('step/end', { step, more: false });
        ctx.emit('step/end', step, false, agent);
        const stopping = await ctx.waterfall<any>('agent/turn-stopping', {
          session,
          answer: message.content,
          agent,
        });
        if (stopping && typeof stopping === 'object' && stopping.continue) {
          record('user/message', { content: String(stopping.continue) });
          continue;
        }
        return message.content;
      }

      const calls = message.toolCalls.map((raw) => parseToolCall(raw));
      await tools.runBatch(calls, { ctx, session, signal });
      record('step/end', { step, more: true });
      ctx.emit('step/end', step, true, agent);
    }

    // 步数用尽：再要一次纯文本总结，别空手交卷（这次不给工具）
    if (signal.aborted) throw abortError(signal);
    record('user/message', {
      content: '（检索预算已用完）请只用上面已经拿到的材料回答。不要再请求工具，没查到的部分直说没查到。',
    });
    const tools = ctx.get<ToolRegistry>('tools');
    const prompt = ctx.get<SystemPrompt>('systemPrompt');
    const payload: PreStepPayload = {
      agent,
      session,
      step,
      maxSteps,
      last: true,
      system: prompt.assemble(tools.schema()),
      messages: session.deriveMessages(),
      tools: null,
    };
    let entered = await ctx.waterfall<PreStepPayload>('agent/pre-step', payload);
    if (!entered || typeof entered !== 'object') entered = payload;

    const request: LLMRequest = {
      model: this.modelFor(ctx),
      messages: [{ role: 'system', content: entered.system }, ...entered.messages],
      tools: null,
      temperature: this.config.temperature,
      maxTokens: this.config.maxTokens,
      signal,
    };
    const message = await this.consumeStream(agent, ctx, request);
    record('assistant/message', {
      content: message.content,
      toolCalls: undefined,
      reasoning: message.reasoning || undefined,
    });
    ctx.emit('assistant/message', message, agent);
    return message.content.trim() || '（材料不足：本轮没有找到能作答的信息。）';
  }

  /** 跑一次流式请求，把 chunk 聚合成 assistant message。 */
  private async consumeStream(
    agent: Agent,
    ctx: Context,
    request: LLMRequest,
  ): Promise<{ content: string; reasoning: string; toolCalls: ToolCallWire[] }> {
    const llm = ctx.get<LLMAdapter>('llm');
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const slots = new Map<number, ToolCallWire>();

    const stream = await ctx.waterfall<AsyncIterable<StreamChunk>>(
      'llm/stream',
      request,
      (req: LLMRequest) => llm.stream(req),
    );

    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue;
      if (chunk.type === 'text') {
        textParts.push(chunk.text);
        ctx.emit('agent/assistant-stream', { type: 'text', text: chunk.text });
      } else if (chunk.type === 'reasoning') {
        reasoningParts.push(chunk.text);
        ctx.emit('agent/assistant-stream', { type: 'reasoning', text: chunk.text });
      } else if (chunk.type === 'tool_call') {
        const index = Number.isInteger(chunk.index) ? chunk.index : 0;
        let slot = slots.get(index);
        if (!slot) {
          slot = { id: '', type: 'function', function: { name: '', arguments: '' } };
          slots.set(index, slot);
        }
        if (chunk.id) slot.id = chunk.id;
        if (chunk.name) slot.function.name = chunk.name;
        if (chunk.args) slot.function.arguments += chunk.args;
      } else if (chunk.type === 'usage') {
        agent.session.addUsage(chunk.promptTokens, chunk.completionTokens);
        ctx.emit('llm/usage', chunk);
      }
    }
    ctx.emit('agent/assistant-stream', { type: 'end' });

    const toolCalls: ToolCallWire[] = [];
    for (const index of [...slots.keys()].sort((a, b) => a - b)) {
      const slot = slots.get(index)!;
      if (!slot.function.name) continue;
      if (!slot.id) slot.id = `call_${index}`;
      toolCalls.push(slot);
    }
    return { content: textParts.join(''), reasoning: reasoningParts.join(''), toolCalls };
  }
}

export interface AgentLoopPluginConfig extends Partial<AgentLoopConfig> {}

/** 宿主插件：提供 ctx.agents 服务。 */
export const agentLoopPlugin: Plugin = {
  name: 'agent-loop',
  inject: ['llm', 'tools', 'systemPrompt', 'sessions', 'presets'],
  apply(ctx, config: AgentLoopPluginConfig = {}) {
    const registry = new AgentRegistry(ctx, {
      maxSteps: Number(config.maxSteps ?? 12),
      temperature: Number(config.temperature ?? 0.3),
      maxTokens: config.maxTokens ? Number(config.maxTokens) : undefined,
    });
    // 运行期读取（selected preset 运行中 reset 等）
    ctx.effect(() => ctx.provide('agents', registry));
  },
};

export type { Disposer };
