import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SnapshotStore } from "../src/store.ts";
import type { Grant } from "../src/stepcode/shape.ts";

function grant(overrides: Partial<Grant> = {}): Grant {
  return {
    key: "campaign-a|1767225600000|1000",
    seriesCode: "campaign-a",
    name: "活动 A",
    status: 1,
    creditTotal: 1000,
    creditUsed: 100,
    creditResidual: 900,
    usableNow: true,
    ...overrides,
  };
}

function store(t: TestContext): SnapshotStore {
  const dir = mkdtempSync(join(tmpdir(), "scu-store-"));
  const db = new SnapshotStore(join(dir, "data.db"));
  t.after(() => {
    db.close();
    rmSync(dirname(db.path), { recursive: true, force: true });
  });
  return db;
}

test("首次观测时间只写一次，后续刷新不覆盖", (t) => {
  const db = store(t);
  db.record({
    atMs: 1_000,
    pools: { campaignTotal: 1000, campaignResidual: 900 },
    grants: [grant()],
    daily: [{ date: "2026-12-08", calls: 3, credit: 30 }],
  });
  db.record({
    atMs: 2_000,
    pools: { campaignTotal: 1000, campaignResidual: 850 },
    grants: [grant({ creditUsed: 150, creditResidual: 850 })],
    daily: [{ date: "2026-12-08", calls: 5, credit: 50 }],
  });

  const firstSeen = db.firstSeenMap();
  assert.equal(firstSeen.get("campaign-a|1767225600000|1000")?.firstSeenMs, 1_000);
  assert.equal(firstSeen.get("campaign-a|1767225600000|1000")?.lastSeenMs, 2_000);

  const timeline = db.appearances();
  assert.equal(timeline.length, 1);
  assert.equal(timeline[0]?.creditTotal, 1000);
  assert.equal(timeline[0]?.firstSeenMs, 1_000);

  const history = db.remainingHistory();
  assert.deepEqual(
    history.map((point) => point.campaignResidual),
    [900, 850],
  );

  const meta = db.meta();
  assert.equal(meta.observationCount, 2);
  assert.equal(meta.firstObservedAtMs, 1_000);
  assert.equal(meta.lastObservedAtMs, 2_000);
});

test("同一 grant 键重复写入不会产生重复行", (t) => {
  const db = store(t);
  for (const atMs of [1_000, 2_000, 3_000]) {
    db.record({ atMs, pools: {}, grants: [grant()], daily: [] });
  }
  assert.equal(db.appearances().length, 1);
  assert.equal(db.meta().observationCount, 3);
});

test("裁剪保留最近窗口", (t) => {
  const db = store(t);
  const now = 10 * 86_400_000;
  db.record({ atMs: now - 500 * 86_400_000, pools: {}, grants: [], daily: [] });
  db.record({ atMs: now - 10 * 86_400_000, pools: {}, grants: [], daily: [] });
  db.record({ atMs: now, pools: {}, grants: [], daily: [] });
  db.prune(400, now);
  assert.equal(db.meta().observationCount, 2);
  // obs 被裁剪后，首次观测时刻不变
  assert.equal(db.meta().firstObservedAtMs, now - 500 * 86_400_000);
});

test("裁剪同时清理活动状态行", (t) => {
  const db = store(t);
  const now = 10 * 86_400_000;
  const activity = { seriesCode: "2026-1219", activityType: 1, state: 6, waitReason: 0, ineligibleReason: 0, pageTemplates: [] };
  db.record({ atMs: now - 500 * 86_400_000, pools: {}, grants: [], daily: [], campaigns: [activity], campaignsAvailable: false });
  // 状态变了才写新行：第二笔必须换一个 state，否则 store 认为没变化
  db.record({ atMs: now, pools: {}, grants: [], daily: [], campaigns: [{ ...activity, state: 1 }], campaignsAvailable: true });
  db.prune(400, now);
  const rows = db["db"].prepare("select at_ms from campaign_state order by at_ms").all() as Array<Record<string, number>>;
  assert.deepEqual(
    rows.map((row) => row.at_ms),
    [now],
  );
});

test("daily_usage 按日期 upsert，不重复累加", (t) => {
  const db = store(t);
  db.record({ atMs: 1_000, pools: {}, grants: [], daily: [{ date: "2026-12-08", calls: 3, credit: 30 }] });
  db.record({ atMs: 2_000, pools: {}, grants: [], daily: [{ date: "2026-12-08", calls: 4, credit: 44 }] });
  const rows = db["db"].prepare("select date, calls, credit from daily_usage").all() as Array<Record<string, number>>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.calls, 4);
  assert.equal(rows[0]?.credit, 44);
});

