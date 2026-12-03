"""plugins/search.py —— 搜索能力 seam。

dsh 里一个 seam = Service Definition（Provider 接口）+ Provider 实现 + Consumer（面向模型的工具）。
这里一样：
  Provider        —— bing_cn / baidu / sogou / bilibili / toutiao ...
  SearchService   —— 注册表 + 并发扇出 + RRF 融合 + 统计
  Consumer        —— plugins/tools_web.py 里的 web_search 工具，只认 ctx.search，不认具体引擎

换引擎 = 在 profile 里加一行；调融合权重 = 改 profile 里的 weight；工具代码一行都不用动。
"""
from __future__ import annotations

import base64
import re
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable
from urllib.parse import parse_qs, unquote, urlparse, urlunparse

from tools.backends import SearchResult

RRF_K = 60


class Provider:
    """Service Definition。实现类只要管「查一次、返回 SearchResult 列表」。"""

    name = "provider"
    weight = 1.0
    parallel = True
    prefer_cleaned = False   # 社交类引擎吃去掉引号/噪音词的短查询
    enabled = True

    def search(self, query: str, limit: int) -> list[SearchResult]:
        raise NotImplementedError


class SearchService:
    def __init__(self) -> None:
        self._providers: dict[str, Provider] = {}
        self.last: dict[str, Any] = {}

    # ---------------- 注册（副作用） ----------------
    def register(self, provider: Provider) -> Callable[[], None]:
        if provider.name in self._providers:
            raise KeyError(f"provider {provider.name} 重复注册")
        self._providers[provider.name] = provider

        def off() -> None:
            self._providers.pop(provider.name, None)

        return off

    def names(self) -> list[str]:
        return sorted(self._providers)

    def describe(self) -> list[dict]:
        return [{"name": p.name, "weight": p.weight, "cleaned": p.prefer_cleaned}
                for p in self._providers.values()]

    # ---------------- 查询 ----------------
    def search(self, query: str, *, top_k: int = 5, per_backend: int = 4,
               only: list[str] | None = None, image: bool = False) -> dict:
        # bing_image 是按需后端：平时不参与融合，只有 images=true 或点名要它才上场
        providers = [p for p in self._providers.values()
                     if p.enabled and (p.name != "bing_image" or image)]
        if only:
            providers = [p for p in providers if p.name in only]
        if image and "bing_image" in self._providers \
                and self._providers["bing_image"] not in providers:
            providers.append(self._providers["bing_image"])
        if not providers:
            return {"query": query, "hits": [], "stats": {}, "elapsed": 0.0, "rounds": 0}

        started = time.time()
        cleaned = clean_query(query)
        batches, stats = self._fan_out(providers, query, cleaned, per_backend)
        hits = fuse(batches, top_k)
        rounds = 1

        # 第一轮太惨就换一版查询再扇出一次，把两轮结果一起融（不是简单覆盖）
        if len(hits) < 3:
            alt = rewrite(query)
            if alt and alt != query:
                more, more_stats = self._fan_out(providers, alt, alt, per_backend)
                stats.update({f"{k}·2": v for k, v in more_stats.items()})
                batches += more
                hits = fuse(batches, top_k)
                rounds = 2

        outcome = {
            "query": query,
            "cleaned": cleaned,
            "hits": hits,
            "stats": stats,
            "elapsed": round(time.time() - started, 2),
            "rounds": rounds,
        }
        self.last = outcome
        return outcome

    def _fan_out(self, providers, query, cleaned, per_backend):
        def run(provider: Provider):
            q = cleaned if provider.prefer_cleaned else query
            begin = time.time()
            try:
                hits = provider.search(q, per_backend) or []
                return provider, hits, None, time.time() - begin
            except Exception as exc:          # 单个引擎挂掉只记一笔，不影响融合
                return provider, [], f"{type(exc).__name__}: {exc}", time.time() - begin

        batches, stats = [], {}
        with ThreadPoolExecutor(max_workers=max(1, len(providers))) as pool:
            for provider, hits, error, cost in pool.map(run, providers):
                batches.append((provider.name, provider.weight, hits))
                stats[provider.name] = {"n": len(hits), "ms": int(cost * 1000), "error": error}
        return batches, stats


