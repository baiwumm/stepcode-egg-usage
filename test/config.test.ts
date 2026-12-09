import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILT_IN_LABELS, loadLabels, mergeLabels } from "../src/config.ts";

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

test("内置文案来自 StepCode 界面 bundle 的状态机，操作者标注优先", () => {
  // 出处核对：HO={claimable:1,soldOutWait:2,claimed:3,notVerified:4}
  assert.equal(BUILT_IN_LABELS.campaign?.state?.["1"], "可领取");
  assert.equal(BUILT_IN_LABELS.campaign?.state?.["2"], "本批已领完");
  assert.equal(BUILT_IN_LABELS.campaign?.state?.["3"], "已领取");
  assert.equal(BUILT_IN_LABELS.campaign?.state?.["4"], "待实名认证");
  assert.equal(BUILT_IN_LABELS.campaign?.waitReason?.["2"], "本批尚未开抢");
  assert.equal(BUILT_IN_LABELS.grant?.status?.["2"], "发放完成");
  // 未收录的码保持 undefined：界面原样展示数字
  assert.equal(BUILT_IN_LABELS.campaign?.state?.["6"], undefined);
  assert.equal(BUILT_IN_LABELS.grant?.status?.["4"], undefined);

  const merged = mergeLabels(BUILT_IN_LABELS, { campaign: { state: { "1": "开抢了", "6": "已结束" } } });
  // 操作者覆盖内置
  assert.equal(merged.campaign?.state?.["1"], "开抢了");
  // 操作者补充新码
  assert.equal(merged.campaign?.state?.["6"], "已结束");
  // 未触碰的保留
  assert.equal(merged.campaign?.state?.["3"], "已领取");
  assert.equal(merged.grant?.status?.["2"], "发放完成");
});
