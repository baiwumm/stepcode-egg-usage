#!/usr/bin/env node
import { spawn } from "node:child_process";
import { platform } from "node:os";
import { databasePath, loadConfig, publicConfig, type DashboardConfig } from "./config.ts";
import { SnapshotStore } from "./store.ts";
import { StepCodeService } from "./service.ts";
import { startServer } from "./server.ts";
import { createCookie, readSecret } from "./stepcode/secret.ts";
import { resolvePort } from "./stepcode/ports.ts";

interface Args {
  command: "serve" | "once";
  json: boolean;
  dryRun: boolean;
  noOpen: boolean;
  port?: number;
  log?: string;
  secret?: string;
}

const HELP = `stepcode-egg-usage —— StepCode 活动额度看板（只读）

用法：
  node src/cli.ts                 启动看板并在浏览器打开（默认命令）
  node src/cli.ts once [--json]   取一次数据打印到终端，不起服务
  node src/cli.ts once --dry-run  只做配置与端口检查，不请求额度接口

选项：
  --port <n>      看板自身端口（默认 4780，被占用自动 +1）
  --no-open       启动后不自动打开浏览器
  --log <path>    覆盖 StepCode 日志路径
  --secret <path> 覆盖认证密钥路径
  --json          与 once 一起用，输出完整状态 JSON
  -h, --help      显示帮助

安全：认证密钥只在本机进程内使用，不落盘、不进日志、不传给浏览器。
`;

function parseArgs(argv: string[]): Args {
  const args: Args = { command: "serve", json: false, dryRun: false, noOpen: false };
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (item === "--json") args.json = true;
    else if (item === "--dry-run") args.dryRun = true;
    else if (item === "--no-open") args.noOpen = true;
    else if (item === "--port") args.port = Number(argv[++index]);
    else if (item === "--log") args.log = argv[++index];
    else if (item === "--secret") args.secret = argv[++index];
    else if (item === "-h" || item === "--help") {
      process.stdout.write(HELP);
      process.exit(0);
    } else if (!item.startsWith("-")) rest.push(item);
  }
  if (rest[0] === "once") args.command = "once";
  return args;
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
    child.unref();
  } catch {
    // 打不开浏览器不是致命错误，终端里有地址
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const overrides: Partial<DashboardConfig> = {};
  if (args.log) overrides.logPath = args.log;
  if (args.secret) overrides.secretPath = args.secret;
  if (args.port) overrides.servePort = args.port;
  const config = loadConfig(overrides);

  if (args.command === "once" && args.dryRun) {
    const { secret } = readSecret(config.secretPath);
    const resolved = await resolvePort({ logPath: config.logPath, cookie: createCookie(secret) });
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

  const store = new SnapshotStore(databasePath());
  const service = new StepCodeService(config, store);

  if (args.command === "once") {
    const state = await service.refresh({ fresh: true });
    store.close();
    if (args.json) {
      process.stdout.write(`${JSON.stringify(state, null, 2)}\n`);
      return;
    }
    printSummary(state);
    return;
  }

  service.startAutoRefresh();
  const handle = await startServer(service, config, { port: config.servePort });
  process.stdout.write(`StepCode 额度看板：${handle.url}\n`);
  process.stdout.write(`日志：${config.logPath}\n`);
  process.stdout.write(`数据：${databasePath()}\n`);
  if (config.openBrowser && !args.noOpen) openBrowser(handle.url);

  const shutdown = (): void => {
    service.stopAutoRefresh();
    void handle.close().finally(() => {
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
  for (const pool of state.pools) {
    process.stdout.write(
      `  ${pool.label}：剩余 ${pool.remaining ?? "—"} / 总额 ${pool.total ?? "—"}` +
        `${pool.remainingPercent !== undefined ? `（${pool.remainingPercent.toFixed(1)}%）` : ""}\n`,
    );
  }
  if (state.grants.length > 0) {
    process.stdout.write(`活动额度 ${state.grants.length} 笔：\n`);
    for (const grant of state.grants.slice(0, 8)) {
      process.stdout.write(
        `  ${grant.name} · 剩余 ${grant.creditResidual} / ${grant.creditTotal}` +
          `${grant.expireAtMs ? ` · 到期 ${new Date(grant.expireAtMs).toLocaleDateString("zh-CN")}` : ""}` +
          `${grant.usableNow ? " · 可用" : ""}\n`,
      );
    }
  }
  if (state.daily.length > 0) {
    const today = state.daily[state.daily.length - 1];
    process.stdout.write(`今日消耗 ${today?.credit ?? 0} · 近 7 日均 ${state.burn.avg7.toFixed(1)}\n`);
  }
}

await main();
