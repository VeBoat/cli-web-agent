# cli-web-agent（TypeScript 版 v2.0）

一个**插件化、预设驱动**的终端联网问答 Agent：在终端里提问，它会自己决定是否联网搜索、抓取正文、做计算，再给出带来源的回答。架构对照 **DeepSeek Harness（dsh）的 Cordis 内核与 agent-preset-registry** 实现，零必需外部服务即可运行（只需要一个 OpenAI 兼容的模型 API）。

> 本目录是原 Python 版的「大改」：保留原项目的功能面（多引擎搜索、抓取、治理、评分、TUI），用 TypeScript 重写并补齐了 dsh 的 preset 插件管理、会话持久化、证据核查与解题规划。

---

## 1. 快速开始

要求：**Node.js ≥ 20**（推荐 22 LTS）与 npm。Windows / macOS / Linux 通用，无原生编译依赖。

```bash
cd cli-web-agent-ts
cp .env.example .env        # Windows: copy .env.example .env
# 编辑 .env：至少填 LLM_API_KEY（其余有默认值）
npm install                 # 若网络慢可加 --registry=https://registry.npmmirror.com
npm run build
npm test                    # 56 个单元/集成测试（离线）
npm run smoke               # 离线端到端冒烟（本地 mock LLM + mock 搜索）
npm run doctor              # 环境自检：模型 / 搜索引擎 / 抓取连通性
npm start                   # 进入 TUI
```

交互式体验一次「启动 web_search 的回复」：

```bash
node dist/main.js ask "DeepSeek 最新发布的模型是什么？请搜索确认并给出一个来源链接" --preset minimal
# 或进入 TUI 后直接输入问题；用 /tools 可以看到当前预设挂载的 web_search
```

---

## 2. 命令一览

```
cwa [chat] [--preset p] [--resume] [--session id] [--reasoning]   交互式 TUI（默认）
cwa ask <问题> [--preset p] [--json] [--plain] [--reasoning]       一次性问答
cwa search <关键词> [--top n] [--only bing_cn,baidu] [--fresh]     只测多引擎搜索
cwa fetch <url> [--max-chars n]                                   只测抓取 + 正文抽取
cwa presets [--json]                                               preset 花名册与每行挂载状态
cwa doctor [--no-network] [--json]                                 自检（模型/搜索/抓取/预设）
cwa plugins / profiles / --version / --help
```

`npm start` / `npm run tui` 等价于 `node dist/main.js`；`npm run ask -- "问题"` 等价于 `ask`。
安装到全局后可直接用 `cwa`。

### TUI

- 流式输出回答，步骤之间显示 `助手 ›`；思考过程默认折叠为字数（`/think` 或 `--reasoning` 展开）
- 工具调用一行 `⚙ web_search {...}`，结果一行 `↳ web_search 完成 · 412ms · 搜索「…」共 N 条`
- 回合结束显示用时、工具次数、模型调用次数与 token 用量
- 回答途中按 `Ctrl+C` 中断当前回合；空闲时 `Ctrl+C` 或 `/quit` 退出
- 输入历史保存在 `~/.cli-web-agent/history`

斜杠命令：

| 命令 | 作用 |
| --- | --- |
| `/help` | 帮助 |
| `/tools` | 当前预设可见的工具及描述 |
| `/engines` | 搜索引擎启用 / 跳过状态与原因 |
| `/presets` | preset 花名册、每行插件状态、默认 / 当前标记 |
| `/preset <id>` | 切换预设（**仅限尚未开始对话的新会话**，否则按 dsh 语义 `agent-preset/locked` 拒绝） |
| `/new [preset]` | 新开会话（可指定预设） |
| `/sessions` `/resume [id]` | 列出 / 恢复会话（JSONL 日志重放） |
| `/log [n]` `/cost` | 回放最近 n 条 / 查看 token 用量 |
| `/think` `/clear` `/quit` | 展开思考 / 清屏 / 退出 |

---

## 3. 架构：一切皆插件

```
root（host）  服务：env · llm · search · fetcher · sessions · tools · systemPrompt · presets · agents
  └─ preset realm（每个 preset 一个隔离域）  子 tools / 子 systemPrompt + 策略插件（persona/planner/guard/compaction/evidence）
       └─ agent ctx（一个会话的运行实例，承载事件监听）
```

