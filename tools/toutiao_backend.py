"""头条搜索后端：抖音/头条同属字节跳动，抖音热点话题在此有收录。"""
import json
import re
import requests
import urllib3

import config
from .backends import SearchResult, SearchBackend

urllib3.disable_warnings()


class ToutiaoBackend(SearchBackend):
    """头条搜索：覆盖抖音等字节系热点内容（抖音官方接口需签名，无法直连）。"""
    name = "toutiao"

    def search(self, query, max_results=5):
        resp = requests.get(
            "https://so.toutiao.com/search",
            params={"keyword": query, "pd": "information"},
            headers={
                "User-Agent": config.USER_AGENT,
                "Accept-Language": "zh-CN,zh;q=0.9",
            },
            timeout=15, verify=False,
        )
        resp.raise_for_status()
        txt = resp.text

        # 从 SSR 的 JSON 里提取 title + url 配对
        results = []
        seen = set()
        titles = re.findall(r'"title":"((?:[^"\\]|\\.){5,120})"', txt)
        urls = re.findall(r'"url":"(https?://(?:m|www)\.toutiao\.com/[^"\\ ]+)"', txt)

        for i, raw in enumerate(titles):
            try:
                title = json.loads('"' + raw + '"')
            except Exception:
                title = re.sub(r"<[^>]+>", "", raw)
            title = re.sub(r"<[^>]+>", "", title).strip()
            if len(title) < 6 or title in seen:
                continue
            seen.add(title)
            url = urls[i] if i < len(urls) else ""
            if not url:
                continue
            results.append(SearchResult(
                title=title, url=url,
                snippet="[字节系热点]", engine=self.name,
                rank=len(results) + 1,
            ))
            if len(results) >= max_results:
                break
        return results
