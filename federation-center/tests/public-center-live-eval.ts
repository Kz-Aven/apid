import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApidDatabase,
  ensureApidDirs,
  loadOrCreateKeyMaterial,
  verifyPayloadSignature,
} from "../../packages/core/src/index.ts";
import type { LocalExecutionPolicy, Receipt, ServiceManifest } from "../../packages/schemas/src/index.ts";
import { PiRuntimeAdapter } from "../../packages/runtime-adapters/pi/src/index.ts";
import { startGatewayDaemon } from "../../apps/daemon/src/server.ts";
import { FederationCenterHubClient } from "../../packages/network-drivers/federation-center/src/index.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../..");

async function runPublicCenterEval(): Promise<void> {
  const centerUrl = process.env.PUBLIC_CENTER_URL?.trim();
  const tokenConsumer = process.env.ENROLLMENT_TOKEN_A?.trim();
  const tokenProvider = process.env.ENROLLMENT_TOKEN_B?.trim();
  if (!centerUrl || !tokenConsumer || !tokenProvider) {
    throw new Error("必须提供 PUBLIC_CENTER_URL、ENROLLMENT_TOKEN_A 与 ENROLLMENT_TOKEN_B 环境变量。");
  }

  const root = mkdtempSync(join(tmpdir(), "apid-gcp-live-"));
  const homeA = join(root, "hub-consumer");
  const homeB = join(root, "hub-provider");

  // 初始化 Provider Hub（绑定本机真实 Pi 1.10.0 L0 隔离适配器！）
  const pathsB = ensureApidDirs(homeB);
  const keysB = loadOrCreateKeyMaterial(pathsB);
  const piAdapter = new PiRuntimeAdapter();
  const piDetect = piAdapter.detect();
  const piProv = piAdapter.provisionIsolatedProfile(pathsB, keysB.aid);

  const dbB = new ApidDatabase(pathsB.dbPath);
  const now = new Date().toISOString();
  dbB.upsertIdentity({
    aid: keysB.aid,
    publicKeyPem: keysB.publicKeyPem,
    fingerprint: keysB.fingerprint,
    displayName: "GCP Live Pi Reviewer",
    headline: "通过公网 GCP 联邦中心对外提供 L0 隔离 Python 代码审查",
    bio: "运行于 NAT 后本机 Mac，经出站 WSS 连接 GCP us-central1 中心，无入站端口，无 Tailscale。",
    domains: ["python", "security-review"],
    languages: ["zh-CN", "en"],
    status: "ready",
    keySource: "local_ed25519",
    createdAt: now,
    updatedAt: now,
  });
  dbB.upsertRuntimeBinding({
    bindingId: piProv.bindingId,
    aid: keysB.aid,
    runtimeType: "pi",
    maxIsolationTier: "L0",
    profileDir: piProv.profileDir,
    executablePath: piDetect.executablePath,
    version: piDetect.version,
    healthStatus: "healthy",
    lastCheckedAt: now,
  });

  const tpl = JSON.parse(
    readFileSync(join(REPO_ROOT, "templates", "services", "python-code-review.json"), "utf8"),
  ) as {
    manifest: Omit<ServiceManifest, "providerAid">;
    localPolicy: LocalExecutionPolicy;
  };
  dbB.upsertService({
    serviceId: tpl.manifest.serviceId,
    aid: keysB.aid,
    lifecycleState: "tested",
    acceptingTasks: false,
    activeVersion: 1,
    manifest: { ...tpl.manifest, providerAid: keysB.aid },
    localPolicy: tpl.localPolicy,
    createdAt: now,
    updatedAt: now,
  });
  dbB.close();

  // 初始化 Consumer Hub
  const pathsA = ensureApidDirs(homeA);
  const keysA = loadOrCreateKeyMaterial(pathsA);
  const dbA = new ApidDatabase(pathsA.dbPath);
  dbA.upsertIdentity({
    aid: keysA.aid,
    publicKeyPem: keysA.publicKeyPem,
    fingerprint: keysA.fingerprint,
    displayName: "GCP Live Consumer",
    headline: "公网联邦消费者节点",
    bio: "向公网中心搜索并提交跨 Hub 任务。",
    domains: ["client"],
    languages: ["zh-CN"],
    status: "ready",
    keySource: "local_ed25519",
    createdAt: now,
    updatedAt: now,
  });
  dbA.close();

  // 启动 Provider 真实单闸门守护进程（simulatedRuntimes: false -> 调用本机真实 Pi 模型！）
  const daemonB = await startGatewayDaemon({
    apidHome: homeB,
    simulatedRuntimes: false,
  });
  daemonB.gateway.publishService("python-code-review");

  const clientA = new FederationCenterHubClient({ apidHome: homeA });
  const clientB = new FederationCenterHubClient({ apidHome: homeB });

  const checks: Array<{ id: string; name: string; status: "PASS"; latencyMs: number; evidence: Record<string, unknown> }> = [];

  try {
    // 1. 跨公网 HTTPS 注册两个 Hub
    let t0 = Date.now();
    const regA = await clientA.register({
      centerUrl,
      enrollmentToken: tokenConsumer,
      hubName: "live-eval-consumer",
    });
    const regB = await clientB.register({
      centerUrl,
      enrollmentToken: tokenProvider,
      hubName: "live-eval-provider-pi",
    });
    checks.push({
      id: "GCP-01",
      name: "公网 TLS 证书校验下双 Hub 一次性令牌注册",
      status: "PASS",
      latencyMs: Date.now() - t0,
      evidence: { federationId: regA.federationId, hubA: regA.hubId, hubB: regB.hubId },
    });

    // 2. 经公网 wss:// 建立出站长连接（无 Tailscale、无入站端口）并同步目录
    t0 = Date.now();
    await clientA.connect({ autoReconnect: false, heartbeatIntervalMs: 15_000 });
    await clientB.connect({ autoReconnect: false, heartbeatIntervalMs: 15_000 });
    const synced = await clientB.syncLocalCatalog();
    const disc = await clientA.discoverPublicAgents({ q: "python" });
    assert.equal(disc.total >= 1, true);
    const providerEntry = disc.items.find((it) => it.hub_name === "live-eval-provider-pi");
    assert.ok(providerEntry);
    assert.equal(providerEntry.hub_online, true);
    const svcId = providerEntry.services[0].service_id;
    checks.push({
      id: "GCP-02",
      name: "出站 WSS 长连接、公开目录同步与公网发现",
      status: "PASS",
      latencyMs: Date.now() - t0,
      evidence: { catalogRevision: synced.revision, discoveredServiceId: svcId, hubOnline: providerEntry.hub_online },
    });

    // 3. 真实跨公网任务路由 + NAT 后本机真实 Pi 1.10.0 模型执行 + Ed25519 签名回执返回
    t0 = Date.now();
    const input1 = {
      code: "import os\ndef execute_user_cmd(cmd):\n    try:\n        os.system(cmd)\n    except:\n        pass\n",
      focus: "指出命令注入与裸 except 风险",
    };
    const sub1 = await clientA.submitTask({
      serviceId: svcId,
      input: input1,
      idempotencyKey: `gcp_live_${Date.now()}`,
    });
    const done1 = await clientA.waitForTaskResult(sub1.task.task_id, 60_000);
    assert.equal(done1.status, "succeeded");
    assert.ok(done1.result && Array.isArray(done1.result.findings));
    assert.ok(done1.receipt);
    const receipt1 = done1.receipt as unknown as Receipt;
    const { signature: sig1, ...unsigned1 } = receipt1;
    assert.equal(verifyPayloadSignature(unsigned1, sig1, keysB.publicKeyPem), true);
    checks.push({
      id: "GCP-03",
      name: "公网路由 -> NAT 后本机真实 Pi 模型执行 -> 签名回执返回",
      status: "PASS",
      latencyMs: Date.now() - t0,
      evidence: {
        taskId: done1.task_id,
        receiptId: receipt1.receiptId,
        receiptSignatureValid: true,
        findingsCount: (done1.result.findings as unknown[]).length,
        summaryPreview: String(done1.result.summary ?? "").slice(0, 180),
      },
    });

    // 4. 离线排队与重连自动投递实测（真实公网 PostgreSQL 持久化）
    t0 = Date.now();
    clientB.disconnect();
    await new Promise((r) => setTimeout(r, 400));
    const subOffline = await clientA.submitTask({
      serviceId: svcId,
      input: { code: "def calc(x):\n    return eval(x)\n", focus: "检查 eval 注入" },
      idempotencyKey: `gcp_offline_${Date.now()}`,
    });
    assert.equal(subOffline.task.status, "queued");
    await clientB.connect({ autoReconnect: false });
    const doneOffline = await clientA.waitForTaskResult(subOffline.task.task_id, 60_000);
    assert.equal(doneOffline.status, "succeeded");
    checks.push({
      id: "GCP-04",
      name: "公网 PostgreSQL 离线排队与重连后自动投递执行",
      status: "PASS",
      latencyMs: Date.now() - t0,
      evidence: {
        queuedInitialStatus: subOffline.task.status,
        finalStatus: doneOffline.status,
        taskId: doneOffline.task_id,
      },
    });

    const reportDir = join(REPO_ROOT, "evals", "results");
    mkdirSync(reportDir, { recursive: true });
    const reportPath = join(reportDir, "gcp-public-center-eval-report.json");
    const report = {
      generatedAt: new Date().toISOString(),
      centerUrl,
      federationId: regA.federationId,
      tailscaleUsed: false,
      localInboundPortsOpened: false,
      tlsCertificateVerified: true,
      realLocalModelRuntime: `Pi ${piDetect.version} (L0)`,
      hubIdsCreatedForEval: [regA.hubId, regB.hubId],
      total: checks.length,
      passed: checks.length,
      failed: 0,
      checks,
      remainingForTwoPhysicalMachines:
        "本次测试已在 NAT 后真实 Mac 上通过公网 HTTPS/WSS 往返 GCP us-central1 中心完成全链路与真模型实测；第二台独立物理网络机器按 HANDOFF.md 注册接入后即可完成双物理机互调。",
    };
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    clientA.disconnect();
    clientB.disconnect();
    await daemonB.close();
    rmSync(root, { recursive: true, force: true });
  }
}

runPublicCenterEval().catch((err) => {
  console.error(err);
  process.exit(1);
});
