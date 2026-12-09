import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCampaigns, parseGrants, parsePlanUsage, ShapeError } from "../src/stepcode/shape.ts";
import {
  buildBurn,
  buildGrantBatches,
  buildGrantRows,
  buildModelBreakdown,
  buildPools,
  buildUsageStats,
  buildWindows,
  campaignTotals,
  clockSkewMs,
  combinedRemaining,
  daysOfSupply,
  fillDays,
  localDateString,
} from "../src/aggregate.ts";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", name), "utf8")) as unknown;

test("plan/usage fixture 解析出套餐、加油包、窗口与每日用量", () => {
  const parsed = parsePlanUsage(read("plan-usage.json"));
  assert.equal(parsed.status, "ready");
  const dashboard = parsed.dashboard!;
  assert.equal(dashboard.subscribed, true);
  assert.equal(dashboard.plan?.name, "Step Plan Pro");
  assert.equal(dashboard.creditBuckets.length, 2);
  assert.equal(dashboard.credit?.remaining, 1234567);
  assert.equal(dashboard.topupCredit?.total, 500000);
  assert.equal(dashboard.windows.length, 2);
  assert.equal(dashboard.resetCards, 2);
  assert.equal(dashboard.usage.days.length, 6);
  assert.equal(dashboard.usage.days[0]?.date, "2026-12-03");
});

test("expired / unavailable 状态不带 dashboard 也不抛错", () => {
  assert.deepEqual(parsePlanUsage({ status: "expired" }), { status: "expired" });
  assert.deepEqual(parsePlanUsage({ status: "unavailable" }), { status: "unavailable" });
  assert.deepEqual(parsePlanUsage({ status: "ready" }), { status: "ready" });
  assert.throws(() => parsePlanUsage(null), ShapeError);
});

test("grants：字符串与小数金额被解析为数字，同活动多期不冲突", () => {
  const parsed = parseGrants(read("grants.json"));
  assert.equal(parsed.upstreamStatus, 1);
  assert.equal(parsed.grants.length, 3);
  assert.equal(parsed.total?.creditResidual, 1499999.5);
  const [first, second] = parsed.grants;
  assert.equal(first?.creditTotal, 1000000);
  assert.equal(second?.creditUsed, 800000.5);
  assert.notEqual(first?.key, second?.key);
  assert.equal(new Set(parsed.grants.map((grant) => grant.key)).size, 3);
});

test("grant 缺失 creditResidual 时用总额减已用兜底", () => {
  const parsed = parseGrants({
    status: 1,
    grants: [{ seriesCode: "x", name: "x", creditTotal: "100", creditUsed: "30" }],
  });
  assert.equal(parsed.grants[0]?.creditResidual, 70);
});

test("池分开展示：活动池按有效期拆分，未过期才计入可用", () => {
  const plan = parsePlanUsage(read("plan-usage.json")).dashboard!;
  const grants = parseGrants(read("grants.json"));
  // fixture 的 serverTime（2025-12-08）时三笔都还在有效期内
  const beforeExpiry = 1765180800000;
  const pools = buildPools(plan, grants, beforeExpiry);
  assert.deepEqual(
    pools.map((pool) => pool.key),
    ["subscription", "topup", "campaign"],
  );
  assert.equal(pools[0]?.remaining, 1234567);
  assert.equal(pools[0]?.remainingPercent, (1234567 / 2000000) * 100);
  // 第三笔（去年活动）早就过期，所以可用总额是 250 万，过期未用 20 万单列
  assert.equal(pools[2]?.total, 2500000);
  assert.equal(pools[2]?.remaining, 1299999.5);
  assert.equal(pools[2]?.grantCount, 3);
  assert.equal(pools[2]?.usableCount, 2);
  assert.equal(pools[2]?.usableResidual, 1299999.5);
  assert.equal(pools[2]?.expiredResidual, 200000);
  assert.equal(pools[2]?.grantedTotal, 3000000);
  // 三个池独立相加，仅用于「合计」小字
  assert.equal(combinedRemaining(pools), 1234567 + 420000 + 1299999.5);

  // 到 2026-12 时三笔全部过期：可用为 0，但累计发放仍要保留下来
  const afterExpiry = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const expired = buildPools(plan, grants, afterExpiry).find((pool) => pool.key === "campaign");
  assert.equal(expired?.remaining, 0);
  assert.equal(expired?.grantedTotal, 3000000);
  assert.equal(expired?.grantedUsed, 1500000.5);
  assert.equal(expired?.expiredResidual, 1499999.5);
  assert.equal(expired?.remainingPercent, undefined);
});

