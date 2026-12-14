import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  supportsOsSandbox,
  whichExec,
  wrapWithMacOsSeatbelt,
  type ProvisionResult,
  type RuntimeAdapter,
  type RuntimeDetectResult,
  type RuntimeHealthStatus,
} from "../../common/src/index.ts";

const BUNDLED_MAC_CLI =
  "/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/bin/codebuddy";

function hasWorkBuddyApidMcp(): boolean {
  const mcpPath = join(homedir(), ".workbuddy", "mcp.json");
  if (!existsSync(mcpPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers?: Record<string, unknown> };
    return Boolean(parsed?.mcpServers && Object.prototype.hasOwnProperty.call(parsed.mcpServers, "apid"));
  } catch {
    return false;
  }
}

export class WorkBuddyRuntimeAdapter implements RuntimeAdapter {
  readonly runtimeType = "workbuddy" as const;
  private readonly profileDir?: string;

  constructor(profileDir?: string) {
    this.profileDir = profileDir;
  }

  private resolveCliInfo(): {
    cliExe?: string;
    isBundledAppCli: boolean;
    appExists: boolean;
    configExists: boolean;
  } {
    const standaloneCandidates = [
      process.env.APID_WORKBUDDY_BIN ?? "",
      join(homedir(), ".local", "bin", "workbuddy"),
      join(homedir(), ".local", "bin", "codebuddy"),
      whichExec("workbuddy") ?? "",
      whichExec("codebuddy") ?? "",
    ].filter(Boolean);
    const standaloneExe = standaloneCandidates.find((c) => existsSync(c));
    const appPath = process.platform === "darwin" ? "/Applications/WorkBuddy.app" : "";
    const appExists = Boolean(appPath && existsSync(appPath));
    const bundledExe =
      process.platform === "darwin" && existsSync(BUNDLED_MAC_CLI) ? BUNDLED_MAC_CLI : undefined;
    const configExists = existsSync(join(homedir(), ".workbuddy"));

    if (standaloneExe) {
      return { cliExe: standaloneExe, isBundledAppCli: false, appExists, configExists };
    }
    if (bundledExe) {
      return { cliExe: bundledExe, isBundledAppCli: true, appExists, configExists };
    }
    return { cliExe: undefined, isBundledAppCli: false, appExists, configExists };
  }

  detect(): RuntimeDetectResult {
    const { cliExe, isBundledAppCli, appExists, configExists } = this.resolveCliInfo();
    const appPath = process.platform === "darwin" ? "/Applications/WorkBuddy.app" : "";

    if (!cliExe && !appExists && !configExists) {
      return {
        runtimeType: "workbuddy",
        installed: false,
        supportedTiers: ["L0", "L1", "L2", "L3_OWNER"],
        notes: ["未检测到 WorkBuddy 桌面应用或 CLI。"],
      };
    }

    let version = appExists ? "Desktop App" : "installed";
    if (cliExe) {
      try {
        const target = resolveSpawnTarget(cliExe, ["--version"]);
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
        version = isBundledAppCli ? "Desktop App (内置 CLI)" : "CLI (detected)";
      }
    }

    const supportedTiers: IsolationTier[] = supportsOsSandbox()
      ? ["L0", "L1", "L2", "L3_OWNER"]
      : ["L0", "L1", "L3_OWNER"];

    const mcpReady = hasWorkBuddyApidMcp();
    const hasApiKey = Boolean(process.env.CODEBUDDY_API_KEY || process.env.CODEBUDDY_AUTH_TOKEN);
    const notes: string[] = [];
    if (mcpReady) {
      notes.push("出站调用已就绪：~/.workbuddy/mcp.json 已接入 apid，重开 WorkBuddy 对话即可指挥本机与远程 Hub 助手。");
    } else {
      notes.push("检测到 WorkBuddy 桌面端（~/.workbuddy/mcp.json），可在下方点击按钮一键接入 apid 出站调用插件。");
    }
    if (cliExe && (!isBundledAppCli || hasApiKey)) {
      notes.push(`入站执行 CLI 已就绪（${version}），支持作为本机服务执行端接单。`);
    } else if (cliExe && isBundledAppCli) {
      notes.push(
        `已发现 WorkBuddy 内置 CLI（v${version}）；因桌面端登录态本地加密隔离，若需对外入站接单，请安装独立版 codebuddy CLI 完成登录或配置 CODEBUDDY_API_KEY。`,
      );
    } else {
      notes.push("如需作为入站执行端接单，请安装 codebuddy CLI 或设置 APID_WORKBUDDY_BIN。");
    }

    return {
      runtimeType: "workbuddy",
      installed: true,
      executablePath: cliExe ?? (appExists ? appPath : join(homedir(), ".workbuddy")),
      version,
      supportedTiers,
      notes,
    };
  }

  declaredIsolationTier(mode: "text_only" | "read_only_dir" | "os_sandbox" = "text_only"): IsolationTier {
    if (mode === "os_sandbox" && supportsOsSandbox()) return "L2";
    if (mode === "read_only_dir") return "L1";
    return "L0";
  }

