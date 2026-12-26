import { parseToolCall } from './tools.js';
export class AgentError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.name = 'AgentError';
        this.code = code;
    }
}
function abortError(signal) {
    const reason = signal?.reason;
    if (reason instanceof Error && reason.name === 'AbortError')
        return reason;
    const error = new Error(typeof reason === 'string' ? reason : '已中断');
    error.name = 'AbortError';
    return error;
}
function isAbortError(error) {
    return Boolean(error && typeof error === 'object' && error.name === 'AbortError');
}
export class Agent {
    session;
    binding;
    registry;
    running = false;
    abortController;
    disposed = false;
    constructor(registry, session, binding) {
        this.registry = registry;
        this.session = session;
        this.binding = binding;
    }
    get ctx() {
        return this.binding.ctx;
    }
    get presetId() {
        return this.binding.presetId;
    }
    get busy() {
        return this.running;
    }
    /** 在当前绑定上运行一个 turn。 */
    async runTurn(text, opts = {}) {
        if (this.disposed)
            throw new AgentError('agent-disposed', 'Agent 已关闭');
        if (this.running)
            throw new AgentError('agent-busy', '该 Agent 正在处理上一个问题');
        this.running = true;
        const controller = new AbortController();
        this.abortController = controller;
        const onExternalAbort = () => {
            const error = new Error('已中断');
            error.name = 'AbortError';
            controller.abort(error);
        };
        if (opts.signal) {
            if (opts.signal.aborted)
                onExternalAbort();
            else
                opts.signal.addEventListener('abort', onExternalAbort, { once: true });
        }
        try {
            return await this.registry.runTurn(this, text, controller.signal);
        }
        finally {
            opts.signal?.removeEventListener('abort', onExternalAbort);
            this.abortController = undefined;
            this.running = false;
        }
    }
    /** 中断当前 turn（Ctrl+C）。 */
    abort(reason = '用户中断') {
        if (!this.abortController)
            return;
        const error = new Error(reason);
        error.name = 'AbortError';
        this.abortController.abort(error);
    }
    /** 切换 preset：只有会话尚未开始过 turn 时才允许（dsh: agent-preset/locked）。 */
    async selectPreset(presetId) {
        if (this.disposed)
            throw new AgentError('agent-disposed', 'Agent 已关闭');
        if (this.running)
            throw new AgentError('agent-busy', '当前回合进行中，不能切换 preset');
        const presetService = this.ctx.get('presets');
        return this.registry.selectPreset(this, presetService, presetId);
    }
    /** 替换 preset 绑定（由 AgentRegistry.selectPreset 调用，旧绑定由调用方释放）。 */
    replaceBinding(next) {
        const previous = this.binding;
        this.binding = next;
        return previous;
    }
    async dispose() {
        if (this.disposed)
            return;
        this.disposed = true;
        const binding = this.binding;
        this.registry.forget(this);
        await binding.release();
    }
}
export class AgentRegistry {
    ctx;
    config;
    agents = new Set();
    constructor(ctx, config) {
        this.ctx = ctx;
        this.config = config;
    }
    create(opts = {}) {
        const store = this.ctx.get('sessions');
        const presets = this.ctx.get('presets');
        let session;
        let presetId;
        const wantsResume = opts.resume || Boolean(opts.sessionId);
        if (wantsResume) {
            let sessionId = opts.sessionId;
            if (!sessionId) {
                const latest = store.latest();
                if (!latest)
                    throw new AgentError('session-not-found', '还没有可恢复的会话');
                sessionId = latest.id;
            }
            session = store.load(sessionId);
            const recorded = session.preset();
            presetId = recorded ?? opts.presetId ?? presets.defaultId ?? '';
            if (!presetId) {
                throw new AgentError('agent-preset/no-default', '该会话没有记录 preset，且未指定默认 preset');
            }
            if (!recorded)
                session.append('agent-preset/selected', { agentPreset: presetId });
        }
        else {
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
    resume(sessionId, opts = {}) {
        return this.create({ ...opts, sessionId, resume: true });
    }
    forget(agent) {
        this.agents.delete(agent);
    }
    list() {
        return [...this.agents];
    }
    async selectPreset(agent, presets, presetId) {
        if (agent.session.hasStartedTurn()) {
            throw new AgentError('agent-preset/locked', `本会话已经开始过对话，preset 已锁定（当前 ${agent.presetId}）。用 /new ${presetId} 开一个新会话。`);
        }
        if (agent.presetId === presetId)
            return presetId;
        // 先解析目标 preset 是否可用，避免释放旧绑定后才发现目标损坏
        if (typeof presets.resolvePreset === 'function') {
            const row = presets.resolvePreset(presetId);
            if (row?.broken)
                throw new AgentError('agent-preset/invalid', `preset ${presetId} 不可用：${row.broken}`);
        }
        const newBinding = presets.bindAgent(presetId);
        const oldBinding = agent.replaceBinding(newBinding);
        await oldBinding.release();
        agent.session.append('agent-preset/selected', { agentPreset: newBinding.presetId });
        newBinding.ctx.emit('tools/change');
        return newBinding.presetId;
    }
    // ───────────────────────────── turn 执行 ─────────────────────────────
    async runTurn(agent, text, signal) {
        let ctx = agent.ctx;
        const session = agent.session;
        const record = (type, data = {}) => {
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
            const verdict = await ctx.waterfall('answer/verify', { answer, session, agent });
            if (verdict && typeof verdict === 'object' && typeof verdict.answer === 'string') {
                answer = verdict.answer;
            }
        }
        catch (error) {
            if (isAbortError(error) || signal.aborted) {
                reason = 'cancelled';
                answer = '（已中断）';
            }
            else {
                reason = 'error';
                answer = `出错了：${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`;
            }
        }
        record('turn/end', { answer, reason });
        ctx.emit('turn/end', agent, session, reason);
        return answer;
    }
    modelFor(ctx) {
        const explicit = this.config;
        return explicit.model || ctx.optional('model') || ctx.get('llm').model;
    }
    async runSteps(agent, signal) {
        const ctx = agent.ctx;
        const session = agent.session;
        const record = (type, data = {}) => {
            const event = session.append(type, data);
            ctx.emit('session/event', session, event);
            return event;
        };
        const ceiling = Math.max(1, this.config.maxSteps || 12);
        let maxSteps = ceiling;
        let step = 0;
        for (; step < maxSteps; step++) {
            if (signal.aborted)
                throw abortError(signal);
            const tools = ctx.get('tools');
            const prompt = ctx.get('systemPrompt');
            const toolSchemas = tools.schema();
            let last = step === maxSteps - 1;
            const payload = {
                agent,
                session,
                step,
                maxSteps,
                last,
                system: prompt.assemble(toolSchemas),
                messages: session.deriveMessages(),
                tools: toolSchemas,
            };
            let entered = await ctx.waterfall('agent/pre-step', payload);
            if (!entered || typeof entered !== 'object')
                entered = payload;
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
            const request = {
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
                const stopping = await ctx.waterfall('agent/turn-stopping', {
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
        if (signal.aborted)
            throw abortError(signal);
        record('user/message', {
            content: '（检索预算已用完）请只用上面已经拿到的材料回答。不要再请求工具，没查到的部分直说没查到。',
        });
        const tools = ctx.get('tools');
        const prompt = ctx.get('systemPrompt');
        const payload = {
            agent,
            session,
            step,
            maxSteps,
            last: true,
            system: prompt.assemble(tools.schema()),
            messages: session.deriveMessages(),
            tools: null,
        };
        let entered = await ctx.waterfall('agent/pre-step', payload);
        if (!entered || typeof entered !== 'object')
            entered = payload;
        const request = {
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
    async consumeStream(agent, ctx, request) {
        const llm = ctx.get('llm');
        const textParts = [];
        const reasoningParts = [];
        const slots = new Map();
        const stream = await ctx.waterfall('llm/stream', request, (req) => llm.stream(req));
        for await (const chunk of stream) {
            if (!chunk || typeof chunk !== 'object')
                continue;
            if (chunk.type === 'text') {
                textParts.push(chunk.text);
                ctx.emit('agent/assistant-stream', { type: 'text', text: chunk.text });
            }
            else if (chunk.type === 'reasoning') {
                reasoningParts.push(chunk.text);
                ctx.emit('agent/assistant-stream', { type: 'reasoning', text: chunk.text });
            }
            else if (chunk.type === 'tool_call') {
                const index = Number.isInteger(chunk.index) ? chunk.index : 0;
                let slot = slots.get(index);
                if (!slot) {
                    slot = { id: '', type: 'function', function: { name: '', arguments: '' } };
                    slots.set(index, slot);
                }
                if (chunk.id)
                    slot.id = chunk.id;
                if (chunk.name)
                    slot.function.name = chunk.name;
                if (chunk.args)
                    slot.function.arguments += chunk.args;
            }
            else if (chunk.type === 'usage') {
                agent.session.addUsage(chunk.promptTokens, chunk.completionTokens);
                ctx.emit('llm/usage', chunk);
            }
        }
        ctx.emit('agent/assistant-stream', { type: 'end' });
        const toolCalls = [];
        for (const index of [...slots.keys()].sort((a, b) => a - b)) {
            const slot = slots.get(index);
            if (!slot.function.name)
                continue;
            if (!slot.id)
                slot.id = `call_${index}`;
            toolCalls.push(slot);
        }
        return { content: textParts.join(''), reasoning: reasoningParts.join(''), toolCalls };
    }
}
/** 宿主插件：提供 ctx.agents 服务。 */
export const agentLoopPlugin = {
    name: 'agent-loop',
    inject: ['llm', 'tools', 'systemPrompt', 'sessions', 'presets'],
    apply(ctx, config = {}) {
        const registry = new AgentRegistry(ctx, {
            maxSteps: Number(config.maxSteps ?? 12),
            temperature: Number(config.temperature ?? 0.3),
            maxTokens: config.maxTokens ? Number(config.maxTokens) : undefined,
        });
        // 运行期读取（selected preset 运行中 reset 等）
        ctx.effect(() => ctx.provide('agents', registry));
    },
};
//# sourceMappingURL=loop.js.map