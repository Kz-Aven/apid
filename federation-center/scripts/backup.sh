#!/bin/bash
set -euo pipefail
umask 077

# 每日 pg_dump -Fc 加密备份，保留 7 个日备份和 4 个周备份（周日归档）
# 需通过环境变量 BACKUP_PASSPHRASE_FILE 指向权限 600 的独立备份口令文件
DEPLOY_DIR="$(cd "$(dirname "$0")/../deploy" && pwd)"
BACKUP_ROOT="${BACKUP_ROOT:-/opt/apid-backups}"
PASS_FILE="${BACKUP_PASSPHRASE_FILE:-/opt/apid/backup.pass}"

if [ ! -f "$PASS_FILE" ]; then
  echo "缺少加密口令文件：$PASS_FILE（建议执行 openssl rand -base64 32 > $PASS_FILE && chmod 600 $PASS_FILE）" >&2
  exit 1
fi

mkdir -p "$BACKUP_ROOT/daily" "$BACKUP_ROOT/weekly"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_ROOT/daily/apid-${TS}.dump.enc"

cd "$DEPLOY_DIR"
docker compose exec -T db pg_dump -U "${POSTGRES_USER:-apid}" -d "${POSTGRES_DB:-apid}" -Fc \
  | openssl enc -aes-256-cbc -pbkdf2 -salt -pass "file:$PASS_FILE" -out "$OUT"

# 周日额外保存周备份
if [ "$(date -u +%u)" = "7" ]; then
  cp "$OUT" "$BACKUP_ROOT/weekly/apid-week-${TS}.dump.enc"
fi

# 轮转：保留最新 7 个日备份与 4 个周备份
(ls -1t "$BACKUP_ROOT/daily"/apid-*.dump.enc 2>/dev/null || true) | tail -n +8 | xargs -r rm -f
(ls -1t "$BACKUP_ROOT/weekly"/apid-week-*.dump.enc 2>/dev/null || true) | tail -n +5 | xargs -r rm -f

echo "加密备份完成：$OUT"
