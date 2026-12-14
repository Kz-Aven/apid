import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ERROR_CODES,
  type LocalExecutionPolicy,
  type Receipt,
  type ServiceManifest,
} from "../packages/schemas/src/index.ts";
import {
  ApidDatabase,
  ensureApidDirs,
  loadOrCreateKeyMaterial,
  verifyPayloadSignature,
  type RuntimeExecuteRequest,
  type RuntimeExecuteResult,
} from "../packages/core/src/index.ts";
import { SimulatedRuntimeExecutor } from "../packages/runtime-adapters/common/src/index.ts";
import { startGatewayDaemon } from "../apps/daemon/src/server.ts";
import { startLocalWebServer } from "../apps/local-web/src/server.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..");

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

async function runV02Evals(): Promise<void> {
  const evalRoot = mkdtempSync(join(tmpdir(), "apid-v02-"));
  let execCount = 0;
  let lastInjectedSnippets: string[] = [];

  const baseSim = new SimulatedRuntimeExecutor("pi", "L0");
  const spyExecutor = {
    runtimeType: "pi",
    async execute(req: RuntimeExecuteRequest): Promise<RuntimeExecuteResult> {
      execCount++;
      lastInjectedSnippets = [...req.knowledgeSnippets];
      return baseSim.execute(req);
    },
  };

  try {
    const paths = ensureApidDirs(evalRoot);
    const keys = loadOrCreateKeyMaterial(paths);
    const db = new ApidDatabase(paths.dbPath);
    const now = new Date().toISOString();

    db.upsertIdentity({
      aid: keys.aid,
      publicKeyPem: keys.publicKeyPem,
      fingerprint: keys.fingerprint,
      displayName: "V0.2 Governance Node",
      headline: "人工审批 + 知识包 + 本地 4 页控制台验证节点",
      bio: "自动化验证 V0.2 全部治理能力。",
      domains: ["governance", "python"],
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

    const pyTpl = loadTemplate("python-code-review");
    db.upsertService({
      serviceId: pyTpl.manifest.serviceId,
      aid: keys.aid,
      lifecycleState: "tested",
      acceptingTasks: false,
      activeVersion: 1,
      manifest: {
        ...pyTpl.manifest,
        providerAid: keys.aid,
        limits: { ...pyTpl.manifest.limits, rateLimitPerCallerPerMin: 200 },
      },
      localPolicy: {
        ...pyTpl.localPolicy,
        acceptMode: "manual_only",
        dailyTaskCap: 100,
        dailyModelBudgetMinor: 100, // 允许 50 次（每次成本 2），第 51 次熔断
        maxConcurrency: 4,
      },
      createdAt: now,
      updatedAt: now,
    });
    db.close();

    const daemon = await startGatewayDaemon({
      apidHome: evalRoot,
      customExecutors: { "pi-isolated": spyExecutor },
    });
    daemon.gateway.publishService("python-code-review");

    const web = await startLocalWebServer({
      apidHome: evalRoot,
      port: 0, // 自动分配临时回环端口
    });

    const checks: Array<{ id: string; name: string; status: "PASS"; evidence: Record<string, unknown> }> = [];

    try {
      const baseUrl = `http://${web.host}:${web.port}`;
      const authHeaders = {
        "X-Apid-Token": web.token,
        "Content-Type": "application/json",
      };

      // V02-1: 本地 Web 控制台必须拒绝无 Token 请求，接受带 Token 请求
      const unauth = await fetch(`${baseUrl}/api/overview`);
      assert.equal(unauth.status, 401);

      const authRes = await fetch(`${baseUrl}/api/overview`, { headers: authHeaders });
      assert.equal(authRes.status, 200);
      const htmlRes = await fetch(`${baseUrl}/?token=${encodeURIComponent(web.token)}`);
      assert.equal(htmlRes.status, 200);
      const htmlText = await htmlRes.text();
      assert.equal(htmlText.includes("总览与联网"), true);
      assert.equal(htmlText.includes("本机助手"), true);
      assert.equal(htmlText.includes("对外服务"), true);
      assert.equal(htmlText.includes("来单与记录"), true);
      const cardRes = await fetch(`${baseUrl}/public-card?token=${encodeURIComponent(web.token)}`);
      assert.equal(cardRes.status, 200);
      checks.push({
        id: "V02-1",
        name: "本地 4 页 Web 控制台 127.0.0.1 Token 鉴权与页面渲染",
        status: "PASS",
        evidence: { unauthStatus: unauth.status, overviewStatus: authRes.status, port: web.port },
      });

      // V02-2: 通过 Web API 创建受控 Knowledge Pack 并绑定到服务
      const kpSave = await fetch(`${baseUrl}/api/knowledge/save`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          name: "python-rubric",
          content: "RULE-1: Flag os.system and eval as high risk.",
        }),
      });
      assert.equal(kpSave.status, 200);

      // 超过 8KB 的知识包必须被拒绝
      const kpOversize = await fetch(`${baseUrl}/api/knowledge/save`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ name: "too-big", content: "A".repeat(9000) }),
      });
      assert.equal(kpOversize.status, 400);

      const bindRes = await fetch(`${baseUrl}/api/service/action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          serviceId: "python-code-review",
          action: "update_policy",
          acceptMode: "manual_only",
          knowledgePackRefs: ["python-rubric"],
        }),
      });
      assert.equal(bindRes.status, 200);
      checks.push({
        id: "V02-2",
        name: "受控 Knowledge Pack 8KB 上限校验与服务绑定",
        status: "PASS",
        evidence: { savedPack: "python-rubric", oversizeStatus: kpOversize.status },
      });

      // V02-3: 人工审批接单队列（批准执行 + 注入知识包验证 + 拒绝销毁）
      const pending1 = await daemon.gateway.invokeService({
        serviceId: "python-code-review",
        callerAid: "aid_partner_b",
        callerScope: "federated",
        idempotencyKey: "v02_approve_1",
        traceHeader: { traceId: "trc_ap1", hopCount: 0, maxHops: 3, callerChain: [] },
        input: pyTpl.sampleInput,
      });
      assert.equal(pending1.task.state, "pending_approval");
      assert.equal(execCount, 0);

      const approveRes = await fetch(`${baseUrl}/api/task/approve`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ taskId: pending1.task.taskId }),
      });
      assert.equal(approveRes.status, 200);
      const approveData = (await approveRes.json()) as {
        task: { taskId: string; state: string };
        receipt: Receipt;
      };
      assert.equal(approveData.task.state, "delivered");
      assert.equal(execCount, 1);
      assert.equal(lastInjectedSnippets.some((s) => s.includes("RULE-1")), true);
      const { signature: sig1, ...unsigned1 } = approveData.receipt;
      assert.equal(verifyPayloadSignature(unsigned1, sig1, keys.publicKeyPem), true);

      const pending2 = await daemon.gateway.invokeService({
        serviceId: "python-code-review",
        callerAid: "aid_partner_b",
        callerScope: "federated",
        idempotencyKey: "v02_reject_2",
        traceHeader: { traceId: "trc_rj2", hopCount: 0, maxHops: 3, callerChain: [] },
        input: pyTpl.sampleInput,
      });
      assert.equal(pending2.task.state, "pending_approval");
      const rejectRes = await fetch(`${baseUrl}/api/task/reject`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ taskId: pending2.task.taskId, reason: "manual_policy_deny" }),
      });
      assert.equal(rejectRes.status, 200);
      const rejectData = (await rejectRes.json()) as { task: { state: string } };
      assert.equal(rejectData.task.state, "rejected");
      assert.equal(execCount, 1);
      checks.push({
        id: "V02-3",
        name: "人工审批队列批准/拒绝闭环与 Knowledge Pack 注入实测",
        status: "PASS",
        evidence: {
          approvedTaskId: pending1.task.taskId,
          receiptSignatureValid: true,
          knowledgePackInjected: true,
          rejectedTaskId: pending2.task.taskId,
        },
      });

      // V02-4: 切回自动接单，执行 50 次混合调用（49 次新任务 + 重复幂等重放）至日预算触顶（总计 50 次 = 100 USD_CENT），第 51 次触发熔断
      const switchAuto = await fetch(`${baseUrl}/api/service/action`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          serviceId: "python-code-review",
          action: "update_policy",
          acceptMode: "auto_trusted_and_federated",
        }),
      });
      assert.equal(switchAuto.status, 200);

      let replayHits = 0;
      for (let i = 2; i <= 50; i++) {
        const key = `v02_batch_${i}`;
        const input = { code: `def fn_${i}(x):\n    return x + ${i}\n` };
        const res = await daemon.gateway.invokeService({
          serviceId: "python-code-review",
          callerAid: "aid_partner_b",
          callerScope: "federated",
          idempotencyKey: key,
          traceHeader: { traceId: `trc_b_${i}`, hopCount: 0, maxHops: 3, callerChain: [] },
          input,
        });
        assert.equal(res.task.state, "delivered");
        // 每 10 次穿插一次幂等重放验证零重复执行
        if (i % 10 === 0) {
          const rep = await daemon.gateway.invokeService({
            serviceId: "python-code-review",
            callerAid: "aid_partner_b",
            callerScope: "federated",
            idempotencyKey: key,
            traceHeader: { traceId: `trc_b_rep_${i}`, hopCount: 0, maxHops: 3, callerChain: [] },
            input,
          });
          assert.equal(rep.replayed, true);
          assert.equal(rep.task.taskId, res.task.taskId);
          replayHits++;
        }
      }
      assert.equal(execCount, 50);

      // 第 51 次必须触顶熔断 ERR_BUDGET_EXCEEDED
      let budgetCode = "";
      try {
        await daemon.gateway.invokeService({
          serviceId: "python-code-review",
          callerAid: "aid_partner_b",
          callerScope: "federated",
          idempotencyKey: "v02_batch_51_over_budget",
          traceHeader: { traceId: "trc_b_51", hopCount: 0, maxHops: 3, callerChain: [] },
          input: { code: "print('over budget')" },
        });
      } catch (err) {
        budgetCode = (err as { code?: string }).code ?? "";
      }
      assert.equal(budgetCode, ERROR_CODES.ERR_BUDGET_EXCEEDED);
      assert.equal(execCount, 50);

      // 验证自动聚合的 receipt_observed 证据样本数 == 50
      const profile = daemon.gateway.buildSignedPublicProfile();
      const observedEv = profile.services[0]?.evidence.find((e) => e.evidenceType === "receipt_observed");
      assert.equal(observedEv?.sampleCount, 50);
      assert.equal(observedEv?.passRate, 1);

      checks.push({
        id: "V02-4",
        name: "连续 50 次混合调用零重复执行 + 预算触顶熔断 + 自动聚合 receipt_observed",
        status: "PASS",
        evidence: {
          totalUniqueExecutions: execCount,
          idempotentReplaysVerified: replayHits,
          overBudgetBlockedCode: budgetCode,
          observedEvidenceSamples: observedEv?.sampleCount,
        },
      });

      // V02-5: 一键总停机（Pause All）+ 恢复（Resume All）+ 联邦伙伴 Web 管理
      const pauseRes = await fetch(`${baseUrl}/api/identity/pause`, { method: "POST", headers: authHeaders });
      assert.equal(pauseRes.status, 200);
      let pausedErrCode = "";
      try {
        await daemon.gateway.invokeService({
          serviceId: "python-code-review",
          callerAid: "aid_partner_b",
          callerScope: "federated",
          idempotencyKey: "v02_while_paused",
          traceHeader: { traceId: "trc_p", hopCount: 0, maxHops: 3, callerChain: [] },
          input: pyTpl.sampleInput,
        });
      } catch (err) {
        pausedErrCode = (err as { code?: string }).code ?? "";
      }
      assert.equal(pausedErrCode, ERROR_CODES.ERR_SERVICE_PAUSED);

      const fedAdd = await fetch(`${baseUrl}/api/federation/add`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          hubAid: "aid_hub_machine_b",
          url: "https://mac-b.tailnet.ts.net",
          label: "mac-b",
        }),
      });
      assert.equal(fedAdd.status, 200);
      const fedPromote = await fetch(`${baseUrl}/api/federation/allow-delivery`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ hubAid: "aid_hub_machine_b" }),
      });
      assert.equal(fedPromote.status, 200);

      checks.push({
        id: "V02-5",
        name: "一键总停机生效与联邦两段式放行 Web 控制闭环",
        status: "PASS",
        evidence: { pausedErrCode, federationPromotedTo: "delivery" },
      });

      const reportDir = join(REPO_ROOT, "evals", "results");
      mkdirSync(reportDir, { recursive: true });
      const reportPath = join(reportDir, "v0.2-eval-report.json");
      const summary = {
        generatedAt: new Date().toISOString(),
        version: "0.2.0",
        total: checks.length,
        passed: checks.length,
        failed: 0,
        checks,
      };
      writeFileSync(reportPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
      console.log(JSON.stringify(summary, null, 2));
    } finally {
      await web.close();
      await daemon.close();
    }
  } finally {
    rmSync(evalRoot, { recursive: true, force: true });
  }
}

runV02Evals().catch((err) => {
  console.error(err);
  process.exit(1);
});
