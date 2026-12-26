#!/usr/bin/env node
/**
 * main.ts —— 命令行入口。
 *   cwa [chat] [--preset p] [--resume] [--session id] [--reasoning]   交互式 TUI（默认）
 *   cwa ask <问题> [--preset p] [--json] [--plain] [--reasoning]       一次性问答
 *   cwa search <关键词> [--top n] [--only a,b] [--fresh] [--json]      只测搜索
 *   cwa fetch <url> [--max-chars n] [--json]                           只测抓取
 *   cwa presets [--json] / doctor [--json] [--no-network] / plugins / profiles
 */
import process from 'node:process';
import { createApp, HOST_PLUGINS } from './app.js';
import { runBench } from './bench/runner.js';
import { Env } from './env.js';
import { PROJECT_ROOT, VERSION } from './paths.js';
import { listBuiltinPlugins } from './plugins/catalog.js';
import { formatFetchResult, formatSearchOutcome } from './plugins/tools-web.js';
import { listProfiles } from './profile.js';
import { createTheme, TurnRenderer } from './tui/render.js';
import { runTui } from './tui/repl.js';
function parseArgs(argv, valueFlags = []) {
    const positionals = [];
    const flags = {};
    const needValue = new Set(valueFlags);
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === '--') {
            positionals.push(...argv.slice(i + 1));
            break;
        }
        if (token.startsWith('--') && token.length > 2) {
            const eq = token.indexOf('=');
            const name = eq > 0 ? token.slice(2, eq) : token.slice(2);
            if (eq > 0) {
                flags[name] = token.slice(eq + 1);
                continue;
            }
            if (needValue.has(`--${name}`)) {
                const next = argv[i + 1];
                if (next === undefined || next.startsWith('--'))
                    throw new Error(`选项 --${name} 需要一个值`);
                flags[name] = next;
                i++;
                continue;
            }
            flags[name] = true;
            continue;
        }
        if (token === '-h') {
            flags.help = true;
            continue;
        }
        if (token === '-v') {
            flags.version = true;
            continue;
        }
        positionals.push(token);
    }
    return { positionals, flags };
}
function str(value) {
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}
function errorText(error) {
    if (error && typeof error === 'object') {
        const e = error;
        const code = e.code ? ` [${e.code}]` : '';
        return `${e.name ?? 'Error'}${code}: ${e.message ?? String(error)}`;
    }
    return String(error);
}
function friendlyAgentError(error, app) {
    const message = errorText(error);
    if (error && typeof error === 'object' && error.code?.startsWith('agent-preset/')) {
        const ids = app?.presets?.ids().join(', ') ?? '';
        return `${message}\n可用 preset：${ids || '（无）'}`;
    }
    return message;
}
// ───────────────────────────── chat（TUI）─────────────────────────────
async function cmdChat(argv) {
    const args = parseArgs(argv, ['--preset', '--session', '--profile']);
    if (args.flags.help) {
        printHelp();
        return 0;
    }
    const profile = str(args.flags.profile);
    let app;
    try {
        app = await createApp({ profile });
    }
    catch (error) {
        console.error(`启动失败：${errorText(error)}`);
        return 1;
    }
    let agent;
    try {
        agent = app.createAgent({
            presetId: str(args.flags.preset),
            sessionId: str(args.flags.session),
            resume: Boolean(args.flags.resume) || Boolean(args.flags.session),
        });
    }
    catch (error) {
        console.error(`创建会话失败：${friendlyAgentError(error, app)}`);
        await app.close().catch(() => { });
        return 1;
    }
    try {
        await runTui({ app, agent, showReasoning: args.flags.reasoning === true });
    }
    finally {
        await app.close().catch(() => { });
    }
    return 0;
}
// ───────────────────────────── ask ─────────────────────────────
async function cmdAsk(argv) {
    const args = parseArgs(argv, ['--preset', '--session', '--profile']);
    if (args.flags.help) {
        printHelp();
        return 0;
    }
    const question = args.positionals.join(' ').trim();
    if (!question) {
        console.error('用法：cwa ask <问题> [--preset p] [--json] [--plain] [--reasoning] [--session id | --resume]');
        return 1;
    }
    const jsonMode = args.flags.json === true;
    const plain = args.flags.plain === true;
    const showReasoning = args.flags.reasoning === true;
    let app;
    try {
        app = await createApp({ profile: str(args.flags.profile) });
    }
    catch (error) {
        console.error(`启动失败：${errorText(error)}`);
        return 1;
    }
    try {
        let agent;
        try {
            agent = app.createAgent({
                presetId: str(args.flags.preset),
                sessionId: str(args.flags.session),
                resume: Boolean(args.flags.resume) || Boolean(args.flags.session),
            });
        }
        catch (error) {
            console.error(`创建会话失败：${friendlyAgentError(error, app)}`);
            return 1;
        }
        if (jsonMode || plain) {
            // 安静模式：不渲染过程，只输出结果
            const started = Date.now();
            const before = { ...agent.session.usage };
            const answer = await agent.runTurn(question);
            const result = {
                answer,
                sessionId: agent.session.id,
                preset: agent.presetId,
                model: app.llm.model,
                elapsedMs: Date.now() - started,
                usage: {
                    promptTokens: agent.session.usage.promptTokens - before.promptTokens,
                    completionTokens: agent.session.usage.completionTokens - before.completionTokens,
                    calls: agent.session.usage.calls - before.calls,
                },
            };
            if (jsonMode) {
                process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
            }
            else {
                process.stdout.write(`${answer.trim()}\n`);
            }
            return answer.startsWith('出错了：') ? 2 : 0;
        }
        // 交互式渲染：订阅事件，流式输出
        const t = createTheme(process.stdout);
        const renderer = new TurnRenderer(process.stdout, t, () => showReasoning);
        let current = true;
        const disposers = [
            app.root.on('step/start', (step, last) => {
                if (current)
                    renderer.onStep(Number(step) || 0, Boolean(last));
            }),
            app.root.on('agent/assistant-stream', (chunk) => {
                if (current)
                    renderer.onStream(chunk);
            }),
            app.root.on('tool/call', (call) => {
                if (current)
                    renderer.onToolCall(call);
            }),
            app.root.on('tool/result', (result) => {
                if (current)
                    renderer.onToolResult(result);
            }),
        ];
        const started = Date.now();
        const before = { ...agent.session.usage };
        process.stdout.write(`${t.dim(`预设 ${agent.presetId} · 模型 ${app.llm.model} · 会话 ${agent.session.id}`)}\n\n`);
        let answer = '';
        try {
            answer = await agent.runTurn(question);
        }
        finally {
            current = false;
            renderer.finishTurn();
            for (const dispose of disposers) {
                try {
                    dispose();
                }
                catch {
                    // ignore
                }
            }
        }
        const elapsed = ((Date.now() - started) / 1000).toFixed(1);
        const dPrompt = agent.session.usage.promptTokens - before.promptTokens;
        const dCompletion = agent.session.usage.completionTokens - before.completionTokens;
        process.stdout.write(`${t.gray(`\n── 用时 ${elapsed}s · 工具 ${renderer.toolCount} 次 · tokens ${dPrompt}↑/${dCompletion}↓ · 会话 ${agent.session.id}`)}\n`);
        return answer.startsWith('出错了：') ? 2 : 0;
    }
    finally {
        await app.close().catch(() => { });
    }
}
// ───────────────────────────── search ─────────────────────────────
async function cmdSearch(argv) {
    const args = parseArgs(argv, ['--top', '--only', '--profile']);
    if (args.flags.help) {
        printHelp();
        return 0;
    }
    const query = args.positionals.join(' ').trim();
    if (!query) {
        console.error('用法：cwa search <关键词> [--top n] [--only bing_cn,baidu] [--fresh] [--json]');
        return 1;
    }
    const app = await createApp({ profile: str(args.flags.profile) }).catch((error) => {
        console.error(`启动失败：${errorText(error)}`);
        return undefined;
    });
    if (!app)
        return 1;
    try {
        if (!app.search) {
            console.error('搜索服务未启动（检查 profile 中的 search-service 插件）。');
            return 1;
        }
        const topK = Number(str(args.flags.top) ?? 8);
        const only = str(args.flags.only)?.split(/[,，]/).map((item) => item.trim()).filter(Boolean);
        const outcome = await app.search.search(query, { topK, only, fresh: args.flags.fresh === true });
        if (args.flags.json) {
            process.stdout.write(`${JSON.stringify(outcome, null, 2)}\n`);
        }
        else {
            process.stdout.write(`${formatSearchOutcome(outcome)}\n`);
        }
        return outcome.hits.length > 0 ? 0 : 3;
    }
    finally {
        await app.close().catch(() => { });
    }
}
// ───────────────────────────── fetch ─────────────────────────────
async function cmdFetch(argv) {
    const args = parseArgs(argv, ['--max-chars', '--profile']);
    if (args.flags.help) {
        printHelp();
        return 0;
    }
    const url = args.positionals[0];
    if (!url) {
        console.error('用法：cwa fetch <url> [--max-chars n] [--json]');
        return 1;
    }
    const app = await createApp({ profile: str(args.flags.profile) }).catch((error) => {
        console.error(`启动失败：${errorText(error)}`);
        return undefined;
    });
    if (!app)
        return 1;
    try {
        if (!app.fetcher) {
            console.error('抓取服务未启动（检查 profile 中的 web-fetcher 插件）。');
            return 1;
        }
        const maxChars = Math.max(500, Math.min(100_000, Number(str(args.flags.maxChars) ?? 6000)));
        const result = await app.fetcher.get(url, { fresh: true });
        if (args.flags.json) {
            process.stdout.write(`${JSON.stringify({ ...result }, null, 2)}\n`);
            return result.error ? 1 : 0;
        }
        if (result.error) {
            console.error(`抓取失败：${result.error}`);
            return 1;
        }
        process.stdout.write(`${formatFetchResult(result, maxChars)}\n`);
        return 0;
    }
    finally {
        await app.close().catch(() => { });
    }
}
// ───────────────────────────── presets / plugins / profiles ─────────────────────────────
async function cmdPresets(argv) {
    const args = parseArgs(argv, ['--profile']);
    const app = await createApp({ profile: str(args.flags.profile) }).catch((error) => {
        console.error(`启动失败：${errorText(error)}`);
        return undefined;
    });
    if (!app)
        return 1;
    try {
        if (!app.presets) {
            console.error('preset 服务未启动。');
            return 1;
        }
        const roster = app.presets.list();
        const inspection = app.presets.inspectCompositions();
        if (args.flags.json) {
            process.stdout.write(`${JSON.stringify({ defaultId: app.presets.defaultId, roster, inspection }, null, 2)}\n`);
            return 0;
        }
        const t = createTheme(process.stdout);
        console.log(t.bold(`已注册 ${roster.length} 个 preset（默认 ${app.presets.defaultId ?? '无'}）：`));
        for (const row of roster) {
            const tags = [row.isDefault ? '默认' : '', row.broken ? '损坏' : ''].filter(Boolean).join(' · ');
            console.log(`${t.bold(row.id)}${tags ? t.cyan(` [${tags}]`) : ''} ${row.name ?? ''}${row.description ? t.dim(` — ${row.description}`) : ''}`);
            if (row.broken)
                console.log(t.red(`  不可用：${row.broken}`));
            for (const r of row.rows ?? []) {
                const mark = r.status === 'active' ? '✓' : r.status === 'disabled' ? '-' : '✗';
                console.log(t.dim(`  ${mark} ${r.id} (${r.name}) ${r.status}${r.error ? ` — ${r.error}` : ''}`));
            }
        }
        if (inspection.length > 0) {
            console.log(t.dim(`活跃代际：${inspection.map((g) => `${g.id}(users=${g.users}${g.retired ? ',retired' : ''})`).join('，')}`));
        }
        return 0;
    }
    finally {
        await app.close().catch(() => { });
    }
}
function cmdPlugins() {
    const t = createTheme(process.stdout);
    console.log(t.bold('宿主插件（profile 中使用）：'));
    for (const [name, plugin] of Object.entries(HOST_PLUGINS)) {
        console.log(`  ${name} ${t.dim(`→ ${plugin.name}；依赖 [${(plugin.inject ?? []).join(', ') || '无'}]`)}`);
    }
    console.log(t.bold('预设插件（preset YAML 中使用）：'));
    for (const item of listBuiltinPlugins()) {
        console.log(`  ${item.name} ${t.dim(`→ ${item.plugin}；依赖 [${item.inject.join(', ') || '无'}]`)}`);
    }
    return 0;
}
function cmdProfiles() {
    const t = createTheme(process.stdout);
    const rows = listProfiles();
    if (rows.length === 0) {
        console.log('profiles/ 下没有 profile 文件。');
        return 0;
    }
    for (const row of rows)
        console.log(`${t.bold(row.name)} ${t.dim(row.file)}`);
    return 0;
}
function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
        timer.unref?.();
        promise.then((value) => {
            clearTimeout(timer);
            resolve(value);
        }, (error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}
async function cmdDoctor(argv) {
    const args = parseArgs(argv, ['--profile']);
    const noNetwork = args.flags['no-network'] === true;
    const env = Env.load({ rootDir: PROJECT_ROOT });
    const checks = [];
    const add = (name, ok, detail, warn = false) => checks.push({ name, ok, detail, warn });
    add('运行时', true, `node ${process.version} · ${process.platform} ${process.arch}`);
    let app;
    try {
        app = await createApp({ env, profile: str(args.flags.profile) });
        add('宿主装配', true, `profile=${app.profile.name} · 宿主插件 ${app.profile.plugins.filter((p) => !p.disabled).length} 个`);
    }
    catch (error) {
        add('宿主装配', false, errorText(error));
    }
    const baseUrl = env.get('LLM_BASE_URL', 'https://api.deepseek.com');
    const model = env.get('LLM_MODEL', 'deepseek-v4-flash');
    add('LLM 配置', env.has('LLM_API_KEY') || Boolean(app?.llm), `base=${baseUrl} · model=${model} · key=${env.masked('LLM_API_KEY')}`);
    if (app && !noNetwork && typeof app.llm.listModels === 'function') {
        try {
            const models = await withTimeout(app.llm.listModels(), 10_000, '/models');
            add('LLM 连通性', models.length > 0, `可用模型：${models.slice(0, 8).join(', ')}${models.length > 8 ? ` 等 ${models.length} 个` : ''}`);
        }
        catch (error) {
            add('LLM 连通性', false, errorText(error));
        }
    }
    if (app?.presets) {
        const roster = app.presets.list();
        const broken = roster.filter((row) => row.broken);
        const detail = `共 ${roster.length} 个：${roster.map((row) => `${row.id}${row.isDefault ? '*' : ''}${row.broken ? '(损坏)' : ''}`).join(', ')}` +
            (broken.length > 0 ? `；损坏：${broken.map((row) => `${row.id}: ${row.broken}`).join(' | ')}` : '');
        add('Preset', roster.length > 0 && broken.length === 0, detail);
    }
    if (app?.search) {
        const desc = app.search.describe();
        const enabled = desc.filter((row) => row.enabled).map((row) => row.name);
        const skipped = desc.filter((row) => !row.enabled).map((row) => `${row.name}(${row.reason ?? '跳过'})`);
        add('搜索引擎配置', enabled.length > 0, `启用：${enabled.join(', ') || '无'}${skipped.length > 0 ? `；跳过：${skipped.join(', ')}` : ''}`);
        if (!noNetwork && enabled.length > 0) {
            try {
                const outcome = await withTimeout(app.search.search('DeepSeek', { topK: 3, perProvider: 2, fresh: true }), 20_000, '搜索');
                const stats = Object.entries(outcome.stats)
                    .map(([name, stat]) => `${name}:${stat.error ? (stat.error === 'timeout' ? '超时' : `失败`) : `${stat.n}条/${stat.ms}ms`}`)
                    .join('  ');
                add('搜索连通性', outcome.hits.length > 0, `${stats}；融合后 ${outcome.hits.length} 条，用时 ${outcome.elapsed >= 1000 ? `${(outcome.elapsed / 1000).toFixed(2)}s` : `${outcome.elapsed}ms`}`);
            }
            catch (error) {
                add('搜索连通性', false, errorText(error));
            }
        }
    }
    if (app?.fetcher && !noNetwork) {
        try {
            const result = await withTimeout(app.fetcher.get('https://example.com', { fresh: true }), 30_000, '抓取');
            add('抓取连通性', !result.error, result.error ? String(result.error) : `来源 ${result.source} · 标题「${result.title}」· 正文 ${result.text.length} 字`);
        }
        catch (error) {
            add('抓取连通性', false, errorText(error));
        }
    }
    if (app)
        await app.close().catch(() => { });
    if (args.flags.json) {
        process.stdout.write(`${JSON.stringify(checks, null, 2)}\n`);
        return 0;
    }
    const t = createTheme(process.stdout);
    console.log(t.bold(`cli-web-agent v${VERSION} 自检`));
    for (const check of checks) {
        const mark = check.ok ? t.green('✓') : check.warn ? t.yellow('!') : t.red('✗');
        console.log(`${mark} ${check.name.padEnd(12)} ${check.detail}`);
    }
    const failed = checks.filter((check) => !check.ok);
    console.log(failed.length === 0 ? t.green('\n全部通过。') : t.yellow(`\n${failed.length} 项未通过（网络受限时搜索/抓取失败可忽略，可加 --no-network 跳过联网检查）。`));
    return 0;
}
// ───────────────────────────── help / main ─────────────────────────────
function printHelp() {
    console.log(`cli-web-agent v${VERSION} —— 插件化联网问答 Agent（TypeScript / Node.js）

用法：
  cwa [chat] [选项]                 交互式 TUI（默认命令）
  cwa ask <问题> [选项]             一次性提问并输出回答
  cwa search <关键词> [选项]        只运行多引擎搜索（调试）
  cwa fetch <url> [选项]            只抓取并提取正文（调试）
  cwa presets [--json]              列出 preset 及其挂载行状态
  cwa doctor [--no-network] [--json] 环境、模型、搜索、抓取自检
  cwa bench --baseurl <url> --key <k> prompt "<完整题面>"
                                    harness-bench 评测协议入口（写 answer.txt / trace.jsonl，
                                    stdout 只输出一组 <hb_result>…</hb_result>）
  cwa plugins                       列出宿主/预设插件名
  cwa profiles                      列出可用 profile
  cwa --version | --help

chat 选项：
  --preset <id>        指定 preset（standard / deep / minimal / chat）
  --new                新会话（默认）
  --session <id>       恢复指定会话          --resume [id]  恢复最近会话
  --reasoning          显示模型的思考过程
  --profile <名字|路径> 使用指定宿主 profile

ask 选项：
  --preset <id>  --session <id>  --resume  --profile <p>
  --json               输出 JSON（answer / sessionId / preset / usage / elapsedMs）
  --plain              只输出最终答案文本
  --reasoning          渲染模式下显示思考过程

search 选项：--top <n>  --only bing_cn,baidu,...  --fresh  --json
fetch  选项：--max-chars <n>  --json

在 TUI 里输入 /help 查看斜杠命令。`);
}
async function main() {
    const argv = process.argv.slice(2);
    const cmd = argv[0];
    if (!cmd)
        return cmdChat([]);
    switch (cmd) {
        case 'chat':
        case 'tui':
            return cmdChat(argv.slice(1));
        case 'ask':
            return cmdAsk(argv.slice(1));
        case 'search':
            return cmdSearch(argv.slice(1));
        case 'fetch':
            return cmdFetch(argv.slice(1));
        case 'presets':
            return cmdPresets(argv.slice(1));
        case 'doctor':
            return cmdDoctor(argv.slice(1));
        case 'bench':
            return runBench(argv.slice(1));
        case 'plugins':
            return cmdPlugins();
        case 'profiles':
            return cmdProfiles();
        case 'help':
        case '--help':
        case '-h':
            printHelp();
            return 0;
        case '--version':
        case '-v':
        case 'version':
            console.log(VERSION);
            return 0;
        default:
            if (cmd.startsWith('-')) {
                return cmdChat(argv);
            }
            console.error(`未知命令：${cmd}\n`);
            printHelp();
            return 1;
    }
}
main()
    .then((code) => {
    process.exitCode = code;
})
    .catch((error) => {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    process.exitCode = 1;
});
//# sourceMappingURL=main.js.map