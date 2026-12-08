import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AmountParseError,
  formatCompact,
  formatCredits,
  parseAmount,
  parseEpochMs,
  parseOptionalAmount,
  percent,
} from "../src/stepcode/amounts.ts";

test("整数、小数、字符串金额都能解析", () => {
  assert.equal(parseAmount(1234), 1234);
  assert.equal(parseAmount("1234"), 1234);
  assert.equal(parseAmount("1234.5"), 1234.5);
  assert.equal(parseAmount(" 42 "), 42);
  assert.equal(parseAmount(10n), 10);
});

test("非法金额抛 AmountParseError 并带字段路径", () => {
  for (const bad of ["", "abc", "1,234", "1e5", "NaN", true, {}, [], Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => parseAmount(bad, "grants[0].creditTotal"),
      (error: unknown) => error instanceof AmountParseError && error.field === "grants[0].creditTotal",
    );
  }
});

test("可选金额对空值返回 undefined", () => {
  assert.equal(parseOptionalAmount(undefined), undefined);
  assert.equal(parseOptionalAmount(null), undefined);
  assert.equal(parseOptionalAmount(""), undefined);
  assert.equal(parseOptionalAmount("0"), 0);
});

test("时间戳按数量级识别秒与毫秒", () => {
  assert.equal(parseEpochMs(1765180800), 1765180800000);
  assert.equal(parseEpochMs("1765180800"), 1765180800000);
  assert.equal(parseEpochMs(1765180800000), 1765180800000);
  assert.equal(parseEpochMs(0), undefined);
  assert.equal(parseEpochMs(null), undefined);
  assert.equal(parseEpochMs("abc"), undefined);
});

test("展示格式化", () => {
  assert.equal(formatCredits(1234567.5), "1,234,567.5");
  assert.equal(formatCredits(undefined), "—");
  assert.equal(formatCompact(12_345_678), "1234.57 万");
  assert.equal(formatCompact(1234), "1,234");
  assert.equal(percent(50, 200), 25);
  assert.equal(percent(2, 0), 0);
});
