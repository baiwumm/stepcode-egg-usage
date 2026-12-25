import type { DailyUsage, Grant, GrantsResponse, PlanDashboard } from "./stepcode/shape.ts";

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
  /** 未过期的笔数（不管此刻 usableNow 是否为 true） */
  activeCount?: number;
  usableCount?: number;
  /** 活动额度：未过期且上游标记 usableNow 的剩余 */
  usableResidual?: number;
  /** 活动额度：历史累计领取（含已过期） */
  grantedTotal?: number;
  /** 活动额度：历史累计已用（含已过期的那部分） */
  grantedUsed?: number;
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
  /** 全部 grant（含已过期）的发放总额，即“一共领取了多少” */
  grantedTotal: number;
  /** 全部 grant（含已过期）的已用 */
  grantedUsed: number;
  /** 已过期 grant 里没用完的部分 */
  expiredResidual: number;
  grantCount: number;
  /** 未过期笔数（不依赖 usableNow） */
  activeCount: number;
  usableCount: number;
  /** 未过期且上游标记 usableNow 的剩余 */
  usableResidual: number;
}

/**
 * 活动额度口径（真实数据核对结果）：
 * 上游 grants.total 只反映“当前有效”的额度——实测 14 笔发放全部过期后它返回 "0"，
 * 而逐笔求和是 28 亿。所以这里只按逐笔 grant 求和（空数组就是确实 0 笔，绝不拿 total 冒充累计领取）。
 * grants 为 undefined 表示尚未拿到过有效响应，返回 undefined，由 UI 显示 — 而不是 0。
 */
export function campaignTotals(grants: GrantsResponse | undefined, now = Date.now()): CampaignTotals | undefined {
  if (!grants) return undefined;
  const list = grants.grants;
  let total = 0;
  let used = 0;
  let residual = 0;
  let grantedTotal = 0;
  let grantedUsed = 0;
  let expiredResidual = 0;
  let activeCount = 0;
  let usableCount = 0;
  let usableResidual = 0;
  for (const grant of list) {
    const expired = grant.expireAtMs !== undefined && grant.expireAtMs <= now;
    grantedTotal += grant.creditTotal;
    grantedUsed += grant.creditUsed;
    if (expired) {
      expiredResidual += grant.creditResidual;
      continue;
    }
    activeCount += 1;
    total += grant.creditTotal;
    used += grant.creditUsed;
    residual += grant.creditResidual;
    if (grant.usableNow) {
      usableCount += 1;
      usableResidual += grant.creditResidual;
    }
  }
  return {
    total,
    used,
    residual,
    grantedTotal,
    grantedUsed,
    expiredResidual,
    grantCount: list.length,
    activeCount,
    usableCount,
    usableResidual,
  };
}

/** 明细状态：由剩余量、到期时间和上游 usableNow 推出的展示分类 */
export type GrantState = "used-up" | "expired" | "usable" | "scheduled" | "unavailable";

function grantStateOf(grant: Grant, expired: boolean): GrantState {
  // 上游过期后不会把剩余清零（real-grants.json 的 2026-1218 过期后仍剩 1.77 亿），剩余为 0 就是用完了
  if (grant.creditResidual <= 0) return "used-up";
  if (expired) return "expired";
  if (grant.usableNow) return "usable";
  if (grant.nextUsableAtMs !== undefined) return "scheduled";
  return "unavailable";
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
  /** 上游返回的原始状态码，含义由上游定义 */
  status: number | null;
  /** 展示分类，由剩余量、到期时间和上游 usableNow 推出 */
  state: GrantState;
  usageRuleDesc?: string;
  /** 看板首次观测到这笔 grant 的时间（观测值，非接口字段，不是领取时间） */
  firstSeenMs?: number;
  /** 看板第一次落库的观测里就已经有这笔 */
  preExisting?: boolean;
}

