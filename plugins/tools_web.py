"""plugins/tools_web.py —— 面向模型的两个工具：web_search / web_fetch。

工具只是 Consumer：它不知道有几个引擎、权重多少，也不需要知道结果怎么融合，
只认 ctx.search（seam）。抓取失败的分层降级（原站 → Jina Reader）也在这里收口。
"""
from __future__ import annotations

import ipaddress
import json
import logging
import re
from typing import Any
from urllib.parse import urlparse

import requests
from bs4 import BeautifulSoup

import config
from core.tools import Tool

log = logging.getLogger("agent")

_SEARCH_SCHEMA = {
    "type": "object",
    "properties": {
        "query": {"type": "string", "description": "搜索词。用实体词，别带『是什么梗』这类疑问句"},
        "top_k": {"type": "integer", "description": "返回条数，默认 5，最大 10"},
        "only": {"type": "array", "items": {"type": "string"},
                 "description": "只在指定引擎里搜，如 [\"bilibili\"]；不填则全部引擎融合"},
        "images": {"type": "boolean", "description": "需要图片直链时设为 true"},
    },
    "required": ["query"],
}

_FETCH_SCHEMA = {
    "type": "object",
    "properties": {
        "url": {"type": "string", "description": "完整 URL，必须以 http(s) 开头"},
        "max_chars": {"type": "integer", "description": "本次返回的最大字符数，默认 6000"},
        "offset": {"type": "integer", "description": "从第几个字符开始取，读长文时翻页用"},
    },
    "required": ["url"],
}


class WebSearchPlugin:
    name = "tool-web-search"
    inject = ("tools", "search")
    defaults = {"top_k": 5, "per_backend": 4}

    def apply(self, ctx, cfg):
        def handler(query: str, top_k: int | None = None,
                    only: list[str] | None = None, images: bool = False) -> str:
            if isinstance(only, str):          # 模型偶尔把数组写成逗号串
                only = [x.strip() for x in only.replace("，", ",").split(",") if x.strip()]
            try:
                limit = max(1, min(int(top_k or cfg["top_k"]), 10))
            except (TypeError, ValueError):
                limit = cfg["top_k"]
            outcome = ctx.search.search(
                query,
                top_k=limit,
                per_backend=int(cfg["per_backend"]),
                only=only or None,
                image=bool(images),
            )
            ctx.emit("search/outcome", outcome)     # UI / 统计插件订阅这个
            return _format(outcome)

        tool = Tool(
            name="web_search",
            description=("多引擎联网搜索：Bing/百度/搜狗/B站/头条等并发查询，"
                         "按 URL 去重后做加权 RRF 融合。用于新闻、实时数据、网络梗、"
                         "人物出处等需要最新信息的问题。"),
            parameters=_SEARCH_SCHEMA,
            handler=handler,
            parallel=True,
            timeout=40,
        )
        ctx.scope.effect(ctx.tools.register(tool))


def _format(outcome: dict) -> str:
    hits = outcome["hits"]
    engines = "、".join(sorted(outcome["stats"])) or "无"
    if not hits:
        return (f"「{outcome['query']}」没有搜到结果（引擎：{engines}）。"
                f"换更短的实体词再试一次，或者直接说没有找到。")
    lines = [f"搜索「{outcome['query']}」，{len(hits)} 条（引擎：{engines}，"
             f"{outcome['elapsed']}s，{outcome['rounds']} 轮）："]
    for index, hit in enumerate(hits, 1):
        snippet = re.sub(r"\s+", " ", hit.snippet or "")[:260]
        lines.append(f"{index}. {hit.title}\n   {hit.url}\n   摘要：{snippet}")
    lines.append("摘要不够就挑最相关的 1~3 条用 web_fetch 读正文；不要凭标题猜内容。")
    if any(getattr(hit, "engines", []) == ["bing_image"] for hit in hits):
        lines.append("上面含图片直链，直接把 URL 贴给用户，别让用户自己去搜。")
    return "\n".join(lines)


# ---------------------------------------------------------------- 抓取
class Fetcher:
    """带缓存的抓取器：原站解析 → 正文太短就用 Jina Reader 兜底。"""

    def __init__(self, timeout: float = 20.0, cache_size: int = 48):
        self.timeout = timeout
        self.cache_size = cache_size
        self._cache: dict[str, dict] = {}

    def get(self, url: str) -> dict[str, Any]:
        if url in self._cache:
            return {**self._cache[url], "cached": True}

        result = self._fetch_direct(url)
        if len(result.get("text", "")) < 200:
            fallback = self._fetch_jina(url)
            if len(fallback.get("text", "")) > len(result.get("text", "")):
                result = fallback

        self._remember(url, result)
        return result

    def _remember(self, url: str, result: dict) -> None:
        if len(self._cache) >= self.cache_size:
            self._cache.pop(next(iter(self._cache)))   # 简单 FIFO，够用
        self._cache[url] = result

    def _get(self, url: str, **kw):
        """证书校验先正常做；公司网/代理劫持证书报 SSLError 时降级重试一次。"""
        opts = {"headers": {"User-Agent": config.USER_AGENT},
                "timeout": self.timeout, "allow_redirects": True, **kw}
        try:
            return requests.get(url, **opts)
        except requests.exceptions.SSLError:
            log.warning("证书校验失败，改用 verify=False 重试：%s", url)
            return requests.get(url, **{**opts, "verify": False})

    def _fetch_direct(self, url: str) -> dict[str, Any]:
        try:
            resp = self._get(url)
            ctype = (resp.headers.get("content-type") or "").lower()
            if ctype and not any(k in ctype for k in ("html", "text", "json", "xml")):
                return {"title": url, "text": "", "source": "direct",
                        "error": f"不是网页内容（content-type={ctype}）"}
            resp.raise_for_status()
            if "html" in ctype or resp.text.lstrip().startswith("<"):
                title, text = _extract_html(resp.content, url)
            elif "json" in ctype or resp.text.lstrip()[:1] in ("{", "["):
                title, text = _flatten_json(resp.text)
            else:
                title, text = url, resp.text
            return {"title": title, "text": text, "source": "direct", "error": None}
        except Exception as exc:
            return {"title": url, "text": "", "source": "direct",
                    "error": f"{type(exc).__name__}: {exc}"}

    def _fetch_jina(self, url: str) -> dict[str, Any]:
        try:
            resp = self._get("https://r.jina.ai/" + url, timeout=self.timeout + 15,
                             headers={"Accept": "text/plain",
                                      "User-Agent": config.USER_AGENT},
                             allow_redirects=True)
            resp.raise_for_status()
            return {"title": url, "text": resp.text, "source": "jina-reader", "error": None}
        except Exception as exc:
            return {"title": url, "text": "", "source": "jina-reader",
                    "error": f"{type(exc).__name__}: {exc}"}


