import { parseAmount, parseEpochMs, parseOptionalAmount } from "./amounts.ts";

export interface CreditPool {
  total: number;
  remaining: number;
  usedPercent: number;
  resetsAtMs?: number;
  expiresAtMs?: number;
}

export interface CreditBucket extends CreditPool {
  type: "subscription" | "topup" | "unknown";
}

export interface PlanInfo {
  name: string;
  activatedAtMs?: number;
  expiresAtMs?: number;
  autoRenew: boolean;
}

export interface UsageWindow {
  id: string;
  usedPercent: number;
  resetsAtMs?: number;
}

export interface DailyUsage {
  date: string;
  calls: number;
  credit: number;
}

export interface UsageRecord extends DailyUsage {
  modelId: string | null;
  calls: number;
  credit: number;
}

export interface PlanDashboard {
  subscribed: boolean;
  plan?: PlanInfo;
  creditBuckets: CreditBucket[];
  credit?: CreditPool;
  topupCredit?: CreditPool;
  windows: UsageWindow[];
  balance?: { balanceCents: number; costMonthCents: number; costYesterdayCents: number };
  resetCards: number;
  usage: { days: DailyUsage[]; records: UsageRecord[]; totalCalls: number; totalCredit: number };
  fetchedAtMs?: number;
}

export interface PlanUsageResponse {
  status: string;
  dashboard?: PlanDashboard;
}

export interface Grant {
  key: string;
  seriesCode: string;
  name: string;
  status: number | null;
  creditTotal: number;
  creditUsed: number;
  creditResidual: number;
  expireAtMs?: number;
  usableNow: boolean;
  nextUsableAtMs?: number;
  usageRuleDesc?: string;
}

export interface GrantsResponse {
  upstreamStatus: number | null;
  desc?: string;
  serverTimeMs?: number;
  total?: { creditTotal: number; creditUsed: number; creditResidual: number };
  grants: Grant[];
}

export class ShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ShapeError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asCount(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return undefined;
  return parsed;
}

function parsePool(value: unknown, label: string): CreditPool | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const total = parseOptionalAmount(record.total, `${label}.total`);
  const remaining = parseOptionalAmount(record.remaining, `${label}.remaining`);
  if (total === undefined || remaining === undefined) return undefined;
  return {
    total,
    remaining,
    usedPercent: asCount(record.usedPercent) ?? (total > 0 ? ((total - remaining) / total) * 100 : 0),
    ...(parseEpochMs(record.resetsAtMs, `${label}.resetsAtMs`) !== undefined
      ? { resetsAtMs: parseEpochMs(record.resetsAtMs, `${label}.resetsAtMs`) }
      : {}),
    ...(parseEpochMs(record.expiresAtMs, `${label}.expiresAtMs`) !== undefined
      ? { expiresAtMs: parseEpochMs(record.expiresAtMs, `${label}.expiresAtMs`) }
      : {}),
  };
}

const BUCKET_TYPES = new Set(["subscription", "topup"]);

function parseBuckets(value: unknown): CreditBucket[] {
  if (!Array.isArray(value)) return [];
  const buckets: CreditBucket[] = [];
  for (const [index, entry] of value.entries()) {
    const pool = parsePool(entry, `creditBuckets[${index}]`);
    if (!pool) continue;
    const rawType = asString(asRecord(entry)?.type) ?? "unknown";
    buckets.push({ ...pool, type: BUCKET_TYPES.has(rawType) ? (rawType as "subscription" | "topup") : "unknown" });
  }
  return buckets;
}

function parseDays(value: unknown): DailyUsage[] {
  if (!Array.isArray(value)) return [];
  const days: DailyUsage[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    const date = asString(record?.date);
    if (!record || !date || !/^\d{4}-\d{2}-\d{2}$/u.test(date)) continue;
    days.push({ date, calls: asCount(record.calls) ?? 0, credit: parseOptionalAmount(record.credit, "usage.credit") ?? 0 });
  }
  return days.sort((left, right) => left.date.localeCompare(right.date));
}

function parseRecords(value: unknown): UsageRecord[] {
  if (!Array.isArray(value)) return [];
  const records: UsageRecord[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    const date = asString(record?.date);
    if (!record || !date) continue;
    const credit = parseOptionalAmount(record.credit, "usage.record.credit") ?? 0;
    records.push({
      date,
      modelId: asString(record.modelId) ?? null,
      calls: asCount(record.calls) ?? 0,
      credit,
    });
  }
  return records;
}

