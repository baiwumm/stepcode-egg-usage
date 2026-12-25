# stepcode-egg-usage

StepCode **活动额度**看板（本地只读）：读 StepCode 桌面端的日志定位本地 web 服务端口，用 `web-auth-secret`
现签一枚 HMAC Cookie，只调用写死的只读 GET 接口与固定探活路径，把活动额度的未过期剩余 / 累计领取 / 已用 /
过期未用口径、每笔明细与额度出现记录展示出来，并把每次有效观测落到本地 SQLite 快照。

整体用量（调用次数、模型占比、账户余额、订阅窗口）不在这里重复展示——StepCode 自己的用量面板已经有。
不改 StepCode 安装目录、不碰 Cookie 数据库、不复制登录刷新协议。

## 运行要求

- **Node.js ≥ 22.18**（需要 `.ts` 类型剥离与 `node:sqlite`）
- 没有任何第三方依赖，没有构建步骤
- 目标平台：Windows（已在 Windows 11 上验证）；macOS 路径按 Electron 约定推断，未实测

## 快速开始

```bash
node src/cli.ts                # 起看板并打开浏览器（默认 http://127.0.0.1:4780；已有本看板在跑则复用原实例）
node src/cli.ts once           # 取一次数据打印到终端（默认只读不落库；未连接/接口错误退出码非 0）
node src/cli.ts once --record  # 取一次并写入本地快照库
node src/cli.ts once --json    # 输出完整状态 JSON（--json 可与 --record 一起用）
node src/cli.ts once --dry-run # 只做配置、密钥与端口探活检查，不请求额度接口、不写数据库
```

`npm start` / `npm run once` 等价；`npm test` 跑全部 `node --test`（含后端与前端纯展示映射单测）；
`npm run check` = 全部测试 + `once --dry-run`。

常用参数：

| 参数 | 含义 |
| --- | --- |
| `--port <n>` | **看板自身**的 HTTP 端口（默认 4780；被非本看板服务占用时自动顺延最多 12 个端口） |
| `--stepcode-port <n>` | **上游 StepCode 本地服务**端口覆盖（优先于日志候选；与 config.json 的 `portOverride` 等价） |
| `--no-open` | 启动后不自动打开浏览器 |
| `--log <path>` / `--secret <path>` | 覆盖 StepCode 日志路径 / `web-auth-secret` 路径 |
| `--record` | 只与 `once` 搭配：把本次结果写入快照库（不加时以只读方式打开已有库，绝不写盘） |

**单实例与更新生效**：不带 `--port` 启动时，若默认端口上已有本看板实例，会直接复用并打开浏览器，不再起第二个
同时写同一个 `data.db` 的进程。**修改代码后需要重启看板进程才会加载新的后端逻辑与数据库迁移**（只改 `public/` 前端文件时刷新页面即可）。
旧版默认的 `theme` 为 `light`（浅色纸面），与前端初始默认一致。

## 测试与 CI

- `npm test` 只用 Node 自带 `node --test`，不需要安装依赖。
  - 后端覆盖解析、聚合、端口探活、密钥、HTTP 安全边界、SQLite 迁移与快照语义、service 降级与并发合并。
  - 前端纯展示映射（`Fmt`、`SCUView`）直接在 Node 中执行断言，不依赖 DOM 或第三方库；`public/*.js` 另有 `node --check` 语法检查。
- `npm run check` 额外跑 `once --dry-run`，要读本机 `web-auth-secret` 与 StepCode 日志，只能在装了 StepCode 的机器上跑。
- CI（`.github/workflows/ci.yml`）在 **Windows 与 Ubuntu**、**Node 22.18.0（最低支持版本）与 24** 矩阵下做 `public/*.js` 语法检查和 `npm test`。

## 状态码标注（内置 + 可覆盖）

上游 `state` / `waitReason` / `ineligibleReason` / `grant.status` 是数字码，语义由上游定义。看板**原样展示原始码、不猜语义**；
有出处的文案才附带中文说明（出自 StepCode 1.0.3 自带界面 bundle 的状态机核对）：

