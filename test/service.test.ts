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

test("畸形 HTTP 200 不再静默清零：保留旧 grants、标 stale 与旧 grantsUpdatedAtMs，partial 轮不伪造 grants 观测", async (t) => {
  const env = makeEnv(t);
  let mode: "ok" | "malformed200" | "grants500" = "ok";
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    if (mode === "malformed200") {
      if (url.pathname.endsWith("/plan/usage")) return json({ status: "ready" }); // ready 却无 dashboard
      if (url.pathname.endsWith("/grants")) return json({ status: 1 }); // 缺 grants 数组
      return json({ status: 1, activities: null });
    }
    if (mode === "grants500" && url.pathname.endsWith("/grants")) {
      return new Response("boom", { status: 500 });
    }
    return json(byEndpoint(url));
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const s1 = await service.refresh({ fresh: true });
  assert.equal(s1.grants.length, 14);
  assert.equal(s1.grantsFresh, true);
  assert.equal(typeof s1.grantsUpdatedAtMs, "number");
  assert.equal(s1.initializing, false);

  mode = "malformed200";
  const s2 = await service.refresh({ fresh: true });
  assert.equal(s2.grants.length, 14, "畸形响应绝不能把旧 grants 覆盖成空数组");
  assert.equal(s2.stale, true);
  assert.ok(s2.error);
  assert.equal(s2.grantsUpdatedAtMs, s1.grantsUpdatedAtMs);

  // 只 grants 500（plan 与 campaigns 成功）：属于 partial 而非 allFailed，保留旧数据且记录 grants_observed=0
  mode = "grants500";
  const s3 = await service.refresh({ fresh: true });
  assert.equal(s3.connection.state, "connected");
  assert.equal(s3.grants.length, 14);
  assert.equal(s3.grantsStale, true);
  assert.equal(s3.stale, true);
  assert.equal(s3.error?.kind, "partial");
  assert.equal(s3.grantsUpdatedAtMs, s1.grantsUpdatedAtMs);
  assert.equal(s3.fetchedAtMs, s1.grantsUpdatedAtMs);

  const lastObs = env.store["db"]
    .prepare("select grants_observed, campaign_residual from obs order by at_ms desc limit 1")
    .get() as Record<string, number | null>;
  assert.equal(Number(lastObs.grants_observed), 0);
  assert.equal(lastObs.campaign_residual, null);
});

test("从未成功拉到 grants 时不给 campaign 池与 grantsUpdatedAtMs（前端据此显示 — 而不是 0）", async (t) => {
  const env = makeEnv(t);
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    if (url.pathname.endsWith("/grants")) return json({ status: 0, desc: "rate limited" });
    return json(byEndpoint(url));
  };
  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const state = await service.refresh({ fresh: true });
  assert.equal(state.connection.state, "connected");
  assert.equal(state.grantsUpdatedAtMs, undefined);
  assert.equal(state.grantsFresh, false);
  assert.equal(state.stale, true);
  assert.ok(state.error);
  assert.equal(state.pools.some((pool) => pool.key === "campaign"), false);
});

test("并发 fresh 刷新合并等待：非 fresh 在跑时 fresh 请求不会 0ms 假返回旧状态", { timeout: 5_000 }, async (t) => {
  const env = makeEnv(t);
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let firstProbe = true;
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) {
      if (firstProbe) {
        firstProbe = false;
        await gate;
      }
      return new Response("{}", { status: 404 });
    }
    return json(byEndpoint(url));
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const autoPromise = service.refresh({ fresh: false });
  await new Promise((resolve) => setTimeout(resolve, 30));

  let freshDone = false;
  const manualPromise = service.refresh({ fresh: true }).then((s) => {
    freshDone = true;
    return s;
  });
  const manual2Promise = service.refresh({ fresh: true });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(freshDone, false, "fresh 请求必须等到补跑 fresh 完成才 resolve");

  releaseGate();
  const [autoState, manualState] = await Promise.all([autoPromise, manualPromise, manual2Promise]);
  assert.equal(manualState.connection.state, "connected");
  assert.equal(manualState.grants.length, 14);
  assert.equal(manualState, autoState, "共享同一个驱动结果");
});

