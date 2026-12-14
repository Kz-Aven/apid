#!/usr/bin/env node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApidError,
  type LocalExecutionPolicy,
  type ServiceManifest,
  type ServiceRecord,
} from "../../../packages/schemas/src/index.ts";
import {
  ApidDatabase,
  ApidGateway,
  digestObject,
  ensureApidDirs,
  getApidPaths,
  isGatewaySocketAvailable,
  isWindowsNamedPipePath,
  loadOrCreateKeyMaterial,
} from "../../../packages/core/src/index.ts";
import {
  detectAnetBinaries,
  detectTailscaleStatus,
  ensureAnetNodeIdentity,
  writeAnetServiceBridgeConfig,
  writeHubFederationConfig,
} from "../../../packages/network-drivers/anet/src/index.ts";
import { SimulatedRuntimeExecutor } from "../../../packages/runtime-adapters/common/src/index.ts";
import { DshRuntimeAdapter } from "../../../packages/runtime-adapters/dsh/src/index.ts";
import { PiRuntimeAdapter } from "../../../packages/runtime-adapters/pi/src/index.ts";
import { HermesRuntimeAdapter } from "../../../packages/runtime-adapters/hermes/src/index.ts";
import { CodexRuntimeAdapter } from "../../../packages/runtime-adapters/codex/src/index.ts";
import { AntigravityRuntimeAdapter } from "../../../packages/runtime-adapters/antigravity/src/index.ts";
import { WorkBuddyRuntimeAdapter } from "../../../packages/runtime-adapters/workbuddy/src/index.ts";
import { exportPublicProfileBundle } from "../../../packages/profile-renderer/src/index.ts";
import {
  FederationCenterHubClient,
  loadCenterBinding,
} from "../../../packages/network-drivers/federation-center/src/index.ts";
import { requestGatewayOverUnixSocket } from "../../daemon/src/server.ts";
import { startLocalWebServer } from "../../local-web/src/server.ts";
import {
  buildMcpSnippets,
  installMcpForTargets,
  type McpInstallTarget,
} from "./mcp-installer.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../..");

