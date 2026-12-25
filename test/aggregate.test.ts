import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseCampaigns, parseGrants, parsePlanUsage, ShapeError } from "../src/stepcode/shape.ts";
import "../public/format.js";
import "../public/app.js";
import {
  assignLogicalKeys,
  buildBurn,
  buildGrantBatches,
  buildGrantRows,
  buildPools,
  campaignTotals,
  clockSkewMs,
  daysOfSupply,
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

test("expired / unavailable 状态不带 dashboard 也不抛错，ready 缺 dashboard 视为畸形", () => {
  assert.deepEqual(parsePlanUsage({ status: "expired" }), { status: "expired" });
  assert.deepEqual(parsePlanUsage({ status: "unavailable" }), { status: "unavailable" });
  assert.throws(() => parsePlanUsage({ status: "ready" }), ShapeError);
  assert.throws(() => parsePlanUsage(null), ShapeError);
});

test("plan/usage 缺少顶层 status 时以 dashboard 存在为准（StepCode 1.1.1 起不再带 status）", () => {
  const stripped = { ...(read("real-plan-usage.json") as Record<string, unknown>) };
  delete stripped.status;
  const parsed = parsePlanUsage(stripped);
  assert.equal(parsed.status, "ready");
  assert.match(parsed.dashboard!.usage.days[0]!.date, /^\d{4}-\d{2}-\d{2}$/u);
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

test("本地日期字符串不跳天", () => {
  const now = new Date(2026, 11, 8, 23, 30, 0).getTime();
  assert.equal(localDateString(now), "2026-12-08");
});

test("明细按批次编号倒序，不看可用与过期状态", () => {
  const now = new Date(2026, 11, 8, 12, 0, 0).getTime();
  const parsed = parseGrants({
    status: 1,
    grants: [
      // 编号大的先排，即使它已过期；编号小的即使仍可用也排在后面
      { seriesCode: "2026-1218", name: "", creditTotal: "100", creditUsed: "100", expireAt: "1796176800" },
      {
        seriesCode: "2026-1217",
        name: "",
        creditTotal: "100",
        creditUsed: "10",
        creditResidual: "90",
        expireAt: "1796800000",
        usableNow: true,
      },
      { seriesCode: "2026-1216", name: "", creditTotal: "100", creditUsed: "100", expireAt: "1796572799" },
    ],
  });
  const rows = buildGrantRows(parsed.grants, new Map(), now);
  assert.deepEqual(
    rows.map((row) => row.seriesCode),
    ["2026-1218", "2026-1217", "2026-1216"],
  );

  // 编号也相同时，剩余多的排前面
  const tie = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "2026-1208", name: "", creditTotal: "100", creditUsed: "100", expireAt: "1796572799" },
      { seriesCode: "2026-1217", name: "", creditTotal: "100", creditUsed: "40", creditResidual: "60", expireAt: "1796572799" },
      { seriesCode: "2026-1218", name: "", creditTotal: "100", creditUsed: "90", creditResidual: "10", expireAt: "1796572799" },
    ],
  });
  const tieRows = buildGrantRows(tie.grants, new Map(), now);
  assert.deepEqual(
    tieRows.map((row) => row.seriesCode),
    ["2026-1218", "2026-1217", "2026-1208"],
  );

  // 编号也相同时，剩余多的排前面
  const sameCode = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "2026-1218", name: "", creditTotal: "100", creditUsed: "90", creditResidual: "10", expireAt: "1796572799" },
      { seriesCode: "2026-1218", name: "", creditTotal: "200", creditUsed: "100", creditResidual: "100", expireAt: "1796572799" },
    ],
  });
  assert.deepEqual(
    buildGrantRows(sameCode.grants, new Map(), now).map((row) => row.creditResidual),
    [100, 10],
  );
});

