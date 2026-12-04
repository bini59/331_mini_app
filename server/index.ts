import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";

export interface ServerConfig {
  port: number;
  dataDir: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawPort = env.PORT?.trim();
  const parsedPort = rawPort ? Number(rawPort) : 3000;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}"`);
  }

  const dataDir = env.DATA_DIR?.trim() || "/data";

  return {
    port: parsedPort,
    dataDir,
  };
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function handleRequest(req: IncomingMessage, res: ServerResponse): void {
  const method = req.method ?? "GET";
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    sendJson(res, 400, { error: "Bad Request" });
    return;
  }

  if (url.pathname === "/healthz" && (method === "GET" || method === "HEAD")) {
    const body = JSON.stringify({ ok: true });
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(method === "HEAD" ? undefined : body);
    return;
  }

  sendJson(res, 404, { error: "Not Found" });
}

export function createServer(_config: ServerConfig = loadConfig()): Server {
  return http.createServer((req, res) => {
    handleRequest(req, res);
  });
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return import.meta.url === pathToFileURL(entry).href;
}

if (isMainModule()) {
  const config = loadConfig();
  const server = createServer(config);

  server.listen(config.port, "0.0.0.0", () => {
    console.log(
      `[miniapp] listening on http://0.0.0.0:${config.port} (DATA_DIR=${config.dataDir})`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[miniapp] received ${signal}, shutting down...`);
    server.close(() => {
      process.exit(0);
    });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
