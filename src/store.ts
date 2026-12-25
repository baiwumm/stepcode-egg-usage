import { DatabaseSync, type StatementSync } from "node:sqlite";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import type { CampaignActivity, DailyUsage, Grant } from "./stepcode/shape.ts";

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
  /** 本次刷新看到的活动列表（用于记录状态变化） */
  campaigns?: CampaignActivity[];
  campaignsAvailable?: boolean;
  /** 本轮 grants 是否为新鲜拉取并校验通过的响应；false 时不用旧缓存覆盖 grant 快照/观测时刻 */
  grantsObserved?: boolean;
}

export interface HistoryPoint {
  atMs: number;
  subscriptionRemaining?: number;
  topupRemaining?: number;
  campaignResidual?: number;
}

export interface AppearanceEvent {
  grantKey: string;
  name: string;
  seriesCode: string;
  /** 最近观测到的面额 */
  creditTotal: number;
  /** 看板第一次看到这个逻辑额度时的面额（面额后续调整时与 creditTotal 不同） */
  firstCreditTotal: number;
  expireAtMs?: number;
  firstSeenMs: number;
  /** 看板第一次落库的观测里就已经有这笔：实际出现时间更早，只能给上界 */
  preExisting: boolean;
  /** 这笔出现之前、最近一次真实观测过 grants 的时刻（只算两次真实观测之间） */
  prevObsAtMs?: number;
}

export interface StoreMeta {
  observationCount: number;
  firstObservedAtMs?: number;
  lastObservedAtMs?: number;
}

const GRANT_OBS_DDL = `
create table if not exists grant_obs (
  grant_key text primary key,
  series_code text not null,
  name text not null,
  credit_total real not null,
  first_credit_total real,
  credit_used real,
  credit_residual real,
  expire_at integer,
  next_usable_at integer,
  usable_now integer,
  first_seen_ms integer not null,
  last_seen_ms integer not null
)`;

const GRANT_USED_DELTA_DDL = `
create table if not exists grant_used_delta (
  grant_key text not null,
  at_ms integer not null,
  credit_used real not null,
  primary key (grant_key, at_ms)
)`;

const SCHEMA = `
create table if not exists obs (
  at_ms integer primary key,
  subscription_total real,
  subscription_remaining real,
  topup_total real,
  topup_remaining real,
  campaign_total real,
  campaign_used real,
  campaign_residual real,
  grants_observed integer not null default 1
);

${GRANT_OBS_DDL};

create table if not exists daily_usage (
  date text primary key,
  calls real,
  credit real,
  updated_ms integer
);

create table if not exists store_meta (
  key text primary key,
  value text not null
);

create table if not exists campaign_state (
  series_code text not null,
  at_ms integer not null,
  activity_type integer,
  state integer,
  wait_reason integer,
  ineligible_reason integer,
  has_available integer not null,
  primary key (series_code, at_ms)
);

${GRANT_USED_DELTA_DDL};
`;

/** 同一 base 下首尾相接、间隔不超过该阈值的面额链视为同一逻辑额度的原地调整（默认刷新周期 3 分钟，留足抖动）。 */
const CHAIN_MERGE_GAP_MS = 10 * 60_000;
const GRANT_KEY_VERSION = "2";

