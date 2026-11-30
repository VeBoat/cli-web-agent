import json
import re
import sys
import difflib

from openai import OpenAI

import config
from tools.web_search import search, format_results
from tools.web_fetch import fetch

# ---- Claude Code 风格输入框 ----
try:
    from prompt_toolkit import Application
    from prompt_toolkit.buffer import Buffer
    from prompt_toolkit.key_binding import KeyBindings
    from prompt_toolkit.layout.containers import HSplit, VSplit, Window
    from prompt_toolkit.layout.controls import BufferControl, FormattedTextControl
    from prompt_toolkit.layout.layout import Layout
    from prompt_toolkit.styles import Style
    from prompt_toolkit.history import InMemoryHistory
    from prompt_toolkit.widgets import Frame
    _HAS_PTK = True
except ImportError:
    _HAS_PTK = False

client = OpenAI(base_url=config.LLM_BASE_URL, api_key=config.LLM_API_KEY)

RESET = "\033[0m"
BOLD = "\033[1m"
DIM = "\033[2m"
CYAN = "\033[36m"
GREEN = "\033[32m"
YELLOW = "\033[33m"
RED = "\033[31m"
BLUE = "\033[34m"
WHITE = "\033[97m"

CLAUDE_ORANGE = "#d97757"


def paint(text, color):
    return f"{color}{text}{RESET}"


_input_history = []


def claude_input():
    """仿 Claude Code 输入框：带边框 + ❯ 提示符 + 底部快捷键栏。
    返回 (文本, 动作)，动作为 ok / interrupt / quit。"""
    if not _HAS_PTK:
        try:
            return input(paint("❯ ", YELLOW)).strip(), "ok"
        except (EOFError, KeyboardInterrupt):
            return "", "quit"

    hist = InMemoryHistory()
    for h in _input_history:
        hist.append_string(h)
    buffer = Buffer(history=hist, enable_history_search=True)
    kb = KeyBindings()

    @kb.add("enter")
    def _(event):
        event.app.exit(result=("done", buffer.text.strip()))

    @kb.add("c-c")
    def _(event):
        event.app.exit(result=("interrupt", ""))

    @kb.add("c-d")
    def _(event):
        if not buffer.text:
            event.app.exit(result=("quit", ""))

    frame = Frame(
        VSplit([
            Window(
                content=FormattedTextControl([("class:arrow", " ❯ ")]),
                width=4,
            ),
            Window(content=BufferControl(buffer=buffer)),
        ]),
        height=1,
    )

    toolbar = Window(
        content=FormattedTextControl([
            ("class:tip", " ? "),
            ("class:key", "快捷键   "),
            ("class:tip", "↑↓ "),
            ("class:key", "翻历史   "),
            ("class:tip", "Ctrl+C "),
            ("class:key", "中断   "),
            ("class:tip", "Ctrl+D "),
            ("class:key", "退出"),
        ]),
        height=1,
    )

    app = Application(
        layout=Layout(HSplit([frame, toolbar])),
        key_bindings=kb,
        style=Style.from_dict({
            "arrow": CLAUDE_ORANGE + " bold",
            "frame.border": "#5f5f5f",
            "tip": CLAUDE_ORANGE + " bold",
            "key": "#888888",
        }),
        full_screen=False,
        mouse_support=False,
    )
    try:
        action, text = app.run()
    except (EOFError, KeyboardInterrupt):
        return "", "quit"
    if action == "done" and text:
        _input_history.append(text)
    return text, ("ok" if action == "done" else action)


def render_answer(text):
    text = re.sub(r"cr-emphasis:0(.+?)cr-emphasis:1", lambda m: paint(m.group(1), BOLD), text)
    text = re.sub(r"^#{1,6}\s*", "", text, flags=re.M)
    return text


TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "多引擎联网搜索并融合结果，用于回答需要最新信息的问题。",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "搜索关键词"},
                    "top_k": {"type": "integer", "description": "返回条数，默认 8"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "web_fetch",
            "description": "抓取指定 URL 的网页正文，需要细读某条结果时使用。",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "完整 URL"},
                    "max_chars": {"type": "integer", "description": "最多字符数，默认 8000"},
                },
                "required": ["url"],
            },
        },
    },
]

SYSTEM = (
    "你是一个带联网能力的命令行助手。"
    "搜索到结果时，基于结果简洁作答并注明来源 URL。"
    "搜索结果为空或无关时，直接用已有知识给出最可能的答案，"
    "末尾一句『未核实』即可。禁止写「我无法确定」「我的判断」"
    "这类长篇分析，也不要复盘搜索过程。"
)


