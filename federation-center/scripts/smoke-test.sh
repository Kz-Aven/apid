#!/bin/bash
set -euo pipefail

BASE_URL="${1:?用法: ./smoke-test.sh https://<your-domain>}"
BASE_URL="${BASE_URL%/}"

echo "1) 检查 /healthz"
curl -fsS "$BASE_URL/healthz" && echo ""

echo "2) 检查 /readyz"
curl -fsS "$BASE_URL/readyz" && echo ""

echo "3) 检查 /v1/public/summary"
curl -fsS "$BASE_URL/v1/public/summary" && echo ""

echo "4) 检查 /v1/agents 公开目录"
curl -fsS "$BASE_URL/v1/agents" && echo ""

echo "5) 检查 /openapi.json"
curl -fsS "$BASE_URL/openapi.json" | head -c 200 && echo ""

echo "全部公网基础冒烟检查通过。"
