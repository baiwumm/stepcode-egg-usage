import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DailyUsage, Grant } from "./stepcode/shape.ts";

export interface PoolObservation {
  subscriptionTotal?: number;
  subscriptionRemaining?: number;
  topupTotal?: number;
  topupRemaining?: number;
  campaignTotal?: number;
  campaignUsed?: number;
  campaignResidual?: number;
}

export interface Observation {
  atMs: number;
  pools: PoolObservation;
  grants: Grant[];
  daily: DailyUsage[];
}

export interface HistoryPoint {
  atMs: number;
  subscriptionRemaining?: number;
  topupRemaining?: number;
  campaignResidual?: number;
}

export interface ClaimEvent {
  grantKey: string;
  name: string;
  seriesCode: string;
  creditTotal: number;
  expireAtMs?: number;
  firstSeenMs: number;
}

export interface StoreMeta {
  observationCount: number;
  firstObservedAtMs?: number;
  lastObservedAtMs?: number;
}

const SCHEMA = `
create table if not exists obs (
  at_ms integer primary key,
  subscription_total real,
  subscription_remaining real,
  topup_total real,
  topup_remaining real,
  campaign_total real,
  campaign_used real,
  campaign_residual real
);

create table if not exists grant_obs (
  grant_key text primary key,
  series_code text not null,
  name text not null,
  credit_total real not null,
  credit_used real,
  credit_residual real,
  expire_at integer,
  next_usable_at integer,
  usable_now integer,
  first_seen_ms integer not null,
  last_seen_ms integer not null
);

create table if not exists daily_usage (
  date text primary key,
  calls real,
  credit real,
  updated_ms integer
);

create index if not exists idx_obs_at on obs (at_ms);
`;

function toNumberOrNull(value: number | undefined): number | null {
  return value === undefined || !Number.isFinite(value) ? null : value;
}

/**
 * 本地快照库。存的是额度数字与活动名，没有任何凭证。
 * 「grant 首次观测时间 ≈ 领取时间」就是靠 grant_obs.first_seen_ms 得来的。
 */
export class SnapshotStore {
  private readonly db: DatabaseSync;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(SCHEMA);
  }

  record(observation: Observation): void {
    const { atMs, pools, grants, daily } = observation;
    this.db.exec("begin");
    try {
      this.db
        .prepare(
          `insert into obs (at_ms, subscription_total, subscription_remaining, topup_total, topup_remaining,
             campaign_total, campaign_used, campaign_residual)
           values (?, ?, ?, ?, ?, ?, ?, ?)
           on conflict(at_ms) do update set
             subscription_total = excluded.subscription_total,
             subscription_remaining = excluded.subscription_remaining,
             topup_total = excluded.topup_total,
             topup_remaining = excluded.topup_remaining,
             campaign_total = excluded.campaign_total,
             campaign_used = excluded.campaign_used,
             campaign_residual = excluded.campaign_residual`,
        )
        .run(
          atMs,
          toNumberOrNull(pools.subscriptionTotal),
          toNumberOrNull(pools.subscriptionRemaining),
          toNumberOrNull(pools.topupTotal),
          toNumberOrNull(pools.topupRemaining),
          toNumberOrNull(pools.campaignTotal),
          toNumberOrNull(pools.campaignUsed),
          toNumberOrNull(pools.campaignResidual),
        );

      const upsertGrant = this.db.prepare(
        `insert into grant_obs (grant_key, series_code, name, credit_total, credit_used, credit_residual,
           expire_at, next_usable_at, usable_now, first_seen_ms, last_seen_ms)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(grant_key) do update set
           name = excluded.name,
           credit_used = excluded.credit_used,
           credit_residual = excluded.credit_residual,
           expire_at = excluded.expire_at,
           next_usable_at = excluded.next_usable_at,
           usable_now = excluded.usable_now,
           last_seen_ms = excluded.last_seen_ms`,
      );
      for (const grant of grants) {
        upsertGrant.run(
          grant.key,
          grant.seriesCode,
          grant.name,
          grant.creditTotal,
          grant.creditUsed,
          grant.creditResidual,
          grant.expireAtMs ?? null,
          grant.nextUsableAtMs ?? null,
          grant.usableNow ? 1 : 0,
          atMs,
          atMs,
        );
      }

      const upsertDay = this.db.prepare(
        `insert into daily_usage (date, calls, credit, updated_ms) values (?, ?, ?, ?)
         on conflict(date) do update set calls = excluded.calls, credit = excluded.credit, updated_ms = excluded.updated_ms`,
      );
      for (const day of daily) upsertDay.run(day.date, day.calls, day.credit, atMs);

      this.db.exec("commit");
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  remainingHistory(limit = 720): HistoryPoint[] {
    const rows = this.db
      .prepare(
        `select at_ms, subscription_remaining, topup_remaining, campaign_residual
         from obs order by at_ms desc limit ?`,
      )
      .all(limit) as Array<Record<string, number | null>>;
    return rows
      .map((row) => ({
        atMs: Number(row.at_ms),
        ...(row.subscription_remaining !== null ? { subscriptionRemaining: Number(row.subscription_remaining) } : {}),
        ...(row.topup_remaining !== null ? { topupRemaining: Number(row.topup_remaining) } : {}),
        ...(row.campaign_residual !== null ? { campaignResidual: Number(row.campaign_residual) } : {}),
      }))
      .reverse();
  }

  firstSeenMap(): Map<string, { firstSeenMs: number; lastSeenMs: number }> {
    const rows = this.db.prepare("select grant_key, first_seen_ms, last_seen_ms from grant_obs").all() as Array<
      Record<string, number | string>
    >;
    const map = new Map<string, { firstSeenMs: number; lastSeenMs: number }>();
    for (const row of rows) {
      map.set(String(row.grant_key), { firstSeenMs: Number(row.first_seen_ms), lastSeenMs: Number(row.last_seen_ms) });
    }
    return map;
  }

  /** 领取时间线：按首次观测时间倒序。 */
  claimTimeline(limit = 60): ClaimEvent[] {
    const rows = this.db
      .prepare(
        `select grant_key, series_code, name, credit_total, expire_at, first_seen_ms
         from grant_obs order by first_seen_ms desc, credit_total desc limit ?`,
      )
      .all(limit) as Array<Record<string, number | string | null>>;
    return rows.map((row) => ({
      grantKey: String(row.grant_key),
      seriesCode: String(row.series_code),
      name: String(row.name),
      creditTotal: Number(row.credit_total),
      ...(row.expire_at !== null ? { expireAtMs: Number(row.expire_at) } : {}),
      firstSeenMs: Number(row.first_seen_ms),
    }));
  }

  meta(): StoreMeta {
    const row = this.db
      .prepare("select count(*) as count, min(at_ms) as firstAt, max(at_ms) as lastAt from obs")
      .get() as Record<string, number | null>;
    const count = Number(row.count ?? 0);
    return {
      observationCount: count,
      ...(row.firstAt !== null ? { firstObservedAtMs: Number(row.firstAt) } : {}),
      ...(row.lastAt !== null ? { lastObservedAtMs: Number(row.lastAt) } : {}),
    };
  }

  prune(keepDays = 400, now = Date.now()): void {
    const cutoff = now - keepDays * 86_400_000;
    this.db.prepare("delete from obs where at_ms < ?").run(cutoff);
  }

  close(): void {
    this.db.close();
  }
}
