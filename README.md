# stepcode-egg-usage

StepCode **活动额度**看板（本地只读）：读 StepCode 桌面端的日志定位本地 web 服务端口，用 `web-auth-secret`
现签一枚 HMAC Cookie，只调用白名单里的只读 GET 接口，把活动额度的领取/可用/已用/过期口径、每笔明细与领取时间线展示出来，
并把每次观测落到本地 SQLite 快照。

整体用量（调用次数、模型占比、账户余额、订阅窗口）不在这里重复展示——StepCode 自己的用量面板已经有。

不改 StepCode 安装目录、不碰 Cookie 数据库、不复制登录刷新协议。

## 运行要求

- **Node.js ≥ 22.18**（需要 `.ts` 类型剥离与 `node:sqlite`）
- 没有任何第三方依赖，没有构建步骤
- 目标平台：Windows（已在 Windows 11 + StepCode 1.0.3 上验证）；macOS 路径按 Electron 约定推断，未实测

## 快速开始

```bash
node src/cli.ts                # 起看板并自动打开浏览器（默认 http://127.0.0.1:4780）
node src/cli.ts once           # 取一次数据打印到终端，不起服务
node src/cli.ts once --json    # 输出完整状态 JSON
node src/cli.ts once --dry-run # 只做配置与端口检查，不请求额度接口
```

`npm start` / `npm run once` 等价；`npm test` 跑 `node --test`，`npm run check` 跑测试 + 干跑。

## 状态码标注（内置 + 可覆盖）

上游的状态码（活动列表的 `state` / `waitReason` / `ineligibleReason`、grant 的 `status`）是数字。其中
**有出处的部分已内置中文文案**——从 StepCode 1.0.3 自带界面 bundle 里的活动状态机核对而来：

| 字段 | 码 | 文案 |
| --- | --- | --- |
| campaign.state | 1 | 可领取 |
| campaign.state | 2 | 本批已领完 |
| campaign.state | 3 | 已领取 |
| campaign.state | 4 | 待实名认证 |
| campaign.waitReason | 2 | 本批尚未开抢 |
| grant.status | 2 | 发放完成 |

界面显示「状态 1 · 可领取」这样的形式。**未收录的码**（如当前出现的 `campaign.state=6`）StepCode 自己的
界面也从不引用，含义未知，看板不做猜测：明细状态列只显示看板判定的中文（已用完 / 已过期 / 可用等），
可领活动区显示「状态未知」并把原始码放进悬停提示。

你可以对照 StepCode 界面补充或覆盖：编辑 `%APPDATA%\StepCodeUsageDashboard\labels.json`
（操作者的值优先于内置）：

```json
{
  "campaign": { "state": { "6": "已结束" } },
  "grant": { "status": { "4": "已失效" } }
}
```

保存后点一次刷新即可生效。文件不存在或格式不对时按「只有内置文案」处理。该文件只存状态码文案，不含任何凭证。

常用参数：`--port <n>`（看板自身端口，被占用自动 +1）、`--no-open`、`--log <path>`、`--secret <path>`。

## 数据来源

| 用途 | 路径 |
| --- | --- |
| 本地服务日志（取端口） | `%APPDATA%\StepCode\logs\web-server.log` |
| 认证密钥 | `%USERPROFILE%\.stepcode\web-auth-secret` |
| 看板配置 / 快照库 | `%APPDATA%\StepCodeUsageDashboard\config.json`、`data.db` |

看板只会请求这些只读端点（`src/client.ts` 里写死，只允许 GET、禁止重定向、20s 超时、8MB 上限）：

```
/api/v1/account/plan/usage
/api/v1/account/plan
/api/v1/account/balance
/api/v1/credit-campaigns/grants
/api/v1/credit-campaigns
```

白名单共 5 条，实际请求其中 3 条：`plan/usage`、`grants` 与 `credit-campaigns`（活动列表与领取入口）；
`account/plan`、`account/balance` 仍在白名单里但暂未调用。

端口不能只取日志里最后一条 `starting`：应用每次重启都会新增一条，旧实例可能已退出。实际做法是把候选端口
逆序去重后逐个探活（鉴权发生在路由分发之前，所以未授权永远是 401、未知路径 404），第一个认证通过的才是当前实例。

## 安全声明（重要）

**`web-auth-secret` 是全权凭证，不是只读凭证。** 拿到它就能对本机服务发任何已认证请求，包括起 agent、
开终端、改配置的写接口。因此：

- 「只读」只由**代码白名单**保证：`src/client.ts` 写死上面 5 条 GET 路径，任何调用方都拿不到「随便发一个请求」的能力；
- secret 只在 `src/stepcode/secret.ts` 出现一次，不进日志、不进 `/api/state`、不进错误信息；
- Cookie 每次现签、只存内存、不落盘；401 时丢弃并重签一次；
- 本地服务只监听 `127.0.0.1`，`/api/refresh` 只接受本机页面或无 Origin 的请求；
- 配置文件只存路径/端口/刷新间隔/主题，永不存密钥；
- 快照库只存额度数字、活动名与活动状态码，不含任何凭证。

在受管或公司环境里，读取该密钥可能违反策略；若被禁止，应改用官方只读凭据，**不要绕过策略**。

## 额度口径

只看活动额度（逐笔 grant）；套餐额度与加油包只作为数据保留在 `/api/state` 的 `pools` 里，界面不展示。
整体用量的计算字段（窗口、模型汇总、日序列等）已从 `/api/state` 移除，需要时看 StepCode 自己的用量面板。

