# CLI Web Agent

一个命令行聊天助手，内置 **web-search（多后端融合）**&#8203; 与 **web-fetch（正文抓取）**&#8203;，
通过 agent2api 本地网关调用 LLM，无需官方 API Key。

## 功能
- 命令行 REPL 聊天，支持工具自动调用
- 多搜索后端并行检索：DuckDuckGo / SearXNG / Jina（免费）+ Brave / Tavily（可选 key）
- RRF 融合、跨引擎 URL 去重、按命中引擎数加权重排
- 网页正文抓取：原站优先，Jina Reader 兜底

## 安装
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env

## 配置 LLM
在 .env 中填入 DeepSeek 官方 API（OpenAI 兼容接口）：
LLM_BASE_URL=https://api.deepseek.com
LLM_MODEL=deepseek-v4-flash

## 搜索后端
- 国内直连：Bing 中国、百度（默认启用，无需 key）
- 境外可选：DuckDuckGo / SearXNG / Jina（设 ENABLE_OVERSEAS=1 开启）
- 付费可选：Brave / Tavily（填 key 自动启用）
- 融合算法：RRF + 跨引擎 URL 去重 + 多引擎命中加权


## 运行
python main.py

示例提问：
  你> 帮我查一下最近一周的 AI 新闻，并给出来源

## 文件说明
- config.py          配置加载
- main.py            CLI 循环 + Function Calling
- tools/backends.py  各搜索后端实现
- tools/web_search.py 并行调度 + RRF 融合
- tools/web_fetch.py  正文提取

## 致谢 / 参考
本项目参考了以下开源项目的设计思路：
- search-boost
- digdig
- paperfoot/search-cli
- Agent2API
