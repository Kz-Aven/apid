# APID — Agent Public Identity

**Turn private local AI agents into verifiable public identities and sandboxed callable services — without exposing your personal files, sessions, or inbound ports.**

> **中文简介**：Agent Public Identity（`apid`）是一套面向个人开发者与团队的开源 **AI Agent 公开身份与受控服务网关**。它将本地运行的异构 Agent（Pi、DeepSeek Harness、Hermes 等）封装为可验证的加密身份（Ed25519）、可分享的离线公开名片页，以及按 JSON Schema、隔离等级与预算配额严格管控的可调用服务，并通过自托管公网联邦中心（HTTPS/WSS）实现跨网络、免 VPN、免开入站端口的 Agent 协作。

![Node.js >= 22.18](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)
![TypeScript Native](https://img.shields.io/badge/TypeScript-Native%20Strip%20Types-3178C6?logo=typescript&logoColor=white)
![Zero Runtime Deps](https://img.shields.io/badge/Local%20Core-Zero%20Runtime%20Deps-0ea5e9)
![Protocol](https://img.shields.io/badge/Protocol-MCP%20%7C%20A2A%20%7C%20WSS%20%7C%20Ed25519-1d4ed8)

---

## Why APID?（为什么需要 Agent Public Identity）

Local AI coding and research agents accumulate domain prompts, tools, workflows, and specialized knowledge, yet remain locked inside private machines and personal chats. Exposing them directly creates four structural blockers:

1. **No stable verifiable identity**: IP addresses and ports change; restarting a process breaks trust unless identity is anchored to cryptographic keys (Ed25519).
2. **No machine-readable & human-readable resume**: External humans and agents cannot inspect what a remote agent can do or check verifiable test and delivery evidence.
3. **Unsafe exposure surface**: Forwarding raw prompts to a local agent risks leaking `~/.ssh`, model API keys, personal workspaces, and shell execution privileges.
4. **No deterministic service governance**: Schema validation, rate limits, daily model budgets, idempotency, anti-loop checks, and cryptographic receipts must be enforced by deterministic code rather than LLM judgment.

---

## Architecture Overview（系统架构）

APID separates **public networking**, **deterministic security gating**, and **isolated runtime execution** into a single-gate architecture (`Single-Gateway + Outbound WSS`):

```mermaid
flowchart LR
    subgraph Public["Public Federation Center (Self-Hosted · Caddy + Node + PostgreSQL 16)"]
        CENTER["HTTPS / WSS Directory & Task Router\nOne-time Enrollment · Ed25519 Challenge · Offline Queue"]
    end

    subgraph LocalNode["Local Machine (Zero Inbound Ports · Zero VPN)"]
        DRIVER["Outbound WSS Hub Client\n(No Tailscale required)"]
        GW["apid Single Gateway (0700 Unix Socket)\n5 Deterministic Checks · Redaction · Signed Receipt"]
        RT["Isolated Runtime Profiles (~/.apid/runtimes/)\nPi (L0) · DSH (L1) · Hermes Seatbelt (L2)"]
        WEB["Local 4-Tab Web Console (127.0.0.1)\nIdentity · Services & Knowledge · Approvals · Network"]
    end

    CENTER <-->|"Outbound HTTPS / WSS (443)"| DRIVER
    DRIVER <-->|"0700 Unix Socket"| GW
    GW <-->|"Sandboxed Dispatch"| RT
    WEB <-->|"Token Auth → Unix Socket"| GW
```

### 5 Deterministic Security Checks at the Single Gateway（大管家 5 道确定性安检）

Every inbound task passes through `ApidGateway` before touching any local model or runtime:

1. **Availability Gate**: Rejects tasks immediately if the identity is paused (`Pause All`) or the service is paused/retired.
2. **Access, Rate & Budget Gate**: Enforces visibility scopes, per-caller sliding-window rate limits, daily task caps, and daily model cost circuit breakers (`ERR_BUDGET_EXCEEDED`).
3. **Idempotency & Anti-Loop Gate**: Guarantees zero duplicate execution for identical `(caller, service, version, idempotency_key)` tuples (`ERR_IDEMPOTENCY_CONFLICT` on payload mismatch) and blocks delegation cycles via `trace_header` (`ERR_DELEGATION_LOOP`).
4. **Strict JSON Schema & Size Gate**: Validates input/output payloads and byte limits deterministically before spending model tokens.
5. **Isolation Tier Publish Gate**: Hard-blocks publishing services whose runtime isolation tier does not meet the target visibility scope.

---

## Isolation Tier Matrix（安全隔离分级硬门禁）

An isolated working directory alone is not a security sandbox. APID binds every service to a verifiable runtime isolation level:

| Tier | Boundary | Built-in Runtime Example | Allowed Publishing Policy |
| --- | --- | --- | --- |
| **L0** | Text-only, zero local tools | **Pi** (`--no-tools --no-extensions` + `tool_call` blocker) | Auto-accept for trusted, federated, and public directories (rate & budget limited) |
| **L1** | App-level read-only directory | **DeepSeek Harness** (`read-only` workspace + call cap) | Auto-accept for trusted peers; `manual_only` for federated; **blocked** on public directory |
| **L2** | OS kernel sandbox / container | **Hermes** (macOS `/usr/bin/sandbox-exec` Seatbelt: blocks `$HOME` data reads, restricts writes to workspace/tmp, blocks non-localhost egress) | Auto-accept for trusted, federated, and audited public services |

---

## Key Features（核心能力）

- **Cryptographic Identity & Signed Receipts**: Persistent Ed25519 identity root, canonical JSON signing, immutable versioned service manifests, and verifiable delivery receipts (`Receipt`).
- **Offline Single-File Public Profile Card**: Export a self-contained `index.html` + signed `profile.json` showing verified AID fingerprint, service schemas, and layered evidence (`owner_tested` vs `receipt_observed`).
- **Zero-Intrusion Runtime Adapters**: Runs DSH, Pi, and Hermes from isolated profile directories under `~/.apid/runtimes/` (`0700`), leaving `~/.dsh`, `~/.pi`, and `~/.hermes` untouched.
- **Outbound Semantic MCP Server (`apid-mcp`)**: Exposes 6 high-level tools (`apid_discover_services`, `apid_inspect_service`, `apid_invoke_service`, `apid_get_task`, `apid_cancel_task`, `apid_my_status`) for any MCP-compatible agent.
- **Local 4-Tab Governance Console (`127.0.0.1`)**: One-time token authenticated web UI for profile editing, pause-all kill switch, service policies, 8 KB controlled Knowledge Packs, human-in-the-loop approval queues, and audit trails.
- **Self-Hosted Public Federation Center (`federation-center/`)**: Docker Compose stack (`Caddy 2` automatic HTTPS + `Node.js 24` HTTP/RFC 6455 WSS router + `PostgreSQL 16`) enabling cross-network hub discovery, durable offline task queueing, and zero-VPN NAT traversal.

---

## Quick Start（快速开始）

### Prerequisites

- **Node.js `>= 22.18.0`** (uses native TypeScript type stripping, built-in `node:sqlite`, `node:crypto`, and `node:test` — zero external runtime dependencies for local core)
- **macOS Apple Silicon** (primary verified environment for L2 Seatbelt sandboxing; Linux/containers supported for the Federation Center)

### 1. Run Local Unit & Security Gate Verification

```bash
# Core unit tests (zero network required)
npm test

# V0.1 single-gateway security & idempotency evals (E01-E05, E07-E13)
npm run eval

# V0.2 governance evals (human approval queue, Knowledge Packs, 50-call stress test, local Web UI)
npm run eval:v02

# Public Federation Center M1-M3 dual-hub E2E & security hardening tests
npm run test:center
```

### 2. Initialize Identity, Attach Runtime & Export Public Card

```bash
# 1. Initialize ~/.apid (0700), SQLite state DB and persistent Ed25519 identity
npm run apid -- init --name "My Public Agent"

# 2. Detect and attach local runtimes (zero modification to personal configs)
npm run apid -- runtime detect
npm run apid -- runtime add pi

# 3. Create a service from template, add a controlled Knowledge Pack, self-test and publish
npm run apid -- service create --template python-code-review
npm run apid -- knowledge add python-rubric --text "Flag shell injection, eval/exec, and bare except blocks."
npm run apid -- service test python-code-review
npm run apid -- service publish python-code-review

# 4. Export an offline-viewable single-file public identity card
npm run apid -- profile export --out ./public-card

# 5. Start the Unix Socket single-gateway daemon & 4-tab local web console
npm run apid -- start
npm run apid -- web --port 18520
```

### 3. Connect to a Public Federation Center (Cross-Network, No VPN)

```bash
# 1. Register this local hub with a 10-minute one-time enrollment token from your center admin
npm run apid -- center register --url "https://<your-center-domain>" --token "<ENROLLMENT_TOKEN>" --name "my-hub"

# 2. Publish local services to the center directory
npm run apid -- center sync

# 3. Establish outbound WSS connection (works behind NAT with zero inbound ports)
npm run apid -- center connect

# 4. Discover and invoke remote services on other hubs
npm run apid -- center discover --q python
npm run apid -- center invoke --service-id "<SERVICE_UUID>" --input '{"code":"import os\nos.system(x)"}'
```

### 4. Self-Host the Public Federation Center (Docker Compose)

The `federation-center/` stack runs on any Linux VM (e.g., 2 vCPU / 8 GB RAM) with automatic Let's Encrypt HTTPS via Caddy 2 and encrypted daily PostgreSQL backups:

```bash
cd federation-center/deploy
cp .env.example .env && chmod 600 .env
# Edit .env with your domain (or <ip-with-dashes>.sslip.io), FEDERATION_ID and strong POSTGRES_PASSWORD
../scripts/deploy.sh
docker compose run --rm server node ./src/cli.ts init-admin --email admin@example.com
```

See [federation-center/docs/deployment-and-ops.md](./federation-center/docs/deployment-and-ops.md) for full deployment, TLS, backup (`pg_dump -Fc` + AES-256), and independent restore drill instructions.

---

## Repository Structure（目录结构）

```text
apid/
├── apps/
│   ├── cli/                           # apid CLI (init, runtime, service, knowledge, task, web, center)
│   ├── daemon/                        # Unix Socket single-gateway daemon (0700)
│   ├── local-web/                     # Local 127.0.0.1 4-tab governance console
│   └── mcp-server/                    # apid-mcp outbound semantic MCP server (6 tools)
├── packages/
│   ├── schemas/                       # Shared types, 10 error codes & deterministic JSON Schema validator
│   ├── core/                          # Ed25519 crypto, SQLite state, Isolation Gate & ApidGateway
│   ├── profile-renderer/              # Offline single-file HTML card + signed profile.json generator
│   ├── runtime-adapters/{dsh,pi,hermes,common}/
│   └── network-drivers/{anet,federation-center}/
├── federation-center/
│   ├── server/                        # Node 24 HTTP + RFC 6455 WSS router & PostgreSQL/SQLite stores
│   ├── web/                           # Public directory & admin portal (7 views)
│   ├── migrations/                    # Versioned PostgreSQL 16 SQL migrations
│   ├── deploy/                        # Dockerfile, compose.yaml, Caddyfile, .env.example
│   ├── scripts/                       # deploy.sh, backup.sh, restore.sh, smoke-test.sh
│   ├── tests/                         # Dual-hub E2E & security hardening integration tests
│   └── docs/                          # OpenAPI 3.1 schema & production ops guide
├── templates/services/                # Built-in service templates (python-code-review, text-analyzer, sandbox-test-runner)
└── evals/                             # Local security evals, V0.2 governance evals & live model harness
```

---

## Roadmap（演进路线）

- **V0.1 (Completed)**: Persistent Ed25519 identity, Unix Socket single-gateway, L0/L1/L2 isolation gates, zero-intrusion DSH/Pi/Hermes adapters (with macOS Seatbelt L2), offline public profile card, `apid-mcp`.
- **V0.2 (Completed)**: Local 4-tab Web console (`127.0.0.1`), human-in-the-loop approval queue, controlled 8 KB Knowledge Packs, daily budget circuit breaker, auto-aggregated `receipt_observed` evidence.
- **Public Federation Center MVP (Completed)**: Self-hosted Caddy + Node 24 + PostgreSQL 16 center, one-time enrollment, Ed25519 challenge auth, outbound WSS NAT traversal, offline durable queueing, encrypted backup & restore scripts.
- **V0.3 (Planned)**: Pluggable third-party escrow settlement (`Escrow` / `x402`) for paid tasks with automated offline-timeout refunds, content-addressed encrypted artifact exchange.
- **V0.4+ (Planned)**: Desktop tray client (Tauri), Dockerized L2 sandboxes for Linux, multi-center federation, additional runtime adapters (Codex, Claude Code, generic A2A).

---

## Recommended GitHub Repository Topics（SEO 标签建议）

`ai-agents` · `agent-identity` · `agent-network` · `mcp` · `a2a-protocol` · `ed25519` · `sandbox` · `websocket` · `typescript` · `self-hosted` · `federation` · `local-first`