test("活动池在 total 缺失时用 grant 求和", () => {
  const grants = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "a", name: "a", creditTotal: "100", creditUsed: "20", creditResidual: "80" },
      { seriesCode: "b", name: "b", creditTotal: "50", creditUsed: "10", creditResidual: "40" },
    ],
  });
  const pools = buildPools(undefined, grants);
  assert.equal(pools.length, 1);
  assert.equal(pools[0]?.total, 150);
  assert.equal(pools[0]?.remaining, 120);
});

test("窗口百分比转成剩余口径", () => {
  const plan = parsePlanUsage(read("plan-usage.json")).dashboard!;
  const windows = buildWindows(plan);
  assert.equal(windows[0]?.id, "five_hour");
  assert.equal(windows[0]?.remainingPercent, 57.5);
  assert.equal(windows[1]?.label, "每周窗口");
});

test("用量概览：调用总数、使用天数、连续使用与日均", () => {
  const plan = parsePlanUsage(read("real-plan-usage.json")).dashboard!;
  const stats = buildUsageStats(plan.usage, new Date(2026, 11, 8, 12, 0, 0).getTime());
  assert.equal(stats.totalCalls, 10706);
  assert.equal(stats.totalCredit, 3126565416);
  assert.equal(stats.activeDays, 37);
  assert.equal(stats.firstActiveDate, "2026-09-20");
  assert.equal(stats.lastActiveDate, "2026-12-04");
  // 最后一天是 12-04，离今天（12-08）已经断了
  assert.equal(stats.streakDays, 0);
  assert.equal(Math.round(stats.avgCreditPerActiveDay), Math.round(3126565416 / 37));
});

test("连续使用从今天往回数，今天没用量就是 0", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const streak = buildUsageStats(
    {
      days: [
        { date: "2026-12-05", calls: 1, credit: 1 },
        { date: "2026-12-06", calls: 1, credit: 1 },
        { date: "2026-12-07", calls: 2, credit: 2 },
        { date: "2026-12-08", calls: 3, credit: 3 },
      ],
      totalCalls: 7,
      totalCredit: 7,
    },
    now,
  );
  assert.equal(streak.streakDays, 4);
  assert.equal(streak.activeDays, 4);

  const stale = buildUsageStats(
    { days: [{ date: "2026-12-06", calls: 1, credit: 1 }], totalCalls: 1, totalCredit: 1 },
    now,
  );
  assert.equal(stale.streakDays, 0);
});

test("补齐缺失日期，空的标记 empty", () => {
  const now = new Date("2026-12-08T12:00:00").getTime();
  const days = [
    { date: "2026-12-06", calls: 3, credit: 30 },
    { date: "2026-12-08", calls: 1, credit: 10 },
  ];
  const filled = fillDays(days, 4, now);
  assert.deepEqual(
    filled.map((point) => point.date),
    ["2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"],
  );
  assert.equal(filled[0]?.empty, true);
  assert.equal(filled[1]?.credit, 30);
  assert.equal(filled[2]?.credit, 0);
  assert.equal(filled[3]?.empty, undefined);
});

test("本地日期字符串不跳天", () => {
  const now = new Date(2026, 11, 8, 23, 30, 0).getTime();
  assert.equal(localDateString(now), "2026-12-08");
});

