"""core/loop.py —— turn / step 驱动器。

dsh 的术语（照抄）：
  step = 一次模型请求 + 它发起的工具调用
  turn = 0..n 个 step，从领取用户输入开始，到不再欠工作为止

一轮的形状：
  turn/start -> [step/start -> 组装上下文 -> 流式请求 -> 工具批次 -> step/end]* -> turn/end
所有关键节点都发事件，UI 只订阅事件，不掺和调度。

agent loop 自己也是一个插件（name/inject/apply），所以整套换掉它只改 profile。
"""
from __future__ import annotations

import json
import logging

from .llm import Request
from .tools import parse_call

log = logging.getLogger("agent")


class AgentLoop:
    name = "agent-loop"
    inject = ("llm", "tools", "sessions", "systemPrompt")
    defaults = {"max_steps": 8, "temperature": 0.3, "model": ""}

    def apply(self, ctx, cfg):
        self.ctx = ctx
        self.cfg = cfg
        self.model = cfg["model"] or (ctx.get("model") if ctx.has("model") else "")
        if not self.model:
            raise ValueError("没有配置模型：.env 里填 LLM_MODEL，或在 profile 的 agent-loop 里写 model")
        self.session = ctx.sessions.create()
        ctx.provide("agent", self)
        ctx.emit("agent/created", self)

    # ---------------- 对外 ----------------
    def new_session(self):
        self.session = self.ctx.sessions.create()
        self.ctx.emit("session/created", self.session)
        return self.session

    def turn(self, text: str) -> str:
        session, ctx = self.session, self.ctx
        session.append("turn/start", text=text)
        session.append("user/message", content=text)
        ctx.emit("turn/start", session)

        answer, reason = "", "stop"
        try:
            answer = self._steps()
        except KeyboardInterrupt:
            reason, answer = "cancelled", "（已中断）"
        except Exception as exc:
            reason = "error"
            answer = f"出错了：{type(exc).__name__}: {exc}"
            log.exception("turn 失败")
        finally:
            session.append("turn/end", answer=answer, reason=reason)
            ctx.emit("turn/end", session)
        verdict = ctx.waterfall("answer/verify", {"answer": answer, "session": session})
        if isinstance(verdict, dict) and verdict.get("answer"):
            answer = verdict["answer"]
        return answer

    # ---------------- 内部 ----------------
    def _steps(self) -> str:
        session, ctx, cfg = self.session, self.ctx, self.cfg
        for step in range(cfg["max_steps"]):
            last = step == cfg["max_steps"] - 1

            payload = {
                "session": session,
                "step": step,
                "last": last,
                "max_steps": cfg["max_steps"],
                "system": ctx.systemPrompt.assemble(ctx.tools.schema()),
                "messages": session.derive_messages(),
            }
            # 瀑布钩子：压缩、注入、脱敏都挂这里，改的是 payload，不是 loop
            payload = ctx.waterfall("agent/pre-step", payload)

            session.append("step/start", step=step, last=last)
            ctx.emit("step/start", step, last)

            request = Request(
                model=self.model,
                messages=[{"role": "system", "content": payload["system"]}] + payload["messages"],
                # 最后一步也保留工具定义：收成 None 会让模型「知道该调工具但没 schema」，
                # 于是把调用写成正文文本（DSML 乱码）。收敛靠 persona 的最后一步提示。
                tools=ctx.tools.schema(),
                temperature=cfg["temperature"],
            )
            message = self._consume(request)

            session.append("assistant/message",
                           content=message["content"], tool_calls=message["tool_calls"])
            ctx.emit("assistant/message", message)

            if not message["tool_calls"]:
                session.append("step/end", step=step, more=False)
                ctx.emit("step/end", step, False)
                stopping = ctx.waterfall("agent/turn-stopping",
                                         {"session": session, "answer": message["content"]})
                if stopping.get("continue"):
                    session.append("user/message", content=stopping["continue"])
                    continue
                return message["content"]

            calls = [parse_call(raw) for raw in message["tool_calls"]]
            ctx.tools.run_batch(calls, session=session)
            session.append("step/end", step=step, more=True)
            ctx.emit("step/end", step, True)

        # 步数用尽：再要一次纯文本总结，别空手交卷（这次不给工具，靠 llm 层的兜底还原）
        session.append("user/message",
                       content="（检索预算已用完）请只用上面已经拿到的材料回答。"
                               "不要再请求工具，没查到的部分直说没查到。")
        payload = {
            "session": session,
            "step": cfg["max_steps"],
            "last": True,
            "max_steps": cfg["max_steps"],
            "system": ctx.systemPrompt.assemble(ctx.tools.schema()),
            "messages": session.derive_messages(),
        }
        payload = ctx.waterfall("agent/pre-step", payload)
        request = Request(
            model=self.model,
            messages=[{"role": "system", "content": payload["system"]}] + payload["messages"],
            tools=None,
            temperature=cfg["temperature"],
        )
        message = self._consume(request)
        session.append("assistant/message",
                       content=message["content"], tool_calls=message["tool_calls"])
        ctx.emit("assistant/message", message)
        return message["content"].strip() or "（材料不足：公开资料里没有找到能作答的信息。）"

    def _consume(self, request: Request) -> dict:
        """跑一次流式请求，把 chunk 聚成 assistant/message。"""
        ctx = self.ctx
        text_parts: list[str] = []
        slots: dict[int, dict] = {}

        for chunk in ctx.waterfall("llm/stream", request, terminal=ctx.llm.stream):
            kind = chunk["type"]
            if kind == "text":
                text_parts.append(chunk["text"])
                ctx.emit("agent/assistant-stream", chunk)
            elif kind == "tool_call":
                slot = slots.setdefault(chunk["index"], {
                    "id": "", "type": "function",
                    "function": {"name": "", "arguments": ""},
                })
                if chunk.get("id"):
                    slot["id"] = chunk["id"]
                if chunk.get("name"):
                    slot["function"]["name"] = chunk["name"]
                if chunk.get("args"):
                    slot["function"]["arguments"] += chunk["args"]
            elif kind == "usage":
                self.session.add_usage(chunk.get("prompt", 0), chunk.get("completion", 0))
                ctx.emit("llm/usage", chunk)

        tool_calls = []
        for index in sorted(slots):
            slot = slots[index]
            if not slot["function"]["name"]:
                continue
            if not slot["id"]:
                slot["id"] = f"call_{index}"
            tool_calls.append(slot)
        if tool_calls:
            log.debug("模型要求调用 %s", json.dumps(tool_calls, ensure_ascii=False)[:400])

        ctx.emit("agent/assistant-stream", {"type": "end"})
        return {"content": "".join(text_parts), "tool_calls": tool_calls}
