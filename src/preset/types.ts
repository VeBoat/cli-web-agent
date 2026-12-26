/** preset 声明、审计与运行时代际的类型（对照 dsh-agent-preset-registry）。 */

export interface PresetPluginRow {
  id: string;
  /** 插件名：内置短名（persona / tool-web-search / guard ...）或带路径的自定义模块 */
  name: string;
  config?: Record<string, any>;
  disabled?: boolean;
}

export interface PresetDefinition {
  id: string;
  name?: string;
  description?: string;
  order?: number;
  plugins: PresetPluginRow[];
  /** 来源文件，仅用于诊断 */
  sourcePath?: string;
  /** YAML 解析失败时由加载器写入，注册表据此把该行显示为 broken */
  initialBroken?: string;
}

export type RowStatus = 'active' | 'failed' | 'pending' | 'disabled';

export interface RowState {
  id: string;
  name: string;
  status: RowStatus;
  error?: string;
}

export interface PresetRow {
  id: string;
  name?: string;
  description?: string;
  order?: number;
  isDefault?: boolean;
  broken?: string;
  rows?: RowState[];
}

export type PresetErrorCode =
  | 'agent-preset/no-default'
  | 'agent-preset/not-found'
  | 'agent-preset/invalid'
  | 'agent-preset/locked'
  | 'agent-preset/duplicate';

export class PresetError extends Error {
  readonly code: PresetErrorCode;
  readonly details: Record<string, any>;
  constructor(code: PresetErrorCode, message: string, details: Record<string, any> = {}) {
    super(message);
    this.name = 'PresetError';
    this.code = code;
    this.details = details;
  }
}
