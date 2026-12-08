/**
 * 额度金额解析。
 *
 * 关键事实（对 1.0.3 server bundle 的核对）：
 * - /api/v1/account/plan/usage 的额度字段由服务端强制为整数（readUsageCount）。
 * - /api/v1/credit-campaigns/grants 的 creditTotal / creditUsed / creditResidual
 *   是上游字段原样透传，可能是数字、字符串，理论上也可能带小数。
 *
 * 所以这里不能用 BigInt 一把梭：BigInt("1234.5") 会直接抛异常。
 * 额度量级远离 2^53，用 Number + 严格校验足够，同时保留 2 位小数。
 */

const DECIMAL = /^-?\d+(?:\.\d+)?$/u;

export class AmountParseError extends Error {
  field: string;
  constructor(field: string, value: unknown) {
    super(`额度字段 ${field} 无法解析：${describe(value)}`);
    this.name = "AmountParseError";
    this.field = field;
  }
}

function describe(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value.slice(0, 40));
  return String(value);
}

/** 解析任意来源的额度值，返回 Number（可能是小数）。 */
export function parseAmount(value: unknown, field = "amount"): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new AmountParseError(field, value);
    return value;
  }
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    if (!Number.isSafeInteger(asNumber)) throw new AmountParseError(field, value);
    return asNumber;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) throw new AmountParseError(field, value);
    if (!DECIMAL.test(trimmed)) throw new AmountParseError(field, value);
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) throw new AmountParseError(field, value);
    return parsed;
  }
  throw new AmountParseError(field, value);
}

/** 缺失或 null 时返回 undefined，不抛异常。 */
export function parseOptionalAmount(value: unknown, field = "amount"): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  return parseAmount(value, field);
}

/** 解析时间戳：秒/毫秒自动识别。 */
export function parseEpochMs(value: unknown, field = "time"): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = typeof value === "string" ? Number(value.trim()) : typeof value === "number" ? value : NaN;
  if (!Number.isFinite(raw) || raw <= 0) return undefined;
  // 小于 1e12 视为秒（1e12 ms ≈ 2001-09，1e12 s 远超当前时间）
  const ms = raw < 1e12 ? raw * 1000 : raw;
  if (ms < 1e12 || ms > 4.1e12) return undefined;
  return Math.round(ms);
}

const numberFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });

export function formatCredits(value: number | undefined | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return "—";
  return numberFormat.format(value);
}

/** 卡片上的紧凑写法：12.3 万 / 1.2 亿。 */
export function formatCompact(value: number | undefined | null): string {
  if (value === undefined || value === null || !Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 1e8) return `${trimZero(value / 1e8)} 亿`;
  if (abs >= 1e4) return `${trimZero(value / 1e4)} 万`;
  return numberFormat.format(value);
}

function trimZero(value: number): string {
  return value.toFixed(2).replace(/\.?0+$/u, "");
}

export function percent(part: number, total: number): number {
  if (!Number.isFinite(part) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.min(100, Math.max(0, (part / total) * 100));
}
