import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dashboardDataDir, stepcodeLogCandidates, stepcodeSecretPath } from "./stepcode/paths.ts";

export interface DashboardConfig {
  logPath: string;
  secretPath: string;
  portOverride?: number;
  refreshIntervalMs: number;
  servePort: number;
  theme: "system" | "dark" | "light";
  openBrowser: boolean;
}

export const CONFIG_FILE = "config.json";
export const DB_FILE = "data.db";
/** 状态码标注文件：只存状态码文案，由操作者手工维护，看板只读 */
export const LABELS_FILE = "labels.json";
export const MIN_REFRESH_MS = 60_000;

export function configDir(): string {
  return dashboardDataDir();
}

export function configPath(): string {
  return join(configDir(), CONFIG_FILE);
}

export function databasePath(): string {
  return join(configDir(), DB_FILE);
}

export function labelsPath(): string {
  return join(configDir(), LABELS_FILE);
}

/**
 * 状态码内置文案。出处：StepCode 1.0.3 自带仪表盘 bundle
 * （C:\Program Files\StepCode\resources\server\node_modules\@step-harness\web\dist\public\assets\index-*.js）
 * 里的活动状态机 `HO={claimable:1,soldOutWait:2,claimed:3,notVerified:4}`、
 * `waitReason===2 → notOpen（本批尚未开抢）` 与领取反馈 `grant.status===2 → success（发放完成）`。
 * 只收录 bundle 里有出处的值；未收录的码（如 campaign.state 5/6、grant.status 4）StepCode 自己的界面
 * 从不引用，含义未知，看板保持原样展示。
 */
export const BUILT_IN_LABELS: Record<string, Record<string, Record<string, string>>> = {
  campaign: {
    state: { "1": "可领取", "2": "本批已领完", "3": "已领取", "4": "待实名认证" },
    waitReason: { "2": "本批尚未开抢" },
  },
  grant: {
    status: { "2": "发放完成" },
  },
};

const UNSAFE_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const isSafeKey = (key: string): boolean => !UNSAFE_KEYS.has(key) && Boolean(key.trim());

/** 合并内置与操作者标注：labels.json 里的值优先；跳过会触碰原型链的特殊键。 */
export function mergeLabels(
  builtin: Record<string, Record<string, Record<string, string>>>,
  operator: Record<string, Record<string, Record<string, string>>>,
): Record<string, Record<string, Record<string, string>>> {
  const merged: Record<string, Record<string, Record<string, string>>> = {};
  for (const [kind, fields] of Object.entries(builtin)) {
    if (!isSafeKey(kind) || !fields || typeof fields !== "object") continue;
    merged[kind] = {};
    for (const [field, codes] of Object.entries(fields)) {
      if (isSafeKey(field) && codes && typeof codes === "object") merged[kind]![field] = { ...codes };
    }
  }
  for (const [kind, fields] of Object.entries(operator)) {
    if (!isSafeKey(kind) || !fields || typeof fields !== "object") continue;
    if (!Object.prototype.hasOwnProperty.call(merged, kind)) merged[kind] = {};
    for (const [field, codes] of Object.entries(fields)) {
      if (!isSafeKey(field) || !codes || typeof codes !== "object") continue;
      const base = Object.prototype.hasOwnProperty.call(merged[kind]!, field) ? merged[kind]![field]! : {};
      merged[kind]![field] = { ...base, ...codes };
    }
  }
  return merged;
}

/**
 * 读取状态码标注（不存在或格式不对时返回空表，永不抛错）。
 * 形如 { "campaign": { "state": { "6": "已结束" } }, "grant": { "status": { "4": "已失效" } } }
 */
export function loadLabels(
  path = labelsPath(),
): Record<string, Record<string, Record<string, string>>> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const labels: Record<string, Record<string, Record<string, string>>> = {};
    for (const [kind, fields] of Object.entries(parsed)) {
      if (!isSafeKey(kind) || !fields || typeof fields !== "object" || Array.isArray(fields)) continue;
      labels[kind] = {};
      for (const [field, codes] of Object.entries(fields)) {
        if (!isSafeKey(field) || !codes || typeof codes !== "object" || Array.isArray(codes)) continue;
        labels[kind]![field] = {};
        for (const [code, text] of Object.entries(codes)) {
          if (!isSafeKey(code)) continue;
          if (typeof text === "string" && text.trim()) labels[kind]![field]![code] = text.trim();
        }
      }
    }
    return labels;
  } catch {
    return {};
  }
}

function firstExisting(paths: string[]): string {
  return paths.find((path) => existsSync(path)) ?? paths[0]!;
}

export function defaultConfig(): DashboardConfig {
  return {
    logPath: firstExisting(stepcodeLogCandidates()),
    secretPath: stepcodeSecretPath(),
    refreshIntervalMs: 180_000,
    servePort: 4780,
    theme: "light",
    openBrowser: true,
  };
}

function asPositiveInt(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return undefined;
  const rounded = Math.trunc(parsed);
  return rounded > 0 ? rounded : undefined;
}

function asPort(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isInteger(parsed)) return undefined;
  return parsed >= 1 && parsed <= 65535 ? parsed : undefined;
}

export function loadConfig(overrides: Partial<DashboardConfig> = {}): DashboardConfig {
  const base = defaultConfig();
  let fileValues: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath(), "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) fileValues = parsed as Record<string, unknown>;
  } catch {
    // 没有配置文件就用默认值
  }

  const merged = { ...base, ...fileValues, ...overrides } as Record<string, unknown>;
  const logPath = typeof merged.logPath === "string" && merged.logPath.trim() ? merged.logPath.trim() : base.logPath;
  const secretPath =
    typeof merged.secretPath === "string" && merged.secretPath.trim() ? merged.secretPath.trim() : base.secretPath;
  const portOverride = asPort(merged.portOverride);
  const refreshIntervalMs = Math.max(MIN_REFRESH_MS, asPositiveInt(merged.refreshIntervalMs) ?? base.refreshIntervalMs);
  const servePort = asPort(merged.servePort) ?? base.servePort;
  const theme = merged.theme === "dark" || merged.theme === "light" || merged.theme === "system" ? merged.theme : "light";
  const openBrowser = merged.openBrowser !== false;

  return {
    logPath,
    secretPath,
    ...(portOverride !== undefined ? { portOverride } : {}),
    refreshIntervalMs,
    servePort,
    theme,
    openBrowser,
  };
}

/** 对外暴露的配置（不含任何敏感值，只保留路径用于排错）。 */
export function publicConfig(config: DashboardConfig): Record<string, unknown> {
  return {
    logPath: config.logPath,
    secretPath: config.secretPath,
    portOverride: config.portOverride ?? null,
    refreshIntervalMs: config.refreshIntervalMs,
    servePort: config.servePort,
    theme: config.theme,
    configPath: configPath(),
    databasePath: databasePath(),
  };
}