| 字段 | 码 | 内置文案 | 界面表现 |
| --- | --- | --- | --- |
| campaign.state | 1 | 可领取 | chip 显示 `可领取`（`labels.json` 可覆盖）+ `state 1`；若 `verifyUrl` 是 http(s) 则显示领取入口链接 |
| campaign.state | 2 | 本批已领完 | chip `本批已领完` + `state 2` |
| campaign.state | 3 | 已领取 | chip `已领取` + `state 3`（若该系列当前没有对应 grant，只陈述「无同系列 grant」事实，不改写成未领取） |
| campaign.state | 4 | 待实名认证 | chip `待实名认证` + `state 4`；有合法 `verifyUrl` 时给认证入口链接 |
| campaign.waitReason | 2 | 本批尚未开抢 | `waitReason` 非 0（或有标注）时在状态下方显示 `waitReason=2 (本批尚未开抢)` |
| grant.status | 2 | 发放完成 | grant 明细状态列下方显示 `发放完成 (2)`（未收录的码显示 `状态码 N`，裸码始终可见） |

**未收录的码**（如 `campaign.state = 6`）：不翻译、不猜「未领取」，轮次行 chip 显示中性的 **`无对应发放`**（若 `labels.json`
里有操作者标注则优先用标注），下方直接显示 `state 6` 等原始码；`ineligibleReason` 非 0 时同样原样显示字段码。

你可以编辑 `%APPDATA%\StepCodeUsageDashboard\labels.json` 补充或覆盖文案（操作者的值优先于内置）：

```json
{
  "campaign": { "state": { "6": "已结束" } },
  "grant": { "status": { "4": "已失效" } }
}
```

保存后刷新即可生效。文件不存在、格式不对或含 `__proto__`/`constructor`/`prototype` 等特殊键时安全忽略，不影响刷新。该文件只存文案，不含凭证。

## 数据来源

| 用途 | 路径 |
| --- | --- |
| 本地服务日志（取端口） | `%APPDATA%\StepCode\logs\web-server.log` |
| 认证密钥 | `%USERPROFILE%\.stepcode\web-auth-secret` |
| 看板配置 / 快照库 / 文案覆盖 | `%APPDATA%\StepCodeUsageDashboard\config.json`、`data.db`、`labels.json`（配置与标注均由操作者手工维护，程序不写 `config.json`） |

业务读接口只在 `src/client.ts` 写死这 5 条 GET 白名单（实际请求 3 条：`plan/usage`、`grants`、`credit-campaigns`；
`account/plan`、`account/balance` 留在白名单未调用）：

```
/api/v1/account/plan/usage
/api/v1/account/plan
/api/v1/account/balance
/api/v1/credit-campaigns/grants
/api/v1/credit-campaigns
```

端口探活也统一收口在 `src/client.ts`，只请求固定未知路径 `/api/v1/__stepcode_usage_dashboard_probe`：
未授权/403 判为未授权，**只有 404 判为命中**（防止把其它本地服务的 SPA 200 页面误判成 StepCode），直接取消 body 不下载内容。

候选端口取日志尾部 512KB 内 `starting` / `Local:` 里的回环端口，逆序去重后逐个探活；上次认证通过的端口排在日志候选之前优先快探
（显式 `--stepcode-port` / `portOverride` 最优先），最多取前 12 个候选。

## 本地快照、逻辑键与自动迁移

SQLite 使用 WAL 模式和 `busy_timeout = 5000`，快照写入与清理都在事务内执行（`prune` 每天最多一次，保留最近 400 天）。

- **逻辑额度身份 `grant_key`**：基础键为 `seriesCode|expireAtMs`，**不含可变的 `creditTotal`**。
  上游把同一邀请奖励面额原地升级（例如 `3 亿 → 6 亿 → 9 亿 → 12 亿`）时，复用原逻辑键和首次观测时刻，不会产生多条假领取，
  也不会因换主键漏记区间内的已用增量。同一响应里若同 base 真的同时出现多笔并发槽位，则分配 `base#2`、`base#3` 等后缀并按面额就近匹配历史槽位。
- **`first_credit_total`** 记录首次看到这个逻辑键时的面额，`credit_total` 更新为最新面额。出现记录若检测到面额后续调整过，
  卡片主金额显示首见面额并注明「首次观测为 X，后原地调整为 Y（同一笔）」。
