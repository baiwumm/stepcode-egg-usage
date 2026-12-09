# 修复与功能清单

> 2026-12-09 根据 `b076ab6` 的代码和当时的真实数据整理，供后续逐项执行。
> 文中的行号会偏移，定位以函数名和字符串为准。
> A、B 两组的代码片段和验收数值，以及 C1 的删除，已在仓库之外的临时副本上照本清单实际跑通过一遍（原有测试加清单要求新增的测试全过，前端用假 DOM 渲染核对过）。C2–C4 没有单独验证。

## 执行规则（先读完这一节再动手）

1. **顺序**：A → B → C → D，组内从上到下，一次只做一项。
2. **每项的收尾动作**，四步做完才能开始下一项：
   1. `npm run check` 通过；
   2. 把该项标题下面的 `- [ ]` 改成 `- [x]`；
   3. 本地提交；
   4. 确认没有把不该提交的文件带进去。
3. **不要 `git push`，不要改写历史**。推送等操作者下指令。
4. **D 组每一项都要先确认**：它们会改变 `AGENTS.md` 写明的口径或硬性约束。动手前向操作者说明该项要改什么，得到明确同意再做；没确认就在该项下面写一行「待确认」，跳过，继续下一项。
5. **文档同步**：每项「文档」小节列出的段落必须改。`AGENTS.md` 只改清单点名的那一句。
6. **提交信息**：按 `AGENTS.md`「提交规范」写。每项的「提交标题」是建议，可以微调；AI trailer 的身份按本次会话实际运行的产品写，不要照抄 `git log` 里的历史提交。第一次提交时把本文件一并加入。
7. **一直要守的**：不新增依赖、不引入构建步骤；新增样式只用 `public/theme.css` 里已有的变量；不改 `test/fixtures/real-*.json`；不猜上游状态码的含义；不读、不打印 `web-auth-secret`；不手工修改或删除看板的 `data.db`；不自行删除本文件。
8. **前端没有单测**。改过 `public/` 下的文件后先跑一遍语法检查，再起看板（`node src/cli.ts --no-open`，地址见终端输出）用眼睛看一遍：
   ```bash
   for f in public/*.js; do node --check "$f"; done
   ```
   起看板会像平时一样往真实快照库写观测，这是正常行为。
   页面如果出现「连不上看板自身的本地服务」，而小字是 JS 报错（例如 `xxx is not a function`），那是渲染代码写错了，不是连接问题：`load` 把渲染异常也归到了这个提示里。
9. **清单和代码对不上时**（行号偏移、已经被改过）：以代码现状为准，先读懂再改。拿不准就停下来问，不要猜。
10. **代码片段的缩进**：为了排版，有的代码块比文件里少缩进一层（两格）。贴回去时按周围代码对齐，不要把整个文件的重排带进提交。

## 背景事实（已核对）

- `test/fixtures/real-grants.json`：14 笔，`name` 全是空串，`status` 全是 4，`usableNow` 全是 false，`nextUsableAt` 全是 `"0"`，上游 `total` 全是 `"0"`。到期时间只有 12-02、12-03、12-06 三天。
- 本机快照库里 14 笔的 `first_seen_ms` 全部等于 `2026-12-08 16:29:50`，也就是看板第一次启动的时刻。所以 A1 做完后，时间线应该只有一张「看板启用前已有 · 14 笔」的卡。
- 系列编号（如 `2026-1209`）不是领取日，也不是到期日：编号 1208～1218 的 11 笔都在 12-06 23:59:59 到期。
- 上游过期后不会把剩余清零：`2026-1218` 过期后仍剩 177,382,592。
- `test/fixtures/real-plan-usage.json`：`subscribed` 为 false，没有 `credit` / `topupCredit`，`usage.days` 有断档（11-26～11-29 没有记录）。
- 基线：`npm test` 51 个用例全过。

---

## A. 修复

## A1. 时间线改为「额度出现记录」，不再冒充领取时间

- [x] A1 已完成

**问题**

- 「领取时间线」每张卡的时间是 `grant_obs.first_seen_ms`，即看板第一次看到这笔额度的时刻。看板首次启动时已经存在的额度，这个值全部等于启动时刻，逐条列出来就成了「12-08 16:29 领了二十多亿」。
- 卡片对已过期的额度写「到期 12-06」，是将来时，还排在「首次观测 12-08」后面，时间倒挂。
- `renderTimeline` 里 `slice(0, 12)` 只显示 12 条，其余不提示。
- 明细表「首次观测（本地）」一列，14 行是同一个值。

**改法**

1. `src/store.ts`
   - `SCHEMA` 末尾加一张键值表：
     ```sql
     create table if not exists store_meta (
       key text primary key,
       value text not null
     );
     ```
   - `record()`：进入事务后、写 `obs` 之前，先落一行「首次观测时刻」。老库迁移时要沿用已有的最早观测，不能取这次的 `atMs`：
     ```ts
     // 首次观测时刻只写一次；老库迁移时沿用 obs 里最早的记录
     this.db
       .prepare(
         `insert into store_meta (key, value)
          values ('first_observed_at_ms', cast(coalesce((select min(at_ms) from obs), ?) as text))
          on conflict(key) do nothing`,
       )
       .run(atMs);
     ```
   - `meta()`：`firstObservedAtMs` 优先读 `store_meta` 这一行，读不到再退回 `min(at_ms)`，兼容还没写入这一行的老库。`observationCount` 和 `lastObservedAtMs` 不变。
   - `ClaimEvent` 改名 `AppearanceEvent`，加两个字段：
     ```ts
     export interface AppearanceEvent {
       grantKey: string;
       name: string;
       seriesCode: string;
       creditTotal: number;
       expireAtMs?: number;
       firstSeenMs: number;
       /** 看板第一次落库的观测里就已经有这笔：实际出现时间更早，只能给上界 */
       preExisting: boolean;
       /** 这笔出现之前的上一次观测时刻，用来表达「两次观测之间」 */
       prevObsAtMs?: number;
     }
     ```
   - `claimTimeline()` 改名 `appearances()`，SQL 带出上一条观测，注释改成「额度出现记录：按首次观测时间倒序」：
     ```sql
     select g.grant_key, g.series_code, g.name, g.credit_total, g.expire_at, g.first_seen_ms,
            (select max(o.at_ms) from obs o where o.at_ms < g.first_seen_ms) as prev_obs_ms
       from grant_obs g
      order by g.first_seen_ms desc, g.credit_total desc
      limit ?
     ```
     映射时加 `preExisting = firstSeenMs <= meta().firstObservedAtMs`（没有 `firstObservedAtMs` 时为 `false`），`prev_obs_ms` 非空时带出 `prevObsAtMs`。
   - 类注释里「『grant 首次观测时间 ≈ 领取时间』就是靠 `grant_obs.first_seen_ms` 得来的」这句改掉：首次观测时间只是看板第一次看到的时刻，不是领取时间。

