/**
 * preset/registry.ts —— 声明式 Agent preset 的注册、代际保留与会话绑定。
 *
 * 对照 dsh 的 AgentPresetRegistry（packages/preset/agent-preset-registry/src/index.ts）：
 *   - definitions：声明清单（id/name/description/order/plugins），注册即 eager 挂载；
 *   - generations：每次成功挂载产生一个代际，Agent 绑定到具体代际（引用计数 users）；
 *     定义被替换/卸载后旧代际 retire，但已有 Agent 仍持有它，直到最后一个引用释放才销毁
 *     （这就是 dsh「现有 Agent 保留已经使用的组合，新 Agent 用新定义」的实现）；
 *   - broken：挂载失败的定义仍留在 roster 里，带诊断信息；resolve 可见、retain 拒绝；
 *   - 会话绑定：preset ID 记入 append-only 会话日志；切换只允许在首个 turn 开始之前。
 */
import type { Context } from '../core/context.js';
import type { AgentBinding } from '../core/loop.js';
import type { Session } from '../core/session.js';
import { mountPreset, type PluginLookup } from './mount.js';
import { PresetError, type PresetDefinition, type PresetRow, type RowState } from './types.js';

interface Generation {
  key: symbol;
  presetId: string;
  scope: Context;
  rows: RowState[];
  users: number;
  retired: boolean;
}

interface DefinitionRecord {
  config: PresetDefinition;
  generation?: Generation;
  broken?: string;
  rows: RowState[];
}

export interface PresetRegistryOptions {
  defaultId?: string;
  lookup: PluginLookup;
}

export interface PresetInspection {
  id: string;
  users: number;
  retired: boolean;
  rows: RowState[];
  leakedServices: string[];
}

export class PresetRegistry {
  readonly defaultId?: string;
  private readonly definitions = new Map<string, DefinitionRecord>();
  private readonly generations = new Map<symbol, Generation>();
  private readonly lookup: PluginLookup;
  private agentSeq = 0;

  constructor(
    private readonly hostCtx: Context,
    opts: PresetRegistryOptions,
  ) {
    this.defaultId = opts.defaultId;
    this.lookup = opts.lookup;
  }

  ids(): string[] {
    return [...this.definitions.keys()];
  }

  has(id: string): boolean {
    return this.definitions.has(id);
  }

  /** 注册并立即挂载一个 preset 声明。返回注销函数（用于热替换/代际测试）。 */
  async register(definition: PresetDefinition): Promise<() => Promise<void>> {
    const id = typeof definition.id === 'string' ? definition.id.trim() : '';
    if (!id) throw new PresetError('agent-preset/invalid', 'preset id 不能为空');
    if (this.definitions.has(id)) {
      throw new PresetError('agent-preset/duplicate', `preset id 重复：${id}`, { agentPreset: id });
    }
    const record: DefinitionRecord = { config: definition, rows: [] };
    this.definitions.set(id, record);

    if (definition.initialBroken) {
      record.broken = definition.initialBroken;
      record.rows = [{ id: 'load', name: 'yaml', status: 'failed', error: definition.initialBroken }];
    } else {
      try {
        const mount = await mountPreset(this.hostCtx, definition, this.lookup);
        record.rows = mount.rows;
        if (!mount.ok) {
          record.broken = [...mount.audit.failed, ...mount.audit.pending].join('\n');
        } else {
          const generation: Generation = {
            key: Symbol(id),
            presetId: id,
            scope: mount.scope,
            rows: mount.rows,
            users: 0,
            retired: false,
          };
          record.generation = generation;
          this.generations.set(generation.key, generation);
        }
      } catch (error) {
        record.broken = error instanceof Error ? error.message : String(error);
      }
    }

    let unregistered = false;
    return async () => {
      if (unregistered) return;
      unregistered = true;
      this.definitions.delete(id);
      const generation = record.generation;
      if (generation) {
        generation.retired = true;
        record.generation = undefined;
        await this.collect(generation);
      }
    };
  }

  private toRow(id: string, record: DefinitionRecord): PresetRow {
    return {
      id,
      name: record.config.name,
      description: record.config.description,
      order: record.config.order,
      isDefault: id === this.defaultId,
      broken: record.broken,
      rows: record.rows.map((row) => ({ ...row })),
    };
  }

  /** 全部声明（含激活失败的），按 order 再按 id 排序。 */
  list(): PresetRow[] {
    return [...this.definitions.entries()]
      .map(([id, record]) => this.toRow(id, record))
      .sort((a, b) => (a.order ?? Number.POSITIVE_INFINITY) - (b.order ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id));
  }

  /** 解析一个 preset（或默认）：不存在抛 not-found，但 broken 的会作为 row.broken 返回。 */
  resolvePreset(id?: string): PresetRow {
    const wanted = id ?? this.defaultId;
    if (!wanted) {
      throw new PresetError(
        'agent-preset/no-default',
        `未指定 preset，且没有配置默认 preset。可用：${this.ids().join(', ') || '（无）'}`,
        { available: this.ids() },
      );
    }
    const record = this.definitions.get(wanted);
    if (!record) {
      throw new PresetError(
        'agent-preset/not-found',
        `未知 preset：${wanted}。可用：${this.ids().join(', ') || '（无）'}`,
        { agentPreset: wanted, available: this.ids() },
      );
    }
    return this.toRow(wanted, record);
  }

  /** 取得一个可用代际并增加引用（调用方负责 users-- 或释放绑定）。 */
  private retain(id?: string): Generation {
    const row = this.resolvePreset(id);
    const record = this.definitions.get(row.id)!;
    if (record.broken || !record.generation) {
      const reason = record.broken ?? '未挂载';
      throw new PresetError('agent-preset/invalid', `preset ${row.id} 不可用：${reason}`, {
        agentPreset: row.id,
        reason,
      });
    }
    record.generation.users++;
    return record.generation;
  }

  private async collect(generation: Generation): Promise<void> {
    if (!generation.retired || generation.users > 0) return;
    if (!this.generations.has(generation.key)) return;
    this.generations.delete(generation.key);
    await generation.scope.dispose();
  }

  /** 把一个新 Agent 绑定到指定 preset 的当前代际（agent ctx 的 parent = preset realm）。 */
  bindAgent(presetId?: string): AgentBinding {
    const generation = this.retain(presetId);
    const agentCtx = generation.scope.child(`agent:${++this.agentSeq}`, 'agent');
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await agentCtx.dispose();
      generation.users = Math.max(0, generation.users - 1);
      await this.collect(generation);
    };
    return { presetId: generation.presetId, ctx: agentCtx, release };
  }

  /** 会话日志里最后记录的 preset（没有则 null）。 */
  presetForSession(session: Session): string | null {
    return session.preset();
  }

  /** 检查仍保留的代际（含已 retire 但被旧 Agent 引用的），用于诊断/测试。 */
  inspectCompositions(): PresetInspection[] {
    return [...this.generations.values()].map((generation) => ({
      id: generation.presetId,
      users: generation.users,
      retired: generation.retired,
      rows: generation.rows.map((row) => ({ ...row })),
      leakedServices: [...generation.scope.leakedGlobalProvides],
    }));
  }

  async close(): Promise<void> {
    for (const generation of [...this.generations.values()]) {
      generation.retired = true;
      await generation.scope.dispose();
    }
    this.generations.clear();
  }
}
