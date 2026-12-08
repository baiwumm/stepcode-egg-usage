import type { DailyUsage, Grant, GrantsResponse, PlanDashboard, UsageRecord } from "./stepcode/shape.ts";

export type PoolKey = "subscription" | "topup" | "campaign";

export interface PoolView {
  key: PoolKey;
  label: string;
  total?: number;
  used?: number;
  remaining?: number;
  remainingPercent?: number;
  resetsAtMs?: number;
  expiresAtMs?: number;
  grantCount?: number;
  usableCount?: number;
  /** 活动额度：历史累计发放（含已过期），仅用于说明口径 */
  grantedTotal?: number;
  /** 活动额度：已过期但没用完的量 */
  expiredResidual?: number;
  /** 说明这池的口径，UI 用小字展示 */
  note?: string;
}

export interface CampaignTotals {
  /** 未过期 grant 的总额 */
  total: number;
  /** 未过期 grant 的已用 */
  used: number;
  /** 未过期 grant 的剩余 */
  residual: number;
  /** 全部 grant（含已过期）的发放总额 */
  grantedTotal: number;
  /** 已过期 grant 里没用完的部分 */
  expiredResidual: number;
  grantCount: number;
  usableCount: number;
}

/**
 * 活动额度口径（真实数据核对结果）：
 * 上游 grants.total 只反映“当前有效”的额度——实测 14 笔发放全部过期后它返回 "0"，
 * 而逐笔求和是 28 亿。所以这里以逐笔为准，并把有效/已过期分开，避免两套数字互相提读。
 */
export function campaignTotals(grants: GrantsResponse | undefined, now = Date.now()): CampaignTotals | undefined {
  const list = grants?.grants ?? [];
  if (list.length === 0) {
    const total = grants?.total;
    if (!total) return undefined;
    return {
      total: total.creditTotal,
      used: total.creditUsed,
      residual: total.creditResidual,
      grantedTotal: total.creditTotal,
      expiredResidual: 0,
      grantCount: 0,
      usableCount: 0,
    };
  }

  let total = 0;
  let used = 0;
  let residual = 0;
  let grantedTotal = 0;
  let expiredResidual = 0;
  let usableCount = 0;
  for (const grant of list) {
    const expired = grant.expireAtMs !== undefined && grant.expireAtMs <= now;
    grantedTotal += grant.creditTotal;
    if (expired) {
      expiredResidual += grant.creditResidual;
      continue;
    }
    total += grant.creditTotal;
    used += grant.creditUsed;
    residual += grant.creditResidual;
    if (grant.usableNow) usableCount += 1;
  }
  return { total, used, residual, grantedTotal, expiredResidual, grantCount: list.length, usableCount };
}

export interface WindowView {
  id: "five_hour" | "weekly" | string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAtMs?: number;
}

export interface GrantRow {
  key: string;
  name: string;
  seriesCode: string;
  creditTotal: number;
  creditUsed: number;
  creditResidual: number;
  remainingPercent: number;
  expireAtMs?: number;
  nextUsableAtMs?: number;
  usableNow: boolean;
  expired: boolean;
  usageRuleDesc?: string;
  /** 看板首次观测到这笔 grant 的时间，≈ 领取时间（观测值，非接口字段） */
  firstSeenMs?: number;
  /** 首次观测到现在，剩余是否变少了 */
  touched: boolean;
}

export interface BurnView {
  avg7: number;
  avg30: number;
  todayCredit: number;
}

export interface DailyPoint extends DailyUsage {
  /** 是否属于补齐的空日期（当天没有记录） */
  empty?: boolean;
}

function remainingPercentOf(total: number | undefined, remaining: number | undefined): number | undefined {
  if (total === undefined || remaining === undefined || total <= 0) return undefined;
  return Math.min(100, Math.max(0, (remaining / total) * 100));
}

export function buildPools(plan: PlanDashboard | undefined, grants: GrantsResponse | undefined, now = Date.now()): PoolView[] {
  const pools: PoolView[] = [];
  if (plan?.credit) {
    pools.push({
      key: "subscription",
      label: "套餐额度",
      total: plan.credit.total,
      used: Math.max(0, plan.credit.total - plan.credit.remaining),
      remaining: plan.credit.remaining,
      ...(remainingPercentOf(plan.credit.total, plan.credit.remaining) !== undefined
        ? { remainingPercent: remainingPercentOf(plan.credit.total, plan.credit.remaining) }
        : {}),
      ...(plan.credit.resetsAtMs !== undefined ? { resetsAtMs: plan.credit.resetsAtMs } : {}),
      ...(plan.credit.expiresAtMs !== undefined ? { expiresAtMs: plan.credit.expiresAtMs } : {}),
      note: "订阅套餐内含额度",
    });
  }
  if (plan?.topupCredit) {
    pools.push({
      key: "topup",
      label: "加油包",
      total: plan.topupCredit.total,
      used: Math.max(0, plan.topupCredit.total - plan.topupCredit.remaining),
      remaining: plan.topupCredit.remaining,
      ...(remainingPercentOf(plan.topupCredit.total, plan.topupCredit.remaining) !== undefined
        ? { remainingPercent: remainingPercentOf(plan.topupCredit.total, plan.topupCredit.remaining) }
        : {}),
      ...(plan.topupCredit.expiresAtMs !== undefined ? { expiresAtMs: plan.topupCredit.expiresAtMs } : {}),
      note: "单独购买的额度",
    });
  }

  const campaign = campaignTotals(grants, now);
  if (campaign) {
    const valid = campaign.total > 0 || campaign.residual > 0;
    const percent = remainingPercentOf(campaign.total, campaign.residual);
    pools.push({
      key: "campaign",
      label: "活动额度",
      total: campaign.total,
      used: campaign.used,
      remaining: campaign.residual,
      ...(percent !== undefined ? { remainingPercent: percent } : {}),
      grantCount: campaign.grantCount,
      usableCount: campaign.usableCount,
      grantedTotal: campaign.grantedTotal,
      expiredResidual: campaign.expiredResidual,
      note: valid
        ? "活动发放，按笔数分别到期"
        : campaign.grantedTotal > 0
          ? "没有仍在有效期内的活动额度"
          : "还没有活动额度",
    });
  }
  return pools;
}

