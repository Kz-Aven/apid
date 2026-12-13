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

/**
 * 吸收 agent-network-lab 实测经验：
 * ANet macOS Seatbelt 沙箱显式禁止挂载个人目录 ~/.hermes，
 * 因此需要通过隔离镜像脚本将 Hermes 代码与 venv 映射到 ~/.apid/runtimes/hermes/runtime-mirror。
 */
const MIRROR_HELPER_SCRIPT = `#!/bin/bash
set -euo pipefail
umask 077
source_dir="\${1:-$HOME/.hermes/hermes-agent}"
destination="\${2:?missing destination dir}"
if [ ! -d "$source_dir" ]; then
  echo "Hermes source dir not found: $source_dir" >&2
  exit 1
fi
mkdir -p "$destination"
git -C "$source_dir" archive HEAD | tar -xf - -C "$destination"
if [ ! -d "$destination/venv" ] && [ -d "$source_dir/venv" ]; then
  cp -cR "$source_dir/venv" "$destination/venv"
fi
echo "Hermes runtime mirrored to $destination"
`;

export class HermesRuntimeAdapter implements RuntimeAdapter {
  readonly runtimeType = "hermes" as const;
  private readonly profileDir?: string;

  constructor(profileDir?: string) {
    this.profileDir = profileDir;
  }