# ---------------------------------------------------------------- 融合
def fuse(batches: list[tuple[str, float, list[SearchResult]]], top_k: int = 5) -> list[SearchResult]:
    """按 URL 归一化去重 + 加权 RRF + 多引擎命中加成。

    同一个 URL 被 3 个引擎命中，说明它更可能是「答案页」而不是广告页；
    RRF 只吃名次不吃分数，所以不同引擎的分数量纲不用对齐。
    """
    buckets: dict[str, dict] = {}
    for engine, weight, hits in batches:
        for hit in hits:
            if not hit.url or not hit.url.startswith("http"):
                continue
            key = normalize_url(hit.url)
            if not key:
                continue
            bucket = buckets.setdefault(key, {"meta": hit, "ranks": [], "engines": set()})
            bucket["ranks"].append((engine, weight, max(hit.rank, 1)))
            bucket["engines"].add(engine)
            if len(hit.snippet or "") > len(bucket["meta"].snippet or ""):
                bucket["meta"].snippet = hit.snippet
            if len(hit.title or "") > len(bucket["meta"].title or "") * 1.5:
                bucket["meta"].title = hit.title

    fused: list[SearchResult] = []
    for bucket in buckets.values():
        hit = bucket["meta"]
        rrf = sum(weight / (RRF_K + rank) for _, weight, rank in bucket["ranks"])
        engines = sorted(bucket["engines"])
        hit.score = round(rrf * 100 + 4 * (len(engines) - 1), 3)
        hit.snippet = f"[{'/'.join(engines)}] {(hit.snippet or '').strip()[:300]}"
        setattr(hit, "engines", engines)
        fused.append(hit)
    fused.sort(key=lambda h: h.score, reverse=True)
    return fused[:top_k]


# ---------------------------------------------------------------- 查询处理
_NOISE = re.compile(r'["“”「」《》\'`]|(原视频|原版|链接|出处|是什么梗|什么梗|这个词|理论)')
_STOP = {"梗", "出处", "来源", "是什么", "什么意思", "啥意思", "怎么办", "如何",
         "为什么", "哪个", "哪些", "吗", "呢", "的", "了"}


def clean_query(query: str) -> str:
    """去掉引号和『视频/出处/是什么梗』之类噪音词：带引号搜不到，去掉反而命中。"""
    text = _NOISE.sub(" ", query)
    text = re.sub(r"\s+", " ", text).strip()
    return text or query


def rewrite(query: str) -> str:
    """结果太少时的第二版查询：砍掉疑问词，只留实体词（最多 4 个）。"""
    parts = [w for w in re.split(r"[\s，,、]+", clean_query(query)) if w and w not in _STOP]
    if not parts:
        return ""
    alt = " ".join(parts[:4])
    return alt if alt != query else ""


def _decode_bing_u(value: str) -> str:
    if value.startswith("a1"):
        try:
            raw = value[2:] + "=" * (-len(value[2:]) % 4)
            return base64.urlsafe_b64decode(raw).decode("utf-8", "ignore")
        except Exception:
            return ""
    return ""


def normalize_url(url: str) -> str:
    if not url:
        return ""
    parsed = urlparse(url)
    host = (parsed.netloc or "").lower()
    if host.startswith("www."):
        host = host[4:]
    params = parse_qs(parsed.query)
    if "baidu.com" in host and parsed.path.startswith("/link"):
        target = params.get("url", [""])[0]
        if target:
            return normalize_url(unquote(target))
    if "bing.com" in host and parsed.path.startswith("/ck/"):
        target = _decode_bing_u(params.get("u", [""])[0])
        if target:
            return normalize_url(target)
    return urlunparse(("", host, parsed.path.rstrip("/"), "", parsed.query, ""))