test("首次观测里已有的额度标为启用前已存在，之后出现的带上一段观测时间", (t) => {
  const db = store(t);
  db.record({ atMs: 1_000, pools: {}, grants: [grant()], daily: [] });
  db.record({
    atMs: 5_000,
    pools: {},
    grants: [grant(), grant({ key: "campaign-b|0|2000", seriesCode: "campaign-b", name: "活动 B", creditTotal: 2000 })],
    daily: [],
  });
  assert.equal(db.meta().firstObservedAtMs, 1_000);
  const events = db.appearances();
  assert.equal(events.length, 2);
  const byCode = new Map(events.map((event) => [event.seriesCode, event]));
  // 活动 A 在看板第一次落库时就已经存在：只能给出「不晚于」的上界
  assert.equal(byCode.get("campaign-a")?.preExisting, true);
  assert.equal(byCode.get("campaign-a")?.prevObsAtMs, undefined);
  // 活动 B 是两次观测之间新出现的
  assert.equal(byCode.get("campaign-b")?.preExisting, false);
  assert.equal(byCode.get("campaign-b")?.prevObsAtMs, 1_000);
});

test("老库迁移沿用最早的观测", (t) => {
  const db = store(t);
  db.record({ atMs: 1_000, pools: {}, grants: [grant()], daily: [] });
  // 模拟没有 store_meta 记录的老库
  db["db"].exec("delete from store_meta");
  db.record({ atMs: 9_000, pools: {}, grants: [grant()], daily: [] });
  assert.equal(db.meta().firstObservedAtMs, 1_000);
});

test("活动状态只在变化时写入，并给出当前状态的起始时间", (t) => {
  const db = store(t);
  const activity = { seriesCode: "2026-1219", activityType: 1, state: 6, waitReason: 0, ineligibleReason: 0, pageTemplates: [] };
  db.record({ atMs: 1_000, pools: {}, grants: [], daily: [], campaigns: [activity], campaignsAvailable: false });
  db.record({ atMs: 2_000, pools: {}, grants: [], daily: [], campaigns: [activity], campaignsAvailable: false });
  db.record({
    atMs: 3_000,
    pools: {},
    grants: [],
    daily: [],
    campaigns: [{ ...activity, state: 1 }],
    campaignsAvailable: true,
  });
  const rows = db["db"].prepare("select at_ms, state, has_available from campaign_state order by at_ms").all() as Array<
    Record<string, number>
  >;
  // 前两次的码相同只写一行，第三次变了再写一行
  assert.equal(rows.length, 2);
  assert.deepEqual(db.campaignStateSince(), [{ seriesCode: "2026-1219", sinceMs: 3_000 }]);
  assert.equal(db.lastAvailableAtMs(), 3_000);
});

test("活动额度自身消耗：首次观测是基线，记带符号净增量以抵消上游修正回落", (t) => {
  const db = store(t);
  db.record({ atMs: 1_000, pools: {}, grants: [grant({ creditUsed: 100, creditResidual: 900 })], daily: [] });
  db.record({ atMs: 2_000, pools: {}, grants: [grant({ creditUsed: 100, creditResidual: 900 })], daily: [] });
  db.record({ atMs: 3_000, pools: {}, grants: [grant({ creditUsed: 250, creditResidual: 750 })], daily: [] });
  // 上游修正回落 -50 也记增量，随后若涨回 250 只会净增 50，不会重复计成 200
  db.record({ atMs: 4_000, pools: {}, grants: [grant({ creditUsed: 200, creditResidual: 800 })], daily: [] });
  const rows = db["db"].prepare("select at_ms, credit_used from grant_used_delta order by at_ms").all() as Array<
    Record<string, number>
  >;
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.credit_used, 150);
  assert.equal(rows[1]?.credit_used, -50);
  assert.equal(db.campaignUsedDelta(7, 10_000), 100);
  // 窗口完全在增量行之前时返回 0
  assert.equal(db.campaignUsedDelta(7, 3_000 + 8 * 86_400_000 + 1), 0);
});

