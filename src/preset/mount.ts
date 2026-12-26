/**
 * preset/mount.ts —— 把一份声明式 preset 挂载成隔离的插件树，并做激活审计。
 *
 * 对照 dsh 的 agent-preset-registry/mount.ts：
 *   - 每个 preset 有独立的 realm（作用域），其工具/提示词/策略只对绑定它的 Agent 可见；
 *   - 行插件按声明顺序挂载；inject 依赖暂缺的行进入 pending，等同一 preset 后面的提供者；
 *   - 审计三类问题：导入失败、激活失败、等待缺失服务；以及服务向 host 泄漏（provide global）；
 *   - 任一失败 → 拒绝挂载并销毁作用域，诊断信息保留在 roster 里。
 */
import path from 'node:path';

import { mountPlugin, type Context, type Plugin } from '../core/context.js';
import { SystemPrompt } from '../core/prompt.js';
import { ToolRegistry } from '../core/tools.js';
import type { PresetDefinition, PresetPluginRow, RowState } from './types.js';

export type PluginLookup = (
  name: string,
  opts: { baseDir?: string },
) => Promise<Plugin | undefined> | Plugin | undefined;

export interface PresetAudit {
  failed: string[];
  pending: string[];
  leaked: string[];
}

export interface PresetMountResult {
  presetId: string;
  scope: Context;
  rows: RowState[];
  audit: PresetAudit;
  ok: boolean;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function mountPreset(
  hostCtx: Context,
  definition: PresetDefinition,
  lookup: PluginLookup,
): Promise<PresetMountResult> {
  const scope = hostCtx.createRealm(`preset:${definition.id}`);

  // 作用域内的工具/提示词注册表：继承 host registry，但本层注册只对本 preset 的 Agent 可见。
  if (hostCtx.has('tools')) {
    scope.provide('tools', new ToolRegistry(hostCtx.get<ToolRegistry>('tools')));
  }
  if (hostCtx.has('systemPrompt')) {
    scope.provide('systemPrompt', new SystemPrompt(hostCtx.get<SystemPrompt>('systemPrompt')));
  }

  const rows: RowState[] = [];
  const audit: PresetAudit = { failed: [], pending: [], leaked: [] };

  interface PendingRow {
    row: PresetPluginRow;
    plugin: Plugin;
    state: RowState;
    missing: string[];
  }
  const pendingRows: PendingRow[] = [];
  const baseDir = definition.sourcePath ? path.dirname(definition.sourcePath) : undefined;

  const mountRow = async (row: PresetPluginRow, plugin: Plugin, state?: RowState): Promise<boolean> => {
    try {
      await mountPlugin(scope, plugin, row.config ?? {}, `row:${row.id}`);
      if (state) {
        state.status = 'active';
        delete state.error;
      } else {
        rows.push({ id: row.id, name: row.name, status: 'active' });
      }
      return true;
    } catch (error) {
      const message = errorMessage(error);
      const line = `${row.id} (${row.name}): ${message}`;
      audit.failed.push(line);
      if (state) {
        state.status = 'failed';
        state.error = message;
      } else {
        rows.push({ id: row.id, name: row.name, status: 'failed', error: message });
      }
      return false;
    }
  };

  for (const row of definition.plugins) {
    if (row.disabled) {
      rows.push({ id: row.id, name: row.name, status: 'disabled' });
      continue;
    }

    let plugin: Plugin | undefined;
    try {
      plugin = await lookup(row.name, { baseDir });
    } catch (error) {
      const message = `导入插件失败：${errorMessage(error)}`;
      audit.failed.push(`${row.id} (${row.name}): ${message}`);
      rows.push({ id: row.id, name: row.name, status: 'failed', error: message });
      continue;
    }
    if (!plugin) {
      const message = `未知插件 "${row.name}"`;
      audit.failed.push(`${row.id} (${row.name}): ${message}`);
      rows.push({ id: row.id, name: row.name, status: 'failed', error: message });
      continue;
    }

    const missing = (plugin.inject ?? []).filter((dep) => !scope.has(dep));
    if (missing.length > 0) {
      const state: RowState = {
        id: row.id,
        name: row.name,
        status: 'pending',
        error: `waiting for ${missing.join(', ')}`,
      };
      rows.push(state);
      pendingRows.push({ row, plugin, state, missing });
      continue;
    }
    await mountRow(row, plugin);
  }

  // 重试 pending 行：后面的行可能提供了前面依赖的服务（例如先声明 consumer 再声明 provider）。
  let progress = true;
  while (progress && pendingRows.length > 0) {
    progress = false;
    for (let index = pendingRows.length - 1; index >= 0; index--) {
      const item = pendingRows[index];
      const missing = (item.plugin.inject ?? []).filter((dep) => !scope.has(dep));
      if (missing.length > 0) {
        item.missing = missing;
        continue;
      }
      pendingRows.splice(index, 1);
      await mountRow(item.row, item.plugin, item.state);
      progress = true;
    }
  }

  for (const item of pendingRows) {
    const reason = `waiting for ${item.missing.join(', ')}`;
    item.state.status = 'failed';
    item.state.error = reason;
    audit.pending.push(`${item.row.id} (${item.row.name}): ${reason}`);
  }

  // 服务泄漏审计：preset 插件不允许把服务发布到 host realm
  if (scope.leakedGlobalProvides.length > 0) {
    audit.leaked = [...new Set(scope.leakedGlobalProvides)].sort();
    const message = `Preset services require isolate realms: ${audit.leaked.join(', ')}`;
    audit.failed.push(message);
    // 在行诊断里留下可读记录（泄漏无法归因到具体哪一行时用合成行）
    rows.push({ id: 'audit:isolate', name: 'audit', status: 'failed', error: message });
  }

  const ok = audit.failed.length === 0 && audit.pending.length === 0 && audit.leaked.length === 0;
  if (!ok) {
    await scope.dispose();
  }
  return { presetId: definition.id, scope, rows, audit, ok };
}
