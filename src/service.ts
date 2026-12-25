import { StepCodeClient, StepCodeAuthError } from "./client.ts";
import { BUILT_IN_LABELS, loadLabels, mergeLabels, type DashboardConfig } from "./config.ts";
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
  assignLogicalKeys,
  buildBurn,
  buildGrantBatches,
  buildGrantRows,
  buildPools,
  campaignTotals,
  clockSkewMs,
  daysOfSupply,
  type GrantBatch,
  type GrantRow,
  type PoolView,
} from "./aggregate.ts";
import type { AppearanceEvent, HistoryPoint, SnapshotStore } from "./store.ts";

export const APP_MARKER = "stepcode-egg-usage";

export type ConnectionState =
  | "connected"
  | "not-running"
  | "unauthorized"
  | "no-log"
  | "no-port"
  | "secret-error"
  | "error";

export interface DashboardState {
  /** 看板启动后首轮同步是否仍在进行（前端据此保持骨架/同步提示，而不是先闪红错和 0） */
  initializing: boolean;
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
  /** grants 数据最近一次成功拉取并校验通过的时刻；从未成功时不提供 */
  grantsUpdatedAtMs?: number;
  grantsFresh: boolean;
  grantsStale: boolean;
  campaignsStale?: boolean;
  stale: boolean;
  error: { kind: string; message: string } | null;
  account: {
    planStatus: string;
    subscribed: boolean;
  };
  pools: PoolView[];
  /** 近 7 日均耗（全部额度每日序列口径，作为回退） */
  burn: { avg7: number };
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
    activities: Array<
      CampaignActivity & { sinceMs?: number; stateLabel?: string; waitReasonLabel?: string; ineligibleReasonLabel?: string }
    >;
    /** 最近一次观测到「有可领活动」的时刻（本地观测值） */
    lastAvailableAtMs?: number;
  };
  /** 按有效观测跨度内的日均耗估算还能用几天（估算值，不参与额度口径） */
  campaignDaysLeft?: number;
  campaignDaysBasis?: "campaign" | "all";
  campaignDaysReason?: "insufficient-window" | "no-burn";
  appearances: AppearanceEvent[];
  appearanceSummary: { preExistingCount: number; preExistingTotal: number };
  remainingHistory: HistoryPoint[];
  meta: {
    app: string;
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

const KNOWN_PLAN_NON_READY = new Set(["expired", "unavailable", "transient"]);

export class StepCodeService {
  private readonly config: DashboardConfig;
  private readonly store: SnapshotStore;
  private readonly deps: StepCodeServiceDeps;
  private state: DashboardState;
  private lastPlan?: { status: string; dashboard?: PlanDashboard };
  private lastGrants?: GrantsResponse;
  private lastCampaigns?: CampaignsResponse;
  private lastGrantsGoodAtMs?: number;
  private lastGoodAtMs?: number;
  private lastResolvedPort?: number;
  private lastPruneAtMs = 0;
  private timer?: NodeJS.Timeout;

  /** 单飞合并：并发非 fresh 与 fresh 调用共享一个驱动器，驱动器跑完所有期间提出的 fresh 需求才 resolve */
  private driver?: Promise<DashboardState>;
  private driverCurrentFresh = false;
  private freshRequestedDuringRun = false;
  private firstSettledPromise: Promise<void>;
  private resolveFirstSettled!: () => void;

  constructor(config: DashboardConfig, store: SnapshotStore, deps: StepCodeServiceDeps = {}) {
    this.config = config;
    this.store = store;
    this.deps = deps;
    this.state = this.emptyState("error", "尚未刷新", true);
    this.firstSettledPromise = new Promise<void>((resolve) => {
      this.resolveFirstSettled = resolve;
    });
  }

  getState(): DashboardState {
    return this.state;
  }

  /** 供 /api/state 在启动初期短暂等待首刷，避免冷启动先返回“尚未刷新”错误态 */
  async waitForInitial(timeoutMs = 2500): Promise<void> {
    if (!this.state.initializing) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.firstSettledPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 优雅停机时等待正在执行的刷新结束（避免关库后后台刷新继续读写） */
  async waitForIdle(timeoutMs = 5000): Promise<void> {
    if (!this.driver) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.driver.then(
          () => undefined,
          () => undefined,
        ),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private emptyState(state: ConnectionState, message?: string, initializing = false): DashboardState {
    const meta = this.store.meta();
    return {
      initializing,
      connection: {
        state,
        logPath: this.config.logPath,
        secretPath: this.config.secretPath,
        ...(message ? { message } : {}),
        ...(this.config.portOverride ? { port: this.config.portOverride } : {}),
      },
      stale: false,
      grantsFresh: false,
      grantsStale: false,
      error: null,
      account: { planStatus: "unknown", subscribed: false },
      pools: [],
      burn: { avg7: 0 },
      grants: [],
      grantBatches: [],
      grantsMeta: { upstreamStatus: null },
      campaigns: { hasAvailableActivity: false, upstreamStatus: null, activities: [] },
      appearances: this.store.appearances(),
      appearanceSummary: this.store.appearanceSummary(),
      remainingHistory: this.store.remainingHistory(),
      meta: {
        app: APP_MARKER,
        generatedAtMs: Date.now(),
        refreshIntervalMs: this.config.refreshIntervalMs,
        observationCount: meta.observationCount,
        ...(meta.firstObservedAtMs !== undefined ? { firstObservedAtMs: meta.firstObservedAtMs } : {}),
        readOnlyPaths: READ_ONLY_PATHS,
      },
    };
  }

  /** 失败时保留上一次成功数据的视图，标记 stale；grantsUpdatedAtMs 不前进。 */
  private staleState(
    connection: DashboardState["connection"],
    error: { kind: string; message: string },
  ): DashboardState {
    const meta = this.store.meta();
    return {
      ...this.state,
      initializing: false,
      connection,
      stale: true,
      grantsStale: this.lastGrants !== undefined,
      ...(this.lastGrantsGoodAtMs !== undefined ? { grantsUpdatedAtMs: this.lastGrantsGoodAtMs } : {}),
      error,
      meta: {
        ...this.state.meta,
        generatedAtMs: Date.now(),
        observationCount: meta.observationCount,
      },
    };
  }

  refresh(options: { fresh?: boolean; persist?: boolean } = {}): Promise<DashboardState> {
    const wantFresh = options.fresh === true;
    const persist = options.persist !== false;
    if (!this.driver) {
      this.driver = this.runDriver(wantFresh, persist);
      return this.driver;
    }
    // 已在跑 fresh 且后面没有排队的 fresh 时，当前结果即可满足；否则挂一个补跑 fresh 的标记并共享最终 Promise
    if (wantFresh && (!this.driverCurrentFresh || this.freshRequestedDuringRun)) {
      this.freshRequestedDuringRun = true;
    }
    return this.driver;
  }

  private async runDriver(firstFresh: boolean, persist: boolean): Promise<DashboardState> {
    try {
      let fresh = firstFresh;
      for (;;) {
        this.driverCurrentFresh = fresh;
        this.freshRequestedDuringRun = false;
        try {
          await this.doRefresh(fresh, persist);
        } catch (error) {
          // 任何未预期的内部异常也必须落到可见的降级状态，不能静默冻结上一帧
          const message = error instanceof Error ? error.message : String(error);
          const prevConn = this.state.connection;
          this.state = this.staleState(
            {
              ...prevConn,
              ...(prevConn.state === "connected" ? {} : { state: "error" }),
              message: `刷新内部异常：${message}`,
            },
            { kind: "internal", message: `刷新内部异常：${message}` },
          );
        } finally {
          this.resolveFirstSettled();
        }
        // 同步代码段内无 await，判断与下一次迭代之间不会插入新的 microtask 竞态
        if (!this.freshRequestedDuringRun) break;
        fresh = true;
      }
      return this.state;
    } finally {
      this.driver = undefined;
      this.driverCurrentFresh = false;
      this.freshRequestedDuringRun = false;
      this.resolveFirstSettled();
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

  /** 一次完整的「解析端口 → 探活 → 拉三个只读接口」；401 单独标出来，交给调用方决定是否重签重试。 */
  private async attempt(fresh: boolean, cookie: string): Promise<RefreshAttempt> {
    const resolved = await resolvePort({
      logPath: this.config.logPath,
      cookie,
      ...(this.config.portOverride ? { portOverride: this.config.portOverride } : {}),
      ...(this.lastResolvedPort !== undefined ? { preferredPort: this.lastResolvedPort } : {}),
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
      client.getJson("grants", fresh ? { fresh: "1" } : undefined),
      client.getJson("campaigns", fresh ? { fresh: "1" } : undefined),
    ]);
    const authFailed = [plan, grants, campaigns].some(
      (result) => result.status === "rejected" && result.reason instanceof StepCodeAuthError,
    );
    if (authFailed) return { kind: "auth", resolved };
    return { kind: "ok", resolved, plan, grants, campaigns };
  }

  private async doRefresh(fresh: boolean, persist: boolean): Promise<DashboardState> {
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
    let planFresh = false;
    let grantsFresh = false;
    let campaignsFresh = false;
    let planFailed = false;
    let grantsFailed = false;
    let campaignsFailed = false;
    let authRejected = false;

    const noteRejection = (reason: unknown): void => {
      if (reason instanceof StepCodeAuthError) authRejected = true;
    };

    if (planSettled.status === "fulfilled") {
      try {
        const parsed = parsePlanUsage(planSettled.value);
        if (parsed.dashboard) {
          plan = parsed;
          planStatus = parsed.status;
          planFresh = true;
        } else if (KNOWN_PLAN_NON_READY.has(parsed.status)) {
          planStatus = parsed.status;
          // expired / unavailable / transient 不带 dashboard：保留上一次成功的套餐数据，只降级状态
          if (!plan?.dashboard) plan = parsed;
        } else {
          throw new Error(`未知的 plan/usage 状态：${parsed.status}`);
        }
      } catch (error) {
        planFailed = true;
        failures.push(describeFailure(error, "plan/usage"));
      }
    } else {
      planFailed = true;
      noteRejection(planSettled.reason);
      failures.push(describeFailure(planSettled.reason, "plan/usage"));
    }

    if (grantsSettled.status === "fulfilled") {
      try {
        const parsed = parseGrants(grantsSettled.value);
        // 在落库前分配稳定逻辑键（不含 creditTotal），确保同一逻辑额度的面额调整复用原键与首次观测时间
        const existingAmounts = new Map<string, { creditTotal: number }>();
        for (const [key, info] of this.store.firstSeenMap()) existingAmounts.set(key, { creditTotal: info.creditTotal });
        const keys = assignLogicalKeys(parsed.grants, existingAmounts);
        const keyed = parsed.grants.map((grant, index) => ({ ...grant, key: keys[index]! }));
        grants = { ...parsed, grants: keyed };
        grantsFresh = true;
      } catch (error) {
        grantsFailed = true;
        failures.push(describeFailure(error, "grants"));
      }
    } else {
      grantsFailed = true;
      noteRejection(grantsSettled.reason);
      failures.push(describeFailure(grantsSettled.reason, "grants"));
    }

    if (campaignsSettled.status === "fulfilled") {
      try {
        campaigns = parseCampaigns(campaignsSettled.value);
        campaignsFresh = true;
      } catch (error) {
        campaignsFailed = true;
        failures.push(describeFailure(error, "credit-campaigns"));
      }
    } else {
      campaignsFailed = true;
      noteRejection(campaignsSettled.reason);
      failures.push(describeFailure(campaignsSettled.reason, "credit-campaigns"));
    }

    const now = Date.now();
    if (grantsFresh) this.lastGrantsGoodAtMs = now;
    if (planFresh || grantsFresh || campaignsFresh) {
      this.lastPlan = plan;
      this.lastGrants = grants;
      this.lastCampaigns = campaigns;
      this.lastResolvedPort = resolved.port;
    }

    const allFailed = planFailed && grantsFailed && campaignsFailed;
    const connection: DashboardState["connection"] = {
      ...baseConnection,
      state: "connected",
      port: resolved.port,
      connectedAtMs:
        this.state.connection.state === "connected" &&
        this.state.connection.port === resolved.port &&
        this.state.connection.connectedAtMs !== undefined
          ? this.state.connection.connectedAtMs
          : now,
    };

    if (allFailed) {
      const kind = authRejected ? "unauthorized" : "fetch";
      const message = failures.join("；") || "三个只读接口都请求失败";
      this.resolveFirstSettled();
      this.state = this.staleState(
        { ...connection, state: kind === "unauthorized" ? "unauthorized" : "error", message },
        { kind, message },
      );
      return this.state;
    }

    const failuresBeforePersist = failures.length;
    const dashboard = plan?.dashboard;
    const campaign = campaignTotals(grants, now);
    const pools = buildPools(dashboard, grants, now);

    if (persist && (grantsFresh || planFresh || campaignsFresh)) {
      try {
        this.store.record({
          atMs: now,
          grantsObserved: grantsFresh,
          pools: {
            // 只把本轮新鲜拿到的数据写入观测，绝不用回退缓存冒充新观测
            ...(planFresh && dashboard?.credit
              ? { subscriptionTotal: dashboard.credit.total, subscriptionRemaining: dashboard.credit.remaining }
              : {}),
            ...(planFresh && dashboard?.topupCredit
              ? { topupTotal: dashboard.topupCredit.total, topupRemaining: dashboard.topupCredit.remaining }
              : {}),
            ...(grantsFresh && campaign
              ? { campaignTotal: campaign.total, campaignUsed: campaign.used, campaignResidual: campaign.residual }
              : {}),
          },
          grants: grantsFresh ? grants?.grants ?? [] : [],
          daily: planFresh ? dashboard?.usage.days ?? [] : [],
          campaigns: campaignsFresh ? campaigns?.activities ?? [] : [],
          ...(campaignsFresh ? { campaignsAvailable: campaigns?.hasAvailableActivity } : {}),
        });
        if (now - this.lastPruneAtMs >= 86_400_000) {
          this.store.prune(400, now);
          this.lastPruneAtMs = now;
        }
      } catch (error) {
        failures.push(`快照写入失败：${(error as Error).message}`);
      }
    }

    // 状态码文案：内置的是从 StepCode 自带界面 bundle 核对出的已确认语义，labels.json 里操作者的标注优先
    const labels = mergeLabels(BUILT_IN_LABELS, loadLabels());
    const labelOf = (kind: string, field: string, code: number | null | undefined): string | undefined =>
      code === null || code === undefined ? undefined : labels[kind]?.[field]?.[String(code)];

    const observationGrants = grants?.grants ?? [];
    const observationCampaigns = campaigns?.activities ?? [];
    const refreshedFirstSeen = this.store.firstSeenMap(observationGrants.map((grant) => grant.key));
    const serverTimeMs = grantsFresh ? grants?.serverTimeMs : undefined;
    const burn = buildBurn(dashboard?.usage.days ?? [], now);

    // 「还能用几天」：优先用活动额度自身在近 7 天有效观测跨度（≥24h）内的日均消耗，无消耗时回退全部额度日均
    let campaignDaysLeft: number | undefined;
    let campaignDaysBasis: "campaign" | "all" | undefined;
    let campaignDaysReason: "insufficient-window" | "no-burn" | undefined;
    if (campaign && (campaign.usableResidual ?? 0) > 0) {
      const win = this.store.campaignBurnWindow(now);
      if (win.spanMs < win.minSpanMs) {
        campaignDaysReason = "insufficient-window";
      } else {
        const campaignDailyAvg = win.used / (win.spanMs / 86_400_000);
        if (campaignDailyAvg > 0) {
          campaignDaysBasis = "campaign";
          campaignDaysLeft = daysOfSupply(campaign.usableResidual, campaignDailyAvg);
        } else if (burn.avg7 > 0) {
          campaignDaysBasis = "all";
          campaignDaysLeft = daysOfSupply(campaign.usableResidual, burn.avg7);
        } else {
          campaignDaysReason = "no-burn";
        }
      }
    }

    const degradedPlan = planStatus === "expired" || planStatus === "unavailable" || planStatus === "transient";
    const grantsStale = !grantsFresh;
    const stale = degradedPlan || grantsStale;
    const hadFetchFailures = failuresBeforePersist > 0;
    const errorKind = !hadFetchFailures && failures.length > 0 ? "snapshot" : "partial";
    const storeMeta = this.store.meta();
    const lastAvailableAt = this.store.lastAvailableAtMs();
    const sinceByCode = new Map(this.store.campaignStateSince().map((row) => [row.seriesCode, row.sinceMs]));

    this.state = {
      initializing: false,
      connection,
      ...(grantsFresh
        ? { fetchedAtMs: now }
        : this.lastGrantsGoodAtMs !== undefined
          ? { fetchedAtMs: this.lastGrantsGoodAtMs }
          : dashboard?.fetchedAtMs !== undefined
            ? { fetchedAtMs: dashboard.fetchedAtMs }
            : { fetchedAtMs: now }),
      ...(this.lastGoodAtMs !== undefined ? { lastGoodAtMs: this.lastGoodAtMs } : {}),
      ...(this.lastGrantsGoodAtMs !== undefined ? { grantsUpdatedAtMs: this.lastGrantsGoodAtMs } : {}),
      grantsFresh,
      grantsStale,
      campaignsStale: !campaignsFresh,
      stale: stale || hadFetchFailures,
      error: failures.length > 0 ? { kind: errorKind, message: failures.join("；") } : null,
      account: {
        planStatus,
        subscribed: dashboard?.subscribed ?? false,
      },
      pools,
      burn: { avg7: burn.avg7 },
      grants: buildGrantRows(observationGrants, refreshedFirstSeen, now, storeMeta.firstObservedAtMs).map(
        (row) => ({
          ...row,
          ...(labelOf("grant", "status", row.status) ? { statusLabel: labelOf("grant", "status", row.status) } : {}),
        }),
      ),
      grantBatches: buildGrantBatches(observationGrants, refreshedFirstSeen, now),
      campaigns: {
        hasAvailableActivity: campaigns?.hasAvailableActivity ?? false,
        upstreamStatus: campaigns?.upstreamStatus ?? null,
        activities: observationCampaigns.map((activity) => ({
          ...activity,
          ...(sinceByCode.has(activity.seriesCode) ? { sinceMs: sinceByCode.get(activity.seriesCode) } : {}),
          ...(labelOf("campaign", "state", activity.state) ? { stateLabel: labelOf("campaign", "state", activity.state) } : {}),
          ...(labelOf("campaign", "waitReason", activity.waitReason)
            ? { waitReasonLabel: labelOf("campaign", "waitReason", activity.waitReason) }
            : {}),
          ...(labelOf("campaign", "ineligibleReason", activity.ineligibleReason)
            ? { ineligibleReasonLabel: labelOf("campaign", "ineligibleReason", activity.ineligibleReason) }
            : {}),
        })),
        ...(lastAvailableAt !== undefined ? { lastAvailableAtMs: lastAvailableAt } : {}),
      },
      ...(campaignDaysLeft !== undefined ? { campaignDaysLeft, campaignDaysBasis } : {}),
      ...(campaignDaysReason !== undefined ? { campaignDaysReason } : {}),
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
      appearanceSummary: this.store.appearanceSummary(storeMeta.firstObservedAtMs),
      remainingHistory: this.store.remainingHistory(),
      meta: {
        app: APP_MARKER,
        generatedAtMs: now,
        refreshIntervalMs: this.config.refreshIntervalMs,
        observationCount: storeMeta.observationCount,
        ...(storeMeta.firstObservedAtMs !== undefined ? { firstObservedAtMs: storeMeta.firstObservedAtMs } : {}),
        ...(serverTimeMs !== undefined
          ? { upstreamTimeMs: serverTimeMs, clockSkewMs: clockSkewMs(serverTimeMs, now) }
          : {}),
        readOnlyPaths: READ_ONLY_PATHS,
      },
    };
    if (!hadFetchFailures && !grantsStale) {
      this.lastGoodAtMs = now;
      this.state.lastGoodAtMs = now;
    }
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
