import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLabels } from "../src/config.ts";

test("labels.json：文件不存在或格式不对时返回空表", () => {
  assert.deepEqual(loadLabels(join(tmpdir(), "scu-labels-missing", "labels.json")), {});
  const dir = mkdtempSync(join(tmpdir(), "scu-labels-"));
  writeFileSync(join(dir, "labels.json"), "not json", "utf8");
  assert.deepEqual(loadLabels(join(dir, "labels.json")), {});
  writeFileSync(join(dir, "labels.json"), JSON.stringify(["wrong"]), "utf8");
  assert.deepEqual(loadLabels(join(dir, "labels.json")), {});
});

test("labels.json：合法标注被读出，空文案与畸形字段被忽略", () => {
  const dir = mkdtempSync(join(tmpdir(), "scu-labels-"));
  const path = join(dir, "labels.json");
  writeFileSync(
    path,
    JSON.stringify({
      campaign: { state: { "6": "已结束", "": "空码", "7": "   " }, bogus: "not-an-object" },
      grant: { status: { "4": "已失效" } },
      broken: { state: "flat" },
    }),
    "utf8",
  );
  const labels = loadLabels(path);
  assert.equal(labels.campaign?.state?.["6"], "已结束");
  assert.equal(labels.campaign?.state?.[""], undefined);
  assert.equal(labels.campaign?.state?.["7"], undefined);
  assert.equal(labels.campaign?.bogus, undefined);
  assert.equal(labels.broken?.state, undefined);
  assert.equal(labels.grant?.status?.["4"], "已失效");
});
