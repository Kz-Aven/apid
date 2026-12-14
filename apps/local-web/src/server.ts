import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { getApidPaths } from "../../../packages/core/src/index.ts";
import { renderPublicProfileHtml } from "../../../packages/profile-renderer/src/index.ts";
import type { PublicProfile } from "../../../packages/schemas/src/index.ts";
import { requestGatewayOverUnixSocket } from "../../daemon/src/server.ts";
import { renderLocalConsoleHtml } from "./ui.ts";

export interface LocalWebHandle {
  server: Server;
  host: string;
  port: number;
  token: string;
  url: string;
  close(): Promise<void>;
}

function constantTimeTokenMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

const ROUTE_PROXY_MAP: Record<string, { method: "GET" | "POST"; target: string }> = {
  "/api/overview": { method: "GET", target: "/v1/admin/overview" },
  "/api/identity/update": { method: "POST", target: "/v1/admin/identity/update" },
  "/api/identity/pause": { method: "POST", target: "/v1/admin/identity/pause" },
  "/api/identity/resume": { method: "POST", target: "/v1/admin/identity/resume" },
  "/api/agent/enable": { method: "POST", target: "/v1/admin/agent/enable" },
  "/api/agent/install-mcp": { method: "POST", target: "/v1/admin/agent/install-mcp" },
  "/api/service/create": { method: "POST", target: "/v1/admin/service/create" },
  "/api/service/update": { method: "POST", target: "/v1/admin/service/update" },
  "/api/service/test": { method: "POST", target: "/v1/admin/service/test" },
  "/api/service/action": { method: "POST", target: "/v1/admin/service/action" },
  "/api/center/register": { method: "POST", target: "/v1/admin/center/register" },
  "/api/center/sync": { method: "POST", target: "/v1/admin/center/sync" },
  "/api/task/approve": { method: "POST", target: "/v1/admin/task/approve" },
  "/api/task/reject": { method: "POST", target: "/v1/admin/task/reject" },
  "/api/knowledge/save": { method: "POST", target: "/v1/admin/knowledge/save" },
  "/api/knowledge/delete": { method: "POST", target: "/v1/admin/knowledge/delete" },
  "/api/federation/add": { method: "POST", target: "/v1/admin/federation/add" },
  "/api/federation/allow-delivery": { method: "POST", target: "/v1/admin/federation/allow-delivery" },
  "/api/profile/export": { method: "POST", target: "/v1/admin/profile/export" },
};

export async function startLocalWebServer(options?: {
  apidHome?: string;
  port?: number;
  token?: string;
}): Promise<LocalWebHandle> {
  const paths = getApidPaths(options?.apidHome);
  const host = "127.0.0.1";
  const requestedPort = options?.port ?? 18520;
  const token = options?.token ?? randomBytes(24).toString("hex");

  const server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? "/", `http://${host}`);
    const pathname = parsedUrl.pathname;
    const queryToken = parsedUrl.searchParams.get("token") ?? "";
    const headerToken = String(req.headers["x-apid-token"] ?? "");
    const suppliedToken = headerToken || queryToken;

    if (!constantTimeTokenMatch(suppliedToken, token)) {
      res.writeHead(401, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: "未授权访问：请通过启动命令行打印的带 token 本机链接打开控制台。",
        }),
      );
      return;
    }

    try {
      if (pathname === "/" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderLocalConsoleHtml(token));
        return;
      }

      if (pathname === "/public-card" && req.method === "GET") {
        const resp = await requestGatewayOverUnixSocket<PublicProfile>(
          paths.gatewaySocketPath,
          "GET",
          "/v1/profile",
        );
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(renderPublicProfileHtml(resp.data));
        return;
      }

      const mapped = ROUTE_PROXY_MAP[pathname];
      if (mapped && req.method === mapped.method) {
        const body = mapped.method === "POST" ? await readJsonBody(req) : undefined;
        const upstream = await requestGatewayOverUnixSocket(
          paths.gatewaySocketPath,
          mapped.method,
          mapped.target,
          body,
        );
        res.writeHead(upstream.status, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(upstream.data));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: `Not found: ${pathname}` }));
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;
  const url = `http://${host}:${actualPort}/?token=${token}`;

  return {
    server,
    host,
    port: actualPort,
    token,
    url,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
