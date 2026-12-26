/**
 * tui/repl.ts —— 终端交互界面：事件驱动渲染 + 斜杠命令。
 * TUI 只订阅 Agent 事件、不参与调度；所有能力都在 core / preset 里，UI 可以整套替换。
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { agentPaths } from '../env.js';
import { VERSION } from '../paths.js';
import { createTheme, TurnRenderer } from './render.js';
function clip(text, max) {
    const single = String(text ?? '').replace(/\s+/g, ' ').trim();
    return single.length <= max ? single : `${single.slice(0, Math.max(1, max - 1))}…`;
}
function formatWhen(ms) {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime()))
        return '-';
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function banner(t, app, presetId, sessionId) {
    const engines = app.search?.names().join(', ') || '（未启用）';
    return [
        `${t.bold('cli-web-agent')} ${t.gray(`v${VERSION}`)} ${t.dim('· 插件化联网问答 Agent')}`,
        t.dim(`模型 ${app.llm.model} · 预设 ${presetId} · 会话 ${sessionId}`),
        t.dim(`搜索引擎 ${engines}`),
        t.dim('输入问题回车即问；/help 查看命令；Ctrl+C 中断当前回合；/quit 退出'),
        '',
    ].join('\n');
}
export async function runTui(opts) {
    const { app } = opts;
    let agent = opts.agent;
    let showReasoning = Boolean(opts.showReasoning ?? app.env.bool('SHOW_REASONING', false));
    const out = process.stdout;
    const t = createTheme(out);
    const renderer = new TurnRenderer(out, t, () => showReasoning);
    const paths = agentPaths(app.env);
    const print = (line = '') => out.write(`${line}\n`);
    // ── 输入历史（持久化到 agent home）──
    const loadHistory = () => {
        try {
            if (!fs.existsSync(paths.history))
                return [];
            const lines = fs.readFileSync(paths.history, 'utf8').split(/\r?\n/).filter((line) => line.trim());
            return lines.slice(-500).reverse();
        }
        catch {
            return [];
        }
    };
    const appendHistory = (line) => {
        try {
            fs.mkdirSync(path.dirname(paths.history), { recursive: true });
            fs.appendFileSync(paths.history, `${line.replace(/\r?\n/g, ' ')}\n`, 'utf8');
        }
        catch {
            // 历史写不进去不影响对话
        }
    };
    out.write(`${banner(t, app, agent.presetId, agent.session.id)}\n`);
    const terminal = Boolean(process.stdin.isTTY && out.isTTY);
    const rl = readline.createInterface({
        input: process.stdin,
        output: out,
        terminal,
        history: loadHistory(),
        historySize: 500,
        removeHistoryDuplicates: true,
    });
    let inputClosed = false;
    let quit = false;
    let pumping = false;
    let resolveDone = () => { };
    let currentTurn = false;
    const promptLabel = () => `${t.cyan('你')}${t.gray(' › ')}`;
    const prompt = () => {
        if (quit || inputClosed)
            return;
        rl.setPrompt(promptLabel());
        rl.prompt();
    };
    // ── 事件订阅（root 上的监听器可收到所有后代 agent 的事件）──
    const disposers = [];
    const sub = (event, fn) => {
        disposers.push(app.root.on(event, fn));
    };
    sub('step/start', (step, last) => {
        if (currentTurn)
            renderer.onStep(Number(step) || 0, Boolean(last));
    });
    sub('agent/assistant-stream', (chunk) => {
        if (currentTurn)
            renderer.onStream(chunk);
    });
    sub('tool/call', (call) => {
        if (currentTurn)
            renderer.onToolCall(call);
    });
    sub('tool/result', (result) => {
        if (currentTurn)
            renderer.onToolResult(result);
    });
    const runUserTurn = async (text) => {
        currentTurn = true;
        renderer.resetCounters();
        const started = Date.now();
        const before = { ...agent.session.usage };
        out.write('\n');
        try {
            await agent.runTurn(text);
        }
        finally {
            currentTurn = false;
            renderer.finishTurn();
        }
        const elapsed = ((Date.now() - started) / 1000).toFixed(1);
        const dPrompt = agent.session.usage.promptTokens - before.promptTokens;
        const dCompletion = agent.session.usage.completionTokens - before.completionTokens;
        const dCalls = agent.session.usage.calls - before.calls;
        const parts = [
            `用时 ${elapsed}s`,
            `工具 ${renderer.toolCount} 次`,
            `模型调用 ${dCalls} 次`,
            `tokens ${dPrompt}↑/${dCompletion}↓`,
        ];
        print(t.gray(`  ── ${parts.join(' · ')}`));
    };
    const showHelp = () => {
        print(t.bold('可用命令：'));
        const rows = [
            ['/help', '显示本帮助'],
            ['/tools', '当前预设可见的工具'],
            ['/engines', '搜索引擎状态（启用 / 跳过）'],
            ['/presets', '已注册的 preset 与挂载行状态'],
            ['/preset <id>', '切换 preset（仅限尚未开始对话的新会话）'],
            ['/new [preset]', '新开会话（可指定 preset）'],
            ['/sessions', '最近的会话列表'],
            ['/resume [id]', '恢复会话（默认最近一个）'],
            ['/log [n]', '回放当前会话最近 n 条'],
            ['/cost', '当前会话 token 用量'],
            ['/think', '展开 / 折叠思考过程'],
            ['/clear', '清屏'],
            ['/quit', '退出'],
        ];
        for (const [cmd, desc] of rows)
            print(`  ${t.cyan(cmd.padEnd(16))} ${desc}`);
        print(t.dim('  直接输入问题回车即可提问；Ctrl+C 中断当前回合。'));
    };
    const handleCommand = async (line) => {
        const [cmd, ...rest] = line.split(/\s+/);
        const arg = rest.join(' ').trim();
        switch (cmd) {
            case '/help':
            case '/?':
                showHelp();
                return;
            case '/tools': {
                const registry = agent.ctx.get('tools');
                const rows = registry.describe();
                if (rows.length === 0) {
                    print(t.dim('当前预设没有挂任何工具（纯对话模式）。'));
                    return;
                }
                print(t.bold(`当前预设 ${agent.presetId} 的工具（${rows.length}）：`));
                for (const row of rows) {
                    print(`  ${t.green('•')} ${t.bold(row.name)} ${t.dim(`${row.parallel ? '并行' : '串行'} · 超时 ${row.timeoutMs}ms`)}`);
                    print(t.dim(`    ${clip(row.description, 110)}`));
                }
                return;
            }
            case '/engines': {
                const desc = app.search?.describe() ?? [];
                if (desc.length === 0) {
                    print(t.dim('未启用搜索服务。'));
                    return;
                }
                print(t.bold('搜索引擎：'));
                for (const row of desc) {
                    if (row.enabled) {
                        print(`  ${t.green('✓')} ${row.name} ${t.dim(`权重 ${row.weight}${row.preferCleaned ? ' · 偏好清洗查询' : ''}${row.requiresKey ? ` · ${row.requiresKey}` : ''}`)}`);
                    }
                    else {
                        print(`  ${t.gray('✗')} ${row.name} ${t.yellow(row.reason ?? '未启用')}`);
                    }
                }
                return;
            }
            case '/presets': {
                const presets = app.presets;
                if (!presets) {
                    print(t.yellow('preset 服务未启动。'));
                    return;
                }
                const roster = presets.list();
                if (roster.length === 0) {
                    print(t.dim('没有注册任何 preset。'));
                    return;
                }
                print(t.bold('已注册的 preset：'));
                for (const row of roster) {
                    const tags = [row.isDefault ? '默认' : '', row.id === agent.presetId ? '当前' : ''].filter(Boolean).join(' · ');
                    print(`  ${row.broken ? t.red('✗') : t.green('▸')} ${t.bold(row.id)}${tags ? t.cyan(` [${tags}]`) : ''} ${row.name ?? ''}`);
                    if (row.description)
                        print(t.dim(`    ${row.description}`));
                    if (row.broken)
                        print(t.red(`    不可用：${row.broken}`));
                    for (const r of row.rows ?? []) {
                        const mark = r.status === 'active' ? t.green('✓') : r.status === 'disabled' ? t.gray('-') : t.red('✗');
                        const extra = r.error ? t.dim(` — ${r.error}`) : '';
                        print(`    ${mark} ${r.id} ${t.dim(`(${r.name})`)} ${r.status === 'active' ? '' : t.dim(r.status)}${extra}`);
                    }
                }
                return;
            }
            case '/preset': {
                if (!arg) {
                    print(`用法：/preset <id>；可用：${app.presets?.ids().join(', ') ?? '（无）'}`);
                    return;
                }
                try {
                    const id = await agent.selectPreset(arg);
                    print(t.green(`✓ 已切换 preset → ${id}`));
                }
                catch (error) {
                    print(t.yellow(`✗ ${error instanceof Error ? error.message : String(error)}`));
                }
                return;
            }
            case '/new': {
                try {
                    const next = app.createAgent(arg ? { presetId: arg } : {});
                    const old = agent;
                    agent = next;
                    await old.dispose();
                    print(t.green(`✓ 新会话 ${agent.session.id} · 预设 ${agent.presetId}`));
                }
                catch (error) {
                    print(t.red(`✗ 新建会话失败：${error instanceof Error ? error.message : String(error)}`));
                }
                return;
            }
            case '/resume': {
                try {
                    const next = arg ? app.agents.resume(arg) : app.agents.resume();
                    const old = agent;
                    agent = next;
                    await old.dispose();
                    print(t.green(`✓ 已恢复会话 ${agent.session.id} · 预设 ${agent.presetId} · ${agent.session.events.length} 条事件`));
                    print(t.dim('  用 /log 4 查看最近几轮，或直接继续提问。'));
                }
                catch (error) {
                    print(t.red(`✗ 恢复失败：${error instanceof Error ? error.message : String(error)}`));
                }
                return;
            }
            case '/sessions': {
                const rows = app.sessions.list(15);
                if (rows.length === 0) {
                    print(t.dim('还没有历史会话。'));
                    return;
                }
                print(t.bold('最近会话：'));
                for (const row of rows) {
                    print(`  ${t.cyan(row.id)} ${t.dim(formatWhen(row.updatedAt))} ${t.dim(`预设 ${row.preset ?? '-'} · ${row.turns} 轮`)} ${clip(row.title, 44)}`);
                }
                return;
            }
            case '/log': {
                const n = Math.max(1, Math.min(80, Number(arg) || 12));
                print(agent.session.transcript(n));
                return;
            }
            case '/cost': {
                const u = agent.session.usage;
                print(t.bold(`会话 ${agent.session.id}`));
                print(`  预设 ${agent.presetId} · 事件 ${agent.session.events.length} 条 · 日志 ${agent.session.path ?? '(未落盘)'}`);
                print(`  模型调用 ${u.calls} 次 · 输入 ${u.promptTokens} tokens · 输出 ${u.completionTokens} tokens`);
                return;
            }
            case '/think': {
                showReasoning = !showReasoning;
                print(t.green(`✓ 思考过程显示：${showReasoning ? '展开' : '折叠'}`));
                return;
            }
            case '/clear': {
                if (t.enabled)
                    out.write('\x1b[2J\x1b[3J\x1b[H');
                print(banner(t, app, agent.presetId, agent.session.id));
                return;
            }
            case '/quit':
            case '/exit':
                close();
                return;
            default:
                print(t.yellow(`未知命令 ${cmd}，输入 /help 查看帮助。`));
        }
    };
    const maybeDone = () => {
        if (quit || (inputClosed && !pumping && queue.length === 0))
            resolveDone();
    };
    const close = () => {
        if (quit)
            return;
        quit = true;
        try {
            rl.close();
        }
        catch {
            // ignore
        }
        maybeDone();
    };
    async function handleLine(raw) {
        const line = raw.trim();
        if (!line)
            return;
        try {
            if (line.startsWith('/')) {
                await handleCommand(line);
            }
            else {
                appendHistory(line);
                await runUserTurn(line);
            }
        }
        catch (error) {
            renderer.dispose();
            print(`\n${t.red(`✗ 出错：${error instanceof Error ? error.message : String(error)}`)}`);
        }
    }
    // 串行处理输入：管道输入时多行会一次性到达（甚至 EOF 先于处理完成），必须排队逐条执行
    const queue = [];
    const pump = async () => {
        if (pumping)
            return;
        pumping = true;
        try {
            while (queue.length > 0 && !quit) {
                const item = queue.shift();
                await handleLine(item);
            }
        }
        finally {
            pumping = false;
        }
        if (inputClosed || quit)
            maybeDone();
        else
            prompt();
    };
    rl.on('line', (raw) => {
        queue.push(raw);
        void pump();
    });
    rl.on('SIGINT', () => {
        if (currentTurn || agent.busy) {
            out.write('\n');
            agent.abort('用户中断');
            print(t.yellow('  ⏹ 正在中断当前回合…'));
            return;
        }
        if (terminal && rl.line && rl.line.length > 0) {
            // 半截输入：清掉当前行重新来
            rl.write(null, { ctrl: true, name: 'u' });
            prompt();
            return;
        }
        out.write('\n');
        close();
    });
    rl.on('close', () => {
        inputClosed = true;
        maybeDone();
    });
    prompt();
    await new Promise((resolve) => {
        resolveDone = resolve;
        if (inputClosed && !pumping && queue.length === 0)
            resolve();
    });
    for (const dispose of disposers) {
        try {
            dispose();
        }
        catch {
            // ignore
        }
    }
    renderer.dispose();
}
//# sourceMappingURL=repl.js.map