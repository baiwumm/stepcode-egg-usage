import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

const byEndpoint = (url: URL): unknown => {
  if (url.pathname.endsWith("/credit-campaigns/grants")) return fixture("real-grants.json");
  if (url.pathname.endsWith("/credit-campaigns")) return fixture("real-campaigns.json");
  return fixture("real-plan-usage.json");
};

interface Env {
  config: DashboardConfig;
  store: SnapshotStore;
  secretPath: string;
}

function makeEnv(t: TestContext): Env {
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
  const store = new SnapshotStore(join(dir, "data.db"));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { config, store, secretPath };
}

const urlOf = (input: RequestInfo | URL): URL =>
  new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);

const isProbe = (url: URL): boolean => url.pathname.includes("__stepcode_usage_dashboard_probe");

test("接口 401 时重读密钥重签一次并重试成功", async (t) => {
  const env = makeEnv(t);
  const calls: string[] = [];
  let probes = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    calls.push(`${url.pathname}${url.search}`);
    if (isProbe(url)) {
      probes += 1;
      return new Response("{}", { status: 404 });
    }
    // 第一轮的三个接口都返回 401：模拟 StepCode 重启后密钥已轮换
    if (probes === 1) return new Response("{}", { status: 401 });
    return json(byEndpoint(url));
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const state = await service.refresh({ fresh: true });

  assert.equal(state.connection.state, "connected");
  assert.equal(state.connection.port, PORT);
  assert.equal(state.connection.reauth, true);
  assert.equal(state.grants.length, 14);
  // 手动刷新（fresh=true）时三个接口都带 fresh=1
  const freshCalls = calls.filter((call) => call.includes("fresh=1"));
  assert.equal(freshCalls.length, 6);
  for (const path of ["/api/v1/account/plan/usage", "/api/v1/credit-campaigns/grants", "/api/v1/credit-campaigns"]) {
    assert.equal(calls.filter((call) => call.startsWith(`${path}?fresh=1`)).length, 2);
  }
  // 第一次：探活 + 三个 401；重签后：探活 + 三个 200
  assert.equal(calls.length, 8);
});

test("活动列表与到期批次：状态码原样透传，批次按到期归并", async (t) => {
  const env = makeEnv(t);
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    return json(byEndpoint(url));
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const state = await service.refresh({ fresh: true });

  assert.equal(state.campaigns.hasAvailableActivity, false);
  assert.equal(state.campaigns.upstreamStatus, 1);
  assert.equal(state.campaigns.activities.length, 1);
  assert.equal(state.campaigns.activities[0]?.seriesCode, "2026-1219");
  assert.equal(state.campaigns.activities[0]?.state, 6);
  assert.equal(state.campaigns.activities[0]?.verifyUrl, undefined);
  // 活动状态的起始时间来自本次刷新后的本地观测
  assert.equal(typeof state.campaigns.activities[0]?.sinceMs, "number");
  // 上游时间与时钟偏差只在本次 grants 请求成功时带出
  assert.equal(typeof state.meta.upstreamTimeMs, "number");
  assert.equal(typeof state.meta.clockSkewMs, "number");

  // 14 笔按到期时间归成 4 批，12-06 那批 10 笔
  assert.equal(state.grantBatches.length, 4);
  assert.equal(
    state.grantBatches.reduce((sum, batch) => sum + batch.grantCount, 0),
    14,
  );
  const latest = state.grantBatches.find((batch) => batch.grantCount === 10);
  assert.ok(latest);
  assert.equal(latest?.expiredResidual, 177_382_592);
  // 当前可用为 0，不估算天数；口径字段与天数成对出现
  assert.equal(state.campaignDaysLeft, undefined);
  assert.equal(state.campaignDaysBasis, undefined);
});

test("plan/usage 返回 expired 时给出独立状态，活动额度照常展示", async (t) => {
  const env = makeEnv(t);
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    if (url.pathname.endsWith("/grants")) return json(fixture("real-grants.json"));
    if (url.pathname.endsWith("/credit-campaigns")) return json(fixture("real-campaigns.json"));
    return json({ status: "expired" });
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const state = await service.refresh({ fresh: true });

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

test("先成功后过期：保留上一次的套餐数据，只降级状态", async (t) => {
  const env = makeEnv(t);
  let expired = false;
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    if (url.pathname.endsWith("/grants")) return json(fixture("real-grants.json"));
    if (url.pathname.endsWith("/credit-campaigns")) return json(fixture("real-campaigns.json"));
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

  assert.equal(after.account.planStatus, "expired");
  assert.equal(after.stale, true);
  // 套餐卡还在（用的是上一次成功的数据），但状态已经明确是登录过期
  assert.equal(
    after.pools.some((pool) => pool.key === "subscription"),
    true,
  );
});
