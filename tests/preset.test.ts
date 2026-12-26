import { describe, expect, it } from 'vitest';

import { Context, type Plugin } from '../src/core/context.js';
import { AgentError, AgentRegistry } from '../src/core/loop.js';
import { SystemPrompt } from '../src/core/prompt.js';
import { SessionStore } from '../src/core/session.js';
import { ToolRegistry } from '../src/core/tools.js';
import { mountPreset } from '../src/preset/mount.js';
import { PresetRegistry } from '../src/preset/registry.js';
import { PresetError } from '../src/preset/types.js';
import { validatePresetDefinition } from '../src/preset/definition.js';
import { guardPlugin } from '../src/plugins/guard.js';
import { personaPlugin } from '../src/plugins/persona.js';
import { toolCalculatorPlugin } from '../src/plugins/tools-web.js';
import { ScriptedLLM, makeTempDir, removeDir } from './helpers.js';

function makeHost() {
  const dir = makeTempDir();
  const root = new Context(undefined, 'host', 'root');
  const tools = new ToolRegistry();
  const systemPrompt = new SystemPrompt();
  const sessions = new SessionStore(dir);
  root.provide('tools', tools);
  root.provide('systemPrompt', systemPrompt);
  root.provide('sessions', sessions);
  return { dir, root, tools, systemPrompt, sessions };
}

function expectPresetError(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PresetError);
    expect((error as PresetError).code).toBe(code);
    return;
  }
  throw new Error('应当抛出 PresetError');
}

async function expectPresetErrorAsync(fn: () => Promise<unknown>, code: string) {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PresetError);
    expect((error as PresetError).code).toBe(code);
    return;
  }
  throw new Error('应当抛出 PresetError');
}

const providerPlugin: Plugin = {
  name: 'svc-provider',
  apply(ctx) {
    ctx.provide('foo', { value: 'from-realm' });
  },
};

const consumerPlugin: Plugin = {
  name: 'svc-consumer',
  inject: ['foo', 'tools', 'systemPrompt'],
  apply(ctx) {
    const foo = ctx.get<{ value: string }>('foo');
    const tools = ctx.get<ToolRegistry>('tools');
    const prompt = ctx.get<SystemPrompt>('systemPrompt');
    ctx.effect(() =>
      tools.register({
        name: 'realm_tool',
        description: `uses ${foo.value}`,
        parameters: { type: 'object', properties: {} },
        execute: () => foo.value,
      }),
    );
    ctx.effect(() => prompt.section('realm-note', 'preset 专属提示词', 50));
  },
};

const leakyPlugin: Plugin = {
  name: 'leaky',
  apply(ctx) {
    ctx.provide('shared-secret', 1, { global: true });
  },
};

const lookup = async (name: string): Promise<Plugin | undefined> => {
  const table: Record<string, Plugin> = {
    'svc-provider': providerPlugin,
    'svc-consumer': consumerPlugin,
    leaky: leakyPlugin,
    persona: personaPlugin,
    guard: guardPlugin,
    'tool-calculator': toolCalculatorPlugin,
  };
  return table[name];
};

describe('preset 定义校验', () => {
  it('接受字符串简写与对象行，并补全行 id', () => {
    const def = validatePresetDefinition({
      id: 'demo',
      name: '演示',
      description: 'desc',
      order: 3,
      plugins: ['persona', { name: 'guard', config: { maxSearch: 2 } }, { id: 'calc', name: 'tool-calculator', disabled: true }],
    });
    expect(def.plugins).toEqual([
      { id: 'persona', name: 'persona' },
      { id: 'guard', name: 'guard', config: { maxSearch: 2 }, disabled: false },
      { id: 'calc', name: 'tool-calculator', config: {}, disabled: true },
    ]);
  });

  it('拒绝非法定义并给出 agent-preset/invalid', () => {
    expectPresetError(() => validatePresetDefinition({ plugins: [] }), 'agent-preset/invalid');
    expectPresetError(() => validatePresetDefinition({ id: 'Bad_ID', plugins: [] }), 'agent-preset/invalid');
    expectPresetError(() => validatePresetDefinition({ id: 'ok', plugins: 'persona' }), 'agent-preset/invalid');
    expectPresetError(() => validatePresetDefinition({ id: 'ok', plugins: [{ name: 'a' }, 'a'] }), 'agent-preset/invalid');
    expectPresetError(() => validatePresetDefinition({ id: 'ok', plugins: [{ name: 'a', config: [] }] }), 'agent-preset/invalid');
    expectPresetError(() => validatePresetDefinition({ id: 'ok', plugins: [{ name: 'guard', disabled: 'yes' }] }), 'agent-preset/invalid');
  });
});

