#!/bin/sh
# Cloudflare Workers 部署脚本
# 项目：tg-proxy-list
# 线上地址：https://xxyss.eu.cc/?sharecode=GEE5FAVKKZ
#
# 用法（凭证从环境变量读取，不写入仓库）：
#   export CLOUDFLARE_API_KEY='<你的 Global API Key>'
#   export CLOUDFLARE_EMAIL='<你的 CF 邮箱>'
#   export CLOUDFLARE_ACCOUNT_ID='<你的 Account ID>'
#   sh deploy-cf.sh
#
# 说明：专用 API Token 缺 Workers Scripts Edit 权限，部署必须用 Global API Key。
#       凭证获取与配置详见 DEPLOY_CLOUDFLARE.md。
set -e

: "${CLOUDFLARE_API_KEY:?缺少 CLOUDFLARE_API_KEY}"
: "${CLOUDFLARE_EMAIL:?缺少 CLOUDFLARE_EMAIL}"
: "${CLOUDFLARE_ACCOUNT_ID:?缺少 CLOUDFLARE_ACCOUNT_ID}"
unset CLOUDFLARE_API_TOKEN

export NODE_OPTIONS="--dns-result-order=ipv4first"
cd "$(dirname "$0")"

KV_ID=$(grep -A2 '\[\[kv_namespaces\]\]' wrangler.toml | grep 'id =' | head -1 | sed 's/.*"\(.*\)".*/\1/')
echo "KV namespace: $KV_ID"
echo "部署目标: https://xxyss.eu.cc/"

# wrangler 偶发 502（CF 边缘抖动），自动重试
for i in 1 2 3 4 5; do
  echo "=== deploy 尝试 $i ==="
  R=$(timeout 150 npx wrangler deploy 2>&1)
  echo "$R" | tail -12
  if echo "$R" | grep -qiE 'Deployed tg-proxy-list|https://tg-proxy-list'; then
    echo "DEPLOY_OK"
    exit 0
  fi
  sleep 3
done
echo "部署失败，请检查网络或凭证"
exit 1
