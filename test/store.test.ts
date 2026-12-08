import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function store(): SnapshotStore {
  const dir = mkdtempSync(join(tmpdir(), "scu-store-"));
  return new SnapshotStore(join(dir, "data.db"));
}

test("首次观测时间只写一次，后续刷新不覆盖", () => {
  const db = store();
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

  const timeline = db.claimTimeline();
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
  db.close();
});

test("同一 grant 键重复写入不会产生重复行", () => {
  const db = store();
  for (const atMs of [1_000, 2_000, 3_000]) {
    db.record({ atMs, pools: {}, grants: [grant()], daily: [] });
  }
  assert.equal(db.claimTimeline().length, 1);
  assert.equal(db.meta().observationCount, 3);
  db.close();
});

test("裁剪保留最近窗口", () => {
  const db = store();
  const now = 10 * 86_400_000;
  db.record({ atMs: now - 500 * 86_400_000, pools: {}, grants: [], daily: [] });
  db.record({ atMs: now - 10 * 86_400_000, pools: {}, grants: [], daily: [] });
  db.record({ atMs: now, pools: {}, grants: [], daily: [] });
  db.prune(400, now);
  assert.equal(db.meta().observationCount, 2);
  db.close();
});

test("daily_usage 按日期 upsert，不重复累加", () => {
  const db = store();
  db.record({ atMs: 1_000, pools: {}, grants: [], daily: [{ date: "2026-12-08", calls: 3, credit: 30 }] });
  db.record({ atMs: 2_000, pools: {}, grants: [], daily: [{ date: "2026-12-08", calls: 4, credit: 44 }] });
  const rows = db["db"].prepare("select date, calls, credit from daily_usage").all() as Array<Record<string, number>>;
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.calls, 4);
  assert.equal(rows[0]?.credit, 44);
  db.close();
});
