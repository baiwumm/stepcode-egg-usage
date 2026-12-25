/* 手绘 SVG 面积图：刻度自适应、精确 hover 值、支持触屏与键盘，无第三方依赖。 */
(function () {
  const W = 720;
  const H = 240;
  const PAD_BASE = { top: 16, right: 14, bottom: 28, left: 46 };
  const NS = "http://www.w3.org/2000/svg";
  const tipEl = () => document.getElementById("tip");

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) =>
      ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : ch === ">" ? "&gt;" : ch === '"' ? "&quot;" : "&#39;",
    );
  }

  function el(name, attrs) {
    const node = document.createElementNS(NS, name);
    for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, String(value));
    return node;
  }

  function rand(seed) {
    let h = Math.imul(seed ^ 0x9e3779b9, 2654435761);
    h ^= h >>> 15;
    h = Math.imul(h, 2246822507);
    h ^= h >>> 13;
    return (h >>> 0) / 4294967296;
  }

  function jitter(seed, amp) {
    return (rand(seed) - 0.5) * 2 * amp;
  }

  function roughPath(points, amp, seed) {
    if (points.length === 0) return "";
    const out = [`M${points[0].x.toFixed(1)},${points[0].y.toFixed(1)}`];
    let cursor = seed;
    for (let index = 1; index < points.length; index += 1) {
      const from = points[index - 1];
      const to = points[index];
      const distance = Math.hypot(to.x - from.x, to.y - from.y);
      const steps = Math.max(1, Math.min(8, Math.round(distance / 14)));
      for (let step = 1; step <= steps; step += 1) {
        const ratio = step / steps;
        const x = from.x + (to.x - from.x) * ratio;
        const y = from.y + (to.y - from.y) * ratio;
        const offset = step === steps ? jitter((cursor += 1), amp * 0.55) : jitter((cursor += 1), amp);
        out.push(`L${x.toFixed(1)},${(y + offset).toFixed(1)}`);
      }
    }
    return out.join(" ");
  }

  function showTip(html, clientX, clientY) {
    const tip = tipEl();
    if (!tip) return;
    tip.innerHTML = html;
    tip.classList.add("is-on");
    tip.setAttribute("aria-hidden", "false");
    const padding = 14;
    const rect = tip.getBoundingClientRect();
    let left = clientX + padding;
    let top = clientY - rect.height - 10;
    if (left + rect.width > window.innerWidth - 12) left = clientX - rect.width - padding;
    if (top < 8) top = clientY + padding;
    tip.style.left = Math.max(8, left) + "px";
    tip.style.top = Math.max(8, Math.min(window.innerHeight - rect.height - 8, top)) + "px";
  }

  function hideTip() {
    const tip = tipEl();
    if (!tip) return;
    tip.classList.remove("is-on");
    tip.setAttribute("aria-hidden", "true");
  }

  function niceMax(value) {
    if (!Number.isFinite(value) || value <= 0) return 1;
    const magnitude = Math.pow(10, Math.floor(Math.log10(value)));
    const normalized = value / magnitude;
    const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
    return step * magnitude;
  }

  function estimateLabelWidth(text) {
    let width = 0;
    for (const ch of String(text)) width += ch.charCodeAt(0) > 255 ? 11 : 6.4;
    return width;
  }

  function baseSvg(container, ariaLabel) {
    container.innerHTML = "";
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", tabindex: "0" });
    if (ariaLabel) {
      svg.setAttribute("aria-label", ariaLabel);
      const title = el("title");
      title.textContent = ariaLabel;
      svg.appendChild(title);
    }
    svg.style.color = "var(--text)";
    container.appendChild(svg);
    return svg;
  }

  function emptyState(container, message) {
    const box = document.createElement("div");
    box.className = "chart__empty";
    box.textContent = message;
    container.appendChild(box);
  }

  function area(container, options) {
    const series = (options.series || [])
      .map((item) => ({
        ...item,
        sorted: [...(item.points || [])].sort((left, right) => left.atMs - right.atMs),
      }))
      .filter((item) => item.sorted.length > 0);

    if (series.length === 0) {
      container.innerHTML = "";
      const placeholder = document.createElement("div");
      placeholder.className = "chart__empty";
      placeholder.style.position = "relative";
      placeholder.style.minHeight = "180px";
      placeholder.style.background = "transparent";
      placeholder.textContent = options.emptyText || "还没有数据";
      container.appendChild(placeholder);
      return;
    }

    const allTimes = series.flatMap((item) => item.sorted.map((point) => point.atMs));
    const minTime = Math.min(...allTimes);
    const maxTime = Math.max(...allTimes);
    const spanMs = maxTime - minTime;
    if (spanMs < 60_000) {
      container.innerHTML = `<div class="chart__empty" style="position:relative;min-height:160px;background:transparent"></div>`;
      container.firstChild.textContent = "数据积累中：观测跨度超过 1 分钟后显示走势";
      return;
    }

    const formatY = options.yFormat || ((value) => String(Math.round(value)));
    const formatTooltipY = options.tooltipValueFormat || formatY;
    const maxValue = niceMax(Math.max(...series.flatMap((item) => item.sorted.map((point) => point.value))) * 1.05);
    const ratios = [0, 0.25, 0.5, 0.75, 1];
    const maxLabelW = Math.max(...ratios.map((ratio) => estimateLabelWidth(formatY(maxValue * ratio))));
    const pad = { ...PAD_BASE, left: Math.max(PAD_BASE.left, Math.ceil(maxLabelW) + 18) };

    const primary = series[0];
    const latest = primary.sorted[primary.sorted.length - 1].value;
    const ariaLabel =
      options.ariaLabel ||
      `走势图，共 ${primary.sorted.length} 个观测点，最新值 ${formatTooltipY(latest)}。使用左右方向键逐点查看。`;
    const svg = baseSvg(container, ariaLabel);

    const innerW = W - pad.left - pad.right;
    const innerH = H - pad.top - pad.bottom;
    const baseline = pad.top + innerH;

    // 网格与 Y 轴刻度
    ratios.forEach((ratio, index) => {
      const y = pad.top + innerH * (1 - ratio);
      svg.appendChild(
        el("line", {
          x1: pad.left,
          x2: W - pad.right,
          y1: y,
          y2: y,
          stroke: "currentColor",
          "stroke-opacity": index === 0 ? "0.3" : "0.14",
          "stroke-width": index === 0 ? "1.4" : "1",
          "stroke-dasharray": index === 0 ? "0" : "2 6",
          "stroke-linecap": "round",
        }),
      );
      const label = el("text", {
        x: pad.left - 10,
        y: y + 4,
        "text-anchor": "end",
        "font-size": "11",
        "font-family": "ui-monospace, monospace",
      });
      label.style.fill = "var(--text-dim)";
      label.textContent = formatY(maxValue * ratio);
      svg.appendChild(label);
    });

    // X 轴时间刻度：同一天给时分，避免 5 个 12/25
    const containerWidth = container.clientWidth || 640;
    const tickCount = containerWidth < 440 ? 3 : 5;
    for (let index = 0; index < tickCount; index += 1) {
      // 同一个 ratio 同时驱动时间值和像素坐标，避免公式分叉后全部被 clamp 到右端重叠
      const ratio = index / (tickCount - 1);
      const at = minTime + spanMs * ratio;
      const x = pad.left + ratio * innerW;
      const text = el("text", {
        x,
        y: H - 8,
        "text-anchor": index === 0 ? "start" : index === tickCount - 1 ? "end" : "middle",
        "font-size": "11",
        "font-family": "ui-monospace, monospace",
      });
      text.style.fill = "var(--text-dim)";
      text.textContent = options.xFormat ? options.xFormat(at, spanMs) : String(at);
      svg.appendChild(text);
    }

    const xOf = (atMs) => pad.left + ((atMs - minTime) / spanMs) * innerW;
    const yOf = (value) => pad.top + innerH - (Math.min(maxValue, Math.max(0, value)) / maxValue) * innerH;

    series.forEach((item, index) => {
      const coords = item.sorted.map((point) => ({ x: xOf(point.atMs), y: yOf(point.value) }));
      item.coords = coords;
      const seedBase = 101 + index * 53;
      const topPath = roughPath(coords, 0.9, seedBase);
      const areaPath = `${topPath} L${coords[coords.length - 1].x.toFixed(1)},${baseline.toFixed(1)} L${coords[0].x.toFixed(
        1,
      )},${baseline.toFixed(1)} Z`;
      svg.appendChild(el("path", { d: areaPath, fill: item.color, "fill-opacity": "0.16", stroke: "none" }));
      svg.appendChild(
        el("path", {
          d: roughPath(coords, 1.1, seedBase + 17),
          fill: "none",
          stroke: item.color,
          "stroke-width": "2.2",
          "stroke-linejoin": "round",
          "stroke-linecap": "round",
        }),
      );
      const last = coords[coords.length - 1];
      svg.appendChild(
        el("circle", {
          cx: last.x,
          cy: last.y,
          r: "3.6",
          fill: item.color,
          stroke: "currentColor",
          "stroke-width": "1.2",
        }),
      );
    });

    const hoverLine = el("line", {
      y1: pad.top,
      y2: baseline,
      stroke: "currentColor",
      "stroke-opacity": "0.35",
      "stroke-dasharray": "3 5",
      opacity: "0",
    });
    const hoverDot = el("circle", {
      r: "4.5",
      fill: primary.color,
      stroke: "currentColor",
      "stroke-width": "1.5",
      opacity: "0",
    });
    svg.appendChild(hoverLine);
    svg.appendChild(hoverDot);

    function showPointIndex(pointIndex, clientX, clientY) {
      let htmlRows = "";
      let firstAt = null;
      series.forEach((item) => {
        const targetTime = primary.sorted[Math.min(pointIndex, primary.sorted.length - 1)].atMs;
        let best = 0;
        item.sorted.forEach((point, idx) => {
          if (Math.abs(point.atMs - targetTime) < Math.abs(item.sorted[best].atMs - targetTime)) best = idx;
        });
        const point = item.sorted[best];
        if (firstAt === null) firstAt = point.atMs;
        htmlRows += `<span style="color:${esc(item.color)}">●</span> ${esc(item.label)} <span class="tip-num">${esc(
          formatTooltipY(point.value),
        )}</span><br/>`;
      });
      const at = firstAt ?? primary.sorted[pointIndex].atMs;
      const x = xOf(at);
      hoverLine.setAttribute("x1", String(x));
      hoverLine.setAttribute("x2", String(x));
      hoverLine.setAttribute("opacity", "1");
      hoverDot.setAttribute("cx", String(x));
      hoverDot.setAttribute("cy", String(yOf(primary.sorted[Math.min(pointIndex, primary.sorted.length - 1)].value)));
      hoverDot.setAttribute("opacity", "1");

      const labelHtml = options.tooltipTimeFormat
        ? options.tooltipTimeFormat(at)
        : options.xFormat
          ? options.xFormat(at, spanMs)
          : String(at);
      showTip(`<b>${esc(labelHtml)}</b><br/>${htmlRows.replace(/<br\/>$/, "")}`, clientX, clientY);
    }

    function nearestIndexAtClientX(clientX) {
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return 0;
      const ratioX = (clientX - rect.left) / rect.width;
      const svgX = ratioX * W;
      const atMs = minTime + Math.max(0, Math.min(1, (svgX - pad.left) / innerW)) * spanMs;
      let best = 0;
      primary.sorted.forEach((point, idx) => {
        if (Math.abs(point.atMs - atMs) < Math.abs(primary.sorted[best].atMs - atMs)) best = idx;
      });
      return best;
    }

    function clientPosForIndex(pointIndex) {
      const rect = svg.getBoundingClientRect();
      const idx = Math.min(pointIndex, primary.sorted.length - 1);
      const point = primary.sorted[idx];
      const px = xOf(point.atMs);
      const py = yOf(point.value);
      return {
        x: rect.left + (px / W) * rect.width,
        y: rect.top + (py / H) * rect.height,
      };
    }

    const overlay = el("rect", {
      x: pad.left,
      y: pad.top,
      width: innerW,
      height: innerH,
      fill: "transparent",
      tabindex: "-1",
    });
    overlay.style.touchAction = "pan-y";
    const onPointer = (event) => {
      const idx = nearestIndexAtClientX(event.clientX);
      showPointIndex(idx, event.clientX, event.clientY);
    };
    overlay.addEventListener("pointermove", onPointer);
    overlay.addEventListener("pointerdown", onPointer);
    const clearHover = () => {
      hoverLine.setAttribute("opacity", "0");
      hoverDot.setAttribute("opacity", "0");
      hideTip();
    };
    overlay.addEventListener("pointerleave", clearHover);
    overlay.addEventListener("pointercancel", clearHover);

    let kbIndex = primary.sorted.length - 1;
    svg.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Escape") return;
      event.preventDefault();
      if (event.key === "Escape") {
        clearHover();
        return;
      }
      kbIndex += event.key === "ArrowRight" ? 1 : -1;
      kbIndex = Math.max(0, Math.min(primary.sorted.length - 1, kbIndex));
      const pos = clientPosForIndex(kbIndex);
      showPointIndex(kbIndex, pos.x, pos.y);
    });
    svg.addEventListener("blur", clearHover);

    svg.appendChild(overlay);
  }

  const api = { area };
  if (typeof window !== "undefined") window.Charts = api;
  if (typeof globalThis !== "undefined") globalThis.Charts = api;
})();
