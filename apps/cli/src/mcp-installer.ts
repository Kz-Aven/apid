import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type McpInstallTarget = "pi" | "dsh" | "hermes" | "all";

export interface McpInstallOptions {
  nodePath: string;
  mcpServerEntry: string;
  apidHome: string;
  homeDir?: string;
}

export interface McpInstallItemResult {
  agent: "pi" | "dsh" | "hermes";
  configPath: string;
  backupPath?: string;
  action: "installed" | "updated" | "skipped";
  reason?: string;
}

const APID_DIRECT_TOOLS: Record<string, "direct"> = {
  apid_discover_services: "direct",
  apid_inspect_service: "direct",
  apid_invoke_service: "direct",
  apid_get_task: "direct",
  apid_cancel_task: "direct",
  apid_my_status: "direct",
};

function ensureBackup(filePath: string): string | undefined {
  if (!existsSync(filePath)) return undefined;
  const backupPath = `${filePath}.bak-before-apid-mcp`;
  if (!existsSync(backupPath)) {
    copyFileSync(filePath, backupPath);
  }
  return backupPath;
}

function buildMcpArgs(opts: McpInstallOptions): string[] {
  return [opts.mcpServerEntry, "--apid-home", opts.apidHome];
}

export function buildMcpSnippets(opts: McpInstallOptions): {
  genericJson: Record<string, unknown>;
  piJson: Record<string, unknown>;
  hermesYaml: string;
  dshYaml: string;
} {
  const args = buildMcpArgs(opts);
  const genericServer = {
    command: opts.nodePath,
    args,
    env: {
      APID_HOME: opts.apidHome,
    },
  };
  const piServer = {
    ...genericServer,
    toolExposure: APID_DIRECT_TOOLS,
  };
  const hermesYaml = [
    "mcp_servers:",
    "  apid:",
    `    command: ${JSON.stringify(opts.nodePath)}`,
    "    args:",
    ...args.map((a) => `      - ${JSON.stringify(a)}`),
  ].join("\n");

  const dshYaml = [
    "# apid-mcp:start",
    "- insert:",
    "    - id: apid-mcp",
    '      name: "@deepseek-ai/dsh-mcp-client"',
    "      config:",
    '        serverName: "apid"',
    '        transport: "stdio"',
    `        command: ${JSON.stringify(opts.nodePath)}`,
    "        args:",
    ...args.map((a) => `          - ${JSON.stringify(a)}`),
    "# apid-mcp:end",
  ].join("\n");

  return {
    genericJson: { mcpServers: { apid: genericServer } },
    piJson: { mcpServers: { apid: piServer } },
    hermesYaml,
    dshYaml,
  };
}

export function installPiMcp(opts: McpInstallOptions): McpInstallItemResult {
  const home = opts.homeDir ?? homedir();
  const configPath = join(home, ".pi", "agent", "mcp.json");
  mkdirSync(dirname(configPath), { recursive: true });

  const backupPath = ensureBackup(configPath);
  let data: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    const raw = readFileSync(configPath, "utf8").trim();
    if (raw) {
      data = JSON.parse(raw) as Record<string, unknown>;
    }
  }
  const existingServers =
    data.mcpServers && typeof data.mcpServers === "object" && !Array.isArray(data.mcpServers)
      ? { ...(data.mcpServers as Record<string, unknown>) }
      : {};
  const existed = Object.prototype.hasOwnProperty.call(existingServers, "apid");
  existingServers.apid = {
    command: opts.nodePath,
    args: buildMcpArgs(opts),
    env: {
      APID_HOME: opts.apidHome,
    },
    toolExposure: APID_DIRECT_TOOLS,
  };
  data.mcpServers = existingServers;
  writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n", "utf8");

  return {
    agent: "pi",
    configPath,
    ...(backupPath ? { backupPath } : {}),
    action: existed ? "updated" : "installed",
  };
}

