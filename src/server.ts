import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { DashboardConfig } from "./config.ts";
import { publicConfig } from "./config.ts";
import type { StepCodeService } from "./service.ts";

const PUBLIC_DIR = resolve(fileURLToPath(new URL("../public", import.meta.url)));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const SECURITY_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
};

export interface ServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host || !host.trim()) return false;
  const value = host.trim().toLowerCase();
  let hostname: string;
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return false;
    hostname = value.slice(0, end + 1);
    const rest = value.slice(end + 1);
    if (rest !== "" && !/^:\d+$/u.test(rest)) return false;
  } else {
    const parts = value.split(":");
    if (parts.length > 2) return false;
    if (parts.length === 2 && !/^\d+$/u.test(parts[1]!)) return false;
    hostname = parts[0] ?? "";
  }
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/** Origin 必须与请求的 Host 完全同源（同协议、同主机名、同端口），拒绝任意其它本地端口发起的跨源刷新。 */
function isSameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return true; // 本机 curl / 脚本无 Origin，按约定允许
  if (!host) return false;
  try {
    const originUrl = new URL(origin);
    if (originUrl.protocol !== "http:" || originUrl.username || originUrl.password) return false;
    const hostUrl = new URL(`http://${host}`);
    return originUrl.origin.toLowerCase() === hostUrl.origin.toLowerCase();
  } catch {
    return false;
  }
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function sendText(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(text);
}

async function serveStatic(response: ServerResponse, pathname: string): Promise<void> {
  let relative: string;
  try {
    relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname.replace(/^\/+/u, ""));
  } catch {
    sendText(response, 400, "Bad request");
    return;
  }
  const target = resolve(join(PUBLIC_DIR, normalize(relative)));
  // 比到分隔符：只比前缀会把 public-evil/ 这类兄弟目录也放进来
  if (!target.startsWith(`${PUBLIC_DIR}${sep}`)) {
    sendText(response, 403, "Forbidden");
    return;
  }
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error("not a file");
    const body = await readFile(target);
    response.writeHead(200, {
      ...SECURITY_HEADERS,
      "content-type": MIME[extname(target).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-cache",
      "content-length": body.byteLength,
    });
    response.end(body);
  } catch {
    sendText(response, 404, "Not found");
  }
}

/**
 * 本地只读看板服务。固定只监听 127.0.0.1：
 * - GET  /api/state    聚合后的快照（不含任何凭证；启动初期短暂等待首刷）
 * - POST /api/refresh  强制 fresh=1 刷新（同源或无 Origin）
 * - GET  /api/config   只读配置（路径用于排错，不含密钥）
 */
export async function startServer(
  service: StepCodeService,
  config: DashboardConfig,
  options: { port?: number } = {},
): Promise<ServerHandle> {
  const host = "127.0.0.1";
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) {
        sendJson(response, 500, { error: (error as Error).message });
      } else {
        response.end();
      }
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!isLoopbackHost(request.headers.host)) {
      sendText(response, 403, "Forbidden");
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "/", `http://${request.headers.host}`);
    } catch {
      sendText(response, 400, "Bad request");
      return;
    }

    if (url.pathname === "/api/state" && request.method === "GET") {
      if (typeof service.waitForInitial === "function") await service.waitForInitial(2500);
      sendJson(response, 200, service.getState());
      return;
    }
    if (url.pathname === "/api/config" && request.method === "GET") {
      sendJson(response, 200, publicConfig(config));
      return;
    }
    if (url.pathname === "/api/refresh") {
      if (request.method !== "POST") {
        sendJson(response, 405, { error: "Method not allowed" });
        return;
      }
      if (!isSameOrigin(request.headers.origin, request.headers.host)) {
        sendJson(response, 403, { error: "Forbidden" });
        return;
      }
      const state = await service.refresh({ fresh: true });
      sendJson(response, 200, state);
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      sendJson(response, 404, { error: "Not found" });
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      sendText(response, 405, "Method not allowed");
      return;
    }
    await serveStatic(response, url.pathname);
  }

  const desired = options.port ?? config.servePort;
  const port = await listenWithFallback(server, host, desired);
  return {
    url: `http://${host}:${port}/`,
    port,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => (error ? rejectClose(error) : resolveClose()));
        server.closeIdleConnections?.();
      }),
  };
}

async function listenWithFallback(
  server: ReturnType<typeof createServer>,
  host: string,
  desired: number,
): Promise<number> {
  if (!Number.isInteger(desired) || desired < 1 || desired > 65535) {
    throw new Error(`非法监听端口：${String(desired)}（应为 1-65535 的整数）`);
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const port = desired + attempt;
    if (port > 65535) break;
    const ok = await new Promise<boolean>((resolveListen, rejectListen) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        server.off("listening", onListening);
        if (error.code === "EADDRINUSE") resolveListen(false);
        else rejectListen(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolveListen(true);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      try {
        server.listen(port, host);
      } catch (error) {
        rejectListen(error);
      }
    });
    if (ok) return port;
  }
  throw new Error(`无法在 ${desired} 起的可用端口上监听（连续 12 个端口均被占用或超出范围）`);
}
