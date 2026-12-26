export class SystemPrompt {
    parent;
    own = new Map();
    seq = 0;
    constructor(parent) {
        this.parent = parent;
    }
    /** 注册一个提示词片段；同一层内 key 不能重复。返回撤销函数。 */
    section(key, text, order = 100) {
        if (this.own.has(key))
            throw new Error(`提示词片段 ${key} 重复注册`);
        this.own.set(key, { key, text: text.trim(), order, seq: this.seq++ });
        return () => {
            this.own.delete(key);
        };
    }
    /** 合并父层与本层片段（同 key 本层覆盖父层），按 order、再按注册顺序排序。 */
    sections() {
        const merged = new Map();
        for (const section of this.parent?.sections() ?? [])
            merged.set(section.key, section);
        for (const section of this.own.values())
            merged.set(section.key, section);
        return [...merged.values()].sort((a, b) => a.order - b.order || a.seq - b.seq);
    }
    assemble(tools) {
        const parts = this.sections()
            .map((section) => section.text)
            .filter(Boolean);
        if (tools && tools.length > 0) {
            const lines = tools.map((schema) => {
                const fn = schema.function;
                const desc = (fn.description || '').split('\n')[0].slice(0, 120);
                return `- ${fn.name}: ${desc}`;
            });
            parts.push(`可用工具（需要时直接调用，参数见 schema）：\n${lines.join('\n')}`);
        }
        return parts.join('\n\n');
    }
}
//# sourceMappingURL=prompt.js.map