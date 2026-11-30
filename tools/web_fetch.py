import requests
from bs4 import BeautifulSoup

import config


def fetch(url: str, max_chars: int = 8000) -> str:
    """先抓原站，失败/内容太少时用 Jina Reader 兜底。"""
    try:
        resp = requests.get(
            url, headers={"User-Agent": config.USER_AGENT}, timeout=20
        )
        resp.raise_for_status()
        soup = BeautifulSoup(resp.text, "html.parser")
        for tag in soup(["script", "style", "noscript",
                         "header", "footer", "nav", "aside", "form"]):
            tag.decompose()
        main = soup.find("article") or soup.find("main") or soup.body or soup
        text = "\n".join(
            line.strip() for line in main.get_text("\n").splitlines()
            if line.strip()
        )
        if len(text) >= 200:
            return text[:max_chars]
    except Exception:
        pass

    try:
        r = requests.get(
            "https://r.jina.ai/" + url,
            headers={"Accept": "text/plain", "User-Agent": config.USER_AGENT},
            timeout=35,
        )
        r.raise_for_status()
        if len(r.text) >= 200:
            return r.text[:max_chars]
    except Exception as e:
        return f"抓取失败: {type(e).__name__}: {e}"

    return "抓取失败：未获取到有效正文。"
