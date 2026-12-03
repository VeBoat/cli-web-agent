"""plugins/governance.py —— 策略插件：额度/去重守卫 + 上下文压缩。

这两个原来都硬编码在 main.py 的 chat() 里（LIMIT 字典、difflib 循环、round_idx 提示）。
现在挂在 tools/pre-execute、agent/pre-step 上：工具不知道有额度，loop 也不知道有压缩。
"""
from __future__ import annotations

import difflib
import logging

log = logging.getLogger("agent")


class GuardPlugin:
    """每轮额度 + 重复搜索拦截。拒绝时返回可读原因，模型会自己换策略。"""

    name = "guards"
    inject = ("tools",)
    defaults = {"max_search": 2, "max_fetch": 5, "dedupe": 0.82}

    def apply(self, ctx, cfg):
        state: dict = {"search": 0, "fetch": 0, "queries": [], "urls": []}

        def reset(*_args):
            state.update(search=0, fetch=0, queries=[], urls=[])

        ctx.on("turn/start", reset)

        def guard(call, nxt):
            if call.name == "web_search":
                query = "".join(str(call.args.get("query", "")).lower().split())
                for previous in state["queries"]:
                    if difflib.SequenceMatcher(None, query, previous).ratio() >= cfg["dedupe"]:
                        return {"action": "deny",
                                "reason": f"「{previous}」刚搜过，结果在上文，别重复搜，直接用"}
                if state["search"] >= cfg["max_search"]:
                    return {"action": "deny",
                            "reason": f"本轮搜索额度（{cfg['max_search']} 次）已用完，"
                                      f"请基于已有结果作答，或说明还缺什么"}
                state["queries"].append(query)
                state["search"] += 1

            elif call.name == "web_fetch":
                url = str(call.args.get("url", ""))
                if url in state["urls"]:
                    return {"action": "deny", "reason": f"{url} 已经抓过了，用上面的正文"}
                if state["fetch"] >= cfg["max_fetch"]:
                    return {"action": "deny",
                            "reason": f"本轮抓取额度（{cfg['max_fetch']} 次）已用完，先作答"}
                state["urls"].append(url)
                state["fetch"] += 1

            return nxt(call)

        ctx.on("tools/pre-execute", guard, prepend=True)


class CompactionPlugin:
    """上下文压力处理：先剪工具结果，再摘要素，长会话不会撞爆窗口。"""

    name = "compaction"
    inject = ("llm",)
    defaults = {"max_chars": 32000, "keep_recent_events": 10, "keep_tool_outputs": 3}

    def apply(self, ctx, cfg):
        def on_pre_step(payload, nxt):
            size = _size(payload["messages"])
            if size <= cfg["max_chars"]:
                return nxt(payload)

            pruned = _prune(payload["messages"], cfg["keep_tool_outputs"])
            if _size(pruned) <= cfg["max_chars"]:
                payload["messages"] = pruned
                return nxt(payload)

            session = payload["session"]
            cut = _cut_seq(session, cfg["keep_recent_events"])
            if not cut:
                payload["messages"] = pruned
                return nxt(payload)

            try:
                summary = ctx.llm.complete([
                    {"role": "system", "content":
                        "把下面的对话压成一段中文事实摘要：保留用户目标、已确认的结论、"
                        "关键 URL 和数字、尚未解决的问题。不要寒暄，不超过 400 字。"},
                    {"role": "user", "content": _digest(session, cut)[:12000]},
                ], max_tokens=600)
            except Exception:
                log.exception("摘要失败，退回剪枝")
                payload["messages"] = pruned
                return nxt(payload)

            session.append("context/compacted", summary=summary, up_to=cut)
            ctx.emit("context/compacted", summary)
            log.info("上下文 %d 字 -> 摘要 %d 字（截到 #%d）", size, len(summary), cut)
            payload["messages"] = session.derive_messages()
            return nxt(payload)

        ctx.on("agent/pre-step", on_pre_step)


def _size(messages: list[dict]) -> int:
    return sum(len(str(m.get("content") or "")) for m in messages)


def _prune(messages: list[dict], keep: int) -> list[dict]:
    tool_indexes = [i for i, m in enumerate(messages) if m.get("role") == "tool"]
    stale = set(tool_indexes[:-keep] if keep else tool_indexes)
    out = []
    for index, message in enumerate(messages):
        if index in stale and len(str(message.get("content") or "")) > 400:
            out.append({**message, "content":
                        str(message["content"])[:200] + "\n…（上下文压缩：后续已省略）"})
        else:
            out.append(message)
    return out


def _cut_seq(session, keep_recent: int) -> int:
    if len(session.events) <= keep_recent + 2:
        return 0
    return session.events[-keep_recent].seq - 1


def _digest(session, cut: int) -> str:
    lines = []
    for ev in session.events:
        if ev.seq > cut:
            break
        if ev.type == "user/message":
            lines.append(f"用户：{str(ev.data.get('content', ''))[:400]}")
        elif ev.type == "assistant/message":
            content = str(ev.data.get("content") or "").strip()
            if content:
                lines.append(f"助手：{content[:600]}")
        elif ev.type == "tool/result":
            lines.append(f"[{ev.data.get('name')}] {str(ev.data.get('content'))[:300]}")
    return "\n".join(lines)
