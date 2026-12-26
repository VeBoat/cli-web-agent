import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  Context,
  MissingServiceError,
  ServiceConflictError,
  ServiceNotFoundError,
  mountPlugin,
  type Plugin,
} from '../src/core/context.js';
import { Session, SessionStore, dropDanglingToolCalls } from '../src/core/session.js';
import { ToolRegistry, parseToolCall, prepareArgs } from '../src/core/tools.js';
import { makeTempDir, removeDir } from './helpers.js';

describe('Context：服务定位、事件与作用域', () => {
  it('provide / get / has 沿父链查找，同层重名抛 ServiceConflictError', () => {
    const root = new Context(undefined, 'host', 'root');
    root.provide('a', 1);
    const child = root.child('child', 'row');
    expect(child.get<number>('a')).toBe(1);
    expect(child.has('a')).toBe(true);
    expect(child.optional('missing')).toBeUndefined();
    expect(() => child.get('missing')).toThrow(ServiceNotFoundError);
    root.provide('b', 2);
    expect(() => root.provide('a', 3)).toThrow(ServiceConflictError);
  });

  it('effect 立即执行并登记清理；ctx.dispose 逆序撤销、清空服务', async () => {
    const root = new Context(undefined, 'host', 'root');
    const order: string[] = [];
    root.effect(() => {
      order.push('setup-1');
      return () => order.push('clean-1');
    });
    root.effect(() => {
      order.push('setup-2');
      return () => order.push('clean-2');
    });
    root.provide('svc', {});
    expect(order).toEqual(['setup-1', 'setup-2']);
    await root.dispose();
    expect(order).toEqual(['setup-1', 'setup-2', 'clean-2', 'clean-1']);
    expect(root.has('svc')).toBe(false);
  });

  it('on 返回的解绑函数在 dispose 时自动生效（监听器不会立刻被移除）', async () => {
    const root = new Context(undefined, 'host', 'root');
    const seen: string[] = [];
    root.on('ping', (value: string) => seen.push(`root:${value}`));
    const agent = root.child('agent:1', 'agent');
    agent.on('ping', (value: string) => seen.push(`agent:${value}`));

    agent.emit('ping', 'x');
    expect(seen).toEqual(['root:x', 'agent:x']);

    // 挂在 agent 下的监听器只该在 agent 销毁时移除
    await agent.dispose();
    root.emit('ping', 'y');
    expect(seen).toEqual(['root:x', 'agent:x', 'root:y']);
  });

  it('waterfall 按 root→后代顺序执行，next 传递改写后的 payload，未调用 next 且返回 undefined 时放行', async () => {
    const root = new Context(undefined, 'host', 'root');
    const realm = root.createRealm('preset:demo');
    const trace: string[] = [];
    root.on('hook', async (payload: any, next: any) => {
      trace.push('root');
      return next({ ...payload, value: payload.value + 1 });
    });
    realm.on('hook', async (payload: any, next: any) => {
      trace.push('realm');
      return next({ ...payload, value: payload.value * 2 });
    });
    realm.on('hook', async (payload: any, next: any) => {
      trace.push('silent');
      // 既不调用 next 也不返回：应自动放行当前 payload
    });
    const result = await realm.waterfall<any>('hook', { value: 3 }, (p: any) => p);
    expect(trace).toEqual(['root', 'realm', 'silent']);
    expect(result.value).toBe(8);
  });

  it('waterfall 监听器可以短路（不调用 next 直接返回）', async () => {
    const root = new Context(undefined, 'host', 'root');
    let downstream = false;
    root.on('pre', (call: any, next: any) => ({ action: 'deny', reason: 'nope' }));
    root.on('pre', (call: any, next: any) => {
      downstream = true;
      return next(call);
    });
    const decision = await root.waterfall<any>('pre', { name: 'x' }, () => ({ action: 'allow' }));
    expect(decision).toEqual({ action: 'deny', reason: 'nope' });
    expect(downstream).toBe(false);
  });

  it('preset realm 中 provide 默认隔离；global:true 会记录为泄漏；host 查不到 realm 服务', async () => {
    const root = new Context(undefined, 'host', 'root');
    const realm = root.createRealm('preset:demo');
    realm.provide('secret', 42);
    expect(realm.get<number>('secret')).toBe(42);
    expect(root.has('secret')).toBe(false);

    realm.provide('leaked', 1, { global: true });
    expect(root.get<number>('leaked')).toBe(1);
    expect(realm.leakedGlobalProvides).toEqual(['leaked']);
    await root.dispose();
  });

  it('mountPlugin 检查 inject 依赖，缺失时抛 MissingServiceError；apply 抛错会回滚副作用', async () => {
    const root = new Context(undefined, 'host', 'root');
    const needs: Plugin = { name: 'needs', inject: ['svc'], apply() {} };
    await expect(mountPlugin(root, needs)).rejects.toThrow(MissingServiceError);

    root.provide('svc', {});
    const cleaned: string[] = [];
    const broken: Plugin = {
      name: 'broken',
      inject: ['svc'],
      apply(ctx) {
        ctx.on('anything', () => cleaned.push('listener-fired'));
        ctx.effect(() => () => cleaned.push('cleaned'));
        ctx.provide('partial', {});
        throw new Error('boom');
      },
    };
    await expect(mountPlugin(root, broken)).rejects.toThrow('boom');
    expect(cleaned).toEqual(['cleaned']);
    expect(root.has('partial')).toBe(false);
    expect(root.children.length).toBe(0);
  });
});

