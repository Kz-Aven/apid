import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
import { SimulatedRuntimeExecutor } from "../../packages/runtime-adapters/common/src/index.ts";
import { startGatewayDaemon } from "../../apps/daemon/src/server.ts";
import { FederationCenterHubClient } from "../../packages/network-drivers/federation-center/src/index.ts";
import { startFederationCenterServer } from "../server/src/app.ts";
import { hashAdminPassword } from "../server/src/auth.ts";
import { SqliteFederationStore } from "../server/src/storage/sqlite-store.ts";
import { connectWebSocketClient } from "../server/src/ws-codec.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../..");

function loadTemplate(name: string): {
  manifest: Omit<ServiceManifest, "providerAid">;
  localPolicy: LocalExecutionPolicy;
  sampleInput: Record<string, unknown>;
} {
  return JSON.parse(
    readFileSync(join(REPO_ROOT, "templates", "services", `${name}.json`), "utf8"),
  ) as {
    manifest: Omit<ServiceManifest, "providerAid">;
    localPolicy: LocalExecutionPolicy;
    sampleInput: Record<string, unknown>;
  };
}

async function setupLocalHubNode(homeDir: string, displayName: string, publishPyReview: boolean) {
  const paths = ensureApidDirs(homeDir);
  const keys = loadOrCreateKeyMaterial(paths);
  const db = new ApidDatabase(paths.dbPath);
  const now = new Date().toISOString();
  db.upsertIdentity({
    aid: keys.aid,
    publicKeyPem: keys.publicKeyPem,
    fingerprint: keys.fingerprint,
    displayName,
    headline: `${displayName} 受控服务节点`,
    bio: "通过公网联邦中心互联的 APID 节点",
    domains: ["python", "code-review"],
    languages: ["zh-CN", "en"],
    status: "ready",
    keySource: "local_ed25519",
    createdAt: now,
    updatedAt: now,
  });
  db.upsertRuntimeBinding({
    bindingId: "pi-isolated",
    aid: keys.aid,
    runtimeType: "pi",
    maxIsolationTier: "L0",
    profileDir: join(paths.runtimesDir, "pi"),
    healthStatus: "healthy",
    lastCheckedAt: now,
  });
  if (publishPyReview) {
    const tpl = loadTemplate("python-code-review");
    db.upsertService({
      serviceId: tpl.manifest.serviceId,
      aid: keys.aid,
      lifecycleState: "tested",
      acceptingTasks: false,
      activeVersion: 1,
      manifest: { ...tpl.manifest, providerAid: keys.aid },
      localPolicy: tpl.localPolicy,
      createdAt: now,
      updatedAt: now,
    });
  }
  db.close();

  let execCount = 0;
  const baseSim = new SimulatedRuntimeExecutor("pi", "L0");
  const daemon = await startGatewayDaemon({
    apidHome: homeDir,
    customExecutors: {
      "pi-isolated": {
        runtimeType: "pi",
        async execute(req) {
          execCount++;
          return baseSim.execute(req);
        },
      },
    },
  });
  if (publishPyReview) {
    daemon.gateway.publishService("python-code-review");
  }
  return { daemon, keys, getExecCount: () => execCount };
}

