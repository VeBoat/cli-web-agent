/**
 * core/context.ts —— DSH(Cordis) 风格的极简内核。
 *
 * 设计对照 DeepSeek Harness 的 Cordis：
 *   1. 一切皆插件：模型适配器、工具注册表、会话、循环、UI 都是挂在 Context 上的插件；
 *   2. 服务定位：ctx.provide / ctx.get，子上下文沿父链查找服务；
 *   3. 事件：emit / waterfall，监听器只在「自己的作用域及其后代」内生效；
 *   4. 可逆副作用：ctx.effect / ctx.on 在插件卸载时自动撤销（Scope 逆序回滚）；
 *   5. 作用域隔离：preset 是独立 realm，私有服务不会泄漏到 host；显式 global 提供会被审计捕获。
 *
 * 与 dsh 的差异（有意保持极简）：
 *   - 不做 Loader 热重载、不做 fiber 级并发调度，挂载即 await apply()；
 *   - 事件链按作用域路径 root -> ... -> emitter 收集，同一 realm 内的行插件共享事件监听；
 *   - 保留 dsh 的两个关键语义：inject 依赖检查、预设作用域隔离（服务不泄漏到 host）。
 */

export type Disposer = () => void | Promise<void>;
export type EventListener = (...args: any[]) => any;

export interface Plugin {
  /** 插件名，只用于日志/错误信息 */
  readonly name: string;
  /** 依赖的服务名；挂载前必须已存在 */
  readonly inject?: readonly string[];
  apply(ctx: Context, config: Record<string, any>): void | Promise<void>;
}

export class ServiceNotFoundError extends Error {
  readonly service: string;
  readonly scope: string;
  constructor(service: string, scope: string) {
    super(`没有服务 "${service}"（scope=${scope}）。检查插件顺序：提供者要先于消费者挂载。`);
    this.name = 'ServiceNotFoundError';
    this.service = service;
    this.scope = scope;
  }
}

export class ServiceConflictError extends Error {
  readonly service: string;
  constructor(service: string, scope: string) {
    super(`服务 "${service}" 在作用域 ${scope} 中已被占用`);
    this.name = 'ServiceConflictError';
    this.service = service;
  }
}

export class MissingServiceError extends Error {
  readonly plugin: string;
  readonly missing: string[];
  constructor(plugin: string, missing: string[], scope: string) {
    super(
      `插件 ${plugin} 依赖服务 [${missing.join(', ')}]，但在作用域 ${scope} 中不存在` +
      `（检查插件顺序或 preset 配置）`,
    );
    this.name = 'MissingServiceError';
    this.plugin = plugin;
    this.missing = missing;
  }
}

export type ContextKind = 'root' | 'realm' | 'row' | 'agent';

export class Context {
  readonly parent?: Context;
  readonly kind: ContextKind;
  readonly label: string;
  /** 自己的服务存储。子上下文沿 parent 链查找。 */
  readonly services = new Map<string, unknown>();
  readonly children: Context[] = [];
  /** 本 ctx 直接持有的事件监听器（row 插件的监听器会被重定向到 realm/host，见 listenerTarget） */
  private readonly listeners = new Map<string, EventListener[]>();
  private readonly disposers: Array<() => void | Promise<void>> = [];
  private _disposed = false;
  /** preset realm 中有人调用 provide(..., {global:true}) 时记录，审计会拒绝这种泄漏 */
  readonly leakedGlobalProvides: string[] = [];
  /** 根 ctx 上的错误日志，便于 doctor / 测试检查 */
  readonly errorLog: string[] = [];

  constructor(parent?: Context, label = 'host', kind: ContextKind = 'root') {
    this.parent = parent;
    this.label = label;
    this.kind = kind;
  }

  get root(): Context {
    let node: Context = this;
    while (node.parent) node = node.parent;
    return node;
  }

  get disposed(): boolean {
    return this._disposed;
  }

