# Agent Instructions

stepcode-egg-usage — StepCode **活动额度**看板（本地只读）。读 StepCode 桌面端的日志定位本地 web 服务端口，
用 `web-auth-secret` 现签 HMAC Cookie，只调用白名单里的只读 GET 接口，展示活动额度的领取 / 可用 / 已用 /
过期明细，并把每次观测落到本地 SQLite 快照。整体用量（调用次数、模型占比、余额、订阅窗口）不在这里重复，
StepCode 自己的面板已有。

**优先级链（冲突裁决）**：用户当前明确指令 > 本文 > 项目现有代码与约定 > 通用最佳实践。需求与本文冲突时，
先指出冲突、给出选项，等操作者确认再动手。

## 运行要求

- **Node.js ≥ 22.18**（依赖 `.ts` 类型剥离与 `node:sqlite`）
- **零第三方依赖、无构建步骤**：`public/` 是原生 JS + 手写 SVG + 手写 CSS，不经打包器
- 目标平台 Windows（已实测 Windows 11 + StepCode 1.0.3）；macOS 路径按 Electron 约定推断，未实测

## 仓库布局

| 路径 | 内容 |
| --- | --- |
| `src/cli.ts` | 入口：`serve`（起看板）与 `once`（取一次数据，支持 `--json` / `--dry-run`） |
| `src/server.ts` | 只监听 `127.0.0.1` 的本地 HTTP：静态资源 + `GET /api/state`、`POST /api/refresh`、`GET /api/config` |
| `src/service.ts` | 刷新编排：端口解析、401 重签重试、降级状态、快照写入 |
| `src/client.ts` | 只读白名单客户端（写死 5 条 GET 路径） |
| `src/aggregate.ts` | 分池、活动额度口径、出现记录 |
| `src/store.ts` | `node:sqlite` 快照库 |
| `src/config.ts` | 配置读写（路径 / 端口 / 刷新间隔 / 主题） |
| `src/stepcode/` | 路径解析、密钥与 Cookie、端口探活、金额解析、响应校验 |
| `public/` | 原生前端：`index.html`、`app.js`、`charts.js`、`format.js`、`styles.css`、`theme.css`、自托管字体 |
| `test/` | `node --test`；`fixtures/` 里既有构造样例，也有真实响应（`real-*.json`） |

## Commands

| Task | Command |
| --- | --- |
| 起看板（自动开浏览器） | `node src/cli.ts` / `npm start` |
| 取一次数据 | `node src/cli.ts once` / `npm run once`（`--json`、`--dry-run`） |
| 测试 | `npm test` |
| 提交前门禁 | `npm run check`（测试 + `once --dry-run`） |

本机为 Git Bash：用 POSIX 语法（`ls` / `mv` / `rm`），路径写正斜杠。常用参数：`--port <n>`、`--no-open`、
`--log <path>`、`--secret <path>`。

## 硬性约束

1. **零依赖**：不引入第三方运行时或开发依赖，不引入构建 / 打包步骤；前端只用浏览器原生能力。
2. **只读白名单纯由代码保证**：读接口只在 `src/client.ts` 写死（`/api/v1/account/plan/usage`、
   `/api/v1/account/plan`、`/api/v1/account/balance`、`/api/v1/credit-campaigns/grants`、
   `/api/v1/credit-campaigns`），只允许 GET、禁止重定向、20s 超时、8MB 上限。任何调用方都不能拿到
   「随便发一个请求」的能力；新增端点须先说明用途再改白名单。实际请求 3 条（`plan/usage`、`grants`、
   `credit-campaigns`）；`account/plan` 与 `account/balance` 仍在白名单内但未被调用。
3. **密钥边界**：`web-auth-secret` 是全权凭证，不是只读凭证。它只在 `src/stepcode/secret.ts` 出现一次，
   不进日志、不进 `/api/state`、不进错误信息；Cookie 每次现签、只存内存、不落盘；401 时丢弃并重签一次。
4. **不可越过本机边界**：服务只监听 `127.0.0.1`，且每个请求的 `Host` 头必须是回环地址（否则 403）；
   `POST /api/refresh` 只接受本机页面或无 Origin 的请求。
   配置文件只存路径 / 端口 / 刷新间隔 / 主题，永不存密钥；`labels.json` 是唯一的例外，也只存状态码文案。
5. **不碰 StepCode 自身**：不改 StepCode 安装目录、不碰它的 Cookie 数据库、不复制登录刷新协议。只读日志、
   `web-auth-secret` 与白名单 GET 接口。
6. **端口不能只取最后一条 `starting`**：应用每次重启都会新增日志行，旧实例可能已退出。候选端口要逆序去重后
   逐个探活（未授权恒 401、未知路径 404），第一个认证通过的才是当前实例。
