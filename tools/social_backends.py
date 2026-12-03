"""社交平台搜索后端：B站 + 搜狗。专攻网页搜索收录不到的新梗/热点。"""
import re
import requests
import urllib3
from bs4 import BeautifulSoup

import config
from .backends import SearchResult, SearchBackend

urllib3.disable_warnings()


class BilibiliBackend(SearchBackend):
    """B站视频搜索：新梗、热点事件的源头，网页搜索引擎收录不到。"""
    name = "bilibili"

    def __init__(self):
        self.session = requests.Session()
        self.session.headers.update({
            "User-Agent": config.USER_AGENT,
            "Referer": "https://www.bilibili.com/",
        })
        self._warmed = False

    def _warm(self):
        if self._warmed:
            return
        try:
            self.session.get("https://www.bilibili.com", timeout=8, verify=False)
        except Exception:
            pass
        self._warmed = True

    def search(self, query, max_results=5):
        self._warm()
        resp = self.session.get(
            "https://api.bilibili.com/x/web-interface/search/type",
            params={"search_type": "video", "keyword": query},
            timeout=12, verify=False,
        )
        resp.raise_for_status()
        data = resp.json().get("data", {})
        out = []
        for v in (data.get("result") or [])[:max_results]:
            title = re.sub(r"<[^>]+>", "", v.get("title", ""))
            bvid = v.get("bvid", "")
            url = f"https://www.bilibili.com/video/{bvid}" if bvid else ""
            if not url:
                continue
            play = v.get("play") or 0
            desc = v.get("description") or ""
            snippet = f"[播放 {play}] {desc[:80]}"
            out.append(SearchResult(
                title=title, url=url, snippet=snippet,
                engine=self.name, rank=len(out) + 1,
            ))
        return out


class SogouBackend(SearchBackend):
    """搜狗网页搜索：对中文社交热点收录比百度/Bing更全。"""
    name = "sogou"

    def search(self, query, max_results=5):
        resp = requests.get(
            "https://www.sogou.com/web",
            params={"query": query},
            headers={
                "User-Agent": config.USER_AGENT,
                "Accept-Language": "zh-CN,zh;q=0.9",
            },
            timeout=12, verify=False,
        )
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        out = []
        for box in soup.select("div.vrwrap, div.rb, div.result")[:max_results]:
            a = box.select_one("h3 a") or box.select_one("h3")
            if not a:
                continue
            href = a.get("href", "")
            if href.startswith("/"):
                href = "https://www.sogou.com" + href
            sn = box.select_one("div.str-text") or box.select_one("p")
            out.append(SearchResult(
                title=a.get_text(" ", strip=True),
                url=href,
                snippet=sn.get_text(" ", strip=True) if sn else "",
                engine=self.name,
                rank=len(out) + 1,
            ))
        return out