2. `src/aggregate.ts`
   - `GrantRow` 加 `preExisting?: boolean`，注释里的「≈ 领取时间」删掉（同上，首次观测不是领取时间）。
   - `buildGrantRows` 加第 4 个参数 `firstObservedAtMs?: number`，行里加：
     ```ts
     ...(seen && firstObservedAtMs !== undefined ? { preExisting: seen.firstSeenMs <= firstObservedAtMs } : {}),
     ```

3. `src/service.ts`
   - `DashboardState.claimTimeline` 改名 `appearances`，类型换成 `AppearanceEvent[]`。`emptyState` 和 `doRefresh` 里的 `claimTimeline: this.store.claimTimeline()` 改为 `appearances: this.store.appearances()`。
   - `buildGrantRows(observationGrants, refreshedFirstSeen, now)` 改为 `buildGrantRows(observationGrants, refreshedFirstSeen, now, this.store.meta().firstObservedAtMs)`。

4. `public/index.html`
   - 面板标题「领取时间线」→「额度出现记录」；`#timeline-hint` 的默认文案「来自本地快照」→「看板首次看到每笔额度的时刻，不是领取时间」；所在 `section` 的 `aria-label`「走势与领取时间线」→「走势与出现记录」。
   - 明细表表头「首次观测（本地）」→「看板首次看到」，`title` 改为「看板第一次看到这笔额度的时间。写『启用前已有』的，在看板启用前就存在，实际领取时间更早；上游没有领取时间字段」。

5. `public/app.js`
   - `renderTimeline` 整个函数替换为：
     ```js
     /** 额度出现记录：时间是看板首次看到该笔额度的时刻，不是领取时间（上游没有领取时间字段） */
     function renderTimeline(data) {
       const events = data.appearances || [];
       const box = $("timeline");
       const limitNote = events.length >= 60 ? " · 只显示最近 60 条" : "";
       $("timeline-hint").textContent = data.meta?.observationCount
         ? `${data.meta.observationCount} 次观测 · 时间是看板首次看到该笔额度的时刻，不是领取时间${limitNote}`
         : `来自本地快照${limitNote}`;
       if (events.length === 0) {
         box.innerHTML = `<div class="empty" style="padding:28px">${EMPTY_DOODLE}<div class="empty__sub">还没有记录。之后新出现的额度会列在这里，并给出出现的时间段。</div></div>`;
         return;
       }

       const expiryText = (expireAtMs) => {
         if (!expireAtMs) return "无到期时间";
         return expireAtMs <= Date.now() ? `已于 ${Fmt.dateOnly(expireAtMs)} 过期` : `${Fmt.dateOnly(expireAtMs)} 到期`;
       };
       const preExisting = events.filter((event) => event.preExisting);
       const appeared = events.filter((event) => !event.preExisting);

       const cards = appeared.map((event) => {
         // 两次观测间隔不到 1 分钟时，区间没有信息量
         const when = !event.prevObsAtMs
           ? `首次看到 ${Fmt.dateTime(event.firstSeenMs)}`
           : event.firstSeenMs - event.prevObsAtMs < 60_000
             ? "在不到 1 分钟的两次观测之间出现"
             : `在 ${Fmt.dateTime(event.prevObsAtMs)} ～ ${Fmt.dateTime(event.firstSeenMs)} 之间出现`;
         return `<div class="tl-item">
           <div class="tl-item__top">
             <span class="tl-item__time">${Fmt.dateTime(event.firstSeenMs)}</span>
             <span class="tl-item__amount">+${Fmt.credits(event.creditTotal)}</span>
           </div>
           <div class="tl-item__name">${Fmt.escapeHtml(event.name)}</div>
           <div class="tl-item__sub">${when} · ${expiryText(event.expireAtMs)}</div>
         </div>`;
       });

       // 看板启用前就存在的归成一张卡：它们的「首次观测」只是启动时刻，逐条列会被读成一次领取
       if (preExisting.length > 0) {
         const total = preExisting.reduce((sum, event) => sum + event.creditTotal, 0);
         const codes = preExisting.map((event) => event.seriesCode).join(", ");
         cards.push(`<div class="tl-item" title="${Fmt.escapeHtml(codes)}">
           <div class="tl-item__top">
             <span class="tl-item__amount">共 ${Fmt.compact(total)}</span>
           </div>
           <div class="tl-item__name">看板启用前已有 · ${Fmt.count(preExisting.length)} 笔</div>
           <div class="tl-item__sub">领取时间不晚于 ${Fmt.dateTime(data.meta?.firstObservedAtMs)}，实际更早</div>
         </div>`);
       }
       box.innerHTML = cards.join("");
     }
     ```
     不再 `slice(0, 12)`：`.timeline` 本身有 `max-height` 和滚动条。复用现有 `.tl-item*` 类，不新增样式。
   - `renderGrants` 的最后一列改成：
     ```js
     <td class="cell-name__sub" title="看板第一次看到这笔额度的时间，不是领取时间">${
       grant.preExisting ? "启用前已有" : grant.firstSeenMs ? Fmt.dateTime(grant.firstSeenMs) : "首次观测中"
     }</td>
     ```

