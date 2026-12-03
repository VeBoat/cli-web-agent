"""main.py —— 启动器：读 profile，把插件树装起来，然后跑 REPL。

对照 dsh：profile 是一份「装配清单」（谁先谁后、每层配置是什么），
`--dump-config` 能打印出实际装配结果，任何一个插件都能被别的实现替换掉。
"""
from __future__ import annotations

import argparse
import logging
import os
import sys
from pathlib import Path

import yaml

import config
from core.ctx import Ctx
from core.prompt import SystemPrompt
from core.session import SessionStore
from core.tools import ToolRegistry
from plugins.search import SearchService

ROOT = Path(__file__).parent
HOME = Path(getattr(config, "AGENT_HOME", Path.home() / ".cli-web-agent"))

_session = None      # None=没试过  False=用不了  PromptSession=可用
_plain = False       # --plain / CLI_PLAIN=1：退回内置 input


def load_profile(path: Path | None) -> dict:
    path = path or ROOT / "profiles" / "default.yml"
    with open(path, encoding="utf-8") as handle:
        return yaml.safe_load(handle) or {}


def bootstrap(profile: dict) -> Ctx:
    ctx = Ctx(label="root")
    # 内核服务先就位，插件只做「往里加东西」
    ctx.provide("sessions", SessionStore(HOME / "sessions"))
    ctx.provide("tools", ToolRegistry(ctx))
    ctx.provide("search", SearchService())
    ctx.provide("systemPrompt", SystemPrompt())
    ctx.mount_all(profile.get("plugins") or [])
    ctx.emit("ready")
    return ctx


def _make_prompt():
    """prompt_toolkit 自己接管键盘，跟 locale / termios 无关，中文退格按字符删。

    内置 input() 走 GNU readline（甚至没有 readline），行缓冲在非 UTF-8 locale 下
    按「字节」退格，删中文就剩半个字 —— 那个难用输入框的根因。
    """
    if _plain:
        return None
    try:
        from prompt_toolkit import PromptSession
        from prompt_toolkit.history import FileHistory
        from prompt_toolkit.styles import Style

        HOME.mkdir(parents=True, exist_ok=True)
        style = Style.from_dict({"bottom-toolbar": "bg:default #6b6b6b"})
        return PromptSession(
            history=FileHistory(str(HOME / "history")),
            style=style,
            bottom_toolbar="   /help 命令 · Ctrl+C 中断 · Ctrl+D 退出",
            complete_while_typing=False,
        )
    except Exception:
        return None


def _enable_readline() -> None:
    """没 prompt_toolkit 时的兜底：至少让 ↑↓ 有历史、粘贴不乱。"""
    try:
        import readline
        readline.parse_and_bind("set enable-bracketed-paste on")
        readline.parse_and_bind("set completion-ignore-case on")
    except Exception:
        pass


def ask(prompt_text: str) -> str:
    global _session
    if _session is None:
        _session = _make_prompt() or False
        if not _session:
            _enable_readline()
    if _session:
        from prompt_toolkit.formatted_text import ANSI
        return _session.prompt(ANSI(prompt_text))
    return input(prompt_text)


def handle_command(ctx: Ctx, text: str) -> bool:
    """返回 True 表示这条不是问题、不需要进 loop。"""
    loop = ctx.get("agent")
    if text == "/quit":
        return True
    if text == "/clear":
        loop.new_session()
        ctx.ui.note(f"已开新会话 {loop.session.id}")
        return True
    if text == "/tools":
        for name in ctx.tools.names():
            tool = ctx.tools.get(name)
            ctx.ui.note(f"{name} · parallel={tool.parallel} · timeout={tool.timeout}s · {tool.description[:40]}")
        return True
    if text == "/engines":
        for item in ctx.search.describe():
            ctx.ui.note(f"{item['name']} weight={item['weight']} cleaned={item['cleaned']}")
        return True
    if text == "/log":
        print(loop.session.transcript())
        return True
    if text == "/cost":
        usage = loop.session.usage
        ctx.ui.note(f"调用 {usage['calls']} 次 · prompt {usage['prompt']} · completion {usage['completion']} token")
        return True
    if text == "/help":
        print("  /help 帮助  /tools 工具  /engines 引擎  /log 会话日志")
        print("  /cost 用量  /clear 新会话  /quit 退出")
        return True
    return False


def main() -> None:
    global _plain

    parser = argparse.ArgumentParser("cli-web-agent")
    parser.add_argument("query", nargs="*", help="一次性提问（不给就进 REPL）")
    parser.add_argument("--profile", default=None, help="profiles/*.yml")
    parser.add_argument("--dump-config", action="store_true", help="打印装配结果后退出")
    parser.add_argument("--no-stream", action="store_true")
    parser.add_argument("-v", "--verbose", action="store_true")
    parser.add_argument("--plain", action="store_true",
                        help="不用 prompt_toolkit，退回内置 input（终端不兼容时用）")
    args = parser.parse_args()

    _plain = bool(args.plain or os.environ.get("CLI_PLAIN"))

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.WARNING,
        format="%(levelname)s %(name)s: %(message)s",
    )

    profile = load_profile(Path(args.profile) if args.profile else None)

    if args.dump_config:
        print(yaml.safe_dump(profile, allow_unicode=True, sort_keys=False))
        return

    if args.no_stream:
        for entry in profile.get("plugins") or []:
            if isinstance(entry, dict) and entry["entry"].endswith("tui:TuiPlugin"):
                entry.setdefault("config", {})["stream"] = False

    try:
        ctx = bootstrap(profile)
    except Exception as exc:
        if args.verbose:
            raise
        print(f"启动失败：{type(exc).__name__}: {exc}")
        hint = {
            "ModuleNotFoundError": "缺文件或缺依赖；core/ plugins/ tools/ 下都要有空的 __init__.py",
            "ImportError": "profile 里的 entry 路径写错，或工具模块名对不上",
            "LookupError": "插件顺序问题：它依赖的服务还没有插件提供（往前挪 provider，往后放 consumer）",
            "KeyError": "服务/工具重名，同一个插件挂了两遍",
            "ValueError": "多半是 .env 没填 LLM_MODEL；也可以直接改 profiles/default.yml 里的 model",
        }.get(type(exc).__name__)
        if hint:
            print(f"  {hint}")
        print("  python main.py -v 可以看完整堆栈")
        sys.exit(1)
    if args.no_stream:
        ctx.get("ui").cfg["stream"] = False

    loop = ctx.get("agent")
    question = " ".join(args.query).strip()

    if question:                                  # headless：一次问答就退出
        if ctx.has("ui"):
            ctx.get("ui").cfg["quiet"] = True     # 别让 TUI 和这里各打一遍
        print(loop.turn(question))
        return

    ctx.ui.banner(ctx)
    sys.stdout.flush()
    while True:
        try:
            text = ask("\033[1;38;5;51m  ❯ \033[0m").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            break
        if not text:
            continue
        if text.startswith("/"):
            if text == "/quit":
                print("  再见")
                break
            handle_command(ctx, text)
            continue

        try:
            answer = loop.turn(text)
        except KeyboardInterrupt:
            print("\n  ⚠ 已中断")
            continue
        ctx.ui.finish(answer)


try:
    main()
except KeyboardInterrupt:
    sys.exit(130)
