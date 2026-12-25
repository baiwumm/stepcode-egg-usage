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
| `src/store.ts` | `node:sqlite` 快照库（WAL、事务、逻辑键与自动备份迁移） |
| `src/config.ts` | 配置读取（路径 / 端口 / 刷新间隔 / 主题，手工 config.json）与状态码文案 |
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

本机为 Git Bash：用 POSIX 语法（`ls` / `mv` / `rm`），路径写正斜杠。常用参数：`--port <n>`（看板自身端口）、
`--stepcode-port <n>`（上游 StepCode 端口）、`--no-open`、`--log <path>`、`--secret <path>`。`once` 默认只读不落库，
加 `--record` 才写快照。不带 `--port` 启动时若默认端口已有本看板在跑则复用原实例，不重复起写库进程。

## 硬性约束

1. **零依赖**：不引入第三方运行时或开发依赖，不引入构建 / 打包步骤；前端只用浏览器原生能力。
2. **只读白名单与唯一 HTTP 出口**：业务读接口与固定探活路径（`/api/v1/__stepcode_usage_dashboard_probe`）都在
   `src/client.ts` 写死并发出（业务路径 `/api/v1/account/plan/usage`、`/api/v1/account/plan`、`/api/v1/account/balance`、
   `/api/v1/credit-campaigns/grants`、`/api/v1/credit-campaigns`），只允许 GET、禁止重定向；业务接口 **20s 超时覆盖响应体读取**、
   **8MB 流式字节上限实时取消**（探活直接取消 body，未知路径只有 404 判命中）。任何调用方都不能拿到「随便发一个请求」的能力；
   新增端点须先说明用途再改白名单。实际请求 3 条业务接口（`plan/usage`、`grants`、`credit-campaigns`）；
   `account/plan` 与 `account/balance` 仍在白名单内但未被调用。
3. **密钥边界**：`web-auth-secret` 是全权凭证，不是只读凭证。它只在 `src/stepcode/secret.ts` 出现一次，
   不进日志、不进 `/api/state`、不进错误信息；Cookie 每次现签、只存内存、不落盘；401 时丢弃并重签一次。
4. **不可越过本机边界**：服务固定只监听 `127.0.0.1`（不接受外部 host 参数），每个请求的 `Host` 头**必须存在**且是回环地址
   （含无 Host 的 HTTP/1.0 在内，否则 403）；`POST /api/refresh` 只接受无 Origin 或 `Origin` 与 `Host` **完全同源**（同 http 主机名与端口）的请求。
   响应带 CSP（`script-src 'self'`，页面无内联脚本）、`nosniff`、`Referrer-Policy`。
   配置文件只存路径 / 端口 / 刷新间隔 / 主题，永不存密钥（程序不写 `config.json`）；`labels.json` 只存状态码文案并过滤原型键。
5. **不碰 StepCode 自身**：不改 StepCode 安装目录、不碰它的 Cookie 数据库、不复制登录刷新协议。只读日志、
   `web-auth-secret` 与白名单 GET 接口。
6. **端口不能只取最后一条 `starting`**：候选端口逆序去重后逐个探活（上次成功端口优先、未授权恒 401、未知路径只有 404 算认证通过），
   第一个认证通过的才是当前实例；探活优先快探上次成功端口。
7. **额度口径与展示必须自洽**：上游 `grants.total` 只统计当前有效额度，累计一律按逐笔 grant 求和。四张概览卡为
   **未过期剩余 / 累计领取 / 已用 / 过期未用**，恒等式：**累计领取 = 已用（含已过期那部分）+ 过期未用 + 未过期剩余**。
   `过期未用` 绑定 `expiredResidual`（0 是真零、文案「没有过期浪费」，不是总剩余）；`未过期剩余` 绑定 `pool.remaining`，
   副标题写明当前可用（`usableResidual`）与暂不可用部分，笔数用未过期笔数 `activeCount` 而非 `usableCount`。
   **从未拿到有效 grants 时四卡显示 `—` 而不是 0**；显式空数组才是确实 0 笔。畸形 HTTP 200（缺 `grants`/`activities` 数组、`status` 为可解析数值
   且 ≠ 1 的业务码、`ready` 无 `dashboard` 等）必须抛错走失败降级，绝不覆盖上次成功数据（`status` 缺省/`null` 兼容 1.1.1 放行，非数字值不走业务码分支但仍须通过结构校验）。
   四卡副标题两行按 README「副标题与精度」分工：卡 1 第二行是天数估算、卡 2/3 第二行是千分位精确值、卡 4 第二行是占比（卡 1/4 精确值放悬停 `title`）；非零小比例显示 `<0.1%`。
   「还能用几天」= 当前可用（`usableResidual`）÷ 近 7×24h 内真实观测跨度对应的日均活动净消耗（首末真实 grants 观测跨度须 ≥24h，否则不估算并提示；
   活动无净消耗时回退全部额度近 7 个自然日均耗并注明口径）；估算天数超过最近到期剩余天数时显示「按当前消耗，到期前用不完」。
