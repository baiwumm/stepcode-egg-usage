import { StepCodeClient, StepCodeAuthError } from "./client.ts";
import { loadLabels, type DashboardConfig } from "./config.ts";
import { createCookie, readSecret, SecretError } from "./stepcode/secret.ts";
import { resolvePort, type ResolvePortResult } from "./stepcode/ports.ts";
import {
  parseCampaigns,
  parseGrants,
  parsePlanUsage,
  type CampaignActivity,
  type CampaignsResponse,
  type GrantsResponse,
  type PlanDashboard,
} from "./stepcode/shape.ts";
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
  type BurnView,
  type DailyPoint,
  type GrantBatch,
  type GrantRow,
  type PoolView,
  type UsageStats,
  type WindowView,
} from "./aggregate.ts";
import type { AppearanceEvent, HistoryPoint, SnapshotStore } from "./store.ts";

export type ConnectionState =
  | "connected"
  | "not-running"
  | "unauthorized"
  | "no-log"
  | "no-port"
  | "secret-error"
  | "error";

export interface DashboardState {
  connection: {
    state: ConnectionState;
    port?: number;
    logPath: string;
    secretPath: string;
    message?: string;
    candidates?: number[];
    tried?: Array<{ port: number; result: string }>;
    connectedAtMs?: number;
    /** 本次刷新曾因 401 重读密钥重签过一次 */
    reauth?: boolean;
  };
  fetchedAtMs?: number;
  lastGoodAtMs?: number;
  stale: boolean;
  error: { kind: string; message: string } | null;
  account: {
    planStatus: string;
    subscribed: boolean;
    planName?: string;
    planExpiresAtMs?: number;
    autoRenew?: boolean;
    balanceCents?: number;
    costMonthCents?: number;
    costYesterdayCents?: number;
    resetCards: number;
    usageTotalCredit?: number;
    usageTotalCalls?: number;
  };
  pools: PoolView[];
  usageStats: UsageStats;
  combinedRemaining?: number;
  windows: WindowView[];
  burn: BurnView;
  daily: DailyPoint[];
  modelBreakdown: Array<{ modelId: string; credit: number; calls: number }>;
  grants: GrantRow[];
  grantBatches: GrantBatch[];
  grantsMeta: {
    upstreamStatus: number | null;
    desc?: string;
    /** 累计发放（含已过期） */
    total?: number;
    /** 仍在有效期内的剩余 */
    remaining?: number;
    /** 已过期但没用完 */
    expiredResidual?: number;
  };
  campaigns: {
    hasAvailableActivity: boolean;
    upstreamStatus: number | null;
    activities: Array<CampaignActivity & { sinceMs?: number; stateLabel?: string; waitReasonLabel?: string; ineligibleReasonLabel?: string }>;
    /** 最近一次观测到「有可领活动」的时刻（本地观测值） */
    lastAvailableAtMs?: number;
  };
  /** 按近 7 日均耗估算的活动额度可用天数（估算值，不参与额度口径） */
  campaignDaysLeft?: number;
  /** campaignDaysLeft 的口径：campaign = 活动额度自身消耗；all = 窗口内活动额度无消耗时回退的全部额度总消耗 */
  campaignDaysBasis?: "campaign" | "all";
  appearances: AppearanceEvent[];
  remainingHistory: HistoryPoint[];
  meta: {
    generatedAtMs: number;
    refreshIntervalMs: number;
    observationCount: number;
    firstObservedAtMs?: number;
    /** 本次 grants 响应里的 serverTime（只在请求成功时带出） */
    upstreamTimeMs?: number;
    /** 本机时钟与 upstreamTimeMs 的差（毫秒，正数表示本机快） */
    clockSkewMs?: number;
    readOnlyPaths: string[];
  };
}

const DAILY_RANGE_DAYS = 365;

/** 只读白名单，仅用于页脚展示；真正的安全边界由 src/client.ts 写死的路由保证 */
const READ_ONLY_PATHS = [
  "/api/v1/account/plan/usage",
  "/api/v1/account/plan",
  "/api/v1/account/balance",
  "/api/v1/credit-campaigns/grants",
  "/api/v1/credit-campaigns",
];

export interface StepCodeServiceDeps {
  /** 仅用于测试注入：替换真实的 fetch（端口探活与接口请求都会走它） */
  fetchImpl?: typeof fetch;
}

