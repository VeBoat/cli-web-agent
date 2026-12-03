"""plugins/persona.py —— 人设与行为规则（提示词片段 + 运行时事实）。

dsh 里提示词是按片段组装的：每个能力插件自己贡献一段。这里演示两段：
  identity + rules 由插件注册进 ctx.systemPrompt；
  「当前时间」「还剩几步」这类运行时事实挂 agent/pre-step，每步现算，写死在字符串里会过期。
"""
from __future__ import annotations

import time

IDENTITY = "你是一个带联网能力的命令行 Agent，运行在用户的终端里。"

RULES = """工作方式：
1. 先判断要不要联网。常识、定义、翻译、写代码、算数，直接用你已有的知识回答。
2. 实时信息（新闻、价格、赛况、版本号、今天发生的事）、网络梗/热点/人物出处、"这是谁"，先调 web_search。
3. 搜索摘要不够作答时，挑最相关的 1~3 条用 web_fetch 读正文；长文用 offset 继续读，别一次读完。
4. 工具被策略拒绝（重复搜索、额度用完）时，直接用已有信息作答，不要换个说法硬再试一次。
5. 引用外部信息要给 URL，且必须是你真的抓到过的。抓取失败就写「没抓到正文」，不要拿标题猜内容。
6. 任何数字（播放量、销量、价格、人数、时间）只有在抓到的正文里出现过才能写，否则一个都不要写。
7. 终端不渲染 markdown：不要用 **加粗**、## 标题、| 表格，用「」和换行分段。
8. 中文回答，先给结论再给依据，不复述搜索过程，不输出 JSON。

收敛纪律（比多搜几次更重要）：
9. 同一个问题最多搜 2 轮、最多细读 3 个页面。拼不出来就写，明确说"公开资料里只有零散片段"。
10. 正文只有几十个字、或者全是导航/登录提示/接口报错，说明这个站抓不到。立刻换来源，同一个站不要试第 3 次。
11. 核心信息已经拿到就停笔。宁可答得粗一点，也不要空手交卷；也不要把同一个搜索换个说法重发。"""


class PersonaPlugin:
    name = "persona"
    inject = ("systemPrompt",)
    defaults = {"identity": IDENTITY, "rules": RULES, "extra": ""}

    def apply(self, ctx, cfg):
        prompt = ctx.systemPrompt
        ctx.scope.effect(prompt.section("identity", cfg["identity"], order=10))
        ctx.scope.effect(prompt.section("rules", cfg["rules"], order=20))
        if cfg["extra"]:
            ctx.scope.effect(prompt.section("extra", cfg["extra"], order=90))

        def facts(payload, nxt):
            stamp = time.strftime("%Y-%m-%d %H:%M (%a)")
            used = payload["step"] + 1
            total = payload.get("max_steps") or 8
            left = total - used
            payload["system"] += (f"\n\n运行时事实：当前时间 {stamp}；"
                                  f"这是第 {used}/{total} 步。")
            if left <= 0:
                payload["system"] += ("\n这是最后一步：禁止再调用任何工具，"
                                      "用已经拿到的材料直接写出答案。")
            elif left <= 3:
                payload["system"] += (f"\n只剩 {left} 步：开始收敛。不要再开辟新的检索线，"
                                      f"用现有材料组织答案，没查到的部分直说没查到。")
            return nxt(payload)

        ctx.on("agent/pre-step", facts, prepend=True)