  /** 新建子上下文。 */
  child(label: string, kind: ContextKind = 'row'): Context {
    if (this._disposed) throw new Error(`上下文 ${this.label} 已销毁，不能创建子上下文 ${label}`);
    const node = new Context(this, label, kind);
    this.children.push(node);
    return node;
  }

  /** 创建 preset 隔离域（realm）：其下插件 provide 的服务只在本域可见。 */
  createRealm(label: string): Context {
    return this.child(label, 'realm');
  }

  /** 最近的 preset realm 祖先（不含 host root）。 */
  presetRealm(): Context | undefined {
    let node: Context | undefined = this;
    while (node) {
      if (node.kind === 'realm') return node;
      node = node.parent;
    }
    return undefined;
  }

  /** 事件监听器落点：agent 自身的监听器跟随 agent；行插件监听器挂到 realm（或 host root）。 */
  private listenerTarget(): Context {
    if (this.kind === 'agent' || this.kind === 'realm' || this.kind === 'root') return this;
    return this.presetRealm() ?? this.root;
  }

  // ───────────────────────────── 服务定位 ─────────────────────────────

  /**
   * 提供 service。
   *  - 宿主插件：写入 root；
   *  - preset 插件：默认写入最近的 realm（隔离，不污染 host）；
   *  - opts.global=true 且位于 preset 内：写入 root 并记录为泄漏，preset 挂载审计会拒绝。
   */
  provide<T>(name: string, value: T, opts: { global?: boolean } = {}): Disposer {
    const realm = this.presetRealm();
    const target: Context = realm && !opts.global ? realm : this.root;

    if (opts.global && realm) realm.leakedGlobalProvides.push(name);

    if (target.services.has(name)) throw new ServiceConflictError(name, target.label);
    target.services.set(name, value);

    return this.effect(() => () => {
      if (target.services.get(name) === value) target.services.delete(name);
    });
  }

  has(name: string): boolean {
    let node: Context | undefined = this;
    while (node) {
      if (node.services.has(name)) return true;
      node = node.parent;
    }
    return false;
  }

  get<T = unknown>(name: string): T {
    let node: Context | undefined = this;
    while (node) {
      if (node.services.has(name)) return node.services.get(name) as T;
      node = node.parent;
    }
    throw new ServiceNotFoundError(name, this.label);
  }

  optional<T = unknown>(name: string): T | undefined {
    let node: Context | undefined = this;
    while (node) {
      if (node.services.has(name)) return node.services.get(name) as T;
      node = node.parent;
    }
    return undefined;
  }

  // ───────────────────────────── 可逆副作用 ─────────────────────────────

  /**
   * 登记一个可逆副作用：立即执行 fn，把它返回的清理函数记入本 ctx；
   * 当本 ctx 销毁时逆序执行清理。返回可用于提前撤销的 disposer。
   */
  effect(fn: () => void | Disposer): Disposer {
    if (this._disposed) {
      const disposable = fn();
      if (typeof disposable === 'function') void disposable();
      return () => {};
    }
    const disposable = fn();
    let done = false;
    const run = (): void | Promise<void> => {
      if (done) return;
      done = true;
      const index = this.disposers.indexOf(run);
      if (index >= 0) this.disposers.splice(index, 1);
      if (typeof disposable === 'function') return disposable();
      return undefined;
    };
    this.disposers.push(run);
    return run;
  }

  // ───────────────────────────── 事件 ─────────────────────────────

  /**
   * 监听事件。监听器归属「监听目标」作用域：
   *  - 宿主行插件 -> root（可观察所有 agent 的事件）；
   *  - preset 行插件 -> 该 preset 的 realm（只观察绑定此 preset 的 agent）；
   *  - agent ctx -> 该 agent 自己。
   * 返回解绑函数（同时登记在调用者 ctx 的 effect 中，随插件卸载自动撤销）。
   */
  on(event: string, listener: EventListener, opts: { prepend?: boolean } = {}): Disposer {
    const target = this.listenerTarget();
    const bucket = target.listeners.get(event) ?? [];
    if (opts.prepend) bucket.unshift(listener);
    else bucket.push(listener);
    target.listeners.set(event, bucket);

    return this.effect(() => () => {
      const list = target.listeners.get(event);
      if (!list) return;
      const index = list.indexOf(listener);
      if (index >= 0) list.splice(index, 1);
      if (list.length === 0) target.listeners.delete(event);
    });
  }

