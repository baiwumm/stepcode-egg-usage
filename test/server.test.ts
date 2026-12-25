import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer as createHttpServer, request } from "node:http";
import { connect as createConnection, createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import type { DashboardConfig } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import type { StepCodeService } from "../src/service.ts";
import { findRunningDashboard, isDashboardStatePayload, parseArgs } from "../src/cli.ts";

const config: DashboardConfig = {
  logPath: "C:/tmp/StepCode/logs/web-server.log",
  secretPath: "C:/tmp/.stepcode/web-auth-secret",
  refreshIntervalMs: 180_000,
  servePort: 4780,
  theme: "system",
  openBrowser: false,
};

interface Call {
  status: number;
  body: string;
  contentType: string | undefined;
}

/** 用 node:http 而不是 fetch：fetch 不允许改 Host 头 */
function call(url: string, init: { method?: string; headers?: Record<string, string> } = {}): Promise<Call> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: init.method ?? "GET", headers: init.headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, contentType: res.headers["content-type"] }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** 起一个真实的本地服务；service 只要 getState / refresh 两个方法 */
async function withServer(t: TestContext): Promise<{ base: string; refreshes: () => number }> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  let refreshes = 0;
  const service = {
    getState: () => ({ marker: "state" }),
    refresh: async () => {
      refreshes += 1;
      return { marker: "refreshed" };
    },
  } as unknown as StepCodeService;
  const handle = await startServer(service, config, { port });
  t.after(() => handle.close());
  return { base: `http://127.0.0.1:${handle.port}`, refreshes: () => refreshes };
}

test("GET /api/state 返回状态；Host 不是回环地址就 403", async (t) => {
  const { base } = await withServer(t);

  const ok = await call(`${base}/api/state`);
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { marker: "state" });

  const bad = await call(`${base}/api/state`, { headers: { host: "evil.example" } });
  assert.equal(bad.status, 403);
  assert.match(bad.body, /Forbidden/u);
});

test("/api/refresh 只接受 POST 与回环 Origin", async (t) => {
  const { base, refreshes } = await withServer(t);

  const get = await call(`${base}/api/refresh`);
  assert.equal(get.status, 405);

  const cross = await call(`${base}/api/refresh`, { method: "POST", headers: { origin: "https://evil.example" } });
  assert.equal(cross.status, 403);
  assert.equal(refreshes(), 0);

  const local = await call(`${base}/api/refresh`, {
    method: "POST",
    headers: { origin: `http://127.0.0.1:${new URL(base).port}` },
  });
  assert.equal(local.status, 200);
  assert.equal(refreshes(), 1);

  // 本机脚本（curl）没有 Origin，也允许
  const noOrigin = await call(`${base}/api/refresh`, { method: "POST" });
  assert.equal(noOrigin.status, 200);
  assert.equal(refreshes(), 2);
});

test("静态资源：越界路径 403、未知文件 404、非 GET 405、未知接口 404", async (t) => {
  const { base } = await withServer(t);

  const js = await call(`${base}/app.js`);
  assert.equal(js.status, 200);
  assert.match(js.contentType ?? "", /javascript/u);

  // 用 %2f 保留在原段里，绕开 URL 解析器的 .. 归一化，才真的走到目录越界判断
  const escape = await call(`${base}/%2e%2e%2fpackage.json`);
  assert.equal(escape.status, 403);
  assert.ok(!escape.body.includes('"version"'));

  const missing = await call(`${base}/nope.js`);
  assert.equal(missing.status, 404);

  const post = await call(`${base}/index.html`, { method: "POST" });
  assert.equal(post.status, 405);

  const api404 = await call(`${base}/api/unknown`);
  assert.equal(api404.status, 404);
  assert.deepEqual(JSON.parse(api404.body), { error: "Not found" });

  const badUri = await call(`${base}/%E0%A4%A`);
  assert.equal(badUri.status, 400);
});

function rawTcp(port: number, payload: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection(port, "127.0.0.1", () => socket.write(payload));
    let out = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      out += chunk;
    });
    socket.on("end", () => resolvePromise(out));
    socket.on("error", rejectPromise);
  });
}

