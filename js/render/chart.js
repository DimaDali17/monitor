import { D, VM, CM, CV, CP, CD, GB, FP, FG } from "../state.js";
import { wbPrice, ozRev, iso, esc, q } from "../utils.js";
import { isCanceledPosting } from "../api/ozon-buyer-prices.js";
import { artGroup, artColor } from "../api/sheets.js";
import { WX, loadWeather } from "../api/weather.js";

/* Температурная полоска: день = максимум, ночь = минимум. Выбор запоминается. */
let WX_MODE = "day";
try { WX_MODE = localStorage.getItem("chartWxMode") === "night" ? "night" : "day"; } catch (_) {}
export function setChartWx(mode) { WX_MODE = mode === "night" ? "night" : "day"; try { localStorage.setItem("chartWxMode", WX_MODE); } catch (_) {} }
const wxFmt = (t) => { const r = Math.round(t); return (r > 0 ? "+" : r < 0 ? "−" : "") + Math.abs(r) + "°"; };
const wxCol = (t) => (t <= -1 ? "#3D7EAA" : t < 1 ? "#7FA9C9" : t < 3 ? "#C9B79C" : "#E07A5F");   /* мороз → около нуля → +1…+2 → тепло */

/* Палитра под топ-5 категорий + тёплый серый для «Прочее» (спокойные, но различимые тона) */
const PAL = ["#E07A5F", "#3D7EAA", "#7FB069", "#8E7DBE", "#E9A93B"];
const OTHER = "#CEC6B9";
const BAR = "#7A6E5F", FUT = "#E8E4DC", GHOST = "#D3CDC1";

/* Столбик со скруглённым верхом (низ прямой — стоит на оси) */
const barPath = (x, y, w, h, r = 4) => {
  if (h <= 0) return "";
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
};
/* Мягкий вертикальный градиент: сверху чуть светлее */
const gradDefs = (id, colors) => `<defs>${colors.map((c, k) =>
  `<linearGradient id="${id}${k}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}" stop-opacity=".78"/><stop offset="1" stop-color="${c}"/></linearGradient>`).join("")}</defs>`;
/* Наведение на столбик — остальные приглушаются */
const HOVER_CSS = `<style>.cc .bcol{transition:opacity .15s}.cc:hover .bcol{opacity:.5}.cc .bcol:hover{opacity:1}</style>`;
const PRICE = "#1F1B16";   /* линия «Цена на сайте» */
const rub = (v) => Math.round(v).toLocaleString("ru") + " ₽";
const PRICE_MIN_SPAN = 0.6;   /* минимальный размах шкалы цены: 60% от средней (±30%) */

export function repaintOzonChart() {
  const chart = document.getElementById("oz-orders-chart");
  if (chart && VM[3]) chart.outerHTML = chartHTML(3, VM[3], "oz");
}