`src/` 分层：

| 目录 | 内容 |
| --- | --- |
| `core/context.ts` | Cordis 风格内核：`provide/get/has`、`on/emit`、`waterfall`（around 中间件）、`effect`（可逆副作用）、作用域（root→realm→row→agent）、`mountPlugin`（检查 `inject` 并回滚失败挂载） |
| `core/llm.ts` | OpenAI 兼容适配器：手写 SSE 解析（`reasoning_content` 单独成 reasoning 事件）、流式 tool_calls 参数聚合、**DSML 文本工具调用还原**、429/5xx 指数退避重试、超时与外部取消 |
| `core/session.ts` | 追加式 JSONL 会话日志；`deriveMessages()` 投影模型消息；`context/compacted` 摘要；`dropDanglingToolCalls`；`SessionStore`（防路径穿越的 id 校验） |
| `core/tools.ts` | 工具注册表（preset 子注册表继承 host，可覆盖）；`runBatch` 流水线：`tool/call → tools/pre-execute（deny/ask）→ 串行/并行执行（tools/execute）→ tools/post-execute → tool/result`；参数按 JSON Schema 清洗与校验 |
| `core/prompt.ts` | 分层系统提示词（父层 + 本层 section，按 order 排序），自动附工具清单 |
| `core/loop.ts` | `Agent` / `AgentRegistry`：turn / step 循环、`agent/pre-step` 瀑布、`answer/verify`、`agent/turn-stopping`、流式事件、步数用尽后的纯文本总结、preset 绑定与锁定 |
| `preset/` | **对照 dsh 的 preset 插件管理**（见下节） |
| `search/` | 多引擎并发扇出（Bing/百度/DDG/维基/GitHub/HN/B站/搜狗/Tavily/Brave/SearXNG/Firecrawl/Mock）、URL 归一化解跳转、加权 RRF 融合、同域限流、二轮改写查询、TTL 缓存、单引擎超时与全局截止 |
| `web/` | 抓取器：SSRF 防护（协议/localhost/内网 IP/DNS/逐跳重定向）、手动重定向、GBK 等编码、HTML 正文抽取、JSON 展平、PDF 文字（unpdf）、过短或失败时降级 Jina Reader → Firecrawl |
| `plugins/` | 宿主插件（core-services / llm-openai / search-service / web-fetcher / preset-registry）、预设插件（persona / planner / guard / compaction / evidence / tool-web-search / tool-web-fetch / tool-calculator）、插件目录 catalog |
| `tui/` | `render.ts` 事件渲染器（ANSI 颜色、spinner、折叠思考、工具行）；`repl.ts` 交互循环与斜杠命令 |
| `app.ts` / `main.ts` | 宿主装配（按 profile 挂载宿主插件）与 CLI 子命令 |
| `profiles/` `presets/` | YAML 声明：宿主插件清单与每个会话的能力组合 |

### 与 dsh preset 插件管理的对应关系

| dsh（`packages/preset/agent-preset-registry`） | 本项目（`src/preset/*`） |
| --- | --- |
| 声明式 YAML preset（id/name/description/order/plugins） | `presets/*.yml`，`validatePresetDefinition` 严格校验（含字符串简写、行 id 推导与去重、错误码 `agent-preset/invalid`） |
| 每个 preset 独立 Cordis scope，工具/提示词/服务隔离 | `mountPreset` 创建 realm，提供子 `ToolRegistry` 与子 `SystemPrompt`；host 看不到预设内工具与服务 |
| 导入失败 / 激活失败 / 等待依赖 的行审计 | `audit.failed / audit.pending`：未知插件、apply 抛错、`inject` 缺失；先声明的消费者进入 `pending`，等后面的提供者出现后自动激活 |
| 服务不能泄漏到 host（否则拒绝挂载） | `ctx.provide(name, value, { global: true })` 在 realm 内会被记录进 `leakedGlobalProvides`，审计 `audit.leaked` 并拒绝挂载 |
| 定义更新/卸载 → 旧代际 retire，已有 Agent 保留旧插件树，最后一个引用释放才销毁 | `Generation { key, scope, users, retired }` + `users` 引用计数；`unregister()` 后旧绑定仍可用，`release()` 到 0 才 `scope.dispose()`（测试覆盖） |
| 挂载失败的定义保留在 roster 并带诊断；`resolve` 可见、`retain` 拒绝 | `record.broken` 写入 roster；`resolvePreset` 返回带 `broken` 的行；`bindAgent` 抛 `agent-preset/invalid` |
| 会话日志记录 `agent-preset/selected`；首个 turn 前才可切换，否则 `agent-preset/locked`；恢复会话沿用已记录的预设 | `session.ts` 记录与 `preset()` 读取；`AgentRegistry.selectPreset` 检查 `hasStartedTurn()`，提示用 `/new <preset>` 开新会话；`resume` 按日志恢复 |
| 错误码 `no-default / not-found / invalid / locked` | `PresetError` / `AgentError` 同名 code（`agent-preset/*`） |
| 诊断接口 `inspectCompositions` | `PresetRegistry.inspectCompositions()`（users / retired / rows / leakedServices），`cwa presets` 展示 |

