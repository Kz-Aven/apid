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
  wrapWithMacOsSeatbelt,
  type ProvisionResult,
  type RuntimeAdapter,
  type RuntimeDetectResult,
  type RuntimeHealthStatus,
} from "../../common/src/index.ts";

export class CodexRuntimeAdapter implements RuntimeAdapter {
  readonly runtimeType = "codex" as const;
  private readonly profileDir?: string;

  constructor(profileDir?: string) {
    this.profileDir = profileDir;
  }

  detect(): RuntimeDetectResult {
    const candidates =
      process.platform === "win32"
        ? [
            join(homedir(), ".local", "bin", "codex.exe"),
            join(homedir(), ".local", "bin", "codex.cmd"),
          ]
        : [
            join(homedir(), ".local", "bin", "codex"),
            "/opt/homebrew/bin/codex",
            "/usr/local/bin/codex",
          ];
    const exe = candidates.find((c) => existsSync(c)) ?? whichExec("codex");
    if (!exe) {
      return {
        runtimeType: "codex",
        installed: false,
        supportedTiers: ["L0", "L1", "L2", "L3_OWNER"],
        notes: ["未检测到 Codex CLI（预期路径：~/.local/bin/codex 或 PATH）。"],
      };
    }

    let version = "installed";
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
          .split(/\r?\n/)[0] || "installed";
    } catch {
      version = "codex-cli (detected)";
    }

    return {
      runtimeType: "codex",
      installed: true,
      executablePath: exe,
      version,
      supportedTiers: ["L0", "L1", "L2", "L3_OWNER"],
      notes: [
        "支持按服务权限动态切换 Codex 原生沙箱：L0/L1（read-only）、L2（workspace-write + OS 沙箱）、L3_OWNER（danger-full-access）。",
      ],
    };
  }

  declaredIsolationTier(mode: "text_only" | "read_only_dir" | "os_sandbox" = "os_sandbox"): IsolationTier {
    if (mode === "text_only") return "L0";
    if (mode === "read_only_dir") return "L1";
    return "L2";
  }

  provisionIsolatedProfile(paths: ApidPaths, aid: string, grantedTier: IsolationTier = "L2"): ProvisionResult {
    const profileDir = join(paths.runtimesDir, "codex");
    const workspaceDir = join(profileDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

    const metaPath = join(profileDir, "adapter-meta.json");
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          runtimeType: "codex",
          aid,
          maxIsolationTier: grantedTier,
          untouchedPersonalDir: join(homedir(), ".codex"),
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );

    return {
      bindingId: "codex-isolated",
      runtimeType: "codex",
      profileDir,
      maxIsolationTier: grantedTier,
      createdFiles: [metaPath],
      untouchedPersonalDir: join(homedir(), ".codex"),
    };
  }

  health(profileDir: string): RuntimeHealthStatus {
    const det = this.detect();
    const ok = det.installed && existsSync(join(profileDir, "adapter-meta.json"));
    return {
      healthy: ok,
      detail: ok ? `Codex (${det.version}) 已就绪` : "Codex 未安装或尚未启用",
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(req: RuntimeExecuteRequest): Promise<RuntimeExecuteResult> {
    const det = this.detect();
    if (!det.installed || !det.executablePath) {
      throw new ApidError(ERROR_CODES.ERR_RUNTIME_UNAVAILABLE, "本机未安装 Codex CLI。", 503);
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

    const sandboxFlag =
      req.requiredIsolationTier === "L3_OWNER"
        ? "danger-full-access"
        : req.requiredIsolationTier === "L2"
          ? "workspace-write"
          : "read-only";

    const prompt = isOwner
      ? [
          `你正在作为机主本人的全权远程工作节点（Codex L3_OWNER，taskId=${req.taskId}）执行任务。`,
          `工作目录：${workingDir}`,
          `完成后请尽量在末尾返回符合以下格式的 JSON：${JSON.stringify(req.outputSchema)}`,
          `\n[机主任务指令]\n${String(req.input.prompt ?? "")}`,
        ].join("\n")
      : buildStructuredTaskPrompt(req);

    const codexArgs = [
      "exec",
      "--skip-git-repo-check",
      "-s",
      sandboxFlag,
      "-C",
      workingDir,
      "-",
    ];
    const target = resolveSpawnTarget(det.executablePath, codexArgs);
    let spawnCmd = target.command;
    let spawnArgs = target.args;
    let useShell = target.shell;

    if (req.requiredIsolationTier === "L2" && profileDir) {
      const sb = wrapWithMacOsSeatbelt(spawnCmd, spawnArgs, {
        profileDir,
        extraReadPaths: [join(homedir(), ".codex")],
      });
      spawnCmd = sb.command;
      spawnArgs = sb.args;
      if (sb.sandboxed) useShell = false;
    }

    const stdout = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: workingDir,
        env: { ...process.env },
        shell: useShell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      child.stdin.write(prompt);
      child.stdin.end();

      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new ApidError(ERROR_CODES.ERR_EXECUTION_TIMEOUT, "Codex 执行超时。", 504));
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
              `Codex 退出异常 (code=${code}): ${err.slice(0, 350)}`,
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
          summary: cleaned.slice(0, 500) || "Codex 任务已完成。",
          output: cleaned.slice(0, 28_000) || "(无输出)",
          cwd: workingDir,
        },
        estimatedModelCostMinor: 10,
      };
    }
    throw new ApidError(ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED, "Codex 输出中未包含合法 JSON 对象。", 502);
  }
}
