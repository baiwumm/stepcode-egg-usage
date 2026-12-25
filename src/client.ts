/**
 * StepCode 本地服务客户端。
 *
 * 安全边界：业务读取只允许下表里的只读路径，只允许 GET，禁止重定向。
 * 探活也收口在本模块（固定 PROBE_PATH，同样只允许 GET、禁止重定向）。
 * 这里的 cookie 是全权凭证（能调用写接口），所以路径必须写死在这一层，
 * 任何调用方都拿不到「随便发一个请求」的能力。
 */

export const ENDPOINTS = {
  planUsage: "/api/v1/account/plan/usage",
  plan: "/api/v1/account/plan",
  balance: "/api/v1/account/balance",
  grants: "/api/v1/credit-campaigns/grants",
  campaigns: "/api/v1/credit-campaigns",
} as const;

export type EndpointName = keyof typeof ENDPOINTS;

export const PROBE_PATH = "/api/v1/__stepcode_usage_dashboard_probe";

const ALLOWED = new Set<string>(Object.values(ENDPOINTS));
const ERROR_DETAIL_MAX_BYTES = 64 * 1024;

export class StepCodeHttpError extends Error {
  status: number;
  endpoint: string;
  constructor(endpoint: string, status: number, detail: string) {
    super(`${endpoint} 返回 HTTP ${status}${detail ? `（${detail}）` : ""}`);
    this.name = "StepCodeHttpError";
    this.status = status;
    this.endpoint = endpoint;
  }
}

export class StepCodeAuthError extends Error {
  constructor(endpoint: string) {
    super(`${endpoint} 返回 401：认证 Cookie 无效，StepCode 可能已重启并重新生成密钥`);
    this.name = "StepCodeAuthError";
  }
}

class ResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResponseTooLargeError";
  }
}

/**
 * 在超时信号仍然存活期间流式读取响应体，逐块累计字节数：
 * - throwOnLimit=true：超过 maxBytes 立即取消流并抛错，绝不先把超大响应全读进内存；
 * - throwOnLimit=false：读满 maxBytes 预览量即截断取消（用于非 200 的错误摘要）。
 */
async function readStreamText(response: Response, maxBytes: number, path: string, throwOnLimit: boolean): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        if (throwOnLimit) throw new ResponseTooLargeError(`${path} 响应过大（超过 ${maxBytes} 字节上限）`);
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const merged = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

export interface ClientOptions {
  port: number;
  cookie: string;
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}

export class StepCodeClient {
  private readonly port: number;
  private readonly cookie: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly doFetch: typeof fetch;

  constructor(options: ClientOptions) {
    this.port = options.port;
    this.cookie = options.cookie;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.maxBytes = options.maxBytes ?? 8 * 1024 * 1024;
    this.doFetch = options.fetchImpl ?? fetch;
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async getJson(name: EndpointName, query?: Record<string, string | undefined>): Promise<unknown> {
    const path = ENDPOINTS[name];
    if (!ALLOWED.has(path)) throw new Error(`非白名单路径：${path}`);

    const url = new URL(path, this.baseUrl);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }

    const controller = new AbortController();
    // 计时器覆盖「发请求 + 读响应体」全过程，直到 finally 才清除
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.doFetch(url, {
        method: "GET",
        headers: {
          cookie: this.cookie,
          accept: "application/json",
          "cache-control": "no-cache",
        },
        redirect: "error",
        signal: controller.signal,
      });

      if (response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        throw new StepCodeAuthError(path);
      }
      if (!response.ok) {
        const detail = await readStreamText(response, Math.min(this.maxBytes, ERROR_DETAIL_MAX_BYTES), path, false).catch(
          () => "",
        );
        throw new StepCodeHttpError(path, response.status, detail.slice(0, 200));
      }

      const text = await readStreamText(response, this.maxBytes, path, true);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new Error(`${path} 返回的不是合法 JSON`);
      }
    } catch (error) {
      if (error instanceof StepCodeAuthError || error instanceof StepCodeHttpError) throw error;
      if (controller.signal.aborted || (error as { name?: string })?.name === "AbortError") {
        throw new Error(`${path} 请求超时（${this.timeoutMs}ms）`);
      }
      if (error instanceof ResponseTooLargeError) throw new Error(error.message);
      const message = error instanceof Error ? error.message : String(error);
      if (message.startsWith(`${path} `)) throw error;
      throw new Error(`${path} 请求失败：${message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

export type ProbeOutcome = "ok" | "unauthorized" | "closed";

/**
 * 探活固定请求：服务端在路由分发前校验 cookie，授权通过后未知路径恒 404。
 * 只有 404 证明「这是 StepCode 且认证通过」；200 可能是 SPA fallback 或其它服务，不能判为命中。
 * body 直接 cancel，不下载内容，避免异常服务用超大响应拖住探活。
 */
export async function probeStepCodePort(
  port: number,
  cookie: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<ProbeOutcome> {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2500;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await doFetch(`http://127.0.0.1:${port}${PROBE_PATH}`, {
      method: "GET",
      headers: { cookie, accept: "application/json" },
      redirect: "error",
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status === 401 || response.status === 403) return "unauthorized";
    if (response.status === 404) return "ok";
    return "closed";
  } catch {
    return "closed";
  } finally {
    clearTimeout(timer);
  }
}
