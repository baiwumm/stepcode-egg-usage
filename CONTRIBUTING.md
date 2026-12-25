# 贡献指南

感谢愿意花时间改进这个看板。提 PR 前请先读这一页，以及 [`AGENTS.md`](./AGENTS.md) 里的项目约定。

## 环境要求

- Node.js >= 22.18（`package.json` 的 `engines` 字段有声明）：测试依赖 `node --test` 直接执行 `.ts`，需要 Node 原生类型剥离，另用了 `node:sqlite`
- 无第三方依赖、无构建步骤——不要引入 npm 包或打包器

## 本地启动

```bash
node src/cli.ts          # 起看板（需要本机装有 StepCode 且已登录；已在运行则复用现有实例）
node src/cli.ts once     # 取一次数据打印（默认只读不落库，加 --record 才写快照）
npm test                 # 单元测试，不依赖 StepCode，fixtures + 前端纯展示映射驱动
```

没有 StepCode 的环境只跑 `npm test` 即可；`npm run check` 里的 `once --dry-run` 需要本机日志与密钥（但不写库）。

## 提交前必须通过

```bash
npm test        # 或跑全量门禁 npm run check（含 dry-run，需要本机 StepCode）
```

改过 `public/` 下的文件除了做语法检查，还要给纯展示映射补单测，并在浏览器里看一眼桌面与窄屏：

```bash
for f in public/*.js; do node --check "$f"; done
```

前端测试约定：口径卡、状态映射、格式化与抽样等纯函数挂在 `public/format.js`（`Fmt`）与 `public/app.js`（`SCUView`）上，
通过 Node 原生 `node --test` 直接断言（见 `test/aggregate.test.ts` 前端测试段），不引入 jsdom 或打包器。CI 在 Windows 和 Ubuntu、Node 22.18.0 与 24 上跑。

## 提交信息

使用 Conventional Commits（`feat` / `fix` / `docs` / `style` / `refactor` / `test` / `chore` / `perf`）。

会话中有 AI 参与时，按 `ai-commit-trailer` skill 追加 trailer 块，要点见 `AGENTS.md` 的「提交规范」一节。

## 代码约定（摘要）

完整清单见 `AGENTS.md`，最常踩的几条：

- **零依赖、零构建**：前端只用浏览器原生能力（原生 JS + 手写 SVG + 手写 CSS），不引 npm 包
- **密钥边界**：`web-auth-secret` 只在 `src/stepcode/secret.ts` 出现一次，永不进日志、`/api/state`、错误信息或任何提交
- **只读白名单**：新增上游端点必须先在 issue 里说明用途，再改 `src/client.ts` 的写死白名单
- **不猜语义**：上游状态码没有可靠出处就不翻译，已核实文案见 `src/config.ts` 的 `BUILT_IN_LABELS`
- **fixtures 是真源**：`test/fixtures/real-*.json` 是真实响应样本，禁止为了让测试通过而修改
- **文档同步**：行为、口径、参数变了就回写 `README.md` 与 `AGENTS.md`
- **换行规范**：`.gitattributes` 已强制所有文本文件以 LF 入库和检出（字体与图片按 `binary` 处理），编辑器请保存为 LF，避免 CRLF 转换噪音

## 报告问题

- 可复现的缺陷 → [Bug report](https://github.com/baiwumm/stepcode-egg-usage/issues/new?template=bug_report.yml)
- 使用问题与想法 → [Discussions](https://github.com/baiwumm/stepcode-egg-usage/discussions)
- 安全问题 → 走私密报告，见 [`SECURITY.md`](./SECURITY.md)

## PR 流程

1. 开 issue 或 discussion 说明要解决的问题（拼写、文档小修正可直接提 PR）
2. 一个 PR 只做一件事，避免夹带无关重构
3. 填完 PR 模板里的验证结果，尤其是 `npm test` 的实际输出
4. CI 全绿后由维护者合并；单人维护，直推 `main` 也是允许的节奏
