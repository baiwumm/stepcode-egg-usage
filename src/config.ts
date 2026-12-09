import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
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
      if (!fields || typeof fields !== "object" || Array.isArray(fields)) continue;
      labels[kind] = {};
      for (const [field, codes] of Object.entries(fields)) {
        if (!codes || typeof codes !== "object" || Array.isArray(codes)) continue;
        labels[kind]![field] = {};
        for (const [code, text] of Object.entries(codes)) {
          if (!code.trim()) continue;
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
    theme: "system",
    openBrowser: true,
  };
}

function asPositiveInt(value: unknown): number | undefined {
  const parsed = typeof value === "string" ? Number(value) : value;
  if (typeof parsed !== "number" || !Number.isFinite(parsed)) return undefined;
  const rounded = Math.trunc(parsed);
  return rounded > 0 ? rounded : undefined;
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
  const portOverride = asPositiveInt(merged.portOverride);
  const refreshIntervalMs = Math.max(MIN_REFRESH_MS, asPositiveInt(merged.refreshIntervalMs) ?? base.refreshIntervalMs);
  const servePort = asPositiveInt(merged.servePort) ?? base.servePort;
  const theme = merged.theme === "dark" || merged.theme === "light" ? merged.theme : "system";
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

/** 只保存非敏感配置；永远不写 secret 或 cookie。 */
export function saveConfig(config: DashboardConfig): string {
  const dir = configDir();
  mkdirSync(dir, { recursive: true });
  const path = configPath();
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return path;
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
