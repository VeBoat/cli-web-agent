import { SystemPrompt } from '../core/prompt.js';
import { SessionStore } from '../core/session.js';
import { ToolRegistry } from '../core/tools.js';
import { agentPaths } from '../env.js';
export const coreServicesPlugin = {
    name: 'core-services',
    inject: ['env'],
    apply(ctx, config = {}) {
        const env = ctx.get('env');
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
//# sourceMappingURL=core-services.js.map