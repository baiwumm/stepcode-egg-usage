import { homedir, platform } from "node:os";
import { join } from "node:path";

export type Env = Record<string, string | undefined>;

/**
 * StepCode 用户目录（Electron app.getPath("userData")）。
 * Windows: %APPDATA%\StepCode，macOS: ~/Library/Application Support/StepCode
 */
export function stepcodeUserDataDir(env: Env = process.env, plat: string = platform()): string {
  if (plat === "win32") {
    const appData = env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming");
    return join(appData, "StepCode");
  }
  if (plat === "darwin") return join(homedir(), "Library", "Application Support", "StepCode");
  return join(env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config"), "StepCode");
}

/**
 * 本地 web 服务日志的候选路径，按优先级排列。
 * Electron 的 app.getPath("logs")：Windows 落在 userData/logs，macOS 落在 ~/Library/Logs/<name>。
 */
export function stepcodeLogCandidates(env: Env = process.env, plat: string = platform()): string[] {
  const candidates = [join(stepcodeUserDataDir(env, plat), "logs", "web-server.log")];
  if (plat === "darwin") candidates.push(join(homedir(), "Library", "Logs", "StepCode", "web-server.log"));
  // Linux 兜底：Electron 默认把 logs 放在 XDG_STATE_HOME 或 ~/.config/<name>/logs
  candidates.push(join(env.XDG_STATE_HOME?.trim() || join(homedir(), ".config"), "StepCode", "logs", "web-server.log"));
  return [...new Set(candidates)];
}

/**
 * StepCode 配置根目录。服务端解析顺序：STEP_CODING_AGENT_DIR > join(home, STEPCODE_CONFIG_DIR ?? ".stepcode")
 */
export function stepcodeConfigDir(env: Env = process.env): string {
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
  return join(home, env.STEPCODE_CONFIG_DIR?.trim() || ".stepcode");
}

/** 认证密钥路径。服务端：STEPCODE_WEB_AUTH_SECRET > join(configRoot, "web-auth-secret") */
export function stepcodeSecretPath(env: Env = process.env): string {
  const override = env.STEPCODE_WEB_AUTH_SECRET?.trim();
  if (override) return override;
  const agentDir = env.STEP_CODING_AGENT_DIR?.trim();
  if (agentDir) return join(agentDir, "web-auth-secret");
  return join(stepcodeConfigDir(env), "web-auth-secret");
}

/** 看板自己的配置/数据目录（不存任何密钥）。 */
export function dashboardDataDir(env: Env = process.env, plat: string = platform()): string {
  const root =
    plat === "win32"
      ? env.APPDATA?.trim() || join(homedir(), "AppData", "Roaming")
      : plat === "darwin"
        ? join(homedir(), "Library", "Application Support")
        : env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(root, "StepCodeUsageDashboard");
}
