function normalizeRole(value) {
    const role = String(value ?? '').trim().toLowerCase();
    return role === 'user' ? 'user' : 'assistant';
}
export class BenchTrace {
    rows = [];
    turn = 1;
    secrets = [];
    constructor(secrets = []) {
        this.addSecrets(secrets);
    }
    addSecrets(values) {
        for (const value of values) {
            const secret = String(value ?? '');
            if (secret.length >= 4 && !this.secrets.includes(secret))
                this.secrets.push(secret);
        }
    }
    scrub(text) {
        let out = String(text ?? '');
        for (const secret of this.secrets)
            out = out.split(secret).join('***');
        return out;
    }
    add(role, content = '') {
        const normalized = normalizeRole(role);
        const row = {
            seq: this.rows.length,
            turn: Math.max(0, Math.floor(this.turn)),
            time: Math.max(0, Math.floor(Date.now())),
            role: normalized,
            content: this.scrub(content === undefined || content === null ? '' : String(content)),
        };
        this.rows.push(row);
        return row;
    }
    serialize() {
        return this.rows
            .map((row) => JSON.stringify({ seq: row.seq, turn: row.turn, time: row.time, role: row.role, content: row.content }))
            .join('\n') + (this.rows.length > 0 ? '\n' : '');
    }
}
/** 本地自测用的校验（对齐平台校验器口径，供单测与 smoke 使用）。 */
export function validateTraceRow(row, index, total) {
    const allowed = ['seq', 'turn', 'time', 'role', 'content'];
    const keys = Object.keys(row);
    const extra = keys.filter((key) => !allowed.includes(key));
    if (extra.length > 0)
        return `第 ${index + 1} 行有多余字段：${extra.join(', ')}`;
    for (const key of allowed)
        if (!(key in row))
            return `第 ${index + 1} 行缺少字段：${key}`;
    if (row.seq !== index)
        return `第 ${index + 1} 行 seq 应为 ${index}`;
    if (!Number.isInteger(row.turn) || row.turn < 0)
        return `第 ${index + 1} 行 turn 必须是非负整数`;
    if (!Number.isInteger(row.time) || row.time < 0)
        return `第 ${index + 1} 行 time 必须是非负整数`;
    if (!['user', 'assistant', 'tool'].includes(String(row.role)))
        return `第 ${index + 1} 行 role 无效：${String(row.role)}`;
    if (typeof row.content !== 'string')
        return `第 ${index + 1} 行 content 必须是字符串`;
    if (index === total - 1 && row.role !== 'assistant')
        return '最后一行 role 必须是 assistant';
    return null;
}
//# sourceMappingURL=trace.js.map