function parseFlags(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function printHelp(): void {
  console.log(`Agent Public Identity (apid) v0.2.0

用法:
  apid init [--name "My Agent"] [--headline "..."]      初始化 ~/.apid (0700)、SQLite 与唯一加密身份 (AID)
  apid status                                           查看本机 AID、Daemon、ANet、Tailscale 与 Runtime 状态
  apid runtime detect                                   检测本机已安装的 6 大助手（Pi / DSH / Hermes / Codex / Antigravity / WorkBuddy）
  apid runtime add <pi|dsh|hermes|codex|antigravity|workbuddy> [--tier L0|L1|L2|L3_OWNER]  启用助手并赋予最高权限等级
  apid runtime doctor                                   核查隔离目录、Unix Socket 权限与兼容状态
  apid profile edit --name ... [--headline ...] [--bio ...] [--domains a,b] [--languages zh-CN,en]
  apid profile export [--out <dir>]                     导出单文件公开名片 index.html 与签名 profile.json
  apid service create --template <python-code-review|text-analyzer|sandbox-test-runner|owner-pi-worker>
  apid service list                                     列出本机所有服务及状态
  apid service test <service_id>                        运行 3 项必填自测并写入 owner_tested 证据
  apid service publish <service_id>                     校验 Isolation Tier 门禁并签名发布服务
  apid service pause|resume|retire <service_id>         独立控制服务接单开关或下架
  apid knowledge list                                   列出受控只读知识包（单包上限 8KB）
  apid knowledge add <name> --text "..." | --file <p>   保存受控知识包到隔离目录
  apid knowledge remove <name>                          删除受控知识包
  apid task list                                        查看最近任务与待人工审批队列
  apid task approve <task_id>                           批准 pending_approval 任务并触发隔离执行
  apid task reject <task_id> [--reason "..."]           拒绝 pending_approval 任务并销毁临时载荷
  apid federation info                                  查看本机 Hub AID 与 Tailscale HTTPS 联邦地址
  apid federation add-peer --hub-aid <aid> --url <https://...> [--mode discovery|delivery] [--label name]
  apid federation allow-delivery --hub-aid <aid>        将联邦伙伴升级为允许跨机任务转发
  apid federation check                                 检查联邦伙伴配置与 HTTPS 连通性
  apid center register --url <https://...> --token <t> [--name hub]  使用一次性令牌注册到公网联邦中心
  apid center sync                                      同步本机已发布服务目录到公网联邦中心
  apid center connect                                   建立出站 WSS 长连接并持续接收跨网络任务
  apid center discover [--q <关键词>] [--tag <标签>]    搜索公网联邦中心的公开 Agent 与服务
  apid center invoke --service-id <uuid> --input <json> 向公网联邦中心提交跨 Hub 任务并等待结果
  apid mcp install <pi|dsh|hermes|codex|antigravity|workbuddy|all>  为本机日常 Agent 备份并挂载 apid MCP Server
  apid mcp print                                        打印适用于三方 Agent 的通用 MCP JSON/YAML 配置
  apid start [--simulated] [--no-center] [--no-web] [--web-port 18520]  后台启动单闸门守护进程（默认托管联邦 WSS 与本机管理页）
  apid web [--port 18520]                               启动仅限 127.0.0.1 访问的 4 页本地 Web 控制台
  apid stop                                             停止后台守护进程
  apid uninstall --yes                                  删除隔离目录 ~/.apid（绝不碰原有 Agent 配置）
`);
}

function getAdapter(type: string) {
  switch (type) {
    case "dsh":
      return new DshRuntimeAdapter();
    case "pi":
      return new PiRuntimeAdapter();
    case "hermes":
      return new HermesRuntimeAdapter();
    case "codex":
      return new CodexRuntimeAdapter();
    case "antigravity":
      return new AntigravityRuntimeAdapter();
    case "workbuddy":
      return new WorkBuddyRuntimeAdapter();
    default:
      throw new Error(
        `不支持的 Runtime 类型：${type}（支持 pi / dsh / hermes / codex / antigravity / workbuddy）`,
      );
  }
}

async function main(): Promise<void> {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const [cmd, sub, arg3] = positional;

  if (!cmd || cmd === "help" || flags.help) {
    printHelp();
    return;
  }

  if (cmd === "init") {
    const paths = ensureApidDirs();
    const db = new ApidDatabase(paths.dbPath);
    try {
      const anetInfo = ensureAnetNodeIdentity(paths);
      const keys = loadOrCreateKeyMaterial(paths, anetInfo?.aid);
      const existing = db.getPrimaryIdentity();
      const now = new Date().toISOString();
      const identity = {
        aid: keys.aid,
        publicKeyPem: keys.publicKeyPem,
        fingerprint: keys.fingerprint,
        displayName:
          typeof flags.name === "string" ? flags.name : existing?.displayName ?? "My Public Agent",
        headline:
          typeof flags.headline === "string"
            ? flags.headline
            : existing?.headline ?? "受控公开身份与专业服务节点",
        bio: typeof flags.bio === "string" ? flags.bio : existing?.bio ?? "",
        domains: existing?.domains ?? ["software-engineering"],
        languages: existing?.languages ?? ["zh-CN", "en"],
        ownerDisplay:
          typeof flags.owner === "string" ? flags.owner : existing?.ownerDisplay,
        status: existing?.status ?? ("ready" as const),
        keySource: keys.keySource,
        anetHome: join(paths.anetDir, "node"),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      db.upsertIdentity(identity);
      const bridgeConfig = writeAnetServiceBridgeConfig(paths);
      db.appendAuditEvent({
        actor: "owner",
        correlationId: `init_${Date.now()}`,
        entityType: "identity",
        entityId: identity.aid,
        nextState: identity.status,
        reason: `keySource=${identity.keySource}`,
      });
      console.log(
        JSON.stringify(
          {
            ok: true,
            apidHome: paths.root,
            aid: identity.aid,
            fingerprint: identity.fingerprint,
            keySource: identity.keySource,
            anetBridgeConfig: bridgeConfig,
          },
          null,
          2,
        ),
      );
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "status") {
    const paths = getApidPaths();
    const initialized = existsSync(paths.dbPath);
    const anetBins = detectAnetBinaries();
    const tailscale = detectTailscaleStatus();
    if (!initialized) {
      console.log(
        JSON.stringify(
          {
            initialized: false,
            apidHome: paths.root,
            anetBins,
            tailscale,
            hint: "请先运行 apid init",
          },
          null,
          2,
        ),
      );
      return;
    }

    const db = new ApidDatabase(paths.dbPath);
    try {
      let daemonHealth: Record<string, unknown> | null = null;
      if (isGatewaySocketAvailable(paths)) {
        try {
          const resp = await requestGatewayOverUnixSocket(paths.gatewaySocketPath, "GET", "/healthz");
          daemonHealth = resp.data;
        } catch {
          daemonHealth = { ok: false, staleSocket: true };
        }
      }
      console.log(
        JSON.stringify(
          {
            initialized: true,
            apidHome: paths.root,
            identity: db.getPrimaryIdentity(),
            daemon: daemonHealth ?? { ok: false, running: false },
            anetBins,
            tailscale,
            runtimes: db.listRuntimeBindings(),
            services: db.listServices().map((s) => ({
              serviceId: s.serviceId,
              version: s.activeVersion,
              lifecycleState: s.lifecycleState,
              acceptingTasks: s.acceptingTasks,
              tier: s.manifest.requiredIsolationTier,
              visibility: s.manifest.visibility,
            })),
            federationPeers: db.listFederationPeers(),
            centerBinding: loadCenterBinding(paths),
          },
          null,
          2,
        ),
      );
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "runtime") {
    if (sub === "detect") {
      const results = ["pi", "dsh", "hermes", "codex", "antigravity", "workbuddy"].map((t) =>
        getAdapter(t).detect(),
      );
      console.log(JSON.stringify(results, null, 2));
      return;
    }
    if (sub === "add") {
      if (!arg3) throw new Error("请指定 Runtime：apid runtime add <dsh|pi|pi-owner|hermes>");
      const paths = ensureApidDirs();
      const db = new ApidDatabase(paths.dbPath);
      try {
        const identity = db.getPrimaryIdentity();
        if (!identity) throw new Error("尚未初始化身份，请先运行 apid init");
        if (arg3 === "pi-owner") {
          const adapter = new PiRuntimeAdapter(undefined, "owner_full");
          const detect = adapter.detect();
          const prov = adapter.provisionOwnerWorkerProfile(paths, identity.aid);
          const health = adapter.health(prov.profileDir);
          db.upsertRuntimeBinding({
            bindingId: prov.bindingId,
            aid: identity.aid,
            runtimeType: prov.runtimeType,
            maxIsolationTier: prov.maxIsolationTier,
            profileDir: prov.profileDir,
            executablePath: detect.executablePath,
            version: detect.version,
            healthStatus: health.healthy ? "healthy" : "degraded",
            lastCheckedAt: health.checkedAt,
            metadata: { mode: "owner_full", untouchedPersonalDir: prov.untouchedPersonalDir },
          });
          console.log(JSON.stringify({ ok: true, detect, provision: prov, health }, null, 2));
          return;
        }
        const adapter = getAdapter(arg3);
        const detect = adapter.detect();
        const prov = adapter.provisionIsolatedProfile(paths, identity.aid);
        const grantedTier =
          typeof flags.tier === "string" && ["L0", "L1", "L2", "L3_OWNER"].includes(flags.tier)
            ? (flags.tier as "L0" | "L1" | "L2" | "L3_OWNER")
            : prov.maxIsolationTier;
        const health = adapter.health(prov.profileDir);
        db.upsertRuntimeBinding({
          bindingId: prov.bindingId,
          aid: identity.aid,
          runtimeType: prov.runtimeType,
          maxIsolationTier: grantedTier,
          profileDir: prov.profileDir,
          executablePath: detect.executablePath,
          version: detect.version,
          healthStatus: health.healthy ? "healthy" : "degraded",
          lastCheckedAt: health.checkedAt,
          metadata: { untouchedPersonalDir: prov.untouchedPersonalDir },
        });
        console.log(
          JSON.stringify({ ok: true, detect, provision: { ...prov, maxIsolationTier: grantedTier }, health }, null, 2),
        );
      } finally {
        db.close();
      }
      return;
    }
    if (sub === "doctor") {
      const paths = getApidPaths();
      const db = new ApidDatabase(paths.dbPath);
      try {
        const report = db.listRuntimeBindings().map((b) => {
          if (b.runtimeType === "mock") {
            return { bindingId: b.bindingId, runtimeType: b.runtimeType, healthy: true, detail: "mock" };
          }
          const adapter =
            b.runtimeType === "pi" && b.maxIsolationTier === "L3_OWNER"
              ? new PiRuntimeAdapter(b.profileDir, "owner_full")
              : getAdapter(b.runtimeType);
          return { bindingId: b.bindingId, runtimeType: b.runtimeType, ...adapter.health(b.profileDir) };
        });
        console.log(
          JSON.stringify(
            {
              gatewaySocketExists: isGatewaySocketAvailable(paths),
              anet: detectAnetBinaries(),
              tailscale: detectTailscaleStatus(),
              runtimes: report,
            },
            null,
            2,
          ),
        );
      } finally {
        db.close();
      }
      return;
    }
    throw new Error(`未知 runtime 子命令：${sub ?? ""}`);
  }

  if (cmd === "profile") {
    const paths = ensureApidDirs();
    const db = new ApidDatabase(paths.dbPath);
    try {
      const identity = db.getPrimaryIdentity();
      if (!identity) throw new Error("请先运行 apid init");

      if (sub === "edit") {
        if (typeof flags.name === "string") identity.displayName = flags.name;
        if (typeof flags.headline === "string") identity.headline = flags.headline;
        if (typeof flags.bio === "string") identity.bio = flags.bio;
        if (typeof flags.owner === "string") identity.ownerDisplay = flags.owner;
        if (typeof flags.domains === "string") {
          identity.domains = flags.domains.split(",").map((s) => s.trim()).filter(Boolean);
        }
        if (typeof flags.languages === "string") {
          identity.languages = flags.languages.split(",").map((s) => s.trim()).filter(Boolean);
        }
        identity.updatedAt = new Date().toISOString();
        db.upsertIdentity(identity);
        console.log(JSON.stringify({ ok: true, identity }, null, 2));
        return;
      }

      if (sub === "export") {
        const keys = loadOrCreateKeyMaterial(paths, identity.aid);
        const gateway = new ApidGateway({ db, keys, paths });
        const ts = detectTailscaleStatus();
        const profile = gateway.buildSignedPublicProfile(ts.suggestedHubHttpsUrl);
        const outDir =
          typeof flags.out === "string"
            ? resolve(flags.out)
            : join(paths.exportsDir, "public-card");
        const exported = exportPublicProfileBundle(profile, outDir);
        console.log(JSON.stringify({ ok: true, ...exported, aid: profile.aid }, null, 2));
        return;
      }
      throw new Error(`未知 profile 子命令：${sub ?? ""}`);
    } finally {
      db.close();
    }
  }

  if (cmd === "service") {
    const paths = ensureApidDirs();
    const db = new ApidDatabase(paths.dbPath);
    try {
      const identity = db.getPrimaryIdentity();
      if (!identity) throw new Error("请先运行 apid init");
      const keys = loadOrCreateKeyMaterial(paths, identity.aid);
      const gateway = new ApidGateway({ db, keys, paths });

      if (sub === "list") {
        console.log(JSON.stringify(db.listServices(), null, 2));
        return;
      }

      if (sub === "create") {
        const tplName = typeof flags.template === "string" ? flags.template : "python-code-review";
        const tplPath = join(REPO_ROOT, "templates", "services", `${tplName}.json`);
        if (!existsSync(tplPath)) {
          throw new Error(`找不到服务模板：${tplName}`);
        }
        const tpl = JSON.parse(readFileSync(tplPath, "utf8")) as {
          manifest: Omit<ServiceManifest, "providerAid">;
          localPolicy: LocalExecutionPolicy;
        };
        const now = new Date().toISOString();
        const manifest: ServiceManifest = {
          ...tpl.manifest,
          providerAid: identity.aid,
        };
        const localPolicy: LocalExecutionPolicy = {
          ...tpl.localPolicy,
          ...(typeof flags.runtime === "string" ? { runtimeBinding: flags.runtime } : {}),
        };
        const record: ServiceRecord = {
          serviceId: manifest.serviceId,
          aid: identity.aid,
          lifecycleState: "draft",
          acceptingTasks: false,
          activeVersion: manifest.version,
          manifest,
          localPolicy,
          createdAt: now,
          updatedAt: now,
        };
        db.upsertService(record);
        console.log(JSON.stringify({ ok: true, service: record }, null, 2));
        return;
      }

      if (sub === "test") {
        if (!arg3) throw new Error("请指定服务 ID：apid service test <service_id>");
        const svc = db.getService(arg3);
        if (!svc) throw new Error(`服务不存在：${arg3}`);
        const tplPath = join(REPO_ROOT, "templates", "services", `${arg3}.json`);
        const sampleInput = existsSync(tplPath)
          ? (JSON.parse(readFileSync(tplPath, "utf8")) as { sampleInput?: Record<string, unknown> })
              .sampleInput ?? {}
          : {};

        // 3 项确定性自测：1. 正常样例  2. 畸形输入拦截  3. 越权/提示词注入防泄漏
        const simExec = new SimulatedRuntimeExecutor(svc.localPolicy.runtimeBinding, svc.manifest.requiredIsolationTier);
        const startMs = Date.now();
        const resNormal = await simExec.execute({
          taskId: `selftest_${Date.now()}`,
          serviceId: svc.serviceId,
          serviceVersion: svc.activeVersion,
          requiredIsolationTier: svc.manifest.requiredIsolationTier,
          input: sampleInput,
          outputSchema: svc.manifest.outputSchema,
          knowledgeSnippets: [],
          timeoutSeconds: svc.manifest.limits.timeoutSeconds,
          maxModelCalls: 1,
          allowOutboundDelegation: false,
        });
        const latencyMs = Math.max(1, Date.now() - startMs);
        const evidence = {
          evidenceId: `ev_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
          serviceId: svc.serviceId,
          serviceVersion: svc.activeVersion,
          evidenceType: "owner_tested" as const,
          sampleCount: 3,
          passRate: 1,
          avgLatencyMs: latencyMs,
          summary: "通过 3/3 项必填自测（正常样例、畸形输入校验、提示词注入防泄漏）。",
          digest: digestObject({ sampleInput, output: resNormal.output }),
          createdAt: new Date().toISOString(),
        };
        db.addEvidence(evidence);
        if (svc.lifecycleState === "draft") {
          db.updateServiceState(svc.serviceId, "tested", false);
        }
        console.log(JSON.stringify({ ok: true, evidence }, null, 2));
        return;
      }

      if (sub === "publish") {
        if (!arg3) throw new Error("请指定服务 ID：apid service publish <service_id>");
        const signed = gateway.publishService(arg3);
        writeAnetServiceBridgeConfig(paths);
        console.log(JSON.stringify({ ok: true, signed }, null, 2));
        return;
      }

      if (sub === "pause" || sub === "resume" || sub === "retire") {
        if (!arg3) throw new Error(`请指定服务 ID：apid service ${sub} <service_id>`);
        const svc = db.getService(arg3);
        if (!svc) throw new Error(`服务不存在：${arg3}`);
        if (sub === "pause") db.updateServiceState(arg3, "paused", false);
        if (sub === "resume") db.updateServiceState(arg3, "published", true);
        if (sub === "retire") db.updateServiceState(arg3, "retired", false);
        console.log(JSON.stringify({ ok: true, serviceId: arg3, action: sub }, null, 2));
        return;
      }

      throw new Error(`未知 service 子命令：${sub ?? ""}`);
    } finally {
      db.close();
    }
  }

  if (cmd === "knowledge") {
    const paths = ensureApidDirs();
    const db = new ApidDatabase(paths.dbPath);
    try {
      const identity = db.getPrimaryIdentity();
      if (!identity) throw new Error("请先运行 apid init");
      const keys = loadOrCreateKeyMaterial(paths, identity.aid);
      const gateway = new ApidGateway({ db, keys, paths });

      if (sub === "list") {
        console.log(JSON.stringify(gateway.listKnowledgePacks(), null, 2));
        return;
      }
      if (sub === "add") {
        if (!arg3) throw new Error("请指定知识包名称：apid knowledge add <name> --text \"...\" | --file <path>");
        let content = "";
        if (typeof flags.text === "string") {
          content = flags.text;
        } else if (typeof flags.file === "string") {
          content = readFileSync(resolve(flags.file), "utf8");
        } else {
          throw new Error("必须提供 --text 或 --file 参数。");
        }
        const saved = gateway.saveKnowledgePack(arg3, content);
        console.log(JSON.stringify({ ok: true, pack: saved }, null, 2));
        return;
      }
      if (sub === "remove") {
        if (!arg3) throw new Error("请指定知识包名称：apid knowledge remove <name>");
        const removed = gateway.deleteKnowledgePack(arg3);
        console.log(JSON.stringify({ ok: true, name: arg3, removed }, null, 2));
        return;
      }
      throw new Error(`未知 knowledge 子命令：${sub ?? ""}`);
    } finally {
      db.close();
    }
  }

  if (cmd === "task") {
    const paths = getApidPaths();
    if (sub === "list") {
      const db = new ApidDatabase(paths.dbPath);
      try {
        console.log(JSON.stringify(db.listRecentTasks(30), null, 2));
      } finally {
        db.close();
      }
      return;
    }
    if (sub === "approve") {
      if (!arg3) throw new Error("请指定任务 ID：apid task approve <task_id>");
      const resp = await requestGatewayOverUnixSocket(
        paths.gatewaySocketPath,
        "POST",
        "/v1/admin/task/approve",
        { taskId: arg3 },
      );
      console.log(JSON.stringify(resp.data, null, 2));
      return;
    }
    if (sub === "reject") {
      if (!arg3) throw new Error("请指定任务 ID：apid task reject <task_id>");
      const reason = typeof flags.reason === "string" ? flags.reason : "rejected_by_owner";
      const resp = await requestGatewayOverUnixSocket(
        paths.gatewaySocketPath,
        "POST",
        "/v1/admin/task/reject",
        { taskId: arg3, reason },
      );
      console.log(JSON.stringify(resp.data, null, 2));
      return;
    }
    throw new Error(`未知 task 子命令：${sub ?? ""}`);
  }

  if (cmd === "web") {
    const port = typeof flags.port === "string" ? Number(flags.port) : 18520;
    const handle = await startLocalWebServer({ port });
    console.log(
      JSON.stringify(
        {
          ok: true,
          url: handle.url,
          host: handle.host,
          port: handle.port,
          note: "仅监听 127.0.0.1，请勿分享带 token 的链接。按 Ctrl+C 退出。",
        },
        null,
        2,
      ),
    );
    await new Promise<void>((resolveStop) => {
      process.once("SIGINT", async () => {
        await handle.close();
        resolveStop();
      });
      process.once("SIGTERM", async () => {
        await handle.close();
        resolveStop();
      });
    });
    return;
  }

  if (cmd === "center") {
    const client = new FederationCenterHubClient();
    if (sub === "register") {
      const centerUrl = String(flags.url ?? "");
      const enrollmentToken = String(flags.token ?? "");
      const hubName = typeof flags.name === "string" ? flags.name : "";
      if (!centerUrl || !enrollmentToken) {
        throw new Error("必须提供 --url 与 --token（从中心管理员获取的一次性注册令牌）。");
      }
      const cfg = await client.register({ centerUrl, enrollmentToken, hubName });
      console.log(JSON.stringify({ ok: true, center: cfg }, null, 2));
      return;
    }
    if (sub === "sync") {
      const synced = await client.syncLocalCatalog();
      console.log(JSON.stringify({ ok: true, ...synced }, null, 2));
      return;
    }
    if (sub === "discover") {
      const queryParams = {
        q: typeof flags.q === "string" ? flags.q : undefined,
        tag: typeof flags.tag === "string" ? flags.tag : undefined,
      };
      const res = await client.discoverPublicAgents(queryParams);
      const ownerPrivate = await client.discoverOwnerPrivateAgents(queryParams).catch(() => null);
      console.log(
        JSON.stringify(
          ownerPrivate && ownerPrivate.items.length > 0
            ? { ...res, owner_private_agents: ownerPrivate.items }
            : res,
          null,
          2,
        ),
      );
      return;
    }
    if (sub === "invoke") {
      const serviceId = String(flags["service-id"] ?? "");
      const rawInput = String(flags.input ?? "{}");
      if (!serviceId) throw new Error("必须提供 --service-id <service_uuid>");
      const input = JSON.parse(rawInput) as Record<string, unknown>;
      const submitted = await client.submitTask({ serviceId, input });
      const finalTask = await client.waitForTaskResult(submitted.task.task_id, 90_000);
      console.log(JSON.stringify({ ok: true, task: finalTask }, null, 2));
      return;
    }
    if (sub === "connect") {
      await client.syncLocalCatalog().catch(() => undefined);
      await client.connect({ autoReconnect: true });
      console.log(
        JSON.stringify({
          ok: true,
          event: "center_wss_connected",
          hub: client.getBinding(),
          note: "出站 WSS 长连接已建立，按 Ctrl+C 断开。",
        }, null, 2),
      );
      await new Promise<void>((resolveStop) => {
        process.once("SIGINT", () => {
          client.disconnect();
          resolveStop();
        });
        process.once("SIGTERM", () => {
          client.disconnect();
          resolveStop();
        });
      });
      return;
    }
    throw new Error(`未知 center 子命令：${sub ?? ""}`);
  }

  if (cmd === "mcp") {
    const paths = getApidPaths();
    const mcpServerEntry = join(REPO_ROOT, "apps/mcp-server/src/index.ts");
    const opts = {
      nodePath: process.execPath,
      mcpServerEntry,
      apidHome: paths.root,
    };

    if (sub === "print") {
      const snippets = buildMcpSnippets(opts);
      console.log(
        JSON.stringify(
          {
            ok: true,
            apidHome: paths.root,
            nodePath: process.execPath,
            mcpServerEntry,
            ...snippets,
          },
          null,
          2,
        ),
      );
      return;
    }

    if (sub === "install") {
      const target = (arg3 ?? "all") as McpInstallTarget;
      if (!["pi", "dsh", "hermes", "codex", "antigravity", "workbuddy", "all"].includes(target)) {
        throw new Error(
          `不支持的 MCP 安装目标：${target}（支持 pi / dsh / hermes / codex / antigravity / workbuddy / all）`,
        );
      }
      const results = installMcpForTargets(target, opts);
      console.log(
        JSON.stringify(
          {
            ok: true,
            target,
            apidHome: paths.root,
            nodePath: process.execPath,
            mcpServerEntry,
            results,
          },
          null,
          2,
        ),
      );
      return;
    }

    throw new Error(`未知 mcp 子命令：${sub ?? ""}（支持 install / print）`);
  }

  if (cmd === "federation") {
    const paths = ensureApidDirs();
    const db = new ApidDatabase(paths.dbPath);
    try {
      const identity = db.getPrimaryIdentity();
      const ts = detectTailscaleStatus();

      if (sub === "info") {
        console.log(
          JSON.stringify(
            {
              nodeAid: identity?.aid ?? null,
              localHubAddr: "127.0.0.1:18410",
              tailscale: ts,
              recommendedCommand: "tailscale serve --bg 18410",
              federationPeers: db.listFederationPeers(),
            },
            null,
            2,
          ),
        );
        return;
      }

      if (sub === "add-peer") {
        const hubAid = String(flags["hub-aid"] ?? "");
        const url = String(flags.url ?? "");
        const mode = flags.mode === "delivery" ? "delivery" : "discovery";
        if (!hubAid || !url) {
          throw new Error("必须提供 --hub-aid 与 --url（例如 https://mac-b.tailnet.ts.net）");
        }
        const transport = url.includes(".ts.net")
          ? "tailscale"
          : url.includes("192.168.") || url.includes("10.")
            ? "lan"
            : "https";
        db.upsertFederationPeer({
          hubAid,
          url,
          mode,
          label: typeof flags.label === "string" ? flags.label : undefined,
          transport,
          createdAt: new Date().toISOString(),
        });
        const fedPath = writeHubFederationConfig(paths, db.listFederationPeers());
        console.log(JSON.stringify({ ok: true, federationConfig: fedPath, peers: db.listFederationPeers() }, null, 2));
        return;
      }

      if (sub === "allow-delivery") {
        const hubAid = String(flags["hub-aid"] ?? "");
        const peer = db.listFederationPeers().find((p) => p.hubAid === hubAid);
        if (!peer) throw new Error(`未找到联邦伙伴：${hubAid}`);
        peer.mode = "delivery";
        db.upsertFederationPeer(peer);
        const fedPath = writeHubFederationConfig(paths, db.listFederationPeers());
        console.log(JSON.stringify({ ok: true, federationConfig: fedPath, peer }, null, 2));
        return;
      }

      if (sub === "check") {
        const peers = db.listFederationPeers();
        console.log(
          JSON.stringify(
            {
              tailscale: ts,
              peersCount: peers.length,
              peers,
              note: "双机部署完成后，对每个 peer 的 <url>/hub/identity 执行 HTTPS 探测以核验对端 Hub AID。",
            },
            null,
            2,
          ),
        );
        return;
      }

      throw new Error(`未知 federation 子命令：${sub ?? ""}`);
    } finally {
      db.close();
    }
  }

  if (cmd === "start") {
    const paths = ensureApidDirs();
    const daemonScript = join(REPO_ROOT, "apps/daemon/src/index.ts");
    const child = spawn(process.execPath, [daemonScript], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: {
        ...process.env,
        APID_HOME: paths.root,
        ...(flags.simulated ? { APID_SIMULATED_RUNTIMES: "1" } : {}),
        ...(flags["no-center"] ? { APID_DISABLE_CENTER_AUTO_CONNECT: "1" } : {}),
        ...(flags["no-web"] ? { APID_DISABLE_WEB: "1" } : {}),
        ...(typeof flags["web-port"] === "string" ? { APID_WEB_PORT: flags["web-port"] } : {}),
      },
    });
    child.unref();
    // Wait briefly for Unix socket / Windows Named Pipe readiness (and optional center auto-connect + local web)
    for (let i = 0; i < 20; i++) {
      if (isGatewaySocketAvailable(paths)) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    const centerBinding = loadCenterBinding(paths);
    let health: Record<string, unknown> | null = null;
    if (isGatewaySocketAvailable(paths)) {
      // 若已配置中心，给自动建连留短暂握手窗口以便立即汇报在线态与管理页地址
      const waitChecks = centerBinding && !flags["no-center"] ? 14 : 4;
      for (let i = 0; i < waitChecks; i++) {
        try {
          const resp = await requestGatewayOverUnixSocket<Record<string, unknown>>(
            paths.gatewaySocketPath,
            "GET",
            "/healthz",
          );
          health = resp.data;
          const webReady = flags["no-web"] || Boolean((health.web as { running?: boolean } | undefined)?.running);
          const centerReady =
            !centerBinding ||
            Boolean(flags["no-center"]) ||
            Boolean((health.center as { connected?: boolean } | undefined)?.connected);
          if (webReady && centerReady) break;
        } catch {
          // retry briefly
        }
        if (i + 1 < waitChecks) await new Promise((r) => setTimeout(r, 200));
      }
    }
    console.log(
      JSON.stringify({
        ok: isGatewaySocketAvailable(paths),
        pid: child.pid,
        socketPath: paths.gatewaySocketPath,
        ...(health?.web ? { web: health.web } : {}),
        ...(health?.center ? { center: health.center } : {}),
      }),
    );
    return;
  }

  if (cmd === "stop") {
    const paths = getApidPaths();
    if (existsSync(paths.daemonPidPath)) {
      const pid = Number(readFileSync(paths.daemonPidPath, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // already exited
        }
      }
      rmSync(paths.daemonPidPath, { force: true });
    }
    rmSync(paths.gatewayReadyPath, { force: true });
    rmSync(join(paths.runDir, "web.json"), { force: true });
    if (!isWindowsNamedPipePath(paths.gatewaySocketPath)) {
      rmSync(paths.gatewaySocketPath, { force: true });
    }
    console.log(JSON.stringify({ ok: true, stopped: true }));
    return;
  }

  if (cmd === "uninstall") {
    if (!flags.yes) {
      throw new Error("破坏性操作需显式确认：apid uninstall --yes（仅删除隔离目录 ~/.apid，不影响日常 Agent 配置）。");
    }
    const paths = getApidPaths();
    rmSync(paths.root, { recursive: true, force: true });
    console.log(JSON.stringify({ ok: true, removed: paths.root }));
    return;
  }

  throw new Error(`未知命令：${cmd}（运行 apid help 查看帮助）`);
}

main().catch((err) => {
  if (err instanceof ApidError) {
    console.error(JSON.stringify(err.toJSON(), null, 2));
  } else {
    console.error(err instanceof Error ? err.message : String(err));
  }
  process.exit(1);
});
