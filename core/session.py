"""core/session.py —— 会话日志。

dsh 的规矩：模型可见即已记录。日志是上下文的唯一真源，derive_messages() 从事件投影出
这一轮发给模型的消息。回放、压缩、改投影都只动投影函数，不碰 loop。
"""
from __future__ import annotations

import json
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass
class Event:
    seq: int
    type: str
    ts: float
    data: dict[str, Any]


class Session:
    def __init__(self, sid: str | None = None, path: Path | None = None):
        self.id = sid or time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:4]
        self.events: list[Event] = []
        self.path = (Path(path) / f"{self.id}.jsonl") if path else None
        self.usage = {"prompt": 0, "completion": 0, "calls": 0}

    def append(self, type_: str, **data: Any) -> Event:
        ev = Event(len(self.events) + 1, type_, time.time(), data)
        self.events.append(ev)
        if self.path:
            try:
                with self.path.open("a", encoding="utf-8") as f:
                    f.write(json.dumps({"seq": ev.seq, "type": ev.type, "data": ev.data},
                                       ensure_ascii=False, default=str) + "\n")
            except OSError:
                pass
        return ev

    def add_usage(self, prompt: int = 0, completion: int = 0) -> None:
        self.usage["prompt"] += prompt or 0
        self.usage["completion"] += completion or 0
        self.usage["calls"] += 1

    # ---------------- 投影 ----------------
    def derive_messages(self) -> list[dict]:
        cut, summary = 0, None
        for ev in self.events:
            if ev.type == "context/compacted":
                cut, summary = ev.data["up_to"], ev.data["summary"]

        out: list[dict] = []
        if summary:
            out.append({"role": "user", "content": f"【此前对话已压缩为摘要】\n{summary}"})
            out.append({"role": "assistant", "content": "好，我基于以上摘要继续。"})

        for ev in self.events:
            if ev.seq <= cut:
                continue
            if ev.type == "user/message":
                out.append({"role": "user", "content": ev.data["content"]})
            elif ev.type == "assistant/message":
                msg: dict[str, Any] = {"role": "assistant", "content": ev.data.get("content") or ""}
                if ev.data.get("tool_calls"):
                    msg["tool_calls"] = ev.data["tool_calls"]
                out.append(msg)
            elif ev.type == "tool/result":
                out.append({"role": "tool", "tool_call_id": ev.data["call_id"],
                            "content": ev.data["content"]})
        return _drop_dangling(out)

    def transcript(self) -> str:
        lines = []
        for ev in self.events:
            if ev.type in ("tool/call", "tool/result"):
                body = ev.data.get("content") or ev.data.get("arguments")
                lines.append(f"#{ev.seq} {ev.type:<14} {ev.data.get('name','')} {str(body)[:80]}")
            elif ev.type in ("user/message", "assistant/message"):
                lines.append(f"#{ev.seq} {ev.type:<14} {str(ev.data.get('content',''))[:80]}")
            else:
                lines.append(f"#{ev.seq} {ev.type}")
        return "\n".join(lines)


def _drop_dangling(messages: list[dict]) -> list[dict]:
    """中断会留下没有结果的 tool_call，OpenAI 接口会直接报错，投影时补掉。"""
    out: list[dict] = []
    pending: set[str] = set()
    i = 0
    while i < len(messages):
        m = messages[i]
        if m["role"] == "assistant" and m.get("tool_calls"):
            j, answered = i + 1, set()
            while j < len(messages) and messages[j]["role"] == "tool":
                answered.add(messages[j]["tool_call_id"])
                j += 1
            keep = [tc for tc in m["tool_calls"] if tc["id"] in answered]
            if not keep:
                if m.get("content"):
                    out.append({"role": "assistant", "content": m["content"]})
                i = j
                continue
            out.append({"role": "assistant", "content": m.get("content") or "", "tool_calls": keep})
            pending = {tc["id"] for tc in keep}
        elif m["role"] == "tool":
            if m["tool_call_id"] in pending:
                out.append(m)
                pending.discard(m["tool_call_id"])
        else:
            out.append(m)
        i += 1
    return out


class SessionStore:
    """持久化 seam：本地 JSONL / sqlite / 远端都行，接口就一个 create()。"""

    def __init__(self, root: Path | str):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True)

    def create(self) -> Session:
        return Session(path=self.root)
