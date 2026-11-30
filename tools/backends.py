import re
from dataclasses import dataclass
from urllib.parse import quote, urlparse, parse_qs, unquote

import requests
from bs4 import BeautifulSoup

import config


@dataclass
class SearchResult:
    title: str
    url: str
    snippet: str
    engine: str
    rank: int = 0
    score: float = 0.0


class SearchBackend:
    name = "base"
    enabled = True

    def search(self, query: str, max_results: int = 5):
        raise NotImplementedError


def _unwrap_ddg(url: str) -> str:
    if "uddg=" in url:
        qs = parse_qs(urlparse(url).query)
        if "uddg" in qs:
            return unquote(qs["uddg"][0])
    return url


class DuckDuckGoBackend(SearchBackend):
    """免费后端：DDG HTML 版，无需 key。"""
    name = "duckduckgo"

    def search(self, query, max_results=5):
        resp = requests.get(
            "https://html.duckduckgo.com/html/",
            params={"q": query},
            headers={"User-Agent": config.USER_AGENT},
            timeout=15,
        )
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        out = []
        for row in soup.select(".result")[:max_results]:
            a = row.select_one(".result__a")
            if not a:
                continue
            sn = row.select_one(".result__snippet")
            out.append(SearchResult(
                title=a.get_text(" ", strip=True),
                url=_unwrap_ddg(a.get("href", "")),
                snippet=sn.get_text(" ", strip=True) if sn else "",
                engine=self.name,
                rank=len(out) + 1,
            ))
        return out


class SearXNGBackend(SearchBackend):
    """免费后端：SearXNG 聚合搜索，无需 key。"""
    name = "searxng"

    def __init__(self, instance=None):
        self.instance = (instance or config.SEARXNG_INSTANCE).rstrip("/")

    def search(self, query, max_results=5):
        resp = requests.get(
            f"{self.instance}/search",
            params={"q": query, "format": "json", "language": "zh-CN"},
            headers={"User-Agent": config.USER_AGENT},
            timeout=15,
        )
        resp.raise_for_status()
        out = []
        for item in resp.json().get("results", [])[:max_results]:
            out.append(SearchResult(
                title=item.get("title", ""),
                url=item.get("url", ""),
                snippet=item.get("content", ""),
                engine=self.name,
                rank=len(out) + 1,
            ))
        return out


class JinaBackend(SearchBackend):
    """免费后端：Jina AI 搜索，返回适合 LLM 的 markdown。"""
    name = "jina"

    def search(self, query, max_results=5):
        resp = requests.get(
            "https://s.jina.ai/" + quote(query),
            headers={"Accept": "text/plain", "User-Agent": config.USER_AGENT},
            timeout=25,
        )
        resp.raise_for_status()
        out = []
        for m in re.finditer(r"$$([^$$]+)\]$(https?://[^)\s]+)$", resp.text):
            out.append(SearchResult(
                title=m.group(1), url=m.group(2),
                snippet="", engine=self.name, rank=len(out) + 1,
            ))
            if len(out) >= max_results:
                break
        return out


class BraveBackend(SearchBackend):
    """付费后端：需要 key。"""
    name = "brave"

    def __init__(self, api_key):
        self.api_key = api_key
        self.enabled = bool(api_key)

    def search(self, query, max_results=5):
        resp = requests.get(
            "https://api.search.brave.com/res/v1/web/search",
            params={"q": query, "count": max_results},
            headers={
                "Accept": "application/json",
                "X-Subscription-Token": self.api_key,
            },
            timeout=15,
        )
        resp.raise_for_status()
        items = resp.json().get("web", {}).get("results", [])
        return [
            SearchResult(i.get("title", ""), i.get("url", ""),
                         i.get("description", ""), self.name, rank=n + 1)
            for n, i in enumerate(items[:max_results])
        ]


class TavilyBackend(SearchBackend):
    """付费后端：需要 key。"""
    name = "tavily"

    def __init__(self, api_key):
        self.api_key = api_key
        self.enabled = bool(api_key)

    def search(self, query, max_results=5):
        resp = requests.post(
            "https://api.tavily.com/search",
            json={
                "api_key": self.api_key,
                "query": query,
                "max_results": max_results,
                "search_depth": "basic",
            },
            timeout=25,
        )
        resp.raise_for_status()
        items = resp.json().get("results", [])
        return [
            SearchResult(i.get("title", ""), i.get("url", ""),
                         i.get("content", ""), self.name, rank=n + 1)
            for n, i in enumerate(items[:max_results])
        ]