function parseWindows(value: unknown): UsageWindow[] {
  if (!Array.isArray(value)) return [];
  const windows: UsageWindow[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    const id = asString(record?.id);
    const usedPercent = asCount(record?.usedPercent);
    if (!record || !id || usedPercent === undefined) continue;
    const resetsAtMs = parseEpochMs(record.resetsAtMs, "windows.resetsAtMs");
    windows.push({ id, usedPercent, ...(resetsAtMs !== undefined ? { resetsAtMs } : {}) });
  }
  return windows;
}

function parseBalance(value: unknown): PlanDashboard["balance"] | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const balanceCents = asCount(record.balanceCents);
  const costMonthCents = asCount(record.costMonthCents);
  const costYesterdayCents = asCount(record.costYesterdayCents);
  if (balanceCents === undefined || costMonthCents === undefined || costYesterdayCents === undefined) return undefined;
  return { balanceCents, costMonthCents, costYesterdayCents };
}

export function parsePlanUsage(raw: unknown): PlanUsageResponse {
  const root = asRecord(raw);
  if (!root) throw new ShapeError("/api/v1/account/plan/usage 返回结构异常（不是对象）");
  const dashboardRaw = asRecord(root.dashboard);
  // StepCode 1.1.1 起 plan/usage 不再带 status，只返回 dashboard；有 dashboard 就当作 ready
  const status = asString(root.status) ?? (dashboardRaw ? "ready" : "unavailable");
  if (status !== "ready" || !dashboardRaw) return { status };

  const usage = asRecord(dashboardRaw.usage) ?? {};
  const planRaw = asRecord(dashboardRaw.plan);
  const activatedAtMs = parseEpochMs(planRaw?.activatedAtMs, "plan.activatedAtMs");
  const expiresAtMs = parseEpochMs(planRaw?.expiresAtMs, "plan.expiresAtMs");

  return {
    status,
    dashboard: {
      subscribed: dashboardRaw.subscribed === true,
      ...(planRaw
        ? {
            plan: {
              name: asString(planRaw.name) ?? "Step Plan",
              ...(activatedAtMs !== undefined ? { activatedAtMs } : {}),
              ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
              autoRenew: planRaw.autoRenew === true,
            },
          }
        : {}),
      creditBuckets: parseBuckets(dashboardRaw.creditBuckets),
      ...(() => {
        const credit = parsePool(dashboardRaw.credit, "credit");
        return credit ? { credit } : {};
      })(),
      ...(() => {
        const topup = parsePool(dashboardRaw.topupCredit, "topupCredit");
        return topup ? { topupCredit: topup } : {};
      })(),
      windows: parseWindows(dashboardRaw.windows),
      ...(() => {
        const balance = parseBalance(dashboardRaw.balance);
        return balance ? { balance } : {};
      })(),
      resetCards: asCount(dashboardRaw.resetCards) ?? 0,
      usage: {
        days: parseDays(usage.days),
        records: parseRecords(usage.records),
        totalCalls: asCount(usage.totalCalls) ?? 0,
        totalCredit: parseOptionalAmount(usage.totalCredit, "usage.totalCredit") ?? 0,
      },
      ...(parseEpochMs(dashboardRaw.fetchedAtMs, "fetchedAtMs") !== undefined
        ? { fetchedAtMs: parseEpochMs(dashboardRaw.fetchedAtMs, "fetchedAtMs") }
        : {}),
    },
  };
}

function grantKey(seriesCode: string, expireAtMs: number | undefined, creditTotal: number): string {
  return `${seriesCode}|${expireAtMs ?? 0}|${creditTotal}`;
}

