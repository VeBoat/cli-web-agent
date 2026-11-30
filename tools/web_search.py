import os
import concurrent.futures
from urllib.parse import urlparse, urlunparse

import config
from .backends import (
    DuckDuckGoBackend, SearXNGBackend, JinaBackend,
    BraveBackend, TavilyBackend,
)
from .cn_backends import BingCNBackend, BaiduBackend   # 新增


# 后端权重：质量高的融合时加分
WEIGHTS = {
    "bing_cn": 1.2,
    "baidu": 1.0,
    "tavily": 1.3,
    "brave": 1.2,
    "jina": 1.1,
    "searxng": 1.0,
    "duckduckgo": 0.9,
}


def build_backends():
    backends = [
        BingCNBackend(),
        BaiduBackend(),
        BraveBackend(config.BRAVE_API_KEY),
        TavilyBackend(config.TAVILY_API_KEY),
    ]
    # 有代理时设 ENABLE_OVERSEAS=1 可启用境外免费后端
    if os.getenv("ENABLE_OVERSEAS", "0") == "1":
        backends += [DuckDuckGoBackend(), SearXNGBackend(), JinaBackend()]
    return backends



def normalize_url(url: str) -> str:
    """URL 规范化，用于跨引擎去重。"""
    p = urlparse(url)
    host = (p.netloc or "").lower()
    if host.startswith("www."):
        host = host[4:]
    return urlunparse(("", host, p.path.rstrip("/"), "", "", ""))

def fuse(collected, top_k=8):
    """RRF (Reciprocal Rank Fusion) 融合：多引擎命中越多越靠前。"""
    buckets = {}
    for engine, results in collected:
        for r in results:
            key = normalize_url(r.url)
            if not key or not r.url.startswith("http"):
                continue
            if key not in buckets:
                buckets[key] = {"meta": r, "hits": [], "engines": set()}
            b = buckets[key]
            b["hits"].append((engine, r.rank))
            b["engines"].add(engine)
            if len(r.snippet) > len(b["meta"].snippet):
                b["meta"].snippet = r.snippet

    fused = []
    for b in buckets.values():
        r = b["meta"]
        n = len(b["engines"])
        rrf = sum(WEIGHTS.get(e, 1.0) / (60 + rank) for e, rank in b["hits"])
        r.score = round(rrf * 100 + 5 * (n - 1), 3)
        r.snippet = "[" + ", ".join(sorted(b["engines"])) + "] " + r.snippet
        fused.append(r)

    fused.sort(key=lambda x: x.score, reverse=True)
    return fused[:top_k]


def search(query, max_per_backend=5, top_k=8):
    backends = [b for b in build_backends() if b.enabled]
    collected = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(backends) or 1) as ex:
        futures = {ex.submit(b.search, query, max_per_backend): b.name
                   for b in backends}
        for fut in concurrent.futures.as_completed(futures):
            name = futures[fut]
            try:
                collected.append((name, fut.result()))
            except Exception:
                collected.append((name, []))  # 失败感知：跳过该后端
    return fuse(collected, top_k)


def format_results(results, query):
    if not results:
        return f"没有找到关于「{query}」的结果。"
    lines = [f"搜索「{query}」，融合 {len(results)} 条结果：\n"]
    for i, r in enumerate(results, 1):
        lines.append(
            f"{i}. {r.title}\n"
            f"   URL: {r.url}\n"
            f"   摘要: {r.snippet}\n"
            f"   相关度: {r.score:.3f}\n"
        )
    return "\n".join(lines)
