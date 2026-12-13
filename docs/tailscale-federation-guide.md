# 双机跨网段互联指南：双私有 ANetHub 联邦 + Tailscale 组网

本指南用于完成 **v0.3 规范第 10 节与验收项 E06**：在无需公网服务器、无需暴露任何公网端口的前提下，让位于不同网段或 NAT 后的两台电脑通过 **Tailscale + 双私有 ANetHub 联邦**完成跨机 Agent 服务发现与真实调用。

---

## 1. 整体架构

- **电脑 A** 运行本机私有 ANetHub（`127.0.0.1:18410`）与 `apid` 守护进程，通过 `tailscale serve` 获得有效私有 HTTPS 地址 `https://mac-a.<tailnet>.ts.net`。
- **电脑 B** 运行本机私有 ANetHub（`127.0.0.1:18410`）与 `apid` 守护进程，通过 `tailscale serve` 获得 `https://mac-b.<tailnet>.ts.net`。
- 两端分别在各自 `federation.json` 中互加对方的 **Hub AID** 与 **Tailscale HTTPS 地址**，按两段式白名单（先 `discovery`，再 `delivery`）放行。

---

## 2. 操作步骤（两台电脑对称执行）

### 第 1 步：初始化本机身份与服务

```bash
# 在本仓库根目录执行
node ./apps/cli/src/index.ts init --name "Mac-A Agent"
node ./apps/cli/src/index.ts runtime detect
node ./apps/cli/src/index.ts runtime add pi
node ./apps/cli/src/index.ts service create --template python-code-review
node ./apps/cli/src/index.ts service test python-code-review
node ./apps/cli/src/index.ts service publish python-code-review
node ./apps/cli/src/index.ts start
```

### 第 2 步：在 Tailscale 上开启私有 HTTPS 转发

确认两台电脑已登录同一个 Tailnet（或已通过 Tailscale Node Sharing 共享设备），并在 Tailscale 管理后台开启 MagicDNS 与 HTTPS Certificates，然后在本机执行：

```bash
tailscale serve --bg 18410
tailscale serve status
```

记录输出中的私有 HTTPS 地址（形如 `https://mac-a.<tailnet>.ts.net`）。

### 第 3 步：查看并交换本机 Hub AID 与地址

```bash
node ./apps/cli/src/index.ts federation info
# 查询本机私有 ANetHub 的 Hub AID：
curl -s http://127.0.0.1:18410/hub/identity
```

将两台电脑各自的 `Hub AID` 与 `Tailscale HTTPS URL` 互相抄给对方。

### 第 4 步：两段式联邦放行

1. **先开启跨机发现（`discovery`）**：

```bash
# 在电脑 A 上添加电脑 B（电脑 B 对称添加电脑 A）
node ./apps/cli/src/index.ts federation add-peer \
  --hub-aid "<电脑B的Hub_AID>" \
  --url "https://mac-b.<tailnet>.ts.net" \
  --mode discovery \
  --label "mac-b"
```

重启两端私有 ANetHub，执行 `node ./apps/cli/src/index.ts federation check` 并使用 `anet find --json` 确认已能跨机查到对方的签名能力卡（`verification: VERIFIED`）。

2. **发现通过后，升级开启跨机任务转发（`delivery`）**：

```bash
node ./apps/cli/src/index.ts federation allow-delivery --hub-aid "<电脑B的Hub_AID>"
```

### 第 5 步：完成 E06 跨机实测验收

在电脑 A 的 Pi / DSH / Hermes 会话中通过 `apid-mcp` 搜索并调用电脑 B 发布的 `python-code-review` 服务，核对两端 `~/.apid/state.db` 中的 `tasks` 与 `receipts` 表：`task_id`、双方 `AID`、`output_digest` 与 Ed25519 签名回执完全一致即通过 E06。
