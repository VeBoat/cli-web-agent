/**
 * 宿主插件：core-services —— 提供会话存储、工具注册表（host 层）与系统提示词（host 层）。
 * preset realm 挂载时会各自创建子注册表/子提示词，本层只放跨 preset 共享的基础设施。
 */
import type { Plugin } from '../core/context.js';
import { SystemPrompt } from '../core/prompt.js';
import { SessionStore } from '../core/session.js';
import { ToolRegistry } from '../core/tools.js';
import type { Env } from '../env.js';
import { agentPaths } from '../env.js';

export const coreServicesPlugin: Plugin = {
  name: 'core-services',
  inject: ['env'],
  apply(ctx, config: Record<string, any> = {}) {
    const env = ctx.get<Env>('env');
    const paths = agentPaths(env);
    const sessionsDir = config.sessionsDir ? String(config.sessionsDir) : paths.sessions;

    const sessions = new SessionStore(sessionsDir);
    const tools = new ToolRegistry();
    const systemPrompt = new SystemPrompt();

    ctx.provide('sessions', sessions);
    ctx.provide('tools', tools);
    ctx.provide('systemPrompt', systemPrompt);
  },
};
