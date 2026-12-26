/**
 * 宿主 profile 加载：profiles/*.yml 描述「进程级基础设施插件」。
 * 行格式与 preset 的 plugins 行一致：字符串简写或 { id?, name, config?, disabled? }。
 */
import fs from 'node:fs';
import path from 'node:path';

import { parse as parseYaml } from 'yaml';

import { DEFAULT_PROFILE, PROFILES_DIR, PROJECT_ROOT } from './paths.js';

export interface ProfilePluginRow {
  id: string;
  name: string;
  config: Record<string, any>;
  disabled?: boolean;
}

export interface Profile {
  name: string;
  description?: string;
  plugins: ProfilePluginRow[];
  sourcePath?: string;
}

export const BUILTIN_PROFILE: Profile = {
  name: 'default',
  description: '内置兜底 profile（找不到 profiles/default.yml 时使用）',
  plugins: [
    { id: 'core-services', name: 'core-services', config: {} },
    { id: 'llm-openai', name: 'llm-openai', config: { timeoutMs: 120_000, maxRetries: 2 } },
    { id: 'search-service', name: 'search-service', config: {} },
    { id: 'web-fetcher', name: 'web-fetcher', config: {} },
    { id: 'preset-registry', name: 'preset-registry', config: { dir: 'presets', default: 'standard' } },
    { id: 'agent-loop', name: 'agent-loop', config: { maxSteps: 12, temperature: 0.3 } },
  ],
};

export function resolveProfilePath(nameOrPath?: string): string {
  if (!nameOrPath) return DEFAULT_PROFILE;
  if (path.isAbsolute(nameOrPath) || /[\\/]/.test(nameOrPath) || /\.ya?ml$/i.test(nameOrPath)) {
    return path.isAbsolute(nameOrPath) ? nameOrPath : path.resolve(process.cwd(), nameOrPath);
  }
  const candidate = path.join(PROFILES_DIR, `${nameOrPath}.yml`);
  if (fs.existsSync(candidate)) return candidate;
  return path.join(PROJECT_ROOT, 'profiles', `${nameOrPath}.yml`);
}

export function parseProfile(text: string, sourcePath?: string): Profile {
  let raw: any;
  try {
    raw = parseYaml(text, { prettyErrors: true });
  } catch (error) {
    throw new Error(`profile 解析失败${sourcePath ? `（${sourcePath}）` : ''}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`profile 顶层必须是对象${sourcePath ? `（${sourcePath}）` : ''}`);
  }
  if (raw.plugins !== undefined && !Array.isArray(raw.plugins)) {
    throw new Error('profile.plugins 必须是数组');
  }
  const plugins: ProfilePluginRow[] = [];
  const seen = new Set<string>();
  const items: unknown[] = raw.plugins ?? [];
  for (let index = 0; index < items.length; index++) {
    const item = items[index];
    let name = '';
    let config: Record<string, any> = {};
    let disabled = false;
    let id = '';
    if (typeof item === 'string') {
      name = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const row = item as Record<string, any>;
      name = typeof row.name === 'string' ? row.name.trim() : '';
      if (row.config !== undefined) {
        if (typeof row.config !== 'object' || row.config === null || Array.isArray(row.config)) {
          throw new Error(`profile.plugins[${index}].config 必须是对象`);
        }
        config = row.config;
      }
      if (row.disabled !== undefined && typeof row.disabled !== 'boolean') {
        throw new Error(`profile.plugins[${index}].disabled 必须是布尔值`);
      }
      disabled = row.disabled === true;
      id = typeof row.id === 'string' ? row.id.trim() : '';
    } else {
      throw new Error(`profile.plugins[${index}] 必须是字符串或对象`);
    }
    if (!name) throw new Error(`profile.plugins[${index}] 缺少 name`);
    const rowId = id || name.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40);
    if (seen.has(rowId)) throw new Error(`profile 中插件 id 重复：${rowId}`);
    seen.add(rowId);
    plugins.push({ id: rowId, name, config, disabled });
  }
  return {
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : 'custom',
    description: typeof raw.description === 'string' ? raw.description : undefined,
    plugins,
    sourcePath,
  };
}

export function loadProfile(nameOrPath?: string): Profile {
  const file = resolveProfilePath(nameOrPath);
  if (!fs.existsSync(file)) {
    if (!nameOrPath) return BUILTIN_PROFILE;
    throw new Error(`找不到 profile：${file}`);
  }
  return parseProfile(fs.readFileSync(file, 'utf8'), file);
}

export function listProfiles(): Array<{ name: string; file: string }> {
  if (!fs.existsSync(PROFILES_DIR)) return [];
  return fs
    .readdirSync(PROFILES_DIR)
    .filter((file) => /\.ya?ml$/i.test(file))
    .sort()
    .map((file) => ({ name: file.replace(/\.ya?ml$/i, ''), file: path.join(PROFILES_DIR, file) }));
}
