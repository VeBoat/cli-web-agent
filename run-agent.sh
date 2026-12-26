#!/usr/bin/env bash
# harness-bench 入口脚本。
# 平台调用：<本脚本> --baseurl <模型地址> --key <临时凭据> prompt "<完整题面>"
# 注意：
#   1) 不要 cd，平台要求 answer.txt / trace.jsonl 写在“当前工作目录”（启动目录）；
#   2) 不改动平台注入的 HTTP_PROXY / HTTPS_PROXY / SSL_CERT_FILE，只做必要的补全，
#      让 Node 的 fetch 走临时代理并信任临时 CA；
#   3) 凭据只从参数传入，不打印、不写进任何输出文件。
# 首次使用请加执行权限：chmod +x run-agent.sh
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ ! -f "$DIR/dist/main.js" ]; then
  if [ -d "$DIR/node_modules" ] && command -v npm >/dev/null 2>&1; then
    echo "[run-agent] 未找到 dist/main.js，尝试 npm run build …" >&2
    (cd "$DIR" && npm run build >&2) || true
  fi
  if [ ! -f "$DIR/dist/main.js" ]; then
    echo "[run-agent] 找不到 dist/main.js，请先在 $DIR 运行 npm ci && npm run build" >&2
    exit 1
  fi
fi

# 临时 CA：Node 只认 NODE_EXTRA_CA_CERTS；平台通常已设置，这里对其它常见变量做兜底补齐
if [ -z "${NODE_EXTRA_CA_CERTS:-}" ]; then
  for ca_var in SSL_CERT_FILE CURL_CA_BUNDLE REQUESTS_CA_BUNDLE; do
    ca_val="${!ca_var:-}"
    if [ -n "$ca_val" ] && [ -f "$ca_val" ]; then
      export NODE_EXTRA_CA_CERTS="$ca_val"
      break
    fi
  done
fi
# 代理：Node 22 的 fetch 需要 NODE_USE_ENV_PROXY=1 才会读取 HTTP_PROXY / HTTPS_PROXY
if [ -z "${NODE_USE_ENV_PROXY:-}" ] && [ -n "${HTTPS_PROXY:-}${https_proxy:-}${HTTP_PROXY:-}${http_proxy:-}" ]; then
  export NODE_USE_ENV_PROXY=1
fi

exec node "$DIR/dist/main.js" bench "$@"
