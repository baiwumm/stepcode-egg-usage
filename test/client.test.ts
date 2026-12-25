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

test("20s 超时覆盖响应体读取：响应头先到但 body 挂起也会按超时中断", { timeout: 3_000 }, async () => {
  let streamCtrl!: ReadableStreamDefaultController<Uint8Array>;
  const client = new StepCodeClient({
    port: 1234,
    cookie: "c",
    timeoutMs: 50,
    fetchImpl: (async (_input: unknown, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamCtrl = controller;
          controller.enqueue(new TextEncoder().encode('{"grants":['));
        },
      });
      init?.signal?.addEventListener("abort", () => {
        try {
          streamCtrl.error(new DOMException("aborted", "AbortError"));
        } catch {
          // 已关闭
        }
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch,
  });
  const started = Date.now();
  await assert.rejects(() => client.getJson("grants"), /请求超时/u);
  assert.ok(Date.now() - started < 1_000);
});

test("流式读取超过 maxBytes 立即取消流，不先把超大响应读进内存", async () => {
  let cancelled = false;
  let pulls = 0;
  const client = new StepCodeClient({
    port: 1234,
    cookie: "c",
    maxBytes: 2_048,
    fetchImpl: (async () => {
      const chunk = new Uint8Array(1_024).fill(97);
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls > 50) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch,
  });
  await assert.rejects(() => client.getJson("grants"), /响应过大/u);
  assert.equal(cancelled, true);
  assert.ok(pulls < 10, `应在少量块后中止，实际 pull 了 ${pulls} 次`);
});

test("非 200 超大错误体被截断，仍抛带原始 HTTP 状态码的 StepCodeHttpError", async () => {
  const huge = "x".repeat(200_000);
  await assert.rejects(
    () => clientWith(() => new Response(huge, { status: 502 })).getJson("grants"),
    (error: unknown) => {
      assert.ok(error instanceof StepCodeHttpError);
      assert.equal(error.status, 502);
      assert.ok(error.message.length < 500);
      return true;
    },
  );
});
