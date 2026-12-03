"""plugins/tui.py —— 终端渲染。只订阅事件，不参与调度。

dsh 里 Web/Desktop/CLI 都只是「事件消费者」，所以这里把渲染做成插件：
换成 rich、换成 WebSocket、换成 IDE 插件，都不需要动 loop 和工具。
"""
from __future__ import annotations

import sys

RESET, BOLD, DIM = "\033[0m", "\033[1m", "\033[2m"
RED, GREEN, YELLOW = "\033[31m", "\033[32m", "\033[33m"

# 256 色板：logo 从上到下由亮转暗，其余文字只用很淡的灰，不抢戏
LOGO_GRADIENT = ["\033[38;5;51m", "\033[38;5;45m", "\033[38;5;39m",
                 "\033[38;5;33m", "\033[38;5;27m", "\033[38;5;25m"]
ACCENT = "\033[1;38;5;51m"
MUTED = "\033[38;5;245m"
FAINT = "\033[38;5;240m"
GHOST = "\033[38;5;238m"

BANNER_ART = [
    " ██████╗██╗     ██╗",
    "██╔════╝██║     ██║",
    "██║     ██║     ██║",
    "██║     ██║     ██║",
    "╚██████╗███████╗██║",
    " ╚═════╝╚══════╝╚═╝",
]


def paint(text: str, color: str) -> str:
    return f"{color}{text}{RESET}"


def _err(text: str) -> None:
    print(text, file=sys.stderr)


class TuiPlugin:
    name = "tui"
    defaults = {"stream": True, "show_stats": True, "quiet": False}

    def apply(self, ctx, cfg):
        self.ctx = ctx
        self.cfg = cfg
        self.stream_open = False
        self.wrote_text = False

        ctx.on("agent/assistant-stream", self._on_stream)
        ctx.on("tool/call", self._on_call)
        ctx.on("tool/result", self._on_result)
        ctx.on("search/outcome", self._on_search)
        ctx.on("context/compacted", lambda summary: self.note(f"上下文已压缩为 {len(summary)} 字摘要"))
        ctx.on("turn/start", self._on_turn)
        ctx.provide("ui", self)

    # ---------------- 事件 ----------------
    def _on_turn(self, _session):
        self.stream_open = False
        self.wrote_text = False

    def _on_stream(self, chunk: dict) -> None:
        if self.cfg.get("quiet"):        # headless：由 main 统一打印，这里不出声
            return
        if chunk["type"] == "text":
            if not self.stream_open:
                self._open()
            self._buffer.append(chunk["text"])
            if self.cfg["stream"]:
                print(chunk["text"], end="", flush=True)
        elif chunk["type"] == "end" and self.stream_open:
            if not self.cfg["stream"]:
                print("".join(self._buffer))
            print()

    def _open(self) -> None:
        self.stream_open = True
        self.wrote_text = True
        self._buffer = []
        print()
        print(paint("  ✻ ", ACCENT), end="", flush=True)

    def _on_call(self, call) -> None:
        _err(paint(f"    ⏺ {call.brief()}", FAINT + YELLOW))

    def _on_result(self, result) -> None:
        cost = result.meta.get("ms", 0)
        if result.is_error:
            _err(paint(f"      ✗ {cost}ms  {result.content[:120]}", RED))
        else:
            _err(paint(f"      ✓ {cost}ms · {len(result.content)} 字", FAINT + GREEN))

    def _on_search(self, outcome: dict) -> None:
        if not self.cfg["show_stats"]:
            return
        parts = []
        for name, stat in outcome["stats"].items():
            mark = "×" if stat["error"] else ""
            parts.append(f"{name} {stat['n']}{mark}/{stat['ms']}ms")
        top = " ".join(parts)
        line = f"    ⇢ {top}\n    ⇒ {len(outcome['hits'])} 条 / {outcome['elapsed']}s"
        _err(paint(line, FAINT))

    # ---------------- 对外 ----------------
    def note(self, text: str) -> None:
        _err(paint(f"    · {text}", MUTED))

    def finish(self, answer: str) -> None:
        """流式时正文已经打过了，这里只补非流式的情况。"""
        if not self.wrote_text and answer:
            self._open()
            print(answer)
        elif not self.wrote_text:
            print()
        print()

    def banner(self, ctx) -> None:
        model = ctx.get("model") if ctx.has("model") else "?"
        engines = ctx.search.names() if ctx.has("search") else []
        tools = ctx.tools.names() if ctx.has("tools") else []

        right = [
            f"{ACCENT}🦉 cli-web-agent{RESET}",
            f"{MUTED}dsh 风格 · 插件化 harness{RESET}",
            "",
            f"{MUTED}{model}{RESET}",
            f"{MUTED}{len(engines)} 引擎 · {len(tools)} 工具{RESET}",
            f"{GHOST}/help 查看命令{RESET}",
        ]
        width = max(len(line) for line in BANNER_ART)
        print()
        for index, line in enumerate(BANNER_ART):
            color = LOGO_GRADIENT[min(index, len(LOGO_GRADIENT) - 1)]
            tail = right[index] if index < len(right) else ""
            print(f"  {color}{line.ljust(width)}{RESET}   {tail}")
        print()
