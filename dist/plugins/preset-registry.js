/**
 * 宿主插件：preset-registry —— 读取 presets/*.yml，注册声明式 preset，提供 ctx.presets。
 */
import path from 'node:path';
import { PRESETS_DIR, PROJECT_ROOT } from '../paths.js';
import { loadPresetDir } from '../preset/definition.js';
import { PresetRegistry } from '../preset/registry.js';
import { lookupPlugin } from './catalog.js';
export const presetRegistryPlugin = {
    name: 'preset-registry',
    inject: ['tools', 'systemPrompt', 'sessions', 'env'],
    async apply(ctx, config = {}) {
        const env = ctx.get('env');
        const dir = config.dir
            ? path.isAbsolute(String(config.dir))
                ? String(config.dir)
                : path.resolve(PROJECT_ROOT, String(config.dir))
            : PRESETS_DIR;
        const defaultId = String(config.default || env.get('DEFAULT_PRESET') || 'standard');
        const { definitions, loadErrors } = loadPresetDir(dir);
        const registry = new PresetRegistry(ctx, { defaultId, lookup: lookupPlugin });
        for (const definition of definitions) {
            try {
                await registry.register(definition);
            }
            catch (error) {
                ctx.emit('presets/error', definition.id, error);
            }
        }
        for (const problem of loadErrors) {
            const syntheticId = problem.id.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40) || 'invalid';
            if (registry.has(syntheticId))
                continue;
            await registry.register({
                id: syntheticId,
                name: path.basename(problem.file),
                plugins: [],
                initialBroken: problem.message,
            });
        }
        ctx.provide('presets', registry);
        ctx.effect(() => () => registry.close());
        ctx.emit('presets/ready', registry.list());
    },
};
//# sourceMappingURL=preset-registry.js.map