const WINDOW_LABELS: Record<string, string> = { five_hour: "5 小时窗口", weekly: "每周窗口" };

export function buildWindows(plan: PlanDashboard | undefined): WindowView[] {
  return (plan?.windows ?? []).map((window) => ({
    id: window.id,
    label: WINDOW_LABELS[window.id] ?? window.id,
    usedPercent: window.usedPercent,
    remainingPercent: Math.min(100, Math.max(0, 100 - window.usedPercent)),
    ...(window.resetsAtMs !== undefined ? { resetsAtMs: window.resetsAtMs } : {}),
  }));
}

export function localDateString(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** 补齐缺失日期（接口按服务端本地时区切天，这里用同样的本地日期序列）。 */
export function fillDays(days: DailyUsage[], rangeDays: number, now = Date.now()): DailyPoint[] {
  const byDate = new Map(days.map((day) => [day.date, day]));
  const points: DailyPoint[] = [];
  const cursor = new Date(now);
  cursor.setHours(0, 0, 0, 0);
  cursor.setDate(cursor.getDate() - (rangeDays - 1));
  for (let index = 0; index < rangeDays; index += 1) {
    const date = localDateString(cursor.getTime());
    const entry = byDate.get(date);
    points.push(entry ? { ...entry } : { date, calls: 0, credit: 0, empty: true });
    cursor.setDate(cursor.getDate() + 1);
  }
  return points;
}

export function buildBurn(days: DailyUsage[], now = Date.now()): BurnView {
  const today = localDateString(now);
  const sorted = [...days].sort((left, right) => left.date.localeCompare(right.date));
  const todayCredit = sorted.find((day) => day.date === today)?.credit ?? 0;
  const average = (count: number): number => {
    if (sorted.length === 0) return 0;
    const last = sorted.slice(-count);
    const sum = last.reduce((total, day) => total + day.credit, 0);
    return last.length > 0 ? sum / last.length : 0;
  };
  return { avg7: average(7), avg30: average(30), todayCredit };
}

export function buildModelBreakdown(records: UsageRecord[]): Array<{ modelId: string; credit: number; calls: number }> {
  const byModel = new Map<string, { modelId: string; credit: number; calls: number }>();
  for (const record of records) {
    const modelId = record.modelId ?? "未知";
    const entry = byModel.get(modelId) ?? { modelId, credit: 0, calls: 0 };
    entry.credit += record.credit;
    entry.calls += record.calls;
    byModel.set(modelId, entry);
  }
  return [...byModel.values()].sort((left, right) => right.credit - left.credit);
}

export function buildGrantRows(
  grants: Grant[],
  firstSeen: Map<string, { firstSeenMs: number }>,
  now = Date.now(),
): GrantRow[] {
  return grants
    .map((grant) => {
      const seen = firstSeen.get(grant.key);
      const remainingPercent =
        remainingPercentOf(grant.creditTotal, grant.creditResidual) ??
        Math.min(100, Math.max(0, ((grant.creditTotal - grant.creditUsed) / (grant.creditTotal || 1)) * 100));
      return {
        key: grant.key,
        name: grant.name,
        seriesCode: grant.seriesCode,
        creditTotal: grant.creditTotal,
        creditUsed: grant.creditUsed,
        creditResidual: grant.creditResidual,
        remainingPercent,
        ...(grant.expireAtMs !== undefined ? { expireAtMs: grant.expireAtMs } : {}),
        ...(grant.nextUsableAtMs !== undefined ? { nextUsableAtMs: grant.nextUsableAtMs } : {}),
        usableNow: grant.usableNow,
        expired: grant.expireAtMs !== undefined && grant.expireAtMs <= now,
        ...(grant.usageRuleDesc !== undefined ? { usageRuleDesc: grant.usageRuleDesc } : {}),
        ...(seen ? { firstSeenMs: seen.firstSeenMs } : {}),
        touched: grant.creditUsed > 0,
      } satisfies GrantRow;
    })
    .sort((left, right) => {
      if (left.expired !== right.expired) return left.expired ? 1 : -1;
      if (left.usableNow !== right.usableNow) return left.usableNow ? -1 : 1;
      return right.creditResidual - left.creditResidual;
    });
}

/** 各池剩余合计：只用于顶部小字，口径必须标注「各池独立」。 */
export function combinedRemaining(pools: PoolView[]): number | undefined {
  const values = pools.map((pool) => pool.remaining).filter((value): value is number => value !== undefined);
  if (values.length === 0) return undefined;
  return values.reduce((sum, value) => sum + value, 0);
}