### 预设与插件

内置预设（`presets/`）：

| id | 说明 | 插件行 |
| --- | --- | --- |
| `standard`（默认） | 标准联网问答 | persona、planner、tool-web-search、tool-web-fetch、tool-calculator、guard(8 搜/6 抓/10 步)、compaction、evidence |
| `deep` | 深度调研 | 同上，额度 14 搜/12 抓/16 步，抓取正文 9000 字，压缩阈值 64000 |
| `minimal` | 轻量检索 | persona、tool-web-search、guard(3 搜/0 抓/4 步) |
| `chat` | 纯对话 | persona（无工具） |

预设插件作用：

- **persona**：人设与 9 条工作规则（直接可答 vs 必须检索、拆清单逐项作答、引用口径、不编造、终端不用 Markdown 表格/加粗），并在每步注入运行时事实（当前时间、预设、第几步、剩余步数收敛提示）。
- **planner**：系统提示里追加「解题方法」；每步按最新问题给出确定性提示（时效性→先搜、要原文→抓正文、多要点→列清单、涉及计算→calculator）。
- **guard**：挂 `tools/pre-execute`，对 `web_search` 做 bigram Dice 相似度去重（默认 0.82）与每轮额度限制，对 `web_fetch` 做 URL 去重与额度限制；被拒时返回可读原因让模型换策略；`agent/pre-step` 收紧 `maxSteps` 并注入剩余额度。
- **compaction**：上下文超过阈值时先把旧 tool 输出裁剪成 200 字；仍超则让模型把较早事件压成中文事实摘要，追加 `context/compacted` 事件（不改写历史）。
- **evidence**：收集本轮 `tool/result` 的链接与正文，`answer/verify` 时比对回答中的 URL 与关键数字，对不上的在答案末尾追加「证据核查（自动）」说明。
- **tool-web-search / tool-web-fetch / tool-calculator**：只依赖 `search` / `fetcher` / `tools` 服务名，不关心背后是哪家引擎。

新增一个预设：在 `presets/` 放一个 YAML 即可（启动时自动加载并 eager 挂载；失败的留在 roster 并显示诊断）。

```yaml
id: mypreset
name: 我的预设
order: 50
plugins:
  - persona
  - tool-web-search
  - name: guard
    config: { maxSearch: 4, maxFetch: 2 }
```

新增一个工具 / 策略：写一个导出 `{ name, inject?, apply(ctx, config) }` 的对象，注册进 `src/plugins/catalog.ts`（或在 preset 里写模块相对路径由 `lookupPlugin` 动态导入）；不需要改 core。

---

## 4. 配置

### `.env`（放在项目根或当前目录；真实环境变量优先）

