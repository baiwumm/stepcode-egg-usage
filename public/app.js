/* 看板前端：只渲染 /api/state 的结果，不接触任何凭证 */
(function () {
  const Fmt = window.Fmt;
  const Charts = window.Charts;
  const POLL_MS = 45_000;
  const state = { data: null, range: Number(localStorage.getItem("scu.range") || 30), busy: false };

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
    } else {
      renderBanner(null);
    }
  }

  const POOL_COLORS = {
    subscription: "var(--accent)",
    topup: "var(--cyan)",
    campaign: "var(--amber)",
    combined: "var(--violet)",
  };

  function poolCard(pool) {
    const color = POOL_COLORS[pool.key] || "var(--accent)";
    const remainingPercent = pool.remainingPercent;
    const fillClass =
      remainingPercent === undefined ? "" : remainingPercent < 12 ? "pool__fill--crit" : remainingPercent < 35 ? "pool__fill--low" : "";
    const badges = {
      subscription: pool.note ? "套餐" : "",
      topup: "购买",
      campaign: pool.grantCount !== undefined ? `${pool.usableCount ?? 0}/${pool.grantCount} 笔可用` : "活动",
    };
    const expiredNote = pool.expiredResidual ? ` · 已过期未用 ${Fmt.compact(pool.expiredResidual)}` : "";
    const footLeft =
      pool.key === "campaign"
        ? pool.expiresAtMs
          ? `最早到期 <strong>${Fmt.relativeDays(pool.expiresAtMs)}</strong>`
          : "按笔数分别到期"
        : pool.resetsAtMs
          ? `重置 <strong>${Fmt.relativeDays(pool.resetsAtMs)}</strong>`
          : pool.expiresAtMs
            ? `到期 <strong>${Fmt.relativeDays(pool.expiresAtMs)}</strong>`
            : "";
    return `<article class="card pool" style="--pool-color:${color}">
      <div class="pool__head">
        <span class="pool__dot"></span>
        <span class="pool__label">${Fmt.escapeHtml(pool.label)}</span>
        <span class="pool__badge">${Fmt.escapeHtml(badges[pool.key] || "")}</span>
      </div>
      <div class="pool__value">
        <span class="pool__remaining">${Fmt.compact(pool.remaining)}</span>
        <span class="pool__unit">剩余</span>
      </div>
      <div class="pool__meta">已用 ${Fmt.compact(pool.used)} / 总额 ${Fmt.compact(pool.total)}${
        remainingPercent === undefined ? "" : ` · ${Fmt.pct(remainingPercent)} 可用`
      }${expiredNote}</div>
      <div class="pool__track"><div class="pool__fill ${fillClass}" style="width:${Math.max(0, Math.min(100, remainingPercent ?? 0))}%"></div></div>
      <div class="pool__foot"><span>${footLeft}</span><span>${Fmt.escapeHtml(pool.note || "")}</span></div>
    </article>`;
  }

  function renderPools(data) {
    const container = $("pools");
    const pools = data.pools || [];
    const cards = pools.map(poolCard);
    if (data.combinedRemaining !== undefined) {
      const low = pools.filter((pool) => pool.key !== "campaign").reduce((sum, pool) => sum + (pool.remaining || 0), 0);
      cards.push(`<article class="card pool pool--combined" style="--pool-color:var(--violet)">
        <div class="pool__head">
          <span class="pool__dot"></span>
          <span class="pool__label">各池剩余合计</span>
          <span class="pool__badge">未去重</span>
        </div>
        <div class="pool__value"><span class="pool__remaining">${Fmt.compact(data.combinedRemaining)}</span><span class="pool__unit">剩余</span></div>
        <div class="pool__meta">套餐 + 加油包 + 活动，各池独立口径</div>
        <div class="pool__track"><div class="pool__fill" style="width:${low > 0 ? Math.min(100, (low / Math.max(1, data.combinedRemaining)) * 100) : 0}%"></div></div>
        <div class="pool__foot"><span>仅作参考，不与套餐额度去重</span><span></span></div>
      </article>`);
    }
    if (cards.length === 0) {
      container.innerHTML = `<article class="card pool pool--combined" style="grid-column:1/-1">
        <div class="empty" style="padding:28px">
          ${EMPTY_DOODLE}
          <div class="empty__title">还没有额度数据</div>
          <div class="empty__sub">StepCode 已连接，但账号当前没有套餐额度、加油包或活动额度记录。</div>
        </div>
      </article>`;
      return;
    }
    container.innerHTML = cards.join("");
  }

  function renderStrip(data) {
    const items = [];
    for (const window of data.windows || []) {
      const tone = window.remainingPercent < 12 ? "var(--red)" : window.remainingPercent < 35 ? "var(--amber)" : "var(--cyan)";
      items.push(`<article class="card win">
        <div class="win__head"><span>${Fmt.escapeHtml(window.label)}</span>
          <span class="win__pct" style="color:${tone}">${Fmt.pct(window.remainingPercent)}</span></div>
        <div class="win__track"><div class="win__fill" style="width:${window.remainingPercent}%;background-color:${tone}"></div></div>
        <div class="win__note">${window.resetsAtMs ? `重置于 ${Fmt.dateTime(window.resetsAtMs)}（${Fmt.relativeDays(window.resetsAtMs)}）` : "剩余可用占比"}</div>
      </article>`);
    }
    const account = data.account || {};
    if (account.resetCards > 0) {
      items.push(`<article class="card win">
        <div class="win__head"><span>重置卡</span><span class="win__pct" style="color:var(--violet)">${Fmt.count(account.resetCards)} 张</span></div>
        <div class="win__note">可用于重置 5 小时窗口</div>
      </article>`);
    }
    if (account.balanceCents !== undefined) {
      items.push(`<article class="card win">
        <div class="win__head"><span>账户余额</span><span class="win__pct" style="color:var(--green)">${Fmt.yuan(account.balanceCents)}</span></div>
        <div class="win__note">本月 ${Fmt.yuan(account.costMonthCents)} · 昨日 ${Fmt.yuan(account.costYesterdayCents)}</div>
      </article>`);
    }
    if (items.length === 0) {
      items.push(`<article class="card win"><div class="win__note">没有窗口或余额数据</div></article>`);
    }
    $("strip").innerHTML = items.join("");
  }

  function renderCharts(data) {
    const daily = data.daily || [];
    const slice = daily.slice(-state.range);
    const sum = slice.reduce((total, point) => total + point.credit, 0);
    $("daily-sum").textContent = `近 ${state.range} 天 ${Fmt.compact(sum)}`;
    const points = slice.map((point) => ({
      label: Fmt.monthDay(new Date(`${point.date}T00:00:00`).getTime()),
      value: point.credit,
      sub: `${Fmt.count(point.calls)} 次调用${point.empty ? " · 无记录" : ""}`,
    }));
    Charts.bar($("chart-daily"), {
      points,
      emptyText: "还没有每日用量数据",
      tipFormat: (value) => Fmt.credits(value),
    });

    const history = (data.remainingHistory || []).slice(-200);
    const campaignPoints = history
      .filter((point) => point.campaignResidual !== undefined)
      .map((point) => ({ atMs: point.atMs, value: point.campaignResidual }));
    const subscriptionPoints = history
      .filter((point) => point.subscriptionRemaining !== undefined)
      .map((point) => ({ atMs: point.atMs, value: point.subscriptionRemaining }));
    const series = [];
    if (subscriptionPoints.length > 0) series.push({ label: "套餐", color: "var(--accent)", points: subscriptionPoints });
    if (campaignPoints.length > 0) series.push({ label: "活动", color: "var(--amber)", points: campaignPoints });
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

  function grantStatus(grant) {
    if (grant.expired) return `<span class="chip chip--mute">已过期</span>`;
    if (grant.usableNow) return `<span class="chip chip--ok">可用</span>`;
    if (grant.nextUsableAtMs) return `<span class="chip chip--warn">${Fmt.relativeDays(grant.nextUsableAtMs)}可用</span>`;
    return `<span class="chip chip--mute">未生效</span>`;
  }

  function renderGrants(data) {
    const grants = data.grants || [];
    const body = $("grants-body");
    $("grants-hint").textContent =
      grants.length > 0
        ? `${grants.length} 笔 · 当前可用 ${Fmt.compact(data.grantsMeta?.remaining ?? 0)} / 累计发放 ${Fmt.compact(
            data.grantsMeta?.total ?? 0,
          )}`
        : "";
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
        (grant) => `<tr>
        <td>
          <div class="cell-name">
            <span class="cell-name__title" title="${Fmt.escapeHtml(grant.usageRuleDesc || grant.name)}">${Fmt.escapeHtml(grant.name)}</span>
            <span class="cell-name__sub">${Fmt.escapeHtml(grant.seriesCode)}</span>
          </div>
        </td>
        <td class="num">${Fmt.credits(grant.creditTotal)}</td>
        <td class="num" style="color:var(--text-dim)">${Fmt.credits(grant.creditUsed)}</td>
        <td class="num"><span class="bar-mini"><i style="width:${Math.max(0, Math.min(100, grant.remainingPercent))}%"></i></span>${Fmt.credits(
          grant.creditResidual,
        )}</td>
        <td>${grant.expireAtMs ? `${Fmt.dateOnly(grant.expireAtMs)} <span class="cell-name__sub">${Fmt.relativeDays(grant.expireAtMs)}</span>` : "—"}</td>
        <td>${grantStatus(grant)}</td>
        <td class="cell-name__sub">${grant.firstSeenMs ? Fmt.dateTime(grant.firstSeenMs) : "首次观测中"}</td>
      </tr>`,
      )
      .join("");
  }

  function renderTimeline(data) {
    const events = data.claimTimeline || [];
    const box = $("timeline");
    $("timeline-hint").textContent = data.meta?.observationCount
      ? `${data.meta.observationCount} 次观测 · 时间是首次观测到该笔的时刻`
      : "来自本地快照";
    if (events.length === 0) {
      box.innerHTML = `<div class="empty" style="padding:28px">${EMPTY_DOODLE}<div class="empty__sub">还没有快照记录。每次刷新都会记一笔，这里会列出每笔活动额度的首次出现时间（≈ 领取时间）。</div></div>`;
      return;
    }
    box.innerHTML = events
      .slice(0, 12)
      .map(
        (event) => `<div class="tl-item">
        <div class="tl-item__top">
          <span class="tl-item__time">${Fmt.dateTime(event.firstSeenMs)}</span>
          <span class="tl-item__amount">+${Fmt.credits(event.creditTotal)}</span>
        </div>
        <div class="tl-item__name">${Fmt.escapeHtml(event.name)}</div>
        <div class="tl-item__sub">${event.expireAtMs ? `到期 ${Fmt.dateOnly(event.expireAtMs)}` : "无到期时间"} · 首次观测</div>
      </div>`,
      )
      .join("");
  }

  function renderModels(data) {
    const models = (data.modelBreakdown || []).slice(0, 8);
    const body = $("models-body");
    if (models.length === 0) {
      body.innerHTML = `<tr><td colspan="3"><div class="empty" style="padding:24px"><div class="empty__sub">还没有按模型的用量记录</div></div></td></tr>`;
      return;
    }
    body.innerHTML = models
      .map(
        (model) => `<tr>
        <td><span class="cell-name__sub" style="font-size:12px;color:var(--text)">${Fmt.escapeHtml(model.modelId)}</span></td>
        <td class="num">${Fmt.credits(model.credit)}</td>
        <td class="num" style="color:var(--text-mute)">${Fmt.count(model.calls)}</td>
      </tr>`,
      )
      .join("");
  }

  function renderFoot(data) {
    const paths = (data.meta?.readOnlyPaths || []).join(" · ");
    $("foot-paths").textContent = paths || "—";
    const meta = data.meta || {};
    const parts = [];
    if (meta.refreshIntervalMs) parts.push(`自动刷新 ${Math.round(meta.refreshIntervalMs / 1000)}s`);
    if (meta.observationCount) parts.push(`快照 ${meta.observationCount} 条`);
    if (meta.firstObservedAtMs) parts.push(`自 ${Fmt.dateOnly(meta.firstObservedAtMs)} 起`);
    if (data.connection?.port) parts.push(`本地端口 ${data.connection.port}`);
    $("foot-meta").textContent = parts.join(" · ");
  }

  function render() {
    const data = state.data;
    if (!data) return;
    renderConnection(data);
    renderPools(data);
    renderStrip(data);
    renderCharts(data);
    renderGrants(data);
    renderTimeline(data);
    renderModels(data);
    renderFoot(data);
    for (const button of document.querySelectorAll("#range-seg button")) {
      button.setAttribute("aria-pressed", String(Number(button.dataset.range) === state.range));
    }
  }

  function init() {
    initTheme();
    $("theme").addEventListener("click", () => {
      setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
    });
    $("refresh").addEventListener("click", () => void load(true));
    $("range-seg").addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button) return;
      state.range = Number(button.dataset.range);
      localStorage.setItem("scu.range", String(state.range));
      if (state.data) renderCharts(state.data);
      for (const item of document.querySelectorAll("#range-seg button")) {
        item.setAttribute("aria-pressed", String(Number(item.dataset.range) === state.range));
      }
    });
    window.matchMedia("(prefers-color-scheme: light)").addEventListener("change", () => {
      if (!localStorage.getItem("scu.theme")) initTheme();
    });
    void load(false);
    setInterval(() => void load(false), POLL_MS);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
