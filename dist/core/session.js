/**
 * core/session.ts —— 追加式会话日志 + 消息投影。
 *
 * dsh 的规矩：「模型可见即已记录」—— 日志是上下文的唯一真源，
 * deriveMessages() 从事件流投影出本轮发给模型的消息；压缩、回放、恢复都只动投影或追加事件。
 *
 * 事件落盘为 JSONL：~/.cli-web-agent/sessions/<id>.jsonl，每行 {seq,type,ts,data}。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
function nowMs() {
    return Date.now();
}
export class Session {
    id;
    path;
    createdAt;
    events = [];
    usage = { promptTokens: 0, completionTokens: 0, calls: 0 };
    writeFailed = false;
    constructor(opts = {}) {
        this.id = opts.id ?? makeSessionId();
        this.path = opts.path;
        this.createdAt = nowMs();
        if (opts.events) {
            this.events.push(...opts.events);
        }
        if (this.path && !opts.silent) {
            try {
                fs.mkdirSync(path.dirname(this.path), { recursive: true });
            }
            catch {
                this.writeFailed = true;
            }
        }
    }
    get nextSeq() {
        return this.events.length > 0 ? this.events[this.events.length - 1].seq + 1 : 1;
    }
    /** 追加一个事件；同时写盘。写盘失败不打断对话，只记录标记。 */
    append(type, data = {}) {
        const event = { seq: this.nextSeq, type, ts: nowMs(), data };
        this.events.push(event);
        if (this.path && !this.writeFailed) {
            try {
                fs.appendFileSync(this.path, `${JSON.stringify(event)}\n`, 'utf8');
            }
            catch {
                this.writeFailed = true;
            }
        }
        return event;
    }
    addUsage(promptTokens = 0, completionTokens = 0, calls = 1) {
        this.usage.promptTokens += promptTokens || 0;
        this.usage.completionTokens += completionTokens || 0;
        this.usage.calls += calls;
    }
    /** 最后一次记录的 preset（agent-preset/selected）。 */
    preset() {
        let preset = null;
        for (const event of this.events) {
            if (event.type === 'agent-preset/selected' && typeof event.data.agentPreset === 'string') {
                preset = event.data.agentPreset;
            }
        }
        return preset;
    }
    /** 是否已经有过 turn/start（preset 切换锁）。 */
    hasStartedTurn() {
        return this.events.some((event) => event.type === 'turn/start');
    }
    /** 从事件日志投影出 OpenAI 格式的模型消息历史。 */
    deriveMessages() {
        let cut = 0;
        let summary;
        for (const event of this.events) {
            if (event.type === 'context/compacted') {
                cut = Number(event.data.upTo ?? 0);
                summary = typeof event.data.summary === 'string' ? event.data.summary : undefined;
            }
        }
        const out = [];
        if (summary) {
            out.push({ role: 'user', content: `【此前对话已压缩为摘要】\n${summary}` });
            out.push({ role: 'assistant', content: '好，我基于以上摘要继续。' });
        }
        for (const event of this.events) {
            if (event.seq <= cut)
                continue;
            if (event.type === 'user/message') {
                out.push({ role: 'user', content: String(event.data.content ?? '') });
            }
            else if (event.type === 'assistant/message') {
                const message = {
                    role: 'assistant',
                    content: typeof event.data.content === 'string' ? event.data.content : '',
                };
                if (Array.isArray(event.data.toolCalls) && event.data.toolCalls.length > 0) {
                    message.tool_calls = event.data.toolCalls;
                }
                out.push(message);
            }
            else if (event.type === 'tool/result') {
                out.push({
                    role: 'tool',
                    tool_call_id: String(event.data.callId ?? ''),
                    content: String(event.data.content ?? ''),
                });
            }
        }
        return dropDanglingToolCalls(out);
    }
    /** 人类可读的事件摘要（/log 用）。 */
    transcript(limit = 80) {
        const slice = this.events.slice(-limit);
        const lines = [];
        for (const event of slice) {
            if (event.type === 'tool/call') {
                const args = JSON.stringify(event.data.arguments ?? {}).slice(0, 100);
                lines.push(`#${event.seq} tool/call      ${event.data.name} ${args}`);
            }
            else if (event.type === 'tool/result') {
                const flag = event.data.isError ? 'ERR ' : '';
                lines.push(`#${event.seq} tool/result    ${flag}${event.data.name} ${String(event.data.content ?? '').replace(/\s+/g, ' ').slice(0, 100)}`);
            }
            else if (event.type === 'user/message' || event.type === 'assistant/message') {
                lines.push(`#${event.seq} ${event.type.padEnd(15)} ${String(event.data.content ?? '').replace(/\s+/g, ' ').slice(0, 100)}`);
            }
            else {
                lines.push(`#${event.seq} ${event.type}`);
            }
        }
        return lines.join('\n');
    }
}
/** 去掉没有结果的 tool_call / 没有对应调用的 tool 结果，避免 OpenAI 接口 400。 */
export function dropDanglingToolCalls(messages) {
    const out = [];
    let i = 0;
    while (i < messages.length) {
        const message = messages[i];
        if (message.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
            let j = i + 1;
            const toolMessages = [];
            while (j < messages.length && messages[j].role === 'tool') {
                toolMessages.push(messages[j]);
                j++;
            }
            const answered = new Set(toolMessages.map((tool) => tool.tool_call_id ?? ''));
            const keep = message.tool_calls.filter((call) => answered.has(call.id));
            if (keep.length === 0) {
                if (message.content)
                    out.push({ role: 'assistant', content: message.content });
            }
            else {
                out.push({ role: 'assistant', content: message.content ?? '', tool_calls: keep });
                const keptIds = new Set(keep.map((call) => call.id));
                for (const tool of toolMessages) {
                    if (keptIds.has(tool.tool_call_id ?? ''))
                        out.push(tool);
                }
            }
            i = j;
            continue;
        }
        if (message.role === 'tool') {
            // 孤立的 tool 结果（没有前置调用）：丢弃
            i++;
            continue;
        }
        out.push(message);
        i++;
    }
    return out;
}
export function makeSessionId() {
    const d = new Date();
    const pad = (n, width = 2) => String(n).padStart(width, '0');
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    return `${stamp}-${randomBytes(2).toString('hex')}`;
}
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,80}$/;
export class SessionStore {
    root;
    constructor(root) {
        this.root = path.resolve(root);
        fs.mkdirSync(this.root, { recursive: true });
    }
    pathFor(id) {
        if (!SAFE_ID.test(id))
            throw new Error(`非法会话 ID：${id}`);
        return path.join(this.root, `${id}.jsonl`);
    }
    create(opts = {}) {
        const id = opts.id ?? makeSessionId();
        // 极端情况下同秒冲突：补随机后缀
        let finalId = id;
        let attempt = 0;
        while (fs.existsSync(this.pathFor(finalId)) && attempt < 5) {
            finalId = `${id}-${randomBytes(2).toString('hex')}`;
            attempt++;
        }
        return new Session({ id: finalId, path: this.pathFor(finalId), silent: opts.silent });
    }
    exists(id) {
        try {
            return fs.existsSync(this.pathFor(id));
        }
        catch {
            return false;
        }
    }
    load(id) {
        const file = this.pathFor(id);
        if (!fs.existsSync(file))
            throw new Error(`找不到会话 ${id}`);
        const raw = fs.readFileSync(file, 'utf8');
        const events = [];
        for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed)
                continue;
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed.type === 'string' && typeof parsed.seq === 'number')
                    events.push(parsed);
            }
            catch {
                // 忽略中断写入的残行
            }
        }
        events.sort((a, b) => a.seq - b.seq);
        return new Session({ id, path: file, events, silent: true });
    }
    list(limit = 30) {
        if (!fs.existsSync(this.root))
            return [];
        const rows = [];
        for (const name of fs.readdirSync(this.root)) {
            if (!name.endsWith('.jsonl'))
                continue;
            const file = path.join(this.root, name);
            let stat;
            try {
                stat = fs.statSync(file);
            }
            catch {
                continue;
            }
            const id = name.slice(0, -'.jsonl'.length);
            let title = '';
            let preset = null;
            let turns = 0;
            try {
                const raw = fs.readFileSync(file, 'utf8');
                for (const line of raw.split(/\r?\n/)) {
                    if (!line.trim())
                        continue;
                    let event;
                    try {
                        event = JSON.parse(line);
                    }
                    catch {
                        continue;
                    }
                    if (!title && event.type === 'user/message') {
                        title = String(event.data.content ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
                    }
                    if (event.type === 'agent-preset/selected')
                        preset = String(event.data.agentPreset ?? '');
                    if (event.type === 'turn/start')
                        turns++;
                }
            }
            catch {
                continue;
            }
            rows.push({ id, title: title || '(空会话)', preset, turns, updatedAt: Math.round(stat.mtimeMs), file });
        }
        rows.sort((a, b) => b.updatedAt - a.updatedAt);
        return rows.slice(0, limit);
    }
    latest() {
        return this.list(1)[0];
    }
}
//# sourceMappingURL=session.js.map