  /** 收集从 root 到当前 ctx 路径上的监听器（root 先、当前 ctx 后）。 */
  private collectListeners(event: string): EventListener[] {
    const path: Context[] = [];
    let node: Context | undefined = this;
    while (node) {
      path.push(node);
      node = node.parent;
    }
    path.reverse();
    const chain: EventListener[] = [];
    for (const ctx of path) {
      const bucket = ctx.listeners.get(event);
      if (bucket && bucket.length) chain.push(...bucket);
    }
    return chain;
  }

  private recordError(event: string, error: unknown): void {
    const message = `[event ${event}] ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
    this.root.errorLog.push(message);
    if (this.root.errorLog.length > 200) this.root.errorLog.shift();
    if (process.env.CWA_DEBUG === '1') console.error(message);
  }

  /** 串行通知，无返回值；监听器抛错不影响其他监听器。返回 Promise 的会被异步捕获错误。 */
  emit(event: string, ...args: unknown[]): void {
    const chain = this.collectListeners(event);
    for (const listener of chain) {
      try {
        const result = listener(...args);
        if (result && typeof (result as Promise<unknown>).then === 'function') {
          (result as Promise<unknown>).catch((error) => this.recordError(event, error));
        }
      } catch (error) {
        this.recordError(event, error);
      }
    }
  }

  /**
   * 瀑布式钩子（around 中间件）：监听器签名 (payload, next) => result。
   * 调用 next(payload) 继续往下；不调用 next 则短路并返回自己的结果。
   * terminal 在链尾执行（默认原样返回 payload）。
   */
  async waterfall<T = any>(
    event: string,
    payload: any,
    terminal?: (payload: any) => T | Promise<T>,
  ): Promise<T> {
    const chain = this.collectListeners(event);
    const run = async (index: number, value: any): Promise<any> => {
      if (index >= chain.length) return terminal ? terminal(value) : value;
      let called = false;
      const next = (nextValue: any) => {
        called = true;
        return run(index + 1, nextValue);
      };
      const result = await chain[index](value, next);
      // 监听器既没调用 next 也没返回任何东西：视为放行原 payload（防呆）
      if (result === undefined && !called) return next(value);
      return result;
    };
    return run(0, payload) as Promise<T>;
  }

  /** 销毁上下文：先销毁子节点，再逆序执行 disposer。可重复调用。 */
  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;

    for (const child of [...this.children]) {
      await child.dispose();
    }
    this.children.length = 0;

    while (this.disposers.length > 0) {
      const disposer = this.disposers.pop()!;
      try {
        await disposer();
      } catch (error) {
        this.root.errorLog.push(
          `[dispose ${this.label}] ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    this.listeners.clear();
    this.services.clear();
    if (this.parent) {
      const index = this.parent.children.indexOf(this);
      if (index >= 0) this.parent.children.splice(index, 1);
    }
  }
}

// ───────────────────────────── 插件挂载 ─────────────────────────────

/**
 * 在 parent 作用域挂载一个插件：先检查 inject 依赖，再创建子上下文执行 apply；
 * apply 抛错时销毁子上下文（回滚已登记的副作用）并继续抛出。
 */
export async function mountPlugin(
  parent: Context,
  plugin: Plugin,
  config: Record<string, any> = {},
  label?: string,
): Promise<Context> {
  const missing = (plugin.inject ?? []).filter((dep) => !parent.has(dep));
  if (missing.length > 0) throw new MissingServiceError(plugin.name, [...missing], parent.label);

  const rowCtx = parent.child(label ?? plugin.name, 'row');
  try {
    await plugin.apply(rowCtx, config ?? {});
  } catch (error) {
    await rowCtx.dispose();
    throw error;
  }
  return rowCtx;
}
