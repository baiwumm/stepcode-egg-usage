import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DashboardConfig } from "../src/config.ts";
import { StepCodeService } from "../src/service.ts";
import { SnapshotStore } from "../src/store.ts";

const PORT = 45678;

const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")) as unknown;

const json = (body: unknown): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

interface Env {
  config: DashboardConfig;
  store: SnapshotStore;
  secretPath: string;
}

function makeEnv(): Env {
  const dir = mkdtempSync(join(tmpdir(), "scu-service-"));
  const secretPath = join(dir, "web-auth-secret");
  writeFileSync(secretPath, randomBytes(32).toString("base64url"));
  const logPath = join(dir, "web-server.log");
  writeFileSync(
    logPath,
    `--- 2026-12-08T00:00:00.000Z starting C:\\x\\server.js on http://127.0.0.1:${PORT} (node: x) ---\n` +
      `  Local:    http://127.0.0.1:${PORT}/#token=<redacted>\n`,
    "utf8",
  );
  const config: DashboardConfig = {
    logPath,
    secretPath,
    refreshIntervalMs: 180_000,
    servePort: 4780,
    theme: "system",
    openBrowser: false,
  };
  return { config, store: new SnapshotStore(join(dir, "data.db")), secretPath };
}

const urlOf = (input: RequestInfo | URL): URL =>
  new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

const isProbe = (url: URL): boolean => url.pathname.includes("__stepcode_usage_dashboard_probe");

test("接口 401 时重读密钥重签一次并重试成功", async () => {
  const env = makeEnv();
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    calls.push(url.pathname);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    // 第一轮的两个接口都返回 401：模拟 StepCode 重启后密钥已轮换
    if (calls.length <= 3) return new Response("{}", { status: 401 });
    return json(url.pathname.endsWith("/grants") ? fixture("real-grants.json") : fixture("real-plan-usage.json"));
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const state = await service.refresh({ fresh: true });
  env.store.close();

  assert.equal(state.connection.state, "connected");
  assert.equal(state.connection.port, PORT);
  assert.equal(state.connection.reauth, true);
  assert.equal(state.grants.length, 14);
  // 第一次：探活 + 两个 401；重签后：探活 + 两个 200
  assert.equal(calls.length, 6);
});

test("plan/usage 返回 expired 时给出独立状态，活动额度照常展示", async () => {
  const env = makeEnv();
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    if (url.pathname.endsWith("/grants")) return json(fixture("real-grants.json"));
    return json({ status: "expired" });
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const state = await service.refresh({ fresh: true });
  env.store.close();

  assert.equal(state.connection.state, "connected");
  assert.equal(state.account.planStatus, "expired");
  assert.equal(state.stale, true);
  assert.equal(state.grants.length, 14);
  assert.equal(
    state.pools.some((pool) => pool.key === "campaign"),
    true,
  );
  assert.equal(state.connection.reauth, undefined);
});

test("先成功后过期：保留上一次的套餐数据，只降级状态", async () => {
  const env = makeEnv();
  let expired = false;
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    if (url.pathname.endsWith("/grants")) return json(fixture("real-grants.json"));
    return json(expired ? { status: "expired" } : fixture("plan-usage.json"));
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const ready = await service.refresh({ fresh: true });
  assert.equal(ready.account.planStatus, "ready");
  assert.equal(
    ready.pools.some((pool) => pool.key === "subscription"),
    true,
  );

  expired = true;
  const after = await service.refresh({ fresh: true });
  env.store.close();

  assert.equal(after.account.planStatus, "expired");
  assert.equal(after.stale, true);
  // 套餐卡还在（用的是上一次成功的数据），但状态已经明确是登录过期
  assert.equal(
    after.pools.some((pool) => pool.key === "subscription"),
    true,
  );
});