describe('mountPreset：隔离域、pending 重试与审计', () => {
  it('先声明的消费者进入 pending，等后面的提供者出现后激活；服务不泄漏到 host', async () => {
    const host = makeHost();
    try {
      const result = await mountPreset(
        host.root,
        {
          id: 'demo',
          plugins: [
            { id: 'consumer', name: 'svc-consumer' },
            { id: 'provider', name: 'svc-provider' },
          ],
        },
        lookup,
      );
      expect(result.ok).toBe(true);
      expect(result.rows.map((r) => [r.id, r.status])).toEqual([
        ['consumer', 'active'],
        ['provider', 'active'],
      ]);
      expect(result.audit).toEqual({ failed: [], pending: [], leaked: [] });

      // realm 内的子注册表/子提示词只对本 preset 可见
      expect(host.tools.names()).toEqual([]);
      expect(host.root.has('foo')).toBe(false);
      const scopeTools = result.scope.get<ToolRegistry>('tools');
      expect(scopeTools.names()).toEqual(['realm_tool']);
      const scopePrompt = result.scope.get<SystemPrompt>('systemPrompt');
      expect(scopePrompt.assemble()).toContain('preset 专属提示词');
      expect(host.systemPrompt.assemble()).not.toContain('preset 专属提示词');

      await host.root.dispose();
    } finally {
      removeDir(host.dir);
    }
  });

  it('未知插件与缺失依赖的行会被标记并进入审计，整体挂载失败后销毁作用域', async () => {
    const host = makeHost();
    try {
      const failed = await mountPreset(host.root, validatePresetDefinition({ id: 'bad1', plugins: ['persona', 'nope'] }), lookup);
      expect(failed.ok).toBe(false);
      expect(failed.rows.find((r) => r.id === 'nope')?.status).toBe('failed');
      expect(failed.rows.find((r) => r.id === 'nope')?.error).toContain('未知插件');
      expect(failed.audit.failed.join('\n')).toContain('nope');
      expect(host.root.children.length).toBe(0);

      const pending = await mountPreset(host.root, validatePresetDefinition({ id: 'bad2', plugins: ['svc-consumer'] }), lookup);
      expect(pending.ok).toBe(false);
      const row = pending.rows.find((r) => r.id === 'svc-consumer');
      expect(row?.status).toBe('failed');
      expect(row?.error).toContain('waiting for');
      expect(pending.audit.pending.join('\n')).toContain('foo');
      expect(host.root.children.length).toBe(0);

      const leaked = await mountPreset(host.root, validatePresetDefinition({ id: 'bad3', plugins: ['leaky'] }), lookup);
      expect(leaked.ok).toBe(false);
      expect(leaked.audit.leaked).toEqual(['shared-secret']);
      const auditRow = leaked.rows.find((r) => r.status === 'failed');
      expect(auditRow?.error).toContain('isolate');
      expect(host.root.has('shared-secret')).toBe(false);
      await host.root.dispose();
    } finally {
      removeDir(host.dir);
    }
  });
});

