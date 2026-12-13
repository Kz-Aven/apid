import { writeFileSync, unlinkSync, existsSync } from "node:fs";
import {
  FederationCenterHubClient,
  loadCenterBinding,
} from "../../../packages/network-drivers/federation-center/src/index.ts";
import { startGatewayDaemon } from "./server.ts";

async function main(): Promise<void> {
  let centerClient: FederationCenterHubClient | null = null;
  let centerLastError: string | null = null;
  let centerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let shuttingDown = false;

  const getCenterStatus = () => {
    const binding = centerClient?.getBinding();
    if (!binding) {
      return { configured: false, connected: false };
    }
    return {
      configured: true,
      connected: centerClient?.isConnected() ?? false,
      centerUrl: binding.centerUrl,
      hubId: binding.hubId,
      hubName: binding.hubName,
      ...(centerLastError ? { lastError: centerLastError } : {}),
    };
  };

  const handle = await startGatewayDaemon({ getCenterStatus });
  writeFileSync(handle.paths.daemonPidPath, `${process.pid}\n`, { mode: 0o600 });

  // 若已绑定公网联邦中心且未禁用自动建连，则在单守护进程内统一托管出站 WSS 长连接
  const existingBinding = loadCenterBinding(handle.paths);
  if (existingBinding && process.env.APID_DISABLE_CENTER_AUTO_CONNECT !== "1") {
    centerClient = new FederationCenterHubClient({ apidHome: handle.paths.root });
    const startCenterLoop = async () => {
      if (shuttingDown || !centerClient) return;
      try {
        await centerClient.syncLocalCatalog().catch(() => undefined);
        await centerClient.connect({ autoReconnect: true });
        centerLastError = null;
      } catch (err) {
        centerLastError = err instanceof Error ? err.message : String(err);
        if (!shuttingDown) {
          centerRetryTimer = setTimeout(() => {
            void startCenterLoop();
          }, 15_000);
          centerRetryTimer.unref();
        }
      }
    };
    void startCenterLoop();
  }

  console.log(
    JSON.stringify({
      event: "apid_daemon_started",
      pid: process.pid,
      socketPath: handle.socketPath,
      recoveredTasks: handle.recoveredTasks,
      centerAutoConnect: Boolean(existingBinding && process.env.APID_DISABLE_CENTER_AUTO_CONNECT !== "1"),
    }),
  );

  const shutdown = async () => {
    shuttingDown = true;
    if (centerRetryTimer) {
      clearTimeout(centerRetryTimer);
      centerRetryTimer = null;
    }
    if (centerClient) {
      centerClient.disconnect();
      centerClient = null;
    }
    await handle.close();
    if (existsSync(handle.paths.daemonPidPath)) {
      try {
        unlinkSync(handle.paths.daemonPidPath);
      } catch {
        // ignore
      }
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
