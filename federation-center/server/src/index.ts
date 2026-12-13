import { randomUUID } from "node:crypto";
import { startFederationCenterServer } from "./app.ts";
import { PostgresFederationStore } from "./storage/postgres-store.ts";
import { SqliteFederationStore } from "./storage/sqlite-store.ts";
import type { FederationStore } from "./storage/interface.ts";

export function createStoreFromEnv(): FederationStore {
  const dbUrl = process.env.DATABASE_URL?.trim();
  if (dbUrl && dbUrl.startsWith("postgres")) {
    return new PostgresFederationStore(dbUrl);
  }
  const sqlitePath = process.env.SQLITE_DB_PATH?.trim() || "./federation-center.db";
  return new SqliteFederationStore(sqlitePath);
}

async function main(): Promise<void> {
  const store = createStoreFromEnv();
  const domain = process.env.APID_DOMAIN?.trim() || "localhost";
  const port = Number(process.env.PORT ?? 8080);
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const baseUrl =
    process.env.APID_BASE_URL?.trim() ||
    (domain === "localhost" ? `http://127.0.0.1:${port}` : `https://${domain}`);
  const federationId = process.env.FEDERATION_ID?.trim() || randomUUID();
  const federationName = process.env.FEDERATION_NAME?.trim() || "APID Federation Center";

  const handle = await startFederationCenterServer(store, {
    host,
    port,
    domain,
    baseUrl,
    federationId,
    federationName,
    maxConcurrentTasksPerHub: Number(process.env.MAX_CONCURRENT_TASKS_PER_HUB ?? 5),
    maxPendingQueuePerHub: Number(process.env.MAX_PENDING_QUEUE_PER_HUB ?? 100),
    defaultTaskDeadlineSec: Number(process.env.DEFAULT_TASK_DEADLINE_SEC ?? 600),
  });

  // 定期清理过期任务正文与审计日志（默认 7 天 / 30 天）
  const taskDays = Number(process.env.TASK_RETENTION_DAYS ?? 7);
  const auditDays = Number(process.env.AUDIT_RETENTION_DAYS ?? 30);
  const retentionTimer = setInterval(() => {
    void store.cleanupRetention({ taskRetentionDays: taskDays, auditRetentionDays: auditDays });
  }, 6 * 3600 * 1000);
  retentionTimer.unref();

  console.log(
    JSON.stringify({
      event: "federation_center_started",
      host: handle.host,
      port: handle.port,
      domain,
      baseUrl: handle.baseUrl,
      federationId: handle.federationId,
    }),
  );

  const shutdown = async () => {
    clearInterval(retentionTimer);
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