**验收**

- `test/store.test.ts` 新增「首次观测里已有的额度标为启用前已存在」：先写一笔观测（grant A，`atMs = 1000`），再写第二笔（A + B，`atMs = 5000`）。断言 `meta().firstObservedAtMs === 1000`；`appearances()` 里 A 的 `preExisting` 为 `true` 且没有 `prevObsAtMs`，B 的 `preExisting` 为 `false` 且 `prevObsAtMs === 1000`。
- `test/store.test.ts` 新增「老库迁移沿用最早的观测」：写一笔 `atMs = 1000` 的观测，用 `db["db"].exec("delete from store_meta")` 模拟老库，再写 `atMs = 9000`。断言 `meta().firstObservedAtMs === 1000`。
- `test/store.test.ts`「裁剪保留最近窗口」补一条断言：`obs` 被裁剪后 `meta().firstObservedAtMs` 不变。
- `test/aggregate.test.ts`：`buildGrantRows` 传入 `firstObservedAtMs` 后 `preExisting` 正确。
- 现有测试里的 `claimTimeline` 全部改名。
- 起看板核对：时间线只有一张「看板启用前已有 · 14 笔」的卡；明细表最后一列 14 行都是「启用前已有」。

**文档**

- `README.md`「额度口径」里这一条：
  > 活动额度的"领取时间"来自本地快照的首次观测时间（`grant_obs.first_seen_ms`），是观测值而非接口字段，界面上有标注。

  改为：
  > 上游没有领取时间字段。看板启用后才出现的额度，只给「两次观测之间」的出现区间；启用前就已经存在的只标「启用前已有」。两者都是本地观测值，界面上不写成领取时间。
- `README.md`「界面」里的「领取时间线」→「额度出现记录」。
- `AGENTS.md` 第 7 条里这一句：
  > 活动额度的「领取时间」来自快照首次观测（`grant_obs.first_seen_ms`），是观测值，界面上要标注。

  改为：
  > 上游没有领取时间字段：看板启用后才出现的额度只给「两次观测之间」的出现区间，启用前已存在的只标「启用前已有」；两者都是观测值，界面不得写成领取时间。

**提交标题**：`fix: show first observations as appearance windows instead of claim times`

## A2. 明细状态：补「已用完」，去掉「未生效」的猜测，带上上游状态码

- [x] A2 已完成

**问题**

- `grantStatus` 的兜底文案是「未生效」。未过期、`usableNow` 为 false、没有 `nextUsableAt` 的额度都落到这里，可它也可能是限时段可用，甚至已经用完。
- 明细表的「状态」完全由 `expireAt` 推出来，接口返回的 `status`（真实数据全是 4）解析了却没展示，没法拿 StepCode 自己的界面对照。
- 批次表有「已用完」，明细表没有；批次表的「已过期」不看是否已用完，两张表不一致。

**改法**

1. `src/aggregate.ts`
   - 加一个展示分类。它只依据剩余量、到期时间和上游 `usableNow`，不解释上游状态码：
     ```ts
     /** 明细状态：由剩余量、到期时间和上游 usableNow 推出的展示分类 */
     export type GrantState = "used-up" | "expired" | "usable" | "scheduled" | "unavailable";

     function grantStateOf(grant: Grant, expired: boolean): GrantState {
       // 上游过期后不会把剩余清零（real-grants.json 的 2026-1218 过期后仍剩 1.77 亿），剩余为 0 就是用完了
       if (grant.creditResidual <= 0) return "used-up";
       if (expired) return "expired";
       if (grant.usableNow) return "usable";
       if (grant.nextUsableAtMs !== undefined) return "scheduled";
       return "unavailable";
     }
     ```
   - `GrantRow` 加 `status: number | null` 和 `state: GrantState`，删掉没人用的 `touched`。
   - `buildGrantRows` 里先把 `expired` 算成局部变量，行里加 `status: grant.status` 和 `state: grantStateOf(grant, expired)`。
   - `GrantBatch` 加 `usableResidual: number`（批次内未过期且上游标记 `usableNow` 的剩余）。`buildGrantBatches` 里初始化为 0，循环里加一行 `if (!expired && grant.usableNow) batch.usableResidual += grant.creditResidual;`。

2. `public/app.js`
   - `grantStatus` 整个函数替换为：
     ```js
     /** 状态文案。state 由服务端按剩余量、到期时间和上游 usableNow 推出；上游状态码原样附在后面 */
     function grantStatus(grant) {
       const fallback = { text: "暂不可用", tone: "chip--mute" };
       const item = {
         "used-up": { text: "已用完", tone: "chip--mute" },
         expired: { text: "已过期", tone: "chip--mute" },
         usable: { text: "可用", tone: "chip--ok" },
         scheduled: { text: `${Fmt.relativeDays(grant.nextUsableAtMs)}可用`, tone: "chip--warn" },
         unavailable: fallback,
       }[grant.state] ?? fallback;
       const upstream =
         grant.status === null || grant.status === undefined
           ? ""
           : ` <span class="cell-name__sub" title="接口返回的原始状态码，含义由上游定义">上游状态 ${Fmt.escapeHtml(grant.status)}</span>`;
       return `<span class="chip ${item.tone}">${item.text}</span>${upstream}`;
     }
     ```
   - `renderBatches` 的状态改成和明细表同一顺序：先看是否用完，再看是否过期，再看现在有没有能用的。有余额但没有一笔现在能用的批次，原来显示「可用」，改后显示「暂不可用」：
     ```js
     const status =
       batch.grantedTotal - batch.grantedUsed <= 0
         ? `<span class="chip chip--mute">已用完</span>`
         : batch.expired
           ? `<span class="chip chip--mute">已过期</span>`
           : batch.usableResidual > 0
             ? `<span class="chip chip--ok">可用</span>`
             : `<span class="chip chip--mute">暂不可用</span>`;
     ```
   - `renderBatches` 的「笔数」单元格加上系列编号，鼠标悬停能看到这一批包含哪些系列：
     ```js
     <td class="num" title="${Fmt.escapeHtml(batch.seriesCodes.join(", "))}">${Fmt.count(batch.grantCount)}</td>
     ```

