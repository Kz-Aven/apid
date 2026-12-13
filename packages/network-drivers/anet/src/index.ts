import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FederationPeer } from "../../../schemas/src/index.ts";
import type { ApidPaths } from "../../../core/src/index.ts";

export interface AnetBinaries {
  anetPath: string | null;
  hubPath: string | null;
  anetVersion?: string;
}

export interface TailscaleStatusInfo {
  installed: boolean;
  running: boolean;
  dnsName?: string;
  tailnetIp?: string;
  suggestedHubHttpsUrl?: string;
  rawError?: string;
}

export interface AnetNodeIdentityInfo {
  aid: string;
  source: "anet_cli" | "local_fallback";
}

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "../../../..");

function findExecutable(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

function whichBinary(name: string): string | null {
  try {
    if (process.platform === "win32") {
      const out = execFileSync("where.exe", [name], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      const first = out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0 && existsSync(line));
      return first ?? null;
    }
    const out = execFileSync("which", [name], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function detectAnetBinaries(): AnetBinaries {
  const labBinDir = resolve(REPO_ROOT, "../agent-network-lab/.local/bin");
  const anetPath = findExecutable([
    process.env.APID_ANET_BIN ?? "",
    join(labBinDir, "anet"),
    whichBinary("anet") ?? "",
  ]);
  const hubPath = findExecutable([
    process.env.APID_ANET_HUB_BIN ?? "",
    join(labBinDir, "anet-hub"),
    whichBinary("anet-hub") ?? "",
  ]);

  let anetVersion: string | undefined;
  if (anetPath) {
    try {
      anetVersion = execFileSync(anetPath, ["--version"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      })
        .trim()
        .split("\n")[0];
    } catch {
      anetVersion = "installed";
    }
  }
  return { anetPath, hubPath, anetVersion };
}

export function detectTailscaleStatus(): TailscaleStatusInfo {
  const tsBin = whichBinary("tailscale") ?? (existsSync("/usr/local/bin/tailscale") ? "/usr/local/bin/tailscale" : null);
  if (!tsBin) {
    return { installed: false, running: false };
  }
  try {
    const raw = execFileSync(tsBin, ["status", "--json"], {
      encoding: "utf8",
      timeout: 4000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(raw) as {
      BackendState?: string;
      Self?: { DNSName?: string; TailscaleIPs?: string[] };
    };
    const running = parsed.BackendState === "Running";
    const dnsName = parsed.Self?.DNSName?.replace(/\.$/, "");
    const tailnetIp = parsed.Self?.TailscaleIPs?.[0];
    return {
      installed: true,
      running,
      dnsName,
      tailnetIp,
      suggestedHubHttpsUrl: dnsName ? `https://${dnsName}` : undefined,
    };
  } catch (err) {
    return {
      installed: true,
      running: false,
      rawError: err instanceof Error ? err.message : String(err),
    };
  }
}

export function ensureAnetNodeIdentity(paths: ApidPaths): AnetNodeIdentityInfo | null {
  const bins = detectAnetBinaries();
  if (!bins.anetPath) return null;

  const anetDataDir = join(paths.anetDir, "node");
  mkdirSync(anetDataDir, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    ANET_DATA_DIR: anetDataDir,
    NO_PROXY: "127.0.0.1,localhost",
  };

  try {
    const statusRaw = execFileSync(bins.anetPath, ["identity", "status", "--json"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(statusRaw) as { aid?: string };
    if (parsed.aid) {
      return { aid: parsed.aid, source: "anet_cli" };
    }
  } catch {
    // Not initialized yet; try init
  }

  try {
    execFileSync(bins.anetPath, ["init"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const statusRaw = execFileSync(bins.anetPath, ["identity", "status", "--json"], {
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const parsed = JSON.parse(statusRaw) as { aid?: string };
    if (parsed.aid) {
      return { aid: parsed.aid, source: "anet_cli" };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * 生成指向 apid Unix Socket 单闸门的 ANet modules.service + public_capabilities 配置。
 * 遵循本机 macOS 实测约束：0700 目录 Unix Socket + peer_check: "path-only"。
 */
export function writeAnetServiceBridgeConfig(paths: ApidPaths, controlPort = 18511): string {
  const anetDataDir = join(paths.anetDir, "node");
  mkdirSync(anetDataDir, { recursive: true, mode: 0o700 });
  const configPath = join(anetDataDir, "config.json");
  const existing = existsSync(configPath)
    ? (JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>)
    : {};

  const sockUrl = `unix://${paths.gatewaySocketPath}`;
  const capabilities = [
    {
      id: "apid.profile.v1",
      url: `${sockUrl}:/v1/profile`,
      name: "Read Agent Public Profile",
      description: "Read signed public profile, services catalog and verified evidence.",
      peer_check: "path-only",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    },
    {
      id: "apid.service.describe.v1",
      url: `${sockUrl}:/v1/service/describe`,
      name: "Describe Agent Service",
      description: "Read signed immutable service manifest by serviceId.",
      peer_check: "path-only",
      input_schema: {
        type: "object",
        required: ["serviceId"],
        properties: { serviceId: { type: "string" } },
        additionalProperties: false,
      },
    },
    {
      id: "apid.service.invoke.v1",
      url: `${sockUrl}:/v1/service/invoke`,
      name: "Invoke Agent Service",
      description: "Submit structured task through apid deterministic safety gateway.",
      peer_check: "path-only",
      input_schema: {
        type: "object",
        required: ["serviceId", "callerAid", "idempotencyKey", "traceHeader", "input"],
        properties: {
          serviceId: { type: "string" },
          serviceVersion: { type: "integer" },
          callerAid: { type: "string" },
          idempotencyKey: { type: "string" },
          traceHeader: { type: "object" },
          input: { type: "object" },
        },
      },
    },
    {
      id: "apid.task.status.v1",
      url: `${sockUrl}:/v1/task/status`,
      name: "Query Task Status and Signed Receipt",
      description: "Fetch task state, output and signed receipt by taskId.",
      peer_check: "path-only",
      input_schema: {
        type: "object",
        required: ["taskId"],
        properties: { taskId: { type: "string" } },
        additionalProperties: false,
      },
    },
  ];

  const inbound = (existing.inbound as Record<string, unknown> | undefined) ?? {};
  const publicCaps = [
    { id: "apid.profile.v1", per_caller_per_min: 20 },
    { id: "apid.service.describe.v1", per_caller_per_min: 20 },
    { id: "apid.service.invoke.v1", per_caller_per_min: 10 },
    { id: "apid.task.status.v1", per_caller_per_min: 30 },
  ];

  const merged = {
    ...existing,
    control_addr: existing.control_addr ?? `127.0.0.1:${controlPort}`,
    inbound: {
      ...inbound,
      public_capabilities: publicCaps,
    },
    modules: {
      ...((existing.modules as Record<string, unknown> | undefined) ?? {}),
      service: { capabilities },
    },
  };

  writeFileSync(configPath, JSON.stringify(merged, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // ignore
  }
  return configPath;
}

/**
 * 将 SQLite 中的联邦伙伴列表同步写入私有 ANetHub 的 federation.json。
 * 支持两段式放行：先 discovery allowlist，验证通过后再升为 delivery allowlist。
 */
export function writeHubFederationConfig(paths: ApidPaths, peers: FederationPeer[]): string {
  mkdirSync(paths.hubDir, { recursive: true, mode: 0o700 });
  const fedPath = join(paths.hubDir, "federation.json");
  const hasDeliveryPeer = peers.some((p) => p.mode === "delivery");
  const config = {
    discovery: peers.length > 0 ? "allowlist" : "off",
    delivery: hasDeliveryPeer ? "allowlist" : "off",
    peers: peers.map((p) => ({
      hub_aid: p.hubAid,
      url: p.url,
      allow_discovery: true,
      allow_delivery: p.mode === "delivery",
      transport: p.transport,
      ...(p.label ? { label: p.label } : {}),
    })),
  };
  writeFileSync(fedPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  return fedPath;
}

export function writeTrustedPeersFile(paths: ApidPaths, peerAids: string[]): string {
  const anetDataDir = join(paths.anetDir, "node");
  mkdirSync(anetDataDir, { recursive: true, mode: 0o700 });
  const trustPath = join(anetDataDir, "peers.trust");
  const unique = [...new Set(peerAids.map((s) => s.trim()).filter(Boolean))];
  writeFileSync(trustPath, unique.join("\n") + (unique.length > 0 ? "\n" : ""), { mode: 0o600 });
  return trustPath;
}
