import json
import sys
import difflib

from openai import OpenAI

import config
from tools.web_search import search, format_results
from tools.web_fetch import fetch

client = OpenAI(base_url=config.LLM_BASE_URL, api_key=config.LLM_API_KEY)

TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "web_search",
            "description": "多引擎联网搜索并融合结果，用于回答需要最新信息的问题。",
            "parameters": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "搜索关键词"},
                    "top_k": {"type": "integer", "description": "返回条数，默认 8"},
                },
                "required": ["query"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "web_fetch",
            "description": "抓取指定 URL 的网页正文，需要细读某条结果时使用。",
            "parameters": {
                "type": "object",
                "properties": {
                    "url": {"type": "string", "description": "完整 URL"},
                    "max_chars": {"type": "integer", "description": "最多字符数，默认 8000"},
                },
                "required": ["url"],
            },
        },
    },
]

SYSTEM = (
    "你是一个带联网能力的命令行助手。规则：\n"
    "1. 每次回答中 web_search 最多调用 2 次，web_fetch 最多调用 2 次。\n"
    "2. 网络流行语、常识、定义类问题，优先用已有知识回答，不必搜索。\n"
    "3. 搜索后无论结果是否满意，都必须基于现有信息给出最终答案，不要反复换关键词重试。\n"
    "4. 回答简洁，注明来源 URL。"
)


def run_tool(name, args, seen=None):
    if seen is None:
        seen = set()
    if name == "web_search":
        query = args.get("query", "")
        key = "".join(query.lower().split())
        for prev in seen:
            if difflib.SequenceMatcher(None, key, prev).ratio() > 0.7:
                return f"与之前搜索的「{prev}」高度相似，结果见上文，请勿重复搜索。"
        seen.add(key)
        results = search(query, top_k=min(args.get("top_k", 8), 5))
        return format_results(results, query)
    if name == "web_fetch":
        return fetch(args.get("url", ""), max_chars=args.get("max_chars", 8000))
    return f"未知工具: {name}"


def msg_to_dict(msg):
    d = {"role": msg.role, "content": msg.content}
    if getattr(msg, "tool_calls", None):
        d["tool_calls"] = [
            {
                "id": tc.id,
                "type": "function",
                "function": {
                    "name": tc.function.name,
                    "arguments": tc.function.arguments,
                },
            }
            for tc in msg.tool_calls
        ]
    return d


def chat(user_text, history):
    user_msg = {"role": "user", "content": user_text}
    messages = [{"role": "system", "content": SYSTEM}] + history + [user_msg]
    new_turns = [user_msg]
    seen_queries = set()
    tool_count = 0
    MAX_TOOLS = 8

    for round_idx in range(8):
        if round_idx == 6:
            messages.append({
                "role": "user",
                "content": "请立即给出最终答案，不要再调用任何工具。",
            })
        resp = client.chat.completions.create(
            model=config.LLM_MODEL,
            messages=messages,
            tools=TOOLS,
            tool_choice="auto",
        )
        msg = resp.choices[0].message
        d = msg_to_dict(msg)
        messages.append(d)
        new_turns.append(d)

        if not msg.tool_calls:
            return (msg.content or ""), history + new_turns

        for tc in msg.tool_calls:
            args = json.loads(tc.function.arguments)
            print(f"  [工具] {tc.function.name}({args})", file=sys.stderr)
            if tool_count >= MAX_TOOLS:
                result = "已达到工具调用上限，请直接基于已有信息回答。"
            else:
                tool_count += 1
                result = run_tool(tc.function.name, args, seen_queries)
            tool_msg = {
                "role": "tool",
                "tool_call_id": tc.id,
                "content": result,
            }
            messages.append(tool_msg)
            new_turns.append(tool_msg)

    return "（回答失败，请重试）", history + new_turns


def main():
    if not config.LLM_MODEL:
        print("!! 请先在 .env 里填 LLM_MODEL")
        sys.exit(1)

    print("CLI Web Agent — /help 帮助，/clear 清空，/quit 退出")
    history = []
    while True:
        try:
            user = input("\n你> ").strip()
        except (EOFError, KeyboardInterrupt):
            print("\n再见")
            break
        if not user:
            continue
        if user == "/quit":
            break
        if user == "/clear":
            history = []
            print("  已清空对话历史")
            continue
        if user == "/help":
            print("  /help 帮助  /clear 清空历史  /quit 退出")
            continue
        try:
            answer, history = chat(user, history)
            print(f"\n助手> {answer}")
        except Exception as e:
            print(f"  [错误] {type(e).__name__}: {e}")


if __name__ == "__&#8203;main__":
    main()
