/**
 * StepCode 本地服务客户端。
 *
 * 安全边界：只允许下表里的只读路径，只允许 GET，禁止重定向。
 * 这里的 cookie 是全权凭证（能调用写接口），所以白名单必须写死在这一层，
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

const ALLOWED = new Set<string>(Object.values(ENDPOINTS));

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
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: Response;
    try {
      response = await this.doFetch(url, {
        method: "GET",
        headers: {
          cookie: this.cookie,
          accept: "application/json",
          "cache-control": "no-cache",
        },
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if ((error as Error).name === "AbortError") throw new Error(`${path} 请求超时（${this.timeoutMs}ms）`);
      throw new Error(`${path} 请求失败：${(error as Error).message}`);
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 401) {
      await response.body?.cancel().catch(() => undefined);
      throw new StepCodeAuthError(path);
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      await response.body?.cancel().catch(() => undefined);
      throw new StepCodeHttpError(path, response.status, detail.slice(0, 200));
    }

    const text = await response.text();
    if (text.length > this.maxBytes) throw new Error(`${path} 响应过大（${text.length} 字节）`);
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error(`${path} 返回的不是合法 JSON`);
    }
  }
}
