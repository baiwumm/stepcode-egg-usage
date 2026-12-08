import { openSync, readSync, closeSync, statSync } from "node:fs";

export interface PortCandidate {
  port: number;
  /** 该行在日志里的序号（越大越新），仅用于排序与调试展示 */
  line: number;
}

const START_LINE = /starting\b[^\n]{0,400}?on http:\/\/127\.0\.0\.1:(\d{2,5})\b/gu;
const LOCAL_LINE = /Local:\s+http:\/\/127\.0\.0\.1:(\d{2,5})\//gu;

/**
 * 从日志里抽出所有曾经监听过的端口，最新优先。
 *
 * 不能只取最后一条 "starting"：应用每次重启都会新增一条，而旧实例可能已经退出。
 * 调用方必须逐个探活，第一个鉴权通过的才是当前实例。
 */
export function parsePortCandidates(logText: string): PortCandidate[] {
  const found: Array<{ port: number; line: number }> = [];
  const lines = logText.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    for (const pattern of [START_LINE, LOCAL_LINE]) {
      pattern.lastIndex = 0;
      let match = pattern.exec(line);
      while (match) {
        const port = Number(match[1]);
        if (Number.isInteger(port) && port > 0 && port < 65536) found.push({ port, line: index });
        match = pattern.exec(line);
      }
    }
  }
  const seen = new Set<number>();
  const ordered: PortCandidate[] = [];
  for (let index = found.length - 1; index >= 0; index -= 1) {
    const entry = found[index]!;
    if (seen.has(entry.port)) continue;
    seen.add(entry.port);
    ordered.push(entry);
  }
  return ordered;
}

/** 只读日志尾部，避免日志长期增长后每次全量正则。 */
export function readLogTail(logPath: string, maxBytes = 512 * 1024): string {
  const stat = statSync(logPath);
  const size = stat.size;
  if (size <= 0) return "";
  const length = Math.min(size, maxBytes);
  const start = size - length;
  const buffer = Buffer.alloc(length);
  const fd = openSync(logPath, "r");
  try {
    readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  let text = buffer.toString("utf8");
  // 尾部截断可能切在一个多字节字符或半行上，丢掉第一行残片
  if (start > 0) {
    const newline = text.indexOf("\n");
    text = newline >= 0 ? text.slice(newline + 1) : "";
  }
  return text;
}

export type ProbeResult = "ok" | "unauthorized" | "closed";

export interface ProbeOptions {
  cookie: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export const PROBE_PATH = "/api/v1/__stepcode_usage_dashboard_probe";

/**
 * 零成本探活：服务端在路由分发之前就校验 cookie，所以未授权永远是 401，
 * 授权通过后未知路径返回 404。既不动上游额度接口，也不产生计费调用。
 */
export async function probePort(port: number, options: ProbeOptions): Promise<ProbeResult> {
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 2500);
  try {
    const response = await doFetch(`http://127.0.0.1:${port}${PROBE_PATH}`, {
      method: "GET",
      headers: { cookie: options.cookie, accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    // 读完并丢弃 body，避免连接悬挂
    await response.arrayBuffer().catch(() => undefined);
    if (response.status === 401 || response.status === 403) return "unauthorized";
    if (response.status === 404 || response.status === 200 || response.status === 204) return "ok";
    return "closed";
  } catch {
    return "closed";
  } finally {
    clearTimeout(timer);
  }
}

export interface ResolvePortInput {
  logPath: string;
  cookie: string;
  portOverride?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface ResolvePortResult {
  port?: number;
  candidates: number[];
  tried: Array<{ port: number; result: ProbeResult }>;
  reason?: "no-log" | "no-candidates" | "unauthorized" | "not-running";
  logPath: string;
}

/** 逆序探活候选端口，返回第一个认证通过的实例。 */
export async function resolvePort(input: ResolvePortInput): Promise<ResolvePortResult> {
  let logText = "";
  try {
    logText = readLogTail(input.logPath);
  } catch {
    return { candidates: [], tried: [], reason: "no-log", logPath: input.logPath };
  }

  const fromLog = parsePortCandidates(logText).map((entry) => entry.port);
  const ordered = input.portOverride ? [input.portOverride, ...fromLog.filter((p) => p !== input.portOverride)] : fromLog;
  const candidates = ordered.slice(0, 12);
  if (candidates.length === 0) return { candidates, tried: [], reason: "no-candidates", logPath: input.logPath };

  const tried: Array<{ port: number; result: ProbeResult }> = [];
  for (const port of candidates) {
    const result = await probePort(port, { cookie: input.cookie, timeoutMs: input.timeoutMs, fetchImpl: input.fetchImpl });
    tried.push({ port, result });
    if (result === "ok") return { port, candidates, tried, logPath: input.logPath };
  }

  const reason = tried.some((entry) => entry.result === "unauthorized") ? "unauthorized" : "not-running";
  return { candidates, tried, reason, logPath: input.logPath };
}