- **活动额度按有效期拆分**：只有未过期的 grant 计入"当前可用"；已过期但没用完的部分单独标注。
  上游 `grants.total` 只统计当前有效额度——实测 14 笔发放全部过期后它返回 `"0"`，所以主数字以逐笔求和为准。
- 顶部四个数：**当前可用、累计领取、已用、已过期未用**，关系是：
  累计领取 = 已用（含已过期那部分）+ 已过期未用 + 当前可用。
- 「当前可用」里可能含有未过期但上游标记现在不能用的额度，卡片会用小字标出现在不可用的量。
- 上游没有领取时间字段。看板启用后才出现的额度，只给「两次观测之间」的出现区间；启用前就已经存在的只标「启用前已有」。两者都是本地观测值，界面上不写成领取时间。
- 自动刷新不带 `fresh`（吃服务端 60s 缓存，默认 180s 一次）；手动刷新和回到页面（切回标签页或窗口重新获得
  焦点，60 秒内至多一次）才带 `fresh=1`，且三个只读接口都带。
- 明细按状态与到期排序：可用优先、过期沉底、没有到期时间的排最后；同组内按到期时间倒序（晚到期的在前，
  近似「新领取的在前」），同到期时间再比剩余量。
- **同一 `expireAt` 的多笔归为一个「到期批次」**，只做归并展示，不改变逐笔口径。
- 「还能用几天」= 当前可用 ÷ 近 7 日活动额度自身消耗，属于估算；当前无可用量或近 7 日无消耗时不给天数。
  「近 7 日」指含今天的 7 个自然日，没有记录的日子按 0 计；窗口内活动额度没有消耗时回退为全部额度的
  总消耗，卡片会注明用的是哪种口径。
- 活动列表（`/api/v1/credit-campaigns`）的 `hasAvailableActivity` 是上游的「当前有可领活动」标记；
  `state` / `waitReason` / `ineligibleReason` 是上游数字码，原样展示，不做翻译；
  `labels.json` 里有操作者标注时附带显示标注文案。

## 界面

手绘纸面风格：纸色底 + 墨线卡片 + 硬偏移投影，墨线由种子化 `feDisplacementMap` 抖动生成（只抖描边，不抖文字）。
Latin/数字用自托管的 [Kevin Sans](https://github.com/kevintngo/looseleaf)（MIT），中文用系统楷体；表格数字仍用等宽字体。
浅色纸为默认，深色是「黑板」主题，右上角切换后记住选择。

布局：顶部是活动额度的四张概览卡（当前可用 / 累计领取 / 已用 / 已过期未用），数字用紧凑格式、悬停可看精确值，
「当前可用」卡按近 7 日均耗
估算还能用几天；下面依次是「可领活动」（活动系列、四个上游状态码原样展示、领取入口；显示当前上游码自何时起没变，
没有可领活动时提示上次标记可领的时间，均来自本地观测；有可领活动时卡片高亮、标签页标题加提示）、
每笔活动额度的明细表
（总额、已用、剩余、到期、状态与上游状态码、可用规则、看板首次看到）、按到期时间归并的「到期批次」表，
底部双栏是活动额度剩余走势与额度出现记录。

页脚显示上游时间；本机时钟与上游返回的时间相差超过 5 分钟时会提示「到期判断可能不准」。

## 目录

```text
src/
  cli.ts            入口（serve / once）
  server.ts         127.0.0.1 本地 HTTP：静态资源 + /api/state、/api/refresh、/api/config
  service.ts        刷新编排：端口解析、401 重签重试、降级状态、快照写入
  client.ts         只读白名单客户端
  aggregate.ts      分池、活动额度口径、出现记录
  store.ts          node:sqlite 快照库
  stepcode/         路径解析、密钥与 Cookie、端口探活、金额解析、响应校验
public/             原生 JS + 手写 SVG 图表 + 手绘样式（无框架、无构建）
test/               node --test；fixtures/ 里既有构造样例，也有真实响应（real-*.json）
```

## 已知限制

- 依赖「日志 + secret 文件」这套本机机制；StepCode 改成别的认证方式就需要适配（改动集中在 `secret.ts` + `ports.ts`）。
- 建立快照之前的历史领取时间与每日剩余只能给近似，不能精确回溯。
- 上游没有额度流水接口，所以「某一笔消耗冲的是哪个池」不可知，只能给池级汇总。
- 活动额度的 `status` / `usableNow`、活动列表的 `state` / `waitReason` / `ineligibleReason` 语义都由上游定义，
  看板原样展示（明细里附原始状态码方便对照），不做业务判断；`verifyUrl` 只有 http(s) 地址才会渲染成链接。
- 到期批次只是按 `expireAt` 归并；上游没有单笔领取时间字段，批次也还原不出单笔领取时刻。
- 系列编号（`seriesCode`）形如 `2026-1209`，但它不是领取日，也不是到期日（实测编号 1208～1218 的额度都在
  12-06 到期）。看板原样展示，不解释含义。
- 到期日期按浏览器本地时区显示。上游按东八区自然日到期，其它时区的用户可能差一天。
- 本地快照用 `seriesCode|expireAt|creditTotal` 当作一笔额度的标识，因为上游没有唯一 ID。上游若改了同一笔的
  到期时间或总额，看板会把它当成新的一笔。
