#!/usr/bin/env node
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { platform } from "node:os";
import { databasePath, loadConfig, publicConfig, type DashboardConfig } from "./config.ts";
import { SnapshotStore } from "./store.ts";
import { StepCodeService } from "./service.ts";
import { startServer } from "./server.ts";
import { createCookie, readSecret } from "./stepcode/secret.ts";
import { resolvePort } from "./stepcode/ports.ts";

export interface Args {
  command: "serve" | "once";
  json: boolean;
  dryRun: boolean;
  record: boolean;
  help: boolean;
  noOpen: boolean;
  port?: number;
  stepcodePort?: number;
  log?: string;
  secret?: string;
}

export const HELP = `stepcode-egg-usage —— StepCode 活动额度看板（只读）

用法：
  node src/cli.ts                 启动看板并在浏览器打开（默认命令；若已在运行则复用现有进程）
  node src/cli.ts once [--json]   取一次数据打印到终端（默认只读不落库；加 --record 才写入快照）
  node src/cli.ts once --dry-run  只做配置与端口检查，不请求额度接口、不写数据库

选项：
  --port <n>          看板自身端口（默认 4780，被其它服务占用自动 +1）
  --stepcode-port <n> 指定上游 StepCode 本地服务端口（优先于日志候选）
  --record            与 once 一起用：把本次结果写入本地快照库
  --no-open           启动后不自动打开浏览器
  --log <path>        覆盖 StepCode 日志路径
  --secret <path>     覆盖认证密钥路径
  --json              与 once 一起用，输出完整状态 JSON
  -h, --help          显示帮助

安全：认证密钥只在本机进程内使用，不落盘、不进日志、不传给浏览器。

`;

function requirePortValue(raw: string | undefined, flag: string): number {
  if (raw === undefined || raw.trim() === "") throw new Error(`${flag} 缺少端口值（1-65535）`);
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${flag} 端口非法：${raw}（应为 1-65535 的整数）`);
  }
  return value;
}

function requireStringValue(raw: string | undefined, flag: string): string {
  if (raw === undefined || raw.trim() === "") throw new Error(`${flag} 缺少参数值`);
  return raw;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { command: "serve", json: false, dryRun: false, record: false, help: false, noOpen: false };
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (item === "--json") args.json = true;
    else if (item === "--dry-run") args.dryRun = true;
    else if (item === "--record") args.record = true;
    else if (item === "--no-open") args.noOpen = true;
    else if (item === "--port") args.port = requirePortValue(argv[++index], "--port");
    else if (item === "--stepcode-port") args.stepcodePort = requirePortValue(argv[++index], "--stepcode-port");
    else if (item === "--log") args.log = requireStringValue(argv[++index], "--log");
    else if (item === "--secret") args.secret = requireStringValue(argv[++index], "--secret");
    else if (item === "-h" || item === "--help") args.help = true;
    else if (item.startsWith("-")) throw new Error(`未知参数：${item}\n\n${HELP}`);
    else positional.push(item);
  }

  if (positional.length > 1 || (positional[0] !== undefined && positional[0] !== "serve" && positional[0] !== "once")) {
    throw new Error(`未知命令或多余参数：${positional.join(" ")}\n\n${HELP}`);
  }
  if (positional[0] === "once") args.command = "once";
  if (args.record && args.command !== "once") throw new Error("--record 只能与 once 一起使用");
  return args;
}

/** 识别本看板 /api/state 的结构特征（兼容尚未带 meta.app 的旧版本实例） */
export function isDashboardStatePayload(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const meta = record.meta as Record<string, unknown> | undefined;
  return (
    Array.isArray(record.pools) &&
    Boolean(meta) &&
    typeof meta === "object" &&
    Array.isArray(meta.readOnlyPaths) &&
    meta.readOnlyPaths.includes("/api/v1/credit-campaigns/grants")
  );
}

/** 探测默认端口上是否已有本看板实例，避免重复启动两个进程同时写同一个 SQLite */
export async function findRunningDashboard(
  port: number,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    const response = await fetchImpl(`http://127.0.0.1:${port}/api/state`, {
      signal: AbortSignal.timeout(3000),
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const body: unknown = await response.json();
    return isDashboardStatePayload(body) ? `http://127.0.0.1:${port}/` : undefined;
  } catch {
    return undefined;
  }
}

