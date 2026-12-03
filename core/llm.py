"""core/llm.py —— 模型适配器 seam。

dsh 把「消息与流式词汇表 + 适配器」抽成 ctx.llm 这一个 seam：
换一个 adapter，整个产品接入的模型就换了（本地 vllm / agent2api 反代 / 官方 API 都行）。
流式 chunk 用统一的 dict 词汇：{"type": "text" | "tool_call" | "usage" | "finish"}。

另外这里做一件脏活：有些反代/网关会把模型的工具调用当成**正文文本**吐出来，
形如 `<||DSML|| invoke name="web_fetch">`。那种东西进了 UI 就是一堆乱码，
所以适配器层统一把它捞回来，还原成标准 tool_call chunk —— 上层完全无感。
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any, Iterator


@dataclass
class Request:
    model: str
    messages: list[dict]
    tools: list[dict] | None = None
    temperature: float = 0.3
    max_tokens: int | None = None
    tool_choice: str = "auto"


class LLM:
    """Service Definition。"""

    def stream(self, req: Request) -> Iterator[dict]:
        raise NotImplementedError

    def complete(self, messages: list[dict], **kw: Any) -> str:
        raise NotImplementedError


# ---------------- 文本形态的工具调用还原 ----------------
# DeepSeek 系模型在「请求里没有 tools 定义」时，会照着训练分布把调用写成文本：
#   <||DSML|| calls>
#   <||DSML|| invoke name="web_fetch">
#   <||DSML|| parameter name="url" string="true">http://...</||DSML|| parameter>
#   </||DSML|| invoke>
#   </||DSML|| calls>
# 开标记是 <||DSML||，闭标记是 </||DSML||，竖线个数和大小写都可能不一样。

_DSML_CLOSE = re.compile(r"</\|+\s*DSML\s*\|+")
_DSML_OPEN = re.compile(r"<\|+\s*DSML\s*\|+")
_ATTR_NAME = re.compile(r'name\s*=\s*"([^"]+)"')
_LEFTOVER_TYPE = re.compile(r'^\s*string\s*=\s*"(?:true|false)"\s*>')


def _coerce(value: str) -> Any:
    value = value.strip()
    if value.lower() in ("true", "false"):
        return value.lower() == "true"
    if re.fullmatch(r"-?\d+", value):
        return int(value)
    return value


def parse_dsml(text: str) -> list[dict]:
    """把文本形态的调用解析成 [{"name":..., "args":{...}}, ...]，解析不出就返回 []。"""
    if "DSML" not in text.upper():
        return []
    # 先把开闭标记换成两个不可见分隔符，避免标签本身干扰取值
    tmp = _DSML_CLOSE.sub("\x01", text)
    tmp = _DSML_OPEN.sub("\x00", tmp)
    pieces = re.split(r"([\x00\x01])", tmp)

    calls: list[dict] = []
    current: dict | None = None
    for i in range(1, len(pieces) - 1, 2):
        sep, body = pieces[i], pieces[i + 1]
        head, _, tail = body.partition(">")
        head = head.strip()
        if not head:
            continue
        low = head.lower()
        if low.startswith("invoke"):
            name = _ATTR_NAME.search(head)
            if sep == "\x00" and name:
                current = {"name": name.group(1), "args": {}}
                calls.append(current)
            else:
                current = None
        elif low.startswith("parameter") and current is not None:
            name = _ATTR_NAME.search(head)
            if not name:
                continue
            value = tail
            # 模型有时把类型标注也写进正文：string="false">4000
            while True:
                stripped = _LEFTOVER_TYPE.sub("", value)
                if stripped == value:
                    break
                value = stripped
            current["args"][name.group(1)] = _coerce(value)
    return [c for c in calls if c["name"]]


class OpenAICompatLLM(LLM):
    """OpenAI 兼容协议：官方 API、vllm、one-api、agent2api 反代都走这条。"""

    def __init__(self, base_url: str, api_key: str, model: str = "", timeout: float = 120.0):
        from openai import OpenAI

        self.client = OpenAI(base_url=base_url, api_key=api_key, timeout=timeout)
        self.base_url = base_url
        self.model = model

    # ---------------- 流式 ----------------
    def stream(self, req: Request) -> Iterator[dict]:
        kwargs: dict[str, Any] = {
            "model": req.model,
            "messages": req.messages,
            "temperature": req.temperature,
            "stream": True,
            "stream_options": {"include_usage": True},
        }
        if req.max_tokens:
            kwargs["max_tokens"] = req.max_tokens
        if req.tools:
            kwargs["tools"] = req.tools
            kwargs["tool_choice"] = req.tool_choice or "auto"

        try:
            iterator = self.client.chat.completions.create(**kwargs)
        except Exception:
            # 有些反代不认 stream_options，退一步再试
            kwargs.pop("stream_options", None)
            iterator = self.client.chat.completions.create(**kwargs)

        pending = ""      # 还没有定性的尾巴（可能刚好切在标记中间）
        captured = ""     # 已经确认是文本形态调用的部分
        armed = False     # 是否已进入调用区

        for chunk in iterator:
            usage = getattr(chunk, "usage", None)
            if usage:
                yield {"type": "usage",
                       "prompt": getattr(usage, "prompt_tokens", 0),
                       "completion": getattr(usage, "completion_tokens", 0)}
            if not getattr(chunk, "choices", None):
                continue
            choice = chunk.choices[0]
            delta = getattr(choice, "delta", None)
            if delta is not None:
                piece = getattr(delta, "content", None)
                if piece:
                    if armed:
                        captured += piece
                    else:
                        pending += piece
                        cut = pending.find("<|")
                        if cut < 0:
                            yield {"type": "text", "text": pending}
                            pending = ""
                        else:
                            if cut:
                                yield {"type": "text", "text": pending[:cut]}
                            captured = pending[cut:]
                            pending = ""
                            armed = True
                for tc in (getattr(delta, "tool_calls", None) or []):
                    fn = getattr(tc, "function", None)
                    yield {
                        "type": "tool_call",
                        "index": tc.index if tc.index is not None else 0,
                        "id": getattr(tc, "id", None),
                        "name": getattr(fn, "name", None) if fn else None,
                        "args": getattr(fn, "arguments", None) if fn else None,
                    }
            if getattr(choice, "finish_reason", None):
                yield {"type": "finish", "reason": choice.finish_reason}

        # 流结束：把截下来的那段定性 —— 是调用就还原，不是就当正文补发
        tail = captured + pending
        if tail:
            calls = parse_dsml(tail)
            if calls:
                for index, call in enumerate(calls):
                    yield {"type": "tool_call", "index": index, "id": f"dsml_{index}",
                           "name": call["name"],
                           "args": json.dumps(call["args"], ensure_ascii=False)}
            else:
                yield {"type": "text", "text": tail}

    # ---------------- 一次性补全（压缩摘要、起标题用） ----------------
    def complete(self, messages: list[dict], **kw: Any) -> str:
        resp = self.client.chat.completions.create(
            model=kw.get("model") or self.model,
            messages=messages,
            temperature=kw.get("temperature", 0.2),
            max_tokens=kw.get("max_tokens", 800),
        )
        return resp.choices[0].message.content or ""
