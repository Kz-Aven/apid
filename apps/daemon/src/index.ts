import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FederationCenterHubClient,
  loadCenterBinding,
} from "../../../packages/network-drivers/federation-center/src/index.ts";
import { startLocalWebServer, type LocalWebHandle } from "../../local-web/src/server.ts";
import { startGatewayDaemon, type DaemonCenterControl } from "./server.ts";

async function main(): Promise<void> {
  let centerClient: FederationCenterHubClient | null = null;
  let centerLastError: string | null = null;
  let centerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let hubNameCache: Record<string, string> = {};
  let webHandle: LocalWebHandle | null = null;
  let shuttingDown = false;
  let apidHomeRoot = "";

  const refreshHubNameCache = async () => {
    if (!centerClient) return;
    const binding = centerClient.getBinding();
    if (binding) {
      hubNameCache[binding.hubId] = binding.hubName;
    }
    try {
      const [pub, priv] = await Promise.all([
        centerClient.discoverPublicAgents().catch(() => ({ items: [] })),
        centerClient.discoverOwnerPrivateAgents().catch(() => ({ items: [] })),
      ]);
      for (const item of [...pub.items, ...priv.items]) {
        const firstHubId = item.services[0]?.hub_id;
        if (firstHubId && item.hub_name) {
          hubNameCache[firstHubId] = item.hub_name;
        }
      }
    } catch {
      // ignore transient network errors
    }
  };

  const startCenterLoop = async () => {
    if (shuttingDown || !centerClient) return;
    try {
      await centerClient.syncLocalCatalog().catch(() => undefined);
      await centerClient.connect({ autoReconnect: true });
      centerLastError = null;
      void refreshHubNameCache();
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

  const centerControl: DaemonCenterControl = {
    getStatus() {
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
        catalogRevision: binding.catalogRevision,
        ...(centerLastError ? { lastError: centerLastError } : {}),
      };
    },
    getHubNameMap() {
      void refreshHubNameCache();
      return { ...hubNameCache };
    },
    async register(params) {
      if (centerRetryTimer) {
        clearTimeout(centerRetryTimer);
        centerRetryTimer = null;
      }
      if (centerClient) {
        centerClient.disconnect();
      }
      centerClient = new FederationCenterHubClient({ apidHome: apidHomeRoot });
      const cfg = await centerClient.register({
        centerUrl: params.centerUrl,
        enrollmentToken: params.enrollmentToken,
        hubName: params.hubName ?? "",
      });
      const synced = await centerClient.syncLocalCatalog().catch(() => null);
      await centerClient.connect({ autoReconnect: true });
      centerLastError = null;
      return { center: cfg, synced, connected: centerClient.isConnected() };
    },
    async sync() {
      if (!centerClient) {
        const binding = loadCenterBinding(handle.paths);
        if (!binding) {
          return { synced: false, reason: "not_registered" };
        }
        centerClient = new FederationCenterHubClient({ apidHome: apidHomeRoot });
      }
      const synced = await centerClient.syncLocalCatalog();
      return { synced: true, ...synced };
    },
  };

  const getWebStatus = () => {
    if (!webHandle) {
      return { running: false };
    }
    return {
      running: true,
      url: webHandle.url,
      host: webHandle.host,
      port: webHandle.port,
    };
  };

  const handle = await startGatewayDaemon({
    centerControl,
    getWebStatus,
  });
  apidHomeRoot = handle.paths.root;
  writeFileSync(handle.paths.daemonPidPath, `${process.pid}\n`, { mode: 0o600 });

  // 默认随守护进程常驻启动仅限 127.0.0.1 访问的本机管理页
  const webInfoPath = join(handle.paths.runDir, "web.json");
  if (process.env.APID_DISABLE_WEB !== "1") {
    const preferredPort = Number(process.env.APID_WEB_PORT || 18520) || 18520;
    try {
      webHandle = await startLocalWebServer({ apidHome: handle.paths.root, port: preferredPort });
    } catch {
      // 默认端口被占用时自动回退到可用随机本地端口
      webHandle = await startLocalWebServer({ apidHome: handle.paths.root, port: 0 }).catch(() => null);
    }
    if (webHandle) {
      writeFileSync(
        webInfoPath,
        JSON.stringify(
          {
            url: webHandle.url,
            host: webHandle.host,
            port: webHandle.port,
            pid: process.pid,
            startedAt: new Date().toISOString(),
          },
          null,
          2,
        ) + "\n",
        { mode: 0o600 },
      );
    }
  }

  // 若已绑定公网联邦中心且未禁用自动建连，则在单守护进程内统一托管出站 WSS 长连接
  const existingBinding = loadCenterBinding(handle.paths);
  if (existingBinding && process.env.APID_DISABLE_CENTER_AUTO_CONNECT !== "1") {
    centerClient = new FederationCenterHubClient({ apidHome: handle.paths.root });
    void startCenterLoop();
  }

  console.log(
    JSON.stringify({
      event: "apid_daemon_started",
      pid: process.pid,
      socketPath: handle.socketPath,
      recoveredTasks: handle.recoveredTasks,
      centerAutoConnect: Boolean(existingBinding && process.env.APID_DISABLE_CENTER_AUTO_CONNECT !== "1"),
      web: getWebStatus(),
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
    if (webHandle) {
      await webHandle.close().catch(() => undefined);
      webHandle = null;
    }
    if (existsSync(webInfoPath)) {
      try {
        unlinkSync(webInfoPath);
      } catch {
        // ignore
      }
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
