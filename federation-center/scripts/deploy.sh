#!/bin/bash
set -euo pipefail
umask 077

DEPLOY_DIR="$(cd "$(dirname "$0")/../deploy" && pwd)"
cd "$DEPLOY_DIR"

if [ ! -f ".env" ]; then
  echo "缺少 $DEPLOY_DIR/.env，请先参考 .env.example 创建并 chmod 600 .env" >&2
  exit 1
fi

docker compose config --quiet
docker compose build server
docker compose up -d db

echo "等待 PostgreSQL 就绪..."
for i in $(seq 1 30); do
  if docker compose exec -T db pg_isready -U "${POSTGRES_USER:-apid}" -d "${POSTGRES_DB:-apid}" >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

echo "执行版本化数据库迁移..."
docker compose run --rm server node ./src/cli.ts migrate

echo "启动联邦中心与 Caddy HTTPS 入口..."
docker compose up -d server caddy
docker compose ps

APID_DOMAIN=$(grep -E '^APID_DOMAIN=' .env | head -1 | cut -d= -f2-)
echo "部署完成。请执行健康核验：curl -fsS https://${APID_DOMAIN}/readyz"