| 变量 | 说明 |
| --- | --- |
| `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL` | OpenAI 兼容端点与模型，默认 `https://api.deepseek.com` / `deepseek-v4-flash` |
| `LLM_TIMEOUT_MS` | 单次模型请求超时，默认 120000 |
| `SEARCH_PROVIDERS` | 覆盖启用引擎，逗号分隔：`bing_cn,bing_intl,baidu,duckduckgo,wikipedia,github,hackernews,bilibili,sogou,tavily,brave,searxng,firecrawl,mock` |
| `TAVILY_API_KEY` `BRAVE_API_KEY` `FIRECRAWL_API_KEY` `SEARXNG_INSTANCE` `GITHUB_TOKEN` | 对应引擎的凭据；缺 key 的引擎自动跳过并在 `/engines` 显示原因 |
| `DEFAULT_PRESET` | 默认预设，`standard` |
| `AGENT_HOME` | 会话与历史目录，默认 `~/.cli-web-agent` |
| `SHOW_REASONING=1` | TUI 默认展开思考 |
| `CWA_DEBUG=1` | 事件监听器错误打到 stderr |

默认启用：`bing_cn, baidu, duckduckgo, wikipedia, github, hackernews`。不用任何 key 也能搜；某个引擎超时/被墙不影响其它引擎（实测本机 `bing_cn / baidu / github / hackernews` 可用，`duckduckgo / wikipedia` 可能超时被自动隔离）。

### `profiles/default.yml`

宿主插件清单（core-services、llm-openai、search-service、web-fetcher、preset-registry、agent-loop）及参数（搜索截止时间、抓取超时、最大步数等）。`--profile <名字|路径>` 切换。

---

## 5. 测试与验证

- `npm test`：5 个测试文件 56 个用例（vitest，全离线）
  - `tests/core.test.ts`：Context 服务定位 / effect 逆序撤销 / waterfall / realm 隔离 / mountPlugin 回滚；Session 投影、压缩、悬空 tool_call；SessionStore 路径穿越与损坏行容错；prepareArgs 类型强转与校验；ToolRegistry 并行/串行/deny/顺序
  - `tests/preset.test.ts`：定义校验；pending 重试激活；未知插件/缺依赖/服务泄漏审计；roster 与 broken；代际引用计数（retire 后旧绑定仍可用、最后释放才销毁）；preset 锁定与恢复
  - `tests/llm-search.test.ts`：SSE 聚合、DSML 还原、429 重试、4xx 不重试、listModels；URL 归一化与跳转解包；RRF 与同域限流；SearchService 扇出、超时隔离、二轮改写、缓存；安全算术求值器
  - `tests/web.test.ts`：HTML 正文抽取、og/meta、JSON 展平、GBK 解码、PDF 判定；SSRF（IP 段/DNS/重定向）；Fetcher 抓取、缓存、降级 Jina、Firecrawl 错误可读
  - `tests/agent.test.ts`：脚本化 LLM + mock 搜索的端到端循环（web_search → tool 回填 → 最终答案、事件与用量）；guard 去重拦截；calculator/web_fetch；evidence 核查；planner 提示
- `npm run smoke`：启动本地 mock OpenAI SSE 服务 + mock 搜索引擎，真实运行 `dist/main.js ask --plain / --json`、`chat`（管道输入，包含 `⚙ web_search`、`↳ web_search`、`助手 ›`）、`presets`、`doctor --no-network`，逐条断言。
- 真实联网：`node dist/main.js doctor` 与 `ask` 已在本机用 DeepSeek API 验证（模型回复、web_search 多引擎融合、web_fetch 抓正文、calculator、证据核查与来源引用均正常）。

---

## 6. 迁移到 Linux 虚拟机

本工程没有平台相关代码与原生模块（依赖仅 cheerio / iconv-lite / unpdf / yaml，全部纯 JS），Linux 与 Windows 行为一致。

```bash
# 在虚拟机上（Node ≥ 20）
unzip cli-web-agent-ts.zip -d cli-web-agent-ts
cd cli-web-agent-ts
cp .env.example .env && vi .env          # 填 LLM_API_KEY（可选填 TAVILY/BRAVE 等 key）
npm install                              # 国内可加 --registry=https://registry.npmmirror.com
npm run build && npm test && npm run smoke
npm run doctor                           # 看模型 / 搜索引擎 / 抓取连通性
npm start                                # 进入 TUI
```