test("逻辑键稳定：面额原地调整不丢 first_seen、不生成假出现记录，也不漏增量", (t) => {
  const db = store(t);
  const key = "2026-fissioninv|1799596799000";
  db.record({
    atMs: 1_000,
    pools: {},
    grants: [grant({ key, seriesCode: "2026-fissioninv", creditTotal: 300, creditUsed: 0, creditResidual: 300 })],
    daily: [],
  });
  db.record({
    atMs: 2_000,
    pools: {},
    grants: [grant({ key, seriesCode: "2026-fissioninv", creditTotal: 600, creditUsed: 50, creditResidual: 550 })],
    daily: [],
  });
  db.record({
    atMs: 3_000,
    pools: {},
    grants: [grant({ key, seriesCode: "2026-fissioninv", creditTotal: 1200, creditUsed: 80, creditResidual: 1120 })],
    daily: [],
  });

  const first = db.firstSeenMap().get(key);
  assert.equal(first?.firstSeenMs, 1_000);
  assert.equal(first?.creditTotal, 1200);
  const appearances = db.appearances();
  assert.equal(appearances.length, 1);
  assert.equal(appearances[0]?.creditTotal, 1200);
  assert.equal(appearances[0]?.firstCreditTotal, 300);
  const deltas = db["db"].prepare("select credit_used from grant_used_delta order by at_ms").all() as Array<
    Record<string, number>
  >;
  assert.deepEqual(deltas.map((r) => r.credit_used), [50, 30]);
});

test("非新鲜 grants 的 partial 观测不更新 last_seen、不写剩余，也不压缩出现区间", (t) => {
  const db = store(t);
  db.record({ atMs: 1_000, pools: { campaignResidual: 900 }, grants: [grant()], daily: [] });
  // t=2_000 只有 plan 成功，grants 失败：写入一条非 grants 观测
  db.record({
    atMs: 2_000,
    pools: {},
    grants: [grant({ creditUsed: 500, creditResidual: 500 })],
    daily: [{ date: "2026-12-08", calls: 2, credit: 20 }],
    grantsObserved: false,
  });
  assert.equal(db.firstSeenMap().get(grant().key)?.lastSeenMs, 1_000);
  assert.equal(db.firstSeenMap().get(grant().key)?.creditTotal, 1000);
  const obsRow = db["db"].prepare("select campaign_residual, grants_observed from obs where at_ms = 2000").get() as Record<
    string,
    number | null
  >;
  assert.equal(obsRow.campaign_residual, null);
  assert.equal(obsRow.grants_observed, 0);

  // t=3_000 新出现一笔额度，prevObs 应回到 t=1_000 那次真实 grants 观测，而不是 t=2_000
  db.record({
    atMs: 3_000,
    pools: { campaignResidual: 1500 },
    grants: [grant(), grant({ key: "campaign-b|0|1000", seriesCode: "campaign-b" })],
    daily: [],
  });
  const b = db.appearances().find((item) => item.seriesCode === "campaign-b");
  assert.equal(b?.prevObsAtMs, 1_000);
});

test("老库迁移合并同 base 面额链、备份文件、重映射 delta，且幂等", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "scu-migrate-"));
  const path = join(dir, "data.db");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // 先用新代码建库，再直接写入旧版三段式 grant_key 模拟老库，并去掉版本标记触发迁移
  const seed = new SnapshotStore(path);
  const base = "2026-fissioninv|1799596799000";
  const chain = [
    { total: 300_000_000, used: 0, first: 1_000, last: 2_000 },
    { total: 600_000_000, used: 0, first: 5_000, last: 8_000 },
    { total: 900_000_000, used: 38_580, first: 200_000, last: 201_000 },
    { total: 1_200_000_000, used: 38_580, first: 204_000, last: 205_000 },
  ];
  const raw = seed["db"];
  const ins = raw.prepare(
    `insert into grant_obs (grant_key, series_code, name, credit_total, first_credit_total, credit_used,
       credit_residual, expire_at, next_usable_at, usable_now, first_seen_ms, last_seen_ms)
     values (?, '2026-fissioninv', '邀请奖励', ?, ?, ?, ?, 1799596799000, null, 1, ?, ?)`,
  );
  const insDelta = raw.prepare("insert into grant_used_delta (grant_key, at_ms, credit_used) values (?, ?, ?)");
  for (const item of chain) {
    const legacyKey = `${base}|${item.total}`;
    ins.run(legacyKey, item.total, item.total, item.used, item.total - item.used, item.first, item.last);
  }
  insDelta.run(`${base}|600000000`, 20_000, 10_000);
  insDelta.run(`${base}|900000000`, 190_000, 28_580);
  raw.prepare("delete from store_meta where key = 'grant_key_version'").run();
  seed.close();

  const migrated = new SnapshotStore(path);
  assert.equal(existsSync(`${path}.pre-v2.bak`), true);
  const all = rawAll(migrated, "select * from grant_obs where series_code = '2026-fissioninv'");
  assert.equal(all.length, 1);
  assert.equal(all[0]?.grant_key, base);
  assert.equal(Number(all[0]?.credit_total), 1_200_000_000);
  assert.equal(Number(all[0]?.first_credit_total), 300_000_000);
  assert.equal(Number(all[0]?.first_seen_ms), 1_000);
  assert.equal(Number(all[0]?.last_seen_ms), 205_000);

  const deltaKeys = rawAll(migrated, "select distinct grant_key from grant_used_delta") as Array<Record<string, string>>;
  assert.deepEqual(deltaKeys.map((r) => r.grant_key), [base]);
  const sumDelta = rawAll(migrated, "select sum(credit_used) as s from grant_used_delta")[0] as { s: number };
  assert.equal(sumDelta.s, 38_580);
  assert.equal(migrated.appearances().filter((a) => a.seriesCode === "2026-fissioninv").length, 1);
  migrated.close();

  // 再次打开不会重复合并或报错
  const reopened = new SnapshotStore(path);
  assert.equal(rawAll(reopened, "select count(*) as c from grant_obs")[0]?.c, 1);
  reopened.close();
});