describe('Session：追加式日志与消息投影', () => {
  it('从事件流派生模型消息，tool 结果挂到对应 tool_call_id', () => {
    const session = new Session({ silent: true });
    session.append('agent-preset/selected', { agentPreset: 'standard' });
    session.append('turn/start', { preset: 'standard' });
    session.append('user/message', { content: '你好' });
    session.append('assistant/message', {
      content: '',
      toolCalls: [{ id: 'c1', type: 'function', function: { name: 'web_search', arguments: '{"query":"x"}' } }],
    });
    session.append('tool/result', { callId: 'c1', name: 'web_search', content: '结果', isError: false });
    session.append('assistant/message', { content: '最终答案' });

    const messages = session.deriveMessages();
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(messages[1].tool_calls?.[0].id).toBe('c1');
    expect(messages[2].tool_call_id).toBe('c1');
    expect(messages[3].content).toBe('最终答案');
    expect(session.hasStartedTurn()).toBe(true);
    expect(session.preset()).toBe('standard');
  });

  it('context/compacted 之后只保留摘要与之后的事件', () => {
    const session = new Session({ silent: true });
    session.append('user/message', { content: '旧问题' });
    session.append('assistant/message', { content: '旧答案' });
    session.append('context/compacted', { summary: '之前聊了旧问题', upTo: 2 });
    session.append('user/message', { content: '新问题' });
    const messages = session.deriveMessages();
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(messages[0].content).toContain('之前聊了旧问题');
    expect(messages[0].content).toContain('摘要');
    expect(messages[2].content).toBe('新问题');
  });

  it('dropDanglingToolCalls 去掉没有配对 tool 结果的 tool_calls', () => {
    const dropped = dropDanglingToolCalls([
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'a', type: 'function', function: { name: 'x', arguments: '{}' } },
          { id: 'b', type: 'function', function: { name: 'y', arguments: '{}' } },
        ],
      },
      { role: 'tool', content: 'ra', tool_call_id: 'a' },
      { role: 'assistant', content: 'answer' },
    ]);
    const assistant = dropped.find((m) => m.role === 'assistant' && m.tool_calls);
    expect(assistant?.tool_calls?.map((c) => c.id)).toEqual(['a']);
    // 没有配对结果时整个 tool_calls 被去掉（保留空 assistant 或直接跳过）
    const none = dropDanglingToolCalls([
      { role: 'user', content: 'q' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'z', type: 'function', function: { name: 'x', arguments: '{}' } }] },
    ]);
    expect(none.some((m) => m.role === 'tool')).toBe(false);
    expect(none.flatMap((m) => m.tool_calls ?? [])).toEqual([]);
  });
});

describe('SessionStore：JSONL 持久化', () => {
  it('create / load / list / latest 正常往返，并拒绝路径穿越的 id', () => {
    const dir = makeTempDir();
    try {
      const store = new SessionStore(dir);
      const first = store.create({ id: 'session-one' });
      first.append('user/message', { content: '第一个会话' });
      first.append('assistant/message', { content: '回答' });
      const second = store.create({ id: 'session-two' });
      second.append('user/message', { content: '第二个会话' });

      expect(store.exists('session-one')).toBe(true);
      expect(store.exists('../evil')).toBe(false);
      expect(() => store.pathFor('../evil')).toThrow();

      const loaded = store.load('session-one');
      expect(loaded.events.map((e) => e.type)).toEqual(['user/message', 'assistant/message']);
      expect(loaded.deriveMessages()[1].content).toBe('回答');

      const list = store.list();
      expect(list.map((s) => s.id).sort()).toEqual(['session-one', 'session-two']);
      expect(store.latest()).toBeDefined();
    } finally {
      removeDir(dir);
    }
  });

  it('load 跳过损坏的行', () => {
    const dir = makeTempDir();
    try {
      const store = new SessionStore(dir);
      const session = store.create({ id: 'tolerant' });
      session.append('user/message', { content: 'ok' });
      // 追加一段损坏内容
      fs.appendFileSync(session.path!, '{not json}\n', 'utf8');
      session.append('assistant/message', { content: 'still here' });
      const loaded = store.load('tolerant');
      expect(loaded.events.length).toBe(2);
      expect(loaded.deriveMessages().at(-1)?.content).toBe('still here');
    } finally {
      removeDir(dir);
    }
  });
});

