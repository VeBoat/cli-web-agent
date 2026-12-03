"""plugins/backends.py —— 把原来的单引擎爬虫接成 search seam 的 provider。

你原来 build_backends() 里写死的那一串，现在改成 profile 读配置：
加/删引擎、调权重、给某个引擎换 key，都只动 yaml，不动代码。
"""
from __future__ import annotations

import logging

import config
from tools.backends import (BraveBackend, DuckDuckGoBackend, JinaBackend,
                            SearXNGBackend, TavilyBackend)
from tools.cn_backends import BaiduBackend, BingCNBackend
from tools.image_search import BingImageBackend
from tools.social_backends import BilibiliBackend, SogouBackend
from tools.toutiao_backend import ToutiaoBackend
from tools.verticals import (BingIntlBackend, DouyinBackend, GitHubBackend,
                             WeiboBackend, XiaohongshuBackend, ZhihuBackend)

from .search import Provider

log = logging.getLogger("agent")


class ProviderAdapter(Provider):
    """把 SearchBackend 的 search(query, n) 直接暴露成 Provider。"""

    def __init__(self, name: str, backend, weight: float = 1.0, prefer_cleaned: bool = False):
        self.name = name
        self.backend = backend
        self.weight = weight
        self.prefer_cleaned = prefer_cleaned

    def search(self, query: str, limit: int):
        hits = self.backend.search(query, limit) or []
        for hit in hits:
            hit.title = (hit.title or "").strip()
            hit.snippet = (hit.snippet or "").strip()
        return hits


# name -> (后端类, 默认权重, 是否用清洗后的短查询, 需要什么凭据)
CATALOG: dict[str, tuple] = {
    "bing_cn":    (BingCNBackend,    1.2, False, None),
    "baidu":      (BaiduBackend,     1.0, False, None),
    "sogou":      (SogouBackend,     1.1, True,  None),
    "bilibili":   (BilibiliBackend,  1.4, True,  None),   # 新梗/热点源头，权重给高
    "toutiao":    (ToutiaoBackend,   1.2, True,  None),
    "duckduckgo": (DuckDuckGoBackend, 0.9, False, None),
    "searxng":    (SearXNGBackend,   1.0, False, None),
    "jina":       (JinaBackend,      1.1, False, None),
    "brave":      (BraveBackend,     1.2, False, "BRAVE_API_KEY"),
    "tavily":     (TavilyBackend,    1.3, False, "TAVILY_API_KEY"),
    "bing_image": (BingImageBackend, 1.1, False, None),
    # 垂直源：GitHub 走官方 API，其余走「site: / 平台词」
    "douyin":      (DouyinBackend,      1.3, True,  None),
    "xiaohongshu": (XiaohongshuBackend, 1.2, True,  None),
    "zhihu":       (ZhihuBackend,       1.1, True,  None),
    "weibo":       (WeiboBackend,       1.0, True,  None),
    "bing_intl":   (BingIntlBackend,    1.1, False, None),
    "github":      (GitHubBackend,      1.2, False, None),
}


def build_provider(name: str, opts: dict) -> Provider | None:
    spec = CATALOG.get(name)
    if spec is None:
        log.warning("profile 里写了未知引擎 %s，已忽略", name)
        return None
    backend_cls, default_weight, prefer_cleaned, need = spec

    kwargs: dict = {}
    if need:
        key = opts.get("api_key") or getattr(config, need, "")
        if not key:
            log.warning("引擎 %s 缺少 %s，已跳过", name, need)
            return None
        kwargs["api_key"] = key
    if name == "searxng":
        kwargs["instance"] = opts.get("instance") or config.SEARXNG_INSTANCE

    try:
        backend = backend_cls(**kwargs)
    except Exception:
        log.exception("引擎 %s 初始化失败，已跳过", name)
        return None
    return ProviderAdapter(name, backend,
                           float(opts.get("weight", default_weight)),
                           bool(opts.get("prefer_cleaned", prefer_cleaned)))


class SearchBackendsPlugin:
    name = "search-backends"
    inject = ("search",)
    defaults = {"providers": ["bing_cn", "baidu", "sogou", "bilibili", "toutiao"]}

    def apply(self, ctx, cfg):
        loaded = []
        for item in cfg["providers"]:
            if isinstance(item, str):
                name, opts = item, {}
            else:
                name, opts = item["name"], dict(item)
            if opts.get("enabled") is False:
                continue
            provider = build_provider(name, opts)
            if provider is not None:
                ctx.scope.effect(ctx.search.register(provider))
                loaded.append(provider.name)
        if not loaded:
            raise RuntimeError("一个搜索引擎都没启用，web_search 没法工作")
        ctx.emit("search/providers", loaded)
        log.info("已装载搜索引擎 %s", ", ".join(loaded))
