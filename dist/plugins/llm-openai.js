import { OpenAICompatAdapter } from '../core/llm.js';
export const llmOpenAIPlugin = {
    name: 'llm-openai',
    inject: ['env'],
    apply(ctx, config = {}) {
        const env = ctx.get('env');
        const baseUrl = String(config.baseUrl || env.get('LLM_BASE_URL', 'https://api.deepseek.com'));
        const apiKey = String(config.apiKey || env.get('LLM_API_KEY', ''));
        const model = String(config.model || env.get('LLM_MODEL', 'deepseek-v4-flash'));
        const timeoutMs = Number(config.timeoutMs ?? env.number('LLM_TIMEOUT_MS', 120_000));
        const adapter = new OpenAICompatAdapter({ baseUrl, apiKey, model, timeoutMs });
        ctx.provide('llm', adapter);
        ctx.provide('model', model);
        ctx.emit('llm/ready', model, baseUrl);
    },
};
//# sourceMappingURL=llm-openai.js.map