export function chartHTML(n, vm, type) {
  if (!vm) return "";
  const mode = CM[n] || "day";
  const isRev = (CV[n] || "ord") === "rev";
  const nowH = new Date().getHours();
  const cd = CD[n] || { deep: false };

  const dateOf = (o) => {
    const dt = type === "wb" ? o.date : o.in_process_at || o.created_at;
    return dt ? dt.slice(0, 10) : "";
  };
  const hourOf = (o) => {
    const dt = type === "wb" ? o.date : o.in_process_at || o.created_at;
    return dt ? new Date(dt).getHours() : 0;
  };
  const isOz = type === "oz";
  const price = type === "wb" ? wbPrice : ozRev;
  const paidByPosting = isOz ? D[n]?.ozPaidByPosting : null;
  const priceLabel = isOz ? "Оплачено покупателем" : "Цена на сайте";
  const sectionId = isOz ? ' id="oz-orders-chart"' : "";
  const buyerPrice = (o, p) => {
    if (!o.posting_number || p.sku == null || !Object.hasOwn(paidByPosting || {}, o.posting_number)) return null;
    return paidByPosting[o.posting_number]?.[String(p.sku)] ?? null;
  };
  const fv = (v) => (isRev ? (v >= 1000 ? Math.round(v / 1000) + "к" : Math.round(v)) : Math.round(v));

  /* ── Шкала интервалов: дни/часы + функция «дата заказа → индекс» ── */
  const isHourly = mode === "day" || mode === "yesterday";
  const rangeDays = mode === "twoMonths" ? 60 : mode === "week" ? 7 : 30;
  let labels = [], idxOf, N, dayKeys = null;
  if (isHourly) {
    for (let i = 0; i < 24; i++) labels.push(i % 3 === 0 ? i + ":00" : "");
    N = 24;
    idxOf = (o) => hourOf(o);
  } else {
    const span = rangeDays;
    const days = [];
    for (let i = span - 1; i >= 0; i--) days.push(iso(Date.now() - i * 864e5));
    const pos = {};
    days.forEach((d, i) => (pos[d] = i));
    const every = mode === "twoMonths" ? 5 : mode === "month" ? 3 : 1;
    labels = days.map((d, i) => i % every === 0 || i === days.length - 1
      ? new Date(d + "T12:00:00").toLocaleDateString("ru", { day: "numeric", month: "short" }).replace(".", "")
      : "");
    N = span;
    dayKeys = days;
    idxOf = (o) => { const d = dateOf(o); return d in pos ? pos[d] : -1; };
  }

  const ordersFor = () =>
    mode === "day" ? (vm.todayO || [])
    : mode === "yesterday" ? (vm.yestO || [])
    : (vm.allOrders || []);

  /* ── Цена на сайте: средняя цена за штуку по интервалу (взвешенно по штукам) ── */
  const showPrice = CP[n] !== false;
  const pSum = Array(N).fill(0), pQty = Array(N).fill(0);
  const pSeg = {};   /* сегмент «Глубже» → интервал → [сумма, шт] (для подсказки) */
  const pMissing = Array(N).fill(0);
  const addPrice = (i, rubles, qty, seg) => {
    if (i < 0 || i >= N || !(qty > 0)) return;
    if (isOz && rubles === null) {
      pMissing[i] += qty;
      return;
    }
    if (isOz ? !Number.isFinite(rubles) || rubles < 0 : !(rubles > 0)) return;
    pSum[i] += rubles; pQty[i] += qty;
    if (seg != null) { const a = ((pSeg[seg] ||= {})[i] ||= [0, 0]); a[0] += rubles; a[1] += qty; }
  };

  const topY = [];   /* где стоит подпись итога над столбиком — чтобы подпись цены на неё не налезала */
  const wxOn = !!dayKeys;                     /* полоска температуры — только Неделя/Месяц */
  if (wxOn) loadWeather(dayKeys[0], dayKeys[dayKeys.length - 1], iso(Date.now()));
  const HB = 155, WXH = wxOn ? 20 : 0;
  const W = 700, H = HB + WXH, L = 38, R = showPrice ? 40 : 10, T = 13, B = 20;
  const cW = W - L - R, cH = HB - T - B;
  const gW = cW / N;

  /* Оси Y + сетка (общее для обоих режимов) */
  const axis = (max) => {
    let out = "";
    [0, Math.round(max / 2), max].forEach((v) => {
      const y = T + cH - (v / max) * cH;
      out += `<text x="${L - 3}" y="${y + 3}" text-anchor="end" font-size="7" fill="var(--ink3)">${fv(v)}</text>` +
        `<line x1="${L}" x2="${W - R}" y1="${y}" y2="${y}" stroke="var(--border2)" stroke-width="0.5"${v ? ` stroke-dasharray="2 3"` : ""}/>`;
    });
    return out;
  };
  const xLabels = () => {
    let out = "";
    const step = isHourly ? 3 : 1;
    for (let i = 0; i < N; i += step) {
      if (!labels[i]) continue;
      const fs = isHourly ? 8 : mode === "twoMonths" ? 6 : mode === "month" ? 7 : 9;
      out += `<text x="${L + i * gW + gW / 2}" y="${HB - 4}" text-anchor="middle" font-size="${fs}" fill="var(--ink3)">${labels[i]}</text>`;
    }
    return out;
  };

  /* Линия цены + правая шкала. Шкала своя (мин…макс цены с запасом), иначе
     колебания цены не видны на фоне штук. Интервалы без заказов — разрыв линии. */
  const avgAt = (i) => (pQty[i] > 0 ? pSum[i] / pQty[i] : null);
  const priceLine = (segs) => {
    if (!showPrice) return "";
    const pts = [];
    for (let i = 0; i < N; i++) { const v = avgAt(i); if (v != null) pts.push({ i, v }); }
    if (!pts.length) return "";
    /* Шкала не «зумится» в узкий коридор: размах — не меньше ±30% от середины.
       Иначе +5–10% цены рисуется как взлёт на всю высоту графика. */
    const dMin = Math.min(...pts.map((p) => p.v)), dMax = Math.max(...pts.map((p) => p.v));
    const mid = (dMin + dMax) / 2;
    const span = Math.max((dMax - dMin) * 1.3, mid * PRICE_MIN_SPAN, isOz ? 10 : 0);
    let lo = Math.max(0, mid - span / 2), hi = lo + span;
    const step = span > 2000 ? 100 : span > 400 ? 50 : 10;            /* круглые отметки шкалы */
    lo = Math.floor(lo / step) * step; hi = Math.ceil(hi / step) * step;
    const y = (v) => T + cH - ((v - lo) / (hi - lo)) * cH;
    const x = (i) => L + i * gW + gW / 2;

    /* правая шкала: 3 отметки */
    let out = "";
    [lo, (lo + hi) / 2, hi].forEach((v) => {
      out += `<text x="${W - R + 3}" y="${y(v) + 3}" text-anchor="start" font-size="7" fill="${PRICE}" opacity=".75">${Math.round(v).toLocaleString("ru")}</text>`;
    });
    out += `<text x="${W - 2}" y="${T - 4}" text-anchor="end" font-size="7" fill="${PRICE}" opacity=".75">₽/шт</text>`;

    /* отрезки: соседние интервалы соединяем, пропуск — разрыв */
    let d = "", prev = -2;
    for (const p of pts) { d += (p.i === prev + 1 ? " L" : " M") + x(p.i).toFixed(1) + " " + y(p.v).toFixed(1); prev = p.i; }
    out += `<path d="${d}" fill="none" stroke="#fff" stroke-width="3.2" stroke-linejoin="round" opacity=".85"/>`;
    out += `<path d="${d}" fill="none" stroke="${PRICE}" stroke-width="1.4" stroke-linejoin="round"/>`;

    /* точки с подсказкой; подписи — у первой, последней, мин и макс */
    const vs = pts.map((p) => p.v);
    const iMin = pts[vs.indexOf(Math.min(...vs))].i, iMax = pts[vs.indexOf(Math.max(...vs))].i;
    const lbl = new Set([pts[0].i, pts[pts.length - 1].i, iMin, iMax]);
    for (const p of pts) {
      let tip = isOz
        ? `${labelOf(p.i)} · оплачено покупателем: ${rub(p.v)} (среднее по ${pQty[p.i]}${pMissing[p.i] ? " из " + (pQty[p.i] + pMissing[p.i]) : ""} шт)`
        : `${labelOf(p.i)} · цена на сайте: ${rub(p.v)} (среднее по ${pQty[p.i]} шт)`;
      if (segs) {
        const parts = segs.map((sg) => { const a = pSeg[sg] && pSeg[sg][p.i]; return a && a[1] ? `${sg}: ${rub(a[0] / a[1])}` : null; }).filter(Boolean);
        if (parts.length > 1) tip += "\n" + parts.join("\n");
      }
      out += `<circle cx="${x(p.i)}" cy="${y(p.v)}" r="2.3" fill="#fff" stroke="${PRICE}" stroke-width="1.2"><title>${esc(tip)}</title></circle>`;
      /* подпись цены — под точкой; если там подпись столбика — над точкой */
      let ly = y(p.v) + 9;
      if (topY[p.i] != null && Math.abs(ly - topY[p.i]) < 9) ly = y(p.v) - 5;
      if (topY[p.i] != null && Math.abs(ly - topY[p.i]) < 9) ly = y(p.v) + 9 + (ly < topY[p.i] ? -18 : 9);
      if (lbl.has(p.i)) out += `<text x="${x(p.i)}" y="${ly}" text-anchor="middle" font-size="6.5" fill="${PRICE}" font-weight="700" paint-order="stroke" stroke="#fff" stroke-width="2">${Math.round(p.v).toLocaleString("ru")}</text>`;
    }
    return out;
  };
  /* Температура под графиком: максимум днём или минимум ночью. */
  const wxStrip = () => {
    if (!wxOn) return "";
    const y0 = HB + 2, h = 14, fs = mode === "twoMonths" ? 5.5 : mode === "month" ? 6.5 : 8;
    const values = WX_MODE === "night" ? WX.min : WX.max;
    const caption = WX_MODE === "night" ? "ночью" : "днём";
    let out = `<text x="${L - 3}" y="${y0 + 10}" text-anchor="end" font-size="6.5" fill="var(--ink3)">${caption}</text>`;
    dayKeys.forEach((k, i) => {
      const t = values[k];
      const x = L + i * gW + 0.75, w = Math.max(1, gW - 1.5);
      if (t == null) { out += `<rect x="${x}" y="${y0}" width="${w}" height="${h}" rx="3" fill="var(--bg2)" opacity=".5"/>`; return; }
      out += `<g><title>${labelOf(i)} · ${caption} (${WX_MODE === "night" ? "мин" : "макс"}. за сутки, Москва): ${t.toLocaleString("ru", { maximumFractionDigits: 1 })}°</title>
        <rect x="${x}" y="${y0}" width="${w}" height="${h}" rx="3" fill="${wxCol(t)}" opacity=".85"/>
        <text x="${x + w / 2}" y="${y0 + 10}" text-anchor="middle" font-size="${fs}" font-weight="700" fill="#fff">${wxFmt(t)}</text></g>`;
    });
    return out;
  };
  /* полная подпись интервала для подсказки */
  const labelOf = (i) => {
    if (isHourly) return i + ":00";
    const span = rangeDays;
    return new Date(iso(Date.now() - (span - 1 - i) * 864e5) + "T12:00:00").toLocaleDateString("ru", { day: "numeric", month: "short" });
  };
  /* «640 → 799 ₽, разброс 25%» — чтобы масштаб читался цифрой, а не на глаз */
  const rangeNote = () => {
    const vs = []; for (let i = 0; i < N; i++) { const v = avgAt(i); if (v != null) vs.push(v); }
    if (vs.length < 2) return "";
    const mn = Math.min(...vs), mx = Math.max(...vs);
    if (isOz && mn === 0) return "";
    const pct = Math.round((mx / mn - 1) * 100);
    return `<span style="color:var(--ink3);margin-left:6px">· ${Math.round(mn).toLocaleString("ru")}–${Math.round(mx).toLocaleString("ru")} ₽, разброс ${pct}%</span>`;
  };
  const priceLegend = (inline) => {
    if (!showPrice) return "";
    if (!pQty.some((q) => q > 0)) return isOz ? '<span style="font-size:10px;color:var(--ink3)">Оплачено покупателем: данных для линии пока нет</span>' : "";
    const item = `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10px;color:var(--ink2);white-space:nowrap">
      <svg width="16" height="9"><line x1="0" y1="4.5" x2="16" y2="4.5" stroke="${PRICE}" stroke-width="1.4"/><circle cx="8" cy="4.5" r="2.3" fill="#fff" stroke="${PRICE}" stroke-width="1.2"/></svg>${priceLabel}, ₽/шт (шкала справа)${rangeNote()}${isOz && pMissing.some(Boolean) ? " · по заказам с доступной ценой" : ""}</span>`;
    return inline ? item : `<div style="display:flex;gap:14px;margin-bottom:6px">${item}</div>`;
  };

  const on = (v, k) => (v === k ? "on" : "");
  const modeName = mode === "day" ? "день" : mode === "yesterday" ? "вчера" : mode === "week" ? "неделя" : mode === "twoMonths" ? "2 месяца" : "месяц";
  const controls = `<span style="display:flex;align-items:center;gap:8px">
      <span class="ctog">
        <button class="${cd.deep ? "" : "on"}" onclick="App.chartDeep(${n},false)">Обычный</button>
        <button class="${cd.deep ? "on" : ""}" onclick="App.chartDeep(${n},true)">Глубже</button>
      </span>
      <span class="ctog">
        <button class="${showPrice ? "on" : ""}" onclick="App.togChartPrice(${n})" data-tip="${isOz ? "Средняя оплата покупателя за штуку по интервалу, без отменённых заказов" : "Линия — средняя цена на сайте за штуку (финиш-прайс) по каждому интервалу, шкала справа"}">— Цена</button>
        <button class="${WX_MODE === "day" ? "on" : ""}" onclick="App.setChartWx(${n},'day')" data-tip="Максимальная температура за сутки в Москве">☀️ День</button>
        <button class="${WX_MODE === "night" ? "on" : ""}" onclick="App.setChartWx(${n},'night')" data-tip="Минимальная температура за сутки в Москве">🌙 Ночь</button>
      </span>
      <span class="ctog">
        <button class="${on(CV[n], "ord")}" onclick="App.setChartVal(${n},'ord')">Шт</button>
        <button class="${on(CV[n], "rev")}" onclick="App.setChartVal(${n},'rev')">₽</button>
      </span>
      <span class="ctog">
        <button class="${on(mode, "day")}" onclick="App.setChartMode(${n},'day')">День</button>
        <button class="${on(mode, "yesterday")}" onclick="App.setChartMode(${n},'yesterday')">Вчера</button>
        <button class="${on(mode, "week")}" onclick="App.setChartMode(${n},'week')">Неделя</button>
        <button class="${on(mode, "month")}" onclick="App.setChartMode(${n},'month')">Месяц</button>
        <button class="${on(mode, "twoMonths")}" onclick="App.setChartMode(${n},'twoMonths')">2 мес.</button>
      </span>
    </span>`;

  /* ══════════ ОБЫЧНЫЙ режим — один нейтральный столбик ══════════ */
  if (!cd.deep) {
    const valOf = (o) => isRev ? price(o) : (type === "wb" ? (o.quantity || 1) : (o.products || []).reduce((s, p) => s + (p.quantity || 1), 0));
    const cur = Array(N).fill(0);
    ordersFor().forEach((o) => {
      const i = idxOf(o);
      if (i < 0) return;
      cur[i] += valOf(o);
      if (type === "wb") addPrice(i, price(o) * (o.quantity || 1), o.quantity || 1);
      else if (!isCanceledPosting(o)) (o.products || []).forEach((p) => {
        const unit = buyerPrice(o, p);
        const quantity = p.quantity || 1;
        addPrice(i, unit === null ? null : unit * quantity, quantity);
      });
    });

    /* Вчерашние продажи по тем же часам — бледно-серые «призрачные» колонки рядом.
       Только на срезе «День»: видно, как шло в это же время вчера. */
    const ghost = mode === "day" ? Array(N).fill(0) : null;
    if (ghost) (vm.yestO || []).forEach((o) => { const i = hourOf(o); if (i >= 0 && i < N) ghost[i] += valOf(o); });

    const max = Math.max(...cur, ...(ghost || []), 1);
    const lblFs = mode === "twoMonths" ? 5 : mode === "month" ? 6 : 7;
    let bars = "", tops = "";   /* tops — подписи над столбиками, рисуются поверх линии цены */

    if (ghost) {
      /* Пара колонок в часе: слева бледная «вчера», справа обычная «сегодня». */
      const pW = Math.max(2, Math.floor(gW * 0.30)), gap = Math.max(1, Math.floor(gW * 0.06));
      for (let i = 0; i < N; i++) {
        const gx = L + i * gW + (gW - (pW * 2 + gap)) / 2, tx = gx + pW + gap;
        const gH = (ghost[i] / max) * cH, tH = (cur[i] / max) * cH;
        const future = i > nowH;
        bars += `<rect x="${gx}" y="${T + cH - gH}" width="${pW}" height="${gH}" rx="2" fill="${GHOST}" opacity=".6"><title>вчера: ${fv(ghost[i])}</title></rect>`;
        if (ghost[i] > 0) tops += `<text x="${gx + pW / 2}" y="${T + cH - gH - 3}" text-anchor="middle" font-size="${lblFs - 1}" fill="var(--ink3)" paint-order="stroke" stroke="#fff" stroke-width="2">${fv(ghost[i])}</text>`;
        bars += `<rect x="${tx}" y="${T + cH - tH}" width="${pW}" height="${tH}" rx="2" fill="${future ? FUT : BAR}" opacity=".9"><title>сегодня: ${fv(cur[i])}</title></rect>`;
        if (cur[i] > 0) tops += `<text x="${tx + pW / 2}" y="${T + cH - tH - 3}" text-anchor="middle" font-size="${lblFs}" fill="var(--ink)" font-weight="600" paint-order="stroke" stroke="#fff" stroke-width="2">${fv(cur[i])}</text>`;
      }
    } else {
      const bW = Math.max(2, Math.floor(gW * 0.6));
      bars += gradDefs(`cb${n}_`, [BAR]);
      for (let i = 0; i < N; i++) {
        const bH = (cur[i] / max) * cH, bx = L + i * gW + (gW - bW) / 2, by = T + cH - bH;
        bars += `<g class="bcol"><rect x="${bx}" y="${T}" width="${bW}" height="${cH}" rx="4" fill="var(--bg)" opacity=".6"/>` +
          `<path d="${barPath(bx, by, bW, bH, Math.min(5, bW / 4))}" fill="url(#cb${n}_0)"><title>${labelOf(i)}: ${fv(cur[i])}</title></path></g>`;
        if (cur[i] > 0) topY[i] = by - 4;
        if (cur[i] > 0) tops += `<text x="${bx + bW / 2}" y="${by - 4}" text-anchor="middle" font-size="${lblFs + 1}" fill="var(--ink)" font-weight="700" paint-order="stroke" stroke="#fff" stroke-width="2.5">${fv(cur[i])}</text>`;
      }
    }
    return `<div class="sec"${sectionId} style="margin-bottom:14px">
      <div class="sh"><span class="st">${isRev ? "Выручка" : "Заказы"} · ${modeName}${ghost ? ` <span style="color:var(--ink3);font-weight:400;font-size:11px">· серым — вчера</span>` : ""}</span>${controls}</div>
      <div class="tw" style="padding:8px">
        ${priceLegend()}
        <svg class="cc" viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${HOVER_CSS}${axis(max)}${bars}${priceLine()}${tops}${xLabels()}${wxStrip()}</svg>
      </div>
    </div>`;
  }

  /* ══════════ ГЛУБЖЕ — стек по уровням ══════════
     Уровень берём из переключателя «Структуры спроса» (GB) — он общий для структуры и графика.
     Область (какие заказы) задаётся общими фильтрами FP/FG/FA (VM уже отфильтрован). */
  const level = GB[n] === "art" ? 3 : GB[n] === "grp" ? 2 : 1;

  /* Классификация заказа: {predmet, group, art} + значение (шт/₽).
     Предмет = o.subject (WB) / первое слово name (Ozon) — так же, как в фильтре и «Структуре». */
  const baseOz = (oid) => { const s = oid || ""; const i = s.lastIndexOf("_"); return i > 0 ? s.slice(0, i) : s; };
  const classify = [];
  ordersFor().forEach((o) => {
    const i = idxOf(o);
    if (i < 0) return;
    if (type === "wb") {
      const art = o.supplierArticle || "—";
      const g = artGroup(art);
      classify.push({ i, predmet: o.subject || o.category || (g && g.predmet) || "—", group: (g && g.kratko) || "— без группы —", art, val: isRev ? price(o) : (o.quantity || 1), pr: price(o) * (o.quantity || 1), qy: o.quantity || 1 });
    } else {
      const items = o.products || [];
      const tot = items.reduce((s, p) => s + (p.quantity || 1), 0) || 1;
      const orev = price(o);
      for (const p of items) {
        const art = baseOz(p.offer_id);
        const g = artGroup(art);
        const qy = p.quantity || 1;
        const canceled = isCanceledPosting(o);
        const unit = canceled ? null : buyerPrice(o, p);
        classify.push({ i, predmet: (p.name || "").split(" ")[0] || (g && g.predmet) || "—", group: (g && g.kratko) || "— без группы —", art: art || "—", val: isRev ? orev * (qy / tot) : qy, pr: unit === null ? null : unit * qy, qy, canceled });
      }
    }
  });

  const ev = classify;   /* VM уже отфильтрован общими фильтрами */
  const catOf = (e) => (level === 1 ? e.predmet : level === 2 ? e.group : e.art);

  /* Тотал по категориям → топ-5, остальное в «Прочее» */
  const catTotal = {};
  ev.forEach((e) => { catTotal[catOf(e)] = (catTotal[catOf(e)] || 0) + e.val; });
  const ranked = Object.keys(catTotal).sort((a, b) => catTotal[b] - catTotal[a]);
  const top = ranked.slice(0, 5);
  const topSet = new Set(top);
  const hasOther = ranked.length > 5;

  /* per-категория по интервалам */
  const per = {}; [...top, ...(hasOther ? ["Прочее"] : [])].forEach((k) => (per[k] = Array(N).fill(0)));
  ev.forEach((e) => {
    const k = topSet.has(catOf(e)) ? catOf(e) : "Прочее";
    per[k][e.i] += e.val;
    if (!e.canceled) addPrice(e.i, e.pr, e.qy, k);
  });

  const segOrder = [...top, ...(hasOther ? ["Прочее"] : [])];
  const colorOf = (seg) => {
    if (seg === "Прочее") return OTHER;
    if (level === 3) { const c = artColor(seg); if (c) return c; }   /* цвет из справочника (по артикулу) */
    return PAL[top.indexOf(seg) % PAL.length];
  };

  /* Максимум высоты столбца = макс сумма по интервалу */
  let max = 1;
  for (let i = 0; i < N; i++) { let s = 0; segOrder.forEach((k) => (s += per[k][i])); if (s > max) max = s; }

  /* Столбик: подложка на всю высоту, сегменты с тонким просветом, верхний — со скруглением */
  const gid = `cg${n}_`;
  let bars = gradDefs(gid, segOrder.map(colorOf)), tops = "";
  for (let i = 0; i < N; i++) {
    const gx = L + i * gW, bW = Math.max(2, Math.floor(gW * 0.62)), bx = gx + (gW - bW) / 2;
    const segs = segOrder.map((seg, k) => ({ seg, k, v: per[seg][i] })).filter((x) => x.v > 0);
    const colTot = segs.reduce((a, x) => a + x.v, 0);
    let yAcc = T + cH, col = `<rect x="${bx}" y="${T}" width="${bW}" height="${cH}" rx="4" fill="var(--bg)" opacity=".25"/>`;   /* подложка бледная — не путается со светлыми цветами артикулов */
    segs.forEach((x, j) => {
      const h = (x.v / max) * cH; yAcc -= h;
      const gap = j > 0 && h > 3 ? 1 : 0;                 /* просвет между сегментами */
      const isTop = j === segs.length - 1;
      const tip = `${labelOf(i)} · ${x.seg}: ${fv(x.v)} (${Math.round((x.v / colTot) * 100)}%)`;
      col += isTop
        ? `<path d="${barPath(bx, yAcc, bW, h - gap, Math.min(5, bW / 4))}" fill="url(#${gid}${x.k})"><title>${esc(tip)}</title></path>`
        : `<rect x="${bx}" y="${yAcc}" width="${bW}" height="${Math.max(0, h - gap)}" fill="url(#${gid}${x.k})"><title>${esc(tip)}</title></rect>`;
    });
    bars += `<g class="bcol">${col}</g>`;
    if (colTot > 0) topY[i] = T + cH - (colTot / max) * cH - 4;
    if (colTot > 0) tops += `<text x="${bx + bW / 2}" y="${T + cH - (colTot / max) * cH - 4}" text-anchor="middle" font-size="${mode === "twoMonths" ? 5.5 : mode === "month" ? 6.5 : 8}" fill="var(--ink)" font-weight="700" paint-order="stroke" stroke="#fff" stroke-width="2.5">${fv(colTot)}</text>`;
  }

  const levelName = level === 1 ? "по предметам" : level === 2 ? "по группам" : "по артикулам";

  /* Легенда: цвет сегмента → имя (некликабельная — раскрытие теперь в «Структуре») */
  const shortName = (s) => (s.length > 22 ? "…" + s.slice(-21) : s);
  const legend = segOrder.map((seg) =>
    `<span style="display:inline-flex;align-items:center;gap:4px;font-size:10px;color:var(--ink2);white-space:nowrap">
      <span style="flex:0 0 9px;width:9px;height:9px;border-radius:50%;background:${colorOf(seg)}"></span>${esc(shortName(seg))}</span>`
  ).join("");

  return `<div class="sec"${sectionId} style="margin-bottom:14px">
    <div class="sh"><span class="st">${isRev ? "Выручка" : "Заказы"} · ${modeName} <span style="color:var(--ink3);font-weight:400;font-size:11px">· ${levelName} · раскрывается сверху в «Структуре спроса»</span></span>${controls}</div>
    <div class="tw" style="padding:8px">
      <div style="display:flex;flex-wrap:wrap;gap:6px 14px;margin-bottom:8px">${legend}${priceLegend(true)}</div>
      <svg class="cc" viewBox="0 0 ${W} ${H}" style="width:100%;height:auto;display:block">${HOVER_CSS}${axis(max)}${bars}${priceLine(segOrder)}${tops}${xLabels()}${wxStrip()}</svg>
    </div>
  </div>`;
}

