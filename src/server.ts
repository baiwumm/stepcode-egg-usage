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

export interface ServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return true;
  const hostname = host.replace(/:\d+$/u, "").toLowerCase();
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(payload),
  });
  response.end(payload);
}

function sendText(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  response.end(text);
}

async function serveStatic(response: ServerResponse, pathname: string): Promise<void> {
  const relative = pathname === "/" ? "index.html" : decodeURIComponent(pathname.replace(/^\/+/, ""));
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
 * 本地只读看板服务。只监听 127.0.0.1：
 * - GET  /api/state    聚合后的快照（不含任何凭证）
 * - POST /api/refresh  强制 fresh=1 刷新
 * - GET  /api/config   只读配置（路径用于排错，不含密钥）
 */
export async function startServer(
  service: StepCodeService,
  config: DashboardConfig,
  options: { port?: number; host?: string } = {},
): Promise<ServerHandle> {
  const host = options.host ?? "127.0.0.1";
  const server = createServer((request, response) => {
    void handle(request, response).catch((error: unknown) => {
      sendJson(response, 500, { error: (error as Error).message });
    });
  });

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", `http://${host}`);
    if (!isLoopbackHost(request.headers.host)) {
      sendText(response, 403, "Forbidden");
      return;
    }

    if (url.pathname === "/api/state" && request.method === "GET") {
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
      // 只接受本机页面的调用：带 Origin 的必须是回环地址
      const origin = request.headers.origin;
      if (origin && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/u.test(origin)) {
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
      }),
  };
}

async function listenWithFallback(
  server: ReturnType<typeof createServer>,
  host: string,
  desired: number,
): Promise<number> {
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const port = desired + attempt;
    const ok = await new Promise<boolean>((resolveListen) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        server.off("listening", onListening);
        if (error.code === "EADDRINUSE") resolveListen(false);
        else resolveListen(false);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolveListen(true);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
    if (ok) return port;
  }
  throw new Error(`无法在 ${desired} 起的 12 个端口上监听`);
}
