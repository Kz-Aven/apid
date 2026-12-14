import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { installMcpForTargets } from "../src/mcp-installer.ts";
import {
  ApidDatabase,
  assertIsolationPublishGate,
  computeGatewayEndpoint,
  digestObject,
  ensureApidDirs,
  isGatewaySocketAvailable,
  isWindowsNamedPipePath,
  loadOrCreateKeyMaterial,
  signPayload,
} from "../../../packages/core/src/index.ts";
import {
  buildIsolatedChildEnv,
  resolveSpawnTarget,
} from "../../../packages/runtime-adapters/common/src/index.ts";
import {
  FederationCenterHubClient,
} from "../../../packages/network-drivers/federation-center/src/index.ts";
import { verifyReceiptIntegrity } from "../../mcp-server/src/index.ts";
import { startGatewayDaemon } from "../../daemon/src/server.ts";
import { startLocalWebServer } from "../../local-web/src/server.ts";

test("installMcpForTargets backs up configs, preserves existing entries, and is idempotent", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "apid-mcp-install-"));
  try {
    // 1. 准备 Pi / Hermes / DSH 既有配置
    const piPath = join(fakeHome, ".pi", "agent", "mcp.json");
    mkdirSync(join(fakeHome, ".pi", "agent"), { recursive: true });
    writeFileSync(
      piPath,
      JSON.stringify(
        {
          mcpServers: {
            "shared-memory": { command: "/usr/bin/python3", args: ["/tmp/mem.py"] },
          },
        },
        null,
        2,
      ) + "\n",
    );

    const hermesPath = join(fakeHome, ".hermes", "config.yaml");
    mkdirSync(join(fakeHome, ".hermes"), { recursive: true });
    writeFileSync(
      hermesPath,
      [
        "model:",
        "  default: test-model",
        "mcp_servers:",
        "  shared-memory:",
        "    command: /usr/bin/python3",
        "    args:",
        "      - /tmp/mem.py",
        "logging:",
        "  level: info",
        "",
      ].join("\n"),
    );

    const dshDesktopPath = join(fakeHome, ".dsh", "profiles", "desktop", "cordis.patch.yml");
    mkdirSync(join(fakeHome, ".dsh", "profiles", "desktop"), { recursive: true });
    writeFileSync(
      dshDesktopPath,
      [
        "- id: agent-default-model",
        "  config:",
        "    provider: test",
        "- insert:",
        "    - id: shared-memory-mcp",
        '      name: "@deepseek-ai/dsh-mcp-client"',
        "      config:",
        '        serverName: "shared-memory"',
        '        transport: "stdio"',
        '        command: "/usr/bin/python3"',
        '        args: ["/tmp/mem.py"]',
        "",
      ].join("\n"),
    );

    const codexPath = join(fakeHome, ".codex", "config.toml");
    mkdirSync(join(fakeHome, ".codex"), { recursive: true });
    writeFileSync(
      codexPath,
      [
        'model = "gpt-5.4"',
        "",
        "[mcp_servers.shared_memory]",
        'command = "/usr/bin/python3"',
        'args = ["/tmp/mem.py"]',
        "",
      ].join("\n"),
    );

    const agyPath = join(fakeHome, ".gemini", "settings.json");
    mkdirSync(join(fakeHome, ".gemini"), { recursive: true });
    writeFileSync(
      agyPath,
      JSON.stringify(
        {
          mcpServers: {
            "shared-memory": { command: "/usr/bin/python3", args: ["/tmp/mem.py"] },
          },
        },
        null,
        2,
      ) + "\n",
    );

    const wbPath = join(fakeHome, ".workbuddy", "mcp.json");
    mkdirSync(join(fakeHome, ".workbuddy"), { recursive: true });
    writeFileSync(
      wbPath,
      JSON.stringify(
        {
          mcpServers: {
            "shared-memory": { command: "/usr/bin/python3", args: ["/tmp/mem.py"] },
          },
        },
        null,
        2,
      ) + "\n",
    );

    const opts = {
      nodePath: "/opt/node/bin/node",
      mcpServerEntry: "/opt/apid/apps/mcp-server/src/index.ts",
      apidHome: "/opt/apid/.apid",
      homeDir: fakeHome,
    };

    // 首次安装
    const first = installMcpForTargets("all", opts);
    assert.equal(first.find((r) => r.agent === "pi")?.action, "installed");
    assert.equal(first.find((r) => r.agent === "hermes")?.action, "installed");
    assert.equal(
      first.find((r) => r.configPath === dshDesktopPath)?.action,
      "installed",
    );
    assert.equal(first.find((r) => r.agent === "codex")?.action, "installed");
    assert.equal(first.find((r) => r.agent === "antigravity")?.action, "installed");
    assert.equal(first.find((r) => r.agent === "workbuddy")?.action, "installed");

    // 核查备份与内容保留
    assert.ok(existsSync(`${piPath}.bak-before-apid-mcp`));
    assert.ok(existsSync(`${hermesPath}.bak-before-apid-mcp`));
    assert.ok(existsSync(`${dshDesktopPath}.bak-before-apid-mcp`));
    assert.ok(existsSync(`${codexPath}.bak-before-apid-mcp`));
    assert.ok(existsSync(`${agyPath}.bak-before-apid-mcp`));
    assert.ok(existsSync(`${wbPath}.bak-before-apid-mcp`));

    const piJson = JSON.parse(readFileSync(piPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; toolExposure?: Record<string, string> }>;
    };
    assert.ok(piJson.mcpServers["shared-memory"], "Pi existing MCP preserved");
    assert.equal(piJson.mcpServers.apid.command, "/opt/node/bin/node");
    assert.deepEqual(piJson.mcpServers.apid.args, [
      "/opt/apid/apps/mcp-server/src/index.ts",
      "--apid-home",
      "/opt/apid/.apid",
    ]);
    assert.equal(piJson.mcpServers.apid.toolExposure?.apid_discover_services, "direct");

    const hermesText = readFileSync(hermesPath, "utf8");
    assert.ok(hermesText.includes("shared-memory:"));
    assert.ok(hermesText.includes("  apid:"));
    assert.ok(hermesText.includes("logging:\n  level: info"));

    const dshText = readFileSync(dshDesktopPath, "utf8");
    assert.ok(dshText.includes("shared-memory-mcp"));
    assert.ok(dshText.includes("# apid-mcp:start"));
    assert.ok(dshText.includes('serverName: "apid"'));

    const codexText = readFileSync(codexPath, "utf8");
    assert.ok(codexText.includes("[mcp_servers.shared_memory]"));
    assert.ok(codexText.includes("[mcp_servers.apid]"));

    const agyJson = JSON.parse(readFileSync(agyPath, "utf8")) as { mcpServers: Record<string, { command: string }> };
    assert.ok(agyJson.mcpServers["shared-memory"]);
    assert.equal(agyJson.mcpServers.apid.command, "/opt/node/bin/node");

    const wbJson = JSON.parse(readFileSync(wbPath, "utf8")) as { mcpServers: Record<string, { command: string }> };
    assert.ok(wbJson.mcpServers["shared-memory"]);
    assert.equal(wbJson.mcpServers.apid.command, "/opt/node/bin/node");

    // 幂等二次运行：应走 updated 且不产生重复块
    const second = installMcpForTargets("all", {
      ...opts,
      apidHome: "/opt/apid/.apid-v2",
    });
    assert.equal(second.find((r) => r.agent === "pi")?.action, "updated");
    assert.equal(second.find((r) => r.agent === "hermes")?.action, "updated");
    assert.equal(second.find((r) => r.configPath === dshDesktopPath)?.action, "updated");
    assert.equal(second.find((r) => r.agent === "codex")?.action, "updated");
    assert.equal(second.find((r) => r.agent === "antigravity")?.action, "updated");
    assert.equal(second.find((r) => r.agent === "workbuddy")?.action, "updated");

    const hermesText2 = readFileSync(hermesPath, "utf8");
    assert.equal(hermesText2.match(/^  apid:/gm)?.length, 1);
    assert.ok(hermesText2.includes("/opt/apid/.apid-v2"));

    const dshText2 = readFileSync(dshDesktopPath, "utf8");
    assert.equal(dshText2.match(/# apid-mcp:start/g)?.length, 1);
    assert.ok(dshText2.includes("/opt/apid/.apid-v2"));

    const codexText2 = readFileSync(codexPath, "utf8");
    assert.equal(codexText2.match(/\[mcp_servers\.apid\]/g)?.length, 1);
    assert.ok(codexText2.includes("/opt/apid/.apid-v2"));
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("apid-mcp stdio server supports JSONL and Content-Length framing with --apid-home", async () => {
  const tmpApidHome = mkdtempSync(join(tmpdir(), "apid-mcp-stdio-"));
  const mcpEntry = resolve("apps/mcp-server/src/index.ts");

  const runExchange = (framing: "jsonl" | "content-length") =>
    new Promise<Array<Record<string, unknown>>>((resolveExchange, rejectExchange) => {
      const child = spawn(process.execPath, [mcpEntry, "--apid-home", tmpApidHome], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const responses: Array<Record<string, unknown>> = [];
      let raw = Buffer.alloc(0);
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectExchange(new Error(`Timeout waiting for ${framing} MCP response`));
      }, 10_000);

      const send = (msg: Record<string, unknown>) => {
        const text = JSON.stringify(msg);
        if (framing === "content-length") {
          child.stdin.write(`Content-Length: ${Buffer.byteLength(text, "utf8")}\r\n\r\n${text}`);
        } else {
          child.stdin.write(`${text}\n`);
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        raw = Buffer.concat([raw, chunk]);
        if (framing === "jsonl") {
          while (true) {
            const nl = raw.indexOf(0x0a);
            if (nl === -1) break;
            const line = raw.subarray(0, nl).toString("utf8").trim();
            raw = raw.subarray(nl + 1);
            if (line) responses.push(JSON.parse(line));
          }
        } else {
          while (true) {
            const sep = raw.indexOf("\r\n\r\n");
            if (sep === -1) break;
            const header = raw.subarray(0, sep).toString("ascii");
            const len = Number(header.match(/Content-Length:\s*(\d+)/i)?.[1] ?? 0);
            if (raw.length < sep + 4 + len) break;
            const body = raw.subarray(sep + 4, sep + 4 + len).toString("utf8");
            raw = raw.subarray(sep + 4 + len);
            responses.push(JSON.parse(body));
          }
        }

        if (responses.length >= 3) {
          clearTimeout(timer);
          child.kill("SIGTERM");
          resolveExchange(responses);
        }
      });

      child.on("error", (err) => {
        clearTimeout(timer);
        rejectExchange(err);
      });

      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "apid_my_status", arguments: {} },
      });
    });

  try {
    for (const mode of ["jsonl", "content-length"] as const) {
      const res = await runExchange(mode);
      assert.equal(res[0].id, 1);
      assert.equal((res[0].result as { serverInfo: { name: string } }).serverInfo.name, "apid-mcp");
      const tools = (res[1].result as { tools: Array<{ name: string }> }).tools;
      assert.ok(tools.some((t) => t.name === "apid_discover_services"));
      assert.ok(tools.some((t) => t.name === "apid_invoke_service"));
      const statusText = (res[2].result as { content: Array<{ text: string }> }).content[0].text;
      const statusObj = JSON.parse(statusText) as { apidHome: string };
      assert.equal(statusObj.apidHome, tmpApidHome);
    }
  } finally {
    rmSync(tmpApidHome, { recursive: true, force: true });
  }
});

