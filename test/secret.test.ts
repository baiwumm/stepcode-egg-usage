import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { COOKIE_NAME, createCookie, readSecret, SecretError, signCookieValue, verifyCookieValue } from "../src/stepcode/secret.ts";

function tempSecret(t: TestContext, content: string | Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), "scu-secret-"));
  const path = join(dir, "web-auth-secret");
  writeFileSync(path, content);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path;
}

test("读取 base64url 的 32 字节密钥", (t) => {
  const secretBytes = randomBytes(32);
  const path = tempSecret(t, secretBytes.toString("base64url"));
  const { secret, raw } = readSecret(path);
  assert.equal(secret.length, 32);
  assert.deepEqual(secret, secretBytes);
  assert.equal(raw.length, secretBytes.toString("base64url").length);
});

test("Cookie 格式为 payload.signature，签名可用密钥验证", () => {
  const secret = randomBytes(32);
  const cookie = createCookie(secret);
  assert.ok(cookie.startsWith(`${COOKIE_NAME}=`));
  const value = cookie.slice(COOKIE_NAME.length + 1);
  const [payload, signature] = value.split(".");
  assert.match(payload!, /^[0-9a-f]{32}$/u);
  assert.equal(signature, signCookieValue(secret, payload!).split(".")[1]);
  assert.equal(verifyCookieValue(secret, value), true);
});

test("被篡改的签名验证失败", () => {
  const secret = randomBytes(32);
  const value = signCookieValue(secret, "deadbeef");
  assert.equal(verifyCookieValue(secret, value), true);
  assert.equal(verifyCookieValue(secret, `${value.slice(0, -1)}a`), false);
  assert.equal(verifyCookieValue(randomBytes(32), value), false);
});

test("密钥文件缺失给出路径", () => {
  try {
    readSecret(join(tmpdir(), "scu-not-exists", "web-auth-secret"));
    assert.fail("应当抛错");
  } catch (error) {
    assert.ok(error instanceof SecretError);
    assert.match((error as SecretError).message, /找不到 StepCode 认证密钥/u);
  }
});

test("密钥内容格式异常或过短时拒绝", (t) => {
  assert.throws(() => readSecret(tempSecret(t, "not-base64url!!!")), SecretError);
  assert.throws(() => readSecret(tempSecret(t, randomBytes(8).toString("base64url"))), SecretError);
  assert.throws(() => readSecret(tempSecret(t, "   ")), SecretError);
});