export function parseGrants(raw: unknown): GrantsResponse {
  const root = asRecord(raw);
  if (!root) throw new ShapeError("/api/v1/credit-campaigns/grants 返回结构异常（不是对象）");
  const list = Array.isArray(root.grants) ? root.grants : [];
  const grants: Grant[] = [];

  for (const [index, entry] of list.entries()) {
    const record = asRecord(entry);
    if (!record) continue;
    const seriesCode = asString(record.seriesCode) ?? `unknown-${index}`;
    const creditTotal = parseAmount(record.creditTotal, `grants[${index}].creditTotal`);
    const creditUsed = parseOptionalAmount(record.creditUsed, `grants[${index}].creditUsed`) ?? 0;
    const creditResidual = parseOptionalAmount(record.creditResidual, `grants[${index}].creditResidual`) ?? Math.max(0, creditTotal - creditUsed);
    const expireAtMs = parseEpochMs(record.expireAt, `grants[${index}].expireAt`);
    const nextUsableAtMs = parseEpochMs(record.nextUsableAt, `grants[${index}].nextUsableAt`);
    grants.push({
      key: grantKey(seriesCode, expireAtMs, creditTotal),
      seriesCode,
      name: asString(record.name) ?? seriesCode,
      status: asCount(record.status) ?? null,
      creditTotal,
      creditUsed,
      creditResidual,
      ...(expireAtMs !== undefined ? { expireAtMs } : {}),
      usableNow: record.usableNow === true,
      ...(nextUsableAtMs !== undefined ? { nextUsableAtMs } : {}),
      ...(asString(record.usageRuleDesc) ? { usageRuleDesc: asString(record.usageRuleDesc)! } : {}),
    });
  }

  const totalRaw = asRecord(root.total);
  const total =
    totalRaw &&
    parseOptionalAmount(totalRaw.creditTotal, "total.creditTotal") !== undefined &&
    parseOptionalAmount(totalRaw.creditResidual, "total.creditResidual") !== undefined
      ? {
          creditTotal: parseOptionalAmount(totalRaw.creditTotal, "total.creditTotal")!,
          creditUsed: parseOptionalAmount(totalRaw.creditUsed, "total.creditUsed") ?? 0,
          creditResidual: parseOptionalAmount(totalRaw.creditResidual, "total.creditResidual")!,
        }
      : undefined;

  return {
    upstreamStatus: asCount(root.status) ?? null,
    ...(asString(root.desc) ? { desc: asString(root.desc)! } : {}),
    ...(parseEpochMs(root.serverTime, "serverTime") !== undefined
      ? { serverTimeMs: parseEpochMs(root.serverTime, "serverTime") }
      : {}),
    ...(total ? { total } : {}),
    grants,
  };
}

export interface CampaignPageTemplate {
  pageType: number | null;
  pageTemplateId: string;
}

/** 活动列表里的一个活动。state / waitReason / ineligibleReason 是上游数字码，语义由上游定义。 */
export interface CampaignActivity {
  seriesCode: string;
  activityType: number | null;
  state: number | null;
  waitReason: number | null;
  ineligibleReason: number | null;
  verifyUrl?: string;
  pageTemplates: CampaignPageTemplate[];
}

export interface CampaignsResponse {
  upstreamStatus: number | null;
  desc?: string;
  hasAvailableActivity: boolean;
  activities: CampaignActivity[];
}

function parsePageTemplates(value: unknown): CampaignPageTemplate[] {
  if (!Array.isArray(value)) return [];
  const templates: CampaignPageTemplate[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (!record) continue;
    const pageTemplateId = asString(record.pageTemplateId);
    if (!pageTemplateId) continue;
    templates.push({ pageType: asCount(record.pageType) ?? null, pageTemplateId });
  }
  return templates;
}

/**
 * /api/v1/credit-campaigns：活动列表（不是已发放的 grant）。
 * 这是唯一能表达「有活动可领 / 为什么没资格 / 领取入口」的只读接口，字段一律原样透传。
 */
export function parseCampaigns(raw: unknown): CampaignsResponse {
  const root = asRecord(raw);
  if (!root) throw new ShapeError("/api/v1/credit-campaigns 返回结构异常（不是对象）");
  const list = Array.isArray(root.activities) ? root.activities : [];
  const activities: CampaignActivity[] = [];

  for (const [index, entry] of list.entries()) {
    const record = asRecord(entry);
    if (!record) continue;
    const verifyUrl = asString(record.verifyUrl);
    activities.push({
      seriesCode: asString(record.seriesCode) ?? `unknown-${index}`,
      activityType: asCount(record.activityType) ?? null,
      state: asCount(record.state) ?? null,
      waitReason: asCount(record.waitReason) ?? null,
      ineligibleReason: asCount(record.ineligibleReason) ?? null,
      ...(verifyUrl ? { verifyUrl } : {}),
      pageTemplates: parsePageTemplates(record.pageTemplates),
    });
  }

  return {
    upstreamStatus: asCount(root.status) ?? null,
    ...(asString(root.desc) ? { desc: asString(root.desc)! } : {}),
    hasAvailableActivity: root.hasAvailableActivity === true,
    activities,
  };
}