test("服务层面同一逻辑面额链只产生一笔 grant 与一条出现记录", async (t) => {
  const env = makeEnv(t);
  const expireAt = "1799596799";
  let total = 300_000_000;
  let used = 0;
  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    if (url.pathname.endsWith("/grants")) {
      return json({
        status: 1,
        serverTime: 1798189000,
        grants: [
          {
            seriesCode: "2026-fissioninv",
            name: "邀请奖励",
            status: 2,
            creditTotal: String(total),
            creditUsed: String(used),
            creditResidual: String(total - used),
            expireAt,
            usableNow: true,
          },
        ],
      });
    }
    if (url.pathname.endsWith("/credit-campaigns")) return json({ status: 1, hasAvailableActivity: false, activities: [] });
    return json(byEndpoint(url));
  };
  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  const s1 = await service.refresh({ fresh: true });
  await new Promise((resolve) => setTimeout(resolve, 5));
  used = 38_580;
  total = 900_000_000;
  const s2 = await service.refresh({ fresh: true });
  total = 1_200_000_000;
  const s3 = await service.refresh({ fresh: true });

  assert.equal(s3.grants.length, 1);
  assert.equal(s3.grants[0]?.key, s1.grants[0]?.key);
  assert.equal(s3.grants[0]?.firstSeenMs, s1.grants[0]?.firstSeenMs);
  assert.equal(s3.grants[0]?.creditTotal, 1_200_000_000);
  assert.equal(s2.appearances.filter((a) => a.seriesCode === "2026-fissioninv").length, 1);
  assert.equal(s3.appearances.filter((a) => a.seriesCode === "2026-fissioninv").length, 1);
  assert.equal(s3.appearanceSummary.preExistingCount, 1);
});

test("可用天数按有效观测跨度归一：不足 24h 不估算，够 24h 后按真实日均而非固定除以 7", async (t) => {
  const env = makeEnv(t);
  let clock = new Date(2026, 11, 25, 12, 0, 0).getTime();
  t.mock.method(Date, "now", () => clock);
  let used = 0;
  const total = 1_200_000_000;
  const expireSec = (clock + 30 * 86_400_000) / 1000;

  const fetchImpl: typeof fetch = async (input) => {
    const url = urlOf(input);
    if (isProbe(url)) return new Response("{}", { status: 404 });
    if (url.pathname.endsWith("/grants")) {
      return json({
        status: 1,
        grants: [
          { seriesCode: "burn-test", name: "测试", status: 2, creditTotal: String(total), creditUsed: String(used), creditResidual: String(total - used), expireAt: expireSec, usableNow: true },
        ],
      });
    }
    if (url.pathname.endsWith("/credit-campaigns")) return json({ status: 1, hasAvailableActivity: false, activities: [] });
    // 无 days，确保不回退到全部额度 burn.avg7
    return json({ status: "ready", dashboard: { subscribed: false, creditBuckets: [], windows: [], resetCards: 0, usage: { days: [], records: [], totalCalls: 0, totalCredit: 0 } } });
  };

  const service = new StepCodeService(env.config, env.store, { fetchImpl });
  await service.refresh({ fresh: false });
  clock += 2 * 3_600_000;
  used = 38_580;
  const s2h = await service.refresh({ fresh: false });
  assert.equal(s2h.campaignDaysLeft, undefined);
  assert.equal(s2h.campaignDaysReason, "insufficient-window");

  clock += 26 * 3_600_000; // 首末观测跨度 28h
  used = 76_160;
  const s28h = await service.refresh({ fresh: false });
  assert.equal(s28h.campaignDaysBasis, "campaign");
  assert.equal(typeof s28h.campaignDaysLeft, "number");
  const expectedAvg = 76_160 / (28 / 24);
  const expectedDays = (total - used) / expectedAvg;
  assert.ok(Math.abs(s28h.campaignDaysLeft! - expectedDays) < 1, `期望接近 ${expectedDays}，实际 ${s28h.campaignDaysLeft}`);
});