export function installHermesMcp(opts: McpInstallOptions): McpInstallItemResult {
  const home = opts.homeDir ?? homedir();
  const configPath = join(home, ".hermes", "config.yaml");
  if (!existsSync(configPath)) {
    return {
      agent: "hermes",
      configPath,
      action: "skipped",
      reason: "未检测到 ~/.hermes/config.yaml",
    };
  }

  const backupPath = ensureBackup(configPath);
  const raw = readFileSync(configPath, "utf8");
  const args = buildMcpArgs(opts);
  const apidEntryLines = [
    "  apid:",
    `    command: ${JSON.stringify(opts.nodePath)}`,
    "    args:",
    ...args.map((a) => `      - ${JSON.stringify(a)}`),
  ];

  const lines = raw.split(/\r?\n/);
  const mcpHeaderIdx = lines.findIndex((line) => /^mcp_servers\s*:\s*(\{\}\s*)?$/.test(line));
  let existed = false;

  if (mcpHeaderIdx === -1) {
    const trimmed = raw.replace(/\s+$/, "");
    const nextContent = `${trimmed}\n\nmcp_servers:\n${apidEntryLines.join("\n")}\n`;
    writeFileSync(configPath, nextContent, "utf8");
  } else {
    // 若原先是 mcp_servers: {} 则展开为块级映射
    lines[mcpHeaderIdx] = "mcp_servers:";

    // 定位 mcp_servers 顶层块结束行
    let blockEndIdx = lines.length;
    for (let i = mcpHeaderIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 0 && !line.startsWith(" ") && !line.startsWith("#")) {
        blockEndIdx = i;
        break;
      }
    }

    // 检查块内是否已有 apid: 条目
    let apidStartIdx = -1;
    let apidEndIdx = -1;
    for (let i = mcpHeaderIdx + 1; i < blockEndIdx; i++) {
      if (/^  apid\s*:/.test(lines[i])) {
        apidStartIdx = i;
        apidEndIdx = blockEndIdx;
        for (let j = i + 1; j < blockEndIdx; j++) {
          if (/^  [a-zA-Z0-9_.-]+\s*:/.test(lines[j])) {
            apidEndIdx = j;
            break;
          }
        }
        break;
      }
    }

    if (apidStartIdx !== -1) {
      existed = true;
      lines.splice(apidStartIdx, apidEndIdx - apidStartIdx, ...apidEntryLines);
    } else {
      // 插入到最后一个非空子条目之后（保留块尾空行）
      let insertIdx = blockEndIdx;
      while (insertIdx > mcpHeaderIdx + 1 && lines[insertIdx - 1].trim() === "") {
        insertIdx--;
      }
      lines.splice(insertIdx, 0, ...apidEntryLines);
    }

    const finalText = lines.join("\n").replace(/\n*$/, "\n");
    writeFileSync(configPath, finalText, "utf8");
  }

  return {
    agent: "hermes",
    configPath,
    ...(backupPath ? { backupPath } : {}),
    action: existed ? "updated" : "installed",
  };
}

export function installDshMcp(opts: McpInstallOptions): McpInstallItemResult[] {
  const home = opts.homeDir ?? homedir();
  const profiles = ["desktop", "headless", "web"];
  const results: McpInstallItemResult[] = [];
  const block = buildMcpSnippets(opts).dshYaml;
  const blockRe = /# apid-mcp:start[\s\S]*?# apid-mcp:end/;

  for (const prof of profiles) {
    const configPath = join(home, ".dsh", "profiles", prof, "cordis.patch.yml");
    if (!existsSync(configPath)) {
      results.push({
        agent: "dsh",
        configPath,
        action: "skipped",
        reason: `未检测到 DSH ${prof} profile 配置`,
      });
      continue;
    }

    const backupPath = ensureBackup(configPath);
    const raw = readFileSync(configPath, "utf8");
    let existed = false;
    let nextContent: string;

    if (blockRe.test(raw)) {
      existed = true;
      nextContent = raw.replace(blockRe, block);
    } else {
      const trimmed = raw.replace(/\s+$/, "");
      nextContent = `${trimmed}\n${block}\n`;
    }
    writeFileSync(configPath, nextContent.replace(/\n*$/, "\n"), "utf8");

    results.push({
      agent: "dsh",
      configPath,
      ...(backupPath ? { backupPath } : {}),
      action: existed ? "updated" : "installed",
    });
  }

  return results;
}

export function installMcpForTargets(
  target: McpInstallTarget,
  opts: McpInstallOptions,
): McpInstallItemResult[] {
  const out: McpInstallItemResult[] = [];
  if (target === "pi" || target === "all") {
    out.push(installPiMcp(opts));
  }
  if (target === "dsh" || target === "all") {
    out.push(...installDshMcp(opts));
  }
  if (target === "hermes" || target === "all") {
    out.push(installHermesMcp(opts));
  }
  return out;
}