test("buildCatalogFromLocalDb excludes private_trust_only services from public federation center", () => {
  const tmpApidHome = mkdtempSync(join(tmpdir(), "apid-catalog-filter-"));
  try {
    const paths = ensureApidDirs(tmpApidHome);
    const db = new ApidDatabase(paths.dbPath);
    const keys = loadOrCreateKeyMaterial(paths);
    const now = new Date().toISOString();
    db.upsertIdentity({
      aid: keys.aid,
      publicKeyPem: keys.publicKeyPem,
      fingerprint: keys.fingerprint,
      displayName: "Catalog Filter Test",
      headline: "Test",
      bio: "",
      domains: ["test"],
      languages: ["zh-CN"],
      status: "ready",
      keySource: keys.keySource,
      createdAt: now,
      updatedAt: now,
    });

    const baseLimits = {
      maxInputBytes: 8192,
      maxOutputBytes: 8192,
      timeoutSeconds: 60,
      rateLimitPerCallerPerMin: 10,
    };
    const basePolicy = {
      runtimeBinding: "pi-isolated",
      acceptMode: "auto_trusted_and_federated" as const,
      maxConcurrency: 1,
      dailyTaskCap: 50,
      maxModelCallsPerTask: 3,
      maxModelCostMinor: 50,
      modelCostCurrency: "USD_CENT" as const,
      dailyModelBudgetMinor: 300,
      allowOutboundDelegation: false,
      maxInboundHopCount: 3,
      knowledgePackRefs: [],
      redactOutputPatterns: [],
    };

    // 1. federated 服务（应同步）
    db.upsertService({
      serviceId: "python-code-review",
      aid: keys.aid,
      activeVersion: 1,
      lifecycleState: "published",
      acceptingTasks: true,
      manifest: {
        schemaVersion: "0.3",
        serviceId: "python-code-review",
        version: 1,
        name: "Python Review",
        summary: "Review",
        tags: ["python"],
        languages: ["zh-CN"],
        mode: "sync_or_async",
        requiredIsolationTier: "L0",
        inputSchema: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
        outputSchema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
        limits: baseLimits,
        pricing: { mode: "free", amountMinor: 0, currency: "NONE" },
        visibility: "federated",
      },
      localPolicy: basePolicy,
      createdAt: now,
      updatedAt: now,
    });

    // 2. private_trust_only 私有服务（不应泄露到公网目录）
    db.upsertService({
      serviceId: "text-analyzer",
      aid: keys.aid,
      activeVersion: 1,
      lifecycleState: "published",
      acceptingTasks: true,
      manifest: {
        schemaVersion: "0.3",
        serviceId: "text-analyzer",
        version: 1,
        name: "Text Analyzer",
        summary: "Analyze text",
        tags: ["text"],
        languages: ["zh-CN"],
        mode: "sync_or_async",
        requiredIsolationTier: "L1",
        inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        outputSchema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
        limits: baseLimits,
        pricing: { mode: "free", amountMinor: 0, currency: "NONE" },
        visibility: "private_trust_only",
      },
      localPolicy: { ...basePolicy, runtimeBinding: "dsh-isolated", acceptMode: "auto_trusted" },
      createdAt: now,
      updatedAt: now,
    });
    db.close();

    const client = new FederationCenterHubClient({ apidHome: tmpApidHome });
    const catalog = client.buildCatalogFromLocalDb();
    assert.equal(catalog.length, 1);
    const slugs = catalog[0].services.map((s) => s.service_slug);
    assert.deepEqual(slugs, ["python-code-review"]);
  } finally {
    rmSync(tmpApidHome, { recursive: true, force: true });
  }
});