interface RefreshAttempt {
  kind: "ok" | "auth" | "no-port";
  resolved: ResolvePortResult;
  plan?: PromiseSettledResult<unknown>;
  grants?: PromiseSettledResult<unknown>;
  campaigns?: PromiseSettledResult<unknown>;
}

export class StepCodeService {
  private readonly config: DashboardConfig;
  private readonly store: SnapshotStore;
  private readonly deps: StepCodeServiceDeps;
  private state: DashboardState;
  private lastPlan?: { status: string; dashboard?: PlanDashboard };
  private lastGrants?: GrantsResponse;
  private lastCampaigns?: CampaignsResponse;
  private lastGoodAtMs?: number;
  private timer?: NodeJS.Timeout;
  private refreshing = false;

  constructor(config: DashboardConfig, store: SnapshotStore, deps: StepCodeServiceDeps = {}) {
    this.config = config;
    this.store = store;
    this.deps = deps;
    this.state = this.emptyState("error", "尚未刷新");
  }

  getState(): DashboardState {
    return this.state;
  }

  private emptyState(state: ConnectionState, message?: string): DashboardState {
    const meta = this.store.meta();
    return {
      connection: {
        state,
        logPath: this.config.logPath,
        secretPath: this.config.secretPath,
        ...(message ? { message } : {}),
        ...(this.config.portOverride ? { port: this.config.portOverride } : {}),
      },
      stale: false,
      error: null,
      account: { planStatus: "unknown", subscribed: false, resetCards: 0 },
      pools: [],
      usageStats: buildUsageStats(undefined),
      windows: [],
      burn: { avg7: 0, avg30: 0, todayCredit: 0 },
      daily: [],
      modelBreakdown: [],
      grants: [],
      grantBatches: [],
      grantsMeta: { upstreamStatus: null },
      campaigns: { hasAvailableActivity: false, upstreamStatus: null, activities: [] },
      appearances: this.store.appearances(),
      remainingHistory: this.store.remainingHistory(),
      meta: {
        generatedAtMs: Date.now(),
        refreshIntervalMs: this.config.refreshIntervalMs,
        observationCount: meta.observationCount,
        ...(meta.firstObservedAtMs !== undefined ? { firstObservedAtMs: meta.firstObservedAtMs } : {}),
        readOnlyPaths: READ_ONLY_PATHS,
      },
    };
  }

  /** 失败时保留上一次成功数据的视图，并标记 stale。 */
  private staleState(connection: DashboardState["connection"], error: { kind: string; message: string }): DashboardState {
    return {
      ...this.state,
      connection,
      stale: this.lastGoodAtMs !== undefined,
      error,
      meta: { ...this.state.meta, generatedAtMs: Date.now(), observationCount: this.store.meta().observationCount },
    };
  }

  async refresh(options: { fresh?: boolean } = {}): Promise<DashboardState> {
    if (this.refreshing) return this.state;
    this.refreshing = true;
    try {
      return await this.doRefresh(options.fresh === true);
    } finally {
      this.refreshing = false;
    }
  }

  private signCookie(): string {
    const { secret } = readSecret(this.config.secretPath);
    return createCookie(secret);
  }

  private secretFailure(error: unknown): DashboardState {
    const message = error instanceof SecretError ? error.message : `读取认证密钥失败：${(error as Error).message}`;
    this.state = this.staleState(
      { state: "secret-error", logPath: this.config.logPath, secretPath: this.config.secretPath, message },
      { kind: "secret", message },
    );
    return this.state;
  }

  /** 一次完整的「解析端口 → 探活 → 拉两个只读接口」；401 单独标出来，交给调用方决定是否重签重试。 */
  private async attempt(fresh: boolean, cookie: string): Promise<RefreshAttempt> {
    const resolved = await resolvePort({
      logPath: this.config.logPath,
      cookie,
      ...(this.config.portOverride ? { portOverride: this.config.portOverride } : {}),
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
    });
    if (resolved.port === undefined) {
      return { kind: resolved.reason === "unauthorized" ? "auth" : "no-port", resolved };
    }

    const client = new StepCodeClient({
      port: resolved.port,
      cookie,
      ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
    });
    const [plan, grants, campaigns] = await Promise.allSettled([
      client.getJson("planUsage", fresh ? { fresh: "1" } : undefined),
      // 手动刷新时三个接口都绕过上游缓存：刚领完活动点刷新就要看到新额度
      client.getJson("grants", fresh ? { fresh: "1" } : undefined),
      client.getJson("campaigns", fresh ? { fresh: "1" } : undefined),
    ]);
    const authFailed = [plan, grants, campaigns].some(
      (result) => result.status === "rejected" && result.reason instanceof StepCodeAuthError,
    );
    if (authFailed) return { kind: "auth", resolved };
    return { kind: "ok", resolved, plan, grants, campaigns };
  }