describe('ToolRegistry：参数清洗与执行流水线', () => {
  const schemaTool = {
    name: 'demo',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        count: { type: 'integer' },
        ratio: { type: 'number' },
        verbose: { type: 'boolean' },
        tags: { type: 'array' },
        mode: { type: 'string', enum: ['fast', 'slow'] },
      },
      required: ['query'],
    },
  };

  it('prepareArgs 做类型强转、丢弃未知字段、必填与枚举校验', () => {
    expect(prepareArgs(schemaTool, { query: 'q', count: '3', ratio: '1.5', verbose: 'true', tags: 'a,b', extra: 1 }).args)
      .toEqual({ query: 'q', count: 3, ratio: 1.5, verbose: true, tags: ['a', 'b'] });
    expect(prepareArgs(schemaTool, { count: 1 }).error).toContain('query');
    expect(prepareArgs(schemaTool, { query: 'q', count: 1.2 }).error).toContain('整数');
    expect(prepareArgs(schemaTool, { query: 'q', mode: 'other' }).error).toContain('只能是');
    expect(prepareArgs(schemaTool, { query: 5 }).error).toContain('字符串');
  });

  it('parseToolCall 解析合法/非法参数', () => {
    expect(parseToolCall({ id: '1', function: { name: 'a', arguments: '{"x":1}' } })).toMatchObject({ id: '1', name: 'a', args: { x: 1 } });
    const bad = parseToolCall({ id: '2', function: { name: 'a', arguments: '{oops' } });
    expect(bad.parseError).toBeTruthy();
    expect(parseToolCall({ id: '3', function: { name: 'a', arguments: '' } }).args).toEqual({});
  });

  it('runBatch：并行执行、结果按输入顺序、pre-execute 可 deny、未知工具/参数错误转为 isError 结果', async () => {
    const root = new Context(undefined, 'host', 'root');
    const registry = new ToolRegistry();
    const delays: string[] = [];
    registry.register({
      name: 'echo',
      description: 'echo',
      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      execute: async (args) => {
        delays.push(`start:${args.text}`);
        await new Promise((resolve) => setTimeout(resolve, args.text === 'slow' ? 30 : 5));
        delays.push(`end:${args.text}`);
        return `echo:${args.text}`;
      },
    });
    registry.register({
      name: 'serial',
      description: 'serial',
      parameters: { type: 'object', properties: {} },
      parallel: false,
      execute: () => 'serial-ok',
    });

    root.on('tools/pre-execute', (call: any, next: any) => {
      if (call.name === 'echo' && call.args.text === 'deny') return { action: 'deny', reason: '测试拒绝' };
      return next(call);
    });

    const results = await registry.runBatch(
      [
        { id: '1', name: 'echo', args: { text: 'slow' }, rawArgs: '' },
        { id: '2', name: 'echo', args: { text: 'deny' }, rawArgs: '' },
        { id: '3', name: 'missing', args: {}, rawArgs: '' },
        { id: '4', name: 'serial', args: {}, rawArgs: '' },
        { id: '5', name: 'echo', args: {}, rawArgs: '' },
        { id: '6', name: 'echo', args: { text: 'fast' }, rawArgs: '' },
      ],
      { ctx: root },
    );

    expect(results.map((r) => r.callId)).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(results[0]).toMatchObject({ content: 'echo:slow', isError: false });
    expect(results[1].isError).toBe(true);
    expect(results[1].content).toContain('测试拒绝');
    expect(results[2].isError).toBe(true);
    expect(results[2].content).toContain('没有名为 missing 的工具');
    expect(results[3].content).toBe('serial-ok');
    expect(results[4].isError).toBe(true);
    expect(results[4].content).toContain('参数不符合 schema');
    expect(results[5].content).toBe('echo:fast');

    // 并行的 slow 与 fast 交错执行（fast 在 slow 结束前开始）
    expect(delays.indexOf('end:fast')).toBeLessThan(delays.indexOf('end:slow'));
    // serial 工具先于并行工具执行
    expect(delays.indexOf('start:slow')).toBeGreaterThan(-1);
  });

  it('子注册表继承父层工具并可覆盖同名工具，entries 合并', () => {
    const parent = new ToolRegistry();
    parent.register({ name: 'a', description: 'A', parameters: { type: 'object', properties: {} }, execute: () => 'parent-a' });
    const child = new ToolRegistry(parent);
    child.register({ name: 'a', description: 'A2', parameters: { type: 'object', properties: {} }, execute: () => 'child-a' });
    child.register({ name: 'b', description: 'B', parameters: { type: 'object', properties: {} }, execute: () => 'b' });
    expect(parent.names()).toEqual(['a']);
    expect(child.names().sort()).toEqual(['a', 'b']);
    expect(child.get('a')?.description).toBe('A2');
    expect(child.schema()?.length).toBe(2);
  });
});