  provisionIsolatedProfile(paths: ApidPaths, aid: string, grantedTier: IsolationTier = "L0"): ProvisionResult {
    const profileDir = join(paths.runtimesDir, "workbuddy");
    const workspaceDir = join(profileDir, "workspace");
    mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

    const metaPath = join(profileDir, "adapter-meta.json");
    writeFileSync(
      metaPath,
      JSON.stringify(
        {
          runtimeType: "workbuddy",
          aid,
          maxIsolationTier: grantedTier,
          untouchedPersonalDir: join(homedir(), ".workbuddy"),
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );

    return {
      bindingId: "workbuddy-isolated",
      runtimeType: "workbuddy",
      profileDir,
      maxIsolationTier: grantedTier,
      createdFiles: [metaPath],
      untouchedPersonalDir: join(homedir(), ".workbuddy"),
    };
  }

  health(profileDir: string): RuntimeHealthStatus {
    const det = this.detect();
    const ok = det.installed && existsSync(join(profileDir, "adapter-meta.json"));
    return {
      healthy: ok,
      detail: ok ? `WorkBuddy (${det.version}) 已就绪` : "WorkBuddy 未安装或尚未启用",
      checkedAt: new Date().toISOString(),
    };
  }

  async execute(req: RuntimeExecuteRequest): Promise<RuntimeExecuteResult> {
    const { cliExe, isBundledAppCli } = this.resolveCliInfo();
    if (!cliExe) {
      throw new ApidError(
        ERROR_CODES.ERR_RUNTIME_UNAVAILABLE,
        "当前本机未找到 WorkBuddy 可执行 CLI，请安装 codebuddy CLI 或配置 APID_WORKBUDDY_BIN。",
        503,
      );
    }

    const profileDir = this.profileDir ?? "";
    const workspaceDir = profileDir ? join(profileDir, "workspace") : process.cwd();
    const tier = req.requiredIsolationTier;
    const isOwner = tier === "L3_OWNER";
    const rawCwd = typeof req.input.cwd === "string" ? req.input.cwd.trim() : "";
    const workingDir =
      isOwner && rawCwd && existsSync(rawCwd)
        ? rawCwd
        : isOwner
          ? homedir()
          : existsSync(workspaceDir)
            ? workspaceDir
            : profileDir || process.cwd();

    const prompt = buildStructuredTaskPrompt(req);
    const cliArgs: string[] = [
      "-p",
      "--no-session-persistence",
      "--output-format",
      "text",
    ];
    if (tier === "L0") {
      cliArgs.push("--tools", "", "--strict-mcp-config");
    } else if (tier === "L1") {
      cliArgs.push("--tools", "Read,Glob,Grep", "--strict-mcp-config");
    } else if (tier === "L2") {
      cliArgs.push("--tools", "default", "--strict-mcp-config", "-y");
    } else {
      cliArgs.push("--tools", "default", "-y");
    }
    cliArgs.push(prompt);

    const target = resolveSpawnTarget(cliExe, cliArgs);
    let spawnCmd = target.command;
    let spawnArgs = target.args;
    let useShell = target.shell;

    if (tier === "L2" && profileDir) {
      const sb = wrapWithMacOsSeatbelt(spawnCmd, spawnArgs, {
        profileDir,
        extraReadPaths: isBundledAppCli ? ["/Applications/WorkBuddy.app"] : [],
      });
      spawnCmd = sb.command;
      spawnArgs = sb.args;
      if (sb.sandboxed) useShell = false;
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(isBundledAppCli ? { CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1" } : {}),
      ...(tier === "L2" ? { CODEBUDDY_IS_SANDBOX: "1" } : {}),
    };

    const stdout = await new Promise<string>((resolvePromise, reject) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: workingDir,
        env: childEnv,
        shell: useShell,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new ApidError(ERROR_CODES.ERR_EXECUTION_TIMEOUT, "WorkBuddy 执行超时。", 504));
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
              `WorkBuddy 退出异常 (code=${code}): ${err.slice(0, 350)}`,
              502,
            ),
          );
          return;
        }
        resolvePromise(out);
      });
    });

    const cleaned = stdout.replace(/\u001b\[[0-9;]*m/g, "").trim();
    if (/Authentication required/i.test(cleaned)) {
      throw new ApidError(
        ERROR_CODES.ERR_RUNTIME_UNAVAILABLE,
        "WorkBuddy CLI 尚未完成入站执行认证（桌面端登录态本地加密隔离，外部进程无法直接复用）。请在终端安装独立版 codebuddy CLI 完成 /login，或设置 CODEBUDDY_API_KEY。",
        503,
      );
    }

    const parsed = extractLastJsonObject(cleaned);
    if (parsed) {
      return { output: parsed, estimatedModelCostMinor: 4 };
    }
    if (isOwner) {
      return {
        output: {
          status: "completed",
          summary: cleaned.slice(0, 500) || "WorkBuddy 任务已完成。",
          output: cleaned.slice(0, 28_000) || "(无输出)",
          cwd: workingDir,
        },
        estimatedModelCostMinor: 8,
      };
    }
    throw new ApidError(ERROR_CODES.ERR_SCHEMA_VALIDATION_FAILED, "WorkBuddy 输出中未包含合法 JSON 对象。", 502);
  }
}
