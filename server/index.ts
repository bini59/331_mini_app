import fs from "node:fs";
import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadApps, renderHubHtml, resolveAppFile, type RegisteredApp } from "./apps.js";

export interface ServerConfig {
  port: number;
  dataDir: string;
  appsDir?: string;
}

export interface AppRegistry {
  apps: RegisteredApp[];
  byName: Map<string, RegisteredApp>;
}

export function createAppRegistry(appsDir: string): AppRegistry {
  const apps = loadApps(appsDir);
  return {
    apps,
    byName: new Map(apps.map((app) => [app.manifest.name, app])),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const rawPort = env.PORT?.trim();
  const parsedPort = rawPort ? Number(rawPort) : 3000;
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}"`);
  }

  const dataDir = env.DATA_DIR?.trim() || "/data";
  const appsDir = env.APPS_DIR?.trim();

  return appsDir
    ? { port: parsedPort, dataDir, appsDir }
    : { port: parsedPort, dataDir };
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headOnly = false,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
  });
  res.end(headOnly ? undefined : body);
}

function sendHtml(
  res: ServerResponse,
  statusCode: number,
  html: string,
  headOnly = false,
): void {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "X-Content-Type-Options": "nosniff",
  });
  res.end(headOnly ? undefined : html);
}

function sendRedirect(res: ServerResponse, location: string): void {
  res.writeHead(302, {
    Location: location,
    "Content-Length": 0,
  });
  res.end();
}

function checkRawAppsPath(rawUrl: string): "ok" | "bad_request" | "forbidden" {
  const pathOnly = rawUrl.split(/[?#]/, 1)[0] ?? "";
  if (!pathOnly.startsWith("/apps/")) return "ok";

  if (
    pathOnly.includes("\0") ||
    pathOnly.includes("\\") ||
    pathOnly.split("/").some((segment) => segment === "..")
  ) {
    return "forbidden";
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(pathOnly);
  } catch {
    return "bad_request";
  }

  if (
    decoded.includes("\0") ||
    decoded.includes("\\") ||
    decoded.split("/").some((segment) => segment === "..")
  ) {
    return "forbidden";
  }

  return "ok";
}

export function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  registry: AppRegistry = { apps: [], byName: new Map() },
): void {
  const method = req.method ?? "GET";
  const isReadMethod = method === "GET" || method === "HEAD";
  const headOnly = method === "HEAD";
  const rawUrl = req.url ?? "/";

  const rawPathStatus = checkRawAppsPath(rawUrl);
  if (rawPathStatus === "forbidden") {
    sendJson(res, 403, { error: "Forbidden" }, headOnly);
    return;
  }
  if (rawPathStatus === "bad_request") {
    sendJson(res, 400, { error: "Bad Request" }, headOnly);
    return;
  }

  let url: URL;
  try {
    url = new URL(rawUrl, "http://localhost");
  } catch {
    sendJson(res, 400, { error: "Bad Request" }, headOnly);
    return;
  }

  const pathname = url.pathname;

  if (pathname === "/healthz" && isReadMethod) {
    sendJson(res, 200, { ok: true }, headOnly);
    return;
  }

  if (pathname === "/" && isReadMethod) {
    sendRedirect(res, "/apps");
    return;
  }

  if (pathname === "/apps/" && isReadMethod) {
    sendRedirect(res, "/apps");
    return;
  }

  if (pathname === "/apps" && isReadMethod) {
    const html = renderHubHtml(registry.apps.map((app) => app.manifest));
    sendHtml(res, 200, html, headOnly);
    return;
  }

  if (pathname === "/api/apps" && isReadMethod) {
    sendJson(
      res,
      200,
      { apps: registry.apps.map((app) => app.manifest) },
      headOnly,
    );
    return;
  }

  if (pathname.startsWith("/apps/") && isReadMethod) {
    const rest = pathname.slice("/apps/".length);
    const slashIndex = rest.indexOf("/");

    if (slashIndex === -1) {
      const appName = rest;
      if (appName.startsWith("_") || !registry.byName.has(appName)) {
        sendJson(res, 404, { error: "Not Found" }, headOnly);
        return;
      }
      sendRedirect(res, `/apps/${appName}/${url.search}`);
      return;
    }

    const appName = rest.slice(0, slashIndex);
    const subpath = rest.slice(slashIndex + 1);
    const app = appName.startsWith("_") ? undefined : registry.byName.get(appName);
    if (!app) {
      sendJson(res, 404, { error: "Not Found" }, headOnly);
      return;
    }

    const resolved = resolveAppFile(app.rootDir, subpath);
    if (resolved.status === "bad_request") {
      sendJson(res, 400, { error: "Bad Request" }, headOnly);
      return;
    }
    if (resolved.status === "forbidden") {
      sendJson(res, 403, { error: "Forbidden" }, headOnly);
      return;
    }
    if (resolved.status === "not_found") {
      sendJson(res, 404, { error: "Not Found" }, headOnly);
      return;
    }

    fs.promises
      .readFile(resolved.filePath)
      .then((content) => {
        res.writeHead(200, {
          "Content-Type": resolved.contentType,
          "Content-Length": content.byteLength,
          "X-Content-Type-Options": "nosniff",
        });
        res.end(headOnly ? undefined : content);
      })
      .catch(() => {
        if (!res.headersSent) {
          sendJson(res, 404, { error: "Not Found" }, headOnly);
        } else {
          res.end();
        }
      });
    return;
  }

  sendJson(res, 404, { error: "Not Found" }, headOnly);
}

export function createServer(config: ServerConfig = loadConfig()): Server {
  const appsDir = path.resolve(config.appsDir ?? path.join(process.cwd(), "apps"));
  const registry = createAppRegistry(appsDir);

  return http.createServer((req, res) => {
    handleRequest(req, res, registry);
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