def _flatten_json(raw: str) -> tuple[str, str]:
    """接口返回的 JSON 展平成「路径: 值」，比一整行转义文本好读得多。

    音乐站/搜索站的搜索接口、歌词接口都是 JSON，直接当纯文本读会挤成一坨。
    """
    try:
        data = json.loads(raw)
    except Exception:
        return "接口", raw

    lines: list[str] = []

    def walk(node, path: str, depth: int = 0) -> None:
        if len(lines) > 400 or depth > 6:
            return
        if isinstance(node, dict):
            for key, val in node.items():
                walk(val, f"{path}.{key}" if path else str(key), depth + 1)
        elif isinstance(node, list):
            for index, val in enumerate(node[:30]):
                walk(val, f"{path}[{index}]", depth + 1)
        elif node is not None and node != "":
            text = str(node).replace("\\n", "\n")
            if len(text) > 1200:
                text = text[:1200] + "…"
            lines.append(f"{path}: {text}")

    walk(data, "")
    return "接口数据", "\n".join(lines)


def _extract_html(payload: bytes, url: str) -> tuple[str, str]:
    soup = BeautifulSoup(payload, "html.parser")
    title = soup.title.get_text(strip=True) if soup.title else url
    for tag in soup(["script", "style", "noscript", "svg", "iframe",
                     "header", "footer", "nav", "aside", "form", "button"]):
        tag.decompose()
    node = (soup.find("article") or soup.find("main")
            or soup.find(id=re.compile(r"content|article|main", re.I))
            or soup.body or soup)
    lines, previous = [], None
    for raw in node.get_text("\n").splitlines():
        line = re.sub(r"[ \t\u00a0]+", " ", raw).strip()
        if not line or line == previous:
            continue
        lines.append(line)
        previous = line
    return title, "\n".join(lines)


def _is_public_url(url: str) -> str | None:
    """SSRF 兜底：不让模型把 localhost / 内网地址当网页抓。"""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return "只支持 http/https 的完整 URL"
    host = parsed.hostname
    if host in ("localhost", "0.0.0.0") or host.endswith(".local"):
        return "抓取内网/本机地址被拒绝"
    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local:
            return "抓取内网/本机地址被拒绝"
    except ValueError:
        pass
    return None


class WebFetchPlugin:
    name = "tool-web-fetch"
    inject = ("tools",)
    defaults = {"max_chars": 6000, "timeout": 20}

    def apply(self, ctx, cfg):
        fetcher = Fetcher(timeout=float(cfg["timeout"]))

        def handler(url: str, max_chars: int | None = None, offset: int = 0) -> str:
            problem = _is_public_url(url)
            if problem:
                return problem
            page = fetcher.get(url)
            text = page.get("text") or ""
            if not text.strip():
                return (f"抓取失败：{page.get('error') or '没拿到正文'}。"
                        f"可以换一条结果，或直接基于搜索摘要作答。")
            if len(text.strip()) < 120:
                return (f"这个页面几乎没有正文（只有 {len(text.strip())} 字），"
                        f"多半是前端渲染的空壳、登录墙或接口报错。原样内容：\n"
                        f"{text.strip()[:120]}\n"
                        f"不要在同一个站点再试，换一条搜索结果，或者直接用已有的摘要作答。")

            limit = max(500, min(int(max_chars or cfg["max_chars"]), 12000))
            start = max(0, int(offset or 0))
            chunk = text[start:start + limit]
            head = f"标题：{page['title']}\nURL：{url}\n来源：{page['source']}\n"
            span = f"正文：第 {start}–{start + len(chunk)} 字 / 共 {len(text)} 字\n"
            tail = ""
            if start + len(chunk) < len(text):
                tail = (f"\n[后面还有 {len(text) - start - len(chunk)} 字，"
                        f"需要就再调 web_fetch(url=\"{url}\", offset={start + len(chunk)})]")
            return head + span + "\n" + chunk + tail

        tool = Tool(
            name="web_fetch",
            description="抓取一个 URL 的正文并转成纯文本，支持 offset 分段读长文。用于细读搜索结果。",
            parameters=_FETCH_SCHEMA,
            handler=handler,
            parallel=True,
            timeout=60,
        )
        ctx.scope.effect(ctx.tools.register(tool))