test("明细可用优先、过期沉底，未过期快到期的在前", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const parsed = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "early", name: "", creditTotal: "100", creditUsed: "100", expireAt: "1796176800" },
      { seriesCode: "late", name: "", creditTotal: "100", creditUsed: "100", expireAt: "1796572799" },
      {
        seriesCode: "usable",
        name: "",
        creditTotal: "100",
        creditUsed: "10",
        creditResidual: "90",
        expireAt: "1796800000",
        usableNow: true,
      },
    ],
  });
  const rows = buildGrantRows(parsed.grants, new Map(), now);
  assert.deepEqual(
    rows.map((row) => row.seriesCode),
    ["usable", "early", "late"],
  );

  // 到期时间相同时，剩余多的排前面（部分用过的那笔更值得先看到）
  const tie = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "a", name: "", creditTotal: "100", creditUsed: "100", expireAt: "1796572799" },
      { seriesCode: "b", name: "", creditTotal: "100", creditUsed: "40", creditResidual: "60", expireAt: "1796572799" },
    ],
  });
  const tieRows = buildGrantRows(tie.grants, new Map(), now);
  assert.deepEqual(
    tieRows.map((row) => row.seriesCode),
    ["b", "a"],
  );
});

test("未过期的额度快到期的在前", () => {
  const now = new Date(2026, 11, 9, 12, 0, 0).getTime();
  const day = 86_400_000;
  const parsed = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "far", name: "", creditTotal: "100", expireAt: (now + 9 * day) / 1000 },
      { seriesCode: "soon", name: "", creditTotal: "100", expireAt: (now + 3 * day) / 1000 },
      { seriesCode: "mid", name: "", creditTotal: "100", expireAt: (now + 6 * day) / 1000 },
    ],
  });
  const rows = buildGrantRows(parsed.grants, new Map(), now);
  assert.deepEqual(
    rows.map((row) => row.seriesCode),
    ["soon", "mid", "far"],
  );
});

test("grant 行按可用优先排序，过期排最后", () => {
  const grants = parseGrants(read("grants.json"));
  const firstSeen = new Map(grants.grants.map((grant, index) => [grant.key, { firstSeenMs: 1000 + index }]));
  const rows = buildGrantRows(grants.grants, firstSeen, 1765180800000);
  assert.equal(rows.length, 3);
  assert.equal(rows[rows.length - 1]?.expired, true);
  assert.equal(rows[0]?.usableNow, true);
  // 未过期的按到期时间升序：排在首位的是最先到期的那笔（fixture 里第一笔），带上了自己的首次观测时间
  assert.equal(rows[0]?.creditResidual, 600000);
  assert.equal(rows[0]?.firstSeenMs, 1000);
});

test("首次观测不晚于看板首次落库的额度标为启用前已有", () => {
  const parsed = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "a", name: "", creditTotal: "100" },
      { seriesCode: "b", name: "", creditTotal: "100" },
    ],
  });
  const firstSeen = new Map([
    [parsed.grants[0]!.key, { firstSeenMs: 1_000 }],
    [parsed.grants[1]!.key, { firstSeenMs: 5_000 }],
  ]);
  const now = Date.now();
  const rows = buildGrantRows(parsed.grants, firstSeen, now, 1_000);
  assert.equal(rows.find((row) => row.seriesCode === "a")?.preExisting, true);
  assert.equal(rows.find((row) => row.seriesCode === "b")?.preExisting, false);
  // 没传首次观测时刻时不打标
  assert.equal(buildGrantRows(parsed.grants, firstSeen, now)[0]?.preExisting, undefined);
});

test("日均消耗与今日消耗", () => {
  const now = new Date("2026-12-08T12:00:00").getTime();
  const days = [
    { date: "2026-12-06", calls: 1, credit: 10 },
    { date: "2026-12-07", calls: 1, credit: 20 },
    { date: "2026-12-08", calls: 1, credit: 30 },
  ];
  const burn = buildBurn(days, now);
  assert.equal(burn.todayCredit, 30);
  // 近 7 日按自然日摊：三天共 60，摊到 7 天
  assert.equal(burn.avg7, 60 / 7);
  assert.equal(burn.avg30, 2);
  // 断档的日子按 0 计：12-01 不在近 7 日窗口内
  const gapped = buildBurn(
    [
      { date: "2026-12-01", calls: 1, credit: 70 },
      { date: "2026-12-08", calls: 1, credit: 30 },
    ],
    now,
  );
  assert.equal(gapped.avg7, 30 / 7);
});

