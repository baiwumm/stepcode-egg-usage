/* 看板前端：只渲染 /api/state 的结果，不接触任何凭证。
 * 只做活动额度这一件事；整体用量（调用次数、模型占比、余额、订阅窗口）StepCode 自己已经有了。 */
(function () {
  const Fmt = window.Fmt;
  const Charts = window.Charts;
  const POLL_MS = 45_000;
  const FRESH_MIN_GAP_MS = 60_000;
  const CLOCK_SKEW_WARN_MS = 5 * 60_000;
  const state = { data: null, busy: false };

  const $ = (id) => document.getElementById(id);
  const svgIcon = (path) =>
    `<svg class="banner__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="${path}" filter="url(#rough-sm)"/></svg>`;

  /** 空态涂鸦：一张画了线的纸 */
  const EMPTY_DOODLE = `<svg class="empty__doodle" viewBox="0 0 120 92" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g filter="url(#rough-sm)"><path d="M27 17h44l16 16v42H27z"/><path d="M71 17v16h16"/><path d="M41 47h38M41 59h28M41 71h20"/><path d="M92 66c5 3 7 7 6 11" stroke-dasharray="3 6"/></g></svg>`;

  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("scu.theme", theme);
  }

  /* 默认纸白（手绘风格的主视觉），用户手动切过就记住选择 */
  function initTheme() {
    const saved = localStorage.getItem("scu.theme");
    if (saved === "dark" || saved === "light") return setTheme(saved);
    setTheme("light");
  }

  async function load(force) {
    if (state.busy) return;
    state.busy = true;
    const button = $("refresh");
    button.disabled = true;
    button.classList.add("is-loading");
    try {
      const response = await fetch(force ? "/api/refresh" : "/api/state", {
        method: force ? "POST" : "GET",
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new Error(`本地服务返回 HTTP ${response.status}`);
      state.data = await response.json();
      render();
    } catch (error) {
      renderBanner({
        tone: "bad",
        title: "连不上看板自身的本地服务",
        text: (error && error.message) || String(error),
      });
    } finally {
      state.busy = false;
      button.disabled = false;
      button.classList.remove("is-loading");
    }
  }

  function renderBanner(options) {
    const box = $("banner");
    if (!options) {
      box.innerHTML = "";
      return;
    }
    const tone = options.tone === "bad" ? "banner--bad" : "banner--warn";
    const icon =
      options.tone === "bad"
        ? svgIcon("M12 9v4M12 17h.01M10.3 3.9 2.6 17a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z")
        : svgIcon("M12 8v5m0 3h.01M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z");
    box.innerHTML = `<div class="banner ${tone}">${icon}<div><strong>${Fmt.escapeHtml(options.title)}</strong>${
      options.text ? `<span class="banner__hint">${Fmt.escapeHtml(options.text)}</span>` : ""
    }</div></div>`;
  }

  function renderConnection(data) {
    const conn = $("conn");
    const connection = data.connection || {};
    const ok = connection.state === "connected";
    const planStatus = (data.account || {}).planStatus || "unknown";
    const warn = data.stale || data.error || planStatus === "expired" || planStatus === "unavailable";
    conn.className = "conn " + (ok ? (warn ? "conn--warn" : "conn--ok") : "conn--bad");
    const labels = {
      connected: data.stale ? "已连接 · 数据可能过期" : "已连接",
      "not-running": "StepCode 未运行",
      "no-log": "找不到日志",
      "no-port": "等待启动记录",
      unauthorized: "认证失败",
      "secret-error": "读取密钥失败",
      error: "连接异常",
    };
    $("conn-text").textContent =
      ok && planStatus === "expired" ? "登录已过期" : labels[connection.state] || connection.state || "未知";
    $("conn-port").textContent = connection.port ? `:${connection.port}` : "";
    $("updated").textContent = data.fetchedAtMs ? `更新 ${Fmt.time(data.fetchedAtMs)}` : "—";

    if (!ok) {
      renderBanner({
        tone: "bad",
        title: connection.message || "暂时连不上 StepCode",
        text: connection.state === "secret-error" ? connection.secretPath : connection.logPath,
      });
    } else if (planStatus === "expired") {
      // 登录过期要人去重新登录；上游不可用只需等待，两种文案不能合
      renderBanner({ tone: "bad", title: "Step 账号登录已过期", text: "在 StepCode 里重新登录后点一次刷新" });
    } else if (planStatus === "unavailable" || planStatus === "transient") {
      renderBanner({ tone: "warn", title: "暂时拿不到上游额度数据", text: "会自动重试，下面保留上一次成功的数据" });
    } else if (data.error) {
      renderBanner({ tone: "warn", title: "部分数据刷新失败", text: data.error.message });
    } else if (data.stale) {
      renderBanner({ tone: "warn", title: "刷新失败，下面显示的是上一次成功的数据", text: data.error?.message || "" });
    } else if (Math.abs(data.meta?.clockSkewMs ?? 0) > CLOCK_SKEW_WARN_MS) {
      renderBanner({
        tone: "warn",
        title: "本机时间与上游返回的时间相差较大，到期判断可能不准",
        text: `相差 ${Math.round(Math.abs(data.meta.clockSkewMs) / 60_000)} 分钟，可能是本机时钟不准，也可能是上游数据过期`,
      });
    } else {
      renderBanner(null);
    }
  }

  function fmtDays(days) {
    if (!Number.isFinite(days)) return "—";
    return days >= 10 ? String(Math.round(days)) : days.toFixed(1);
  }

  /** 「当前可用」卡的说明：有效期内的笔数 + 暂不可用量 + 按近 7 日消耗估算还能用几天 */
  function campaignNote(usable, usableCount, grantCount, daysLeft, usableResidual, daysBasis) {
    if (grantCount === 0) return "还没有活动额度";
    const held =
      usableResidual !== undefined && usable - usableResidual > 0 ? ` · 其中 ${Fmt.compact(usable - usableResidual)} 暂不可用` : "";
    const base = `${usableCount}/${grantCount} 笔仍在有效期${held}`;
    if (usable <= 0) return `${base} · 当前无可用量`;
    if (daysLeft === undefined) return `${base} · 近 7 日无消耗，暂不估算`;
    const basis = daysBasis === "campaign" ? "活动额度" : "全部额度";
    return `${base} · 按近 7 日${basis}消耗估算还能用 ${fmtDays(daysLeft)} 天`;
  }

  /** 可领活动：上游活动列表（不是已发放的 grant），状态码原样展示 */
  function renderCampaigns(data) {
    const info = data.campaigns || {};
    const list = info.activities || [];
    const available = info.hasAvailableActivity === true;
    $("campaigns-card").classList.toggle("is-live", available);
    document.title = available ? "有可领活动 · StepCode 活动额度看板" : "StepCode 活动额度看板";
    const lastAvailable = !available && info.lastAvailableAtMs ? ` · 上次标记可领 ${Fmt.dateTime(info.lastAvailableAtMs)}` : "";
    $("campaigns-hint").textContent = available
      ? `上游标记有可领活动 · ${list.length} 个活动 · 状态码由上游定义`
      : list.length > 0
        ? `当前没有可领活动 · ${list.length} 个活动 · 状态码由上游定义${lastAvailable}`
        : "上游没有返回活动";

    // 有可领活动时列表最上面放一条提示（空态也放）
    const liveStrip = available ? `<div class="campaigns-live">上游标记现在有可领活动，领取后点「刷新」查看</div>` : "";

    const box = $("campaigns-list");
    if (list.length === 0) {
      box.innerHTML = `${liveStrip}<div class="empty" style="padding:26px">
        ${EMPTY_DOODLE}
        <div class="empty__sub">接口没有返回活动列表。有新活动时这里会列出活动系列、上游状态码与领取入口。</div>
      </div>`;
      return;
    }

    box.innerHTML =
      liveStrip +
      list
        .map((activity) => {
          // 状态码有中文文案（内置或 labels.json）才显示 chip；没有的塞进悬停提示，保持界面干净
          const chips = [];
          if (activity.state !== null && activity.state !== undefined) {
            const hover =
              (activity.stateLabel
                ? `上游状态码 ${Fmt.escapeHtml(activity.state)}`
                : `上游状态码 ${Fmt.escapeHtml(activity.state)}，含义待对照 StepCode 确认`) +
              (activity.sinceMs ? `；自 ${Fmt.dateTime(activity.sinceMs)} 起没变过` : "");
            const label = activity.stateLabel
              ? `状态 ${Fmt.escapeHtml(activity.state)} · ${Fmt.escapeHtml(activity.stateLabel)}`
              : "状态未知";
            chips.push(`<span class="chip chip--mute" title="${Fmt.escapeHtml(hover)}">${label}</span>`);
          }
          if (activity.waitReason !== null && activity.waitReason !== undefined && activity.waitReason !== 0) {
            chips.push(
              `<span class="chip chip--warn">等待原因 ${Fmt.escapeHtml(activity.waitReason)}${
                activity.waitReasonLabel ? ` · ${Fmt.escapeHtml(activity.waitReasonLabel)}` : ""
              }</span>`,
            );
          }
          if (activity.ineligibleReason !== null && activity.ineligibleReason !== undefined && activity.ineligibleReason !== 0) {
            chips.push(
              `<span class="chip chip--bad">未达标原因 ${Fmt.escapeHtml(activity.ineligibleReason)}${
                activity.ineligibleReasonLabel ? ` · ${Fmt.escapeHtml(activity.ineligibleReasonLabel)}` : ""
              }</span>`,
            );
          }
          if (activity.activityType !== null && activity.activityType !== undefined) {
            chips.push(`<span class="chip chip--mute">类型 ${Fmt.escapeHtml(activity.activityType)}</span>`);
          }
          const url = activity.verifyUrl || "";
          const link = /^https?:\/\//i.test(url)
            ? `<a class="campaign-item__link" href="${Fmt.escapeHtml(url)}" target="_blank" rel="noopener noreferrer">领取入口 ↗</a>`
            : "";
          const templates = (activity.pageTemplates || []).length
            ? `<span class="campaign-item__meta">${activity.pageTemplates.length} 个活动页</span>`
            : "";
          return `<div class="campaign-item">
        <div class="campaign-item__main">
          <span class="campaign-item__code" title="活动系列编号，形似日期但不是日期">${seriesLabel(activity.seriesCode)}</span>
          <span class="campaign-item__meta">${chips}</span>
        </div>
        <div class="campaign-item__side">${link}${templates}</div>
      </div>`;
        })
        .join("");
  }

  /** 活动额度概览：只统计活动发放的额度（当前可用 / 累计领取 / 已用 / 已过期未用） */
  function renderCampaign(data) {
    const pool = (data.pools || []).find((item) => item.key === "campaign");
    const meta = data.grantsMeta || {};
    const grantCount = pool?.grantCount ?? data.grants?.length ?? 0;
    const usableCount = pool?.usableCount ?? 0;
    const usable = pool?.remaining ?? meta.remaining ?? 0;
    const granted = pool?.grantedTotal ?? meta.total ?? 0;
    const used = pool?.grantedUsed ?? 0;
    const expired = pool?.expiredResidual ?? meta.expiredResidual ?? 0;
    const usedPercent = granted > 0 ? (used / granted) * 100 : undefined;

    const items = [
      {
        label: "当前可用",
        value: Fmt.compact(usable),
        exact: usable,
        unit: "",
        note: campaignNote(usable, usableCount, grantCount, data.campaignDaysLeft, pool?.usableResidual, data.campaignDaysBasis),
        tone: usable > 0 ? "ok" : "mute",
      },
      {
        label: "累计领取",
        value: Fmt.compact(granted),
        exact: granted,
        unit: "",
        note: grantCount > 0 ? `${grantCount} 笔发放` : "—",
        tone: "mute",
      },
      {
        label: "已用",
        value: Fmt.compact(used),
        exact: used,
        unit: "",
        note: usedPercent === undefined ? "—" : `占累计领取 ${Fmt.pct(usedPercent)}`,
        tone: "mute",
      },
      {
        label: "已过期未用",
        value: Fmt.compact(expired),
        exact: expired,
        unit: "",
        note: expired > 0 ? "过期后不再可用" : "没有过期浪费",
        tone: expired > 0 ? "warn" : "mute",
      },
    ];

    $("stats").innerHTML = items
      .map(
        (item) => `<article class="card stat stat--${item.tone}">
        <div class="stat__label">${Fmt.escapeHtml(item.label)}</div>
        <div class="stat__value" title="精确值 ${Fmt.credits(item.exact)}"><span class="stat__num">${Fmt.escapeHtml(
          item.value,
        )}</span><span class="stat__unit">${Fmt.escapeHtml(item.unit)}</span></div>
        <div class="stat__note">${Fmt.escapeHtml(item.note)}</div>
      </article>`,
      )
      .join("");
  }

  /** 状态文案。state 由服务端按剩余量、到期时间和上游 usableNow 推出；有已核实文案的码才附在后面 */
  function grantStatus(grant) {
    const fallback = { text: "暂不可用", tone: "chip--mute" };
    const item = {
      "used-up": { text: "已用完", tone: "chip--mute" },
      expired: { text: "已过期", tone: "chip--mute" },
      usable: { text: "可用", tone: "chip--ok" },
      scheduled: { text: `${Fmt.relativeDays(grant.nextUsableAtMs)}可用`, tone: "chip--warn" },
      unavailable: fallback,
    }[grant.state] ?? fallback;
    // 只有拿得到中文文案（内置或 labels.json）的码才显示，避免裸数字干扰
    const upstream =
      grant.status === null || grant.status === undefined || !grant.statusLabel
        ? ""
        : ` <span class="cell-name__sub" title="接口返回的状态码，文案含义见 README">状态 ${Fmt.escapeHtml(grant.statusLabel)}</span>`;
    return `<span class="chip ${item.tone}">${item.text}</span>${upstream}`;
  }

  /** 系列编号（如 2026-1202）形似日期但只是上游的活动 ID；加「活动」前缀消除歧义 */
  function seriesLabel(seriesCode) {
    return `活动 ${Fmt.escapeHtml(seriesCode)}`;
  }

  /** 到期单元格：已过期变灰，3 天内到期标黄，相对天数始终显示 */
  function expiryCell(grant) {
    if (!grant.expireAtMs) return "—";
    const soon = !grant.expired && grant.expireAtMs - Date.now() <= 3 * 86_400_000;
    const tone = grant.expired ? "exp exp--past" : soon ? "exp exp--soon" : "exp";
    return `<span class="${tone}">${Fmt.dateOnly(grant.expireAtMs)}</span> <span class="cell-name__sub">${Fmt.relativeDays(
      grant.expireAtMs,
    )}</span>`;
  }

  function renderGrants(data) {
    const grants = data.grants || [];
    const body = $("grants-body");
    if (grants.length === 0) {
      body.innerHTML = `<tr><td colspan="7"><div class="empty" style="padding:34px">
        ${EMPTY_DOODLE}
        <div class="empty__title">当前没有活动额度</div>
        <div class="empty__sub">接口返回的活动 grant 为空。领取活动后刷新即可看到每笔的总额、已用、剩余与到期时间。</div>
      </div></td></tr>`;
      return;
    }
    body.innerHTML = grants
      .map(
        (grant) => {
          // 接口 name 为空时 parseGrants 会回退成 seriesCode：此时标题直接用「活动 编号」，避免看起来像日期
          const named = grant.name !== grant.seriesCode;
          return `<tr>
        <td>
          <div class="cell-name">
            <span class="cell-name__title">${named ? Fmt.escapeHtml(grant.name) : seriesLabel(grant.seriesCode)}</span>
            ${named ? `<span class="cell-name__sub">${seriesLabel(grant.seriesCode)}</span>` : ""}
            ${
              grant.usageRuleDesc
                ? `<span class="cell-name__rule" title="${Fmt.escapeHtml(grant.usageRuleDesc)}">${Fmt.escapeHtml(grant.usageRuleDesc)}</span>`
                : ""
            }
          </div>
        </td>
        <td class="num">${Fmt.credits(grant.creditTotal)}</td>
        <td class="num" style="color:var(--text-dim)">${Fmt.credits(grant.creditUsed)}</td>
        <td class="num"><span class="bar-mini"><i style="width:${Math.max(0, Math.min(100, grant.remainingPercent))}%"></i></span>${Fmt.credits(
          grant.creditResidual,
        )}</td>
        <td>${expiryCell(grant)}</td>
        <td>${grantStatus(grant)}</td>
        <td class="cell-name__sub" title="看板第一次看到这笔额度的时间，不是领取时间">${
          grant.preExisting ? "启用前已有" : grant.firstSeenMs ? Fmt.dateTime(grant.firstSeenMs) : "首次观测中"
        }</td>
      </tr>`;
        },
      )
      .join("");
  }

  /** 到期批次：同一到期时间的多笔归一批，用来解释「不是所有额度都同一天过期」 */
  function renderBatches(data) {
    const batches = data.grantBatches || [];
    $("batches-hint").textContent = batches.length
      ? `${batches.length} 个批次 · 同一到期时间的多笔归为一批`
      : "按到期时间归批";
    const body = $("batches-body");
    if (batches.length === 0) {
      body.innerHTML = `<tr><td colspan="7"><div class="empty" style="padding:26px">
        <div class="empty__sub">还没有活动额度。领到之后这里会按到期时间分批，方便看到期节奏。</div>
      </div></td></tr>`;
      return;
    }
    body.innerHTML = batches
      .map((batch) => {
        // 与明细表同一顺序：先看是否用完，再看是否过期，再看现在有没有能用的
        const status =
          batch.grantedTotal - batch.grantedUsed <= 0
            ? `<span class="chip chip--mute">已用完</span>`
            : batch.expired
              ? `<span class="chip chip--mute">已过期</span>`
              : batch.usableResidual > 0
                ? `<span class="chip chip--ok">可用</span>`
                : `<span class="chip chip--mute">暂不可用</span>`;
        return `<tr>
        <td>${batch.expireAtMs ? expiryCell({ expireAtMs: batch.expireAtMs, expired: batch.expired }) : "无到期时间"}</td>
        <td class="num" title="包含：${batch.seriesCodes.map((code) => seriesLabel(code)).join("、")}">${Fmt.count(batch.grantCount)}</td>
        <td class="num">${Fmt.credits(batch.grantedTotal)}</td>
        <td class="num">${Fmt.credits(batch.grantedUsed)}</td>
        <td class="num">${Fmt.credits(batch.remaining)}</td>
        <td class="num">${Fmt.credits(batch.expiredResidual)}</td>
        <td>${status}</td>
      </tr>`;
      })
      .join("");
  }

  /** 活动额度剩余走势：只看活动这一条线，套餐/加油包不在这里 */
  function renderRemain(data) {
    const history = (data.remainingHistory || []).slice(-200);
    const points = history
      .filter((point) => point.campaignResidual !== undefined)
      .map((point) => ({ atMs: point.atMs, value: point.campaignResidual }));
    const series = points.length > 0 ? [{ label: "活动额度", color: "var(--amber)", points }] : [];
    $("remain-legend").innerHTML = series
      .map((item) => `<span class="legend"><i style="background:${item.color}"></i>${item.label}</span>`)
      .join(" ");
    Charts.area($("chart-remain"), {
      series,
      emptyText: "还没有快照，刷新几次后这里会出现走势",
      xFormat: (at) => Fmt.monthDay(at),
      yFormat: (value) => Fmt.compact(value),
    });
  }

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
      // 名字为空时 name 会回退成 seriesCode：此时名字行直接用「活动 编号」，不再重复
      const named = event.name !== event.seriesCode;
      return `<div class="tl-item">
        <div class="tl-item__top">
          <span class="tl-item__time">${Fmt.dateTime(event.firstSeenMs)}</span>
          <span class="tl-item__amount">+${Fmt.credits(event.creditTotal)}</span>
        </div>
        <div class="tl-item__name">${named ? Fmt.escapeHtml(event.name) : seriesLabel(event.seriesCode)}</div>
        <div class="tl-item__sub">${named ? `${seriesLabel(event.seriesCode)} · ` : ""}${when} · ${expiryText(event.expireAtMs)}</div>
      </div>`;
    });

    // 看板启用前就存在的归成一张卡：它们的「首次观测」只是启动时刻，逐条列会被读成一次领取
    if (preExisting.length > 0) {
      const total = preExisting.reduce((sum, event) => sum + event.creditTotal, 0);
      const codes = preExisting.map((event) => seriesLabel(event.seriesCode)).join("、");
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

  function renderFoot(data) {
    const paths = (data.meta?.readOnlyPaths || []).join(" · ");
    $("foot-paths").textContent = paths || "—";
    const meta = data.meta || {};
    const parts = [];
    if (meta.refreshIntervalMs) parts.push(`自动刷新 ${Math.round(meta.refreshIntervalMs / 1000)}s`);
    if (meta.observationCount) parts.push(`快照 ${meta.observationCount} 条`);
    if (meta.firstObservedAtMs) parts.push(`自 ${Fmt.dateOnly(meta.firstObservedAtMs)} 起`);
    if (meta.upstreamTimeMs) parts.push(`上游时间 ${Fmt.time(meta.upstreamTimeMs)}`);
    if (data.connection?.port) parts.push(`本地端口 ${data.connection.port}`);
    $("foot-meta").textContent = parts.join(" · ");
  }

  function render() {
    const data = state.data;
    if (!data) return;
    renderConnection(data);
    renderCampaign(data);
    renderCampaigns(data);
    renderGrants(data);
    renderBatches(data);
    renderRemain(data);
    renderTimeline(data);
    renderFoot(data);
  }

  function init() {
    initTheme();
    $("theme").addEventListener("click", () => {
      setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    });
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
    void load(false);
    setInterval(() => void load(false), POLL_MS);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