  private async doRefresh(fresh: boolean): Promise<DashboardState> {
    let cookie: string;
    try {
      cookie = this.signCookie();
    } catch (error) {
      return this.secretFailure(error);
    }

    let outcome = await this.attempt(fresh, cookie);
    let reauthed = false;
    if (outcome.kind === "auth") {
      // 401 = StepCode 重启后密钥已轮换：重读 secret 现签一枚，再试一次；仍失败才报错
      reauthed = true;
      try {
        cookie = this.signCookie();
      } catch (error) {
        return this.secretFailure(error);
      }
      outcome = await this.attempt(fresh, cookie);
    }

    const { resolved } = outcome;
    const baseConnection: DashboardState["connection"] = {
      state: "error",
      logPath: this.config.logPath,
      secretPath: this.config.secretPath,
      candidates: resolved.candidates,
      tried: resolved.tried,
      ...(reauthed ? { reauth: true } : {}),
    };

    if (outcome.kind !== "ok") {
      const reason = outcome.kind === "auth" ? "unauthorized" : resolved.reason;
      const state: ConnectionState =
        reason === "no-log"
          ? "no-log"
          : reason === "no-candidates"
            ? "no-port"
            : reason === "unauthorized"
              ? "unauthorized"
              : "not-running";
      const message =
        state === "no-log"
          ? `找不到 StepCode 日志：${this.config.logPath}`
          : state === "no-port"
            ? "日志里还没有本地服务启动记录，等 StepCode 启动完成后重试"
            : state === "unauthorized"
              ? reauthed
                ? "本地服务拒绝认证（已重读密钥重签一次仍失败）：请在 StepCode 里重新登录，或重启桌面端"
                : "本地服务有响应但认证失败：StepCode 可能已重启并重新生成密钥"
              : "StepCode 看起来没有在运行（所有候选端口都无响应）";
      const connection = { ...baseConnection, state, message };
      this.state = this.staleState(connection, { kind: state, message });
      return this.state;
    }

    const planSettled = outcome.plan!;
    const grantsSettled = outcome.grants!;
    const campaignsSettled = outcome.campaigns!;

    const failures: string[] = [];
    let plan = this.lastPlan;
    let grants = this.lastGrants;
    let campaigns = this.lastCampaigns;
    let planStatus = this.lastPlan?.status ?? "unknown";
    let grantsFresh = false;

    if (planSettled.status === "fulfilled") {
      try {
        const parsed = parsePlanUsage(planSettled.value);
        planStatus = parsed.status;
        // expired / unavailable 不带 dashboard：保留上一次成功的数据，不把界面清空
        if (parsed.dashboard || !plan?.dashboard) plan = parsed;
      } catch (error) {
        failures.push((error as Error).message);
      }
    } else {
      failures.push(describeFailure(planSettled.reason, "plan/usage"));
    }

    if (grantsSettled.status === "fulfilled") {
      try {
        grants = parseGrants(grantsSettled.value);
        grantsFresh = true;
      } catch (error) {
        failures.push((error as Error).message);
      }
    } else {
      failures.push(describeFailure(grantsSettled.reason, "grants"));
    }

    if (campaignsSettled.status === "fulfilled") {
      try {
        campaigns = parseCampaigns(campaignsSettled.value);
      } catch (error) {
        failures.push((error as Error).message);
      }
    } else {
      failures.push(describeFailure(campaignsSettled.reason, "credit-campaigns"));
    }

    const allFailed = [planSettled, grantsSettled, campaignsSettled].every(
      (result) => result.status === "rejected",
    );
    const connection: DashboardState["connection"] = {
      ...baseConnection,
      state: "connected",
      port: resolved.port,
      connectedAtMs: resolved.tried.length > 0 ? Date.now() : undefined,
    };

    if (allFailed) {
      const kind = planSettled.reason instanceof StepCodeAuthError ? "unauthorized" : "fetch";
      const message = failures.join("；") || "两个只读接口都请求失败";
      this.state = this.staleState(
        { ...connection, state: kind === "unauthorized" ? "unauthorized" : "error", message },
        { kind, message },
      );
      return this.state;
    }

    this.lastPlan = plan;
    this.lastGrants = grants;
    this.lastCampaigns = campaigns;
    const now = Date.now();
    this.lastGoodAtMs = now;

    const dashboard = plan?.dashboard;
    const daily = dashboard ? fillDays(dashboard.usage.days, DAILY_RANGE_DAYS, now) : [];
    const usageStats = buildUsageStats(dashboard?.usage, now);
    const campaign = campaignTotals(grants, now);
    const pools = buildPools(dashboard, grants, now);
    const firstSeen = this.store.firstSeenMap();

    const observationGrants = grants?.grants ?? [];
    const observationDays = dashboard?.usage.days ?? [];
    const observationCampaigns = campaigns?.activities ?? [];
    if (observationGrants.length > 0 || observationDays.length > 0 || observationCampaigns.length > 0) {
      try {
        this.store.record({
          atMs: now,
          pools: {
            ...(dashboard?.credit ? { subscriptionTotal: dashboard.credit.total, subscriptionRemaining: dashboard.credit.remaining } : {}),
            ...(dashboard?.topupCredit ? { topupTotal: dashboard.topupCredit.total, topupRemaining: dashboard.topupCredit.remaining } : {}),
            ...(campaign
              ? { campaignTotal: campaign.total, campaignUsed: campaign.used, campaignResidual: campaign.residual }
              : {}),
          },
          grants: observationGrants,
          daily: observationDays,
          campaigns: observationCampaigns,
          campaignsAvailable: campaigns?.hasAvailableActivity,
        });
        this.store.prune();
      } catch (error) {
        failures.push(`快照写入失败：${(error as Error).message}`);
      }
    }

    // labels.json 由操作者手工维护：只存状态码文案，文件缺失或格式不对时为空表
    const labels = loadLabels();
    const labelOf = (kind: string, field: string, code: number | null | undefined): string | undefined =>
      code === null || code === undefined ? undefined : labels[kind]?.[field]?.[String(code)];
    const grantStatusLabel = (code: number | null): string | undefined =>
      code === null || code === undefined ? undefined : labels.grant?.status?.[String(code)];

    const refreshedFirstSeen = this.store.firstSeenMap();
    const grantRows = buildGrantRows(observationGrants, refreshedFirstSeen, now, this.store.meta().firstObservedAtMs).map(
      (row) => ({ ...row, ...(grantStatusLabel(row.status) ? { statusLabel: grantStatusLabel(row.status) } : {}) }),
    );
    const sinceBySeries = new Map(this.store.campaignStateSince().map((row) => [row.seriesCode, row.sinceMs]));
    // 只有本次请求成功拿到的新响应才能拿来比时间；沿用的旧数据不能说明上游现在的时钟
    const serverTimeMs = grantsFresh ? grants?.serverTimeMs : undefined;
    const burn = buildBurn(dashboard?.usage.days ?? [], now);
    // 「还能用几天」优先用活动额度自身的消耗速度；窗口内活动额度没有消耗时回退为全部额度总消耗
    const campaignDelta7 = this.store.campaignUsedDelta(7, now);
    const campaignAvg = campaignDelta7 / 7;
    const campaignDaysBasis: "campaign" | "all" = campaignAvg > 0 ? "campaign" : "all";
    const campaignDaysLeft = daysOfSupply(campaign?.residual, campaignAvg > 0 ? campaignAvg : burn.avg7);
    const combined = combinedRemaining(pools);
    const degradedPlan =
      planStatus === "expired" || planStatus === "unavailable" || planStatus === "transient";

    this.state = {
      connection,
      fetchedAtMs: dashboard?.fetchedAtMs ?? now,
      lastGoodAtMs: now,
      stale: degradedPlan,
      error: failures.length > 0 ? { kind: "partial", message: failures.join("；") } : null,
      account: {
        planStatus,
        subscribed: dashboard?.subscribed ?? false,
        ...(dashboard?.plan?.name ? { planName: dashboard.plan.name } : {}),
        ...(dashboard?.plan?.expiresAtMs !== undefined ? { planExpiresAtMs: dashboard.plan.expiresAtMs } : {}),
        ...(dashboard?.plan?.autoRenew !== undefined ? { autoRenew: dashboard.plan.autoRenew } : {}),
        ...(dashboard?.balance?.balanceCents !== undefined ? { balanceCents: dashboard.balance.balanceCents } : {}),
        ...(dashboard?.balance?.costMonthCents !== undefined ? { costMonthCents: dashboard.balance.costMonthCents } : {}),
        ...(dashboard?.balance?.costYesterdayCents !== undefined
          ? { costYesterdayCents: dashboard.balance.costYesterdayCents }
          : {}),
        resetCards: dashboard?.resetCards ?? 0,
        ...(dashboard?.usage.totalCredit !== undefined ? { usageTotalCredit: dashboard.usage.totalCredit } : {}),
        ...(dashboard?.usage.totalCalls !== undefined ? { usageTotalCalls: dashboard.usage.totalCalls } : {}),
      },
      pools,
      ...(combined !== undefined ? { combinedRemaining: combined } : {}),
      windows: buildWindows(dashboard),
      burn,
      daily,
      usageStats,
      modelBreakdown: buildModelBreakdown(dashboard?.usage.records ?? []),
      grants: grantRows,
      grantBatches: buildGrantBatches(observationGrants, refreshedFirstSeen, now),
      campaigns: {
        hasAvailableActivity: campaigns?.hasAvailableActivity ?? false,
        upstreamStatus: campaigns?.upstreamStatus ?? null,
        activities: observationCampaigns.map((activity) => ({
          ...activity,
          ...(sinceBySeries.has(activity.seriesCode) ? { sinceMs: sinceBySeries.get(activity.seriesCode) } : {}),
          ...(labelOf("campaign", "state", activity.state) ? { stateLabel: labelOf("campaign", "state", activity.state) } : {}),
          ...(labelOf("campaign", "waitReason", activity.waitReason)
            ? { waitReasonLabel: labelOf("campaign", "waitReason", activity.waitReason) }
            : {}),
          ...(labelOf("campaign", "ineligibleReason", activity.ineligibleReason)
            ? { ineligibleReasonLabel: labelOf("campaign", "ineligibleReason", activity.ineligibleReason) }
            : {}),
        })),
        ...(this.store.lastAvailableAtMs() !== undefined ? { lastAvailableAtMs: this.store.lastAvailableAtMs() } : {}),
      },
      ...(campaignDaysLeft !== undefined ? { campaignDaysLeft, campaignDaysBasis } : {}),
      grantsMeta: {
        upstreamStatus: grants?.upstreamStatus ?? null,
        ...(grants?.desc ? { desc: grants.desc } : {}),
        ...(campaign
          ? {
              total: campaign.grantedTotal,
              remaining: campaign.residual,
              expiredResidual: campaign.expiredResidual,
            }
          : {}),
      },
      appearances: this.store.appearances(),
      remainingHistory: this.store.remainingHistory(),
      meta: {
        generatedAtMs: now,
        refreshIntervalMs: this.config.refreshIntervalMs,
        observationCount: this.store.meta().observationCount,
        ...(this.store.meta().firstObservedAtMs !== undefined
          ? { firstObservedAtMs: this.store.meta().firstObservedAtMs }
          : {}),
        ...(serverTimeMs !== undefined
          ? { upstreamTimeMs: serverTimeMs, clockSkewMs: clockSkewMs(serverTimeMs, now) }
          : {}),
        readOnlyPaths: READ_ONLY_PATHS,
      },
    };
    return this.state;
  }

  startAutoRefresh(): void {
    if (this.timer) return;
    const tick = (): void => {
      void this.refresh({ fresh: false }).catch(() => undefined);
    };
    this.timer = setInterval(tick, this.config.refreshIntervalMs);
    this.timer.unref?.();
    void this.refresh({ fresh: false }).catch(() => undefined);
  }

  stopAutoRefresh(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}

function describeFailure(reason: unknown, label: string): string {
  if (reason instanceof StepCodeAuthError) return reason.message;
  const message = reason instanceof Error ? reason.message : String(reason);
  return `${label}：${message}`;
}
