"""国内可直连的搜索后端（无需代理、无需 key）。"""
import requests
from bs4 import BeautifulSoup

import config
from .backends import SearchResult, SearchBackend


class BingCNBackend(SearchBackend):
    """Bing 中国版，国内直连，结果稳定。"""
    name = "bing_cn"

    def search(self, query, max_results=5):
        resp = requests.get(
            "https://cn.bing.com/search",
            params={"q": query, "ensearch": "0"},
            headers={"User-Agent": config.USER_AGENT},
            timeout=10,
        )
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        out = []
        for li in soup.select("li.b_algo")[:max_results]:
            a = li.select_one("h2 a")
            if not a:
                continue
            sn = li.select_one(".b_caption p") or li.select_one("p")
            out.append(SearchResult(
                title=a.get_text(" ", strip=True),
                url=a.get("href", ""),
                snippet=sn.get_text(" ", strip=True) if sn else "",
                engine=self.name,
                rank=len(out) + 1,
            ))
        return out


class BaiduBackend(SearchBackend):
    """百度搜索，国内直连。"""
    name = "baidu"

    def search(self, query, max_results=5):
        resp = requests.get(
            "https://www.baidu.com/s",
            params={"wd": query, "rn": max_results},
            headers={
                "User-Agent": config.USER_AGENT,
                "Accept-Language": "zh-CN,zh;q=0.9",
            },
            timeout=10,
        )
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        out = []
        for box in soup.select("div.result, div.c-container")[:max_results]:
            a = box.select_one("h3 a")
            if not a:
                continue
            sn = box.select_one(".c-abstract") or box.select_one(".content-right_8Zs40")
            href = box.get("data-url") or box.get("mu") or a.get("href", "")
            if href.startswith("/"):
                href = "https://www.baidu.com" + href
            out.append(SearchResult(
                title=a.get_text(" ", strip=True),
                url=href,
                snippet=sn.get_text(" ", strip=True) if sn else "",
                engine=self.name,
                rank=len(out) + 1,
            ))
        return out
