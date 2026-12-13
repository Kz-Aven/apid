import { startLocalWebServer } from "./server.ts";

async function main(): Promise<void> {
  const portArg = process.argv.find((a) => a.startsWith("--port="));
  const port = portArg ? Number(portArg.split("=")[1]) : 18520;
  const handle = await startLocalWebServer({ port });
  console.log(
    JSON.stringify(
      {
        event: "apid_local_web_started",
        host: handle.host,
        port: handle.port,
        url: handle.url,
        note: "仅监听 127.0.0.1，链接内含一次性本机访问凭证，请勿分享给他人。",
      },
      null,
      2,
    ),
  );

  const shutdown = async () => {
    await handle.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