3. `public/index.html`：明细表（`#grants-table`）的「状态」表头加 `title="由剩余量、到期时间和上游 usableNow 推出；「上游状态」是接口原始数字码"`。批次表的同名表头不动。

**验收**

- `test/aggregate.test.ts` 新增一个用例，构造五笔额度，断言 `state` 依次是 `used-up`、`expired`、`usable`、`scheduled`、`unavailable`，且 `status` 原样带出：
  - `used`：`creditResidual: "0"`，到期时间在过去，`status: 4`
  - `expired`：`creditResidual: "90"`，到期时间在过去，`status: 4`
  - `usable`：`usableNow: true`，到期时间在未来，`status: 2`
  - `scheduled`：`usableNow` 为 false，`nextUsableAt` 在未来，`status: 3`
  - `unavailable`：`usableNow` 为 false，没有 `nextUsableAt`，`status: 5`
- `test/fixtures/grants.json` 里 `campaign-2025-old` 那笔 `status: 2` 应原样出现在行里。
- `test/aggregate.test.ts` 新增：两笔同一天到期、都未过期，一笔 `usableNow`（剩余 60）、一笔不可用（剩余 40），断言批次的 `remaining` 是 `100`、`usableResidual` 是 `60`。
- 起看板核对：真实数据下 13 笔显示「已用完 · 上游状态 4」，`2026-1218` 显示「已过期 · 上游状态 4」；批次表里用完的三批显示「已用完」。

**文档**

- `README.md`「界面」里明细表括号内的列清单补上「上游状态码」。
- `README.md`「已知限制」里关于 `status` / `usableNow` 的那条补一句：界面同时展示原始状态码，方便对照。

**提交标题**：`fix: derive grant status from remaining credit and show the upstream code`

## A3. 「当前可用」标注其中现在不能用的量

- [x] A3 已完成

**问题**

未过期的额度不论 `usableNow` 是否为 true 都计入「当前可用」。限时段可用（如仅周末）的额度会被算成立刻能用。

**改法**：口径不变，只加一个小字说明。

1. `src/aggregate.ts`
   - `CampaignTotals` 加 `usableResidual: number`（注释：未过期且上游标记 `usableNow` 的剩余）。
   - `campaignTotals`：列表为空的分支里 `usableResidual` 取 `total.creditResidual`；逐笔循环里 `if (grant.usableNow)` 那一处同时累加 `usableResidual`。
   - `PoolView` 加 `usableResidual?: number`，`buildPools` 的活动池带上它。
2. `public/app.js`：`campaignNote` 加第 5 个参数 `usableResidual`，`renderCampaign` 调用时传 `pool?.usableResidual`：
   ```js
   /** 「当前可用」卡的说明：有效期内的笔数 + 暂不可用量 + 按近 7 日总消耗估算还能用几天 */
   function campaignNote(usable, usableCount, grantCount, daysLeft, usableResidual) {
     if (grantCount === 0) return "还没有活动额度";
     const held =
       usableResidual !== undefined && usable - usableResidual > 0 ? ` · 其中 ${Fmt.compact(usable - usableResidual)} 暂不可用` : "";
     const base = `${usableCount}/${grantCount} 笔仍在有效期${held}`;
     if (usable <= 0) return `${base} · 当前无可用量`;
     if (daysLeft === undefined) return `${base} · 近 7 日无消耗，暂不估算`;
     return `${base} · 按近 7 日总消耗估算还能用 ${fmtDays(daysLeft)} 天`;
   }
   ```

**验收**

- `test/aggregate.test.ts`「池分开展示」补断言：`beforeExpiry` 时活动池的 `usableResidual` 是 `1299999.5`（前两笔可用，第三笔不可用）。
- `test/aggregate.test.ts`「真实 grants」补断言：`totals?.usableResidual === 0`。

**文档**：`README.md`「额度口径」加一条：「当前可用」里可能含有未过期但上游标记现在不能用的额度，卡片会用小字标出现在不可用的量。

**提交标题**：`fix: flag credits that are valid but not usable yet`

## A4. 「近 7 日均耗」按自然日计算

- [x] A4 已完成

**问题**

`buildBurn` 用 `sorted.slice(-count)` 取的是最后 7 **条记录**。`usage.days` 有断档时，窗口会跨更多天，没有记录的日子被跳过，均耗偏大，「还能用几天」偏短。真实样本里，按记录算与按自然日算相差明显。

**改法**

`src/aggregate.ts` 的 `buildBurn` 改成从今天往前数自然日，没有记录的日子按 0 计：

```ts
export function buildBurn(days: DailyUsage[], now = Date.now()): BurnView {
  const today = localDateString(now);
  const sorted = [...days].sort((left, right) => left.date.localeCompare(right.date));
  const todayCredit = sorted.find((day) => day.date === today)?.credit ?? 0;
  const byDate = new Map(sorted.map((day) => [day.date, day.credit]));
  /** 含今天的近 count 个自然日的日均；没有记录的日子按 0 计 */
  const average = (count: number): number => {
    if (sorted.length === 0) return 0;
    const cursor = new Date(now);
    cursor.setHours(0, 0, 0, 0);
    let sum = 0;
    for (let index = 0; index < count; index += 1) {
      sum += byDate.get(localDateString(cursor.getTime())) ?? 0;
      cursor.setDate(cursor.getDate() - 1);
    }
    return sum / count;
  };
  return { avg7: average(7), avg30: average(30), todayCredit };
}
```

**验收**