test("同一批次内晚到期的在前", () => {
  const now = new Date(2026, 11, 9, 12, 0, 0).getTime();
  const day = 86_400_000;
  const parsed = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "2026-1218", name: "", creditTotal: "100", expireAt: (now + 3 * day) / 1000 },
      { seriesCode: "2026-1218", name: "", creditTotal: "200", expireAt: (now + 9 * day) / 1000 },
      { seriesCode: "2026-1218", name: "", creditTotal: "150", expireAt: (now + 6 * day) / 1000 },
    ],
  });
  const rows = buildGrantRows(parsed.grants, new Map(), now);
  assert.deepEqual(
    rows.map((row) => row.creditTotal),
    [200, 150, 100],
  );
});

test("明细按编号倒序，同编号内晚到期的在前", () => {
  const grants = parseGrants(read("grants.json"));
  const firstSeen = new Map(grants.grants.map((grant, index) => [grant.key, { firstSeenMs: 1000 + index }]));
  const rows = buildGrantRows(grants.grants, firstSeen, 1765180800000);
  assert.equal(rows.length, 3);
  // 旧批次 campaign-2025-old 编号最小，排最后
  assert.equal(rows[rows.length - 1]?.seriesCode, "campaign-2025-old");
  // 同一批次 campaign-2026-11 两笔：晚到期的在前（第二笔），带上了自己的首次观测时间
  assert.equal(rows[0]?.creditResidual, 699999.5);
  assert.equal(rows[0]?.firstSeenMs, 1001);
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

test("日均消耗：近 7 日按自然日摊", () => {
  const now = new Date("2026-12-08T12:00:00").getTime();
  const days = [
    { date: "2026-12-06", calls: 1, credit: 10 },
    { date: "2026-12-07", calls: 1, credit: 20 },
    { date: "2026-12-08", calls: 1, credit: 30 },
  ];
  const burn = buildBurn(days, now);
  // 近 7 日按自然日摊：三天共 60，摊到 7 天
  assert.equal(burn.avg7, 60 / 7);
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

  // 12-02：仍有未过期批次，排在过期批次之前
  const live = buildGrantBatches(parsed.grants, new Map(), new Date(2026, 11, 2, 0, 0, 0).getTime());
  assert.equal(live.length, 4);
  assert.equal(
    live.every((batch) => batch.expired === false),
    true,
  );
  // fixture 里 2026-1202/1204 的到期时间：东八区 2026-12-02 10:00:00（绝对时间戳，与运行时区无关）
  assert.equal(live[0]?.expireAtMs, 1796176800000);
  assert.equal(live[0]?.grantCount, 2);
});

test("可用天数：按近 7 日均耗估算，无可用量或无消耗时不估算", () => {
  assert.equal(daysOfSupply(100, 20), 5);
  assert.equal(daysOfSupply(0, 20), undefined);
  assert.equal(daysOfSupply(100, 0), undefined);
  assert.equal(daysOfSupply(undefined, 20), undefined);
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

test("响应严格校验：grants/activities 缺失、null、非 1 业务码、坏条目都抛错，只有显式空数组才算 0 笔", () => {
  assert.throws(() => parseGrants({}), ShapeError);
  assert.throws(() => parseGrants({ status: 1, grants: null }), ShapeError);
  assert.throws(() => parseGrants({ status: 0, desc: "fail", grants: [] }), ShapeError);
  assert.throws(() => parseGrants({ status: 1, grants: [null] }), ShapeError);
  assert.throws(() => parseGrants({ status: 1, grants: [{ creditTotal: "10" }] }), ShapeError);

  assert.throws(() => parseCampaigns({}), ShapeError);
  assert.throws(() => parseCampaigns({ status: 0, activities: [] }), ShapeError);
  assert.throws(() => parseCampaigns({ status: 1, activities: [{ state: 1 }] }), ShapeError);

  // 明确的空数组是合法的“确实 0 笔”
  const emptyGrants = parseGrants({ status: 1, grants: [], total: { creditTotal: "0", creditUsed: "0", creditResidual: "0" } });
  const totals = campaignTotals(emptyGrants);
  assert.ok(totals);
  assert.equal(totals?.grantedTotal, 0);
  assert.equal(totals?.grantCount, 0);
  assert.equal(totals?.activeCount, 0);
  // 从未拿到有效响应才是 undefined（UI 显示 —）
  assert.equal(campaignTotals(undefined), undefined);

  const emptyCampaigns = parseCampaigns({ status: 1, activities: [] });
  assert.equal(emptyCampaigns.activities.length, 0);
});

test("activeCount（未过期）与 usableCount（当前可用）分开统计，不混作「仍在有效期」", () => {
  const now = 1_800_000_000_000;
  const parsed = parseGrants({
    status: 1,
    grants: [
      { seriesCode: "a", creditTotal: "100", creditUsed: "0", creditResidual: "100", expireAt: (now + 86_400_000) / 1000, usableNow: true },
      { seriesCode: "b", creditTotal: "200", creditUsed: "0", creditResidual: "200", expireAt: (now + 86_400_000) / 1000, usableNow: false },
      { seriesCode: "c", creditTotal: "300", creditUsed: "100", creditResidual: "200", expireAt: (now - 86_400_000) / 1000, usableNow: false },
    ],
  });
  const totals = campaignTotals(parsed, now)!;
  assert.equal(totals.grantCount, 3);
  assert.equal(totals.activeCount, 2);
  assert.equal(totals.usableCount, 1);
  assert.equal(totals.usableResidual, 100);
  assert.equal(totals.residual, 300);
  assert.equal(totals.expiredResidual, 200);
});

test("assignLogicalKeys：面额增长复用原逻辑键，同批并发多槽位不串键，缩减时按面额就近匹配", () => {
  const first = [{ seriesCode: "s", expireAtMs: 1000, creditTotal: 300 }];
  const k1 = assignLogicalKeys(first, new Map());
  assert.deepEqual(k1, ["s|1000"]);

  const k2 = assignLogicalKeys([{ seriesCode: "s", expireAtMs: 1000, creditTotal: 900 }], new Map([["s|1000", { creditTotal: 300 }]]));
  assert.deepEqual(k2, ["s|1000"]);

  const existingTwo = new Map([
    ["s|1000", { creditTotal: 300 }],
    ["s|1000#2", { creditTotal: 900 }],
  ]);
  const k3 = assignLogicalKeys(
    [
      { seriesCode: "s", expireAtMs: 1000, creditTotal: 890 },
      { seriesCode: "s", expireAtMs: 1000, creditTotal: 310 },
    ],
    existingTwo,
  );
  assert.deepEqual([...k3].sort(), ["s|1000", "s|1000#2"]);
  assert.equal(k3[0], "s|1000#2");
  assert.equal(k3[1], "s|1000");
});

/* ---------- 前端纯展示映射与格式化测试（零 DOM 依赖，直接覆盖 public/ 内代码） ---------- */

const Fmt = (globalThis as unknown as Record<string, Record<string, (...args: never[]) => unknown>>).Fmt as never as {
  pct: (v: number | undefined) => string;
  compact: (v: number) => string;
  credits: (v: number) => string;
  axisTime: (ms: number, span: number) => string;
};
const View = (globalThis as unknown as Record<string, Record<string, (...args: never[]) => unknown>>).SCUView as never as {
  buildCampaignCards: (data: Record<string, unknown>, now?: number) => Array<Record<string, unknown> & { label: string; value: string; line1: string; line2: string }>;
  roundModel: (activity: Record<string, unknown>) => { chipText: string; codeText: string; linkUrl?: string; extraText: string };
  batchWasteInfo: (batch: Record<string, unknown>) => { text: string; cls: string };
  batchRow: (batch: Record<string, unknown>) => string;
  grantRow: (grant: Record<string, unknown>) => string;
  downsamplePoints: <T>(points: T[], max: number) => T[];
};

test("格式化精度：0 显示 0%、非零小比例显示 <0.1%，万元进位不产生 10000 万", () => {
  assert.equal(Fmt.pct(0), "0%");
  assert.equal(Fmt.pct(0.003215), "<0.1%");
  assert.equal(Fmt.pct(5.25), "5.3%");
  assert.equal(Fmt.pct(12.3), "12%");
  assert.equal(Fmt.compact(99_999_999), "1 亿");
  assert.equal(Fmt.compact(100_000_000), "1 亿");
  assert.equal(Fmt.credits(1_199_961_420), "1,199,961,420");

  const start = new Date(2026, 11, 25, 8, 0, 0).getTime();
  const span = 8.83 * 3_600_000;
  const labels = [0, 1, 2, 3, 4].map((i) => Fmt.axisTime(start + (span * i) / 4, span));
  assert.equal(new Set(labels).size, 5, `同一天 5 个刻度不应重复：${labels.join(",")}`);
  assert.match(labels[0]!, /^\d{2}:\d{2}$/u);
});

test("概览卡口径：过期未用映射 expiredResidual，截图中的 12 亿场景自洽且不显示 217722 天", () => {
  const now = new Date("2026-12-25T16:55:00+08:00").getTime();
  const expireAtMs = new Date("2027-01-10T23:59:59+08:00").getTime();
  const state = {
    pools: [
      {
        key: "campaign",
        remaining: 1_199_961_420,
        usableResidual: 1_199_961_420,
        grantedTotal: 1_200_000_000,
        grantedUsed: 38_580,
        expiredResidual: 0,
        grantCount: 1,
        activeCount: 1,
        usableCount: 1,
      },
    ],
    grants: [{ creditResidual: 1_199_961_420, expireAtMs, expired: false }],
    grantsMeta: { remaining: 1_199_961_420, total: 1_200_000_000, expiredResidual: 0 },
    campaignDaysLeft: 217_722.39,
    campaignDaysBasis: "campaign",
  };
  const cards = View.buildCampaignCards(state, now);
  assert.deepEqual(cards.map((c) => c.label), ["未过期剩余", "累计领取", "已用", "过期未用"]);
  assert.equal(cards[0]!.value, "12 亿");
  assert.equal(cards[1]!.line2, "精确 1,200,000,000");
  assert.equal(cards[2]!.line1, "占累计领取 <0.1%");
  assert.equal(cards[2]!.line2, "精确 38,580");
  assert.equal(cards[3]!.value, "0");
  assert.equal(cards[3]!.line1, "没有过期浪费");
  assert.equal(cards[3]!.line2, "占累计领取 0%");
  assert.ok(!cards[0]!.line2.includes("217"), `不应出现几十万天数：${cards[0]!.line2}`);
  assert.equal(cards[0]!.line2, "按当前消耗，到期前用不完");

  // 从未拿到 grants 数据：全部 —，绝不显示 0
  const missing = View.buildCampaignCards({ pools: [], grants: [], grantsMeta: {} }, now);
  assert.ok(missing.every((c) => c.value === "—"));

  // 初始化中：显示同步文案而非 0
  const initCards = View.buildCampaignCards({ initializing: true, pools: [], grants: [] }, now);
  assert.ok(initCards.every((c) => c.value === "—" && c.line1.includes("同步")));

  // 显式空 grants 数组（接口确认 0 笔）：显示真实 0
  const emptyPool = View.buildCampaignCards(
    { pools: [{ key: "campaign", remaining: 0, grantedTotal: 0, grantedUsed: 0, expiredResidual: 0, grantCount: 0, activeCount: 0 }], grants: [] },
    now,
  );
  assert.ok(emptyPool.every((c) => c.value === "0"));
});

test("活动轮次状态映射不猜语义：可领取/未知码/认证码原样区分，链接只放行 http(s)", () => {
  const available = View.roundModel({ seriesCode: "s1", state: 1, verifyUrl: "https://example.com/claim", waitReason: 2, waitReasonLabel: "本批尚未开抢" });
  assert.equal(available.chipText, "可领取");
  assert.notEqual(available.chipText, "未领取");
  assert.equal(available.codeText, "state 1");
  assert.equal(available.linkUrl, "https://example.com/claim");
  assert.match(available.extraText, /waitReason=2 \(本批尚未开抢\)/u);

  const unknown = View.roundModel({ seriesCode: "2026-1219", state: 6, ineligibleReason: 0 });
  assert.equal(unknown.chipText, "无对应发放");
  assert.equal(unknown.codeText, "state 6");
  assert.equal(unknown.linkUrl, undefined);

  assert.equal(View.roundModel({ state: 2 }).chipText, "本批已领完");
  assert.equal(View.roundModel({ state: 3 }).chipText, "已领取");
  assert.equal(View.roundModel({ state: 4 }).chipText, "待实名认证");
  assert.equal(View.roundModel({ state: 9, stateLabel: "操作者自定义" }).chipText, "操作者自定义");

  const evil = View.roundModel({ state: 1, verifyUrl: "javascript:alert(1)" });
  assert.equal(evil.linkUrl, undefined);
  const evilHtml = View.roundModel({ state: 1, verifyUrl: "data:text/html,x" });
  assert.equal(evilHtml.linkUrl, undefined);
});

test("到期批次：未到期显示 —，到期零浪费显示 0，有浪费高亮；单元格都带移动端 data-label", () => {
  const live = { expireAtMs: 1, expired: false, grantCount: 1, grantedTotal: 100, grantedUsed: 10, remaining: 90, expiredResidual: 0, usableResidual: 90, seriesCodes: ["s"] };
  assert.equal(View.batchWasteInfo(live).text, "—");
  const liveHtml = View.batchRow(live);
  assert.equal((liveHtml.match(/data-label=/gu) || []).length, 7);
  assert.match(liveHtml, /data-label="过期未用"[^>]*>—<\/td>/u);

  const cleanExpired = { ...live, expired: true, remaining: 0, expiredResidual: 0 };
  assert.equal(View.batchWasteInfo(cleanExpired).text, "0");
  const dirtyExpired = { ...live, expired: true, remaining: 0, expiredResidual: 30 };
  assert.match(View.batchWasteInfo(dirtyExpired).cls, /num-warn/u);
  assert.equal(View.batchWasteInfo(dirtyExpired).text, "30");
});

test("明细行转义 XSS、领取时间区分启用前、状态附原始码，抽样与排序稳定", () => {
  const html = View.grantRow({
    name: '<img src=x onerror="alert(1)">',
    seriesCode: "2026-x",
    creditTotal: 100,
    creditUsed: 20,
    creditResidual: 80,
    remainingPercent: 80,
    status: 4,
    state: "usable",
    preExisting: false,
    firstSeenMs: new Date(2026, 11, 25, 14, 49).getTime(),
  });
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes("&lt;img"));
  assert.match(html, /状态码 4/u);
  assert.match(html, /data-label="剩余"/u);

  const preHtml = View.grantRow({
    name: "旧额度", seriesCode: "2026-old", creditTotal: 10, creditUsed: 0, creditResidual: 10, remainingPercent: 100,
    status: null, state: "usable", preExisting: true, firstSeenMs: 1_000,
  });
  assert.match(preHtml, /data-label="领取时间"[^>]*>--<\/td>/u);
  assert.match(preHtml, /看板启用前已存在/u);

  const statusLabelHtml = View.grantRow({
    name: "x", seriesCode: "x", creditTotal: 1, creditUsed: 0, creditResidual: 1, remainingPercent: 100,
    status: 2, statusLabel: "发放完成", state: "usable", preExisting: false, firstSeenMs: 1_000,
  });
  assert.match(statusLabelHtml, /发放完成 \(2\)/u);

  const many = Array.from({ length: 1_000 }, (_, i) => i);
  const sampled = View.downsamplePoints(many, 360);
  assert.ok(sampled.length <= 360);
  assert.equal(sampled[0], 0);
  assert.equal(sampled[sampled.length - 1], 999);
});
