"""plugins/llm_openai.py —— 模型适配器插件。

.env 里的 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 就够用（agent2api 反代也是这个形状）。
想换协议：再写一个 plugin 提供 "llm" 服务，profile 里换一行。
"""
from __future__ import annotations

import config
from core.llm import OpenAICompatLLM


class LlmPlugin:
    name = "llm"
    defaults = {"base_url": "", "api_key": "", "model": "", "timeout": 120}

    def apply(self, ctx, cfg):
        base_url = cfg["base_url"] or config.LLM_BASE_URL
        api_key = cfg["api_key"] or config.LLM_API_KEY
        model = cfg["model"] or config.LLM_MODEL
        if not model:
            raise ValueError("没有模型：在 .env 里填 LLM_MODEL，或在 profile 的 llm 插件里写 model")

        ctx.provide("llm", OpenAICompatLLM(base_url, api_key, model, float(cfg["timeout"])))
        ctx.provide("model", model)
        ctx.emit("llm/ready", model, base_url)
