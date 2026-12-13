#!/bin/bash
set -euo pipefail
umask 077

# 独立数据库恢复演练脚本（默认恢复到临时库 apid_restore_check，不破坏生产库）
BACKUP_FILE="${1:?用法: ./restore.sh <backup.dump.enc> [target_db]}"
TARGET_DB="${2:-apid_restore_check}"
PASS_FILE="${BACKUP_PASSPHRASE_FILE:-/opt/apid/backup.pass}"
DEPLOY_DIR="$(cd "$(dirname "$0")/../deploy" && pwd)"

if [ ! -f "$BACKUP_FILE" ] || [ ! -f "$PASS_FILE" ]; then
  echo "备份文件或加密口令文件不存在。" >&2
  exit 1
fi

cd "$DEPLOY_DIR"
docker compose exec -T db psql -U "${POSTGRES_USER:-apid}" -d postgres -c "DROP DATABASE IF EXISTS \"$TARGET_DB\";"
docker compose exec -T db psql -U "${POSTGRES_USER:-apid}" -d postgres -c "CREATE DATABASE \"$TARGET_DB\";"

openssl enc -d -aes-256-cbc -pbkdf2 -pass "file:$PASS_FILE" -in "$BACKUP_FILE" \
  | docker compose exec -T db pg_restore -U "${POSTGRES_USER:-apid}" -d "$TARGET_DB" --no-owner --no-privileges

docker compose exec -T db psql -U "${POSTGRES_USER:-apid}" -d "$TARGET_DB" -c "SELECT version, applied_at FROM schema_migrations;"
echo "数据库恢复演练通过（目标库：$TARGET_DB）。"
