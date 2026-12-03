import json
import requests
from bs4 import BeautifulSoup

import config
from .backends import SearchResult, SearchBackend


class BingImageBackend(SearchBackend):
    """Bing 图片搜索，返回图片直链（murl），国内直连。"""
    name = "bing_image"

    def search(self, query, max_results=8):
        resp = requests.get(
            "https://cn.bing.com/images/search",
            params={"q": query, "form": "HDRSC2"},
            headers={"User-Agent": config.USER_AGENT},
            timeout=12,
        )
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        out = []
        for a in soup.select("a.iusc"):
            raw = a.get("m", "")
            if not raw:
                continue
            try:
                meta = json.loads(raw)
            except Exception:
                continue
            murl = meta.get("murl", "")
            if not murl.startswith("http"):
                continue
            title = meta.get("t") or a.get_text(" ", strip=True)
            out.append(SearchResult(
                title=title,
                url=murl,
                snippet="[图片直链]",
                engine=self.name,
                rank=len(out) + 1,
            ))
            if len(out) >= max_results:
                break
        return out
