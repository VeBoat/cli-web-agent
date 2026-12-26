/**
 * bench/proxy.ts —— 评测环境网络出口适配。
 *
 * 平台预检/跑分时会给 Agent 注入：
 *   HTTP_PROXY / HTTPS_PROXY（可能带 username:password）
 *   SSL_CERT_FILE / NODE_EXTRA_CA_CERTS / CURL_CA_BUNDLE / REQUESTS_CA_BUNDLE（临时代理 CA）
 *   NODE_USE_ENV_PROXY=1
 *
 * 但 NODE_USE_ENV_PROXY 只有较新的 Node 才支持（v22.21+ / v24+），旧 Node 会静默忽略，
 * 请求直连目标导致 TLS 校验失败（预检报「无法验证 HTTPS 连接」）。
 * 这里在 bench 进程启动时显式用 undici ProxyAgent 接管 globalThis.fetch：
 *   - 不依赖 Node 版本与 NODE_USE_ENV_PROXY；
 *   - 按目标协议选择 HTTPS_PROXY / HTTP_PROXY，支持代理 Basic 认证与 NO_PROXY；
 *   - TLS 校验仍走 Node 默认信任链（NODE_EXTRA_CA_CERTS 在进程启动前已由 run-agent.sh 补齐）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Agent as UndiciAgent, ProxyAgent, fetch as undiciFetch } from 'undici';
const DEBUG_FILE = path.join(os.tmpdir(), 'cwa-bench-debug.log');
/** 把诊断信息写到临时目录（不含密钥/代理凭据），方便平台预检失败时定位。 */
export function benchDebug(line) {
    try {
        const clean = String(line ?? '')
            .replace(/\/\/[^/@\s]+@/g, '//***@')
            .replace(/Bearer\s+[A-Za-z0-9._\-]+/g, 'Bearer ***');
        fs.appendFileSync(DEBUG_FILE, `${new Date().toISOString()} [pid ${process.pid}] ${clean}\n`, 'utf8');
    }
    catch {
        // 诊断日志失败不影响评测
    }
}
function pickEnv(env, names) {
    for (const name of names) {
        const value = String(env[name] ?? '').trim();
        if (value)
            return value;
    }
    return '';
}
function parseProxy(raw) {
    let text = raw.trim();
    if (!text)
        return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text))
        text = `http://${text}`;
    try {
        const url = new URL(text);
        if (!url.hostname)
            return null;
        return url;
    }
    catch {
        return null;
    }
}
function noProxyMatch(target, env) {
    const raw = pickEnv(env, ['NO_PROXY', 'no_proxy']);
    if (!raw)
        return false;
    const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const port = target.port || (target.protocol === 'https:' ? '443' : '80');
    for (const part of raw.split(/[,\s]+/)) {
        const item = part.trim().toLowerCase();
        if (!item)
            continue;
        if (item === '*')
            return true;
        // 去掉协议前缀（少数环境会写成 http://host）
        const cleaned = item.replace(/^[a-z]+:\/\//, '');
        const lastColon = cleaned.lastIndexOf(':');
        let ruleHost = cleaned;
        let rulePort = '';
        if (lastColon > 0 && !cleaned.includes(']')) {
            rulePort = cleaned.slice(lastColon + 1);
            if (/^\d+$/.test(rulePort))
                ruleHost = cleaned.slice(0, lastColon);
            else
                rulePort = '';
        }
        if (rulePort && rulePort !== port)
            continue;
        ruleHost = ruleHost.replace(/^\[|\]$/g, '').replace(/^\*\./, '.').replace(/^\./, '');
        if (!ruleHost)
            continue;
        if (host === ruleHost || host.endsWith(`.${ruleHost}`))
            return true;
    }
    return false;
}
/** 当前进程创建过的代理连接池；失败重试时用于丢弃已失效/挂起的隧道。 */
const liveAgents = new Set();
/** 销毁现有代理连接池。下一次 fetch 会用全新隧道重连（用于超时/TLS 失败后的重试）。 */
export function resetProxyAgents() {
    for (const agent of liveAgents) {
        try {
            Promise.resolve(agent.destroy()).catch(() => undefined);
        }
        catch {
            // ignore
        }
    }
    liveAgents.clear();
    activeRoutes.clear();
}
let activeRoutes = new Map();
/**
 * 平台临时代理的用途边界（主机名白名单）：
 * 实测平台上只有模型网关域名经 127.0.0.1 临时代理稳定可达，Bing/官网/OSS 图床等外网
 * 经该代理全部超时，且并发外网隧道会触发平台「无法验证 HTTPS 连接」终止进程；
 * 而虚拟机直连外网正常。因此设置白名单后，仅白名单主机走临时代理，其余 http(s) 直连。
 * null = 不限制（全部走代理，保持原有行为）。
 */
let proxyOnlyHosts = null;
/** 设置仅走临时代理的主机白名单；传空/ null 恢复为全部走代理。 */
export function setProxyHostWhitelist(hosts) {
    const list = (hosts ?? []).map((item) => String(item ?? '').trim().toLowerCase()).filter(Boolean);
    proxyOnlyHosts = list.length > 0 ? new Set(list) : null;
    benchDebug(`proxy whitelist: ${proxyOnlyHosts ? [...proxyOnlyHosts].join(',') : '（不限制，全部走代理）'}`);
}
/** 直连外网用的 undici Agent（不读取 NODE_USE_ENV_PROXY，确保绕过平台临时代理）。 */
const directAgent = new UndiciAgent({
    connect: { timeout: 9000 },
    keepAliveTimeout: 4000,
    keepAliveMaxTimeout: 10_000,
});
function makeAgent(proxyUrl) {
    const username = decodeURIComponent(proxyUrl.username || '');
    const password = decodeURIComponent(proxyUrl.password || '');
    const clean = new URL(proxyUrl.toString());
    clean.username = '';
    clean.password = '';
    // keepAlive 设短一些：平台临时代理会随时回收空闲隧道，复用已关闭的隧道会表现为超时/ECONNRESET
    const options = {
        uri: clean.toString(),
        keepAliveTimeout: 1500,
        keepAliveMaxTimeout: 5000,
    };
    if (username || password) {
        const token = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
        options.token = `Basic ${token}`;
    }
    const label = `${clean.protocol}//${clean.host}${username || password ? '（带认证）' : ''}`;
    return { agent: new ProxyAgent(options), label };
}
/**
 * 让 globalThis.fetch 按平台注入的代理环境变量走临时代理。
 * 返回安装结果；重复调用是幂等的。
 */
export function installProxyFetch(env = process.env) {
    const httpsRaw = pickEnv(env, ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy']);
    const httpRaw = pickEnv(env, ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']);
    const httpsUrl = parseProxy(httpsRaw);
    const httpUrl = parseProxy(httpRaw);
    if (!httpsUrl && !httpUrl) {
        return { installed: false, summary: '直连（未设置 HTTP(S)_PROXY）' };
    }
    resetProxyAgents();
    const routes = activeRoutes;
    const getRoute = (url) => {
        if (noProxyMatch(url, env))
            return undefined;
        if (proxyOnlyHosts && !proxyOnlyHosts.has(url.hostname.toLowerCase()))
            return undefined;
        const isHttps = url.protocol === 'https:';
        const key = isHttps ? 'https' : 'http';
        const existing = routes.get(key);
        if (existing)
            return existing;
        const parsed = isHttps ? (httpsUrl ?? httpUrl) : (httpUrl ?? httpsUrl);
        if (!parsed)
            return undefined;
        const { agent, label } = makeAgent(parsed);
        liveAgents.add(agent);
        const route = { agent, label };
        routes.set(key, route);
        return route;
    };
    // 预创建，便于启动时就把代理配置错误暴露在日志里（真正建连仍在首次请求时）
    try {
        getRoute(new URL('https://example.invalid/'));
    }
    catch {
        // ignore
    }
    const originalFetch = globalThis.fetch.bind(globalThis);
    const proxyFetch = (input, init) => {
        let url;
        try {
            const href = typeof input === 'string'
                ? input
                : input instanceof URL
                    ? input.href
                    : String(input?.url ?? '');
            url = new URL(href);
        }
        catch {
            return originalFetch(input, init);
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
            return originalFetch(input, init);
        const route = getRoute(url);
        // 未配置代理时保持系统默认 fetch；配置了代理但不在白名单 → 显式直连（不能用 originalFetch，
        // 因为 run-agent.sh 设置了 NODE_USE_ENV_PROXY=1，Node 内置 fetch 仍会读环境变量走代理）。
        if (!route && !proxyOnlyHosts)
            return originalFetch(input, init);
        const via = route ? 'proxy' : 'direct';
        const dispatcher = route ? route.agent : directAgent;
        return undiciFetch(input, { ...(init ?? {}), dispatcher }).catch((error) => {
            const cause = error?.cause;
            const detail = cause
                ? ` | cause=${String(cause.code ?? cause.name ?? '')}:${String(cause.message ?? cause).slice(0, 200)}`
                : '';
            benchDebug(`fetch ${url.protocol}//${url.host} via ${via} failed: ${error?.name ?? 'Error'}: ${String(error?.message ?? error).slice(0, 300)}${detail}`);
            throw error;
        });
    };
    globalThis.fetch = proxyFetch;
    // 诊断：只记录变量名/代理 host，不记录凭据
    const caVars = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE']
        .map((name) => {
        const value = String(env[name] ?? '').trim();
        if (!value)
            return `${name}=∅`;
        const exists = (() => {
            try {
                return fs.existsSync(value);
            }
            catch {
                return false;
            }
        })();
        return `${name}=${value}(${exists ? '存在' : '不存在'})`;
    })
        .join(' ');
    const httpsLabel = routes.get('https')?.label ?? '无';
    const httpLabel = routes.get('http')?.label ?? '无';
    const summary = `代理 https=${httpsLabel} http=${httpLabel}；${caVars}`;
    benchDebug(`proxy installed: node=${process.version} ${summary}`);
    return { installed: true, summary };
}
//# sourceMappingURL=proxy.js.map