## 变更说明

<!-- 一句话说明「为什么改」，以及改前改后的行为差异 -->

Closes #

## 涉及范围

- [ ] 看板前端（`public/`）
- [ ] 聚合与口径（`src/aggregate.ts`）
- [ ] 快照库（`src/store.ts`）
- [ ] 刷新编排与状态（`src/service.ts`）
- [ ] 上游客户端与解析（`src/client.ts`、`src/stepcode/`）
- [ ] CLI（`src/cli.ts`）
- [ ] 仅仓库级（`.github/`、`README.md`、`AGENTS.md`）

## 一致性与真源检查

- [ ] 未引入第三方依赖或构建步骤（前端仍是原生 JS + 手写 SVG/CSS）
- [ ] 未修改 `test/fixtures/real-*.json`（真实响应样本是真源）
- [ ] 上游状态码未凭空翻译；新增文案有出处（StepCode bundle 或 labels.json），或已注明「待确认」
- [ ] `web-auth-secret` 未进日志、`/api/state`、错误信息或本 PR 的任何 diff
- [ ] 行为、口径、参数变化已回写 `README.md`；影响 `AGENTS.md` 约定的句子也已同步
- [ ] 提交信息符合 Conventional Commits；AI 参与的提交带 trailer 块

## 验证结果

<!-- 填实际跑过的命令与结果；未跑的项写明原因 -->

- `npm test`：
- `npm run check`（含 dry-run，需要本机 StepCode；CI 环境可跳过并说明）：
- 改过 `public/` 时：语法检查 + 浏览器实测：

## 截图 / 录屏

<!-- UI 变更必填；无视觉变化可删除本节 -->
