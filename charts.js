import { dateKey, money, rangeFor } from "./finance.js";
import { applyAmountPrivacy, setAmount } from "./amount-privacy.js";

const shortMonth = new Intl.DateTimeFormat("ru-RU", { month: "short" });
const dayMonth = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "long" });
const longMonth = new Intl.DateTimeFormat("ru-RU", { month: "long", year: "numeric" });
const axisNumber = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 2 });
const cleanup = new WeakMap();
let chartId = 0;

const shortDate = date => date.getDate() + " " + shortMonth.format(date).replace(/\.$/, "");
const entryTime = entry => new Date(entry.date + "T" + (entry.time || "00:00")).getTime();
const entryChange = entry => Math.round(entry.amount * 100) * (entry.type === "income" ? 1 : -1);

function intradayMonth(start, until, list) {
  const changes = new Map();
  for (const entry of list) {
    const time = entryTime(entry);
    changes.set(time, (changes.get(time) || 0) + entryChange(entry));
  }
  let kopecks = 0;
  const samples = [...changes.keys()].sort((a, b) => a - b).map(time => {
    kopecks += changes.get(time);
    const date = new Date(time);
    const clock = date.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    return { time, value: kopecks / 100, short: shortDate(date), label: dayMonth.format(date) + ", " + clock };
  });
  const first = samples[0];
  const last = samples.at(-1);
  const values = samples.map(point => point.value);
  const spread = Math.max(...values) - Math.min(...values);
  // Preserve variation after a large opening deposit without inventing a zero on the axis.
  if (first.time > start.getTime() && Math.abs(first.value) <= spread) {
    samples.unshift({ time: start.getTime(), value: 0, short: shortDate(start), label: "Начало периода" });
  }
  if (last.time < until.getTime()) {
    const clock = until.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
    samples.push({ time: until.getTime(), value: last.value, short: shortDate(until), label: dayMonth.format(until) + ", " + clock });
  }
  return samples;
}

function chartBuckets(period, anchor, list) {
  const { start, end } = rangeFor(period, anchor);
  const now = new Date();
  const latestEntry = list.reduce((latest, entry) => Math.max(latest, entryTime(entry)), start.getTime());
  const latest = now >= start && now < end ? new Date(Math.max(now.getTime(), latestEntry)) : end;
  if (list.length && period === "month" && latest.getDate() <= 10) return intradayMonth(start, latest, list);

  const byBucket = new Map();
  const getKey = (date, hour) => {
    if (period === "day") return hour;
    return period === "year" ? date.slice(0, 7) : date;
  };
  for (const entry of list) {
    const key = getKey(entry.date, Number((entry.time || "00:00").slice(0, 2)));
    byBucket.set(key, (byBucket.get(key) || 0) + entryChange(entry));
  }
  const buckets = [];
  let kopecks = 0;
  const capture = (key, time, short, label) => {
    kopecks += byBucket.get(key) || 0;
    buckets.push({ time, value: kopecks / 100, short, label });
  };
  if (period === "day") {
    for (let hour = 0; hour <= latest.getHours(); hour++) {
      const label = String(hour).padStart(2, "0") + ":00";
      capture(hour, hour, label, label);
    }
  } else {
    const cursor = new Date(start);
    while (cursor <= latest) {
      if (period === "year") {
        const month = shortMonth.format(cursor).replace(/\.$/, "");
        capture(getKey(dateKey(cursor)), cursor.getTime(), month, longMonth.format(cursor));
        cursor.setMonth(cursor.getMonth() + 1);
      } else {
        capture(getKey(dateKey(cursor)), cursor.getTime(), shortDate(cursor), dayMonth.format(cursor));
        cursor.setDate(cursor.getDate() + 1);
      }
    }
  }
  return buckets;
}

function timeLabels(points, period, left, right) {
  const first = points[0];
  const last = points.at(-1);
  let candidates = points;
  if (period === "month" && first.time !== last.time) {
    candidates = [];
    const day = new Date(first.time);
    day.setHours(12, 0, 0, 0);
    const lastDay = dateKey(new Date(last.time));
    while (dateKey(day) <= lastDay) {
      const x = left + (day.getTime() - first.time) / (last.time - first.time) * (right - left);
      candidates.push({ short: shortDate(day), x: Math.min(right, Math.max(left, x)) });
      day.setDate(day.getDate() + 1);
    }
    candidates[0].x = left;
    if (candidates.length > 1) candidates.at(-1).x = right;
  }
  const maxLabels = Math.min(candidates.length, 7);
  for (let count = maxLabels; count >= 1; count--) {
    let previousEnd = -Infinity;
    const labels = [];
    for (let i = 0; i < count; i++) {
      const index = count === 1 ? 0 : Math.round(i * (candidates.length - 1) / (count - 1));
      const { short } = candidates[index];
      const x = count === 1 ? (left + right) / 2 : candidates[index].x;
      const align = count === 1 ? "middle" : i === 0 ? "start" : i === count - 1 ? "end" : "middle";
      const width = short.length * 6.7;
      const labelStart = x - (align === "end" ? width : align === "middle" ? width / 2 : 0);
      if (labelStart < previousEnd + 11) break;
      previousEnd = labelStart + width;
      labels.push(`<text x="${x}" y="0" text-anchor="${align}">${short}</text>`);
    }
    if (labels.length === count) return labels.join("");
  }
}