test("verifyReceiptIntegrity validates digests and Ed25519 signature and detects tampering", () => {
  const tmpApidHome = mkdtempSync(join(tmpdir(), "apid-receipt-verify-"));
  try {
    const paths = ensureApidDirs(tmpApidHome);
    const keys = loadOrCreateKeyMaterial(paths);
    const input = { code: "print(1 + 1)" };
    const output = { summary: "ok", findings: [], severity_counts: { high: 0, medium: 0, low: 0 } };
    const unsigned = {
      receiptId: "rcpt_test_123",
      taskId: "tsk_test_123",
      serviceId: "python-code-review",
      serviceVersion: 1,
      providerAid: keys.aid,
      callerAid: "aid_caller",
      status: "delivered",
      inputDigest: digestObject(input),
      outputDigest: digestObject(output),
      completedAt: new Date().toISOString(),
    };
    const signature = signPayload(unsigned, keys.privateKeyPem);
    const receipt = { ...unsigned, signature };

    // 1. 正常验证通过
    const okRes = verifyReceiptIntegrity({
      receipt,
      input,
      output,
      knownPublicKeysByAid: { [keys.aid]: keys.publicKeyPem },
    });
    assert.equal(okRes.hasReceipt, true);
    assert.equal(okRes.inputDigestMatches, true);
    assert.equal(okRes.outputDigestMatches, true);
    assert.equal(okRes.signatureVerified, true);

    // 2. 输出被篡改时立即检出
    const tamperedOut = verifyReceiptIntegrity({
      receipt,
      input,
      output: { ...output, summary: "tampered" },
      knownPublicKeysByAid: { [keys.aid]: keys.publicKeyPem },
    });
    assert.equal(tamperedOut.outputDigestMatches, false);

    // 3. 签名被篡改时立即检出
    const tamperedSig = verifyReceiptIntegrity({
      receipt: { ...receipt, signature: "ed25519:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==" },
      input,
      output,
      knownPublicKeysByAid: { [keys.aid]: keys.publicKeyPem },
    });
    assert.equal(tamperedSig.signatureVerified, false);

    // 4. 远端公钥缺失时如实标注，不误报通过
    const remoteNoKey = verifyReceiptIntegrity({
      receipt,
      input,
      output,
      knownPublicKeysByAid: {},
    });
    assert.equal(remoteNoKey.inputDigestMatches, true);
    assert.equal(remoteNoKey.outputDigestMatches, true);
    assert.equal(remoteNoKey.signatureVerified, "remote_public_key_unavailable");
  } finally {
    rmSync(tmpApidHome, { recursive: true, force: true });
  }
});

