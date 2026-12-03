"""core/prompt.py —— 提示词组装。

dsh 的 ctx.systemPrompt：提示词是按片段拼的，片段由各插件贡献（按 order 排序），
工具 schema 也参与组装。加一个能力 = 加一个插件，而不是去 main.py 改字符串。
"""
from __future__ import annotations

from typing import Callable


class SystemPrompt:
    def __init__(self) -> None:
        self._sections: dict[str, tuple[int, str]] = {}

    def section(self, key: str, text: str, order: int = 100) -> Callable[[], None]:
        if key in self._sections:
            raise KeyError(f"提示词片段 {key} 重复注册")
        self._sections[key] = (order, text.strip())

        def off() -> None:
            self._sections.pop(key, None)

        return off

    def assemble(self, tools: list[dict] | None = None) -> str:
        parts = [text for _, text in sorted(self._sections.values(), key=lambda kv: kv[0])]
        if tools:
            lines = []
            for schema in tools:
                fn = schema["function"]
                desc = (fn.get("description") or "").splitlines()[0][:110]
                lines.append(f"- {fn['name']}: {desc}")
            parts.append("可用工具（需要时直接调用，参数见 schema）：\n" + "\n".join(lines))
        return "\n\n".join(p for p in parts if p)
