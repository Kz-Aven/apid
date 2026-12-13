import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ApidError, ERROR_CODES, type IsolationTier } from "../../../schemas/src/index.ts";
import type {
  ApidPaths,
  RuntimeExecuteRequest,
  RuntimeExecuteResult,
} from "../../../core/src/index.ts";
import {
  buildIsolatedChildEnv,
  buildStructuredTaskPrompt,
  extractLastJsonObject,
  resolveSpawnTarget,
  whichExec,
  type ProvisionResult,
  type RuntimeAdapter,
  type RuntimeDetectResult,
  type RuntimeHealthStatus,
} from "../../common/src/index.ts";

const DEFAULT_DSH_BIN = "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";

/**
 * 吸收 agent-network-lab 实测经验：将 ANet 稳定会话 ID 映射为符合 UUIDv4 格式的 DSH contextId。
 */
export function mapAnetContextIdToDshUuid(rawContextId: string): string {
  const hex = createHash("sha256").update(`apid-dsh:${rawContextId}`).digest("hex");
  return hex
    .slice(0, 32)
    .replace(/^(........)(....).(...).(...)(............)$/, "$1-$2-4$3-8$4-$5");
}

export class DshRuntimeAdapter implements RuntimeAdapter {
  readonly runtimeType = "dsh" as const;
  private readonly profileDir?: string;

  constructor(profileDir?: string) {
    this.profileDir = profileDir;
  }

  detect(): RuntimeDetectResult {
    const exe = existsSync(DEFAULT_DSH_BIN) ? DEFAULT_DSH_BIN : whichExec("dsh");
    if (!exe) {
      return {
        runtimeType: "dsh",
        installed: false,
        supportedTiers: ["L0", "L1"],
        notes: ["未检测到 DeepSeek Harness CLI（预期路径：/Applications/DeepSeek Harness.app/...）。"],
      };
    }

    let version = "installed";
    try {
      const target = resolveSpawnTarget(exe, ["--version"]);
      version = execFileSync(target.command, target.args, {
        encoding: "utf8",
        timeout: 4000,
        shell: target.shell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      })
        .trim()
        .split(/\r?\n/)[0] || "installed";
    } catch {
      version = "0.2.x (detected)";
    }

    return {
      runtimeType: "dsh",
      installed: true,
      executablePath: exe,
      version,
      supportedTiers: ["L0", "L1"],
      notes: [
        "支持 L0 纯文本无工具模式与 L1 应用层 read-only 目录隔离（dsh-a2a-server）。",
        "已内置 ANet 会话 ID 到 UUIDv4 contextId 的确定性映射。",
      ],
    };
  }

  declaredIsolationTier(mode: "text_only" | "read_only_dir" | "os_sandbox" = "read_only_dir"): IsolationTier {
    return mode === "text_only" ? "L0" : "L1";
  }