export interface BurnView {
  avg7: number;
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
      activeCount: campaign.activeCount,
      usableCount: campaign.usableCount,
      usableResidual: campaign.usableResidual,
      grantedTotal: campaign.grantedTotal,
      grantedUsed: campaign.grantedUsed,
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

export function localDateString(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

export function buildBurn(days: DailyUsage[], now = Date.now()): BurnView {
  const sorted = [...days].sort((left, right) => left.date.localeCompare(right.date));
  const byDate = new Map(sorted.map((day) => [day.date, day.credit]));
  /** 含今天的近 count 个自然日的日均；没有记录的日子按 0 计 */
  const average = (count: number): number => {
    if (sorted.length === 0) return 0;
    const cursor = new Date(now);
    cursor.setHours(0, 0, 0, 0);
    let sum = 0;
    for (let index = 0; index < count; index += 1) {
      sum += byDate.get(localDateString(cursor.getTime())) ?? 0;
      cursor.setDate(cursor.getDate() - 1);
    }
    return sum / count;
  };
  return { avg7: average(7) };
}

export function buildGrantRows(
  grants: Grant[],
  firstSeen: Map<string, { firstSeenMs: number }>,
  now = Date.now(),
  firstObservedAtMs?: number,
): GrantRow[] {
  return grants
    .map((grant) => {
      const seen = firstSeen.get(grant.key);
      const expired = grant.expireAtMs !== undefined && grant.expireAtMs <= now;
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
        expired,
        status: grant.status,
        state: grantStateOf(grant, expired),
        ...(grant.usageRuleDesc !== undefined ? { usageRuleDesc: grant.usageRuleDesc } : {}),
        ...(seen ? { firstSeenMs: seen.firstSeenMs } : {}),
        ...(seen && firstObservedAtMs !== undefined ? { preExisting: seen.firstSeenMs <= firstObservedAtMs } : {}),
      } satisfies GrantRow;
    })
    .sort((left, right) => {
      // 先按批次编号倒序（编号大的、较新的批次在前），不看可用与过期状态；
      // 只影响展示顺序，不解释编号含义。同一批次内按到期时间倒序，再比剩余量。
      const bySeries = right.seriesCode.localeCompare(left.seriesCode, "en", { numeric: true });
      if (bySeries !== 0) return bySeries;
      if (left.expireAtMs !== undefined && right.expireAtMs !== undefined) {
        const byExpiry = right.expireAtMs - left.expireAtMs;
        if (byExpiry !== 0) return byExpiry;
      }
      return right.creditResidual - left.creditResidual;
    });
}

export interface GrantBatch {
  /** 批次到期时间；undefined 表示这批没有到期时间 */
  expireAtMs?: number;
  expired: boolean;
  grantCount: number;
  grantedTotal: number;
  grantedUsed: number;
  /** 批次内仍有效部分的剩余 */
  remaining: number;
  /** 批次内已过期但没用完的量 */
  expiredResidual: number;
  /** 批次内未过期且上游标记 usableNow 的剩余 */
  usableResidual: number;
  seriesCodes: string[];
  /** 批次内最早一次被观测到的时刻（观测值，非接口字段） */
  firstSeenMs?: number;
}

/**
 * 到期批次：同一 expireAt 的多笔归为一批。上游没有「领取时间」字段，批次只按到期归并，
 * 不改变逐笔口径，也不假装能还原单笔领取时刻。
 */
export function buildGrantBatches(
  grants: Grant[],
  firstSeen: Map<string, { firstSeenMs: number }>,
  now = Date.now(),
): GrantBatch[] {
  const byExpiry = new Map<number, GrantBatch>();
  for (const grant of grants) {
    const key = grant.expireAtMs ?? 0;
    const expired = grant.expireAtMs !== undefined && grant.expireAtMs <= now;
    const batch =
      byExpiry.get(key) ??
      ({
        ...(grant.expireAtMs !== undefined ? { expireAtMs: grant.expireAtMs } : {}),
        expired,
        grantCount: 0,
        grantedTotal: 0,
        grantedUsed: 0,
        remaining: 0,
        expiredResidual: 0,
        usableResidual: 0,
        seriesCodes: [],
      } satisfies GrantBatch);
    batch.grantCount += 1;
    batch.grantedTotal += grant.creditTotal;
    batch.grantedUsed += grant.creditUsed;
    if (expired) batch.expiredResidual += grant.creditResidual;
    else batch.remaining += grant.creditResidual;
    if (!expired && grant.usableNow) batch.usableResidual += grant.creditResidual;
    batch.seriesCodes.push(grant.seriesCode);
    const seen = firstSeen.get(grant.key);
    if (seen && (batch.firstSeenMs === undefined || seen.firstSeenMs < batch.firstSeenMs)) {
      batch.firstSeenMs = seen.firstSeenMs;
    }
    byExpiry.set(key, batch);
  }

  return [...byExpiry.values()].sort((left, right) => {
    if (left.expired !== right.expired) return left.expired ? 1 : -1;
    if (left.expireAtMs !== undefined && right.expireAtMs !== undefined) {
      // 未过期：快到期的在前；已过期：最近过期的在前
      return left.expired ? right.expireAtMs - left.expireAtMs : left.expireAtMs - right.expireAtMs;
    }
    if (left.expireAtMs === undefined) return 1;
    if (right.expireAtMs === undefined) return -1;
    return 0;
  });
}

/**
 * 逻辑额度身份（不含可变面额 creditTotal）：
 * 上游会把同一系列的奖励面额原地升级（如 3 亿 → 6 亿 → 9 亿 → 12 亿），seriesCode 与 expireAt 不变。
 * 同组候选优先复用历史上同 base 的 grant_key（含并发槽位 base#2、base#3 时按金额就近匹配），
 * 剩余未匹配的新槽位依次取 base、base#2……，避免面额变化制造“假领取”。
 */
export function assignLogicalKeys(
  grants: Array<Pick<Grant, "seriesCode" | "expireAtMs" | "creditTotal">>,
  existing: Map<string, { creditTotal: number }>,
): string[] {
  const groups = new Map<string, number[]>();
  grants.forEach((grant, index) => {
    const base = `${grant.seriesCode}|${grant.expireAtMs ?? 0}`;
    const bucket = groups.get(base);
    if (bucket) bucket.push(index);
    else groups.set(base, [index]);
  });

  const out = new Array<string>(grants.length);
  for (const [base, indices] of groups) {
    const candidates = [...existing.keys()]
      .filter((key) => key === base || key.startsWith(`${base}#`))
      .sort((a, b) => (a === base ? -1 : b === base ? 1 : a.localeCompare(b, "en", { numeric: true })));
    const pairs: Array<{ index: number; key: string; cost: number }> = [];
    for (const index of indices) {
      for (const key of candidates) {
        const prev = existing.get(key)!;
        pairs.push({ index, key, cost: Math.abs(grants[index]!.creditTotal - prev.creditTotal) });
      }
    }
    pairs.sort(
      (l, r) =>
        l.cost - r.cost ||
        (l.key === base ? -1 : r.key === base ? 1 : 0) ||
        l.index - r.index,
    );
    const usedIndex = new Set<number>();
    const localKeys = new Set<string>();
    for (const pair of pairs) {
      if (usedIndex.has(pair.index) || localKeys.has(pair.key)) continue;
      usedIndex.add(pair.index);
      localKeys.add(pair.key);
      out[pair.index] = pair.key;
    }
    let suffix = 2;
    for (const index of indices) {
      if (usedIndex.has(index)) continue;
      let candidate = base;
      while (localKeys.has(candidate)) {
        candidate = `${base}#${suffix}`;
        suffix += 1;
      }
      localKeys.add(candidate);
      out[index] = candidate;
    }
  }
  return out;
}

/** 按近 7 日均耗估算当前可用量还能用几天；没有可用量或没有消耗时返回 undefined（不估算）。 */
export function daysOfSupply(remaining: number | undefined, dailyBurn: number): number | undefined {
  if (remaining === undefined || !Number.isFinite(remaining) || remaining <= 0) return undefined;
  if (!Number.isFinite(dailyBurn) || dailyBurn <= 0) return undefined;
  return remaining / dailyBurn;
}

/** 本机时钟与响应里 serverTime 的差（毫秒，正数表示本机快）。serverTime 是秒级时间戳，1 秒内的差属正常。 */
export function clockSkewMs(serverTimeMs: number | undefined, now: number): number | undefined {
  if (serverTimeMs === undefined) return undefined;
  return now - serverTimeMs;
}