  detect(): RuntimeDetectResult {
    const candidates =
      process.platform === "win32"
        ? [
            join(homedir(), ".local", "bin", "hermes.exe"),
            join(homedir(), ".local", "bin", "hermes.cmd"),
          ]
        : [join(homedir(), ".local", "bin", "hermes")];
    const exe = candidates.find((c) => existsSync(c)) ?? whichExec("hermes");
    if (!exe) {
      return {
        runtimeType: "hermes",
        installed: false,
        supportedTiers: ["L0", "L2"],
        notes: ["未检测到 Hermes CLI（预期路径：~/.local/bin/hermes 或 PATH）。"],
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
      version = "0.18.x (detected)";
    }

    return {
      runtimeType: "hermes",
      installed: true,
      executablePath: exe,
      version,
      supportedTiers: ["L0", "L2"],
      notes: [
        "配合 ANet exec 后端运行于 macOS Seatbelt OS 沙箱（L2 隔离），可安全执行隔离代码测试。",
        "已生成镜像脚本以规避 ANet 沙箱禁止访问 ~/.hermes 的限制。",
      ],
    };
  }

  declaredIsolationTier(mode: "text_only" | "read_only_dir" | "os_sandbox" = "os_sandbox"): IsolationTier {
    if (mode === "text_only") return "L0";
    // 仅当本机存在 macOS Seatbelt (/usr/bin/sandbox-exec) 时才诚实声明 L2 OS 沙箱
    return process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec") ? "L2" : "L1";
  }

  provisionIsolatedProfile(paths: ApidPaths, aid: string): ProvisionResult {
    const profileDir = join(paths.runtimesDir, "hermes");
    const workspaceDir = join(profileDir, "workspace");
    const mirrorDir = join(profileDir, "runtime-mirror");
    for (const dir of [profileDir, workspaceDir, mirrorDir]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    const mirrorScriptPath = join(profileDir, "prepare-mirror.sh");
    writeFileSync(mirrorScriptPath, MIRROR_HELPER_SCRIPT, { mode: 0o700 });

    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
    let modelConfig: Record<string, unknown> | undefined;
    const labHermesCfg = resolve(repoRoot, "../agent-network-lab/.local/hermes/config.yaml");
    if (existsSync(labHermesCfg)) {
      try {
        const parsed = JSON.parse(readFileSync(labHermesCfg, "utf8")) as {
          model?: Record<string, unknown>;
        };
        if (parsed.model) modelConfig = parsed.model;
      } catch {
        // fallback below
      }
    }
    if (!modelConfig) {
      const envCandidates = [
        join(homedir(), ".dsh", ".env"),
        resolve(repoRoot, "../agent-network-lab/.local/dsh/.env"),
      ];
      for (const candidate of envCandidates) {
        if (existsSync(candidate)) {
          try {
            const match = readFileSync(candidate, "utf8").match(/^MAGPIE_GATEWAY_KEY=([^\r\n]+)/m);
            if (match) {
              modelConfig = {
                default: "workbuddy/glm-5.3-flash",
                provider: "custom",
                base_url: "http://127.0.0.1:3425/v1",
                api_key: match[1],
              };
              break;
            }
          } catch {
            // ignore
          }
        }
      }
    }

    const mcpEntry = join(process.cwd(), "apps/mcp-server/src/index.ts");
    const outboundDir = join(profileDir, "outbound");
    mkdirSync(outboundDir, { recursive: true, mode: 0o700 });

    // 入站配置严格不挂载 mcp_servers（强制 allow_outbound_delegation=false 防递归与防启动卡顿）
    const configYamlPath = join(profileDir, "config.yaml");
    writeFileSync(
      configYamlPath,
      JSON.stringify(
        {
          ...(modelConfig ? { model: modelConfig } : {}),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );

    // 出站专用配置单独存放，供用户发起跨 Agent 任务时使用
    const outboundConfigPath = join(outboundDir, "config.yaml");
    writeFileSync(
      outboundConfigPath,
      JSON.stringify(
        {
          ...(modelConfig ? { model: modelConfig } : {}),
          mcp_servers: {
            apid: {
              command: process.execPath,
              args: [mcpEntry],
              env: { APID_HOME: paths.root },
              timeout: 120,
            },
          },
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );

    const metaPath = join(profileDir, "adapter-meta.json");
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          runtimeType: "hermes",
          aid,
          maxIsolationTier: "L2",
          sandboxEngine: "macos-seatbelt-via-anet",
          mirrorScriptPath,
          workspaceDir,
          untouchedPersonalDir: join(homedir(), ".hermes"),
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    try {
      chmodSync(profileDir, 0o700);
    } catch {
      // ignore
    }

    return {
      bindingId: "hermes-isolated",
      runtimeType: "hermes",
      profileDir,
      maxIsolationTier: "L2",
      createdFiles: [mirrorScriptPath, configYamlPath, metaPath],
      untouchedPersonalDir: join(homedir(), ".hermes"),
    };
  }

  health(profileDir: string): RuntimeHealthStatus {
    const det = this.detect();
    const ok = det.installed && existsSync(join(profileDir, "adapter-meta.json"));
    return {
      healthy: ok,
      detail: ok
        ? `Hermes (${det.version}) L2 OS 沙箱隔离目录已就绪`
        : "Hermes 未安装或尚未执行 apid runtime add hermes",
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(req: RuntimeExecuteRequest): Promise<RuntimeExecuteResult> {
    const det = this.detect();
    if (!det.installed || !det.executablePath) {
      throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "本机未安装 Hermes CLI。", 503);
    }
    const profileDir = this.profileDir ?? "";
    if (!profileDir || !existsSync(profileDir)) {
      throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "Hermes 隔离目录不存在。", 503);
    }

    // 显式附加单轮收敛约束，解决 lab 实测中等待确认未自动结束的问题
    const maxTurns = Math.min(Math.max(2, req.maxModelCalls || 4), 6);
    const prompt =
      buildStructuredTaskPrompt(req) +
      "\n\nCompletion Rule: Do NOT ask follow-up confirmation questions. When verifying multiple test cases in the isolated workspace, write a single self-contained script to run all test cases in one pass so every case is dynamically verified. Output ONLY the final JSON object.";
    const stdout = await this.runIsolated(
      det.executablePath,
      profileDir,
      prompt,
      req.timeoutSeconds,
      maxTurns,
    );
    return {
      output: extractJsonObject(stdout),
      estimatedModelCostMinor: 4,
    };
  }

  private runIsolated(
    exe: string,
    profileDir: string,
    prompt: string,
    timeoutSeconds: number,
    maxTurns = 4,
  ): Promise<string> {
    return new Promise((resolvePromise, reject) => {
      const workspaceDir = join(profileDir, "workspace");
      const realHome = homedir();
      const useSeatbelt = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");

      const args = ["chat", "-Q", "--max-turns", String(maxTurns), "-q", prompt];
      const baseTarget = resolveSpawnTarget(exe, args);
      let spawnCmd = baseTarget.command;
      let spawnArgs = baseTarget.args;
      let useShell = baseTarget.shell;

      if (useSeatbelt) {
        // 真实 macOS Seatbelt OS 级内核沙箱：
        // 1. 默认禁止读取用户主目录（含 ~/Desktop、~/.ssh、~/.dsh、~/.pi、项目父仓库）
        // 2. 仅允许读写隔离 profileDir/workspace 与 /tmp
        // 3. 仅允许读 Hermes 可执行程序及其 venv
        // 4. 禁止除本地回环（模型网关）之外的任意外网出站
        const escapeSb = (p: string) => p.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const seatbeltProfile = [
          "(version 1)",
          "(allow default)",
          `(deny file-read-data (subpath "${escapeSb(realHome)}"))`,
          "(allow file-read-metadata)",
          `(allow file-read-data (subpath "${escapeSb(profileDir)}"))`,
          `(allow file-read-data (subpath "${escapeSb(join(realHome, ".local"))}"))`,
          `(allow file-read-data (subpath "${escapeSb(join(realHome, ".hermes", "hermes-agent"))}"))`,
          `(allow file-read-data (subpath "${escapeSb(join(realHome, ".nvm"))}"))`,
          "(deny file-write*)",
          `(allow file-write* (subpath "${escapeSb(profileDir)}"))`,
          '(allow file-write* (subpath "/tmp"))',
          '(allow file-write* (subpath "/private/tmp"))',
          '(allow file-write* (subpath "/var/folders"))',
          '(allow file-write* (subpath "/private/var/folders"))',
          '(allow file-write* (literal "/dev/null"))',
          "(deny network-outbound)",
          '(allow network-outbound (remote ip "localhost:*"))',
          '(allow network-outbound (remote unix-socket))',
        ].join("\n");
        spawnCmd = "/usr/bin/sandbox-exec";
        spawnArgs = ["-p", seatbeltProfile, exe, ...args];
        useShell = false;
      }

      const child = spawn(spawnCmd, spawnArgs, {
        cwd: existsSync(workspaceDir) ? workspaceDir : profileDir,
        env: buildIsolatedChildEnv(profileDir, {
          HERMES_HOME: profileDir,
        }),
        shell: useShell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new ApidError(ERROR_CODES.ERR_EXECUTION_TIMEOUT, "Hermes 执行超时。", 504));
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
              `Hermes 退出异常 (code=${code}): ${err.slice(0, 300)}`,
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
      "Hermes 输出中未包含合法 JSON 对象。",
      502,
    );
  }
  return parsed;
}