def show_tool(name, args):
    detail = json.dumps(args, ensure_ascii=False)
    print(f"  {YELLOW}[工具] {name}({detail}){RESET}", file=sys.stderr)


def run_tool(name, args, seen=None):
    if seen is None:
        seen = set()
    if name == "web_search":
        query = args.get("query", "")
        key = "".join(query.lower().split())
        for prev in seen:
            if difflib.SequenceMatcher(None, key, prev).ratio() > 0.7:
                return f"与之前搜索的「{prev}」高度相似，结果见上文，请勿重复搜索。"
        seen.add(key)
        results = search(query, top_k=min(args.get("top_k", 8), 5))
        return format_results(results, query)
    if name == "web_fetch":
        return fetch(args.get("url", ""), max_chars=args.get("max_chars", 8000))
    return f"未知工具: {name}"


def msg_to_dict(msg):
    d = {"role": msg.role, "content": msg.content}
    if getattr(msg, "tool_calls", None):
        d["tool_calls"] = [
            {
                "id": tc.id,
                "type": "function",
                "function": {
                    "name": tc.function.name,
                    "arguments": tc.function.arguments,
                },
            }
            for tc in msg.tool_calls
        ]
    return d


def chat(user_text, history):
    user_msg = {"role": "user", "content": user_text}
    messages = [{"role": "system", "content": SYSTEM}] + history + [user_msg]
    new_turns = [user_msg]
    seen_queries = set()
    tool_count = 0
    MAX_TOOLS = 8

    for round_idx in range(8):
        if round_idx == 6:
            messages.append({"role": "user",
                             "content": "请立即给出最终答案，不要再调用任何工具。"})
        resp = client.chat.completions.create(
            model=config.LLM_MODEL, messages=messages, tools=TOOLS,
            tool_choice="auto",
        )
        msg = resp.choices[0].message
        d = msg_to_dict(msg)
        messages.append(d)
        new_turns.append(d)

        if not msg.tool_calls:
            return (msg.content or ""), history + new_turns

        for tc in msg.tool_calls:
            args = json.loads(tc.function.arguments)
            show_tool(tc.function.name, args)
            if tool_count >= MAX_TOOLS:
                result = "已达到工具调用上限，请直接基于已有信息回答。"
            else:
                tool_count += 1
                result = run_tool(tc.function.name, args, seen_queries)
            tool_msg = {"role": "tool", "tool_call_id": tc.id, "content": result}
            messages.append(tool_msg)
            new_turns.append(tool_msg)

    return "（回答失败，请重试）", history + new_turns


def banner():
    line = "  " + "─" * 46
    print()
    print(paint(line, CYAN))
    print(paint("  │", CYAN) + paint("  CLI Web Agent", CYAN + BOLD) +
          paint("  ·  多引擎联网助手", DIM) + paint("  │", CYAN))
    print(paint(line, CYAN))
    print(paint("   /help 帮助   /clear 清空   /quit 退出", DIM))
    print(paint("   输入框: ↑↓ 翻历史  Ctrl+C 中断  Ctrl+D 退出", DIM))
    print()


def main():
    if not config.LLM_MODEL:
        print(paint("!! 请先在 .env 里填 LLM_MODEL", RED))
        sys.exit(1)

    banner()
    history = []
    while True:
        user, action = claude_input()
        if action == "quit":
            print(paint("  再见", DIM))
            break
        if action == "interrupt":
            print(paint("  已取消", YELLOW))
            continue
        if not user:
            continue
        if user == "/quit":
            print(paint("  再见", DIM))
            break
        if user == "/clear":
            history = []
            print(paint("  ✓ 已清空对话历史", YELLOW))
            continue
        if user == "/help":
            print(paint("  /help 帮助  /clear 清空  /quit 退出", YELLOW))
            print(paint("  ↑↓ 翻历史  Ctrl+C 中断  Ctrl+D 退出", YELLOW))
            continue

        try:
            answer, history = chat(user, history)
            print()
            print(paint("  ─────────────────────────────", DIM))
            print(paint("助手 ❯ ", BLUE + BOLD) + render_answer(answer))
            print()
        except KeyboardInterrupt:
            print(paint("\n  ⚠ 已中断当前回答", YELLOW))
            continue
        except Exception as e:
            print(paint(f"  [错误] {type(e).__name__}: {e}", RED))


if __name__ == "__main__":
    main()