test("M1+M2+M3 Full Federation Center & Dual Simulated Hub E2E Suite", async () => {
  const root = mkdtempSync(join(tmpdir(), "apid-center-e2e-"));
  const centerDbPath = join(root, "center.db");
  const hubAHome = join(root, "hub-a");
  const hubBHome = join(root, "hub-b");
  const federationId = randomUUID();

  const store = new SqliteFederationStore(centerDbPath);
  await store.init();
  await store.upsertAdmin("admin@example.com", hashAdminPassword("TestStrongPass!2026"));

  let center = await startFederationCenterServer(store, {
    host: "127.0.0.1",
    port: 0,
    domain: "127.0.0.1",
    baseUrl: "http://127.0.0.1",
    federationId,
    secureCookies: false,
  });
  const baseUrl = `http://127.0.0.1:${center.port}`;

  const nodeA = await setupLocalHubNode(hubAHome, "Hub-A Consumer", false);
  const nodeB = await setupLocalHubNode(hubBHome, "Hub-B Provider", true);
  const clientA = new FederationCenterHubClient({ apidHome: hubAHome });
  const clientB = new FederationCenterHubClient({ apidHome: hubBHome });

  try {
    // T01: 健康检查 + 管理员登录 + CSRF 校验 + 一次性 Enrollment 令牌签发
    const healthz = await fetch(`${baseUrl}/healthz`);
    assert.equal(healthz.status, 200);
    const readyz = await fetch(`${baseUrl}/readyz`);
    assert.equal(readyz.status, 200);

    const loginRes = await fetch(`${baseUrl}/v1/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@example.com", password: "TestStrongPass!2026" }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    const cookiePair = setCookie.split(";")[0];
    const loginBody = (await loginRes.json()) as { admin: { csrf_token: string } };
    const csrf = loginBody.admin.csrf_token;

    // 缺少 CSRF 头必须 403
    const noCsrfRes = await fetch(`${baseUrl}/v1/admin/enrollments`, {
      method: "POST",
      headers: { Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ owner_id: "admin@example.com", note: "hub-a" }),
    });
    assert.equal(noCsrfRes.status, 403);

    const createEnrollment = async (note: string) => {
      const r = await fetch(`${baseUrl}/v1/admin/enrollments`, {
        method: "POST",
        headers: { Cookie: cookiePair, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
        body: JSON.stringify({ owner_id: "admin@example.com", note }),
      });
      assert.equal(r.status, 201);
      return (await r.json()) as { enrollment_token: string };
    };

    const enrA = await createEnrollment("hub-a");
    const enrB = await createEnrollment("hub-b");

    // T02: Hub A & Hub B 注册 + 重复消费 Enrollment Token 拒收
    const regA = await clientA.register({ centerUrl: baseUrl, enrollmentToken: enrA.enrollment_token, hubName: "hub-a" });
    const regB = await clientB.register({ centerUrl: baseUrl, enrollmentToken: enrB.enrollment_token, hubName: "hub-b" });
    assert.equal(regA.federationId, federationId);
    assert.equal(regB.federationId, federationId);

    const reuseEnr = await fetch(`${baseUrl}/v1/hubs/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enrollment_token: enrA.enrollment_token,
        name: "attacker",
        public_key: "fake-pub-key",
      }),
    });
    assert.equal(reuseEnr.status, 409);

    // 伪造签名 Challenge 必须返回 401
    const fakeChRes = await fetch(`${baseUrl}/v1/hubs/challenge`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hub_id: regA.hubId }),
    });
    const fakeCh = (await fakeChRes.json()) as { challenge_id: string };
    const badSigRes = await fetch(`${baseUrl}/v1/hubs/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        hub_id: regA.hubId,
        challenge_id: fakeCh.challenge_id,
        signature: "ed25519:BADSIG",
      }),
    });
    assert.equal(badSigRes.status, 401);

    // 禁止通过 URL query 传递 WSS 票据
    await assert.rejects(
      () => connectWebSocketClient(`ws://127.0.0.1:${center.port}/v1/hubs/connect?ticket=abc`),
      /400/,
    );

    // T03: Hub B 同步公开目录 + 旧 revision 拒收 + 建立 WSS 长连接
    await clientA.connect({ autoReconnect: false, heartbeatIntervalMs: 5000 });
    await clientB.connect({ autoReconnect: false, heartbeatIntervalMs: 5000 });
    const synced = await clientB.syncLocalCatalog();
    assert.equal(synced.revision, 1);
    assert.equal(synced.serviceCount, 1);

    // 旧 revision 必须返回 409
    const tokenB = await clientB.ensureApiToken();
    const staleRevRes = await fetch(`${baseUrl}/v1/hubs/me/catalog`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" },
      body: JSON.stringify({ revision: 1, agents: [] }),
    });
    assert.equal(staleRevRes.status, 409);

    // Hub A 通过公开目录搜索发现 Hub B 的 python-code-review 服务
    const discovered = await clientA.discoverPublicAgents({ q: "python" });
    assert.equal(discovered.total, 1);
    assert.equal(discovered.items[0].hub_online, true);
    const targetServiceId = discovered.items[0].services[0].service_id;

    // T04 (M2 核心闭环): Hub A 提交任务 -> 中心 WSS 路由 -> Hub B 本地单闸门执行 -> 签名回执返回
    const pySample = {
      code: "import os\ndef f(x):\n    os.system(x)\n",
    };
    const sub1 = await clientA.submitTask({
      serviceId: targetServiceId,
      input: pySample,
      idempotencyKey: "e2e_task_1",
    });
    const done1 = await clientA.waitForTaskResult(sub1.task.task_id, 10_000);
    assert.equal(done1.status, "succeeded");
    assert.equal(nodeB.getExecCount(), 1);
    assert.ok(done1.result && Array.isArray(done1.result.findings));
    assert.ok(done1.receipt);
    const receipt = done1.receipt as unknown as Receipt;
    const { signature: rSig, ...unsignedReceipt } = receipt;
    assert.equal(verifyPayloadSignature(unsignedReceipt, rSig, nodeB.keys.publicKeyPem), true);

    // T06: 幂等键重放不重复执行；同键不同输入报错 409
    const subReplay = await clientA.submitTask({
      serviceId: targetServiceId,
      input: pySample,
      idempotencyKey: "e2e_task_1",
    });
    assert.equal(subReplay.replayed, true);
    assert.equal(subReplay.task.task_id, sub1.task.task_id);
    assert.equal(nodeB.getExecCount(), 1);

    await assert.rejects(
      () =>
        clientA.submitTask({
          serviceId: targetServiceId,
          input: { code: "print('conflict')" },
          idempotencyKey: "e2e_task_1",
        }),
      /idempotency_key/,
    );

    // T05: 离线排队与恢复投递（Hub B 下线 -> Hub A 提交 -> queued -> Hub B 重连 -> 自动投递执行）
    clientB.disconnect();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(center.hubs.isHubOnline(regB.hubId), false);

    const subOffline = await clientA.submitTask({
      serviceId: targetServiceId,
      input: { code: "print('offline queued')" },
      idempotencyKey: "e2e_offline_1",
    });
    assert.equal(subOffline.task.status, "queued");

    // Hub B 重新上线，自动收取离线积压任务并执行
    await clientB.connect({ autoReconnect: false });
    const doneOffline = await clientA.waitForTaskResult(subOffline.task.task_id, 10_000);
    assert.equal(doneOffline.status, "succeeded");
    assert.equal(nodeB.getExecCount(), 2);

    // T07: 管理员查询任务默认不含正文，以及撤销 Hub B 立即断连且禁止重连
    const adminTasksRes = await fetch(`${baseUrl}/v1/admin/tasks`, {
      headers: { Cookie: cookiePair },
    });
    const adminTasksBody = (await adminTasksRes.json()) as { tasks: Array<Record<string, unknown>> };
    assert.equal(adminTasksBody.tasks.length >= 2, true);
    assert.equal("input" in adminTasksBody.tasks[0], false);
    assert.equal("result" in adminTasksBody.tasks[0], false);

    const revokeRes = await fetch(`${baseUrl}/v1/admin/hubs/${regB.hubId}/revoke`, {
      method: "POST",
      headers: { Cookie: cookiePair, "X-CSRF-Token": csrf },
    });
    assert.equal(revokeRes.status, 200);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(center.hubs.isHubOnline(regB.hubId), false);
    await assert.rejects(() => clientB.authenticateSession(), /撤销|403/);

    // T08: 中心重启后旧在线状态清零，目录与历史任务保留
    const prevPort = center.port;
    clientA.disconnect();
    await center.close();

    const store2 = new SqliteFederationStore(centerDbPath);
    center = await startFederationCenterServer(store2, {
      host: "127.0.0.1",
      port: prevPort,
      domain: "127.0.0.1",
      baseUrl: `http://127.0.0.1:${prevPort}`,
      federationId,
      secureCookies: false,
    });
    assert.equal(center.hubs.getOnlineCount(), 0);
    const persistedTask = await center.store.getTaskById(sub1.task.task_id);
    assert.equal(persistedTask?.status, "succeeded");
    await clientA.connect({ autoReconnect: false });
    assert.equal(center.hubs.isHubOnline(regA.hubId), true);
  } finally {
    clientA.disconnect();
    clientB.disconnect();
    await nodeA.daemon.close();
    await nodeB.daemon.close();
    await center.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("M3 Security Hardening: WSS ticket replay, cross-hub forbidden, oversize frame & expired task", async () => {
  const root = mkdtempSync(join(tmpdir(), "apid-center-sec-"));
  const centerDbPath = join(root, "center.db");
  const hubAHome = join(root, "hub-a");
  const hubBHome = join(root, "hub-b");
  const hubCHome = join(root, "hub-c");
  const federationId = randomUUID();

  const store = new SqliteFederationStore(centerDbPath);
  await store.init();
  await store.upsertAdmin("admin@example.com", hashAdminPassword("TestStrongPass!2026"));

  const center = await startFederationCenterServer(store, {
    host: "127.0.0.1",
    port: 0,
    domain: "127.0.0.1",
    baseUrl: "http://127.0.0.1",
    federationId,
    secureCookies: false,
  });
  const baseUrl = `http://127.0.0.1:${center.port}`;
  const nodeA = await setupLocalHubNode(hubAHome, "Hub-A", false);
  const nodeB = await setupLocalHubNode(hubBHome, "Hub-B", true);
  const nodeC = await setupLocalHubNode(hubCHome, "Hub-C Intruder", false);
  const clientA = new FederationCenterHubClient({ apidHome: hubAHome });
  const clientB = new FederationCenterHubClient({ apidHome: hubBHome });
  const clientC = new FederationCenterHubClient({ apidHome: hubCHome });

  try {
    const loginRes = await fetch(`${baseUrl}/v1/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@example.com", password: "TestStrongPass!2026" }),
    });
    const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0];
    const csrf = ((await loginRes.json()) as { admin: { csrf_token: string } }).admin.csrf_token;

    const mint = async (note: string) => {
      const r = await fetch(`${baseUrl}/v1/admin/enrollments`, {
        method: "POST",
        headers: { Cookie: cookie, "X-CSRF-Token": csrf, "Content-Type": "application/json" },
        body: JSON.stringify({ owner_id: "admin@example.com", note }),
      });
      return ((await r.json()) as { enrollment_token: string }).enrollment_token;
    };

    await clientA.register({ centerUrl: baseUrl, enrollmentToken: await mint("a"), hubName: "a" });
    await clientB.register({ centerUrl: baseUrl, enrollmentToken: await mint("b"), hubName: "b" });
    await clientC.register({ centerUrl: baseUrl, enrollmentToken: await mint("c"), hubName: "c" });

    // 1) 单次 WSS 票据不可重放
    const { wssTicket } = await clientA.authenticateSession();
    const ws1 = await connectWebSocketClient(`ws://127.0.0.1:${center.port}/v1/hubs/connect`, {
      headers: { Authorization: `Bearer ${wssTicket}` },
    });
    await assert.rejects(
      () =>
        connectWebSocketClient(`ws://127.0.0.1:${center.port}/v1/hubs/connect`, {
          headers: { Authorization: `Bearer ${wssTicket}` },
        }),
      /401/,
    );

    // 2) 发送超过 256 KiB 的超大 WSS 帧必须被服务端以 1009 断开
    const bigWs = await connectWebSocketClient(`ws://127.0.0.1:${center.port}/v1/hubs/connect`, {
      headers: { Authorization: `Bearer ${(await clientA.authenticateSession()).wssTicket}` },
      maxMessageBytes: 512 * 1024, // 放宽客户端发包限制以测试服务端拦截
    });
    const closedPromise = new Promise<number>((resolveClose) => {
      bigWs.on("close", (code: number) => resolveClose(code));
    });
    bigWs.sendText(JSON.stringify({ version: "1", message_id: randomUUID(), type: "heartbeat", payload: { pad: "X".repeat(270 * 1024) } }));
    const closeCode = await closedPromise;
    assert.equal(closeCode, 1009);
    ws1.close();

    // 3) 跨 Hub 越权查任务返回 403 + 超期离线任务标记 expired 且不执行
    await clientB.syncLocalCatalog();
    const disc = await clientA.discoverPublicAgents({ q: "python" });
    const svcId = disc.items[0].services[0].service_id;

    // Hub B 此时处于离线状态，Hub A 提交任务
    const submitted = await clientA.submitTask({
      serviceId: svcId,
      input: { code: "print('will expire')" },
      idempotencyKey: "sec_expire_1",
      deadlineSeconds: 5,
    });
    assert.equal(submitted.task.status, "queued");

    // Hub C 越权查询 Hub A -> Hub B 的任务必须返回 403
    const tokenC = await clientC.ensureApiToken();
    const snoopRes = await fetch(`${baseUrl}/v1/tasks/${submitted.task.task_id}`, {
      headers: { Authorization: `Bearer ${tokenC}` },
    });
    assert.equal(snoopRes.status, 403);

    // 模拟时间推进超过 deadline，触发过期扫描
    const futureIso = new Date(Date.now() + 30_000).toISOString();
    const expiredCount = await center.store.expireOverdueTasks(futureIso);
    assert.equal(expiredCount, 1);

    const expiredTask = await clientA.getTask(submitted.task.task_id);
    assert.equal(expiredTask.status, "expired");

    // Hub B 此时再上线，绝不执行已过期任务
    await clientB.connect({ autoReconnect: false });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(nodeB.getExecCount(), 0);
  } finally {
    clientA.disconnect();
    clientB.disconnect();
    clientC.disconnect();
    await nodeA.daemon.close();
    await nodeB.daemon.close();
    await nodeC.daemon.close();
    await center.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("L3_OWNER Private Same-Owner Routing: same owner succeeds, public directory hides it, other owner gets 403/404", async () => {
  const root = mkdtempSync(join(tmpdir(), "apid-center-l3-"));
  const store = new SqliteFederationStore(join(root, "center.db"));
  const center = await startFederationCenterServer(store, {
    host: "127.0.0.1",
    port: 0,
    domain: "127.0.0.1",
    baseUrl: "http://127.0.0.1",
    federationId: randomUUID(),
    federationName: "L3 Owner Private Test",
    secureCookies: false,
  });
  const baseUrl = `http://127.0.0.1:${center.port}`;
  await store.upsertAdmin("admin@example.com", hashAdminPassword("StrongPass123!"));

  const loginRes = await fetch(`${baseUrl}/v1/admin/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com", password: "StrongPass123!" }),
  });
  const cookie = (loginRes.headers.get("set-cookie") ?? "").split(";")[0];
  const csrf = ((await loginRes.json()) as { admin: { csrf_token: string } }).admin.csrf_token;

  const issueEnrollment = async (ownerId: string, note: string) => {
    const r = await fetch(`${baseUrl}/v1/admin/enrollments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf },
      body: JSON.stringify({ owner_id: ownerId, note }),
    });
    return ((await r.json()) as { enrollment_token: string }).enrollment_token;
  };

  // Home PC (alice) 发布 L3_OWNER owner-pi-worker
  const homeDir = join(root, "hub-home");
  const homePaths = ensureApidDirs(homeDir);
  const homeKeys = loadOrCreateKeyMaterial(homePaths);
  const homeDb = new ApidDatabase(homePaths.dbPath);
  const now = new Date().toISOString();
  homeDb.upsertIdentity({
    aid: homeKeys.aid,
    publicKeyPem: homeKeys.publicKeyPem,
    fingerprint: homeKeys.fingerprint,
    displayName: "Alice Home PC",
    headline: "Home Worker",
    bio: "",
    domains: ["coding"],
    languages: ["zh-CN"],
    status: "ready",
    keySource: "local_ed25519",
    createdAt: now,
    updatedAt: now,
  });
  homeDb.upsertRuntimeBinding({
    bindingId: "pi-owner-worker",
    aid: homeKeys.aid,
    runtimeType: "pi",
    maxIsolationTier: "L3_OWNER",
    profileDir: join(homePaths.runtimesDir, "pi-owner"),
    healthStatus: "healthy",
    lastCheckedAt: now,
  });
  const ownerTpl = loadTemplate("owner-pi-worker");
  homeDb.upsertService({
    serviceId: ownerTpl.manifest.serviceId,
    aid: homeKeys.aid,
    lifecycleState: "tested",
    acceptingTasks: false,
    activeVersion: 1,
    manifest: { ...ownerTpl.manifest, providerAid: homeKeys.aid },
    localPolicy: ownerTpl.localPolicy,
    createdAt: now,
    updatedAt: now,
  });
  homeDb.close();

  const homeSim = new SimulatedRuntimeExecutor("pi", "L3_OWNER");
  const homeDaemon = await startGatewayDaemon({
    apidHome: homeDir,
    customExecutors: { "pi-owner-worker": homeSim },
  });
  homeDaemon.gateway.publishService("owner-pi-worker");

  const laptopDir = join(root, "hub-laptop");
  const strangerDir = join(root, "hub-stranger");
  const laptopNode = await setupLocalHubNode(laptopDir, "Alice Laptop", false);
  const strangerNode = await setupLocalHubNode(strangerDir, "Bob Laptop", false);

  const clientHome = new FederationCenterHubClient({ apidHome: homeDir });
  const clientLaptop = new FederationCenterHubClient({ apidHome: laptopDir });
  const clientStranger = new FederationCenterHubClient({ apidHome: strangerDir });

  try {
    // 客户端故意传通用名 "my-hub" / 空串，服务端应强制优先采用令牌备注作为 Hub 正式名称
    const regHome = await clientHome.register({
      centerUrl: baseUrl,
      enrollmentToken: await issueEnrollment("alice@example.com", "alice-home"),
      hubName: "my-hub",
    });
    assert.equal(regHome.hubName, "alice-home");

    const regLaptop = await clientLaptop.register({
      centerUrl: baseUrl,
      enrollmentToken: await issueEnrollment("alice@example.com", "alice-laptop"),
      hubName: "",
    });
    assert.equal(regLaptop.hubName, "alice-laptop");

    const regStranger = await clientStranger.register({
      centerUrl: baseUrl,
      enrollmentToken: await issueEnrollment("bob@example.com", ""),
      hubName: "bob-fallback-name",
    });
    assert.equal(regStranger.hubName, "bob-fallback-name");

    await clientHome.syncLocalCatalog();
    await clientHome.connect({ autoReconnect: false });

    // 1) 公开目录必须完全不可见（零泄露）
    const pubDisc = await clientLaptop.discoverPublicAgents();
    assert.equal(pubDisc.items.length, 0);

    // 2) 同机主 Alice Laptop 可在私有目录发现、查看详情并成功调用 Home PC 的 L3_OWNER 服务
    const alicePriv = await clientLaptop.discoverOwnerPrivateAgents();
    assert.equal(alicePriv.items.length, 1);
    const l3SvcId = alicePriv.items[0].services[0].service_id;
    assert.equal(alicePriv.items[0].services[0].required_isolation_tier, "L3_OWNER");

    const inspected = await clientLaptop.getPublicService(l3SvcId);
    assert.equal(inspected.service_slug, "owner-pi-worker");

    const submitted = await clientLaptop.submitTask({
      serviceId: l3SvcId,
      input: { prompt: "检查仓库状态并汇报" },
      idempotencyKey: "alice_l3_1",
    });
    const finalTask = await clientLaptop.waitForTaskResult(submitted.task.task_id, 15_000);
    assert.equal(finalTask.status, "succeeded");
    assert.equal((finalTask.result as { status?: string })?.status, "completed");
    assert.ok(finalTask.receipt && typeof finalTask.receipt.signature === "string");

    // 3) 陌生机主 Bob 无法发现、无法 inspect（404）、无法调用（403）
    const bobPriv = await clientStranger.discoverOwnerPrivateAgents();
    assert.equal(bobPriv.items.length, 0);

    const bobToken = await clientStranger.ensureApiToken();
    const bobInspectRes = await fetch(`${baseUrl}/v1/services/${l3SvcId}`, {
      headers: { Authorization: `Bearer ${bobToken}` },
    });
    assert.equal(bobInspectRes.status, 404);

    const bobInvokeRes = await fetch(`${baseUrl}/v1/tasks`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bobToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        service_id: l3SvcId,
        idempotency_key: "bob_attack_1",
        input: { prompt: "steal files" },
      }),
    });
    assert.equal(bobInvokeRes.status, 403);
  } finally {
    clientHome.disconnect();
    clientLaptop.disconnect();
    clientStranger.disconnect();
    await homeDaemon.close();
    await laptopNode.daemon.close();
    await strangerNode.daemon.close();
    await center.close();
    rmSync(root, { recursive: true, force: true });
  }
});