  provisionIsolatedProfile(paths: ApidPaths, aid: string): ProvisionResult {
    const profileDir = join(paths.runtimesDir, "dsh");
    const workspaceDir = join(profileDir, "workspace");
    const checkpointsDir = join(profileDir, "checkpoints");
    const profilesWebDir = join(profileDir, "profiles", "web");
    const profilesHeadlessDir = join(profileDir, "profiles", "headless");

    for (const dir of [profileDir, workspaceDir, checkpointsDir, profilesWebDir, profilesHeadlessDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
    const envCandidates = [
      join(homedir(), ".dsh", ".env"),
      resolve(repoRoot, "../agent-network-lab/.local/dsh/.env"),
    ];
    let magpieLine = "";
    for (const candidate of envCandidates) {
      if (existsSync(candidate)) {
        try {
          const text = readFileSync(candidate, "utf8");
          const match = text.match(/^MAGPIE_GATEWAY_KEY=[^\r\n]+/m);
          if (match) {
            magpieLine = match[0];
            break;
          }
        } catch {
          // ignore
        }
      }
    }
    const createdFiles: string[] = [];
    if (magpieLine) {
      const envPath = join(profileDir, ".env");
      writeFileSync(envPath, `${magpieLine}\n`, { mode: 0o600 });
      createdFiles.push(envPath);
    }

    const mcpEntry = join(process.cwd(), "apps/mcp-server/src/index.ts");
    const modelPatches = [
      {
        id: "llm-pi-ai",
        name: "@deepseek-ai/dsh-llm-pi-ai",
        config: {
          providers: {
            magpie: {
              displayName: "Magpie",
              apiKeyEnv: "MAGPIE_GATEWAY_KEY",
              api: "openai-completions",
              baseURL: "http://127.0.0.1:3425/v1",
              models: [
                {
                  id: "workbuddy/deepseek-v4.1-flash",
                  name: "DeepSeek V4.1 Flash",
                  contextWindow: 1000000,
                  input: ["text"],
                },
              ],
            },
          },
        },
      },
      {
        id: "agent-default-model",
        config: { provider: "magpie", model: "workbuddy/deepseek-v4.1-flash" },
      },
    ];
    const inboundPatch = [
      ...modelPatches,
      {
        id: "apid-isolation-meta",
        config: {
          aid,
          isolation: {
            workspaceRoot: workspaceDir,
            privateRoot: checkpointsDir,
            execution: "read-only",
          },
          limits: {
            maxContextTurns: 1,
            maxModelCallsPerTask: 3,
            maxOutputTokens: 2048,
          },
        },
      },
    ];
    const headlessPatch = [...modelPatches];
    const outboundPatchPath = join(profileDir, "outbound-mcp.patch.json");
    writeFileSync(
      outboundPatchPath,
      JSON.stringify(
        [
          {
            insert: [
              {
                id: "apid-outbound-mcp",
                name: "@deepseek-ai/dsh-mcp-client",
                config: {
                  serverName: "apid",
                  transport: "stdio",
                  command: process.execPath,
                  args: [mcpEntry],
                  env: { APID_HOME: paths.root },
                },
              },
            ],
          },
        ],
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );

    const webPatchPath = join(profilesWebDir, "cordis.patch.yml");
    const headlessPatchPath = join(profilesHeadlessDir, "cordis.patch.yml");
    writeFileSync(webPatchPath, JSON.stringify(inboundPatch, null, 2) + "\n", { mode: 0o600 });
    writeFileSync(headlessPatchPath, JSON.stringify(headlessPatch, null, 2) + "\n", { mode: 0o600 });
    createdFiles.push(webPatchPath, headlessPatchPath, outboundPatchPath);

    const metaPath = join(profileDir, "adapter-meta.json");
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          runtimeType: "dsh",
          aid,
          maxIsolationTier: "L1",
          workspaceDir,
          untouchedPersonalDir: join(homedir(), ".dsh"),
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    createdFiles.push(metaPath);
    try {
      chmodSync(profileDir, 0o700);
    } catch {
      // ignore
    }

    return {
      bindingId: "dsh-isolated",
      runtimeType: "dsh",
      profileDir,
      maxIsolationTier: "L1",
      createdFiles,
      untouchedPersonalDir: join(homedir(), ".dsh"),
    };
  }

  health(profileDir: string): RuntimeHealthStatus {
    const det = this.detect();
    const ok = det.installed && existsSync(join(profileDir, "adapter-meta.json"));
    return {
      healthy: ok,
      detail: ok
        ? `DSH (${det.version}) 隔离目录已就绪（L0/L1）`
        : "DSH 未安装或尚未执行 apid runtime add dsh",
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(req: RuntimeExecuteRequest): Promise<RuntimeExecuteResult> {
    const det = this.detect();
    if (!det.installed || !det.executablePath) {
      throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "本机未安装 DSH CLI。", 503);
    }
    const profileDir = this.profileDir ?? "";
    if (!profileDir || !existsSync(profileDir)) {
      throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "DSH 隔离配置目录不存在。", 503);
    }

    const prompt = buildStructuredTaskPrompt(req);
    const stdout = await this.runHeadless(det.executablePath, profileDir, prompt, req.timeoutSeconds);
    const parsed = extractJsonObject(stdout);
    return {
      output: parsed,
      estimatedModelCostMinor: 3,
    };
  }

  private runHeadless(
    exe: string,
    profileDir: string,
    prompt: string,
    timeoutSeconds: number,
  ): Promise<string> {
    return new Promise((resolvePromise, reject) => {
      const workspaceDir = join(profileDir, "workspace");
      const target = resolveSpawnTarget(exe, ["headless", "-"]);
      const child = spawn(target.command, target.args, {
        cwd: existsSync(workspaceDir) ? workspaceDir : profileDir,
        env: buildIsolatedChildEnv(profileDir, {
          DSH_HOME: profileDir,
        }),
        shell: target.shell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.write(prompt);
      child.stdin.end();

      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new ApidError(ERROR_CODES.ERR_EXECUTION_TIMEOUT, "DSH 执行超时。", 504));
      }, timeoutSeconds * 1000);

      child.stdout.on("data", (d) => {
        out += String(d);
      });
      child.stderr.on("data", (d) => {
        err += String(d);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          reject(
            new ApidError(
              ERROR_CODES.ERR_EXECUTION_FAILED,
              `DSH 退出异常 (code=${code}): ${err.slice(0, 300)}`,
              502,
            ),
          );
          return;
        }
        resolvePromise(out);
      });
    });
  }
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const parsed = extractLastJsonObject(raw);
  if (!parsed) {
    throw new ApidError(
      ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
      "Runtime 输出中未包含合法 JSON 对象。",
      502,
    );
  }
  return parsed;
}