- `test/aggregate.test.ts`「日均消耗与今日消耗」的 `avg7` 断言从 `20` 改为 `60 / 7`（12-06、12-07、12-08 三天共 60，摊到 7 天），`todayCredit` 仍是 `30`。
- 新增断言：只有 12-01（70）和 12-08（30）两天有记录时，`avg7` 是 `30 / 7`。
- 新增断言：用 `real-plan-usage.json`、`now` 取 `2026-12-08 12:00`，`Math.round(avg7) === 115_319_579`。

**文档**

- `README.md`「额度口径」的「还能用几天」一条补上：「近 7 日」指含今天的 7 个自然日，没有记录的日子按 0 计；均耗取的是全部额度的总消耗。

**提交标题**：`fix: average daily burn over calendar days`

## A5. 回到页面时带 `fresh=1` 刷新

- [x] A5 已完成

**问题**

`AGENTS.md` 第 8 条和 README 都写了「窗口聚焦才带 `fresh=1`」，但 `public/app.js` 的 `init()` 里只有点击刷新和定时轮询，没有聚焦监听。

**改法**

`public/app.js`：`POLL_MS` 下面加 `const FRESH_MIN_GAP_MS = 60_000;`，`init()` 里的监听改成：

```js
    // 手动刷新、回到页面才带 fresh=1；回到页面 60 秒内至多一次，避免来回切标签页时反复打上游
    let lastFreshAt = 0;
    const refreshOnReturn = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastFreshAt < FRESH_MIN_GAP_MS) return;
      lastFreshAt = Date.now();
      void load(true);
    };
    $("refresh").addEventListener("click", () => {
      lastFreshAt = Date.now();
      void load(true);
    });
    document.addEventListener("visibilitychange", refreshOnReturn);
    window.addEventListener("focus", refreshOnReturn);
```

同时删掉 `init()` 末尾那段 `window.matchMedia("(prefers-color-scheme: light)").addEventListener(...)`：`initTheme` 总会写入 `localStorage`，回调里的条件恒为 false，是空操作。

**验收**

- 语法检查通过；起看板后切到别的标签页再切回来，浏览器网络面板里能看到一次 `POST /api/refresh`。一分钟内反复切换只触发一次。
- 点「刷新」始终会刷新，不受 60 秒限制。

**文档**：`README.md`「额度口径」的刷新语义一句改为「自动刷新不带 `fresh`（吃服务端 60s 缓存，默认 180s 一次）；手动刷新和回到页面（切回标签页或窗口重新获得焦点，60 秒内至多一次）才带 `fresh=1`」。

**提交标题**：`fix: refresh with fresh=1 when the page becomes visible again`

## A6. 可领活动：完整展示上游码，有可领活动时醒目提示

- [x] A6 已完成

**问题**

- 每个活动只显示「状态 6 · 1 个活动页」。`activityType` 没展示，`waitReason` / `ineligibleReason` 为 0 时被隐藏。
- `hasAvailableActivity` 变成 true 时只有提示文字变一下。这是看板最该提醒用户的一件事。

**改法**

1. `public/app.js` 的 `renderCampaigns`
   - 函数开头加高亮和标签页标题：
     ```js
     $("campaigns-card").classList.toggle("is-live", available);
     document.title = available ? "有可领活动 · StepCode 活动额度看板" : "StepCode 活动额度看板";
     ```
   - 列表最上面（空态分支也要）放一条提示：
     ```js
     const liveStrip = available ? `<div class="campaigns-live">上游标记现在有可领活动，领取后点「刷新」查看</div>` : "";
     ```
   - 状态码全部原样展示（包括 0）。非 0 的等待 / 未达标原因沿用现在的警示色：
     ```js
     const chip = (label, value, tone) =>
       value === null || value === undefined
         ? ""
         : `<span class="chip ${value ? tone : "chip--mute"}">${label} ${Fmt.escapeHtml(value)}</span>`;
     const chips = [
       chip("状态", activity.state, "chip--mute"),
       chip("等待原因", activity.waitReason, "chip--warn"),
       chip("未达标原因", activity.ineligibleReason, "chip--bad"),
       chip("类型", activity.activityType, "chip--mute"),
     ].join(" ");
     ```
     `templates` 那段（「N 个活动页」）保留。
2. `public/styles.css` 的 `.campaigns` 规则后面加：
   ```css
   /* 有可领活动：墨线换成琥珀色，提示条放在列表最上面 */
   .card.is-live::before {
     border-color: var(--amber);
   }

   .card.is-live {
     box-shadow: 5px 6px 0 var(--ink-shadow-strong);
   }

   .campaigns-live {
     margin-bottom: 10px;
     padding: 9px 12px;
     font-size: 12.5px;
     font-weight: 700;
     color: var(--text);
     background: var(--btn-face);
     border: 1.5px dashed var(--amber);
     border-radius: var(--radius-sm);
   }
   ```

**验收**

- 语法检查通过；起看板核对：真实数据下活动卡显示「状态 6 · 等待原因 0 · 未达标原因 0 · 类型 1 · 1 个活动页」，没有高亮。
- 高亮分支没法用真实数据触发，手工验证：临时把 `const available = ...` 改成 `true`，看一眼提示条、墨线颜色、标签页标题，然后改回去。

**文档**：`README.md`「界面」里「可领活动」一句补上：四个上游码原样展示；有可领活动时卡片高亮、标签页标题加提示。

**提交标题**：`feat: highlight claimable campaigns and show every upstream code`

---

## B. 功能

## B1. 记录活动状态的变化

- [x] B1 已完成

**问题**

「状态 6」是上游数字码，看板不猜含义。但看板每次刷新都在观测它，可以把「这个码从什么时候起没变过」「上次标记可领是什么时候」记下来，这是不猜语义也能给出的信息。

**改法**

