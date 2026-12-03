# cli-web-agent

一个插件化的命令行联网 Agent。多引擎并发搜索 + 加权 RRF 融合 + 正文抓取，
参照 dsh（DeepSeek Harness）的架构重写：无特权内核、服务注入、事件钩子、可逆副作用。

Python 3.10+ · 仅依赖开源库 · 无需数据库

## 架构

内核不写业务。`core/` 只提供几个原语，所有能力都是挂在它上面的插件：

- `core/ctx.py` —— 服务定位（provide / get / has）+ 事件总线（on / emit / waterfall）
  + 可逆副作用（插件卸载时 Scope 自动撤销它注册的一切）
- `core/session.py` —— 追加式事件日志 + derive_messages() 投影（模型可见即已记录）
- `core/llm.py` —— 模型适配器 seam，统一流式词汇 text / tool_call / usage / finish
- `core/tools.py` —— 工具执行流水线，串行与并行调度、超时、参数校验
- `core/loop.py` —— turn / step 调度：一个 turn 含 0..n 个 step，
  每个 step = 一次模型请求 + 它的工具调用

能力层：

| 插件 | 职责 |
|---|---|
| `plugins/search.py` | 融合：并发扇出、URL 归一化去重、加权 RRF、二轮改写 |
| `plugins/backends.py` | 引擎注册表，加删引擎与调权重只改 yaml |
| `plugins/tools_web.py` | 面向模型的 web_search / web_fetch |
| `plugins/governance.py` | 配额守卫（tools/pre-execute 可 deny）+ 上下文压缩 |
| `plugins/persona.py` | 提示词片段 + 每步注入的运行时事实 |
| `plugins/tui.py` | 终端渲染，只订阅事件，不参与调度 |

各站后端在 `tools/`：Bing、百度、搜狗、B站、头条、抖音、知乎、GitHub API。
装配清单在 `profiles/default.yml`：顺序即挂载顺序，后面的插件可以使用前面提供的服务。

## 快速开始

    git clone https://github.com/<你的用户名>/cli-web-agent.git
    cd cli-web-agent

    python -m venv .venv && source .venv/bin/activate
    pip install -r requirements.txt

    cp .env.example .env
    python main.py

`.env` 三个必填项，任何 OpenAI 兼容端点都行（官方 API、vllm、one-api、本地反代）：

    LLM_BASE_URL=http://127.0.0.1:3065/v1
    LLM_API_KEY=sk-local
    LLM_MODEL=deepseek-v4-flash

## 用法

命令行参数：

| 参数 | 作用 |
|---|---|
| `python main.py` | 进 REPL |
| `python main.py "问题"` | 一次性问答，不进 REPL |
| `--dump-config` | 打印实际装配结果，验证插件顺序 |
| `--profile x.yml` | 换一套装配清单 |
| `--no-stream` | 关流式输出 |
| `--plain` | 终端不兼容时退回内置 input |
| `-v` | 打印完整堆栈 |

REPL 内命令：`/help` `/tools` `/engines` `/cost` `/log` `/clear` `/quit`

## 检索是怎么做的

    query ─┬─ bing_cn ─┐
           ├─ baidu   ─┤
           ├─ sogou   ─┼→ 归一化去重 → 加权 RRF → 前 N 条
           ├─ bilibili─┤          │
           └─ toutiao ─┘          └─ 结果少于 3 条？换短查询再扇出一轮，两轮一起融合

三个关键点：

1. URL 归一化：解开百度 `/link?url=` 的跳转、Bing `/ck/?u=a1...` 的 base64。
   否则同一个页面在五个引擎里是五个不同 URL，去重形同虚设。
2. 加权 RRF（K=60）：每个引擎有自己的可信度权重，B站高于百度；
   多个引擎同时命中的结果额外加成，比按排名直接拼接稳定得多。
3. 二轮扇出：长查询常导致全引擎 0 条，此时抽掉修饰词换短查询再搜一次，
   两轮结果一起参与融合。

## 抓取是怎么做的

原站正文抽取（去 script / nav / footer，优先 article 与 main）
→ 正文过短自动降级 r.jina.ai Reader
→ JSON 接口展平成「路径: 值」
→ content-type 拦截 + SSRF 私网拦截 + FIFO 缓存 + offset 分段读长文。

## 稳定性：三道防线

LLM Agent 最容易出的问题是死循环：同一个站反复换关键词，直到烧完预算空手交卷。

1. 配额守卫：在 tools/pre-execute 阶段拦截重复查询（difflib 相似度大于 0.82）
   和超额调用，直接 deny 并把原因回灌给模型
2. 预算感知：每步把「这是第 N/M 步」注入系统提示，剩 3 步开始收敛，最后一步禁止调工具
3. 收尾兜底：预算烧完后再发一次纯文本请求，强制基于已有材料作答，
   最差是一句诚实的「没查到」，不会空手交卷

上限只是防死循环的保险，停不停由模型自己判断。

## 已知限制

- 抖音：robots 屏蔽了搜索引擎，站内页不会被索引。当前走 site: 到「平台名 + 关键词」，
  拿到的是讨论与搬运，不是原视频。要原视频需 Playwright 真实浏览器或付费 API
- 头条：移动版反爬，web_fetch 常只能拿到标题
- 百度：不带 cookie 直接打 /s 会掉进安全验证页，已用 Session 预热首页种 BAIDUID
- 终端不渲染 Markdown，回答里不使用加粗和表格

## License

MIT
