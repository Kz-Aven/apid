import { writeFileSync, unlinkSync, existsSync } from "node:fs";
import { startGatewayDaemon } from "./server.ts";

async function main(): Promise<void> {
  const handle = await startGatewayDaemon();
  writeFileSync(handle.paths.daemonPidPath, `${process.pid}\n`, { mode: 0o600 });
  console.log(
    JSON.stringify({
      event: "apid_daemon_started",
      pid: process.pid,
      socketPath: handle.socketPath,
      recoveredTasks: handle.recoveredTasks,
    }),
  );

  const shutdown = async () => {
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