1. `src/store.ts`
   - `SCHEMA` 加表：
     ```sql
     create table if not exists campaign_state (
       series_code text not null,
       at_ms integer not null,
       activity_type integer,
       state integer,
       wait_reason integer,
       ineligible_reason integer,
       has_available integer not null,
       primary key (series_code, at_ms)
     );
     ```
   - `Observation` 加两个可选字段：`campaigns?: CampaignActivity[]`（类型来自 `./stepcode/shape.ts`）和 `campaignsAvailable?: boolean`。
   - `record()` 的事务里，对每个活动查它最新的一行；`activity_type`、`state`、`wait_reason`、`ineligible_reason`、`has_available` 五个值都相同就不写，否则插入一行。只在变化时写入，不需要裁剪。
   - 加两个查询：
     - `campaignStateSince(): Array<{ seriesCode: string; sinceMs: number }>`：每个系列最新一行的 `at_ms`，即当前这组码首次被看到的时刻。
     - `lastAvailableAtMs(): number | undefined`：`has_available = 1` 的行里最大的 `at_ms`。
2. `src/service.ts`
   - `record()` 调用里带上 `campaigns: campaigns?.activities` 和 `campaignsAvailable`；调用条件加上「活动列表非空」。
   - `campaigns.activities` 的类型改成 `Array<CampaignActivity & { sinceMs?: number }>`，按系列把 `sinceMs` 挂上去；`campaigns` 里加 `lastAvailableAtMs?: number`。
3. `public/app.js` 的 `renderCampaigns`
   - 「状态」那枚码加 `title="自 ${Fmt.dateTime(activity.sinceMs)} 起没变过"`（有 `sinceMs` 时）。
   - 没有可领活动且有 `lastAvailableAtMs` 时，`campaigns-hint` 末尾加「 · 上次标记可领 {Fmt.dateTime(...)}」。

**验收**

- `test/store.test.ts` 新增：同一活动写三次观测，前两次码相同、第三次 `state` 变了且 `campaignsAvailable` 为 true。断言 `campaign_state` 只有两行；`campaignStateSince()` 返回第三次的 `atMs`；`lastAvailableAtMs()` 也是第三次的 `atMs`。
- `test/service.test.ts`「活动列表与领取批次」补断言：`state.campaigns.activities[0]?.sinceMs` 是数字。
- 起看板核对：活动卡鼠标悬停「状态 6」能看到起始时间。

**文档**

- `README.md`「界面」：可领活动显示当前上游码自何时起没变，没有可领活动时提示上次标记可领的时间（来自本地观测）。
- `README.md`「安全声明」里「快照库只存额度数字与活动名」补上「与活动状态码」。

**提交标题**：`feat: record campaign state transitions`

## B2. 显示上游时间，时钟偏差过大时提示

- [x] B2 已完成

**问题**

grants 响应里的 `serverTime` 解析成了 `serverTimeMs`，但没有任何地方使用。「已过期」是用本机时钟判断的，本机时钟不准时判断也会不准，而用户看不出来。

**改法**

1. `src/aggregate.ts` 加纯函数：
   ```ts
   /** 本机时钟与响应里 serverTime 的差（毫秒，正数表示本机快）。serverTime 是秒级时间戳，1 秒内的差属正常。 */
   export function clockSkewMs(serverTimeMs: number | undefined, now: number): number | undefined {
     if (serverTimeMs === undefined) return undefined;
     return now - serverTimeMs;
   }
   ```
2. `src/service.ts`：`DashboardState.meta` 加 `upstreamTimeMs?: number` 和 `clockSkewMs?: number`。**只在本次 grants 请求成功且解析成功时**计算：在 `grantsSettled.status === "fulfilled"` 且 `parseGrants` 没抛错的分支里记一个标记，用这个标记决定是否取 `grants.serverTimeMs`。失败时沿用的旧数据不能拿来比时间。
3. `public/app.js`
   - `renderFoot`：有 `meta.upstreamTimeMs` 时加一段「上游时间 {Fmt.time(...)}」。
   - `renderConnection` 的最后一个 `else` 前面加一个分支：`Math.abs(data.meta?.clockSkewMs ?? 0) > 5 * 60_000` 时显示警告。标题「本机时间与上游返回的时间相差较大，到期判断可能不准」，小字「相差 N 分钟，可能是本机时钟不准，也可能是上游数据过期」。后半句不能省：上游数据过期时也会触发这个提示。

**验收**

- `test/aggregate.test.ts`：`clockSkewMs(1000, 1000) === 0`、`clockSkewMs(undefined, 1000) === undefined`、`clockSkewMs(1000, 310_000) === 309_000`。
- 起看板核对：页脚出现上游时间，没有警告。

**文档**：`README.md`「界面」末尾补一句：页脚显示上游时间，本机时钟与上游相差超过 5 分钟时给出提示。

**提交标题**：`feat: surface upstream time and warn on clock skew`

## B3. 概览卡悬停显示精确值

- [x] B3 已完成

**问题**

概览卡用紧凑格式（「28 亿」「26.23 亿」）。三个数各自舍入后，屏幕上相加不一定严格等于第四个，而口径要求「累计领取 = 已用 + 已过期未用 + 当前可用」自洽。

**改法**：`public/app.js` 的 `renderCampaign`，给每个 `.stat__value` 加 `title`，内容是该卡的精确值（`Fmt.credits(原始数字)`）。`items` 里每一项补一个 `exact` 字段存原始数字。

**验收**：语法检查通过；起看板核对：「累计领取」悬停显示 `2,800,500,000`。

**文档**：`README.md`「界面」的布局段落补半句：概览卡悬停可看精确值。

**提交标题**：`feat: show exact values on hover in the summary cards`

---

## C. 清理（不改变行为）

## C1. 前端死代码

- [x] C1 已完成

上一轮把看板聚焦到活动额度后，这些代码已经没有调用方。

1. `public/charts.js`：删除 `bar`，以及只被它用到的 `roughBarPath`、`tipHtml`、`xLabels`；导出改成 `window.Charts = { area }`；文件头注释里的「柱状图 + 面积图」改成「面积图」。`yAxis`、`niceMax`、`roughPath` 等仍被 `area` 使用，保留。
2. `public/format.js`：删除 `yuan`、`yuanFormat`、`relativeFromNow`，以及 `window.Fmt` 里对应的三个键。

