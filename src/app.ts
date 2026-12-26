/**
 * app.ts —— 宿主装配：加载 profile，把宿主插件依次挂到 root Context 上。
 *
 * 分层（与 dsh 一致）：
 *   root（host）── 服务：env / llm / search / fetcher / sessions / tools / systemPrompt / presets / agents
 *     └─ preset realm ── 子 tools / 子 systemPrompt / 策略插件
 *          └─ agent ctx ── 一个会话的运行实例
 */
import path from 'node:path';

import { Context, mountPlugin, type Plugin } from './core/context.js';
import type { LLMAdapter } from './core/llm.js';
import { AgentRegistry, agentLoopPlugin, type AgentOptions } from './core/loop.js';
import type { SystemPrompt } from './core/prompt.js';
import type { SessionStore } from './core/session.js';
import type { ToolRegistry } from './core/tools.js';
import { Env } from './env.js';
import { PROJECT_ROOT } from './paths.js';
import { coreServicesPlugin } from './plugins/core-services.js';
import { llmOpenAIPlugin } from './plugins/llm-openai.js';
import { presetRegistryPlugin } from './plugins/preset-registry.js';
import { searchServicePlugin } from './plugins/search-service.js';
import { webFetcherPlugin } from './plugins/web-fetcher.js';
import type { PresetRegistry } from './preset/registry.js';
import { loadProfile, type Profile } from './profile.js';
import type { SearchService } from './search/service.js';
import type { Fetcher } from './web/fetcher.js';

export const HOST_PLUGINS: Record<string, Plugin> = {
  'core-services': coreServicesPlugin,
  'llm-openai': llmOpenAIPlugin,
  'search-service': searchServicePlugin,
  'web-fetcher': webFetcherPlugin,
  'preset-registry': presetRegistryPlugin,
  'agent-loop': agentLoopPlugin,
};

export interface AppOptions {
  /** 传入现成的 Env（测试/子命令自定义） */
  env?: Env;
  /** profile 路径或名字（profiles/<name>.yml） */
  profile?: string;
  /** 直接指定 profile 对象（跳过文件读取） */
  profileObject?: Profile;
  cwd?: string;
  rootDir?: string;
  /** 注入自定义 LLM 适配器（测试/离线），提供后将跳过 profile 里的 llm-openai */
  llm?: LLMAdapter;
  /** 覆盖会话存储目录 */
  sessionsDir?: string;
  /** 跳过 preset-registry 与 agent-loop，仅启动基础设施（search/fetch 子命令用） */
  servicesOnly?: boolean;
}

export interface App {
  root: Context;
  env: Env;
  profile: Profile;
  llm: LLMAdapter;
  sessions: SessionStore;
  tools: ToolRegistry;
  systemPrompt: SystemPrompt;
  agents: AgentRegistry;
  search?: SearchService;
  fetcher?: Fetcher;
  presets?: PresetRegistry;
  createAgent(opts?: AgentOptions): ReturnType<AgentRegistry['create']>;
  close(): Promise<void>;
}

export async function createApp(opts: AppOptions = {}): Promise<App> {
  const rootDir = opts.rootDir ?? PROJECT_ROOT;
  const env = opts.env ?? Env.load({ rootDir, cwd: opts.cwd });
  const profile = opts.profileObject ?? loadProfile(opts.profile);

  const root = new Context(undefined, 'host', 'root');
  root.provide('env', env);

  if (opts.llm) {
    root.provide('llm', opts.llm);
    root.provide('model', opts.llm.model);
  }

  try {
    for (const row of profile.plugins) {
      if (row.disabled) continue;
      if (opts.servicesOnly && (row.name === 'preset-registry' || row.name === 'agent-loop')) continue;
      if (opts.llm && row.name === 'llm-openai') continue;

      const plugin = HOST_PLUGINS[row.name];
      if (!plugin) {
        throw new Error(`未知宿主插件 "${row.name}"（可用：${Object.keys(HOST_PLUGINS).join(', ')}）`);
      }
      const config: Record<string, any> = { ...row.config };
      if (row.name === 'core-services' && opts.sessionsDir) {
        config.sessionsDir = opts.sessionsDir;
      }
      if (row.name === 'preset-registry' && opts.rootDir && config.dir && !path.isAbsolute(String(config.dir))) {
        config.dir = path.resolve(rootDir, String(config.dir));
      }
      try {
        await mountPlugin(root, plugin, config, `host:${row.id}`);
      } catch (error) {
        throw new Error(`宿主插件 ${row.name} 挂载失败：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } catch (error) {
    await root.dispose().catch(() => {});
    throw error;
  }

  const llm = root.optional<LLMAdapter>('llm');
  if (!llm) {
    await root.dispose().catch(() => {});
    throw new Error('没有可用的 LLM：请在 .env 中配置 LLM_API_KEY / LLM_BASE_URL / LLM_MODEL，或在 profile 中启用 llm-openai');
  }

  const app = {
    root,
    env,
    profile,
    llm,
    sessions: root.get<SessionStore>('sessions'),
    tools: root.get<ToolRegistry>('tools'),
    systemPrompt: root.get<SystemPrompt>('systemPrompt'),
    agents: root.optional<AgentRegistry>('agents') as AgentRegistry,
    search: root.optional<SearchService>('search'),
    fetcher: root.optional<Fetcher>('fetcher'),
    presets: root.optional<PresetRegistry>('presets'),
    createAgent(agentOpts: AgentOptions = {}) {
      if (!app.agents) throw new Error('agents 服务未启动（需要 preset-registry 与 agent-loop 插件）');
      return app.agents.create(agentOpts);
    },
    async close() {
      if (app.agents) {
        for (const agent of [...app.agents.list()]) {
          try {
            await agent.dispose();
          } catch {
            // 关闭阶段忽略单个 agent 的错误
          }
        }
      }
      await root.dispose();
    },
  };
  return app as App;
}

/** 测试/离线的快捷装配：不需要 preset-registry，直接挂一个 provider 包住 preset。 */
export async function createCoreContext(env: Env, llm?: LLMAdapter): Promise<Context> {
  const root = new Context(undefined, 'host', 'root');
  root.provide('env', env);
  await mountPlugin(root, coreServicesPlugin, {}, 'host:core-services');
  if (llm) {
    root.provide('llm', llm);
    root.provide('model', llm.model);
  } else {
    await mountPlugin(root, llmOpenAIPlugin, {}, 'host:llm-openai');
  }
  return root;
}
