import { test } from "node:test";
import assert from "node:assert/strict";
import { ENDPOINTS, StepCodeClient, StepCodeAuthError, StepCodeHttpError } from "../src/client.ts";

function clientWith(handler: (url: URL) => Response | Promise<Response>): StepCodeClient {
  return new StepCodeClient({
    port: 1234,
    cookie: "stepcode_web=abc.def",
    fetchImpl: (async (input: RequestInfo | URL) => handler(new URL(String(input)))) as unknown as typeof fetch,
  });
}

test("只允许白名单里的只读路径", async () => {
  const client = clientWith(() => new Response("{}", { status: 200 }));
  await assert.rejects(() => client.getJson("/api/v1/account/plan" as never), /白名单/u);
});

test("请求带 cookie，且不带 Origin / Sec-Fetch-Site", async () => {
  let seen: Headers | undefined;
  const client = new StepCodeClient({
    port: 1234,
    cookie: "stepcode_web=abc.def",
    fetchImpl: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      seen = new Headers(init?.headers);
      return new Response(JSON.stringify({ status: "ready" }), { status: 200 });
    }) as unknown as typeof fetch,
  });
  const result = await client.getJson("planUsage", { fresh: "1" });
  assert.deepEqual(result, { status: "ready" });
  assert.equal(seen?.get("cookie"), "stepcode_web=abc.def");
  assert.equal(seen?.get("origin"), null);
  assert.equal(seen?.get("sec-fetch-site"), null);
});

test("GET 请求带上 query", async () => {
  let url = "";
  const client = clientWith((incoming) => {
    url = incoming.toString();
    return new Response("{}", { status: 200 });
  });
  await client.getJson("planUsage", { fresh: "1" });
  assert.equal(url, "http://127.0.0.1:1234/api/v1/account/plan/usage?fresh=1");
  assert.ok(ENDPOINTS.grants.endsWith("/credit-campaigns/grants"));
});

test("401 映射为 StepCodeAuthError，其它状态为 StepCodeHttpError", async () => {
  await assert.rejects(
    () => clientWith(() => new Response("nope", { status: 401 })).getJson("grants"),
    StepCodeAuthError,
  );
  await assert.rejects(
    () => clientWith(() => new Response("boom", { status: 502 })).getJson("grants"),
    (error: unknown) => error instanceof StepCodeHttpError && error.status === 502,
  );
});

test("非 JSON 响应给出明确错误", async () => {
  await assert.rejects(() => clientWith(() => new Response("<html>", { status: 200 })).getJson("grants"), /不是合法 JSON/u);
});