function rawAll(db: SnapshotStore, sql: string): Array<Record<string, unknown>> {
  return db["db"].prepare(sql).all() as Array<Record<string, unknown>>;
}

test("只读模式不写库，库不存在时用内存库且不落空文件；开启 WAL 与 busy_timeout", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "scu-ro-"));
  const missingPath = join(dir, "missing.db");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const roMissing = new SnapshotStore(missingPath, { readOnly: true });
  assert.equal(existsSync(missingPath), false);
  assert.throws(() => roMissing.record({ atMs: 1, pools: {}, grants: [], daily: [] }), /只读/u);
  roMissing.close();

  const rw = new SnapshotStore(join(dir, "rw.db"));
  assert.equal((rw["db"].prepare("pragma journal_mode").get() as Record<string, string>).journal_mode, "wal");
  rw.record({ atMs: 100, pools: { campaignResidual: 5 }, grants: [], daily: [] });
  rw.close();

  const ro = new SnapshotStore(join(dir, "rw.db"), { readOnly: true });
  assert.equal(ro.meta().observationCount, 1);
  ro.close();
});

test("全局可领时间只跟随 hasAvailableActivity 为真的时刻，不被无关系列变更推后", (t) => {
  const db = store(t);
  const a = { seriesCode: "A", activityType: 1, state: 1, waitReason: 0, ineligibleReason: 0, pageTemplates: [] };
  const b = { seriesCode: "B", activityType: 1, state: 6, waitReason: 0, ineligibleReason: 0, pageTemplates: [] };
  db.record({ atMs: 1_000, pools: {}, grants: [], daily: [], campaigns: [a, b], campaignsAvailable: true });
  db.record({ atMs: 5_000, pools: {}, grants: [], daily: [], campaigns: [a, { ...b, state: 2 }], campaignsAvailable: false });
  assert.equal(db.lastAvailableAtMs(), 1_000);
});

test("campaignBurnWindow 用真实观测跨度归一，不足 24h 不给增量估算", (t) => {
  const db = store(t);
  db.record({ atMs: 1_000, pools: {}, grants: [grant({ creditUsed: 0 })], daily: [] });
  db.record({ atMs: 1_000 + 25 * 3_600_000, pools: {}, grants: [grant({ creditUsed: 1_000 })], daily: [] });
  const win = db.campaignBurnWindow(1_000 + 25 * 3_600_000);
  assert.equal(win.used, 1_000);
  assert.equal(win.spanMs, 25 * 3_600_000);
  assert.ok(win.spanMs >= win.minSpanMs);

  const shortDb = store(t);
  shortDb.record({ atMs: 1_000, pools: {}, grants: [grant({ creditUsed: 0 })], daily: [] });
  shortDb.record({ atMs: 3_600_000, pools: {}, grants: [grant({ creditUsed: 38_580 })], daily: [] });
  const shortWin = shortDb.campaignBurnWindow(3_600_000);
  assert.equal(shortWin.used, 0);
  assert.ok(shortWin.spanMs < shortWin.minSpanMs);
});
