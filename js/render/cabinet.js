import { storefrontHTML, showStore } from "./storefront.js";
import { D, VM } from "../state.js";
import { buildVM } from "../vm.js";
import { filterHTML } from "./filters.js";
import { structureHTML } from "./structure.js";
import { alertsHTML } from "./alerts.js";
import { metricsHTML } from "./metrics.js";
import { chartHTML } from "./chart.js";
import { ordersHTML } from "./orders.js";
import { stocksHTML, stocksStructureHTML, stocksTbl, fbsStocksHTML, fbsStocksTbl, sizeBtn, stocksAllOpen, fbsAllOpen } from "./stocks.js";
import { deficitHTML, deficitSummaryHTML, defTbl, rawModeTog, demandPeriodTog } from "./deficit.js";
import { issuesHTML } from "./issues.js";
import { returnsHTML } from "./returns.js";
import { planHTML, seasonHTML } from "./plan.js";
import { adsHTML } from "./ads.js";
import { dailyReviewHTML } from "./daily-review.js";
import { profitabilityHTML } from "./profitability.js";
import { setRawScope } from "../api/sheets.js";

/* Артикулы кабинета (без фильтров) — чтобы общий пул сырья показывался
   у артикула, который есть именно в этом кабинете. Для Ozon не меняем. */
function scopeFor(n) {
  const d = D[n];
  if (!d || d.isOz) { setRawScope(null); return; }
  const s = new Set();
  for (const r of d.stocks || []) s.add(r.supplierArticle);
  for (const o of d.allOrders || []) s.add(o.supplierArticle);
  for (const k of Object.keys(d.fbs || {})) s.add(k.split(" · ")[0]);
  setRawScope(s);
}

/* Раньше renderWB и renderOZ были почти одинаковыми копиями.
   Разница между кабинетами сводится к типу — 'wb' или 'oz'. */
export function renderCabinet(n) {
  const el = document.getElementById("v" + n);
  if (!el || !D[n]) return;

  scopeFor(n);
  const vm = buildVM(n);
  const type = vm.isOz ? "oz" : "wb";

  const topCards = `<div class="top3">
      <div class="top3c" style="flex:0 1 245px;min-width:225px">${filterHTML(n)}</div>
      <div class="top3c" style="${n === 1 ? "flex:0.8 1 290px;min-width:230px" : "flex:1 1 280px;min-width:260px"}">${alertsHTML(n)}</div>
      ${n === 1 ? `<div class="top3c" style="flex:1.3 1 420px;min-width:290px">${planHTML(n)}</div>` : `<div class="top3c" style="flex:1.6 1 360px;min-width:300px">${structureHTML(n)}</div>`}
    </div>`;
  const header = n === 1 ? `<div class="easyform-top">
      <div class="easyform-top-left">${topCards}${dailyReviewHTML(vm)}</div>
      <div class="easyform-top-demand">${structureHTML(n)}</div>
    </div>` : topCards;

  el.innerHTML =
    issuesHTML(n) +
    (vm.isOz ? "" : returnsHTML(n)) +
    header +
    metricsHTML(n, vm, type) +
    chartHTML(n, vm, type) +
    ordersHTML(n, vm, type) +
    deficitHTML(n) +
    stocksHTML(n) +
    fbsStocksHTML(n) +
    (n === 1 ? storefrontHTML() : "") +
    seasonHTML(n) +
    adsHTML(n) +
    (type === "wb" && (n === 1 || n === 2) ? profitabilityHTML(n, vm) : "");
  if (n === 1) showStore(el.querySelector("#ef-store"), D[n]);
}

/* Точечная перерисовка — сортировка таблицы не должна пересобирать график */
export function repaintStocks(n) {
  scopeFor(n);
  const el = document.getElementById("stbl" + n);
  if (el && VM[n]) el.innerHTML = stocksTbl(n);
  const summary = document.getElementById("stsum" + n);
  if (summary && VM[n]) summary.outerHTML = stocksStructureHTML(n);
  const b = document.getElementById("szs" + n);   /* подпись кнопки «Все размеры» */
  if (b) b.outerHTML = sizeBtn("szs" + n, stocksAllOpen(n), `App.togAllSizesS(${n})`);
}

export function repaintDeficit(n) {
  scopeFor(n);
  const summary = document.getElementById("defSummary" + n);
  if (summary && VM[n]) summary.innerHTML = deficitSummaryHTML(n);
  const el = document.getElementById("dtbl" + n);
  if (el && VM[n]) el.innerHTML = defTbl(n);
  const tg = document.getElementById("drw" + n);   /* тумблер «С сырьём / Без сырья» */
  if (tg) tg.innerHTML = rawModeTog(n);
  const dp = document.getElementById("dp" + n);
  if (dp) dp.innerHTML = demandPeriodTog(n);
}

export function repaintFbsStocks(n) {
  scopeFor(n);
  const el = document.getElementById("fbstbl" + n);
  if (el && VM[n]) el.innerHTML = fbsStocksTbl(n);
  const b = document.getElementById("szf" + n);
  if (b) b.outerHTML = sizeBtn("szf" + n, fbsAllOpen(n), `App.togAllSizesF(${n})`);
}