- **老库自动迁移（幂等）**：首次用新版打开旧版三段式 `grant_key`（`series|expire|total`）的库时，先用 `VACUUM INTO` 生成
  同目录备份 **`data.db.pre-v2.bak`**（备份失败会中止迁移、不动原表），在单个事务里把同 base 且首尾观测间隔 ≤10 分钟的面额链
  合并为一个逻辑键（取最早 `first_seen_ms`、最新面额字段与最早 `first_credit_total`），同步重映射 `grant_used_delta` 的 `grant_key` 后写入版本标记 `grant_key_version = 2`。
- **只记真实观测**：
  - `obs.grants_observed = 1` 只出现在本轮 `grants` 请求成功且结构校验通过的轮次；`grants` 失败但其它接口成功的 partial 轮次记 `grants_observed = 0`、
    campaign 快照列写 NULL，且不刷新旧 grant 的 `last_seen_ms`、不伪造已用增量。
  - 「两次观测之间出现」的上一观测时刻只取 `grants_observed = 1` 的 `obs` 时刻，不会被 partial 观测压缩。
  - `grant_used_delta` 记同一逻辑键 `creditUsed` 的带符号净增量（首次观测为基线不记，上游修正回落记负增量，避免反弹重复累计）。
  - `daily_usage` 只在本轮 `plan/usage` 新鲜成功时 upsert；套餐池与活动池也只把本轮新鲜值写入 `obs`。
- 「启用前已有」汇总卡的笔数与面额合计在 SQL 层独立统计，不受出现记录展示最近 60 条的上限影响。

## 安全声明（重要）

**`web-auth-secret` 是全权凭证，不是只读凭证。** 拿到它就能对本机服务发任何已认证请求，包括起 agent、开终端、改配置。

- 「只读」由 `src/client.ts` 代码白名单保证：只有写死的 GET 路径与固定探活路径，禁止重定向；**20s 超时覆盖响应体读取全过程**，
  **8MB 上限按流式字节数实时拦截**（超限即取消流，不先全量读入内存；非 200 错误摘要也只读前 64KB 内的最多 200 字展示）。
- secret 只在 `src/stepcode/secret.ts` 读取，不进日志、`/api/state` 或错误信息；Cookie 每次现签、只存内存；401 时重读密钥重签一次。
- 看板服务固定监听 `127.0.0.1`（`startServer` 不接受外部 host 参数），**每个请求的 `Host` 头都必须存在且是回环地址**
  （HTTP/1.0 无 Host 同样 403），`localhost` / `127.0.0.1` / `[::1]` 一致处理。
- `POST /api/refresh` 只接受**无 Origin**（本机 curl/脚本）或 **与请求 `Host` 完全同源**的 `http` Origin（同主机名同端口；
  其它本地端口如 `http://localhost:9999` 跨源调用一律 403）。
- 所有响应带 `Content-Security-Policy`（`script-src 'self'` 等）、`X-Content-Type-Options: nosniff`、`Referrer-Policy: no-referrer`；
  前端页面无内联脚本（主题预恢复放在外置 `/format.js` 同步执行）。
- `config.json` 只存路径/端口/刷新间隔/主题；`labels.json` 只存文案；快照库只存额度数字、活动名与状态码，均不含凭证。

在受管或公司环境里，读取该密钥可能违反策略；若被禁止，应改用官方只读凭据，**不要绕过策略**。

## 额度口径与顶部四卡

只看活动额度（逐笔 grant）；套餐与加油包数据保留在 `/api/state` 的 `pools` 中供 API 使用，界面不展示。

顶部四张卡固定为 **未过期剩余 / 累计领取 / 已用 / 过期未用**，各指标互斥相加（上游字段满足 `total = used + residual` 时严格自洽）：

> **累计领取 = 已用（含已过期那部分）+ 过期未用 + 未过期剩余**

- **未过期剩余**：所有未过期 grant 的 `creditResidual` 之和（`pool.remaining`）。副标题写 `N 笔未过期`（按 `expireAtMs > now` 计算，
  不拿 `usableNow` 笔数冒充）以及当前可用剩余；若含 `usableNow = false` 的暂不可用部分，明确写出「暂不可用 X」。
- **累计领取**：所有 grant（含已过期）的 `creditTotal` 之和（`grantedTotal`），不以单看当前有效额度的上游 `grants.total` 冒充。
  显式空数组 `grants: []` 是确实 `0` 笔；**从未成功拿到过有效 `grants` 响应时四卡统一显示 `—`，绝不把「未知」显示成 `0`**。