function axisTicks(buckets) {
  const values = buckets.map(bucket => bucket.value);
  const lowest = Math.min(...values);
  const highest = Math.max(...values);
  const padding = (highest - lowest) * 0.09 || Math.max(Math.abs(lowest) * 0.08, 1);
  const min = lowest - padding;
  const stepEstimate = (highest + padding - min) / 4;
  const base = 10 ** Math.floor(Math.log10(stepEstimate));
  const steps = [1, 2, 2.5, 5, 10].map(n => n * base);
  const step = steps.reduce((prev, next) => Math.abs(next - stepEstimate) < Math.abs(prev - stepEstimate) ? next : prev);
  const bottom = lowest === 0 ? 0 : Math.floor(min / step) * step;
  const top = Math.max(bottom + step, Math.ceil((highest + padding) / step) * step);
  const count = Math.round((top - bottom) / step);
  return Array.from({ length: count + 1 }, (_, i) => bottom + i * step);
}

function axisValue(value) {
  const absolute = Math.abs(value);
  if (absolute >= 1e6) return axisNumber.format(value / 1e6) + " млн";
  if (absolute >= 1e3) return axisNumber.format(value / 1e3) + " тыс.";
  return axisNumber.format(value);
}

// A monotone cubic interpolant passes through each recorded balance. Clamping
// the control points to the interval keeps the curve inside the observed range.
function balanceLine(points) {
  let path = `M ${points[0].x} ${points[0].y}`;
  const slopes = points.slice(1).map((point, i) => (point.y - points[i].y) / (point.x - points[i].x));
  const tangents = points.map((point, i) => {
    if (i === 0) return slopes[0];
    if (i === slopes.length) return slopes[i - 1];
    const prev = slopes[i - 1];
    const next = slopes[i];
    if (prev * next <= 0) return 0;
    const left = point.x - points[i - 1].x;
    const right = points[i + 1].x - point.x;
    return 3 * (left + right) / ((left + 2 * right) / prev + (right + 2 * left) / next);
  });
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1];
    const to = points[i];
    const dx = (to.x - from.x) / 3;
    const rise = dx * tangents[i - 1];
    const fall = dx * tangents[i];
    const extent = Math.abs(rise) + Math.abs(fall);
    const scale = extent ? Math.min(1, Math.abs(to.y - from.y) / extent) : 1;
    path += ` C ${from.x + dx} ${from.y + rise * scale} ${to.x - dx} ${to.y - fall * scale} ${to.x} ${to.y}`;
  }
  return path;
}

