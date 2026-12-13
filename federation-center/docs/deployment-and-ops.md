# APID 公网联邦中心部署与运维指南

> 适用版本：`federation-center v1.0.0` ｜ 推荐实例：Google Cloud `e2-standard-2`（Ubuntu 24.04 LTS x86_64，50 GB `pd-balanced`，`us-central1-a`）

---

## 1. 零买域名实现可信 HTTPS（`sslip.io` 方案）

APID 联邦中心强制要求所有 Hub 使用经证书校验的 HTTPS/WSS 连接。如暂未购买独立域名，拿到 GCP 静态公网 IPv4（例如 `34.123.45.67`）后，直接将 `APID_DOMAIN` 设为：

```text
34-123-45-67.sslip.io
```

`sslip.io` 会自动将 `34-123-45-67.sslip.io` 解析到 `34.123.45.67`，无需配置任何 DNS 记录，Caddy 2 会自动向 Let's Encrypt 签发受全球信任的正式 TLS 证书。未来购买独立域名后，只需把 A 记录指向该静态 IP 并更新 `.env` 中的 `APID_DOMAIN` 与 `APID_BASE_URL` 即可平滑切换。

---

## 2. GCP VM 首次初始化（通过 IAP SSH 登录）

```bash
# 1. 核验 VM 规格
free -h && nproc && df -h && cat /etc/os-release

# 2. 按 Docker 官方 Ubuntu 指南安装 Docker Engine 与 Compose 插件
# 参考 https://docs.docker.com/engine/install/ubuntu/
sudo apt-get update
sudo apt-get install -y ca-certificates curl openssl
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
sudo usermod -aG docker "$USER"
# 重新登录终端使 docker 组生效
```

---

## 3. 部署 `/opt/apid`

```bash
sudo mkdir -p /opt/apid /opt/apid-backups
sudo chown -R "$USER":"$USER" /opt/apid /opt/apid-backups
# 使用私有仓库只读 Deploy Key 克隆代码到 /opt/apid/repo
cd /opt/apid/repo/federation-center/deploy

cp .env.example .env
chmod 600 .env

# 生成强随机密码与稳定 FEDERATION_ID（请手工写入 .env，禁止入库）
echo "FEDERATION_ID=$(uuidgen)"
echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)"
# 编辑 .env 填入 APID_DOMAIN、APID_BASE_URL、FEDERATION_ID、POSTGRES_PASSWORD 与 DATABASE_URL
nano .env

# 运行版本化部署脚本（自动校验 compose、启动 DB、执行 SQL 迁移、启动 server 与 Caddy）
../scripts/deploy.sh

# 一次性初始化管理员账号（无默认密码，交互输入至少 10 位强密码）
docker compose run --rm server node ./src/cli.ts init-admin --email admin@example.com

# 公网冒烟测试
../scripts/smoke-test.sh "https://<APID_DOMAIN>"
```

---

## 4. 每日加密备份与恢复演练

```bash
# 1. 在服务器生成独立备份加密口令（并将口令离线备份到安全位置）
openssl rand -base64 32 > /opt/apid/backup.pass
chmod 600 /opt/apid/backup.pass

# 2. 手动执行一次加密备份并配置每日凌晨 03:15 UTC cron
/opt/apid/repo/federation-center/scripts/backup.sh
(crontab -l 2>/dev/null; echo "15 3 * * * /opt/apid/repo/federation-center/scripts/backup.sh >> /opt/apid-backups/backup.log 2>&1") | crontab -

# 3. 每月至少执行一次独立库恢复演练（不影响生产库 apid）
/opt/apid/repo/federation-center/scripts/restore.sh "$(ls -1t /opt/apid-backups/daily/*.dump.enc | head -1)" apid_restore_check
```

---

## 5. 日常升级、回滚与试用期迁移

- **禁止操作**：日常运维严禁执行 `docker compose down -v`（会删除 `pg_data` 与 `caddy_data` 卷）。
- **升级前**：先跑 `backup.sh` 并记录当前 `git rev-parse HEAD`；若新版本迁移异常，切回旧 commit，用 `restore.sh` 恢复升级前备份再重启 `server`。
- **90 天试用期满前 14 天迁移清单**：
  1. 保留原 `FEDERATION_ID`、`APID_DOMAIN` 与所有已注册 Hub 的 Ed25519 公钥（数据在 PostgreSQL 备份中）；
  2. 停止接收新任务，等待待投递队列排空；
  3. 执行 `backup.sh`，将加密备份与 `backup.pass` 复制到新主机；
  4. 新主机部署完成后恢复数据库并切换域名/IP，各 Hub 节点将自动重连无需重新注册。