7. **额度口径以逐笔 grant 求和为准**：上游 `grants.total` 只统计当前有效额度（实测全部过期后返回 `"0"`）。
   关系必须自洽：累计领取 = 已用（含已过期那部分）+ 已过期未用 + 当前可用。上游没有领取时间字段：看板启用后
   才出现的额度只给「两次观测之间」的出现区间，启用前已存在的只标「启用前已有」；两者都是观测值。明细列名保留
   「领取时间」（操作者指定），但它的值就是看板首次看到这笔额度的观测时刻，启用前已存在的显示 `--`；表头悬停、单元格
   悬停与“额度出现记录”的副标题都写明这一点，不得让读者以为它来自上游。明细只按批次编号倒序（编号大的在前），不看可用与过期状态；
   同一批次内按到期时间倒序（晚到期的在前），再比剩余量。同一 `expireAt` 的多笔
   归为一个「到期批次」，只做归并展示、不改变逐笔口径；「还能用几天」= 当前可用 ÷ 近 7 日活动额度自身消耗
   （窗口内活动额度无消耗时回退为全部额度总消耗，卡片注明口径），是估算，无可用量或无消耗时不给天数。
   `/api/v1/credit-campaigns` 的 `state` / `waitReason` / `ineligibleReason`
   是上游数字码，原样展示、不猜语义；`verifyUrl` 只有 http(s) 才渲染成链接。
8. **刷新语义**：自动刷新不带 `fresh`（吃服务端 60s 缓存，默认 180s 一次）；手动刷新与窗口聚焦才带 `fresh=1`。
9. **样式是手绘纸面风**：纸色底 + 墨线卡片 + 硬偏移投影，墨线由种子化 `feDisplacementMap` 抖动生成（只抖描边，
   不抖文字）。Latin / 数字用自托管 Kevin Sans，中文用系统楷体，表格数字用等宽字体。浅色纸为默认，深色是
   「黑板」主题，切换后记住选择。新增配色与阴影沿用 `styles.css` / `theme.css` 的变量，不写死颜色。
10. **测试**：`test/fixtures/real-*.json` 是真实响应样本，用于固定上游形状；改解析逻辑时先看它们，不要为了让
    测试通过去改样本。上游 `status` / `usableNow` 的语义由上游定义，看板只展示，不做业务判断。
11. **文档与实现同步**：行为、参数、数据来源或口径变了就回写 `README.md`；已知限制变化也要一并更新。

## 提交规范

- 单人维护，直推 `main`；推送前本地 `npm run check`，出问题 `git revert`。
- 提交信息用 **Conventional Commits**（英文）：`feat` / `fix` / `docs` / `test` / `chore` / `refactor` /
  `perf` / `style` / `build` / `ci`。标题一句话说清改了什么，正文说清为什么。
- **AI 参与**的提交必须带 trailer（规范来自 `ai-commit-trailer` skill，格式化定义以该 skill 为准，本文不另立门户）：

  ```text
  fix: keep the top cards consistent after a failed refresh

  Body text stays exactly as written.

  Co-authored-by: Freebuff <noreply@freebuff.com>
  Assisted-by: Freebuff:<model>
  ```

  - `Co-authored-by` 是 GitHub 唯一会解析的 trailer，必须写成 `产品名 <registry 邮箱>`；**模型名不能写进
    产品名**（`Freebuff (Claude)` 会变成字面显示名）。
  - `Assisted-by` 只做披露，GitHub 不解析，格式为 `host:model`；模型名取自用户或 UI，不知道就问，不要猜。
  - 两个 trailer 必须放在正文之后空一行、连续成块，中间不空行；写成散落在正文里的行不会被识别。
  - 身份按**实际运行本次会话的产品**匹配 `references/agents.json`，不得照抄其它产品，也不得把一个产品的邮箱
    安到另一个产品上。本仓库常见的两种：

    | 产品 | Co-authored-by | Assisted-by host |
    | --- | --- | --- |
    | Freebuff（Freebuff Desktop / Codebuff 桌面端） | `Freebuff <noreply@freebuff.com>` | `Freebuff` |
    | Codebuff（CLI） | `Codebuff <noreply@codebuff.com>` | `Codebuff` |

  - 纯人工改动不加任何 AI trailer；`Signed-off-by` 不属于 AI 披露，不要混用。
  - 提交前自检：把信息写到 `"$(git rev-parse --git-dir)/COMMIT_TRAILER_MSG"`（UTF-8，无 BOM），
    若本机装有该 skill 就运行 `node <skill>/scripts/normalize.mjs check --message "$GIT_DIR/COMMIT_TRAILER_MSG"`
    （需要强制披露时加 `--require-assisted-by`），**exit 0 才算通过**，再 `git commit -F` 该文件；
    没装 skill 时按上面的格式人工核对（空行位置、邮箱、模型名位置）。
  - 不重写已推送历史；重写未推送历史需操作者明确要求。
