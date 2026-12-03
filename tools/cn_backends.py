"""国内可直连的搜索后端（无需代理、无需 key）。

Bing 家三兄弟（cn / intl / site: 站内）共用一个实现，靠类属性区分；
百度单独一份，因为它的坑在 cookie，不在解析。
"""
from __future__ import annotations

import requests
from bs4 import BeautifulSoup

import config
from .backends import SearchBackend, SearchResult


class BingBackend(SearchBackend):
    """Bing 系公共实现：cn.bing.com、www.bing.com、以及 site: 站内搜索都走这里。

    用 Session 而不是裸 requests：先访问首页种 cookie，结果才不会被降级成默认页。
    """

    name = "bing"
    endpoint = "https://cn.bing.com/search"
    home = "https://cn.bing.com/"
    extra: dict = {}
    lang = "zh-CN,zh;q=0.9"

    def __init__(self):
        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": config.USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": self.lang,
        })
        self._warmed = False

    def _warm(self) -> None:
        if self._warmed:
            return
        try:
            self.session.get(self.home, timeout=8)
        except Exception:
            pass
        self._warmed = True

    def search(self, query, max_results=5):
        self._warm()
        resp = self.session.get(
            self.endpoint,
            params={"q": query, **self.extra},
            timeout=10,
        )
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        out = []
        for li in soup.select("li.b_algo")[:max_results]:
            a = li.select_one("h2 a")
            if not a:
                continue
            link = a.get("href", "")
            if not link.startswith("http"):
                continue
            sn = li.select_one(".b_caption p") or li.select_one("p")
            out.append(SearchResult(
                title=a.get_text(" ", strip=True),
                url=link,
                snippet=sn.get_text(" ", strip=True) if sn else "",
                engine=self.name,
                rank=len(out) + 1,
            ))
        return out


class BingCNBackend(BingBackend):
    """Bing 中国版，国内直连，结果稳定。"""

    name = "bing_cn"
    extra = {"ensearch": "0"}


class BaiduBackend(SearchBackend):
    """百度：不带 cookie 直接打 /s 会掉进「百度安全验证」（就是那个 2689 字符的页面）。"""

    name = "baidu"

    def __init__(self):
        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": config.USER_AGENT,
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "zh-CN,zh;q=0.9",
        })
        self._warmed = False

    def _warm(self) -> None:
        """先访问首页把 BAIDUID 种上，之后请求才不会被判成爬虫。"""
        if self._warmed:
            return
        try:
            self.session.get("https://www.baidu.com/", timeout=8)
        except Exception:
            pass
        self._warmed = True

    def search(self, query, max_results=5):
        self._warm()
        resp = self.session.get(
            "https://www.baidu.com/s",
            params={"wd": query, "rn": max_results},
            timeout=10,
        )
        resp.raise_for_status()
        html = resp.text
        if "安全验证" in html or "wappass" in html:
            raise RuntimeError("被百度安全验证拦截，cookie 没种上")

        soup = BeautifulSoup(html, "html.parser")
        out = []
        for box in soup.select("div.result, div.result-op, div.c-container")[:max_results]:
            a = box.select_one("h3 a")
            if not a:
                continue
            href = box.get("mu") or box.get("data-url") or a.get("href", "")
            if href.startswith("/"):
                href = "https://www.baidu.com" + href
            if not href.startswith("http"):
                continue
            sn = (box.select_one(".c-abstract")
                  or box.select_one("[class*=content-right]")
                  or box.select_one(".c-span-last"))
            out.append(SearchResult(
                title=a.get_text(" ", strip=True),
                url=href,
                snippet=sn.get_text(" ", strip=True) if sn else "",
                engine=self.name,
                rank=len(out) + 1,
            ))
        return out
