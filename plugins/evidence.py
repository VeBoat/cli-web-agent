"""plugins/evidence.py —— 证据核查。

模型最爱在「抓取失败」的地方编数字：正文只拿到 31 字，它却能说出「播放量 1.8 万」。
这个插件把回答里的每个链接和数字，拿去和本轮真实抓到的材料比对，
对不上的当场标出来 —— 宁可显示「未核实」，也不让用户以为那是查到的。
"""
from __future__ import annotations

import re

URL_RE = re.compile(r"https?://[^\s<>\"'）)】」\",]+")
NUM_RE = re.compile(r"\d+(?:\.\d+)?\s*(?:万|亿|%|倍)")


class EvidencePlugin:
    name = "evidence"
    inject = ()
    defaults = {"enabled": True}

    def apply(self, ctx, cfg):
        self.cfg = cfg
        self.urls: set[str] = set()
        self.corpus: list[str] = []

        ctx.on("turn/start", self._reset)
        ctx.on("tool/result", self._collect)
        ctx.on("answer/verify", self._verify)
        ctx.provide("evidence", self)

    # ---------------- 收集 ----------------
    def _reset(self, _session=None) -> None:
        self.urls = set()
        self.corpus = []

    def _collect(self, result) -> None:
        text = result.content or ""
        self.corpus.append(text)
        for url in URL_RE.findall(text):
            self.urls.add(_normalize(url))

    # ---------------- 核查 ----------------
    def _verify(self, payload, nxt):
        answer = (payload.get("answer") or "").strip()
        if not self.cfg.get("enabled") or not answer:
            return nxt(payload)

        body = re.sub(r"\s+", "", "\n".join(self.corpus))

        bad_links = []
        for url in URL_RE.findall(answer):
            if _normalize(url) not in self.urls:
                bad_links.append(url)

        bad_nums = []
        for raw in NUM_RE.findall(answer):
            token = re.sub(r"\s+", "", raw)
            if token not in body:
                bad_nums.append(token)

        bad_links = list(dict.fromkeys(bad_links))
        bad_nums = list(dict.fromkeys(bad_nums))
        if not bad_links and not bad_nums:
            payload["evidence"] = {"ok": True}
            return nxt(payload)

        lines = ["", "─── 证据核查 ───"]
        if bad_nums:
            lines.append("下面这些数字在本轮抓到的正文里找不到，可能是模型推测，别当事实引用：")
            lines.append("  " + "、".join(bad_nums[:8]))
        if bad_links:
            lines.append("下面这些链接不在本轮检索结果里：")
            for url in bad_links[:5]:
                lines.append("  " + url)
        lines.append("（核查口径：本轮 web_search 返回的摘要 + web_fetch 抓到的正文）")

        payload["answer"] = answer + "\n".join(lines)
        payload["evidence"] = {"ok": False, "bad_links": bad_links, "bad_nums": bad_nums}
        return nxt(payload)

    # ---------------- 供 /cost 之类查询 ----------------
    def stats(self) -> dict:
        return {"urls": len(self.urls), "chunks": len(self.corpus)}


def _normalize(url: str) -> str:
    return url.rstrip(".,;:!?，。；：！？、)】」\"").lower()