function localDate(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function toNumberOrNull(value: number | undefined): number | null {
  return value === undefined || !Number.isFinite(value) ? null : value;
}

function sqlString(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

interface RawGrantObsRow {
  grant_key: string;
  series_code: string;
  name: string;
  credit_total: number;
  first_credit_total: number | null;
  credit_used: number | null;
  credit_residual: number | null;
  expire_at: number | null;
  next_usable_at: number | null;
  usable_now: number | null;
  first_seen_ms: number;
  last_seen_ms: number;
}

/**
 * 本地快照库。存的是额度数字与活动名，没有任何凭证。
 * grant_obs.first_seen_ms 是看板第一次看到这笔逻辑额度的时刻，不是领取时间；
 * grant_key 为不含 creditTotal 的稳定逻辑键（同批并发槽位用 #2 等后缀区分）。
 */
export class SnapshotStore {
  private readonly db: DatabaseSync;
  private readonly readOnly: boolean;
  private closed = false;
  readonly path: string;

  private st!: {
    insertMetaFirst: StatementSync;
    selectMetaFirst: StatementSync;
    upsertObs: StatementSync;
    upsertGrant: StatementSync;
    lastUsed: StatementSync;
    insertDelta: StatementSync;
    upsertDay: StatementSync;
    latestCampaign: StatementSync;
    insertCampaign: StatementSync;
    upsertMetaKey: StatementSync;
    selectMetaKey: StatementSync;
    deletePruneObs: StatementSync;
    deletePruneCampaign: StatementSync;
    deletePruneDelta: StatementSync;
    deletePruneGrant: StatementSync;
    deletePruneDaily: StatementSync;
  };

  constructor(path: string, options: { readOnly?: boolean } = {}) {
    this.path = path;
    this.readOnly = options.readOnly === true;

    if (this.readOnly) {
      // 只读打开：已有库绝不执行 DDL/迁移；还没有库时用内存库，不在磁盘创建空文件
      if (existsSync(path)) {
        this.db = new DatabaseSync(path, { readOnly: true });
      } else {
        this.db = new DatabaseSync(":memory:");
        this.db.exec(SCHEMA);
      }
      this.prepareStatements();
      return;
    }

    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("pragma busy_timeout = 5000");
    this.db.exec("pragma journal_mode = wal");
    this.db.exec(SCHEMA);
    this.ensureColumns();
    this.migrateLogicalGrantKeysIfNeeded();
    this.prepareStatements();
  }

  private ensureColumns(): void {
    const obsCols = new Set(
      (this.db.prepare("pragma table_info(obs)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!obsCols.has("grants_observed")) {
      this.db.exec("alter table obs add column grants_observed integer not null default 1");
    }
    const grantCols = new Set(
      (this.db.prepare("pragma table_info(grant_obs)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    if (!grantCols.has("first_credit_total")) {
      this.db.exec("alter table grant_obs add column first_credit_total real");
      this.db.exec("update grant_obs set first_credit_total = credit_total where first_credit_total is null");
    }
  }

  private isLogicalKeyFor(row: Pick<RawGrantObsRow, "grant_key" | "series_code" | "expire_at">): boolean {
    const base = `${row.series_code}|${row.expire_at ?? 0}`;
    if (row.grant_key === base) return true;
    return new RegExp(`^${escapeRegExp(base)}#\\d+$`, "u").test(row.grant_key);
  }

  private migrateLogicalGrantKeysIfNeeded(): void {
    const flag = this.db.prepare("select value from store_meta where key = 'grant_key_version'").get() as
      | { value: string }
      | undefined;
    if (flag?.value === GRANT_KEY_VERSION) return;

    const rows = this.db
      .prepare("select * from grant_obs order by first_seen_ms asc, last_seen_ms asc, rowid asc")
      .all() as unknown as RawGrantObsRow[];
    const legacyRows = rows.filter((row) => !this.isLogicalKeyFor(row));

    if (legacyRows.length > 0) {
      // 重建主键前先落一份一致性备份；备份失败则中止迁移，绝不在无备份情况下改表
      const backupPath = `${this.path}.pre-v2.bak`;
      if (existsSync(backupPath)) unlinkSync(backupPath);
      try {
        this.db.exec(`vacuum into ${sqlString(backupPath)}`);
      } catch (error) {
        throw new Error(`迁移前备份快照库失败（已中止迁移）：${(error as Error).message}`);
      }
    }

    this.db.exec("begin immediate");
    try {
      if (legacyRows.length > 0) {
        const byBase = new Map<string, RawGrantObsRow[]>();
        for (const row of legacyRows) {
          const base = `${row.series_code}|${row.expire_at ?? 0}`;
          const list = byBase.get(base);
          if (list) list.push(row);
          else byBase.set(base, [row]);
        }

        interface MergedGroup {
          key: string;
          rows: RawGrantObsRow[];
        }
        const groups: MergedGroup[] = [];
        const keyMap = new Map<string, string>();
        const bases = [...byBase.keys()].sort((a, b) => a.localeCompare(b, "en"));
        for (const base of bases) {
          const list = byBase.get(base)!;
          const clusters: RawGrantObsRow[][] = [];
          for (const row of list) {
            const current = clusters[clusters.length - 1];
            if (current) {
              const maxLast = Math.max(...current.map((r) => r.last_seen_ms));
              if (row.first_seen_ms <= maxLast + CHAIN_MERGE_GAP_MS) {
                current.push(row);
                continue;
              }
            }
            clusters.push([row]);
          }
          clusters.forEach((cluster, index) => {
            const key = index === 0 ? base : `${base}#${index + 1}`;
            groups.push({ key, rows: cluster });
            for (const row of cluster) keyMap.set(row.grant_key, key);
          });
        }
        for (const row of rows) {
          if (!keyMap.has(row.grant_key)) keyMap.set(row.grant_key, row.grant_key);
        }

        this.db.exec("alter table grant_obs rename to grant_obs_legacy_v2");
        this.db.exec(GRANT_OBS_DDL);
        const insertMerged = this.db.prepare(
          `insert into grant_obs (grant_key, series_code, name, credit_total, first_credit_total, credit_used,
             credit_residual, expire_at, next_usable_at, usable_now, first_seen_ms, last_seen_ms)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const group of groups) {
          // 最新观测给出当前面额/已用/剩余，最早一次观测给出首次面额与首次观测时刻
          const sorted = [...group.rows].sort(
            (a, b) => a.last_seen_ms - b.last_seen_ms || a.first_seen_ms - b.first_seen_ms,
          );
          const latest = sorted[sorted.length - 1]!;
          const earliest = group.rows[0]!;
          const firstSeenMs = Math.min(...group.rows.map((r) => r.first_seen_ms));
          const lastSeenMs = Math.max(...group.rows.map((r) => r.last_seen_ms));
          insertMerged.run(
            group.key,
            latest.series_code,
            latest.name,
            latest.credit_total,
            earliest.first_credit_total ?? earliest.credit_total,
            latest.credit_used,
            latest.credit_residual,
            latest.expire_at,
            latest.next_usable_at,
            latest.usable_now,
            firstSeenMs,
            lastSeenMs,
          );
        }

        const oldDeltas = this.db
          .prepare("select grant_key, at_ms, credit_used from grant_used_delta")
          .all() as Array<{ grant_key: string; at_ms: number; credit_used: number }>;
        const mergedDeltas = new Map<string, { key: string; atMs: number; delta: number }>();
        for (const row of oldDeltas) {
          const mapped = keyMap.get(row.grant_key) ?? row.grant_key;
          const compound = `${mapped}\u0000${row.at_ms}`;
          const entry = mergedDeltas.get(compound);
          if (entry) entry.delta += Number(row.credit_used);
          else mergedDeltas.set(compound, { key: mapped, atMs: Number(row.at_ms), delta: Number(row.credit_used) });
        }
        this.db.exec("drop table grant_used_delta");
        this.db.exec(GRANT_USED_DELTA_DDL);
        const insertDelta = this.db.prepare(
          "insert into grant_used_delta (grant_key, at_ms, credit_used) values (?, ?, ?)",
        );
        for (const item of mergedDeltas.values()) insertDelta.run(item.key, item.atMs, item.delta);

        this.db.exec("drop table grant_obs_legacy_v2");
      }

      this.db
        .prepare(
          `insert into store_meta (key, value) values ('grant_key_version', ?)
           on conflict(key) do update set value = excluded.value`,
        )
        .run(GRANT_KEY_VERSION);
      this.db.exec("commit");
    } catch (error) {
      try {
        this.db.exec("rollback");
      } catch {
        // 事务已结束时的兜底
      }
      throw error;
    }
  }

  private prepareStatements(): void {
    this.st = {
      insertMetaFirst: this.db.prepare(
        `insert into store_meta (key, value)
         values ('first_observed_at_ms', cast(coalesce((select min(at_ms) from obs), ?) as text))
         on conflict(key) do nothing`,
      ),
      selectMetaFirst: this.db.prepare("select value from store_meta where key = 'first_observed_at_ms'"),
      upsertObs: this.db.prepare(
        `insert into obs (at_ms, subscription_total, subscription_remaining, topup_total, topup_remaining,
           campaign_total, campaign_used, campaign_residual, grants_observed)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(at_ms) do update set
           subscription_total = case when excluded.subscription_total is not null then excluded.subscription_total else obs.subscription_total end,
           subscription_remaining = case when excluded.subscription_remaining is not null then excluded.subscription_remaining else obs.subscription_remaining end,
           topup_total = case when excluded.topup_total is not null then excluded.topup_total else obs.topup_total end,
           topup_remaining = case when excluded.topup_remaining is not null then excluded.topup_remaining else obs.topup_remaining end,
           campaign_total = case when excluded.grants_observed = 1 then excluded.campaign_total else obs.campaign_total end,
           campaign_used = case when excluded.grants_observed = 1 then excluded.campaign_used else obs.campaign_used end,
           campaign_residual = case when excluded.grants_observed = 1 then excluded.campaign_residual else obs.campaign_residual end,
           grants_observed = case when excluded.grants_observed = 1 then 1 else obs.grants_observed end`,
      ),
      upsertGrant: this.db.prepare(
        `insert into grant_obs (grant_key, series_code, name, credit_total, first_credit_total, credit_used, credit_residual,
           expire_at, next_usable_at, usable_now, first_seen_ms, last_seen_ms)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(grant_key) do update set
           series_code = excluded.series_code,
           name = excluded.name,
           credit_total = excluded.credit_total,
           credit_used = excluded.credit_used,
           credit_residual = excluded.credit_residual,
           expire_at = excluded.expire_at,
           next_usable_at = excluded.next_usable_at,
           usable_now = excluded.usable_now,
           last_seen_ms = excluded.last_seen_ms`,
      ),
      lastUsed: this.db.prepare("select credit_used from grant_obs where grant_key = ?"),
      insertDelta: this.db.prepare(
        `insert or ignore into grant_used_delta (grant_key, at_ms, credit_used) values (?, ?, ?)`,
      ),
      upsertDay: this.db.prepare(
        `insert into daily_usage (date, calls, credit, updated_ms) values (?, ?, ?, ?)
         on conflict(date) do update set calls = excluded.calls, credit = excluded.credit, updated_ms = excluded.updated_ms`,
      ),
      latestCampaign: this.db.prepare(
        `select activity_type, state, wait_reason, ineligible_reason
           from campaign_state where series_code = ? order by at_ms desc limit 1`,
      ),
      insertCampaign: this.db.prepare(
        `insert into campaign_state (series_code, at_ms, activity_type, state, wait_reason, ineligible_reason, has_available)
         values (?, ?, ?, ?, ?, ?, ?)`,
      ),
      upsertMetaKey: this.db.prepare(
        `insert into store_meta (key, value) values (?, ?) on conflict(key) do update set value = excluded.value`,
      ),
      selectMetaKey: this.db.prepare("select value from store_meta where key = ?"),
      deletePruneObs: this.db.prepare("delete from obs where at_ms < ?"),
      deletePruneCampaign: this.db.prepare("delete from campaign_state where at_ms < ?"),
      deletePruneDelta: this.db.prepare("delete from grant_used_delta where at_ms < ?"),
      deletePruneGrant: this.db.prepare("delete from grant_obs where last_seen_ms < ?"),
      deletePruneDaily: this.db.prepare("delete from daily_usage where date < ?"),
    };
  }

  record(observation: Observation): void {
    if (this.readOnly) throw new Error("只读模式快照库不可写入");
    const { atMs, pools, grants, daily } = observation;
    const grantsObserved = observation.grantsObserved !== false;
    this.db.exec("begin immediate");
    try {
      this.st.insertMetaFirst.run(atMs);

      this.st.upsertObs.run(
        atMs,
        toNumberOrNull(pools.subscriptionTotal),
        toNumberOrNull(pools.subscriptionRemaining),
        toNumberOrNull(pools.topupTotal),
        toNumberOrNull(pools.topupRemaining),
        toNumberOrNull(grantsObserved ? pools.campaignTotal : undefined),
        toNumberOrNull(grantsObserved ? pools.campaignUsed : undefined),
        toNumberOrNull(grantsObserved ? pools.campaignResidual : undefined),
        grantsObserved ? 1 : 0,
      );

      if (grantsObserved) {
        // 活动额度自身消耗增量：与同一逻辑键上一次观测的 credit_used 做差（允许负值以抵消上游修正回落，
        // 首次观测是基线不记；逻辑键稳定后不再因面额变化漏记增量）
        for (const grant of grants) {
          const previous = this.st.lastUsed.get(grant.key) as { credit_used: number | null } | undefined;
          if (!previous) continue;
          const increment = grant.creditUsed - (previous.credit_used ?? 0);
          if (increment !== 0) this.st.insertDelta.run(grant.key, atMs, increment);
        }
        for (const grant of grants) {
          this.st.upsertGrant.run(
            grant.key,
            grant.seriesCode,
            grant.name,
            grant.creditTotal,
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
      }

      for (const day of daily) this.st.upsertDay.run(day.date, day.calls, day.credit, atMs);

      // 系列状态只在自身字段变化时写入（全局 hasAvailableActivity 不混入单个系列的比较）
      const available = observation.campaignsAvailable ? 1 : 0;
      for (const activity of observation.campaigns ?? []) {
        const latest = this.st.latestCampaign.get(activity.seriesCode) as Record<string, number | null> | undefined;
        const unchanged =
          latest !== undefined &&
          latest.activity_type === activity.activityType &&
          latest.state === activity.state &&
          latest.wait_reason === activity.waitReason &&
          latest.ineligible_reason === activity.ineligibleReason;
        if (!unchanged) {
          this.st.insertCampaign.run(
            activity.seriesCode,
            atMs,
            activity.activityType,
            activity.state,
            activity.waitReason,
            activity.ineligibleReason,
            available,
          );
        }
      }
      // 全局「有可领活动」单独记录最近一次为真的时刻（不随某个系列改状态而漂移）
      if (observation.campaignsAvailable === true) {
        this.st.upsertMetaKey.run("last_campaigns_available_at_ms", String(atMs));
      }

      this.db.exec("commit");
    } catch (error) {
      try {
        this.db.exec("rollback");
      } catch {
        // 忽略二次回滚错误，抛出原始原因
      }
      throw error;
    }
  }

  remainingHistory(limit = 2880): HistoryPoint[] {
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

  firstSeenMap(keys?: string[]): Map<string, { firstSeenMs: number; lastSeenMs: number; creditTotal: number }> {
    const map = new Map<string, { firstSeenMs: number; lastSeenMs: number; creditTotal: number }>();
    const absorb = (rows: Array<Record<string, number | string>>): void => {
      for (const row of rows) {
        map.set(String(row.grant_key), {
          firstSeenMs: Number(row.first_seen_ms),
          lastSeenMs: Number(row.last_seen_ms),
          creditTotal: Number(row.credit_total),
        });
      }
    };
    if (keys !== undefined) {
      if (keys.length === 0) return map;
      for (let start = 0; start < keys.length; start += 500) {
        const chunk = keys.slice(start, start + 500);
        const sql = `select grant_key, first_seen_ms, last_seen_ms, credit_total from grant_obs where grant_key in (${chunk
          .map(() => "?")
          .join(", ")})`;
        absorb(this.db.prepare(sql).all(...chunk) as Array<Record<string, number | string>>);
      }
      return map;
    }
    absorb(
      this.db
        .prepare("select grant_key, first_seen_ms, last_seen_ms, credit_total from grant_obs")
        .all() as Array<Record<string, number | string>>,
    );
    return map;
  }

  /** 额度出现记录：按首次观测时间倒序。prevObs 只取真实观测过 grants 的时刻。 */
  appearances(limit = 60): AppearanceEvent[] {
    const rows = this.db
      .prepare(
        `select g.grant_key, g.series_code, g.name, g.credit_total, g.first_credit_total, g.expire_at, g.first_seen_ms,
                (select max(o.at_ms) from obs o where o.at_ms < g.first_seen_ms and o.grants_observed = 1) as prev_obs_ms
           from grant_obs g
          order by g.first_seen_ms desc, g.credit_total desc
          limit ?`,
      )
      .all(limit) as Array<Record<string, number | string | null>>;
    const firstObservedAtMs = this.meta().firstObservedAtMs;
    return rows.map((row) => {
      const creditTotal = Number(row.credit_total);
      return {
        grantKey: String(row.grant_key),
        seriesCode: String(row.series_code),
        name: String(row.name),
        creditTotal,
        firstCreditTotal: row.first_credit_total !== null ? Number(row.first_credit_total) : creditTotal,
        ...(row.expire_at !== null ? { expireAtMs: Number(row.expire_at) } : {}),
        firstSeenMs: Number(row.first_seen_ms),
        preExisting: firstObservedAtMs !== undefined && Number(row.first_seen_ms) <= firstObservedAtMs,
        ...(row.prev_obs_ms !== null ? { prevObsAtMs: Number(row.prev_obs_ms) } : {}),
      };
    });
  }

  /** 不受 appearances 的 60 条展示上限影响，准确汇总「启用前已有」的笔数与首见面额合计。 */
  appearanceSummary(firstObservedAtMs?: number): { preExistingCount: number; preExistingTotal: number } {
    const anchor = firstObservedAtMs ?? this.meta().firstObservedAtMs;
    if (anchor === undefined) return { preExistingCount: 0, preExistingTotal: 0 };
    const row = this.db
      .prepare(
        `select count(*) as count, coalesce(sum(coalesce(first_credit_total, credit_total)), 0) as total
           from grant_obs where first_seen_ms <= ?`,
      )
      .get(anchor) as { count: number; total: number };
    return { preExistingCount: Number(row.count ?? 0), preExistingTotal: Number(row.total ?? 0) };
  }

  /**
   * 近 7 天（滚动 168 小时）内活动额度自身已用增量的有效观测跨度：
   * 取窗口内首次到末次「真实观测过 grants」的时刻为边界，只统计严格晚于首个观测点的增量，
   * 保证每条增量都有窗口内的基线，分母用真实覆盖时长而不是固定 7 天。
   */
  campaignBurnWindow(now = Date.now()): { used: number; spanMs: number; samples: number; minSpanMs: number } {
    const dayMs = 86_400_000;
    const minSpan = dayMs;
    const windowStart = now - 7 * dayMs;
    const row = this.db
      .prepare(
        `select min(at_ms) as firstAt, max(at_ms) as lastAt, count(*) as samples
           from obs where grants_observed = 1 and at_ms >= ? and at_ms <= ?`,
      )
      .get(windowStart, now) as { firstAt: number | null; lastAt: number | null; samples: number };
    const samples = Number(row.samples ?? 0);
    if (samples < 2 || row.firstAt === null || row.lastAt === null || row.lastAt <= row.firstAt) {
      return { used: 0, spanMs: 0, samples, minSpanMs: minSpan };
    }
    const spanMs = Number(row.lastAt) - Number(row.firstAt);
    if (spanMs < minSpan) return { used: 0, spanMs, samples, minSpanMs: minSpan };
    const deltaRow = this.db
      .prepare("select coalesce(sum(credit_used), 0) as total from grant_used_delta where at_ms > ? and at_ms <= ?")
      .get(Number(row.firstAt), Number(row.lastAt)) as { total: number | null };
    const used = Math.max(0, deltaRow.total === null ? 0 : Number(deltaRow.total));
    return { used, spanMs, samples, minSpanMs: minSpan };
  }

  /** 近 days 个滚动天内活动额度自身的已用增量合计（保留兼容；展示估算请用 campaignBurnWindow）。 */
  campaignUsedDelta(days: number, now = Date.now()): number {
    const cutoff = now - days * 86_400_000;
    const row = this.db
      .prepare("select sum(credit_used) as total from grant_used_delta where at_ms >= ?")
      .get(cutoff) as { total: number | null };
    return row.total === null ? 0 : Number(row.total);
  }

  /** 每个批次（seriesCode）当前这组上游码最近一次变化（开始生效）的时刻。 */
  campaignStateSince(): Array<{ seriesCode: string; sinceMs: number }> {
    const rows = this.db
      .prepare(
        `select c.series_code, c.at_ms
           from campaign_state c
           join (select series_code, max(at_ms) as at_ms from campaign_state group by series_code) latest
             on latest.series_code = c.series_code and latest.at_ms = c.at_ms
          order by c.at_ms desc`,
      )
      .all() as Array<Record<string, number | string>>;
    return rows.map((row) => ({ seriesCode: String(row.series_code), sinceMs: Number(row.at_ms) }));
  }

  /** 最近一次观测到「有可领活动」的时刻。 */
  lastAvailableAtMs(): number | undefined {
    const pinned = this.st.selectMetaKey.get("last_campaigns_available_at_ms") as { value: string } | undefined;
    if (pinned !== undefined) {
      const value = Number(pinned.value);
      if (Number.isFinite(value)) return value;
    }
    const row = this.db
      .prepare("select max(at_ms) as at_ms from campaign_state where has_available = 1")
      .get() as { at_ms: number | null } | undefined;
    return row && row.at_ms !== null ? Number(row.at_ms) : undefined;
  }

  meta(): StoreMeta {
    const pinned = this.st.selectMetaFirst.get() as { value: string } | undefined;
    const row = this.db
      .prepare("select count(*) as count, min(at_ms) as firstAt, max(at_ms) as lastAt from obs")
      .get() as Record<string, number | null>;
    const count = Number(row.count ?? 0);
    const firstAt = pinned ? Number(pinned.value) : row.firstAt !== null ? Number(row.firstAt) : undefined;
    return {
      observationCount: count,
      ...(firstAt !== undefined && Number.isFinite(firstAt) ? { firstObservedAtMs: firstAt } : {}),
      ...(row.lastAt !== null ? { lastObservedAtMs: Number(row.lastAt) } : {}),
    };
  }

  /** 只保留最近 keepDays 天的观测；整体放在一个事务里执行。 */
  prune(keepDays = 400, now = Date.now()): void {
    if (this.readOnly) return;
    const cutoff = now - keepDays * 86_400_000;
    this.db.exec("begin immediate");
    try {
      this.st.deletePruneObs.run(cutoff);
      this.st.deletePruneCampaign.run(cutoff);
      this.st.deletePruneDelta.run(cutoff);
      this.st.deletePruneGrant.run(cutoff);
      this.st.deletePruneDaily.run(localDate(cutoff));
      this.db.exec("commit");
    } catch (error) {
      try {
        this.db.exec("rollback");
      } catch {
        // 忽略二次回滚错误
      }
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
