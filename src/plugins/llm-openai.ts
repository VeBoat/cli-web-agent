/** 宿主插件：模型适配器（OpenAI 兼容协议，默认 DeepSeek 官方 API）。 */
import type { Plugin } from '../core/context.js';
import { OpenAICompatAdapter } from '../core/llm.js';
import type { Env } from '../env.js';

export const llmOpenAIPlugin: Plugin = {
  name: 'llm-openai',
  inject: ['env'],
  apply(ctx, config: Record<string, any> = {}) {
    const env = ctx.get<Env>('env');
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