describe('PresetRegistry：roster、代际与引用计数', () => {
  it('注册即挂载，duplicate 报错，损坏的定义留在 roster 中并带诊断', async () => {
    const host = makeHost();
    try {
      const registry = new PresetRegistry(host.root, { defaultId: 'ok', lookup });
      await registry.register(validatePresetDefinition({ id: 'ok', name: '好的', plugins: ['persona'], order: 2 }));
      await expect(registry.register(validatePresetDefinition({ id: 'ok', plugins: [] }))).rejects.toMatchObject({ code: 'agent-preset/duplicate' });

      // 挂载失败的定义不抛错，而是留在 roster 里并带诊断
      await registry.register(validatePresetDefinition({ id: 'broken', plugins: ['nope'] }));
      const brokenRow = registry.list().find((r) => r.id === 'broken');
      expect(brokenRow?.broken).toContain('nope');
      expect(brokenRow?.rows?.find((r) => r.id === 'nope')?.status).toBe('failed');
      await expectPresetErrorAsync(async () => registry.bindAgent('broken'), 'agent-preset/invalid');

      // resolvePreset 错误码
      expectPresetError(() => registry.resolvePreset('missing'), 'agent-preset/not-found');

      const noDefault = new PresetRegistry(host.root, { lookup });
      expectPresetError(() => noDefault.resolvePreset(), 'agent-preset/no-default');

      registry.close();
      await host.root.dispose();
    } finally {
      removeDir(host.dir);
    }
  });

  it('代际：注销定义后旧代际 retire，已有绑定保留插件树，最后一个引用释放才销毁', async () => {
    const host = makeHost();
    try {
      const registry = new PresetRegistry(host.root, { lookup });
      const unregister = await registry.register(
        validatePresetDefinition({
          id: 'gen',
          plugins: ['svc-provider', 'svc-consumer', 'persona', 'guard', 'tool-calculator'],
        }),
      );
      const a = registry.bindAgent('gen');
      const b = registry.bindAgent('gen');
      expect(registry.inspectCompositions().find((g) => g.id === 'gen')).toMatchObject({ users: 2, retired: false });

      await unregister();
      expect(registry.has('gen')).toBe(false);
      // 旧绑定仍然可用：工具仍在、能读取 realm 服务
      expect(a.ctx.get<ToolRegistry>('tools').names()).toContain('realm_tool');
      expect(a.ctx.get<SystemPrompt>('systemPrompt').assemble()).toContain('preset 专属提示词');
      expect(b.ctx.get<{ value: string }>('foo').value).toBe('from-realm');
      const retired = registry.inspectCompositions().find((g) => g.id === 'gen');
      expect(retired).toMatchObject({ users: 2, retired: true });

      await a.release();
      expect(registry.inspectCompositions().find((g) => g.id === 'gen')).toMatchObject({ users: 1, retired: true });
      await b.release();
      // 最后一个引用释放后旧代际被回收
      expect(registry.inspectCompositions().find((g) => g.id === 'gen')).toBeUndefined();
      await host.root.dispose();
    } finally {
      removeDir(host.dir);
    }
  });
});

describe('AgentRegistry 与 preset 绑定（dsh 的锁定语义）', () => {
  it('首个 turn 之前可切换 preset；对话开始后锁定；新会话可用其它 preset', async () => {
    const host = makeHost();
    try {
      const llm = new ScriptedLLM([{ text: '你好，我是脚本模型。' }]);
      host.root.provide('llm', llm);
      host.root.provide('model', llm.model);

      const presets = new PresetRegistry(host.root, { defaultId: 'chatty', lookup });
      await presets.register(validatePresetDefinition({ id: 'chatty', plugins: ['persona'] }));
      await presets.register(validatePresetDefinition({ id: 'calc', plugins: ['persona', 'guard', 'tool-calculator'] }));
      host.root.provide('presets', presets);

      const agents = new AgentRegistry(host.root, { maxSteps: 4, temperature: 0.2 });

      const agent = agents.create();
      expect(agent.presetId).toBe('chatty');
      expect(agent.session.preset()).toBe('chatty');

      // 尚未开始 turn：可以切换
      await agents.selectPreset(agent, presets, 'calc');
      expect(agent.presetId).toBe('calc');
      expect(agent.ctx.get<ToolRegistry>('tools').names()).toEqual(['calculator']);

      // 运行一轮后锁定
      const answer = await agent.runTurn('1+1 等于几？');
      expect(answer).toContain('脚本模型');
      expect(agent.session.events.some((e) => e.type === 'turn/end')).toBe(true);
      expect(agent.session.hasStartedTurn()).toBe(true);

      await expect(async () => agent.selectPreset('chatty')).rejects.toMatchObject({ code: 'agent-preset/locked' });
      // 新会话可以指定别的 preset
      const fresh = agents.create({ presetId: 'chatty' });
      expect(fresh.presetId).toBe('chatty');

      // 恢复会话时沿用日志中记录的 preset
      await agent.dispose();
      const resumed = agents.resume(agent.session.id);
      expect(resumed.session.id).toBe(agent.session.id);
      expect(resumed.presetId).toBe('calc');

      // 不存在的 preset
      await expect(async () => agents.create({ presetId: 'nope' })).rejects.toMatchObject({ code: 'agent-preset/not-found' });

      await resumed.dispose();
      await fresh.dispose();
      presets.close();
      await host.root.dispose();
    } finally {
      removeDir(host.dir);
    }
  });
});