test("真实用量：近 7 日按自然日摊", () => {
  const plan = parsePlanUsage(read("real-plan-usage.json")).dashboard!;
  const burn = buildBurn(plan.usage.days, new Date(2026, 11, 8, 12, 0, 0).getTime());
  assert.equal(Math.round(burn.avg7), 115_319_579);
});

test("真实 grants：上游 total 为 0 时以逐笔求和为准，有效与已过期分开", () => {
  const parsed = parseGrants(read("real-grants.json"));
  // 上游对这份真实响应返回的 total 全是 "0"，不能当主数字
  assert.deepEqual(parsed.total, { creditTotal: 0, creditUsed: 0, creditResidual: 0 });
  assert.equal(parsed.grants.length, 14);

  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const totals = campaignTotals(parsed, now);
  // 14 笔的 expireAt 都在过去，所以“当前有效”为 0，累计发放仍是 28 亿
  assert.equal(totals?.total, 0);
  assert.equal(totals?.residual, 0);
  assert.equal(totals?.usableCount, 0);
  assert.equal(totals?.usableResidual, 0);
  assert.equal(totals?.grantCount, 14);
  assert.equal(totals?.grantedTotal, 2_800_500_000);
  assert.equal(totals?.grantedUsed, 2_623_117_408);
  assert.equal(totals?.expiredResidual, 177_382_592);

  const campaign = buildPools(undefined, parsed, now).find((pool) => pool.key === "campaign");
  assert.equal(campaign?.remaining, 0);
  assert.equal(campaign?.grantedTotal, 2_800_500_000);
  assert.equal(campaign?.grantedUsed, 2_623_117_408);
  assert.equal(campaign?.expiredResidual, 177_382_592);
  assert.equal(campaign?.remainingPercent, undefined);
});

test("活动列表：可领标记、领取入口与页模板被解析，空字段被忽略", () => {
  const parsed = parseCampaigns(read("real-campaigns.json"));
  assert.equal(parsed.upstreamStatus, 1);
  assert.equal(parsed.hasAvailableActivity, false);
  assert.equal(parsed.activities.length, 1);
  assert.equal(parsed.activities[0]?.seriesCode, "2026-1219");
  assert.equal(parsed.activities[0]?.state, 6);
  assert.equal(parsed.activities[0]?.verifyUrl, undefined);
  assert.equal(parsed.activities[0]?.pageTemplates[0]?.pageTemplateId, "cpt_59e14878993fafbb6e07");

  const available = parseCampaigns({
    status: 1,
    hasAvailableActivity: true,
    activities: [
      {
        seriesCode: "2026-1220",
        activityType: 2,
        state: 1,
        waitReason: 3,
        ineligibleReason: 4,
        verifyUrl: "https://example.com/claim",
        pageTemplates: [{ pageType: 1, pageTemplateId: "cpt_1" }, { pageType: null }],
      },
    ],
  });
  assert.equal(available.hasAvailableActivity, true);
  assert.equal(available.activities[0]?.waitReason, 3);
  assert.equal(available.activities[0]?.ineligibleReason, 4);
  assert.equal(available.activities[0]?.verifyUrl, "https://example.com/claim");
  assert.deepEqual(available.activities[0]?.pageTemplates, [{ pageType: 1, pageTemplateId: "cpt_1" }]);
  assert.throws(() => parseCampaigns(null), ShapeError);
});

test("到期批次：同一到期时间的多笔归批，未过期批次排前面", () => {
  const parsed = parseGrants(read("real-grants.json"));
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const batches = buildGrantBatches(parsed.grants, new Map(), now);
  assert.equal(batches.length, 4);
  assert.equal(
    batches.reduce((sum, batch) => sum + batch.grantCount, 0),
    14,
  );
  // 全部过期时按到期时间从近到远，12-06 那批 10 笔
  assert.equal(batches[0]?.grantCount, 10);
  assert.equal(batches[0]?.expired, true);
  assert.equal(batches[0]?.grantedTotal, 2_200_000_000);
  assert.equal(batches[0]?.expiredResidual, 177_382_592);
  assert.equal(batches[0]?.remaining, 0);

  // 12-02 凌晨：仍有未过期批次，排在过期批次之前
  const live = buildGrantBatches(parsed.grants, new Map(), new Date(2026, 11, 2, 0, 0, 0).getTime());
  assert.equal(live.length, 4);
  assert.equal(
    live.every((batch) => batch.expired === false),
    true,
  );
  assert.equal(live[0]?.expireAtMs, new Date(2026, 11, 2, 10, 0, 0).getTime());
  assert.equal(live[0]?.grantCount, 2);
});

