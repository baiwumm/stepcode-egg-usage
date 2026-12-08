/* 手绘 SVG 图表：柱状图 + 面积图，带 hover 提示，无第三方依赖。
 * 线条由固定种子的抖动生成（同一份数据每次画出来一样），填充为平涂。 */
(function () {
  const W = 720;
  const H = 240;
  const PAD = { top: 16, right: 12, bottom: 26, left: 46 };
  const NS = "http://www.w3.org/2000/svg";
  const tipEl = () => document.getElementById("tip");

  function el(name, attrs) {
    const node = document.createElementNS(NS, name);
    for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, String(value));
    return node;
  }

  /* ---------- 手绘抖动 ---------- */

  /** 无符号哈希：同一 seed 永远得到同一个 0..1 的数。 */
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

  /** 折线：按距离细分，每个采样点做垂直方向的轻微抖动。 */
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

  /** 柱：四角与边中点都轻轻偏一点，像随手画出的方块。 */
  function roughBarPath(x, y, width, height, seed) {
    const top = y + jitter(seed + 1, 0.8);
    const bottom = y + height + jitter(seed + 2, 0.5);
    const left = x + jitter(seed + 3, 0.6);
    const right = x + width + jitter(seed + 4, 0.6);
    const midY = (top + bottom) / 2;
    const point = (px, py) => `${px.toFixed(1)},${py.toFixed(1)}`;
    return [
      `M${point(left, bottom)}`,
      `L${point(left + jitter(seed + 5, 0.5), midY)}`,
      `L${point(left, top)}`,
      `L${point((left + right) / 2, top + jitter(seed + 6, 0.6))}`,
      `L${point(right, top)}`,
      `L${point(right + jitter(seed + 7, 0.5), midY)}`,
      `L${point(right, bottom)}`,
      "Z",
    ].join(" ");
  }

  /* ---------- 提示 ---------- */

  function showTip(html, event) {
    const tip = tipEl();
    if (!tip) return;
    tip.innerHTML = html;
    tip.classList.add("is-on");
    tip.setAttribute("aria-hidden", "false");
    const padding = 14;
    const rect = tip.getBoundingClientRect();
    let left = event.clientX + padding;
    let top = event.clientY - rect.height - 10;
    if (left + rect.width > window.innerWidth - 12) left = event.clientX - rect.width - padding;
    if (top < 8) top = event.clientY + padding;
    tip.style.left = Math.max(8, left) + "px";
    tip.style.top = Math.max(8, top) + "px";
  }

  function hideTip() {
    const tip = tipEl();
    if (!tip) return;
    tip.classList.remove("is-on");
    tip.setAttribute("aria-hidden", "true");
  }

  /* ---------- 坐标轴 ---------- */

  function niceMax(value) {
    if (!Number.isFinite(value) || value <= 0) return 1;
    const magnitude = Math.pow(10, Math.floor(Math.log10(value)));
    const normalized = value / magnitude;
    const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
    return step * magnitude;
  }

  function yAxis(svg, max, format) {
    const innerH = H - PAD.top - PAD.bottom;
    for (let index = 0; index <= 4; index += 1) {
      const ratio = index / 4;
      const y = PAD.top + innerH * (1 - ratio);
      svg.appendChild(
        el("line", {
          x1: PAD.left,
          x2: W - PAD.right,
          y1: y,
          y2: y,
          stroke: "currentColor",
          "stroke-opacity": index === 0 ? "0.28" : "0.12",
          "stroke-width": index === 0 ? "1.4" : "1",
          "stroke-dasharray": index === 0 ? "0" : "2 6",
          "stroke-linecap": "round",
        }),
      );
      const label = el("text", {
        x: PAD.left - 10,
        y: y + 4,
        "text-anchor": "end",
        "font-size": "10",
        fill: "currentColor",
        "fill-opacity": "0.55",
        "font-family": "ui-monospace, monospace",
      });
      label.textContent = format(max * ratio);
      svg.appendChild(label);
    }
  }

  function xLabels(svg, labels, slots) {
    const innerW = W - PAD.left - PAD.right;
    const step = Math.max(1, Math.round(slots.length / Math.min(6, Math.max(2, Math.floor(innerW / 92)))));
    labels.forEach((label, index) => {
      if (index !== labels.length - 1 && index % step !== 0) return;
      const x = PAD.left + (innerW * (index + 0.5)) / labels.length;
      const text = el("text", {
        x,
        y: H - 8,
        "text-anchor": "middle",
        "font-size": "10",
        fill: "currentColor",
        "fill-opacity": "0.5",
        "font-family": "ui-monospace, monospace",
      });
      text.textContent = label;
      svg.appendChild(text);
    });
  }

  function baseSvg(container) {
    container.innerHTML = "";
    const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img" });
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

  function tipHtml(point, value, options, format) {
    return (
      `<b>${point.label}</b><br/>消耗 <b>${options.tipFormat ? options.tipFormat(value) : format(value)}</b>` +
      (point.sub ? `<br/><span style="color:var(--text-mute)">${point.sub}</span>` : "")
    );
  }

  /* ---------- 柱状图：每日消耗 ---------- */

  function bar(container, options) {
    const points = options.points || [];
    const svg = baseSvg(container);
    if (points.length === 0) {
      emptyState(container, options.emptyText || "还没有数据");
      return;
    }
    const format = options.yFormat || ((value) => String(Math.round(value)));
    const max = niceMax(Math.max(...points.map((point) => point.value || 0)) * 1.05);
    yAxis(svg, max, format);
    xLabels(
      svg,
      points.map((point) => point.label),
      points,
    );

    const color = options.colorFrom || "var(--accent)";
    const innerW = W - PAD.left - PAD.right;
    const innerH = H - PAD.top - PAD.bottom;
    const slot = innerW / points.length;
    const barW = Math.max(2, Math.min(26, slot * 0.62));
    const outline = points.length <= 16;

    points.forEach((point, index) => {
      const value = Math.max(0, point.value || 0);
      const height = max > 0 ? (value / max) * innerH : 0;
      const x = PAD.left + slot * index + (slot - barW) / 2;
      const y = PAD.top + innerH - height;
      if (height > 0.5) {
        const path = roughBarPath(x, y, barW, Math.max(1.5, height), index * 37 + 5);
        svg.appendChild(
          el("path", {
            d: path,
            fill: color,
            "fill-opacity": "0.8",
            ...(outline ? { stroke: "currentColor", "stroke-width": "1.2", "stroke-opacity": "0.75" } : {}),
          }),
        );
      }
      const hit = el("rect", {
        x: PAD.left + slot * index,
        y: PAD.top,
        width: slot,
        height: innerH,
        fill: "transparent",
      });
      hit.style.cursor = "crosshair";
      hit.addEventListener("mouseenter", (event) => showTip(tipHtml(point, value, options, format), event));
      hit.addEventListener("mousemove", (event) => showTip(tipHtml(point, value, options, format), event));
      hit.addEventListener("mouseleave", hideTip);
      svg.appendChild(hit);
    });
  }

  /* ---------- 面积图：剩余额度走势 ---------- */

  function area(container, options) {
    const series = (options.series || []).filter((item) => Array.isArray(item.points) && item.points.length > 0);
    const svg = baseSvg(container);
    if (series.length === 0) {
      emptyState(container, options.emptyText || "还没有数据");
      return;
    }
    const allTimes = series.flatMap((item) => item.points.map((point) => point.atMs));
    const minTime = Math.min(...allTimes);
    const maxTime = Math.max(...allTimes);
    if (maxTime - minTime < 60_000) {
      emptyState(container, "数据积累中：每次刷新会记录一个点，稍后再看趋势");
      return;
    }
    const maxValue = niceMax(Math.max(...series.flatMap((item) => item.points.map((point) => point.value))) * 1.05);
    yAxis(svg, maxValue, options.yFormat || ((value) => String(Math.round(value))));

    const innerW = W - PAD.left - PAD.right;
    const innerH = H - PAD.top - PAD.bottom;
    const baseline = PAD.top + innerH;
    const xOf = (atMs) => PAD.left + ((atMs - minTime) / (maxTime - minTime)) * innerW;
    const yOf = (value) => PAD.top + innerH - (Math.max(0, value) / maxValue) * innerH;

    for (let index = 0; index <= 4; index += 1) {
      const at = minTime + ((maxTime - minTime) * index) / 4;
      const text = el("text", {
        x: xOf(at),
        y: H - 8,
        "text-anchor": "middle",
        "font-size": "10",
        fill: "currentColor",
        "fill-opacity": "0.5",
        "font-family": "ui-monospace, monospace",
      });
      text.textContent = options.xFormat ? options.xFormat(at) : "";
      svg.appendChild(text);
    }

    series.forEach((item, index) => {
      const sorted = [...item.points].sort((left, right) => left.atMs - right.atMs);
      const coords = sorted.map((point) => ({ x: xOf(point.atMs), y: yOf(point.value) }));
      const seedBase = 101 + index * 53;
      // 面积：平涂，边界也抖一点，像一张贴上去的纸
      const topPath = roughPath(coords, 0.9, seedBase);
      const areaPath = `${topPath} L${coords[coords.length - 1].x.toFixed(1)},${baseline.toFixed(1)} L${coords[0].x.toFixed(
        1,
      )},${baseline.toFixed(1)} Z`;
      svg.appendChild(el("path", { d: areaPath, fill: item.color, "fill-opacity": "0.16", stroke: "none" }));

      // 描边：稍粗一点的手绘线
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
          "stroke-opacity": "0.7",
        }),
      );
    });

    // hover 竖线
    const hoverLine = el("line", {
      y1: PAD.top,
      y2: baseline,
      stroke: "currentColor",
      "stroke-opacity": "0.3",
      "stroke-dasharray": "3 5",
      opacity: "0",
    });
    svg.appendChild(hoverLine);

    const overlay = el("rect", {
      x: PAD.left,
      y: PAD.top,
      width: innerW,
      height: innerH,
      fill: "transparent",
    });
    overlay.addEventListener("mousemove", (event) => {
      const rect = svg.getBoundingClientRect();
      const ratioX = (event.clientX - rect.left) / rect.width;
      const atMs = minTime + Math.max(0, Math.min(1, (ratioX * W - PAD.left) / innerW)) * (maxTime - minTime);
      hoverLine.setAttribute("x1", String(xOf(atMs)));
      hoverLine.setAttribute("x2", String(xOf(atMs)));
      hoverLine.setAttribute("opacity", "1");
      const rows = series
        .map((item) => {
          const nearest = item.points.reduce((best, point) =>
            Math.abs(point.atMs - atMs) < Math.abs(best.atMs - atMs) ? point : best,
          );
          return `<span style="color:${item.color}">●</span> ${item.label} <b>${
            options.yFormat ? options.yFormat(nearest.value) : nearest.value
          }</b>`;
        })
        .join("<br/>");
      showTip(`<b>${options.xFormat ? options.xFormat(atMs) : ""}</b><br/>${rows}`, event);
    });
    overlay.addEventListener("mouseleave", () => {
      hoverLine.setAttribute("opacity", "0");
      hideTip();
    });
    svg.appendChild(overlay);
  }

  window.Charts = { bar, area };
})();
