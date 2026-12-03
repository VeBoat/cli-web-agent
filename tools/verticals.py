"""tools/verticals.py —— 垂直源：GitHub API + 站内搜索 + 国际版 Bing。

网页搜索够不着的信息，分三条路补：

1) 有开放 API 的（GitHub）：直接打 API，质量最高、字段最全；
2) 有签名反爬的（抖音 / 小红书 / 知乎 / 微博）：**不碰它们的接口**，
   改用 Bing 的 `site:` 语法代劳。抖音的 a_bogus、小红书的 X-s、知乎的 x-zse-96
   一天一变，自己实现签名维护不起；而搜索引擎早把站内页面索引好了，
   拿回来的还是网页详情页，web_fetch 反而更好抓；
3) 国外的（GitHub / StackOverflow / arXiv）：走 Bing 国际版 cc=US。
"""
from __future__ import annotations

import logging

import requests

import config
from .backends import SearchBackend, SearchResult
from .cn_backends import BingBackend

log = logging.getLogger("agent")


# ---------------------------------------------------------------- 站内搜索
class PlatformBackend(BingBackend):
    """平台限定搜索。

    先试 `site:域名 关键词`；Bing 找不到站内结果时不会返回空，而是悄悄退化成
    普通搜索（一堆百度百科），所以必须**后置过滤**，只留目标域名的链接。
    过滤后为空就退回「平台名 + 关键词」—— 抖音 / 小红书在 robots 里屏蔽了搜索引擎，
    站内页根本不会被索引，这时能捞到的只有搬运、讨论和新闻报道，聊胜于无。
    """

    site = ""
    alias = ""

    def search(self, query, max_results=5):
        raw = super().search(f"site:{self.site} {query}", max_results * 3)
        keep = [hit for hit in raw if self.site in (hit.url or "")]
        if not keep and self.alias:
            keep = super().search(f"{self.alias} {query}", max_results)
        for index, hit in enumerate(keep, 1):
            hit.rank = index
        return keep[:max_results]


class DouyinBackend(PlatformBackend):
    name = "douyin"
    site = "douyin.com"
    alias = "抖音"


class XiaohongshuBackend(PlatformBackend):
    name = "xiaohongshu"
    site = "xiaohongshu.com"
    alias = "小红书"


class ZhihuBackend(PlatformBackend):
    name = "zhihu"
    site = "zhihu.com"
    alias = "知乎"


class WeiboBackend(PlatformBackend):
    name = "weibo"
    site = "weibo.com"
    alias = "微博"


# ---------------------------------------------------------------- 国际版
class BingIntlBackend(BingBackend):
    """Bing 国际版：cc=US + en-US，能搜到 GitHub / StackOverflow / arXiv。"""

    name = "bing_intl"
    endpoint = "https://www.bing.com/search"
    extra = {"cc": "US", "setlang": "en"}
    lang = "en-US,en;q=0.9"


class GitHubBackend(SearchBackend):
    """GitHub 官方搜仓库，无需 key（未登录限流 10 次/分钟）。"""

    name = "github"

    def search(self, query: str, max_results: int = 5):
        try:
            resp = requests.get(
                "https://api.github.com/search/repositories",
                params={"q": query, "sort": "stars", "order": "desc",
                        "per_page": min(max_results, 10)},
                headers={"Accept": "application/vnd.github+json",
                         "User-Agent": config.USER_AGENT},
                timeout=12,
            )
            resp.raise_for_status()
            items = resp.json().get("items") or []
        except Exception as exc:
            log.warning("GitHub 搜索失败：%s", exc)
            return []

        out = []
        for item in items[:max_results]:
            stars = item.get("stargazers_count", 0)
            desc = (item.get("description") or "").strip()
            lang = item.get("language") or ""
            out.append(SearchResult(
                title=f"{item.get('full_name', '')}  ★{stars}",
                url=item.get("html_url", ""),
                snippet=f"[{lang} ★{stars}] {desc[:160]}",
                engine=self.name,
                rank=len(out) + 1,
            ))
        return out
