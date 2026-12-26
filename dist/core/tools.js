export function parseToolCall(raw) {
    const fn = raw?.function ?? {};
    const id = String(raw?.id ?? '');
    const name = String(fn.name ?? raw?.name ?? '');
    const rawArgs = typeof fn.arguments === 'string'
        ? fn.arguments
        : JSON.stringify(fn.arguments ?? raw?.arguments ?? {});
    if (!rawArgs.trim())
        return { id, name, args: {}, rawArgs };
    try {
        const parsed = JSON.parse(rawArgs);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return { id, name, args: {}, rawArgs, parseError: '参数必须是 JSON 对象' };
        }
        return { id, name, args: parsed, rawArgs };
    }
    catch (error) {
        return { id, name, args: {}, rawArgs, parseError: error instanceof Error ? error.message : String(error) };
    }
}
/** 把模型偶尔写错的类型顺手掰正（"5" -> 5），并丢掉 schema 之外的参数。 */
export function prepareArgs(tool, input) {
    const schema = tool.parameters ?? {};
    const properties = schema.properties ?? {};
    const args = {};
    for (const [key, def] of Object.entries(properties)) {
        if (!(key in input))
            continue;
        let value = input[key];
        const type = def?.type;
        if (type === 'integer' || type === 'number') {
            if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
                value = type === 'integer' ? Number.parseInt(value, 10) : Number(value);
            }
        }
        else if (type === 'boolean') {
            if (value === 'true' || value === 'false')
                value = value === 'true';
        }
        else if (type === 'array') {
            if (typeof value === 'string')
                value = value.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
        }
        args[key] = value;
    }
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const key of required) {
        if (args[key] === undefined || args[key] === null || args[key] === '') {
            return { args, error: `缺少必填参数 ${key}` };
        }
    }
    for (const [key, def] of Object.entries(properties)) {
        if (!(key in args))
            continue;
        const value = args[key];
        const type = def?.type;
        if (type === 'string' && typeof value !== 'string')
            return { args, error: `参数 ${key} 必须是字符串` };
        if (type === 'integer' && !(typeof value === 'number' && Number.isInteger(value)))
            return { args, error: `参数 ${key} 必须是整数` };
        if (type === 'number' && !(typeof value === 'number' && Number.isFinite(value)))
            return { args, error: `参数 ${key} 必须是数字` };
        if (type === 'boolean' && typeof value !== 'boolean')
            return { args, error: `参数 ${key} 必须是布尔值` };
        if (type === 'array' && !Array.isArray(value))
            return { args, error: `参数 ${key} 必须是数组` };
        if (type === 'object' && (typeof value !== 'object' || value === null || Array.isArray(value))) {
            return { args, error: `参数 ${key} 必须是对象` };
        }
        if (def?.enum && !def.enum.includes(value)) {
            return { args, error: `参数 ${key} 只能是 ${def.enum.join(' / ')} 之一` };
        }
    }
    return { args };
}
function toSchema(tool) {
    return {
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    };
}
function isAbortError(error) {
    return Boolean(error && typeof error === 'object' && error.name === 'AbortError');
}
export class ToolRegistry {
    parent;
    tools = new Map();
    constructor(parent) {
        this.parent = parent;
    }
    /** 注册工具；同一层重名报错。返回撤销函数（由插件 ctx.effect 负责生命周期）。 */
    register(tool) {
        if (!tool?.name)
            throw new Error('工具必须有 name');
        if (this.tools.has(tool.name))
            throw new Error(`工具 ${tool.name} 重复注册`);
        this.tools.set(tool.name, tool);
        return () => {
            if (this.tools.get(tool.name) === tool)
                this.tools.delete(tool.name);
        };
    }
    get(name) {
        return this.tools.get(name) ?? this.parent?.get(name);
    }
    has(name) {
        return Boolean(this.get(name));
    }
    /** 全部可见工具（父层在前，本层覆盖同名）。 */
    entries() {
        const merged = new Map();
        for (const tool of this.parent?.entries() ?? [])
            merged.set(tool.name, tool);
        for (const [name, tool] of this.tools)
            merged.set(name, tool);
        return [...merged.values()];
    }
    names() {
        return this.entries().map((tool) => tool.name);
    }
    schema() {
        const all = this.entries();
        return all.length > 0 ? all.map(toSchema) : null;
    }
    describe() {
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
    async runBatch(calls, opts) {
        const { ctx, session, signal } = opts;
        const results = new Array(calls.length);
        const runnable = [];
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
            const decision = await ctx.waterfall('tools/pre-execute', call, () => ({ action: 'allow' }));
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
        const dispatch = async (item) => {
            const result = await this.dispatch(item.call, item.tool, item.args, { ctx, session, signal });
            results[item.index] = result;
        };
        for (const item of serial) {
            if (signal?.aborted)
                break;
            await dispatch(item);
        }
        if (parallel.length > 0 && !signal?.aborted) {
            await Promise.all(parallel.map((item) => dispatch(item)));
        }
        const ordered = [];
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
            const posted = await ctx.waterfall('tools/post-execute', result);
            if (posted && typeof posted === 'object')
                result = posted;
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
    async dispatch(call, tool, args, runtime) {
        const started = Date.now();
        const payload = { call, tool, args, signal: runtime.signal, session: runtime.session };
        const raw = await runtime.ctx.waterfall('tools/execute', payload, async (p) => {
            try {
                const content = await this.invoke(p.tool, p.args, {
                    ctx: runtime.ctx,
                    callId: call.id,
                    session: runtime.session,
                    signal: runtime.signal,
                });
                return { content: String(content ?? ''), isError: false };
            }
            catch (error) {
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
    async invoke(tool, args, runtime) {
        const timeoutMs = tool.timeoutMs ?? 45_000;
        if (runtime.signal?.aborted) {
            const error = new Error('已中断');
            error.name = 'AbortError';
            throw error;
        }
        if (timeoutMs <= 0)
            return await tool.execute(args, runtime);
        let timer;
        let onAbort;
        const guard = new Promise((_, reject) => {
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
        }
        finally {
            if (timer)
                clearTimeout(timer);
            if (onAbort)
                runtime.signal?.removeEventListener('abort', onAbort);
        }
    }
}
//# sourceMappingURL=tools.js.map