- 若虚拟机无法访问 npm registry：在可联网机器上 `npm ci --omit=dev`（或 `npm install`）后把整个 `node_modules` 与源码一起拷进去，直接 `npm run build`（构建只需 devDependency typescript，可先在有网机器 `npm run build` 后只拷 `dist/`、`presets/`、`profiles/`、`package.json`、`node_modules` 生产依赖，运行 `node dist/main.js`）。
- 若虚拟机是离线环境：用 `SEARCH_PROVIDERS=mock` + 本地模型端点（`LLM_BASE_URL` 指向内网 vLLM / one-api）即可完整跑通 `npm test`、`npm run smoke` 与 TUI。
- 搜索引擎在部分网络下可能被限流或不可达；`doctor` 会逐引擎显示结果，`SEARCH_PROVIDERS` 可只保留可用的引擎（例如 `SEARCH_PROVIDERS=bing_cn,baidu,github,hackernews`）。
- 历史会话与日志默认写到 `~/.cli-web-agent/`，可用 `AGENT_HOME` 改到项目内目录。

---

## 7. 接入 harness-bench 评测平台（`bench` 入口 + `run-agent.sh`）

平台不是通过 TUI / `ask` 调我们，而是每道题起一个独立进程、在临时工作目录里执行：

```bash
<Agent 可执行文件> --baseurl <模型地址> --key <临时凭据> prompt "<完整题面>"
```

`run-agent.sh` 就是给平台的可执行入口（已 `chmod +x`，内部 `exec node dist/main.js bench "$@"`）：

- 原样保留题面里的空格、引号、换行和附件链接；兼容旧写法 `--prompt <题面>`。
- 只用平台下发的 `--baseurl` / `--key`；`/models` 返回的模型里选第一个（不看本地 `.env` 的 `LLM_MODEL`）。
- 模型请求走非流式、未压缩 JSON（`Accept-Encoding: identity`）；Node 侧继承平台的 `HTTP_PROXY` / `HTTPS_PROXY` / `NODE_USE_ENV_PROXY` / `NODE_EXTRA_CA_CERTS`（`run-agent.sh` 在缺省时用 `SSL_CERT_FILE` 补一份）。
- 预检（题面只有 PNG 图片）也会**真实发一次 `/chat/completions`**，再快速返回，不走整套检索；正式题按「规划查询 → 多引擎搜索 → 抓正文 → 生成答案 → 有余量再审校」执行。
- 产物：当前目录写入 `answer.txt` 与 `trace.jsonl`（只含 `seq/turn/time/role/content` 五字段，`time` 为毫秒整数，最后一行 `assistant`）；stdout 只输出一组 `<hb_result>{answer,outputs,trace}</hb_result>`；日志只走 stderr。
- 所有输出/日志/轨迹都会把平台凭据、临时代理的用户名密码替换成 `***`（凭据只出现在 `Authorization` 请求头里）。

### 7.1 通用版设计：专业 Agent 流程与渐进式披露

本分支（`exam-general`）面向随机题目的通用联网问答评测：不包含针对具体题目/旧榜单的站点适配器或答案模板，只保留可复用的通用能力；历史实验代码保存在 git tag `baseline-v19` 中，不参与本分支的构建与运行。

单题执行遵循「由粗到细、按需展开」的渐进式披露（progressive disclosure）流程，把 180 秒预算优先花在信息增益最高的步骤：