- **已用**：所有 grant 的 `creditUsed` 之和（`grantedUsed`，含已过期那部分已用）。
- **过期未用**：已过期 grant 里没用完的 `creditResidual` 之和（`expiredResidual`）。`0` 是真零（副标题「没有过期浪费」），
  不代表剩余额度为 0；`>0` 时显示琥珀警示色（`tone: warn`）与「过期作废，已不可用」。精确值在卡片悬停 `title` 中。
- **副标题与精度**：每张卡固定两行副信息（`line1` / `line2`），按卡分工如下；占比 `0` 显示 `0%`，`0 < x < 0.1%` 显示 `<0.1%`，
  紧凑格式在 `99,999,999` 边界会正确进位为 `1 亿` 而不是 `10000 万`：
  - **未过期剩余**：`line1` 为 `N 笔未过期 · 当前可用 X`（含暂不可用部分时改为 `N 笔未过期 · 暂不可用 X`）；`line2` 为下方的可用天数估算文案；
    精确未过期剩余与精确当前可用剩余放在悬停 `title`（`精确未过期剩余 X；当前可用（usableNow）剩余 Y`）。
  - **累计领取**：`line1` 为 `N 笔发放`（0 笔时「暂无发放记录」），`line2` 为千分位 `精确 X`（如 `精确 1,200,000,000`）。
  - **已用**：`line1` 为 `占累计领取 X%`（累计为 0 时 `—`），`line2` 为千分位 `精确 X`（如 `精确 38,580`）。
  - **过期未用**：`line1` 为「没有过期浪费」或「过期作废，已不可用」，`line2` 为 `占累计领取 X%`（累计为 0 时「已过期未用完的剩余量」）；
    精确值在悬停 `title`。
- **「还能用几天」估算**（未过期剩余卡第二行 `line2`）：
  - 优先用活动额度自身消耗：在近 7×24 小时滚动窗口内，取首次至末次**真实观测过 grants** 的时刻构成有效观测跨度，统计严格晚于首个观测点的
    净已用增量；**观测跨度不足 24 小时或少于 2 次观测时不估算**，副标题显示「观测满 24 小时后估算天数」。
  - 有足够跨度且活动自身有净消耗时，日均 = 窗口净增量 ÷ 实际跨度天数，天数 = 当前可用量（`usableResidual`）÷ 日均（副标题注明「按活动耗速」）。
    活动自身无净消耗时回退为全部额度含今天的近 7 个自然日均耗（副标题注明「按全部耗速」）；两者都无消耗时不估算，显示「近 7 日无消耗，暂不估算」。
  - 若估算天数**超过最近一笔未过期额度的到期剩余天数**，直接显示「按当前消耗，到期前用不完」，不展示几十万天的无意义大数。
- **领取时间列与出现记录**：上游没有领取时间字段。保留明细最后一列列名「领取时间」（操作者指定），其值是看板**第一次看到该逻辑额度的观测时刻**
  （近似值，看板没跑的时段记不到）；看板启用前已存在的显示 `--`，面额后续调整的仍保持最初首次观测时刻。其它缺失数值/日期字段统一显示 `—`。
  出现记录用的是同一个首次观测值，副标题与悬停都写明这是观测时刻、非上游领取时间。

## 刷新、合并与降级状态

- **触发节奏**：服务端自动刷新默认每 180s 一次、不带 `fresh`（吃上游 60s 缓存）；浏览器每 45s 静默 `GET /api/state` 读取服务端快照
  （**后台轮询不旋转、不禁用刷新按钮**），并在离线或初始化时缩短为每 3s 重试。手动点击「刷新」和切回页面/窗口聚焦才发 `POST /api/refresh`
  （三个接口都带 `fresh=1`），回到页面的自动触发 60s 内至多一次；前端在忙碌期间收到手动 fresh 会排队补发，不白白消耗冷却窗口。
- **单飞并发合并**：服务端同一时间只有一个刷新驱动器。非 fresh 自动刷新在跑时收到 `fresh: true`，驱动器会在本轮结束后**补跑一次 fresh**，
  所有调用方共享同一个 Promise，在 fresh 补跑完成后才拿到结果——不会出现 0ms 返回旧状态的假刷新。
