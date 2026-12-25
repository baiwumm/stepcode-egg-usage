/* 数字与时间格式化：所有展示层格式只在这里定义一次。
 * 本文件在 <head> 同步加载：提前恢复主题避免深色用户看到浅色闪烁；同时挂到 globalThis 便于 Node 单测直接引用。 */
(function () {
  const creditFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
  const intFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });

  function safeStorageGet(key) {
    try {
      return typeof window !== "undefined" && window.localStorage ? window.localStorage.getItem(key) : null;
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      if (typeof window !== "undefined" && window.localStorage) window.localStorage.setItem(key, value);
    } catch {
      // 隐私模式 / 禁用存储时不影响主流程
    }
  }

  function resolveTheme(preference) {
    if (preference === "dark" || preference === "light") return preference;
    if (
      preference === "system" &&
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function"
    ) {
      return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    }
    return "light";
  }

  if (typeof document !== "undefined" && typeof window !== "undefined") {
    document.documentElement.dataset.theme = resolveTheme(safeStorageGet("scu.theme") || "light");
  }

  function credits(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "—";
    return creditFormat.format(value);
  }

  function trimZero(value) {
    // 先转 Number 消除 "-0.00" 之类残留，再去掉多余的 0
    return String(Number(value.toFixed(2)));
  }

  function compact(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "—";
    const abs = Math.abs(value);
    if (abs >= 1e8) return trimZero(value / 1e8) + " 亿";
    if (abs >= 1e4) {
      // 避免 99,999,999 四舍五入成「10000 万」而 1e8 是「1 亿」的单位跳变
      const wan = Number((value / 1e4).toFixed(2));
      if (Math.abs(wan) >= 10000) return trimZero(value / 1e8) + " 亿";
      return trimZero(value / 1e4) + " 万";
    }
    return creditFormat.format(value);
  }

  function count(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "—";
    return intFormat.format(value);
  }

  function pct(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "—";
    if (value === 0) return "0%";
    if (value > 0 && value < 0.1) return "<0.1%";
    if (value < 0 && value > -0.1) return ">-0.1%";
    return value >= 10 ? Math.round(value) + "%" : value.toFixed(1) + "%";
  }

  function dateTime(ms) {
    if (!ms) return "—";
    const date = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
      date.getMinutes(),
    )}`;
  }

  function dateTimeSeconds(ms) {
    if (!ms) return "—";
    const date = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(
      date.getMinutes(),
    )}:${pad(date.getSeconds())}`;
  }

  function time(ms) {
    if (!ms) return "—";
    const date = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function monthDay(ms) {
    if (!ms) return "—";
    const date = new Date(ms);
    return `${date.getMonth() + 1}/${date.getDate()}`;
  }

  function dateOnly(ms) {
    if (!ms) return "—";
    const date = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  /** 图表横轴自适应刻度：短跨度给 HH:mm（避免同一天五个刻度全是 12/25），跨天给月日时分，长跨度给月日 */
  function axisTime(ms, spanMs) {
    if (!ms) return "—";
    const span = Number.isFinite(spanMs) ? spanMs : 0;
    if (span > 0 && span < 24 * 3_600_000) return time(ms).slice(0, 5);
    if (span < 7 * 86_400_000) {
      const date = new Date(ms);
      return `${date.getMonth() + 1}/${date.getDate()} ${time(ms).slice(0, 5)}`;
    }
    return monthDay(ms);
  }

  /** 相对天数：今天 / 明天 / 3 天后 / 已过期 2 天 */
  function relativeDays(ms, now) {
    if (!ms) return "—";
    const day = 86_400_000;
    const startOfDay = (value) => {
      const date = new Date(value);
      date.setHours(0, 0, 0, 0);
      return date.getTime();
    };
    const diff = Math.round((startOfDay(ms) - startOfDay(now ?? Date.now())) / day);
    if (diff === 0) return "今天";
    if (diff === 1) return "明天";
    if (diff === -1) return "昨天";
    return diff > 0 ? `${diff} 天后` : `已过期 ${Math.abs(diff)} 天`;
  }

  function escapeHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (char) => {
      switch (char) {
        case "&":
          return "&amp;";
        case "<":
          return "&lt;";
        case ">":
          return "&gt;";
        case '"':
          return "&quot;";
        default:
          return "&#39;";
      }
    });
  }

  const api = {
    credits,
    compact,
    count,
    pct,
    dateTime,
    dateTimeSeconds,
    time,
    monthDay,
    dateOnly,
    axisTime,
    relativeDays,
    escapeHtml,
    safeStorageGet,
    safeStorageSet,
    resolveTheme,
  };
  if (typeof window !== "undefined") window.Fmt = api;
  if (typeof globalThis !== "undefined") globalThis.Fmt = api;
})();