**验收**：`grep -n "Charts.bar\|Fmt.yuan\|relativeFromNow" public/` 没有结果；语法检查通过；起看板核对走势图正常、数字格式不变。

**提交标题**：`refactor: drop unused chart and format helpers`

## C2. 后端小清理

- [x] C2 已完成

- `src/service.ts`：`readOnlyPaths` 的五条路径在 `emptyState` 和 `doRefresh` 里各写了一遍，提成模块级常量 `READ_ONLY_PATHS`，两处引用。

**验收**：`npm run check` 通过，`/api/state` 输出不变。

**提交标题**：`refactor: define the read-only path list once`

## C3. README「已知限制」补三条

- [x] C3 已完成

在 `README.md`「已知限制」末尾加：

- 系列编号（`seriesCode`）形如 `2026-1209`，但它不是领取日，也不是到期日（实测编号 1208～1218 的额度都在 12-06 到期）。看板原样展示，不解释含义。
- 到期日期按浏览器本地时区显示。上游按东八区自然日到期，其它时区的用户可能差一天。
- 本地快照用 `seriesCode|expireAt|creditTotal` 当作一笔额度的标识，因为上游没有唯一 ID。上游若改了同一笔的到期时间或总额，看板会把它当成新的一笔。

**提交标题**：`docs: expand the known limitations`

## C4. 测试跑完清理临时目录（低优先级，未在副本上验证）

- [x] C4 已完成

**问题**

`test/store.test.ts`、`test/service.test.ts`、`test/secret.test.ts` 用 `mkdtempSync` 建临时目录，跑完不删。每跑一次 `npm test` 会在系统临时目录留下 12 个 `scu-store-*` / `scu-service-*` / `scu-secret-*`，越积越多。

**改法**

给建了目录的用例回调加上 `t` 参数，创建之后立刻注册收尾，收尾里关库并删目录：

- `test/store.test.ts`：`store()` 改成 `store(t)`，在里面 `t.after(() => { db.close(); rmSync(dirname(db.path), { recursive: true, force: true }); })`。
- `test/service.test.ts`：`makeEnv()` 改成 `makeEnv(t)`，收尾里 `env.store.close()` 后删 `dirname(env.secretPath)`。
- `test/secret.test.ts`：`tempSecret()` 改成 `tempSecret(t, content)`，收尾里删 `dirname(path)`。「密钥文件缺失给出路径」那个用例没有建目录，不用动。

原来写在用例末尾的 `env.store.close()` / `db.close()` 删掉，避免关两次。`rmSync`、`dirname` 分别从 `node:fs`、`node:path` 引入。

**验收**：连跑两次 `npm test`，系统临时目录里 `scu-*` 目录的数量不再增加；全部用例通过。

**提交标题**：`test: remove temp directories after each test`

---

## D. 需要操作者确认后再做

每一项都动了 `AGENTS.md` 写明的东西，或属于取舍。按执行规则第 4 条，先确认。

## D1. 明细表未过期的额度改为「快到期在前」

- [x] D1 已完成（操作者 2026-12-09 问答确认）
- 备注：清单说「现有断言不受影响」不准确——两笔已过期的顺序也随升序翻转，fixture 测试断言已按新排序更新。

- **现状与冲突**：`AGENTS.md` 第 7 条和 README「额度口径」都写「明细按到期时间倒序」。未过期的额度里，晚到期的排在前面，最该先用的沉在最后；而批次表（`buildGrantBatches`）是快到期的在前，两张表方向相反。
- **改法**：`buildGrantRows` 排序里，未过期的两笔之间把 `right.expireAtMs - left.expireAtMs` 改成 `left.expireAtMs - right.expireAtMs`。可用优先、过期沉底、无到期时间最后，这三条不变。
- **测试**：`test/aggregate.test.ts`「明细按到期时间倒序，过期沉底」的现有断言不受影响（三笔里只有一笔未过期）。补一个用例：三笔未过期、到期日各差 3 天，断言快到期的在前。
- **文档**：`AGENTS.md` 第 7 条「明细按到期时间倒序（未过期/可用的在前、过期沉底、无到期时间最后）」改为「明细按状态与到期排序：可用优先、过期沉底、无到期时间最后；未过期的按到期时间升序（快到期的在前）」。README 同一句和测试名里的「倒序」一并改。
- **提交标题**：`fix: order live grants by earliest expiry first`

## D2. 「领取批次」改名「到期批次」

- [x] D2 已完成（操作者 2026-12-09 问答确认）

- **冲突**：`AGENTS.md` 第 7 条用的是「领取批次」。归并的依据是到期时间，上游没有领取时间，这个名字会让人以为它们是一起领的。
- **改法**：只改文案，逻辑和变量名（`grantBatches`、`GrantBatch`、`buildGrantBatches`）不动。要改的位置：`public/index.html` 的标题「领取批次」；`public/app.js` 里 `renderBatches` 上方的注释；README 三处；`AGENTS.md` 第 7 条一处；两个测试文件里带「领取批次」的用例名。
- **提交标题**：`fix: rename claim batches to expiry batches`

## D3. 「还能用几天」改用活动额度自身的消耗速度

- [x] D3 已完成（操作者 2026-12-09 问答确认）
- 备注：实现与清单略有出入——delta 表直接存增量而不是逐行 credit_used 快照，窗口求和更简单；「首次出现的基线不计」在实现中体现为「没有前值不记增量」。

- **冲突**：`AGENTS.md` 第 7 条写明「还能用几天 = 当前可用 ÷ 近 7 日均耗」。现在的均耗是全部额度的总消耗，而某一笔消耗冲的是哪个池并不可知。
- **设计**（动手前先和操作者对一遍）：
  1. 新表 `grant_used_delta(grant_key, at_ms, credit_used)`。每次观测里某笔的 `credit_used` 比上一次大时写一行。第一次看到这笔时写的那一行只做基线，不算消耗。
  2. 近 7 日活动额度自身消耗 = 窗口内每笔相邻两行 `credit_used` 差的和，除以 7 得日均。
  3. `daysOfSupply` 优先用这个日均。窗口内一行变化都没有时，退回 A4 的总消耗均耗，卡片上写明用的是哪一种。
