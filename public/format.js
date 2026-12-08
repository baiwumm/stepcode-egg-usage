/* 数字与时间格式化：所有展示层格式只在这里定义一次 */
(function () {
  const creditFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
  const yuanFormat = new Intl.NumberFormat("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const intFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });

  function credits(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "—";
    return creditFormat.format(value);
  }

  function compact(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "—";
    const abs = Math.abs(value);
    if (abs >= 1e8) return trimZero(value / 1e8) + " 亿";
    if (abs >= 1e4) return trimZero(value / 1e4) + " 万";
    return creditFormat.format(value);
  }

  function trimZero(value) {
    return value.toFixed(2).replace(/\.?0+$/, "");
  }

  function count(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "—";
    return intFormat.format(value);
  }

  function pct(value) {
    if (value === null || value === undefined || !Number.isFinite(value)) return "—";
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

  function relativeFromNow(ms, now) {
    if (!ms) return "—";
    const diff = (now ?? Date.now()) - ms;
    const minute = 60_000;
    if (diff < minute) return "刚刚";
    if (diff < 60 * minute) return `${Math.round(diff / minute)} 分钟前`;
    if (diff < 24 * 60 * minute) return `${Math.round(diff / (60 * minute))} 小时前`;
    return `${Math.round(diff / (24 * 60 * minute))} 天前`;
  }

  function yuan(cents) {
    if (cents === null || cents === undefined || !Number.isFinite(cents)) return "—";
    // 金额固定两位小数：0 显示为 ¥0.00，与 StepCode 用量面板一致
    return "¥" + yuanFormat.format(cents / 100);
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

  window.Fmt = {
    credits,
    compact,
    count,
    pct,
    dateTime,
    time,
    monthDay,
    dateOnly,
    relativeDays,
    relativeFromNow,
    yuan,
    escapeHtml,
  };
})();
