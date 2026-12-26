/**
 * bench/trace.ts —— harness-bench 的 trace.jsonl 写出器。
 *
 * 平台校验器（Runner）要求：
 *   - 每行一个 UTF-8 JSON 对象，至少一条记录
 *   - 字段只写 seq / turn / time / role / content
 *   - seq 从 0 开始逐行 +1
 *   - turn、time 是非负整数（time 用毫秒时间戳，整数）
 *   - role 用 user / assistant（平台也接受 tool，但本适配器只用最小集合）
 *   - content 必须是字符串
 *   - 最后一行 role 为 assistant（最终回答）
 * 凭据一律脱敏后再写入。
 */
export type BenchRole = 'user' | 'assistant';

export interface BenchTraceRow {
  seq: number;
  turn: number;
  time: number;
  role: BenchRole;
  content: string;
}

function normalizeRole(value: unknown): BenchRole {
  const role = String(value ?? '').trim().toLowerCase();
  return role === 'user' ? 'user' : 'assistant';
}

export class BenchTrace {
  readonly rows: BenchTraceRow[] = [];
  private turn = 1;
  private readonly secrets: string[] = [];

  constructor(secrets: Array<string | undefined> = []) {
    this.addSecrets(secrets);
  }

  addSecrets(values: Array<string | undefined>): void {
    for (const value of values) {
      const secret = String(value ?? '');
      if (secret.length >= 4 && !this.secrets.includes(secret)) this.secrets.push(secret);
    }
  }

  scrub(text: string): string {
    let out = String(text ?? '');
    for (const secret of this.secrets) out = out.split(secret).join('***');
    return out;
  }

  add(role: string, content: unknown = ''): BenchTraceRow {
    const normalized = normalizeRole(role);
    const row: BenchTraceRow = {
      seq: this.rows.length,
      turn: Math.max(0, Math.floor(this.turn)),
      time: Math.max(0, Math.floor(Date.now())),
      role: normalized,
      content: this.scrub(content === undefined || content === null ? '' : String(content)),
    };
    this.rows.push(row);
    return row;
  }

  serialize(): string {
    return this.rows
      .map((row) => JSON.stringify({ seq: row.seq, turn: row.turn, time: row.time, role: row.role, content: row.content }))
      .join('\n') + (this.rows.length > 0 ? '\n' : '');
  }
}

/** 本地自测用的校验（对齐平台校验器口径，供单测与 smoke 使用）。 */
export function validateTraceRow(row: Record<string, unknown>, index: number, total: number): string | null {
  const allowed = ['seq', 'turn', 'time', 'role', 'content'];
  const keys = Object.keys(row);
  const extra = keys.filter((key) => !allowed.includes(key));
  if (extra.length > 0) return `第 ${index + 1} 行有多余字段：${extra.join(', ')}`;
  for (const key of allowed) if (!(key in row)) return `第 ${index + 1} 行缺少字段：${key}`;
  if (row.seq !== index) return `第 ${index + 1} 行 seq 应为 ${index}`;
  if (!Number.isInteger(row.turn) || (row.turn as number) < 0) return `第 ${index + 1} 行 turn 必须是非负整数`;
  if (!Number.isInteger(row.time) || (row.time as number) < 0) return `第 ${index + 1} 行 time 必须是非负整数`;
  if (!['user', 'assistant', 'tool'].includes(String(row.role))) return `第 ${index + 1} 行 role 无效：${String(row.role)}`;
  if (typeof row.content !== 'string') return `第 ${index + 1} 行 content 必须是字符串`;
  if (index === total - 1 && row.role !== 'assistant') return '最后一行 role 必须是 assistant';
  return null;
}