test("可用天数：按近 7 日均耗估算，无可用量或无消耗时不估算", () => {
  assert.equal(daysOfSupply(100, 20), 5);
  assert.equal(daysOfSupply(0, 20), undefined);
  assert.equal(daysOfSupply(100, 0), undefined);
  assert.equal(daysOfSupply(undefined, 20), undefined);
});

test("按模型汇总消耗并按降序排列", () => {
  const plan = parsePlanUsage(read("plan-usage.json")).dashboard!;
  const models = buildModelBreakdown(plan.usage.records);
  assert.equal(models[0]?.modelId, "step-5");
  assert.equal(models[0]?.credit, 32100 + 24500);
  assert.equal(models[1]?.modelId, "step-4-turbo");
});

test("明细状态：用完、过期、可用、定时、暂不可用，并原样带上游状态码", () => {
  const now = new Date(2026, 11, 9, 12, 0, 0).getTime();
  const day = 86_400_000;
  const parsed = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "used", name: "", status: 4, creditTotal: "100", creditUsed: "100", creditResidual: "0", expireAt: (now - day) / 1000 },
      { seriesCode: "expired", name: "", status: 4, creditTotal: "100", creditUsed: "10", creditResidual: "90", expireAt: (now - day) / 1000 },
      { seriesCode: "usable", name: "", status: 2, creditTotal: "100", creditUsed: "0", creditResidual: "100", expireAt: (now + day) / 1000, usableNow: true },
      { seriesCode: "scheduled", name: "", status: 3, creditTotal: "100", creditUsed: "0", creditResidual: "100", expireAt: (now + day) / 1000, nextUsableAt: (now + 3_600_000) / 1000 },
      { seriesCode: "unavailable", name: "", status: 5, creditTotal: "100", creditUsed: "0", creditResidual: "100", expireAt: (now + day) / 1000 },
    ],
  });
  const byCode = new Map(buildGrantRows(parsed.grants, new Map(), now).map((row) => [row.seriesCode, row]));
  assert.equal(byCode.get("used")?.state, "used-up");
  assert.equal(byCode.get("expired")?.state, "expired");
  assert.equal(byCode.get("usable")?.state, "usable");
  assert.equal(byCode.get("scheduled")?.state, "scheduled");
  assert.equal(byCode.get("unavailable")?.state, "unavailable");
  assert.deepEqual(
    [...byCode.values()].map((row) => row.status).sort(),
    [2, 3, 4, 4, 5],
  );
  // 构造样例里 campaign-2025-old 的上游状态码 2 原样带出
  const fixtureGrants = parseGrants(read("grants.json"));
  assert.equal(
    buildGrantRows(fixtureGrants.grants, new Map(), now).find((row) => row.seriesCode === "campaign-2025-old")?.status,
    2,
  );
});

test("批次带上现在能用的剩余", () => {
  const now = Date.now();
  const parsed = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "a", name: "", creditTotal: "100", creditUsed: "40", creditResidual: "60", expireAt: (now + 5 * 86_400_000) / 1000, usableNow: true },
      { seriesCode: "b", name: "", creditTotal: "100", creditUsed: "60", creditResidual: "40", expireAt: (now + 5 * 86_400_000) / 1000, usableNow: false },
    ],
  });
  const [batch] = buildGrantBatches(parsed.grants, new Map(), now);
  assert.equal(batch?.remaining, 100);
  assert.equal(batch?.usableResidual, 60);
});

test("时钟偏差：正数表示本机快", () => {
  assert.equal(clockSkewMs(1000, 1000), 0);
  assert.equal(clockSkewMs(undefined, 1000), undefined);
  assert.equal(clockSkewMs(1000, 310_000), 309_000);
});
