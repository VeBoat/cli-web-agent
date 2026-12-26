import { mountPreset } from './mount.js';
import { PresetError } from './types.js';
export class PresetRegistry {
    hostCtx;
    defaultId;
    definitions = new Map();
    generations = new Map();
    lookup;
    agentSeq = 0;
    constructor(hostCtx, opts) {
        this.hostCtx = hostCtx;
        this.defaultId = opts.defaultId;
        this.lookup = opts.lookup;
    }
    ids() {
        return [...this.definitions.keys()];
    }
    has(id) {
        return this.definitions.has(id);
    }
    /** 注册并立即挂载一个 preset 声明。返回注销函数（用于热替换/代际测试）。 */
    async register(definition) {
        const id = typeof definition.id === 'string' ? definition.id.trim() : '';
        if (!id)
            throw new PresetError('agent-preset/invalid', 'preset id 不能为空');
        if (this.definitions.has(id)) {
            throw new PresetError('agent-preset/duplicate', `preset id 重复：${id}`, { agentPreset: id });
        }
        const record = { config: definition, rows: [] };
        this.definitions.set(id, record);
        if (definition.initialBroken) {
            record.broken = definition.initialBroken;
            record.rows = [{ id: 'load', name: 'yaml', status: 'failed', error: definition.initialBroken }];
        }
        else {
            try {
                const mount = await mountPreset(this.hostCtx, definition, this.lookup);
                record.rows = mount.rows;
                if (!mount.ok) {
                    record.broken = [...mount.audit.failed, ...mount.audit.pending].join('\n');
                }
                else {
                    const generation = {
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
            }
            catch (error) {
                record.broken = error instanceof Error ? error.message : String(error);
            }
        }
        let unregistered = false;
        return async () => {
            if (unregistered)
                return;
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
    toRow(id, record) {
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
    list() {
        return [...this.definitions.entries()]
            .map(([id, record]) => this.toRow(id, record))
            .sort((a, b) => (a.order ?? Number.POSITIVE_INFINITY) - (b.order ?? Number.POSITIVE_INFINITY) || a.id.localeCompare(b.id));
    }
    /** 解析一个 preset（或默认）：不存在抛 not-found，但 broken 的会作为 row.broken 返回。 */
    resolvePreset(id) {
        const wanted = id ?? this.defaultId;
        if (!wanted) {
            throw new PresetError('agent-preset/no-default', `未指定 preset，且没有配置默认 preset。可用：${this.ids().join(', ') || '（无）'}`, { available: this.ids() });
        }
        const record = this.definitions.get(wanted);
        if (!record) {
            throw new PresetError('agent-preset/not-found', `未知 preset：${wanted}。可用：${this.ids().join(', ') || '（无）'}`, { agentPreset: wanted, available: this.ids() });
        }
        return this.toRow(wanted, record);
    }
    /** 取得一个可用代际并增加引用（调用方负责 users-- 或释放绑定）。 */
    retain(id) {
        const row = this.resolvePreset(id);
        const record = this.definitions.get(row.id);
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
    async collect(generation) {
        if (!generation.retired || generation.users > 0)
            return;
        if (!this.generations.has(generation.key))
            return;
        this.generations.delete(generation.key);
        await generation.scope.dispose();
    }
    /** 把一个新 Agent 绑定到指定 preset 的当前代际（agent ctx 的 parent = preset realm）。 */
    bindAgent(presetId) {
        const generation = this.retain(presetId);
        const agentCtx = generation.scope.child(`agent:${++this.agentSeq}`, 'agent');
        let released = false;
        const release = async () => {
            if (released)
                return;
            released = true;
            await agentCtx.dispose();
            generation.users = Math.max(0, generation.users - 1);
            await this.collect(generation);
        };
        return { presetId: generation.presetId, ctx: agentCtx, release };
    }
    /** 会话日志里最后记录的 preset（没有则 null）。 */
    presetForSession(session) {
        return session.preset();
    }
    /** 检查仍保留的代际（含已 retire 但被旧 Agent 引用的），用于诊断/测试。 */
    inspectCompositions() {
        return [...this.generations.values()].map((generation) => ({
            id: generation.presetId,
            users: generation.users,
            retired: generation.retired,
            rows: generation.rows.map((row) => ({ ...row })),
            leakedServices: [...generation.scope.leakedGlobalProvides],
        }));
    }
    async close() {
        for (const generation of [...this.generations.values()]) {
            generation.retired = true;
            await generation.scope.dispose();
        }
        this.generations.clear();
    }
}
//# sourceMappingURL=registry.js.map