test("Host 缺失返回 403；Origin 必须同源（跨端口 localhost 拒绝，匹配的 IPv6 Origin 放行）", async (t) => {
  const { base, refreshes } = await withServer(t);
  const port = Number(new URL(base).port);

  const noHost = await rawTcp(port, "GET /api/state HTTP/1.0\r\nConnection: close\r\n\r\n");
  assert.match(noHost, /^HTTP\/1\.1 403/u);

  const crossPort = await call(`${base}/api/refresh`, {
    method: "POST",
    headers: { origin: "http://localhost:9999" },
  });
  assert.equal(crossPort.status, 403);
  assert.equal(refreshes(), 0);

  const ipv6Ok = await rawTcp(
    port,
    `POST /api/refresh HTTP/1.1\r\nHost: [::1]:${port}\r\nOrigin: http://[::1]:${port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
  );
  assert.match(ipv6Ok, /^HTTP\/1\.1 200/u);

  const localHostOk = await rawTcp(
    port,
    `POST /api/refresh HTTP/1.1\r\nHost: localhost:${port}\r\nOrigin: http://localhost:${port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`,
  );
  assert.match(localHostOk, /^HTTP\/1\.1 200/u);
});

test("响应带安全头；非法端口立即报错而不是盲目重试 12 次；EADDRINUSE 才顺延", async (t) => {
  const { base } = await withServer(t);
  const res = await fetch(`${base}/api/state`);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self'/u);
  await res.body?.cancel();

  const mock = { getState: () => ({}), refresh: async () => ({}) } as unknown as StepCodeService;
  await assert.rejects(() => startServer(mock, config, { port: 70_000 }), /非法监听端口/u);

  // 占住一个端口，验证下一个端口顺延成功
  const blocker: Server = createServer();
  await new Promise<void>((resolveListen) => blocker.listen(0, "127.0.0.1", () => resolveListen()));
  const occupiedPort = (blocker.address() as AddressInfo).port;
  t.after(() => new Promise<void>((done) => blocker.close(() => done())));
  const handle = await startServer(mock, config, { port: occupiedPort });
  t.after(() => handle.close());
  assert.ok(handle.port > occupiedPort);
});

test("/api/state 在 service 提供 waitForInitial 时会等待首刷，兼容无该方法的旧 mock", async (t) => {
  let waited = 0;
  const service = {
    getState: () => ({ ready: waited > 0 }),
    waitForInitial: async () => {
      waited += 1;
    },
  } as unknown as StepCodeService;
  const handle = await startServer(service, config, { port: 26_000 + Math.floor(Math.random() * 3_000) });
  t.after(() => handle.close());
  const res = await fetch(`${handle.url}api/state`);
  assert.deepEqual(await res.json(), { ready: true });
  assert.equal(waited, 1);
});

test("CLI 参数严格校验：拼错命令、未知参数、非法端口抛错，新增 --stepcode-port 与 --record", () => {
  const once = parseArgs(["once", "--json", "--record"]);
  assert.equal(once.command, "once");
  assert.equal(once.json, true);
  assert.equal(once.record, true);
  assert.equal(parseArgs(["--port", "5000", "--stepcode-port", "7382"]).port, 5000);
  assert.equal(parseArgs(["--port", "5000", "--stepcode-port", "7382"]).stepcodePort, 7382);
  assert.throws(() => parseArgs(["onse"]), /未知命令/u);
  assert.throws(() => parseArgs(["--wat"]), /未知参数/u);
  assert.throws(() => parseArgs(["--port", "abc"]), /端口非法/u);
  assert.throws(() => parseArgs(["--port", "70000"]), /端口非法/u);
  assert.throws(() => parseArgs(["--port"]), /缺少端口值/u);
  assert.throws(() => parseArgs(["--record"]), /只能与 once/u);
});

test("单实例探测只认本看板特征，避免重复起第二个写库进程", async (t) => {
  const dashboardPayload = { pools: [], meta: { readOnlyPaths: ["/api/v1/credit-campaigns/grants"] } };
  assert.equal(isDashboardStatePayload(dashboardPayload), true);
  assert.equal(isDashboardStatePayload({ pools: [], meta: {} }), false);

  const server = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(dashboardPayload));
  });
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const port = (server.address() as AddressInfo).port;
  const found = await findRunningDashboard(port);
  assert.equal(found, `http://127.0.0.1:${port}/`);
});

test("静态页面满足 CSP（无内联脚本）、主题预恢复脚本在样式表前、无全局 nth-child 隐藏列回归", () => {
  const publicDir = join(import.meta.dirname, "..", "public");
  const html = readFileSync(join(publicDir, "index.html"), "utf8");
  const css = readFileSync(join(publicDir, "styles.css"), "utf8");

  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/iu.test(html), false, "CSP script-src 'self' 下不能出现内联脚本");
  assert.ok(html.indexOf('src="/format.js"') < html.indexOf('href="/theme.css"'), "主题恢复需在样式表前同步执行");
  assert.equal(/thead th:nth-child\(4\)/u.test(css), false);
});
