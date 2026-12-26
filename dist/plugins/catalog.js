/**
 * 插件目录：把 preset YAML 里的短名解析成插件对象；也支持相对/绝对路径加载自定义模块。
 *
 * 对照 dsh 的 preset 插件导入：内置插件走 catalog，外部插件走路径 import，
 * 导入失败时由挂载器把该行标记为 failed 并保留诊断，而不影响其它行。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PROJECT_ROOT } from '../paths.js';
import { compactionPlugin } from './compaction.js';
import { evidencePlugin } from './evidence.js';
import { guardPlugin } from './guard.js';
import { personaPlugin } from './persona.js';
import { plannerPlugin } from './planner.js';
import { toolCalculatorPlugin, toolWebFetchPlugin, toolWebSearchPlugin } from './tools-web.js';
export const BUILTIN_PLUGINS = {
    'persona': personaPlugin,
    'planner': plannerPlugin,
    'guard': guardPlugin,
    'compaction': compactionPlugin,
    'evidence': evidencePlugin,
    'tool-web-search': toolWebSearchPlugin,
    'tool-web-fetch': toolWebFetchPlugin,
    'tool-calculator': toolCalculatorPlugin,
};
const ALIASES = {
    'web-search': 'tool-web-search',
    'web-fetch': 'tool-web-fetch',
    'calculator': 'tool-calculator',
    'tool-search': 'tool-web-search',
    'tool-fetch': 'tool-web-fetch',
    'tool-calc': 'tool-calculator',
    'tools-web-search': 'tool-web-search',
};
export function listBuiltinPlugins() {
    return Object.entries(BUILTIN_PLUGINS).map(([name, plugin]) => ({
        name,
        plugin: plugin.name,
        inject: [...(plugin.inject ?? [])],
    }));
}
function isPathLike(name) {
    return (name.startsWith('.') ||
        name.startsWith('/') ||
        /^[A-Za-z]:[\\/]/.test(name) ||
        name.includes('/') ||
        name.includes('\\') ||
        /\.(?:[cm]?[jt]s)$/i.test(name));
}
function asPlugin(value) {
    if (!value || typeof value !== 'object')
        return undefined;
    const candidate = value;
    if (typeof candidate.apply !== 'function')
        return undefined;
    if (!candidate.name)
        candidate.name = 'custom';
    return candidate;
}
function pickPlugin(loaded) {
    // 常见导出形态：default、具名 plugin、或直接导出多个插件的命名空间对象
    const direct = asPlugin(loaded?.default) ?? asPlugin(loaded?.plugin) ?? asPlugin(loaded);
    if (direct)
        return direct;
    if (loaded && typeof loaded === 'object') {
        for (const value of Object.values(loaded)) {
            const plugin = asPlugin(value);
            if (plugin)
                return plugin;
        }
    }
    return undefined;
}
export async function lookupPlugin(rawName, opts = {}) {
    const name = String(rawName ?? '').trim();
    if (!name)
        return undefined;
    const canonical = ALIASES[name] ?? name;
    if (BUILTIN_PLUGINS[canonical])
        return BUILTIN_PLUGINS[canonical];
    if (!isPathLike(name))
        return undefined;
    const base = opts.baseDir || PROJECT_ROOT;
    const resolved = path.isAbsolute(name) ? name : path.resolve(base, name);
    const loaded = await import(pathToFileURL(resolved).href);
    const plugin = pickPlugin(loaded);
    if (!plugin) {
        throw new Error(`模块 ${resolved} 没有导出插件（需要导出带 apply(ctx, config) 的对象）`);
    }
    return plugin;
}
//# sourceMappingURL=catalog.js.map