1. **任务理解**：解析题面与图片线索（下载题面图片 → OCR + 通用视觉读图），区分显式格式约束与需要检索的事实要素。
2. **查询规划**：LLM 生成 4~8 条互补查询（实体拆解、精确短语、英文别名、`site:`/`filetype:pdf` 限定），并用规则兜底生成来源/平台定向查询；模型规划失败/超时时，规则兜底还会按句拆出多个检索面（长英文题每句取一组实词 + 引号短语精确检索），避免只剩题面开头一条查询。题面图片线索直接进入查询。
3. **多源检索与抓取重叠**：多引擎并发搜索 + URL 归一化 + 加权融合排序，只向后看标题/摘要，不立刻抓取全部页面。首条查询一有命中就先把头部候选交给抓取阶段开始抓正文，其余查询继续并行；抓取不再空等最慢的引擎或验证码重试，省下的时间留给作答/补检。
4. **选择性取证**：按来源多样性从排序结果中挑选候选，抓取正文/PDF；失败自动降级摘要，单页失败不阻塞整体。抓取器会识别「有具体路径却重定向回站点首页」和「HTTP 200 但标题是 404/页面不存在」的失效链接，直接判为失败并退回搜索摘要，避免把首页或错误页当成证据。题面涉及学术文献或期刊卷期目录时，额外查询 Crossref / OpenAlex 公开元数据接口（`src/bench/scholar.ts`），把结构化的标题、作者、卷期页码整理成带字段说明的目录材料；接口限流或失败时静默跳过，不影响其他证据。期刊目录优先走 OpenAlex，若超时或未覆盖某本期刊，再只为缺失的期刊调用 Crossref 补齐，避免拿到部分目录就结束。期刊文章目录属于结构化目录材料，在表格题的上下文里排在材料最前并优先占用篇幅（约 65% 预算）、整行按序保留，避免被普通网页挤掉或按词打分截掉后段条目。英文题面另外并行查询 DBpedia Lookup 公开接口（`src/bench/knowledge.ts`），只采纳与题面词面高度吻合的实体，生成「类型 + 简介」的简短实体知识卡作为补充材料（与检索阶段并行发起，接口超时或失败时跳过）。
5. **证据组织**：对材料做相关性打分与筛选，把检索直接命中的 PDF 作为一手材料优先保留；上下文按文档分配预算。
6. **渐进式上下文构建**（`src/bench/helpers.ts` 的 `buildContext` / `selectPassages`）：长文不做整篇截断，而是先按题面/查询词匹配段落与表格行，再为命中行补充相邻行（还原被拆成多行的表格数值），在有限上下文里只呈现与问题最相关的证据片段。
7. **作答**：系统提示只规定通用的答案组织与格式遵循原则（严格按题面格式、忠实于材料、单位换算、来源仅取材料中真实 URL），不注入任何具体题目知识。
8. **核验与修订**：证据不足时触发二轮补充检索；剩余时间充足时由审校模型对照同一证据集复核草稿并输出终稿。
9. **通用容错**：Node fetch 不稳定时，媒体/页面下载自动降级系统 `curl`；题面图片下载后按文件头校验是否为真实图片（PNG/JPEG/GIF/WEBP/BMP），过期链接返回的 XML/HTML 错误页会被直接判为无效并跳过视觉读图，不再浪费模型调用；所有检索/抓取/模型调用都有超时与降级路径，保证看门狗触发前写出 `answer.txt` 与 `trace.jsonl`。每次模型调用的耗时、`finish_reason` 与 token 用量都会记入日志与调试归档（`llmCalls`）；初稿快速失败（非超时）先用完整材料重试一次，超时则提高起草上限并退回短材料重试；若推理已耗尽输出预算（`finish=length` 且正文为空），只有剩余时间够一次完整生成时才重试，否则跳过（审校与表格补表同理，超时按完整窗口给），避免把大请求在生成中途掐断导致平台用量无法结算。

本机自测：

```bash
chmod +x run-agent.sh
./run-agent.sh --baseurl http://127.0.0.1:<端口>/v1 --key <测试key> prompt "用一句话说明 HTTP 404 是什么"
# 需要走代理时可加 HTTP_PROXY=http://user:pass@host:port NODE_USE_ENV_PROXY=1
```

交给平台：

```bash
cd ~ && harness-bench run --data-id final2024-bench@v1 --rerun -- /home/hadoop/cli-web-agent-ts/run-agent.sh
```

> 设备绑定的是机器指纹，不是目录：同一台虚拟机换文件夹不需要重新 `login` 或换机。

## 8. 已知边界

- 不做 dsh 的 Loader 热重载与 fiber 级并发调度：preset 在启动时加载，运行期切换只允许在会话首个 turn 之前（与 dsh 一致）；热替换通过 `registry.register` 返回的注销函数 + 代际机制在代码层支持。
- `web_fetch` 只读取公网页面（SSRF 防护会拒绝 localhost / 内网地址）；PDF 只提取文字层，扫描件会如实报错。
- 搜索引擎以 HTML/RSS 解析为主，页面改版或反爬（验证码）会返回可读错误并自动隔离，不影响其它引擎。
- 推理模型（如 `deepseek-v4-flash`）可能只返回 `reasoning_content` 或需要更大的 `max_tokens`；`reasoning` 与正文已分开处理，TUI 默认折叠。
