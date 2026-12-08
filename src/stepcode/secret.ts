import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";

export const COOKIE_NAME = "stepcode_web";

export class SecretError extends Error {
  path: string;
  constructor(path: string, message: string) {
    super(message);
    this.name = "SecretError";
    this.path = path;
  }
}

/**
 * 读取 web-auth-secret。文件内容是 base64url 编码的 32 字节随机值。
 * 只在这里出现明文 secret，永不写日志、不进返回值里的对外字段。
 */
export function readSecret(secretPath: string): { secret: Buffer; raw: string } {
  let raw: string;
  try {
    raw = readFileSync(secretPath, "utf8").trim();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new SecretError(secretPath, `找不到 StepCode 认证密钥：${secretPath}`);
    }
    if (code === "EACCES" || code === "EPERM") {
      throw new SecretError(secretPath, `没有权限读取 StepCode 认证密钥：${secretPath}`);
    }
    throw new SecretError(secretPath, `读取 StepCode 认证密钥失败：${(error as Error).message}`);
  }
  if (!raw) throw new SecretError(secretPath, `StepCode 认证密钥文件为空：${secretPath}`);
  if (!/^[A-Za-z0-9_-]+={0,2}$/u.test(raw)) {
    throw new SecretError(secretPath, `StepCode 认证密钥格式异常（应为 base64url）：${secretPath}`);
  }
  const secret = Buffer.from(raw, "base64url");
  if (secret.length < 16) {
    throw new SecretError(secretPath, `StepCode 认证密钥长度异常（${secret.length} 字节）：${secretPath}`);
  }
  return { secret, raw };
}

/** payload.signature，signature = HMAC-SHA256(secret, payload) 的 base64url。 */
export function signCookieValue(secret: Buffer, payload: string): string {
  const signature = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function createCookie(secret: Buffer): string {
  return `${COOKIE_NAME}=${signCookieValue(secret, randomBytes(16).toString("hex"))}`;
}

/** 校验用（仅测试使用，运行时不回环校验）。 */
export function verifyCookieValue(secret: Buffer, cookieValue: string): boolean {
  const [payload, signature] = cookieValue.split(".");
  if (!payload || !signature) return false;
  const expected = createHmac("sha256", secret).update(payload).digest("base64url");
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
