import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export interface ApidPaths {
  root: string;
  dbPath: string;
  keysDir: string;
  privateKeyPath: string;
  publicKeyPath: string;
  runDir: string;
  gatewaySocketPath: string;
  daemonPidPath: string;
  logsDir: string;
  runtimesDir: string;
  knowledgeDir: string;
  anetDir: string;
  hubDir: string;
  exportsDir: string;
}

export function resolveApidHome(overrideHome?: string): string {
  const base = overrideHome ?? process.env.APID_HOME ?? join(homedir(), ".apid");
  return resolve(base);
}

export function getApidPaths(overrideHome?: string): ApidPaths {
  const root = resolveApidHome(overrideHome);
  const keysDir = join(root, "keys");
  const runDir = join(root, "run");
  return {
    root,
    dbPath: join(root, "state.db"),
    keysDir,
    privateKeyPath: join(keysDir, "identity.ed25519.pem"),
    publicKeyPath: join(keysDir, "identity.ed25519.pub.pem"),
    runDir,
    gatewaySocketPath: join(runDir, "gateway.sock"),
    daemonPidPath: join(runDir, "daemon.pid"),
    logsDir: join(root, "logs"),
    runtimesDir: join(root, "runtimes"),
    knowledgeDir: join(root, "knowledge"),
    anetDir: join(root, "anet"),
    hubDir: join(root, "hub"),
    exportsDir: join(root, "exports"),
  };
}

export function ensureApidDirs(overrideHome?: string): ApidPaths {
  const paths = getApidPaths(overrideHome);
  const dirs = [
    paths.root,
    paths.keysDir,
    paths.runDir,
    paths.logsDir,
    paths.runtimesDir,
    paths.knowledgeDir,
    paths.anetDir,
    paths.hubDir,
    paths.exportsDir,
  ];
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
  }
  return paths;
}