- **冷启动首刷**：`service` 初始带 `initializing: true`；`/api/state` 在首刷未完成时最多等待 2.5s。前端对 `initializing` 状态显示
  「正在首次同步…」和 `—`，不按红色连接失败处理、不先闪四个 `0`。
- **严格响应校验**：`grants` 缺数组/非数组、`activities` 缺数组、`status` 显式给出可解析数值业务码（含数字字符串）且 ≠ 1、`plan/usage` 返回
  `ready` 却无 `dashboard`、非法条目等一律抛 `ShapeError` 走失败处理，绝不把畸形 HTTP 200 当成「空列表成功」覆盖上次成功数据。
  （`status` 缺省或为 `null` 时放行以兼容 StepCode 1.1.1 不带该字段的响应；`status` 为不可解析的非数字值时不走业务码分支，仍需通过上述数组结构校验。）
- **降级与反馈**：
  - 全部接口失败（含全部解析失败）：保留上次成功视图并标 `stale` 与错误横幅。
  - 部分失败（例如 `grants` 500 而 `plan/usage` 成功）：`connection.state` 保持 `connected`，但顶部胶囊显示 **`部分数据未更新`**（琥珀点），
    `stale=true`、`error.kind="partial"`，四张卡右上角加「上次数据」角标；`grantsUpdatedAtMs` 和顶部「更新」时间保持上次成功拉取 grants 的时刻。
  - 快照写入失败但接口成功：单独显示「本地快照写入失败（上方额度数字仍是本轮新拉到的）」（`error.kind = "snapshot"`），不误标为额度过期。
  - 浏览器连不上看板自身 HTTP 服务：顶部变红显示「看板服务离线」，横幅说明下方为缓存画面，卡片半透明提示并标「上次数据」。
- **端口与探活异常**：只有 `EADDRINUSE` 才顺延尝试下一个监听端口，其它错误立即抛出真实原因；探活优先快探上次成功端口，只有 404 判命中。

## 界面与视觉规范

- **手绘纸面风**：纸色底 + 墨线卡片 + 硬偏移投影，墨线用种子化 `feDisplacementMap` 抖动（只抖卡片/按钮/印章描边，**不抖文字，也不抖 16px 小图标**）。
  Latin / 数字用自托管 Kevin Sans，中文用系统楷体，表格数字与日期统一等宽 `tabular-nums`（中文回退也指定楷体，不混宋体）。
- **配色与对比度**：浅色纸为默认，深色是「黑板」。浅色 `--text-mute` 调整为 `#766958`（在纸面/卡片上对比度 4.62–5.24，达 WCAG AA），
  文字专用 `--amber-ink` / `--green-ink` 与图形用 `--amber` / `--green` 分离，图表坐标轴用 `--text-dim` 不透明绘制。所有配色与阴影走 `theme.css` / `styles.css` 变量。
- **主题**：选择记入 `localStorage("scu.theme")`；`/format.js` 在样式表前同步恢复主题避免深色刷新闪白，且所有 localStorage 读写都有异常兜底。
  未手动选过时读取 `/api/config` 的 `theme`（默认 `light`，也支持手工把 config.json 的 `theme` 设为 `dark` 或 `system`）。主题按钮图标随状态切换日/月。
- **布局**：
  1. 顶栏（不透明纸底吸顶，无透明穿透）：品牌、连接状态胶囊（不再常驻显示内部端口号）、最后更新时间、刷新按钮、GitHub 与主题图标按钮。
  2. 四张概览卡（不旋转卡片本体，数字共基线，副信息固定两行等高）。
  3. **活动额度明细主表**：一张卡内用分段按钮切换 **「按笔明细」/「按到期归批」**（选择记忆在本地），不再上下叠两张重复大表。
     按笔明细按 `seriesCode` 数字倒序，同编号内到期时间晚的在前、再比剩余；无同系列 grant 的活动轮次合并进同一排序，金额显示 `—`、领取时间显示 `--`、不计入合计。
     「按到期归批」按 `expireAt` 归并（未到期快到期在前，已过期最近过期在前），其中「过期未用」列对**未到期批次显示 `—`**，已到期零浪费才显示 `0`。
  4. 底部双栏：**未过期剩余走势**（支持 `24h / 7d / 全部` 切换，按时间范围过滤后降采样到最多 360 点并标注实际时间跨度，不再静默砍最后 200 点；
     横轴在同一天显示 `HH:mm` 自适应刻度；hover 显示精确到秒的观测时间与千分位精确剩余值；支持触屏 pointer 与键盘左右方向键逐点查看）与
     **额度出现记录**（区分新出现、面额原地调整与「启用前已有」汇总）。