- **测试**：`test/store.test.ts` 覆盖「只写变化」「首次出现的基线不计」；`test/aggregate.test.ts` 覆盖回退。
- **文档**：`AGENTS.md` 第 7 条、README「额度口径」和「已知限制」里关于消耗归属的那条。
- **提交标题**：`feat: estimate days of supply from campaign burn`

## D4. 手动刷新给 `grants` 和 `credit-campaigns` 也带 `fresh=1`

- [x] D4 已完成（操作者 2026-12-09 问答确认；上游缓存与否未实测，带 fresh 无害）

- **现状**：只有 `plan/usage` 带 `fresh=1`，另外两个接口从不带。如果上游对它们也有 60 秒缓存，刚领完活动点刷新会看到旧数据。
- **先确认**：上游对这两个接口是否有缓存。可以领一次活动后立刻点刷新，看旧数据是否残留到下一次刷新。没有缓存就不必做。
- **改法**：`src/service.ts` 的 `attempt()` 里，另外两个 `getJson` 也带上 `fresh ? { fresh: "1" } : undefined`。`test/service.test.ts` 里断言带 `fresh` 的请求 URL。
- **文档**：README「额度口径」的刷新语义一句补上「三个接口」。
- **提交标题**：`fix: bypass the upstream cache for grants and campaigns on manual refresh`

## D5. 状态码的本地标注文件

- [x] D5 已完成（操作者 2026-12-09 问答确认；标注文件路径 %APPDATA%\StepCodeUsageDashboard\labels.json，格式见 README）

- **冲突**：`AGENTS.md` 第 4 条写明「配置文件只存路径 / 端口 / 刷新间隔 / 主题」。
- **设计**：看板数据目录下新增 `labels.json`，只存状态码文案，不含任何凭证：
  ```json
  {
    "campaign": { "state": { "6": "已结束" } },
    "grant": { "status": { "4": "已失效" } }
  }
  ```
  `src/service.ts` 每次刷新读一次，文件不存在就当空。有标注时显示「已结束（状态 6）」，没有标注时照旧只显示「状态 6」。标注由操作者对照 StepCode 的界面自己填，看板不内置任何猜测。
- **文档**：`AGENTS.md` 第 4 条补半句「标注文件 `labels.json` 只存状态码文案」；README「快速开始」后加一小节说明怎么填。
- **提交标题**：`feat: let the operator label upstream status codes locally`

## D6. 删除 `amounts.ts` 里没人用的格式化函数

- [x] D6 已完成（操作者 2026-12-09 问答确认）

- **现状**：`formatCredits`、`formatCompact`、`percent`（连同 `numberFormat`、`trimZero`）没有任何生产代码调用，前端用的是 `public/format.js` 里的一套。它们有一个测试「展示格式化」。
- **要确认的**：是否打算留作以后复用。不复用就删掉函数、`test/amounts.test.ts` 里对应的 import 和那个用例。
- **提交标题**：`refactor: drop unused credit formatters from amounts`

## D7. 精简 `/api/state` 里前端已经不用的整体用量字段

- [x] D7 已完成（操作者 2026-12-09 问答确认）
- 备注：实现与清单一致，另有两处小出入——`fillDays`/`DailyPoint` 一并删除（无调用方），`printSummary` 的「今日消耗」改为显示「还能用 N 天」（state 里已无 daily）。

- **现状**：`windows`、`usageStats`、`modelBreakdown`、`daily`（365 个点）、`combinedRemaining`、`account` 的明细仍在计算并输出，前端已不展示。对应的 `buildUsageStats`、`buildModelBreakdown`、`buildWindows`、`fillDays` 及其测试也在。
- **要确认的**：`once --json` 的输出会变小，是否接受。README 明确写了「套餐额度与加油包只作为数据保留在 `/api/state` 里」，这两个池要保留。
- **改法**：删掉上面这些字段和函数；`daily` 仍被 `once` 的 `printSummary` 用来算「今日消耗」，改成直接用 `dashboard?.usage.days`；`burn` 只留 `avg7`。README「目录」里 `aggregate.ts` 那一行的描述同步。
- **提交标题**：`refactor: drop unused usage fields from the dashboard state`

---

## 全部做完之后

> 追加项（操作者 2026-12-09 提出）：顶栏加 GitHub 仓库链接，见提交 `feat: link the GitHub repo from the header`。
> 追加项二（操作者 2026-12-09 提出）：状态码转中文。从 StepCode 自带界面 bundle（`C:\Program Files\StepCode\resources\server\node_modules\@step-harness\web\dist\public\assets\index-*.js`）核对出活动状态机 `HO={claimable:1,soldOutWait:2,claimed:3,notVerified:4}`、`waitReason===2 → 本批尚未开抢`、`grant.status===2 → 发放完成`，已内置为文案；未收录的码（如当前 state=6、grant.status=4）StepCode 自己的界面也从不引用，保持原样展示，操作者可用 labels.json 补充。见提交 `feat: ship verified status-code labels`。
> 追加项三（操作者 2026-12-09 问答确认）：明细状态列去掉裸「上游状态 N」——只显示看板判定的中文；有已核实文案的码才附带显示。可领活动区无文案的码显示「状态未知」，原始码进悬停提示。
> 追加项四（操作者 2026-12-09 提出，覆盖 D1 的决定）：明细排序改回「同组内晚到期在前」（近似新领取在前），D1 的升序决定被操作者本人推翻；系列编号全部加「活动」前缀消除「像日期」的歧义。

1. 跑一遍 `npm run check`。
2. 向操作者汇报：完成了哪几项、哪些还标着「待确认」。已完成的项目可以用 `grep -n "\- \[x\]" TODO.md` 列出来。
3. 等操作者指令再推送。本文件要不要保留也由操作者定。