export function renderBalanceChart(container, list, period, anchor, openingKopecks = 0) {
  cleanup.get(container)?.();
  const stage = document.createElement("div");
  stage.style.cssText = "position:relative;width:100%;height:100%;min-height:183px;box-sizing:border-box;";
  container.replaceChildren(stage);
  if (!list.length && !openingKopecks) {
    stage.style.display = "grid";
    stage.style.placeItems = "center";
    stage.style.color = "#716d7c";
    stage.style.fontSize = "14px";
    stage.textContent = "За этот период операций нет";
    return;
  }

  const buckets = chartBuckets(period, anchor, list);
  if (openingKopecks) {
    for (const point of buckets) point.value = (openingKopecks + Math.round(point.value * 100)) / 100;
  }
  const ticks = axisTicks(buckets);
  const gradient = "balance-fill-" + ++chartId;
  stage.tabIndex = 0;
  stage.setAttribute("role", "group");
  stage.setAttribute("aria-label", "График баланса. Используйте стрелки вправо и влево, чтобы узнать значения.");
  const tooltip = document.createElement("div");
  tooltip.setAttribute("role", "status");
  tooltip.setAttribute("aria-atomic", "true");
  tooltip.style.cssText = "display:none;position:absolute;pointer-events:none;z-index:1;white-space:nowrap;background:#fff;border:1px solid #e6e1ed;box-shadow:0 4px 15px #35245318;border-radius:9px;padding:7px 11px;font:inherit;";
  const tooltipDate = document.createElement("span");
  tooltipDate.style.cssText = "display:block;font-size:11px;color:#686276;line-height:1.4;";
  const tooltipAmount = document.createElement("strong");
  tooltipAmount.style.cssText = "display:block;font-size:14px;font-weight:650;color:#382957;line-height:1.45;font-variant-numeric:tabular-nums;";
  tooltip.append(tooltipDate, tooltipAmount);
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.style.cssText = "display:block;position:absolute;inset:0;width:100%;height:100%;overflow:visible;";
  stage.append(svg, tooltip);

  let points = [];
  let left, right, top, bottom;
  let selected = null;
  function select(index) {
    selected = index;
    const active = svg.querySelector("[data-selection]");
    if (!active) return;
    active.style.display = index === null ? "none" : "";
    tooltip.style.display = index === null ? "none" : "block";
    if (index === null) return;
    const { x, y, label, value } = points[index];
    const [crosshair, dot] = active.children;
    crosshair.setAttribute("x1", x);
    crosshair.setAttribute("x2", x);
    dot.setAttribute("cx", x);
    dot.setAttribute("cy", y);
    if (tooltipDate.textContent !== label) tooltipDate.textContent = label;
    setAmount(tooltipAmount, money(value));
    tooltip.style.left = Math.max(0, Math.min(stage.clientWidth - tooltip.offsetWidth, x - tooltip.offsetWidth / 2)) + "px";
    tooltip.style.top = (y > tooltip.offsetHeight + 9 ? y - tooltip.offsetHeight - 9 : y + 9) + "px";
  }

  function draw() {
    const width = stage.clientWidth;
    if (!width) return;
    const height = stage.clientHeight;
    left = Math.max(...ticks.map(value => axisValue(value).length)) * 6.2 + 9;
    right = width - 9;
    top = 11;
    bottom = height - 26;
    const yFor = value => bottom - (value - ticks[0]) / (ticks.at(-1) - ticks[0]) * (bottom - top);
    const firstTime = buckets[0].time;
    const length = buckets.at(-1).time - firstTime;
    points = buckets.map(bucket => ({
      ...bucket,
      x: length ? left + (bucket.time - firstTime) / length * (right - left) : right,
      y: yFor(bucket.value)
    }));
    const last = points.at(-1);
    const line = balanceLine(points);
    const fill = line + ` L ${right} ${bottom} L ${points[0].x} ${bottom} Z`;
    const xLabels = `<g transform="translate(0 ${height - 4})">${timeLabels(points, period, left, right)}</g>`;
    const grid = ticks.map(value => {
      const y = yFor(value);
      return `<line x1="${left}" x2="${right}" y1="${y}" y2="${y}" stroke="#e6e3eb" stroke-width="0.8" stroke-dasharray="3 4"/><text data-amount="digits" x="${left - 8}" y="${y}" text-anchor="end" dy="0.35em">${axisValue(value)}</text>`;
    }).join("");
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.innerHTML = `<defs><linearGradient id="${gradient}" x1="0" y1="0" x2="0" y2="1" gradientUnits="objectBoundingBox">
      <stop stop-color="#a485eb" stop-opacity=".31"/><stop offset="1" stop-color="#bca6ee" stop-opacity=".045"/>
      </linearGradient></defs>
      <g font-family="inherit" font-size="11" fill="#726f7d">${grid}${xLabels}</g>
      <path d="${fill}" fill="url(#${gradient})"/>
      <path d="${line}" fill="none" stroke="#7955db" stroke-width="2.7" stroke-linejoin="round" stroke-linecap="round"/>
      <circle cx="${last.x}" cy="${last.y}" r="8" fill="#9976e7" opacity=".18"/>
      <circle cx="${last.x}" cy="${last.y}" r="4.5" fill="#6944c1" stroke="#fff" stroke-width="1.7"/>
      <g data-selection style="display:none"><line y1="${top}" y2="${bottom}" stroke="#a99ac6" stroke-dasharray="3 3"/>
      <circle r="5" fill="#6643b9" stroke="#fff" stroke-width="2"/></g>`;
    applyAmountPrivacy(svg);
    select(selected);
  }

  function pointFromEvent(event) {
    if (!points.length) return;
    const x = event.clientX - stage.getBoundingClientRect().left;
    const closest = points.reduce((index, point, i) => Math.abs(point.x - x) < Math.abs(points[index].x - x) ? i : index, 0);
    select(closest);
  }
  stage.addEventListener("pointermove", pointFromEvent);
  stage.addEventListener("pointerdown", pointFromEvent);
  stage.addEventListener("pointerleave", event => { if (event.pointerType !== "touch") select(null); });
  stage.addEventListener("focus", () => { if (selected === null && points.length) select(points.length - 1); });
  stage.addEventListener("blur", () => select(null));
  stage.addEventListener("keydown", event => {
    if (!points.length) return;
    let index = selected ?? points.length - 1;
    switch (event.key) {
      case "ArrowLeft": index = Math.max(0, index - 1); break;
      case "ArrowRight": index = Math.min(points.length - 1, index + 1); break;
      case "Home": index = 0; break;
      case "End": index = points.length - 1; break;
      case "Escape": index = null; break;
      default: return;
    }
    event.preventDefault();
    select(index);
  });
  draw();
  const observer = new ResizeObserver(() => {
    if (stage.isConnected) draw();
    else observer.disconnect();
  });
  observer.observe(stage);
  cleanup.set(container, () => { observer.disconnect(); cleanup.delete(container); });
}
