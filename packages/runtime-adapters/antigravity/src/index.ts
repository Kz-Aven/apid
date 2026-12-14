import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ApidError, ERROR_CODES, type IsolationTier } from "../../../schemas/src/index.ts";
import type {
  ApidPaths,
  RuntimeExecuteRequest,
  RuntimeExecuteResult,
} from "../../../core/src/index.ts";
import {
  buildStructuredTaskPrompt,
  extractLastJsonObject,
  resolveSpawnTarget,
  whichExec,
  type ProvisionResult,
  type RuntimeAdapter,
  type RuntimeDetectResult,
  type RuntimeHealthStatus,
} from "../../common/src/index.ts";

export class AntigravityRuntimeAdapter implements RuntimeAdapter {
  readonly runtimeType = "antigravity" as const;
  private readonly profileDir?: string;

  constructor(profileDir?: string) {
    this.profileDir = profileDir;
  }

  detect(): RuntimeDetectResult {
    const candidates =
      process.platform === "win32"
        ? [
            join(homedir(), ".local", "bin", "agy.exe"),
            join(homedir(), ".local", "bin", "agy.cmd"),
          ]
        : [
            join(homedir(), ".local", "bin", "agy"),
            "/opt/homebrew/bin/agy",
            "/usr/local/bin/agy",
          ];
    const exe = candidates.find((c) => existsSync(c)) ?? whichExec("agy");
    const appExists = process.platform === "darwin" && existsSync("/Applications/Antigravity.app");
    if (!exe && !appExists) {
      return {
        runtimeType: "antigravity",
        installed: false,
        supportedTiers: ["L0", "L1", "L2", "L3_OWNER"],
        notes: ["未检测到 Antigravity CLI（agy）或桌面应用。"],
      };
    }

    let version = appExists ? "Desktop App" : "installed";
    if (exe) {
      try {
        const target = resolveSpawnTarget(exe, ["--version"]);
        version =
          execFileSync(target.command, target.args, {
            encoding: "utf8",
            timeout: 4000,
            shell: target.shell,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
          })
            .trim()
            .split(/\r?\n/)[0] || version;
      } catch {
        version = "agy (detected)";
      }
    }

    return {
      runtimeType: "antigravity",
      installed: true,
      executablePath: exe ?? "/Applications/Antigravity.app",
      version,
      supportedTiers: ["L0", "L1", "L2", "L3_OWNER"],
      notes: [
        "支持 agy --print 非交互执行：L0/L1/L2 启用 --sandbox 沙箱保护，L3_OWNER 启用全权模式。",
      ],
    };
  }

  declaredIsolationTier(mode: "text_only" | "read_only_dir" | "os_sandbox" = "os_sandbox"): IsolationTier {
    if (mode === "text_only") return "L0";
    if (mode === "read_only_dir") return "L1";
    return "L2";
  }

  provisionIsolatedProfile(paths: ApidPaths, aid: string, grantedTier: IsolationTier = "L2"): ProvisionResult {
    const profileDir = join(paths.runtimesDir, "antigravity");
    const workspaceDir = join(profileDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

    const metaPath = join(profileDir, "adapter-meta.json");
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          runtimeType: "antigravity",
          aid,
          maxIsolationTier: grantedTier,
          untouchedPersonalDir: join(homedir(), ".gemini"),
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );

    return {
      bindingId: "antigravity-isolated",
      runtimeType: "antigravity",
      profileDir,
      maxIsolationTier: grantedTier,
      createdFiles: [metaPath],
      untouchedPersonalDir: join(homedir(), ".gemini"),
    };
  }

  health(profileDir: string): RuntimeHealthStatus {
    const det = this.detect();
    const ok = det.installed && existsSync(join(profileDir, "adapter-meta.json"));
    return {
      healthy: ok,
      detail: ok ? `Antigravity (${det.version}) 已就绪` : "Antigravity 未安装或尚未启用",
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(req: RuntimeExecuteRequest): Promise<RuntimeExecuteResult> {
    const det = this.detect();
    if (!det.installed || !det.executablePath || det.executablePath.endsWith(".app")) {
      throw new ApidError(
        ERROR_CODES.ERR_RUNTIME_UNAVAILABLE,
        "未检测到 Antigravity CLI（agy），请先安装 agy 命令行工具。",
        503,
      );
    }
    const profileDir = this.profileDir ?? "";
    const workspaceDir = profileDir ? join(profileDir, "workspace") : process.cwd();
    const isOwner = req.requiredIsolationTier === "L3_OWNER";
    const rawCwd = typeof req.input.cwd === "string" ? req.input.cwd.trim() : "";
    const workingDir =
      isOwner && rawCwd && existsSync(rawCwd)
        ? rawCwd
        : isOwner
          ? homedir()
          : existsSync(workspaceDir)
            ? workspaceDir
            : profileDir || process.cwd();

    const prompt = isOwner
      ? [
          `你正在作为机主本人的全权远程工作节点（Antigravity L3_OWNER，taskId=${req.taskId}）执行任务。`,
          `工作目录：${workingDir}`,
          `完成后请尽量在末尾输出符合以下格式的 JSON：${JSON.stringify(req.outputSchema)}`,
          `\n[机主任务指令]\n${String(req.input.prompt ?? "")}`,
        ].join("\n")
      : buildStructuredTaskPrompt(req);

    const agyArgs = isOwner
      ? ["--dangerously-skip-permissions", "--output-format", "text", "-p", prompt]
      : ["--sandbox", "--disable-slash-commands", "--output-format", "text", "-p", prompt];

    const target = resolveSpawnTarget(det.executablePath, agyArgs);
    const stdout = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(target.command, target.args, {
        cwd: workingDir,
        env: { ...process.env },
        shell: target.shell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new ApidError(ERROR_CODES.ERR_EXECUTION_TIMEOUT, "Antigravity 执行超时。", 504));
      }, req.timeoutSeconds * 1000);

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
              `Antigravity 退出异常 (code=${code}): ${err.slice(0, 350)}`,
              502,
            ),
          );
          return;
        }
        resolvePromise(out);
      });
    });

    const cleaned = stdout.replace(/\u001b\[[0-9;]*m/g, "").trim();
    const parsed = extractLastJsonObject(cleaned);
    if (parsed) {
      return { output: parsed, estimatedModelCostMinor: isOwner ? 10 : 4 };
    }
    if (isOwner) {
      return {
        output: {
          status: "completed",
          summary: cleaned.slice(0, 500) || "Antigravity 任务已完成。",
          output: cleaned.slice(0, 28_000) || "(无输出)",
          cwd: workingDir,
        },
        estimatedModelCostMinor: 10,
      };
    }
    throw new ApidError(
      ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED,
      "Antigravity 输出中未包含合法 JSON 对象。",
      502,
    );
  }
}