function openBrowser(url: string): void {
  const plat = platform();
  const [command, commandArgs] =
    plat === "win32"
      ? ["cmd", ["/c", "start", "", url]]
      : plat === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, commandArgs as string[], { detached: true, stdio: "ignore" });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // 打不开浏览器不是致命错误，终端里有地址
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  const overrides: Partial<DashboardConfig> = {};
  if (args.log) overrides.logPath = args.log;
  if (args.secret) overrides.secretPath = args.secret;
  if (args.port !== undefined) overrides.servePort = args.port;
  if (args.stepcodePort !== undefined) overrides.portOverride = args.stepcodePort;
  const config = loadConfig(overrides);

  if (args.command === "once" && args.dryRun) {
    const { secret } = readSecret(config.secretPath);
    const resolved = await resolvePort({
      logPath: config.logPath,
      cookie: createCookie(secret),
      ...(config.portOverride !== undefined ? { portOverride: config.portOverride } : {}),
    });
    process.stdout.write(
      `${JSON.stringify(
        {
          config: publicConfig(config),
          port: resolved.port ?? null,
          candidates: resolved.candidates,
          reason: resolved.reason ?? "ok",
          tried: resolved.tried,
        },
        null,
        2,
      )}\n`,
    );
    return;
  }

  if (args.command === "serve" && args.port === undefined) {
    const runningUrl = await findRunningDashboard(config.servePort);
    if (runningUrl) {
      process.stdout.write(`看板已在运行：${runningUrl}\n`);
      process.stdout.write(`已复用现有进程，不重复启动第二个写库实例（若刚更新代码，请先结束旧进程再启动）。\n`);
      if (config.openBrowser && !args.noOpen) openBrowser(runningUrl);
      return;
    }
  }

  const persist = args.command === "serve" || args.record;
  const store = new SnapshotStore(databasePath(), { readOnly: !persist });
  const service = new StepCodeService(config, store);

  if (args.command === "once") {
    try {
      const state = await service.refresh({ fresh: true, persist });
      if (args.json) {
        process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
      } else {
        printSummary(state);
      }
      if (state.connection.state !== "connected" || state.error) process.exitCode = 1;
    } finally {
      store.close();
    }
    return;
  }

  service.startAutoRefresh();
  const handle = await startServer(service, config, { port: config.servePort });
  process.stdout.write(`StepCode 额度看板：${handle.url}\n`);
  process.stdout.write(`日志：${config.logPath}\n`);
  process.stdout.write(`数据：${databasePath()}\n`);
  if (config.openBrowser && !args.noOpen) openBrowser(handle.url);

  let shuttingDown = false;
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    service.stopAutoRefresh();
    const forceTimer = setTimeout(() => process.exit(0), 8000);
    forceTimer.unref?.();
    void Promise.all([handle.close(), service.waitForIdle(5000)]).finally(() => {
      clearTimeout(forceTimer);
      store.close();
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function printSummary(state: Awaited<ReturnType<StepCodeService["refresh"]>>): void {
  const connection = state.connection;
  process.stdout.write(`连接：${connection.state}${connection.port ? ` · 端口 ${connection.port}` : ""}\n`);
  if (connection.message) process.stdout.write(`  ${connection.message}\n`);
  if (state.error) process.stdout.write(`错误：${state.error.message}\n`);
  const campaign = state.pools.find((pool) => pool.key === "campaign");
  if (state.grantsUpdatedAtMs !== undefined && campaign) {
    process.stdout.write(
      `活动额度：未过期剩余 ${campaign.remaining ?? 0} · 累计领取 ${campaign.grantedTotal ?? 0} · ` +
        `已用 ${campaign.grantedUsed ?? 0} · 过期未用 ${campaign.expiredResidual ?? 0}\n`,
    );
  } else {
    process.stdout.write("活动额度：尚未获取到有效数据（—）\n");
  }
  if (state.grants.length > 0) {
    process.stdout.write(`活动额度明细（前 8 笔）：\n`);
    for (const grant of state.grants.slice(0, 8)) {
      process.stdout.write(
        `  ${grant.name} · 剩余 ${grant.creditResidual} / ${grant.creditTotal}` +
          `${grant.expireAtMs ? ` · 到期 ${new Date(grant.expireAtMs).toLocaleDateString("zh-CN")}` : ""}` +
          `${grant.usableNow ? " · 当前可用" : ""}\n`,
      );
    }
  }
  if (state.campaignDaysLeft !== undefined) {
    process.stdout.write(
      `可用天数估算：约 ${state.campaignDaysLeft.toFixed(1)} 天（口径：${
        state.campaignDaysBasis === "campaign" ? "活动额度自身消耗" : "全部额度消耗"
      }）\n`,
    );
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(entry).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase();
  }
}

if (isDirectRun()) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