test("Windows cross-platform helpers: named pipe endpoint, ready marker, .cmd shim unwrapping, and isolated env", () => {
  // 1. Named pipe endpoint determinism & case-insensitivity on win32
  const pipeA = computeGatewayEndpoint("C:\\Users\\Alice\\.apid", "C:\\Users\\Alice\\.apid\\run", "win32");
  const pipeB = computeGatewayEndpoint("c:\\users\\alice\\.apid", "c:\\users\\alice\\.apid\\run", "win32");
  assert.ok(isWindowsNamedPipePath(pipeA));
  assert.match(pipeA, /^\\\\\.\\pipe\\apid-[0-9a-f]{16}$/);
  assert.equal(pipeA, pipeB);

  const posixSock = computeGatewayEndpoint("/tmp/.apid", "/tmp/.apid/run", "darwin");
  assert.equal(isWindowsNamedPipePath(posixSock), false);
  assert.ok(posixSock.endsWith("gateway.sock"));

  // 2. Named pipe readiness uses gateway.ready marker file
  const tmpDir = mkdtempSync(join(tmpdir(), "apid-win-compat-"));
  try {
    const readyPath = join(tmpDir, "gateway.ready");
    assert.equal(
      isGatewaySocketAvailable({ gatewaySocketPath: pipeA, gatewayReadyPath: readyPath }),
      false,
    );
    writeFileSync(readyPath, '{"ok":true}\n');
    assert.equal(
      isGatewaySocketAvailable({ gatewaySocketPath: pipeA, gatewayReadyPath: readyPath }),
      true,
    );

    // 3. Unwrap standard npm .cmd shim to node + script with shell: false
    const binDir = join(tmpDir, "bin");
    const pkgDir = join(tmpDir, "pkg");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(pkgDir, { recursive: true });
    const fakeCliJs = join(pkgDir, "cli.js");
    writeFileSync(fakeCliJs, "console.log('ok');\n");
    const fakeCmd = join(binDir, "pi.cmd");
    writeFileSync(fakeCmd, '@ECHO off\r\n"%_prog%"  "%dp0%\\..\\pkg\\cli.js" %*\r\n');

    const unwrapped = resolveSpawnTarget(fakeCmd, ["--version"], "win32");
    assert.equal(unwrapped.command, process.execPath);
    assert.equal(unwrapped.shell, false);
    assert.deepEqual(unwrapped.args, [fakeCliJs, "--version"]);

    // Custom .cmd falls back to shell: true
    const customCmd = join(binDir, "custom.cmd");
    writeFileSync(customCmd, "@ECHO off\r\necho custom\r\n");
    const fallback = resolveSpawnTarget(customCmd, ["--version"], "win32");
    assert.equal(fallback.command, customCmd);
    assert.equal(fallback.shell, true);

    // 4. Isolated Windows child env preserves safe system vars and strips host secrets
    const winEnv = buildIsolatedChildEnv(
      "C:\\Users\\Alice\\.apid\\runtimes\\pi",
      { PI_CODING_AGENT_DIR: "C:\\Users\\Alice\\.apid\\runtimes\\pi" },
      "win32",
      {
        PATH: "C:\\Windows\\System32",
        SYSTEMROOT: "C:\\Windows",
        COMSPEC: "C:\\Windows\\System32\\cmd.exe",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        OPENAI_API_KEY: "sk-secret-must-not-leak",
        USERPROFILE: "C:\\Users\\Alice",
      },
    );
    assert.equal(winEnv.SYSTEMROOT, "C:\\Windows");
    assert.equal(winEnv.COMSPEC, "C:\\Windows\\System32\\cmd.exe");
    assert.equal(winEnv.USERPROFILE, "C:\\Users\\Alice\\.apid\\runtimes\\pi");
    assert.equal(winEnv.HOME, "C:\\Users\\Alice\\.apid\\runtimes\\pi");
    assert.equal(winEnv.OPENAI_API_KEY, undefined);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("L3_OWNER publish gate blocks public_directory and federated and allows private_trust_only", () => {
  // 允许：L3_OWNER + private_trust_only + auto_trusted
  assert.doesNotThrow(() =>
    assertIsolationPublishGate({
      runtimeActualTier: "L3_OWNER",
      serviceRequiredTier: "L3_OWNER",
      visibility: "private_trust_only",
      acceptMode: "auto_trusted",
    }),
  );

  // 禁止：L3_OWNER 面向 public_directory 或 federated
  assert.throws(
    () =>
      assertIsolationPublishGate({
        runtimeActualTier: "L3_OWNER",
        serviceRequiredTier: "L3_OWNER",
        visibility: "public_directory",
        acceptMode: "auto_trusted",
      }),
    /private_trust_only/,
  );
  assert.throws(
    () =>
      assertIsolationPublishGate({
        runtimeActualTier: "L3_OWNER",
        serviceRequiredTier: "L3_OWNER",
        visibility: "federated",
        acceptMode: "manual_only",
      }),
    /private_trust_only/,
  );

  // 解耦权限模型：授予 L3_OWNER 上限的助手可以按严格 L0 模式运行公开服务
  assert.doesNotThrow(() =>
    assertIsolationPublishGate({
      runtimeActualTier: "L3_OWNER",
      serviceRequiredTier: "L0",
      visibility: "public_directory",
      acceptMode: "auto_all",
    }),
  );

  // 禁止：低权限上限（L0）的助手越权执行高权限服务（L2 / L3_OWNER）
  assert.throws(
    () =>
      assertIsolationPublishGate({
        runtimeActualTier: "L0",
        serviceRequiredTier: "L2",
        visibility: "federated",
        acceptMode: "auto_trusted_and_federated",
      }),
    /上限/,
  );
  assert.throws(
    () =>
      assertIsolationPublishGate({
        runtimeActualTier: "L0",
        serviceRequiredTier: "L3_OWNER",
        visibility: "private_trust_only",
        acceptMode: "auto_trusted",
      }),
    /上限/,
  );
});

test("Local Web Console configurable APIs: custom service create, update, isolation gate, and self-evident UI", async () => {
  const tmpApidHome = mkdtempSync(join(tmpdir(), "apid-web-config-"));
  const paths = ensureApidDirs(tmpApidHome);
  const keys = loadOrCreateKeyMaterial(paths);
  const db = new ApidDatabase(paths.dbPath);
  const now = new Date().toISOString();
  db.upsertIdentity({
    aid: keys.aid,
    publicKeyPem: keys.publicKeyPem,
    fingerprint: keys.fingerprint,
    displayName: "测试工作站",
    headline: "个人助手节点",
    bio: "",
    domains: ["writing"],
    languages: ["zh-CN"],
    status: "ready",
    keySource: keys.keySource,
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
  db.close();

  const daemon = await startGatewayDaemon({
    apidHome: tmpApidHome,
    simulatedRuntimes: true,
    centerControl: {
      getStatus: () => ({ connected: true, hubId: "hub-local-1", hubName: "mac-local" }),
      getHubNameMap: () => ({
        "hub-local-1": "mac-local",
        "hub-remote-win": "windows-pi-hub",
      }),
    },
  });
  const web = await startLocalWebServer({ apidHome: tmpApidHome, port: 0 });
  const baseUrl = `http://${web.host}:${web.port}`;
  const headers = { "X-Apid-Token": web.token, "Content-Type": "application/json" };

  try {
    // 1. HTML 页面可渲染且包含自明性中文标签
    const htmlRes = await fetch(`${baseUrl}/?token=${encodeURIComponent(web.token)}`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes("我的 Hub 管理台"));
    assert.ok(html.includes("安全文字模式"));
    assert.ok(html.includes("整机全权模式"));
    assert.ok(html.includes("接收一段文字"));

    // 2. overview 包含 6 类本机助手探测结果与内置 templates
    const ovRes = await fetch(`${baseUrl}/api/overview`, { headers });
    assert.equal(ovRes.status, 200);
    const ov = (await ovRes.json()) as {
      detectedAgents: Array<{ runtimeType: string }>;
      templates: unknown[];
      tasks: Array<{ sourceType?: string; sourceLabel?: string }>;
    };
    assert.equal(ov.detectedAgents.length, 6);
    assert.deepEqual(
      ov.detectedAgents.map((a) => a.runtimeType),
      ["pi", "dsh", "hermes", "codex", "antigravity", "workbuddy"],
    );
    assert.ok(ov.templates.length >= 4);

    // 3. 简易模式新建自定义服务（自动自测 + 发布）
    const createRes = await fetch(`${baseUrl}/api/service/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "PRD 文档评审助手",
        summary: "检查产品需求文档中的逻辑缺漏和边界条件。",
        runtimeBinding: "pi-isolated",
        requiredIsolationTier: "L0",
        visibility: "federated",
        acceptMode: "auto_trusted_and_federated",
        inputPreset: "text",
        dailyTaskCap: 80,
        dailyModelBudgetMinor: 400,
        autoTestAndPublish: true,
      }),
    });
    assert.equal(createRes.status, 200);
    const created = (await createRes.json()) as {
      ok: boolean;
      service: { serviceId: string; lifecycleState: string; activeVersion: number; acceptingTasks: boolean };
    };
    assert.equal(created.ok, true);
    assert.equal(created.service.lifecycleState, "published");
    assert.equal(created.service.acceptingTasks, true);
    assert.equal(created.service.activeVersion, 1);

    // 3.5. 权限解耦：将 Pi 权限上限提升到 L2 后，Pi 可以直接创建并运行 L2 独立沙箱服务
    const upgradePiRes = await fetch(`${baseUrl}/api/agent/enable`, {
      method: "POST",
      headers,
      body: JSON.stringify({ target: "pi", maxIsolationTier: "L2" }),
    });
    assert.equal(upgradePiRes.status, 200);
    const createPiSandboxRes = await fetch(`${baseUrl}/api/service/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Pi 沙箱代码验收",
        summary: "使用 Pi 在系统隔离沙箱内运行代码和验证脚本。",
        runtimeBinding: "pi-isolated",
        requiredIsolationTier: "L2",
        visibility: "federated",
        acceptMode: "auto_trusted_and_federated",
        inputPreset: "task",
        autoTestAndPublish: true,
      }),
    });
    assert.equal(createPiSandboxRes.status, 200);

    // 4. 编辑服务配置（名称与每日限额变更自动递增版本并重签）
    const updRes = await fetch(`${baseUrl}/api/service/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        serviceId: created.service.serviceId,
        name: "PRD 深度评审助手",
        dailyTaskCap: 150,
      }),
    });
    assert.equal(updRes.status, 200);
    const updated = (await updRes.json()) as {
      service: { activeVersion: number; manifest: { name: string }; localPolicy: { dailyTaskCap: number } };
    };
    assert.equal(updated.service.manifest.name, "PRD 深度评审助手");
    assert.equal(updated.service.activeVersion, 2);
    assert.equal(updated.service.localPolicy.dailyTaskCap, 150);

    // 5. 越界修改权限等级（L2 助手强改 L3_OWNER 公开）必须被门禁拦截
    const badRes = await fetch(`${baseUrl}/api/service/update`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        serviceId: created.service.serviceId,
        requiredIsolationTier: "L3_OWNER",
        visibility: "public_directory",
      }),
    });
    assert.equal(badRes.status, 403);

    // 6. 执行真实调用并校验执行记录包含清晰的「调用来源」字段（本机同 Hub + 联邦中心本机/外部 Hub）
    await daemon.gateway.invokeService({
      serviceId: created.service.serviceId,
      callerAid: keys.aid,
      idempotencyKey: "idem-local-src-1",
      traceHeader: { traceId: "trace-local-src-1", hopCount: 0, maxHops: 2, callerChain: [] },
      input: { text: "测试本机同 Hub 调用来源显示" },
    });
    await daemon.gateway.invokeService({
      serviceId: created.service.serviceId,
      callerAid: "hub:hub-local-1",
      idempotencyKey: "idem-center-self-1",
      traceHeader: { traceId: "trace-center-self-1", hopCount: 0, maxHops: 2, callerChain: [] },
      input: { text: "测试联邦中心本机 Hub 调用来源显示" },
    });
    await daemon.gateway.invokeService({
      serviceId: created.service.serviceId,
      callerAid: "hub:hub-remote-win",
      idempotencyKey: "idem-remote-src-1",
      traceHeader: { traceId: "trace-remote-src-1", hopCount: 0, maxHops: 2, callerChain: [] },
      input: { text: "测试联邦中心外部 Hub 调用来源显示" },
    });

    const ov2Res = await fetch(`${baseUrl}/api/overview`, { headers });
    assert.equal(ov2Res.status, 200);
    const ov2 = (await ov2Res.json()) as {
      tasks: Array<{ peerAid?: string; sourceType?: string; sourceLabel?: string }>;
    };
    const localTask = ov2.tasks.find((t) => t.peerAid === keys.aid);
    const centerSelfTask = ov2.tasks.find((t) => t.peerAid === "hub:hub-local-1");
    const remoteTask = ov2.tasks.find((t) => t.peerAid === "hub:hub-remote-win");
    assert.equal(localTask?.sourceType, "local_same_hub");
    assert.ok(localTask?.sourceLabel?.includes("本机同 Hub"));
    assert.equal(centerSelfTask?.sourceType, "center_same_hub");
    assert.ok(centerSelfTask?.sourceLabel?.includes("mac-local"));
    assert.equal(remoteTask?.sourceType, "center_remote_hub");
    assert.ok(remoteTask?.sourceLabel?.includes("windows-pi-hub"));
  } finally {
    await web.close();
    await daemon.close();
    rmSync(tmpApidHome, { recursive: true, force: true });
  }
});
