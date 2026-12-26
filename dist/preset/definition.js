/** preset YAML 的解析与严格校验。 */
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { PresetError } from './types.js';
const ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export function validatePresetDefinition(raw, opts = {}) {
    const fail = (reason) => {
        throw new PresetError('agent-preset/invalid', `preset 定义无效${opts.sourcePath ? `（${opts.sourcePath}）` : ''}：${reason}`);
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        fail('顶层必须是对象');
    const data = raw;
    const id = typeof data.id === 'string' ? data.id.trim() : '';
    if (!id)
        fail('缺少 id');
    if (!ID_RE.test(id))
        fail(`id "${id}" 只能包含小写字母、数字和连字符`);
    if (data.name !== undefined && typeof data.name !== 'string')
        fail('name 必须是字符串');
    if (data.description !== undefined && typeof data.description !== 'string')
        fail('description 必须是字符串');
    if (data.order !== undefined && (typeof data.order !== 'number' || !Number.isFinite(data.order)))
        fail('order 必须是数字');
    if (!Array.isArray(data.plugins))
        fail('plugins 必须是数组（可为空数组）');
    const seenRows = new Set();
    const plugins = [];
    for (let index = 0; index < data.plugins.length; index++) {
        const item = data.plugins[index];
        const where = `plugins[${index}]`;
        if (typeof item === 'string') {
            // 允许简写：- persona
            const name = item.trim();
            if (!name)
                fail(`${where} 为空`);
            const rowId = name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40);
            if (seenRows.has(rowId))
                fail(`插件行 id 重复：${rowId}`);
            seenRows.add(rowId);
            plugins.push({ id: rowId, name });
            continue;
        }
        if (!item || typeof item !== 'object' || Array.isArray(item))
            fail(`${where} 必须是字符串或对象`);
        const row = item;
        const name = typeof row.name === 'string' ? row.name.trim() : '';
        if (!name)
            fail(`${where} 缺少 name`);
        const rowId = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40);
        if (seenRows.has(rowId))
            fail(`插件行 id 重复：${rowId}`);
        seenRows.add(rowId);
        if (row.config !== undefined && (typeof row.config !== 'object' || row.config === null || Array.isArray(row.config))) {
            fail(`${where}.config 必须是对象`);
        }
        if (row.disabled !== undefined && typeof row.disabled !== 'boolean')
            fail(`${where}.disabled 必须是布尔值`);
        plugins.push({
            id: rowId,
            name,
            config: row.config ?? {},
            disabled: row.disabled === true,
        });
    }
    return {
        id,
        name: typeof data.name === 'string' ? data.name : undefined,
        description: typeof data.description === 'string' ? data.description : undefined,
        order: typeof data.order === 'number' ? data.order : undefined,
        plugins,
        sourcePath: opts.sourcePath,
    };
}
export function loadPresetDir(dir) {
    const result = { definitions: [], loadErrors: [] };
    if (!fs.existsSync(dir))
        return result;
    const files = fs
        .readdirSync(dir)
        .filter((name) => /\.(ya?ml)$/i.test(name) && !name.startsWith('.'))
        .sort();
    for (const file of files) {
        const full = path.join(dir, file);
        const fallbackId = file.replace(/\.(preset\.)?ya?ml$/i, '');
        let parsed;
        try {
            parsed = parseYaml(fs.readFileSync(full, 'utf8'), { prettyErrors: true });
        }
        catch (error) {
            result.loadErrors.push({
                id: fallbackId,
                file: full,
                message: `YAML 解析失败：${error instanceof Error ? error.message : String(error)}`,
            });
            continue;
        }
        try {
            result.definitions.push(validatePresetDefinition(parsed, { sourcePath: full, fallbackId }));
        }
        catch (error) {
            result.loadErrors.push({
                id: fallbackId,
                file: full,
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }
    return result;
}
//# sourceMappingURL=definition.js.map