- **响应式**：
  - `≤1180px` 底部双栏变单栏；`≤960px` 概览变 2×2（不会出现 3+1 孤卡）。
  - `≤720px` 表格行变成**带字段标签的纸面小卡片**，总额/已用/剩余/有效期/状态/领取时间全部可见（不再用 `nth-child` 藏掉剩余或已用），
    顶栏保留更新时间并换成紧凑两行布局。

## 目录

```text
src/
  cli.ts            入口（serve / once，严格参数校验、单实例复用、优雅停机）
  server.ts         固定 127.0.0.1 本地 HTTP：Host/同源 Origin 校验、安全头、静态资源与 3 个 API
  service.ts        刷新驱动器（单飞合并、401 重签、分域新鲜度与降级、逻辑键分配、有效观测落库）
  client.ts         唯一 HTTP 出口：5 条只读 GET 白名单 + 固定探活，流式超时与字节上限
  aggregate.ts      活动额度口径、逻辑键分配、明细与到期批次聚合、日均回退
  store.ts          node:sqlite 快照库（WAL、事务、逻辑键迁移备份、只读模式）
  config.ts         config.json 读取与状态码文案合并
  stepcode/         路径解析、密钥与 Cookie、端口候选与探活编排、金额与时间解析、严格响应校验
public/             原生 JS + 手写 SVG + 手写 CSS（无框架、无构建）
test/               node --test；fixtures/ 下 real-*.json 为真实响应样本（禁止篡改）
```

## 已知限制

- 依赖「日志 + secret 文件」这套本机机制；StepCode 改成别的认证方式就需要适配（集中在 `secret.ts` + `ports.ts`）。
- 上游没有唯一 grant ID，也没有领取时间字段：
  - 同 `seriesCode + expireAtMs` 若同时存在多笔独立并发 grant，用 `#2` 等后缀按面额就近匹配历史槽位；若上游在同系列同到期下用一笔替换多笔或大幅交叉改面额，槽位归属属于近似匹配。
  - 老库迁移把同 base 首尾观测间隔 ≤10 分钟的面额链视为原地调整合并；若现实中两笔独立 grant 恰好同系列同到期且一消失另一在 10 分钟内紧接着出现，会被合并为同一逻辑键。
  - 明细「领取时间」与出现记录仍是本地观测值；看板停机期间的首次出现无法精确回溯到具体分钟。
- 上游没有额度流水接口，不知道某次消耗具体冲的是哪一笔，可用天数只能用池级净增量与全部额度日序列估算。
- 老 `grant_used_delta` 历史正增量不回溯重算；老 `obs` 迁移默认 `grants_observed = 1`，因此老库在升级后已有 ≥24h 历史观测跨度时会立即用既有增量算出估算，
  但只要估算天数大于最近到期剩余天数，界面仍提示「到期前用不完」而不显示虚高天数；后续新观测起增量账本按稳定逻辑键准确累积。
- `data.db.pre-v2.bak` 只在真正合并遗留三段式 `grant_key` 时，先删除同名旧文件再用 `VACUUM INTO` 覆盖生成一次；已完成迁移的库不会再生成它，
  手工删除后也不会自动重建（确认新库运行正常后可随时手工删除）。
- 上游 `status` / `usableNow` 与活动列表 `state` / `waitReason` / `ineligibleReason` 的业务语义由上游定义，看板只对 bundle 里有出处的码附中文文案。
- 到期时间按浏览器本地时区显示（上游多按东八区自然日到期，其它时区可能差一天）；本机时钟与上游 `serverTime` 差超过 5 分钟时顶部给出提示
  （横幅按错误 → 缓存数据 → 时钟偏差的优先级单条展示，存在 `error` 或 `stale` 横幅时时钟提示让位）。
- macOS 路径按 Electron 约定推断，未在真机实测；Linux 仅作 CI 测试运行环境，不作为完整桌面运行目标保证。
