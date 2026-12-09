import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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

test("活动额度自身消耗：首次观测是基线，只有已用增加才记增量", (t) => {
  const db = store(t);
  db.record({ atMs: 1_000, pools: {}, grants: [grant({ creditUsed: 100, creditResidual: 900 })], daily: [] });
  db.record({ atMs: 2_000, pools: {}, grants: [grant({ creditUsed: 100, creditResidual: 900 })], daily: [] });
  db.record({ atMs: 3_000, pools: {}, grants: [grant({ creditUsed: 250, creditResidual: 750 })], daily: [] });
  // 已用回落（上游修正）不记增量
  db.record({ atMs: 4_000, pools: {}, grants: [grant({ creditUsed: 200, creditResidual: 800 })], daily: [] });
  const rows = db["db"].prepare("select at_ms, credit_used from grant_used_delta order by at_ms").all() as Array<
    Record<string, number>
  >;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.credit_used, 150);
  assert.equal(db.campaignUsedDelta(7, 10_000), 150);
  // 窗口完全在增量行之前时返回 0
  assert.equal(db.campaignUsedDelta(7, 3_000 + 8 * 86_400_000 + 1), 0);
});
