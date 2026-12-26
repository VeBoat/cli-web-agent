import { similarity } from '../utils/text.js';
export const guardPlugin = {
    name: 'guard',
    apply(ctx, config = {}) {
        const maxSearch = Number(config.maxSearch ?? 8);
        const maxFetch = Number(config.maxFetch ?? 6);
        const maxSteps = config.maxSteps ? Number(config.maxSteps) : undefined;
        const dedupe = Number(config.dedupe ?? 0.82);
        const state = {
            search: 0,
            fetch: 0,
            queries: [],
            urls: [],
        };
        const reset = () => {
            state.search = 0;
            state.fetch = 0;
            state.queries = [];
            state.urls = [];
        };
        ctx.on('turn/start', reset);
        ctx.on('tools/pre-execute', (call, next) => {
            if (call.name === 'web_search') {
                const raw = String(call.args?.query ?? '').trim();
                for (const previous of state.queries) {
                    if (similarity(raw, previous.raw) >= dedupe) {
                        return {
                            action: 'deny',
                            reason: `「${previous.raw}」刚搜过，结果就在上文，不要重复搜索，直接使用已有结果`,
                        };
                    }
                }
                if (state.search >= maxSearch) {
                    return {
                        action: 'deny',
                        reason: `本轮搜索额度（${maxSearch} 次）已用完，请基于已有结果作答，或说明还缺什么`,
                    };
                }
                state.queries.push({ raw, norm: raw.toLowerCase() });
                state.search += 1;
            }
            else if (call.name === 'web_fetch') {
                const url = String(call.args?.url ?? '').trim();
                if (state.urls.includes(url)) {
                    return { action: 'deny', reason: `${url} 已经抓过了，正文在上文，直接用` };
                }
                if (state.fetch >= maxFetch) {
                    return { action: 'deny', reason: `本轮抓取额度（${maxFetch} 次）已用完，先基于已有材料作答` };
                }
                state.urls.push(url);
                state.fetch += 1;
            }
            return next(call);
        }, { prepend: true });
        // 收紧步数并在系统提示里注入剩余额度，让模型知道自己在预算内工作
        ctx.on('agent/pre-step', (payload, next) => {
            if (maxSteps && Number.isFinite(maxSteps)) {
                payload.maxSteps = Math.max(1, Math.min(Number(payload.maxSteps ?? maxSteps), maxSteps));
            }
            const searchLeft = Math.max(0, maxSearch - state.search);
            const fetchLeft = Math.max(0, maxFetch - state.fetch);
            payload.system = `${payload.system ?? ''}\n\n本轮工具额度：web_search 剩余 ${searchLeft} 次，web_fetch 剩余 ${fetchLeft} 次（被拒绝就不要再试，直接用已有材料）。`;
            return next(payload);
        }, { prepend: true });
    },
};
//# sourceMappingURL=guard.js.map