import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parsePortCandidates, probePort, resolvePort } from "../src/stepcode/ports.ts";

const fixture = (name: string): string => join(import.meta.dirname, "fixtures", name);
const logText = readFileSync(fixture("web-server.log"), "utf8");

test("端口候选按时间逆序去重", () => {
  const candidates = parsePortCandidates(logText);
  assert.deepEqual(
    candidates.map((entry) => entry.port),
    [8089, 2754, 14842],
  );
});

test("同一个端口重复启动只保留一次（保持最新位置）", () => {
  const text = [
    "--- a starting x on http://127.0.0.1:5000 ---",
    "--- b starting x on http://127.0.0.1:6000 ---",
    "--- c starting x on http://127.0.0.1:5000 ---",
  ].join("\n");
  assert.deepEqual(
    parsePortCandidates(text).map((entry) => entry.port),
    [5000, 6000],
  );
});

test("忽略非回环地址与畸形端口", () => {
  const text = [
    "starting x on http://192.168.1.5:9999",
    "starting x on http://127.0.0.1:99999",
    "starting x on http://127.0.0.1:70000",
    "starting x on http://127.0.0.1:4100 (node: ...)",
  ].join("\n");
  assert.deepEqual(
    parsePortCandidates(text).map((entry) => entry.port),
    [4100],
  );
});

function fakeFetch(status: number): typeof fetch {
  return (async () => {
    return new Response("{}", { status });
  }) as unknown as typeof fetch;
}

test("探活：401 视为密钥不对，404 视为命中", async () => {
  assert.equal(await probePort(1234, { cookie: "c", fetchImpl: fakeFetch(401) }), "unauthorized");
  assert.equal(await probePort(1234, { cookie: "c", fetchImpl: fakeFetch(404) }), "ok");
  assert.equal(await probePort(1234, { cookie: "c", fetchImpl: fakeFetch(500) }), "closed");
});

test("探活：连接被拒视为 closed", async () => {
  const failing = (async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof fetch;
  assert.equal(await probePort(1234, { cookie: "c", fetchImpl: failing }), "closed");
});

test("resolvePort 跳过已退出的旧端口，命中当前实例", async () => {
  const calls: number[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const port = Number(String(input).match(/:(\d+)\//u)?.[1]);
    calls.push(port);
    // 8089 是日志里最新的那条，但服务已经退出；2754 才是还在跑的实例
    return new Response("{}", { status: port === 2754 ? 404 : 401 });
  }) as unknown as typeof fetch;

  const resolved = await resolvePort({
    logPath: fixture("web-server.log"),
    cookie: "cookie",
    fetchImpl,
  });

  assert.equal(resolved.port, 2754);
  assert.deepEqual(calls, [8089, 2754]);
  assert.equal(resolved.reason, undefined);
});

test("resolvePort：全部 401 时报告 unauthorized", async () => {
  const resolved = await resolvePort({
    logPath: fixture("web-server.log"),
    cookie: "cookie",
    fetchImpl: fakeFetch(401),
  });
  assert.equal(resolved.port, undefined);
  assert.equal(resolved.reason, "unauthorized");
});

test("resolvePort：端口覆盖排在最前", async () => {
  const calls: number[] = [];
  const fetchImpl = (async (input: string | URL) => {
    calls.push(Number(String(input).match(/:(\d+)\//u)?.[1]));
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const resolved = await resolvePort({
    logPath: fixture("web-server.log"),
    cookie: "cookie",
    portOverride: 1234,
    fetchImpl,
  });
  assert.equal(resolved.port, 1234);
  assert.equal(calls[0], 1234);
});

test("resolvePort：日志不存在时给出 no-log", async () => {
  const resolved = await resolvePort({ logPath: join(import.meta.dirname, "fixtures", "missing.log"), cookie: "c" });
  assert.equal(resolved.reason, "no-log");
});

test("探活：未知路径返回 200（如 SPA fallback）不判为 StepCode 命中，只有 404 才算 ok", async () => {
  assert.equal(await probePort(1234, { cookie: "c", fetchImpl: fakeFetch(200) }), "closed");
  assert.equal(await probePort(1234, { cookie: "c", fetchImpl: fakeFetch(204) }), "closed");
  assert.equal(await probePort(1234, { cookie: "c", fetchImpl: fakeFetch(404) }), "ok");
});

test("resolvePort：preferredPort 排在日志候选之前，但显式 portOverride 仍最优先", async () => {
  const calls: number[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const port = Number(String(input).match(/:(\d+)\//u)?.[1]);
    calls.push(port);
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  const resolved = await resolvePort({
    logPath: fixture("web-server.log"),
    cookie: "cookie",
    portOverride: 9001,
    preferredPort: 9002,
    fetchImpl,
  });
  assert.equal(resolved.port, 9001);
  assert.deepEqual(resolved.candidates.slice(0, 4), [9001, 9002, 8089, 2754]);
  assert.deepEqual(calls, [9001]);
});
