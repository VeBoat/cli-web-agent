"""core/tools.py —— 工具注册表 + 带把关的执行流水线。

照 dsh 的 ctx.tools.execute()：
  tool/call -> tools/pre-execute(权限/去重/额度，可 deny) -> tools/execute(超时/计时, around)
  -> 工具体 -> tools/post-execute(可改写/补充) -> tool/result
守卫和目标工具解耦：工具不知道自己被限额，策略也不知道工具怎么实现。
"""
from __future__ import annotations

import json
import logging
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any, Callable

log = logging.getLogger("agent")

ALLOW: dict[str, Any] = {"action": "allow"}


def deny(reason: str) -> dict[str, Any]:
    return {"action": "deny", "reason": reason}


@dataclass
class ToolCall:
    id: str
    name: str
    args: dict[str, Any]
    raw: str = ""
    parse_error: str = ""

    def brief(self, limit: int = 80) -> str:
        text = ", ".join(f"{k}={_short(v)}" for k, v in self.args.items())
        return f"{self.name}({text})"[:limit]


@dataclass
class ToolResult:
    call_id: str
    name: str
    content: str
    is_error: bool = False
    meta: dict[str, Any] = field(default_factory=dict)


def _short(value: Any, limit: int = 40) -> str:
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    return text if len(text) <= limit else text[: limit - 1] + "…"


class Tool:
    def __init__(self, name: str, description: str, parameters: dict,
                 handler: Callable[..., str], *,
                 parallel: bool = True, timeout: float = 45.0):
        self.name = name
        self.description = description
        self.parameters = parameters
        self.handler = handler
        self.parallel = parallel          # 同一批里能否并发
        self.timeout = timeout

    def schema(self) -> dict:
        return {"type": "function",
                "function": {"name": self.name, "description": self.description,
                             "parameters": self.parameters}}

    def clean_args(self, args: dict[str, Any]) -> dict[str, Any]:
        """模型偶尔塞多余参数，按 schema 过滤，避免 handler 报 TypeError。"""
        allowed = set((self.parameters.get("properties") or {}).keys())
        return {k: v for k, v in args.items() if k in allowed} if allowed else dict(args)


class ToolRegistry:
    def __init__(self, ctx: Any):
        self.ctx = ctx
        self._tools: dict[str, Tool] = {}

    # ---------------- 注册（副作用，由插件 scope 撤销） ----------------
    def register(self, tool: Tool) -> Callable[[], None]:
        if tool.name in self._tools:
            raise KeyError(f"工具 {tool.name} 重复注册")
        self._tools[tool.name] = tool

        def off() -> None:
            self._tools.pop(tool.name, None)

        return off

    def get(self, name: str) -> Tool | None:
        return self._tools.get(name)

    def names(self) -> list[str]:
        return sorted(self._tools)

    def schema(self) -> list[dict] | None:
        return [t.schema() for t in self._tools.values()] or None

    # ---------------- 执行 ----------------
    def run_batch(self, calls: list[ToolCall], session: Any = None) -> list[ToolResult]:
        results: dict[str, ToolResult] = {}
        allowed: list[ToolCall] = []

        for call in calls:
            if session is not None:
                session.append("tool/call", call_id=call.id, name=call.name, arguments=call.args)
            self.ctx.emit("tool/call", call)
            tool = self._tools.get(call.name)
            if tool is None:
                results[call.id] = ToolResult(call.id, call.name, f"没有名为 {call.name} 的工具", True)
                continue
            if call.parse_error:
                results[call.id] = ToolResult(
                    call.id, call.name,
                    f"参数不是合法 JSON（{call.parse_error}），请按 schema 重新调用", True)
                continue
            decision = self.ctx.waterfall("tools/pre-execute", call, terminal=lambda _c: ALLOW)
            if not isinstance(decision, dict):
                decision = ALLOW
            if decision.get("action") == "deny":
                results[call.id] = ToolResult(call.id, call.name,
                                              f"调用被策略拒绝：{decision['reason']}", True)
            else:
                call.args = tool.clean_args(call.args)
                allowed.append(call)

        # 串行工具先跑，并行工具一起跑（dsh：ordered pre, concurrent execute）
        serial = [c for c in allowed if not self._tools[c.name].parallel]
        parallel = [c for c in allowed if self._tools[c.name].parallel]
        for call in serial:
            results[call.id] = self._dispatch(call)
        if parallel:
            with ThreadPoolExecutor(max_workers=min(8, len(parallel))) as pool:
                for call, res in zip(parallel, pool.map(self._dispatch, parallel)):
                    results[call.id] = res

        ordered: list[ToolResult] = []
        for call in calls:              # 结果按模型给出的顺序落账，方便对照
            res = results.get(call.id) or ToolResult(call.id, call.name, "未执行", True)
            res = self.ctx.waterfall("tools/post-execute", res)
            if session is not None:
                session.append("tool/result", call_id=res.call_id, name=res.name,
                               content=res.content, is_error=res.is_error)
            self.ctx.emit("tool/result", res)
            ordered.append(res)
        return ordered

    def _dispatch(self, call: ToolCall) -> ToolResult:
        tool = self._tools[call.name]
        started = time.time()

        def invoke(c: ToolCall) -> ToolResult:
            try:
                content = self._invoke(tool, c)
                return ToolResult(c.id, c.name, content, False,
                                  {"ms": int((time.time() - started) * 1000)})
            except Exception as exc:        # 工具体异常规范化成结果，不炸整轮
                log.exception("工具 %s 执行失败", c.name)
                return ToolResult(c.id, c.name, f"执行出错 {type(exc).__name__}: {exc}", True,
                                  {"ms": int((time.time() - started) * 1000)})

        return self.ctx.waterfall("tools/execute", call, terminal=invoke)

    def _invoke(self, tool: Tool, call: ToolCall) -> str:
        if tool.timeout <= 0:
            return tool.handler(**call.args)
        with ThreadPoolExecutor(max_workers=1) as pool:
            return pool.submit(tool.handler, **call.args).result(timeout=tool.timeout)


def parse_call(raw_call: dict) -> ToolCall:
    fn = raw_call.get("function") or {}
    raw = fn.get("arguments") or "{}"
    try:
        args = json.loads(raw) if raw.strip() else {}
        if not isinstance(args, dict):
            raise ValueError("参数必须是 JSON 对象")
    except Exception as exc:
        return ToolCall(raw_call.get("id") or "", fn.get("name") or "", {}, raw, str(exc))
    return ToolCall(raw_call.get("id") or "", fn.get("name") or "", args, raw)
