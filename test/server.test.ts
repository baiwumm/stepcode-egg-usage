import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import type { DashboardConfig } from "../src/config.ts";
import { startServer } from "../src/server.ts";
import type { StepCodeService } from "../src/service.ts";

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
});
