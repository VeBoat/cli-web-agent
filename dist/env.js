/**
 * 极简 .env 加载 + 配置读取（零依赖，替代 dotenv）。
 * 优先级：真实环境变量 > cwd/.env > 项目根/.env。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export function parseDotEnv(text) {
    const out = {};
    for (const rawLine of text.split(/\r?\n/)) {
        let line = rawLine.trim();
        if (!line || line.startsWith('#'))
            continue;
        if (line.startsWith('export '))
            line = line.slice(7).trim();
        const eq = line.indexOf('=');
        if (eq <= 0)
            continue;
        const key = line.slice(0, eq).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key))
            continue;
        let value = line.slice(eq + 1).trim();
        if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
            value = value.slice(1, -1);
        }
        out[key] = value;
    }
    return out;
}
export class Env {
    map;
    constructor(initial = {}) {
        this.map = new Map();
        for (const [key, value] of Object.entries(initial)) {
            if (value !== undefined)
                this.map.set(key, value);
        }
    }
    static load(opts = {}) {
        const env = new Env();
        const cwd = opts.cwd ?? process.cwd();
        const candidates = [
            opts.rootDir ? path.join(opts.rootDir, '.env') : undefined,
            path.join(cwd, '.env'),
        ].filter((file) => Boolean(file));
        for (const file of candidates) {
            try {
                if (!fs.existsSync(file))
                    continue;
                const parsed = parseDotEnv(fs.readFileSync(file, 'utf8'));
                for (const [key, value] of Object.entries(parsed))
                    env.map.set(key, value);
            }
            catch {
                // 忽略读不了的 .env
            }
        }
        const proc = opts.processEnv ?? process.env;
        for (const [key, value] of Object.entries(proc)) {
            if (value !== undefined && value !== '')
                env.map.set(key, value);
        }
        return env;
    }
    get(key, fallback = '') {
        const value = this.map.get(key);
        return value !== undefined && value !== '' ? value : fallback;
    }
    has(key) {
        const value = this.map.get(key);
        return value !== undefined && value !== '';
    }
    number(key, fallback) {
        const raw = this.map.get(key);
        if (raw === undefined || raw === '')
            return fallback;
        const value = Number(raw);
        return Number.isFinite(value) ? value : fallback;
    }
    bool(key, fallback = false) {
        const raw = this.map.get(key);
        if (raw === undefined || raw === '')
            return fallback;
        return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
    }
    /** 打码后的值，给 doctor / 日志用（永不打印完整密钥）。 */
    masked(key) {
        const value = this.map.get(key) ?? '';
        if (!value)
            return '(未设置)';
        if (value.length <= 8)
            return '****';
        return `${value.slice(0, 4)}…${value.slice(-2)}`;
    }
    set(key, value) {
        this.map.set(key, value);
        return this;
    }
    clone() {
        return new Env(Object.fromEntries(this.map));
    }
    entries() {
        return [...this.map.entries()];
    }
}
export function resolveAgentHome(env) {
    const configured = env.get('AGENT_HOME').trim();
    const home = configured || path.join(os.homedir(), '.cli-web-agent');
    return path.resolve(home);
}
export function agentPaths(env) {
    const home = resolveAgentHome(env);
    return {
        home,
        sessions: path.join(home, 'sessions'),
        history: path.join(home, 'history'),
    };
}
//# sourceMappingURL=env.js.map