8. **观测时间与状态码**：
   - 上游没有领取时间字段：明细最后一列列名保留「领取时间」（操作者指定），值是逻辑额度首次被看板观测到的时刻，启用前已有显示 `--`
     （其它缺失字段用 `—`）；出现区间只取 `obs.grants_observed = 1` 的真实 grants 观测时刻，partial 非新鲜观测不得刷新 `last_seen_ms`
     或伪造出现区间。表头/单元格悬停与“额度出现记录”副标题都写明观测时刻属性。
   - 明细按 `seriesCode` 数字倒序（同编号内到期晚的在前、再比剩余），无同系列 grant 的活动轮次并入同一排序且不计入合计；
     主表用「按笔明细 / 按到期归批」分段切换展示，`按到期归批` 中未到期批次的「过期未用」显示 `—`、已到期零浪费才显示 `0`。
   - `/api/v1/credit-campaigns` 的 `state` / `waitReason` / `ineligibleReason` 与 grant 的 `status` **原样展示、不猜语义**：原始码行内可见
     （不只放 hover），有 `BUILT_IN_LABELS`/`labels.json` 文案才并列显示；无 grant 轮次对未知码显示中性「无对应发放」，**不得一律写「未领取」**；
     `verifyUrl` 只有 http(s) 才渲染成 `target="_blank" rel="noopener noreferrer"` 链接。
9. **刷新语义与并发合并**：服务端自动刷新不带 `fresh`（吃服务端 60s 缓存，默认 180s 一次），前端 45s 静默轮询 `/api/state` 不动刷新按钮
   （离线/初始化时 3s 重试）；手动刷新与窗口聚焦才带 `fresh=1`（聚焦 60s 内至多一次，忙碌时排队补发）。服务端刷新单飞合并：
   非 fresh 在跑时收到 fresh 必须补跑一次 fresh 后才 resolve。首刷带 `initializing`，`/api/state` 短暂等待首刷，前端不闪红错和 0。
10. **样式是手绘纸面风与可达性**：纸色底 + 墨线卡片 + 硬偏移投影，墨线由种子化 `feDisplacementMap` 抖动生成（只抖描边，不抖文字，不抖小图标）。
    Latin / 数字用 Kevin Sans，中文用系统楷体，表格数字与时间用等宽 `tabular-nums`（`--font-num` 中文回退也走楷体）。浅色纸默认、深色「黑板」，
    选择存 localStorage 并在样式表前同步恢复防闪白。文字对比度须达 WCAG AA（浅色用 `--text-mute: #766958`、`--amber-ink`、`--green-ink`），
    新增配色与阴影沿用 `theme.css` / `styles.css` 变量。响应式不得隐藏「剩余/已用」核心字段，窄屏用带 `data-label` 的卡片式表格行，顶栏不透明吸顶。
11. **测试**：`test/fixtures/real-*.json` 是真实响应样本，禁止为了让测试通过去改样本。上游 `status` / `usableNow` 语义由上游定义。
    前端口径、状态映射、格式化与抽样纯函数通过 `Fmt` / `SCUView` 暴露给 `node --test` 直接断言；改口径或状态映射必须同步补测试，
    关键回归至少覆盖：逻辑键面额调整、畸形 200、partial 不落假观测、慢 body 超时与流式超限、并发 fresh、Host 缺失与同源 Origin、前端卡片与轮次映射。
12. **逻辑键与数据迁移**：`grant_key` 不含可变的 `creditTotal`（base 为 `seriesCode|expireAtMs`，并发槽位用 `#2` 等后缀就近匹配），
    `first_credit_total` 记首见面额。老库迁移前必须先 `VACUUM INTO` 生成 `data.db.pre-v2.bak` 备份（失败即中止），单事务合并首尾间隔 ≤10 分钟的
    同 base 面额链并重映射 `grant_used_delta`，迁移幂等。SQLite 开 WAL 与 `busy_timeout = 5000`；`once` 默认只读不写生产库。
13. **文档与实现同步**：行为、参数、数据来源或口径变了就回写 `README.md` 与本文；已知限制变化也要一并更新。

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
    安到另一个产品上。本仓库常见对照：

    | 产品 | Co-authored-by | Assisted-by host |
    | --- | --- | --- |
    | Freebuff（Freebuff Desktop / Codebuff 桌面端） | `Freebuff <noreply@freebuff.com>` | `Freebuff` |
    | Codebuff（CLI） | `Codebuff <noreply@codebuff.com>` | `Codebuff` |
    | WorkBuddy（WorkBuddy 桌面端） | `WorkBuddy <noreply@workbuddy.cn>` | `WorkBuddy` |

  - 纯人工改动不加任何 AI trailer；`Signed-off-by` 不属于 AI 披露，不要混用。
  - 提交前自检：把信息写到 `"$(git rev-parse --git-dir)/COMMIT_TRAILER_MSG"`（UTF-8，无 BOM），
    若本机装有该 skill 就运行 `node <skill>/scripts/normalize.mjs check --message "$GIT_DIR/COMMIT_TRAILER_MSG"`
    （需要强制披露时加 `--require-assisted-by`），**exit 0 才算通过**，再 `git commit -F` 该文件；
    没装 skill 时按上面的格式人工核对（空行位置、邮箱、模型名位置）。
  - 不重写已推送历史；重写未推送历史需操作者明确要求。
