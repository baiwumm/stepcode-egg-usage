/* 看板前端：只渲染 /api/state 的结果，不接触任何凭证。
 * 纯展示映射函数同时挂到 globalThis.SCUView，便于零依赖 Node 单测直接覆盖口径与状态映射。 */
(function () {
  const Fmt =
    (typeof window !== "undefined" && window.Fmt) ||
    (typeof globalThis !== "undefined" ? globalThis.Fmt : null);
  const Charts =
    (typeof window !== "undefined" && window.Charts) ||
    (typeof globalThis !== "undefined" ? globalThis.Charts : null);

  const POLL_MS = 45_000;
  const RETRY_POLL_MS = 3_000;
  const FRESH_MIN_GAP_MS = 60_000;
  const CLOCK_SKEW_WARN_MS = 5 * 60_000;
  const FETCH_STATE_TIMEOUT_MS = 15_000;
  const FETCH_REFRESH_TIMEOUT_MS = 60_000;

  const storedView = Fmt.safeStorageGet("scu.tableView");
  const storedRange = Fmt.safeStorageGet("scu.chartRange");
  const state = {
    data: null,
    busy: false,
    offline: false,
    pendingForce: false,
    tableView: storedView === "batches" ? "batches" : "grants",
    range: storedRange === "day" || storedRange === "week" ? storedRange : "all",
  };

  const $ = (id) => document.getElementById(id);
  const svgIcon = (path) =>
    `<svg class="banner__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;

  const EMPTY_DOODLE = `<svg class="empty__doodle" viewBox="0 0 120 92" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g filter="url(#rough-sm)"><path d="M27 17h44l16 16v42H27z"/><path d="M71 17v16h16"/><path d="M41 47h38M41 59h28M41 71h20"/><path d="M92 66c5 3 7 7 6 11" stroke-dasharray="3 6"/></g></svg>`;

  /* ---------- 纯展示模型（不碰 DOM，可单测） ---------- */

  function safeHttpUrl(value) {
    if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return undefined;
    try {
      const url = new URL(value.trim());
      if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
      return url.href;
    } catch {
      return undefined;
    }
  }

  function fmtDays(days) {
    if (!Number.isFinite(days)) return "—";
    return days >= 10 ? String(Math.round(days)) : days.toFixed(1);
  }

  /** 可用天数说明：观测不足不编数；估算跨度超过最近到期时间时提示「到期前用不完」而不是甩出几十万天 */
  function daysEstimateText(data, grants, now = Date.now()) {
    const daysLeft = data.campaignDaysLeft;
    if (!Number.isFinite(daysLeft)) {
      if (data.campaignDaysReason === "insufficient-window") return "观测满 24 小时后估算天数";
      return "近 7 日无消耗，暂不估算";
    }
    const list = Array.isArray(grants) ? grants : [];
    const expiries = list
      .filter((g) => !g.expired && g.creditResidual > 0 && Number.isFinite(g.expireAtMs))
      .map((g) => g.expireAtMs);
    const nearestExpiry = expiries.length > 0 ? Math.min(...expiries) : undefined;
    const daysToExpiry = nearestExpiry !== undefined ? (nearestExpiry - now) / 86_400_000 : Number.POSITIVE_INFINITY;
    if (daysToExpiry > 0 && daysLeft > daysToExpiry) {
      return "按当前消耗，到期前用不完";
    }
    const basis = data.campaignDaysBasis === "all" ? "全部耗速" : "活动耗速";
    const pretty =
      daysLeft > 365 ? `${(daysLeft / 365).toFixed(1)} 年` : `${fmtDays(daysLeft)} 天`;
    return `按${basis}约 ${pretty}`;
  }

  /** 四张概览卡：过期未用绑定 expiredResidual；从未拿到 grants 数据时显示 — 而不是 0。 */
  function buildCampaignCards(data, now = Date.now()) {
    const pool = (data.pools || []).find((item) => item.key === "campaign");
    const meta = data.grantsMeta || {};
    const hasGrantsList = Array.isArray(data.grants) && data.grants.length > 0;
    const hasData =
      Boolean(pool) ||
      data.grantsUpdatedAtMs !== undefined ||
      hasGrantsList;
    const initializing =
      data.initializing === true ||
      (data.connection && data.connection.message === "尚未刷新" && !hasData);
    const labels = ["未过期剩余", "累计领取", "已用", "过期未用"];

    if (initializing && !hasData) {
      return labels.map((label) => ({
        label,
        value: "—",
        line1: "正在首次同步…",
        line2: "读取 StepCode 本地服务中",
        tone: "mute",
        tag: "",
        title: "首次同步进行中",
      }));
    }
    if (!hasData) {
      return labels.map((label) => ({
        label,
        value: "—",
        line1: "尚未获取到有效额度数据",
        line2: data.error ? "拉取失败，可点击刷新重试" : "数据未知时不以 0 展示",
        tone: "mute",
        tag: "",
        title: "没有确认过的 grants 数据时显示 —，不把未知显示成 0",
      }));
    }

    const grants = data.grants || [];
    const grantCount = pool?.grantCount ?? grants.length;
    const activeCount =
      pool?.activeCount !== undefined ? pool.activeCount : grants.filter((g) => !g.expired).length;
    const remaining = pool?.remaining ?? meta.remaining ?? 0;
    const usableResidual = pool?.usableResidual ?? remaining;
    const granted = pool?.grantedTotal ?? meta.total ?? 0;
    const used = pool?.grantedUsed ?? 0;
    const expired = pool?.expiredResidual ?? meta.expiredResidual ?? 0;
    const tag = data.grantsStale ? "上次数据" : "";

    const heldDiff = remaining - usableResidual;
    const remainingLine1 =
      heldDiff > 0
        ? `${activeCount} 笔未过期 · 暂不可用 ${Fmt.compact(heldDiff)}`
        : `${activeCount} 笔未过期 · 当前可用 ${Fmt.compact(usableResidual)}`;

    return [
      {
        label: "未过期剩余",
        value: Fmt.compact(remaining),
        exact: remaining,
        line1: remainingLine1,
        line2: daysEstimateText(data, grants, now),
        tone: remaining > 0 ? "ok" : "mute",
        tag,
        title: `精确未过期剩余 ${Fmt.credits(remaining)}；当前可用（usableNow）剩余 ${Fmt.credits(usableResidual)}`,
      },
      {
        label: "累计领取",
        value: Fmt.compact(granted),
        exact: granted,
        line1: grantCount > 0 ? `${grantCount} 笔发放` : "暂无发放记录",
        line2: `精确 ${Fmt.credits(granted)}`,
        tone: "mute",
        tag,
        title: `精确累计领取 ${Fmt.credits(granted)}（含已过期 grant 面额合计）`,
      },
      {
        label: "已用",
        value: Fmt.compact(used),
        exact: used,
        line1: granted > 0 ? `占累计领取 ${Fmt.pct((used / granted) * 100)}` : "—",
        line2: `精确 ${Fmt.credits(used)}`,
        tone: "mute",
        tag,
        title: `精确已用 ${Fmt.credits(used)}（含已过期那部分已用）`,
      },
      {
        label: "过期未用",
        value: Fmt.compact(expired),
        exact: expired,
        line1: expired > 0 ? "过期作废，已不可用" : "没有过期浪费",
        line2: granted > 0 ? `占累计领取 ${Fmt.pct((expired / granted) * 100)}` : "已过期未用完的剩余量",
        tone: expired > 0 ? "warn" : "mute",
        tag,
        title: `已过期但没用完的量：${Fmt.credits(expired)}（未过期剩余不在这个指标里）`,
      },
    ];
  }

  function grantStatusModel(grant) {
    const fallback = { text: "暂不可用", tone: "chip--mute" };
    const item =
      {
        "used-up": { text: "已用完", tone: "chip--done" },
        expired: { text: "已过期", tone: "chip--past" },
        usable: { text: "可用", tone: "chip--ok" },
        scheduled: { text: `${Fmt.relativeDays(grant.nextUsableAtMs)}可用`, tone: "chip--warn" },
        unavailable: fallback,
      }[grant.state] || fallback;
    const code = grant.status === null || grant.status === undefined ? "—" : String(grant.status);
    // 原始码原样可见；有已核实文案（内置或 labels.json）时并列展示，不写「状态 发放完成」这种别扭文案
    const upstreamText =
      grant.status === null || grant.status === undefined
        ? "status —"
        : grant.statusLabel
          ? `${grant.statusLabel} (${code})`
          : `状态码 ${code}`;
    return {
      ...item,
      upstreamText,
      title: `展示状态由剩余量、到期时间和 usableNow 推出；上游原始 status=${code}${grant.statusLabel ? `（${grant.statusLabel}）` : ""}`,
    };
  }

  function grantStatusHtml(grant) {
    const model = grantStatusModel(grant);
    return `<div class="status-stack" title="${Fmt.escapeHtml(model.title)}">
      <span class="chip ${model.tone}">${Fmt.escapeHtml(model.text)}</span>
      <span class="status-code">${Fmt.escapeHtml(model.upstreamText)}</span>
    </div>`;
  }

  /**
   * 活动轮次状态：按 AGENTS 原样展示上游码、不猜语义。
   * 已核实码用内置/操作者文案；未知码给中性「无对应发放」+ 行内可见 state 码，绝不一律写「未领取」。
   */
  function roundModel(activity) {
    const rawState = activity.state === null || activity.state === undefined ? null : Number(activity.state);
    const known = {
      1: { text: "可领取", tone: "chip--ok" },
      2: { text: "本批已领完", tone: "chip--mute" },
      3: { text: "已领取", tone: "chip--done" },
      4: { text: "待实名认证", tone: "chip--warn" },
    }[rawState];

    const chipText = known ? activity.stateLabel || known.text : activity.stateLabel || "无对应发放";
    const tone = known ? known.tone : "chip--mute";
    const codeText = rawState === null ? "state —" : `state ${rawState}`;

    const extra = [];
    if (
      (activity.waitReason !== null && activity.waitReason !== undefined && activity.waitReason !== 0) ||
      activity.waitReasonLabel
    ) {
      extra.push(`waitReason=${activity.waitReason ?? "—"}${activity.waitReasonLabel ? ` (${activity.waitReasonLabel})` : ""}`);
    }
    if (
      (activity.ineligibleReason !== null && activity.ineligibleReason !== undefined && activity.ineligibleReason !== 0) ||
      activity.ineligibleReasonLabel
    ) {
      extra.push(
        `ineligibleReason=${activity.ineligibleReason ?? "—"}${activity.ineligibleReasonLabel ? ` (${activity.ineligibleReasonLabel})` : ""}`,
      );
    }

    const linkUrl = safeHttpUrl(activity.verifyUrl);
    const linkText =
      rawState === 1 ? "领取入口 ↗" : rawState === 4 ? "认证入口 ↗" : "活动链接 ↗";
    const hoverParts = [
      `上游活动列表原始码：state=${activity.state ?? "—"}，waitReason=${activity.waitReason ?? "—"}，ineligibleReason=${activity.ineligibleReason ?? "—"}`,
      "该行在 grants 明细里没有同 seriesCode 的发放记录，金额不计入任何合计",
    ];
    if (activity.sinceMs) hoverParts.push(`当前这组上游码自 ${Fmt.dateTime(activity.sinceMs)} 起未变（本地观测）`);

    return {
      chipText,
      tone,
      codeText,
      extraText: extra.join(" · "),
      linkUrl,
      linkText,
      hover: hoverParts.join("；"),
    };
  }

  function batchStatusModel(batch) {
    if (batch.remaining <= 0 && batch.expiredResidual <= 0) return { text: "已用完", tone: "chip--done", note: "" };
    if (batch.expired) return { text: "已过期", tone: "chip--past", note: "" };
    if (batch.usableResidual > 0) {
      return {
        text: "可用",
        tone: "chip--ok",
        note: batch.remaining > batch.usableResidual ? "含暂不可用部分" : "",
      };
    }
    return { text: "暂不可用", tone: "chip--mute", note: "" };
  }

  function batchWasteInfo(batch) {
    if (!batch.expired) {
      return { text: "—", cls: "num text-mute", title: "批次尚未到期，暂无过期未用量（显示 — 以区别于「到期后零浪费」）" };
    }
    if (batch.expiredResidual > 0) {
      return { text: Fmt.credits(batch.expiredResidual), cls: "num num-warn", title: "已过期但未用完、已经作废的额度" };
    }
    return { text: "0", cls: "num num-used", title: "批次已到期且全部用完（真实 0 浪费）" };
  }

  function expiryCell(grant) {
    if (!grant.expireAtMs) return `<span class="text-mute">—</span>`;
    const soon = !grant.expired && grant.expireAtMs - Date.now() <= 3 * 86_400_000;
    const tone = grant.expired ? "exp exp--past" : soon ? "exp exp--soon" : "exp";
    return `<span class="${tone}">${Fmt.dateTimeSeconds(grant.expireAtMs)}</span>`;
  }

  function compareRows(left, right) {
    const byCode = String(right.code).localeCompare(String(left.code), "en", { numeric: true });
    if (byCode !== 0) return byCode;
    if (left.expireAtMs !== undefined && right.expireAtMs !== undefined) {
      const byExpiry = right.expireAtMs - left.expireAtMs;
      if (byExpiry !== 0) return byExpiry;
    }
    return (right.residual ?? 0) - (left.residual ?? 0);
  }

  function tableHeadHtml(view) {
    const cols =
      view === "batches"
        ? [
            ["批次到期", "", "批次内 grant 的共同到期时间（本地时区）"],
            ["笔数", "num", "归并到该到期时间的 grant 笔数，悬停看包含的批次编号"],
            ["发放", "num", "批次内各笔 creditTotal 之和"],
            ["已用", "num", "批次内各笔 creditUsed 之和（含过期那部分已用）"],
            ["剩余", "num", "批次内未过期部分的剩余（不含已过期剩余）"],
            ["过期未用", "num", "批次内已过期且未用完的量；尚未到期的批次显示 —"],
            ["状态", "", "按批次剩余、是否过期和 usableNow 归并展示"],
          ]
        : [
            ["活动 / 批次", "", "主行为活动名称（name 为空时显示编号），次行为上游批次编号 seriesCode（形似日期但不是领取日）"],
            ["总额", "num", "该笔 grant 的面额 creditTotal"],
            ["已用", "num", "该笔 grant 的已用 creditUsed"],
            ["剩余", "num", "该笔 grant 的剩余 creditResidual"],
            ["有效期至", "", "上游 expireAt（本地时区，精确到秒）；3 天内到期标琥珀色"],
            ["状态", "", "主标签由剩余量、到期时间和 usableNow 推出；下方为上游原始 status 码及已核实文案"],
            [
              "领取时间",
              "",
              "保留列名「领取时间」（上游不返回该字段）：实际显示看板第一次看到这笔逻辑额度的观测时刻；启用前已存在显示 --",
            ],
          ];
    return `<tr>${cols
      .map(([label, cls, title]) =>
        `<th scope="col"${cls ? ` class="${cls}"` : ""} title="${Fmt.escapeHtml(title)}">${label}</th>`,
      )
      .join("")}</tr>`;
  }

  function grantRow(grant) {
    const named = grant.name !== grant.seriesCode;
    const preExisting = Boolean(grant.preExisting || !grant.firstSeenMs);
    const claimTime = preExisting ? "--" : Fmt.dateTime(grant.firstSeenMs);
    const claimTitle = preExisting
      ? `看板启用前已存在（首次观测不晚于 ${grant.firstSeenMs ? Fmt.dateTime(grant.firstSeenMs) : "启用时刻"}），非上游领取时间，故显示 --`
      : "看板第一次看到这笔逻辑额度的时刻（观测值，非上游返回的领取时间）";
    const width =
      typeof grant.remainingPercent === "number" && Number.isFinite(grant.remainingPercent)
        ? Math.max(0, Math.min(100, grant.remainingPercent))
        : 0;
    return `<tr>
        <td class="cell-main" data-label="活动 / 批次">
          <div class="cell-name">
            <span class="cell-name__title">${named ? Fmt.escapeHtml(grant.name) : Fmt.escapeHtml(grant.seriesCode)}</span>
            ${named ? `<span class="cell-name__sub">${Fmt.escapeHtml(grant.seriesCode)}</span>` : ""}
            ${
              grant.usageRuleDesc
                ? `<span class="cell-name__rule" title="${Fmt.escapeHtml(grant.usageRuleDesc)}">${Fmt.escapeHtml(grant.usageRuleDesc)}</span>`
                : ""
            }
          </div>
        </td>
        <td class="num" data-label="总额">${Fmt.credits(grant.creditTotal)}</td>
        <td class="num num-used" data-label="已用">${Fmt.credits(grant.creditUsed)}</td>
        <td class="num" data-label="剩余"><span class="bar-mini" aria-hidden="true"><i style="width:${width}%"></i></span>${Fmt.credits(
          grant.creditResidual,
        )}</td>
        <td data-label="有效期至">${expiryCell(grant)}</td>
        <td class="cell-status" data-label="状态">${grantStatusHtml(grant)}</td>
        <td class="cell-claim" data-label="领取时间" title="${Fmt.escapeHtml(claimTitle)}">${claimTime}</td>
      </tr>`;
  }

  function roundRow(activity) {
    const model = roundModel(activity);
    const extras = [
      model.extraText
        ? `<span class="status-extra">${Fmt.escapeHtml(model.extraText)}</span>`
        : "",
      model.linkUrl
        ? `<a class="round-link" href="${Fmt.escapeHtml(model.linkUrl)}" target="_blank" rel="noopener noreferrer">${model.linkText}</a>`
        : "",
    ]
      .filter(Boolean)
      .join("");
    return `<tr>
        <td class="cell-main" data-label="活动 / 批次">
          <div class="cell-name">
            <span class="cell-name__title">${Fmt.escapeHtml(activity.seriesCode)}</span>
            <span class="cell-name__sub">活动轮次 · 无同系列 grant</span>
          </div>
        </td>
        <td class="num text-mute" data-label="总额" title="活动轮次不是已发放额度，不计入合计">—</td>
        <td class="num text-mute" data-label="已用">—</td>
        <td class="num text-mute" data-label="剩余">—</td>
        <td data-label="有效期至"><span class="text-mute">—</span></td>
        <td class="cell-status" data-label="状态">
          <div class="status-stack" title="${Fmt.escapeHtml(model.hover)}">
            <span class="chip ${model.tone}">${Fmt.escapeHtml(model.chipText)}</span>
            <span class="status-code">${Fmt.escapeHtml(model.codeText)}</span>
            ${extras}
          </div>
        </td>
        <td class="cell-claim" data-label="领取时间" title="活动轮次未对应已发放 grant，无首次观测时刻">--</td>
      </tr>`;
  }

  function batchRow(batch) {
    const status = batchStatusModel(batch);
    const waste = batchWasteInfo(batch);
    return `<tr>
        <td data-label="批次到期">${batch.expireAtMs ? expiryCell({ expireAtMs: batch.expireAtMs, expired: batch.expired }) : `<span class="text-mute">无到期时间</span>`}</td>
        <td class="num" data-label="笔数" title="包含：${batch.seriesCodes.map((code) => Fmt.escapeHtml(code)).join("、")}">${Fmt.count(batch.grantCount)}</td>
        <td class="num" data-label="发放">${Fmt.credits(batch.grantedTotal)}</td>
        <td class="num num-used" data-label="已用">${Fmt.credits(batch.grantedUsed)}</td>
        <td class="num" data-label="剩余">${Fmt.credits(batch.remaining)}</td>
        <td class="${waste.cls}" data-label="过期未用" title="${Fmt.escapeHtml(waste.title)}">${waste.text}</td>
        <td class="cell-status" data-label="状态">
          <div class="status-stack">
            <span class="chip ${status.tone}">${status.text}</span>
            ${status.note ? `<span class="status-code">${status.note}</span>` : ""}
          </div>
        </td>
      </tr>`;
  }

  function downsamplePoints(points, maxPoints = 360) {
    if (!Array.isArray(points) || points.length <= maxPoints || maxPoints < 2) return Array.isArray(points) ? [...points] : [];
    const out = [];
    const seen = new Set();
    const stride = (points.length - 1) / (maxPoints - 1);
    for (let i = 0; i < maxPoints; i += 1) {
      const index = Math.round(i * stride);
      if (!seen.has(index)) {
        seen.add(index);
        out.push(points[index]);
      }
    }
    const last = points[points.length - 1];
    if (out[out.length - 1] !== last) out[out.length - 1] = last;
    return out;
  }

  /* ---------- DOM 渲染 ---------- */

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

  function isInitialLoading(data) {
    if (!data) return true;
    const hasCampaignPool = (data.pools || []).some((p) => p.key === "campaign");
    return (
      data.initializing === true ||
      (data.connection?.message === "尚未刷新" && !data.grantsUpdatedAtMs && !hasCampaignPool && !data.grants?.length)
    );
  }

  function renderConnection(data) {
    const conn = $("conn");
    const connection = data.connection || {};
    $("conn-port").textContent = connection.port ? `:${connection.port}` : "";

    if (isInitialLoading(data)) {
      conn.className = "conn conn--warn";
      $("conn-text").textContent = "正在首次同步…";
      $("updated").textContent = "同步中";
      renderBanner(null);
      return;
    }

    const ok = connection.state === "connected";
    const planStatus = (data.account || {}).planStatus || "unknown";
    const warn = data.stale || data.error || planStatus === "expired" || planStatus === "unavailable";
    conn.className = "conn " + (ok ? (warn ? "conn--warn" : "conn--ok") : "conn--bad");
    const labels = {
      connected: "已连接",
      "not-running": "StepCode 未运行",
      "no-log": "找不到日志",
      "no-port": "等待启动记录",
      unauthorized: "认证失败",
      "secret-error": "读取密钥失败",
      error: "连接异常",
    };

    let text = labels[connection.state] || connection.state || "未知";
    if (ok) {
      if (planStatus === "expired") text = "登录已过期";
      else if (data.error?.kind === "partial" || data.grantsStale) text = "部分数据未更新";
      else if (data.error?.kind === "snapshot") text = "已连接 · 快照未落库";
      else if (data.stale) text = "已连接 · 数据可能过期";
      else text = "已连接";
    }
    $("conn-text").textContent = text;
    const updatedAt = data.grantsUpdatedAtMs || data.fetchedAtMs;
    $("updated").textContent = updatedAt ? `更新 ${Fmt.time(updatedAt)}` : "尚未成功更新";

    if (!ok) {
      renderBanner({
        tone: "bad",
        title: connection.message || "暂时连不上 StepCode",
        text: connection.state === "secret-error" ? connection.secretPath : connection.logPath,
      });
    } else if (planStatus === "expired") {
      renderBanner({ tone: "bad", title: "Step 账号登录已过期", text: "在 StepCode 里重新登录后点一次刷新" });
    } else if (planStatus === "unavailable" || planStatus === "transient") {
      renderBanner({ tone: "warn", title: "暂时拿不到上游套餐用量数据", text: "会自动重试，活动额度按 grants 接口结果照常展示" });
    } else if (data.error?.kind === "snapshot") {
      renderBanner({ tone: "warn", title: "本地快照写入失败（上方额度数字仍是本轮新拉到的）", text: data.error.message });
    } else if (data.error) {
      renderBanner({
        tone: "warn",
        title: "部分数据刷新失败，相关区域保留上一次成功数据（见「上次数据」角标）",
        text: data.error.message,
      });
    } else if (data.stale) {
      renderBanner({ tone: "warn", title: "当前展示的是缓存数据", text: "" });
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

  function renderCampaign(data) {
    const cards = buildCampaignCards(data);
    $("stats").innerHTML = cards
      .map(
        (item) => `<article class="card stat stat--${item.tone}" title="${Fmt.escapeHtml(item.title)}">
        <div class="stat__label"><span>${Fmt.escapeHtml(item.label)}</span>${
          item.tag ? `<span class="stat__tag">${Fmt.escapeHtml(item.tag)}</span>` : ""
        }</div>
        <div class="stat__value"><span class="stat__num">${Fmt.escapeHtml(item.value)}</span></div>
        <div class="stat__notes">
          <span class="stat__note">${Fmt.escapeHtml(item.line1)}</span>
          <span class="stat__note stat__note--sub">${Fmt.escapeHtml(item.line2)}</span>
        </div>
      </article>`,
      )
      .join("");
  }

  function renderCampaignFlag(data) {
    const available = data.campaigns?.hasAvailableActivity === true;
    document.title = available ? "有可领活动 · StepCode 活动额度看板" : "StepCode 活动额度看板";
    $("grants-hint").textContent = available ? "上游标记有可领活动，领取后点「刷新」查看" : "";
  }

  function syncSegmented(selector, attr, current) {
    document.querySelectorAll(selector).forEach((btn) => {
      const active = btn.getAttribute(attr) === current;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  function renderMainTable(data) {
    syncSegmented("[data-table-view]", "data-table-view", state.tableView);
    const head = $("main-table-head");
    const body = $("grants-body");
    const batches = data.grantBatches || [];
    const grants = data.grants || [];

    if (state.tableView === "batches") {
      head.innerHTML = tableHeadHtml("batches");
      $("batches-hint").textContent = batches.length
        ? `${batches.length} 个到期批次 · 同一到期时间归并`
        : "按到期时间归批";
      if (batches.length === 0) {
        body.innerHTML = `<tr class="row--empty"><td class="empty-cell" colspan="7"><div class="empty">
          <div class="empty__sub">还没有已发放的 grant 可按期归批。切回「按笔明细」也可查看活动轮次。</div>
        </div></td></tr>`;
        return;
      }
      body.innerHTML = batches.map((batch) => batchRow(batch)).join("");
      return;
    }

    head.innerHTML = tableHeadHtml("grants");
    const grantedCodes = new Set(grants.map((grant) => grant.seriesCode));
    const rounds = (data.campaigns?.activities || []).filter((activity) => !grantedCodes.has(activity.seriesCode));
    $("batches-hint").textContent = `${grants.length} 笔 grant${rounds.length ? ` · ${rounds.length} 个未发轮次` : ""}`;

    if (grants.length === 0 && rounds.length === 0) {
      body.innerHTML = `<tr class="row--empty"><td class="empty-cell" colspan="7"><div class="empty">
        ${EMPTY_DOODLE}
        <div class="empty__title">当前没有活动额度</div>
        <div class="empty__sub">接口成功返回了空列表。领取活动后点「刷新」即可看到每笔的总额、已用、剩余与到期时间。</div>
      </div></td></tr>`;
      return;
    }

    const rows = [
      ...grants.map((grant) => ({
        code: grant.seriesCode,
        expireAtMs: grant.expireAtMs,
        residual: grant.creditResidual,
        html: grantRow(grant),
      })),
      ...rounds.map((activity) => ({
        code: activity.seriesCode,
        expireAtMs: undefined,
        residual: 0,
        html: roundRow(activity),
      })),
    ];
    body.innerHTML = rows.sort(compareRows).map((row) => row.html).join("");
  }

  function renderRemain(data) {
    syncSegmented("[data-range]", "data-range", state.range);
    const allPoints = (data.remainingHistory || [])
      .filter((point) => point.campaignResidual !== undefined && point.campaignResidual !== null)
      .map((point) => ({ atMs: point.atMs, value: point.campaignResidual }));

    const rangeMs =
      state.range === "day" ? 86_400_000 : state.range === "week" ? 7 * 86_400_000 : Infinity;
    const cutoff = Number.isFinite(rangeMs) ? Date.now() - rangeMs : -Infinity;
    const inRange = allPoints.filter((point) => point.atMs >= cutoff);
    const points = downsamplePoints(inRange, 360);

    const series = points.length > 0 ? [{ label: "未过期剩余", color: "var(--amber)", points }] : [];

    if (points.length > 0) {
      const first = points[0].atMs;
      const last = points[points.length - 1].atMs;
      $("remain-caption").textContent = `${Fmt.dateTime(first)} – ${Fmt.dateTime(last)} · ${points.length} 个点`;
    } else {
      $("remain-caption").textContent = allPoints.length > 0 ? "所选时间范围内暂无观测点，可切「全部」查看" : "随刷新持续积累本地快照";
    }

    Charts.area($("chart-remain"), {
      series,
      emptyText: allPoints.length > 0 ? "该时间范围内暂无快照，请切换时间范围查看" : "还没有快照，稍后这里会出现未过期剩余走势",
      xFormat: (at, span) => Fmt.axisTime(at, span),
      yFormat: (value) => Fmt.compact(value),
      tooltipTimeFormat: (at) => Fmt.dateTimeSeconds(at),
      tooltipValueFormat: (value) => Fmt.credits(value),
      ariaLabel:
        points.length > 0
          ? `未过期剩余走势图，${Fmt.dateTimeSeconds(points[0].atMs)} 至 ${Fmt.dateTimeSeconds(
              points[points.length - 1].atMs,
            )}，共 ${points.length} 个展示点，最新值 ${Fmt.credits(points[points.length - 1].value)}`
          : "未过期剩余走势图，暂无数据",
    });
  }

  function renderTimeline(data) {
    const events = data.appearances || [];
    const box = $("timeline");
    const appeared = events.filter((event) => !event.preExisting);
    const limitNote = appeared.length >= 60 ? " · 只显示最近 60 条" : "";
    $("timeline-hint").textContent = data.meta?.observationCount
      ? `${data.meta.observationCount} 次观测 · 时间为本地首次观测时刻（非上游领取时间）${limitNote}`
      : `时间为本地观测时刻${limitNote}`;

    const cards = appeared.map((event) => {
      const when = !event.prevObsAtMs
        ? `首次看到 ${Fmt.dateTime(event.firstSeenMs)}`
        : event.firstSeenMs - event.prevObsAtMs < 60_000
          ? "在不到 1 分钟的两次观测之间出现"
          : `在 ${Fmt.dateTime(event.prevObsAtMs)} ～ ${Fmt.dateTime(event.firstSeenMs)} 之间出现`;
      const named = event.name !== event.seriesCode;
      const firstAmount =
        event.firstCreditTotal !== undefined && Number.isFinite(event.firstCreditTotal)
          ? event.firstCreditTotal
          : event.creditTotal;
      const adjusted = firstAmount !== event.creditTotal;
      const expiryText = event.expireAtMs
        ? event.expireAtMs <= Date.now()
          ? `已于 ${Fmt.dateOnly(event.expireAtMs)} 过期`
          : `${Fmt.dateOnly(event.expireAtMs)} 到期`
        : "无到期时间";

      return `<div class="tl-item">
        <div class="tl-item__top">
          <span class="tl-item__time">${Fmt.dateTime(event.firstSeenMs)}</span>
          <span class="tl-item__amount">+${adjusted ? Fmt.compact(firstAmount) : Fmt.credits(event.creditTotal)}</span>
        </div>
        <div class="tl-item__name">${named ? Fmt.escapeHtml(event.name) : `活动 ${Fmt.escapeHtml(event.seriesCode)}`}</div>
        <div class="tl-item__sub">${when} · ${expiryText}</div>
        ${adjusted ? `<div class="tl-item__adjust">首次观测为 ${Fmt.compact(firstAmount)}，后原地调整为 ${Fmt.compact(event.creditTotal)}（同一笔）</div>` : ""}
      </div>`;
    });

    const fallbackPre = events.filter((event) => event.preExisting);
    const preCount = data.appearanceSummary ? data.appearanceSummary.preExistingCount : fallbackPre.length;
    const preTotal = data.appearanceSummary
      ? data.appearanceSummary.preExistingTotal
      : fallbackPre.reduce((sum, event) => sum + event.creditTotal, 0);

    if (preCount > 0) {
      cards.push(`<div class="tl-item" title="看板第一次落库前已经存在的逻辑额度，按各笔首次观测面额汇总">
        <div class="tl-item__top">
          <span class="tl-item__time">首次观测前已有</span>
          <span class="tl-item__amount">共 ${Fmt.compact(preTotal)}</span>
        </div>
        <div class="tl-item__name">看板启用前已有 · ${Fmt.count(preCount)} 笔</div>
        <div class="tl-item__sub">首次观测（${Fmt.dateTime(data.meta?.firstObservedAtMs)}）前已存在，实际首次出现更早</div>
      </div>`);
    }

    if (cards.length === 0) {
      box.innerHTML = `<div class="empty" style="padding:28px">${EMPTY_DOODLE}<div class="empty__sub">还没有记录。之后新出现的额度会列在这里，并给出出现的时间段。</div></div>`;
      return;
    }
    box.innerHTML = cards.join("");
  }

  function renderFoot(data) {
    const paths = (data.meta?.readOnlyPaths || []).join(" · ");
    $("foot-paths").textContent = paths || "—";
    const meta = data.meta || {};
    const parts = [];
    if (meta.refreshIntervalMs) parts.push(`服务端刷新 ${Math.round(meta.refreshIntervalMs / 1000)}s`);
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
    renderCampaignFlag(data);
    renderMainTable(data);
    renderRemain(data);
    renderTimeline(data);
    renderFoot(data);
  }

  function renderOffline(message) {
    $("stats").classList.add("is-offline");
    const conn = $("conn");
    conn.className = "conn conn--bad";
    $("conn-text").textContent = "看板服务离线";
    renderBanner({
      tone: "bad",
      title: state.data ? "连不上看板自身的本地服务（下方保留最后画面）" : "连不上看板自身的本地服务",
      text: message,
    });
    if (state.data) {
      renderCampaign({ ...state.data, grantsStale: true });
    } else {
      renderCampaign({ pools: [], grants: [], error: { kind: "offline", message } });
    }
  }

  let lastFreshAt = 0;

  async function load(force) {
    if (state.busy) {
      if (force) state.pendingForce = true;
      return;
    }
    state.busy = true;
    const button = $("refresh");
    // 只有手动/聚焦触发的 fresh 请求才旋转并禁用按钮；45s 后台静默轮询不动按钮
    if (force) {
      lastFreshAt = Date.now();
      button.disabled = true;
      button.classList.add("is-loading");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), force ? FETCH_REFRESH_TIMEOUT_MS : FETCH_STATE_TIMEOUT_MS);
    try {
      const response = await fetch(force ? "/api/refresh" : "/api/state", {
        method: force ? "POST" : "GET",
        headers: { accept: "application/json" },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`本地服务返回 HTTP ${response.status}`);
      state.data = await response.json();
      state.offline = false;
      $("stats").classList.remove("is-offline");
      render();
    } catch (error) {
      const message =
        error && error.name === "AbortError"
          ? force
            ? "刷新请求超过 60s 未返回，请稍后查看或检查 StepCode 状态"
            : "读取看板状态超时"
          : (error && error.message) || String(error);
      state.offline = true;
      renderOffline(message);
    } finally {
      clearTimeout(timer);
      state.busy = false;
      button.disabled = false;
      button.classList.remove("is-loading");
      if (state.pendingForce) {
        state.pendingForce = false;
        void load(true);
      }
    }
  }

  function syncThemeButton() {
    const btn = $("theme");
    const dark = document.documentElement.dataset.theme === "dark";
    btn.setAttribute("aria-pressed", dark ? "true" : "false");
    btn.setAttribute("aria-label", dark ? "切换到浅色纸面主题" : "切换到黑板深色主题");
    btn.title = dark ? "当前：黑板 · 点击切到浅色纸" : "当前：浅色纸 · 点击切到黑板";
  }

  function applyTheme(preference, persist) {
    const resolved = Fmt.resolveTheme(preference);
    document.documentElement.dataset.theme = resolved;
    if (persist) Fmt.safeStorageSet("scu.theme", resolved);
    syncThemeButton();
  }

  function init() {
    applyTheme(document.documentElement.dataset.theme || "light", false);
    let themeTouched = false;
    $("theme").addEventListener("click", () => {
      themeTouched = true;
      applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark", true);
    });

    // localStorage 没手动选过时，读取 /api/config 的 theme（默认 light；显式 system 则跟随系统）
    if (!Fmt.safeStorageGet("scu.theme")) {
      fetch("/api/config", { headers: { accept: "application/json" } })
        .then((res) => (res.ok ? res.json() : null))
        .then((cfg) => {
          if (themeTouched || !cfg || !cfg.theme || Fmt.safeStorageGet("scu.theme")) return;
          applyTheme(cfg.theme, false);
          if (cfg.theme === "system" && typeof window.matchMedia === "function") {
            const media = window.matchMedia("(prefers-color-scheme: dark)");
            media.addEventListener?.("change", () => {
              if (!Fmt.safeStorageGet("scu.theme")) applyTheme("system", false);
            });
          }
        })
        .catch(() => undefined);
    }

    document.querySelectorAll("[data-table-view]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.tableView = btn.getAttribute("data-table-view") === "batches" ? "batches" : "grants";
        Fmt.safeStorageSet("scu.tableView", state.tableView);
        if (state.data) renderMainTable(state.data);
      });
    });
    document.querySelectorAll("[data-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const value = btn.getAttribute("data-range");
        state.range = value === "day" || value === "week" ? value : "all";
        Fmt.safeStorageSet("scu.chartRange", state.range);
        if (state.data) renderRemain(state.data);
      });
    });

    $("refresh").addEventListener("click", () => void load(true));
    const refreshOnReturn = () => {
      if (document.visibilityState !== "visible" || Date.now() - lastFreshAt < FRESH_MIN_GAP_MS) return;
      void load(true);
    };
    document.addEventListener("visibilitychange", refreshOnReturn);
    window.addEventListener("focus", refreshOnReturn);

    let pollTimer = null;
    const schedulePoll = () => {
      if (pollTimer) clearTimeout(pollTimer);
      const delay = state.offline || isInitialLoading(state.data) ? RETRY_POLL_MS : POLL_MS;
      pollTimer = setTimeout(() => {
        void load(false).then(schedulePoll);
      }, delay);
    };
    void load(false).then(schedulePoll);
  }

  const pureApi = {
    safeHttpUrl,
    daysEstimateText,
    buildCampaignCards,
    grantStatusModel,
    roundModel,
    batchStatusModel,
    batchWasteInfo,
    compareRows,
    tableHeadHtml,
    grantRow,
    roundRow,
    batchRow,
    downsamplePoints,
  };
  if (typeof globalThis !== "undefined") globalThis.SCUView = pureApi;
  if (typeof window !== "undefined") window.SCUView = pureApi;

  if (typeof document !== "undefined" && typeof window !== "undefined") {
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
  }
})();
