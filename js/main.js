import { VERSION } from "./config.js";
import { repaintOzonChart, setChartWx } from "./render/chart.js";
import {
  D, VM, EXP, EXS, EXFS, EXD, EXA, DRW, DP, OA, OAD, OAF, OAC, SS, DS, FSS, FA, FP,
  CM, CV, CP, GB, DV, DEMAND_COMPARE, CD, FG, OFM, CONSO, cabName, STF, STO,
} from "./state.js";
import { L1, L2, L3 } from "./logos.js";
import { loadPass, login, logout as dropPass } from "./api/auth.js";
import { loadExternal, rawSplitMode, setRawSplitMode } from "./api/sheets.js";
import { loadPlan } from "./api/plan.js";
import { loadAds } from "./api/ads.js";
import { repaintDailyReview, setDailyReviewLevel } from "./render/daily-review.js";
import { repaintAds, setAdPer, setAdRows, togAdQ, togAdQAll } from "./render/ads.js";
import { loadProfitData, setProfitInput, repaintProfitability, toggleProfit, toggleProfitTable, sortProfit } from "./render/profitability.js";
import { repaintPlan, setPlanUnit, setPlanBase, setPlanPer, setSeasMode, setPlanRows } from "./render/plan.js";
import { loadWB, loadWbSellerPrices, refreshWBOrders } from "./api/wb.js";
import { loadReturns, RETURNS } from "./api/returns.js";
import { repaintReturns } from "./render/returns.js";
import { loadOZ, loadOzonBuyerPrices } from "./api/ozon.js";
import { repaintOzonBuyerPrices } from "./render/orders.js";
import { renderCabinet, repaintStocks, repaintDeficit, repaintFbsStocks } from "./render/cabinet.js";
import { renderConso, logConso } from "./render/conso.js";
import { multiSizeArts, allSizesOpen } from "./render/deficit.js";
import { stocksSizeArts, stocksAllOpen, fbsSizeArts, fbsAllOpen, stocksTbl } from "./render/stocks.js";
import { consoSizeArts } from "./render/conso.js";
import { fpInput, faInput, fgInput } from "./render/filters.js";
import { esc } from "./utils.js";
import { exportBlock } from "./export.js";

let curTab = 1;
const formatUpdate = new Intl.DateTimeFormat("ru-RU", {
  timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit", year: "numeric",
  hour: "2-digit", minute: "2-digit"
});
function showDataTime() {
  const label = document.getElementById("upd");
  const times = (curTab === 4 ? [1, 2, 3] : [curTab])
    .filter(n => D[n]?.ordersLoadedAt)
    .map(n => (curTab === 4 ? cabName(n) + " " : "") + formatUpdate.format(D[n].ordersLoadedAt));
  label.textContent = times.length ? "Заказы обновлены " + times.join(" · ") + " МСК" : "Заказы ещё не загружены";
  label.title = "Время получения заказов кабинета. Для Ozon показана более ранняя из двух загрузок FBО и FBS.";
}

const loadingCabs = new Set();

/* ══ Загрузка кабинета ══ */
async function reload(n, force = false) {
  if (loadingCabs.has(n)) return;
  loadingCabs.add(n);
  const view = document.getElementById("v" + n);
  const btn = document.getElementById("rb" + n);

  btn && (btn.disabled = true);
  view.innerHTML = `<div class="lm"><span class="sp">◜</span> Загрузка «${cabName(n)}»…
    <div style="font-size:11px;margin-top:8px" id="ri${n}">запрос к API</div></div>`;

  const say = (msg) => {
    const el = document.getElementById("ri" + n);
    if (el) el.textContent = msg;
  };

  /* WB штрафует за частые ретраи, поэтому паузы длинные — честно об этом пишем */
  const onRetry = (reason, sec, attempt) => {
    say(`${reason} · ждём ${sec} с перед попыткой ${attempt + 1}`);
    if (curTab === 4) logConso(`${cabName(n)}: ${reason}, пауза ${sec} с`);
  };

  try {
    await loadExternal();
    if (n === 1 || n === 2) await loadProfitData(n).catch(e => console.warn("Экономика товара не загрузилась:", e));
    say("справочники загружены, запрашиваем маркетплейс");
    if (n === 3) await loadOZ({ force });
    else {
      await loadWB(n, { force, onRetry });
      if (n === 1 || n === 2) {
        try { await loadWbSellerPrices(n, { onRetry }); }
        catch (e) { console.warn("Текущие скидки WB не загрузились:", e); }
      }
    }

    showDataTime();

    if (curTab === 4) renderConso();
    else renderCabinet(n);

    if (n === 3 && curTab === 3) updateOzonBuyerPrices(force);

    /* Возвраты к выдаче — отдельным лёгким запросом, не задерживая кабинет */
    /* План / факт — большая таблица, грузим фоном и дорисовываем блок */
    if (n === 1 || n === 2) loadPlan().then(() => { if (curTab === 1) repaintPlan(1); });
    /* Реклама — после кабинета, в общей очереди запросов WB (лимит рекламы 3 в минуту) */
    if (n !== 3) loadAds(n, { force }).then(() => { repaintAds(n); if (n === 1) repaintDailyReview(); if (curTab === n) repaintProfitability(n, VM[n]); });
    /* План общий на оба кабинета: открыли Easyform — подгружаем EZFR фоном (его свежие заказы нужны блоку плана) */
    if (n === 1 && !D[2]) setTimeout(() => { if (!D[2]) reload(2); }, 1500);
    if (n !== 3) loadReturns(n).then(() => { if (curTab === 4) renderConso(); else repaintReturns(n); });
  } catch (e) {
    view.innerHTML = `<div class="sb"><span class="sde"></span>
      <div><b>«${cabName(n)}» не загрузился</b><br>${esc(e.message)}</div></div>
      <button class="loadbtn" onclick="App.reload(${n},true)">↻ Попробовать снова</button>`;
    if (curTab === 4) logConso(`${cabName(n)}: ошибка — ${e.message}`);
  } finally {
    loadingCabs.delete(n);
    btn && (btn.disabled = false);
  }
}

async function reloadForConso(n) {
  logConso(`${cabName(n)}: запрос отправлен`);
  await reload(n);
  if (D[n]) logConso(`${cabName(n)}: готово`);
  renderConso();
}

function updateOzonBuyerPrices(force = false) {
  const data = D[3];
  const mode = CM[3];
  const days = mode === "twoMonths" ? 61 : mode === "month" ? 31 : 8;
  if (!data || (!force && data.ozBuyerPriceDays >= days)) return;
  loadOzonBuyerPrices(data, { force, days }).then((result) => {
    if (D[3] !== data || result === null || (!force && data.ozBuyerPriceDays > days)) return;
    data.ozBuyerPrices = result.averages;
    data.ozPaidByPosting = result.byPosting;
    data.ozBuyerPriceDays = days;
    repaintOzonBuyerPrices();
    repaintOzonChart();
  }).catch(() => console.warn("Ozon: цена покупателя недоступна"));
}

/* ══ Вкладки ══ */
function go(n) {
  curTab = n;
  showDataTime();
  document.querySelectorAll(".tab").forEach((t, i) => t.classList.toggle("on", i === n - 1));
  document.querySelectorAll(".view").forEach((v, i) => (v.style.display = i === n - 1 ? "" : "none"));

  if (n === 4) { renderConso(); return; }

  /* Сами не грузим: WB считает лимит по ключу, и лишний поход за
     кабинетом, который никто не открывал, — это чужой бан. */
  if (loadingCabs.has(n)) return;
  if (D[n]) {
    renderCabinet(n);
    if (n === 3) updateOzonBuyerPrices();
  } else document.getElementById("v" + n).innerHTML =
    `<div class="lm">Кабинет «${cabName(n)}» ещё не загружен
       <div style="margin-top:14px">
         <button class="loadbtn" onclick="App.reload(${n})">↓ Загрузить данные</button>
       </div>
     </div>`;
}

/* ══ Вход и выход ══
   Ключей в браузере нет — вводить нечего, кроме пароля. Проверяет его
   воркер: подобрать пропуск правкой этого файла не выйдет. */
async function doLogin() {
  const pw = document.getElementById("pw");
  const msg = document.getElementById("gmsg");
  const btn = document.getElementById("gobtn");

  if (!pw.value) { msg.className = "smsg err"; msg.textContent = "Введите пароль"; return; }

  btn.disabled = true;
  msg.className = "smsg";
  msg.textContent = "Проверяем…";

  try {
    await login(pw.value);
    document.getElementById("gate").classList.remove("show");
    go(1);
  } catch (e) {
    msg.className = "smsg err";
    msg.textContent = e.message;
    pw.select();
  } finally {
    btn.disabled = false;
  }
}

const logout = dropPass;

/* ══ Проверка версии ══ */
async function checkVersion() {
  const b = document.getElementById("verBtn");
  b.className = "ver-badge ver-check";
  b.textContent = "проверяю…";
  try {
    const r = await fetch(location.pathname + "?_=" + Date.now(), { cache: "no-store" });
    const t = await r.text();
    const m = t.match(/VERSION\s*=\s*"([^"]+)"/);
    const live = m ? m[1] : null;
    if (live && live !== VERSION) {
      b.className = "ver-badge ver-old";
      b.textContent = "⚠ есть новая версия — обновите (Ctrl+F5)";
    } else {
      b.className = "ver-badge ver-ok";
      b.textContent = "✓ " + VERSION;
    }
  } catch {
    b.className = "ver-badge ver-check";
    b.textContent = VERSION;
  }
}

/* ══ Обработчики, на которые ссылается разметка ══ */
const App = {
  reload, reloadForConso, go, doLogin, logout, checkVersion,
  setProfitInput, toggleProfit,
  toggleProfitTable(n) { toggleProfitTable(n); renderCabinet(n); },
  sortProfit(n, key) { sortProfit(n, key); renderCabinet(n); },
  fpInput, faInput, fgInput,
  exportXlsx: exportBlock,
  exportStocks(btn, n) {
    const holder = document.createElement("div");
    holder.innerHTML = stocksTbl(n, { exportAll: true });
    return exportBlock(btn, "Остатки", "ostatki", holder.querySelector("table"));
  },

  /* график */
  showDemandComparison() { DEMAND_COMPARE.active = true; renderCabinet(1); },
  setDemandPeriod(n, mode) {
    if (n === 1) DEMAND_COMPARE.active = false;
    App.setChartMode(n, mode);
  },
  setChartMode(n, m) { CM[n] = m; renderCabinet(n); if (n === 3) updateOzonBuyerPrices(); },
  setChartVal(n, v) { CV[n] = v; renderCabinet(n); },
  togChartPrice(n) { CP[n] = !CP[n]; renderCabinet(n); },
  setChartWx(n, mode) { setChartWx(mode); renderCabinet(n); },
  setPlanUnit(u) { setPlanUnit(u); repaintPlan(1); },
  setPlanBase(b) { setPlanBase(b); repaintPlan(1); },
  setPlanPer(p) { setPlanPer(p); repaintPlan(1); },
  setSeasMode(x) { setSeasMode(x); repaintPlan(1); },
  setPlanRows(x) { setPlanRows(x); repaintPlan(1); },
  setDailyReviewLevel(level) { setDailyReviewLevel(level); repaintDailyReview(); },
  setAdPer(n, p) { setAdPer(p); repaintAds(n); },
  setAdRows(n, r) { setAdRows(r); repaintAds(n); },
  togAdQ(n, k) { togAdQ(n, k); repaintAds(n); },
  togAdQAll(n, k) { togAdQAll(n, k); repaintAds(n); },
  reloadAds(n) { const el = document.getElementById("ads" + n); if (el) el.innerHTML = '<span class="st">📣 Эффективность рекламы</span><div style="font-size:11px;color:var(--ink3);margin-top:6px">загружаем заново…</div>'; loadAds(n, { force: true }).then(() => { repaintAds(n); if (n === 1) repaintDailyReview(); repaintProfitability(n, VM[n]); }); },
  setGroupBy(n, g) { GB[n] = g; renderCabinet(n); },
  setDemandValue(n, value) { DV[n] = value; renderCabinet(n); },
  /* Детализация графика («Глубже») */
  chartDeep(n, on) {
    const c = CD[n]; c.deep = on;
    if (!on) { c.predmet = null; c.group = null; c.hi = null; }
    renderCabinet(n);
  },
  chartDrill(n, key) {
    const c = CD[n];
    if (key === "Прочее") return;                 /* агрегат — не раскрываем */
    if (!c.predmet) { c.predmet = key; c.group = null; c.hi = null; }
    else if (!c.group) { c.group = key; c.hi = null; }
    else { c.hi = (c.hi === key ? null : key); }  /* лист: solo-подсветка */
    renderCabinet(n);
  },
  chartCrumb(n, to) {
    const c = CD[n];
    if (to === "root") { c.predmet = null; c.group = null; c.hi = null; }
    else if (to === "predmet") { c.group = null; c.hi = null; }
    renderCabinet(n);
  },

  /* фильтры */
  addFA(n, a) {
    if (!FA[n].includes(a)) FA[n].push(a);
    const i = document.getElementById("fai" + n);
    if (i) i.value = "";
    renderCabinet(n);
  },
  rmFA(n, i) { FA[n].splice(i, 1); renderCabinet(n); },
  addFP(n, s) {
    if (!FP[n].includes(s)) FP[n].push(s);
    const i = document.getElementById("fpi" + n);
    if (i) i.value = "";
    renderCabinet(n);
  },
  rmFP(n, i) { FP[n].splice(i, 1); renderCabinet(n); },
  addFG(n, g) {
    if (!FG[n].includes(g)) FG[n].push(g);
    const i = document.getElementById("fgi" + n);
    if (i) i.value = "";
    renderCabinet(n);
  },
  rmFG(n, i) { FG[n].splice(i, 1); renderCabinet(n); },
  clearFilters(n) { FA[n] = []; FP[n] = []; FG[n] = []; renderCabinet(n); },
  /* Подъём по крошкам «Структуры спроса»: чистим фильтры глубже уровня и ставим уровень */
  structUp(n, upto) {
    if (upto === "root") { FA[n] = []; FP[n] = []; FG[n] = []; GB[n] = "sub"; }
    else if (upto === "sub") { FA[n] = []; FG[n] = []; GB[n] = "grp"; }
    else if (upto === "grp") { FA[n] = []; GB[n] = "art"; }
    renderCabinet(n);
  },
  /* Клик по строке «Структуры»: добавить фильтр текущего уровня и опустить уровень на шаг */
  structDrill(n, value) {
    const lvl = GB[n] || "sub";
    if (lvl === "sub") { if (value && !FP[n].includes(value)) FP[n].push(value); GB[n] = "grp"; }
    else if (lvl === "grp") { if (value && !FG[n].includes(value)) FG[n].push(value); GB[n] = "art"; }
    else if (value && !FA[n].includes(value)) FA[n].push(value);
    renderCabinet(n);
  },
  setOrdFilter(n, v) { OFM[n] = v; renderCabinet(n); },
  setProfitInput(n, art, field, value) { setProfitInput(n, art, field, value); renderCabinet(n); },

  /* заказы */
  togExp(n) { EXP[n] = !EXP[n]; renderCabinet(n); },

  /* остатки — точечная перерисовка */
  sortS(n, c) {
    SS[n] = SS[n].c === c ? { c, d: -SS[n].d } : { c, d: -1 };
    repaintStocks(n);
  },
  togArt(n, a) {
    OA[n].has(a) ? OA[n].delete(a) : OA[n].add(a);
    repaintStocks(n);
  },
  togExS(n) { EXS[n] = !EXS[n]; repaintStocks(n); },
  setStocksType(n, type) {
    STF[n].type = ["all", "fbw", "fbs"].includes(type) ? type : "all";
    repaintStocks(n);
  },
  setStocksDistrict(n, district) {
    STF[n].district = district === "all" ? "all" : district;
    if (district !== "all") {
      STO[n].wb = true;
      STO[n].districts.add(district);
    }
    repaintStocks(n);
  },
  togStocksWb(n) { STO[n].wb = !STO[n].wb; repaintStocks(n); },
  togStocksFbs(n) { STO[n].fbs = !STO[n].fbs; repaintStocks(n); },
  togStocksDistrict(n, district) {
    STO[n].districts.has(district) ? STO[n].districts.delete(district) : STO[n].districts.add(district);
    repaintStocks(n);
  },

  /* остатки по FBS — точечная перерисовка (сортировка по любому заголовку) */
  sortFS(n, c) {
    FSS[n] = FSS[n].c === c ? { c, d: -FSS[n].d } : { c, d: -1 };
    repaintFbsStocks(n);
  },
  togExFS(n) { EXFS[n] = !EXFS[n]; repaintFbsStocks(n); },
  togArtF(n, a) { OAF[n].has(a) ? OAF[n].delete(a) : OAF[n].add(a); repaintFbsStocks(n); },

  /* дефицит — точечная перерисовка */
  setDeficitPeriod(n, days) {
    if (days !== 2 && days !== 7) return;
    DP[n] = days;
    repaintDeficit(n);
  },
  sortD(n, c) {
    DS[n] = DS[n].c === c ? { c, d: -DS[n].d } : { c, d: -1 };
    repaintDeficit(n);
  },
  togArtD(n, a) {
    OAD[n].has(a) ? OAD[n].delete(a) : OAD[n].add(a);
    repaintDeficit(n);
  },
  togExD(n) { EXD[n] = !EXD[n]; repaintDeficit(n); },
  /* «С сырьём / Без сырья» в «Запас дней» */
  /* Как делить общий пул сырья — для всех таблиц и кабинетов */
  setRawSplit(m) {
    if (rawSplitMode() === m) return;
    setRawSplitMode(m);
    if (curTab === 4) renderConso(); else renderCabinet(curTab);
  },
  setRawD(n, on) {
    if (DRW[n] === on) return;
    DRW[n] = on;
    repaintDeficit(n);
  },
  togAlerts(n) { EXA[n] = !EXA[n]; renderCabinet(n); },
  /* Раскрыть все артикулы до размеров разом — или свернуть обратно.
     Заодно показываем все строки (EXD), иначе часть артикулов скрыта
     под «Все N» и раскрывать в них нечего. */
  togAllSizesD(n) {
    if (allSizesOpen(n)) {
      OAD[n].clear();
    } else {
      EXD[n] = true;
      multiSizeArts(n).forEach((a) => OAD[n].add(a));
    }
    renderCabinet(n);
  },

  /* «Все размеры» в «Остатки FBW + FBS» и «Остатки по FBS» */
  togAllSizesS(n) {
    if (stocksAllOpen(n)) OA[n].clear();
    else { EXS[n] = true; stocksSizeArts(n).forEach((a) => OA[n].add(a)); }
    repaintStocks(n);
  },
  togAllSizesF(n) {
    if (fbsAllOpen(n)) OAF[n].clear();
    else { EXFS[n] = true; fbsSizeArts(n).forEach((a) => OAF[n].add(a)); }
    repaintFbsStocks(n);
  },
  togAllSizesC() {
    const arts = consoSizeArts();
    if (arts.length && arts.every((a) => OAC.has(a))) OAC.clear();
    else arts.forEach((a) => OAC.add(a));
    renderConso();
  },

  /* консолидация */
  togExpC() { CONSO.expandOrders = !CONSO.expandOrders; renderConso(); },
  togConsoArt(a) {
    OAC.has(a) ? OAC.delete(a) : OAC.add(a);
    renderConso();
  },
};

window.App = App;

/* ══ Тултипы ══ */
const tip = document.createElement("div");
tip.id = "tip-box";
document.body.appendChild(tip);

document.addEventListener("mouseover", (e) => {
  const el = e.target.closest("[data-tip]");
  if (!el) return;
  tip.textContent = el.dataset.tip;
  tip.style.display = "block";
  const r = el.getBoundingClientRect();
  let left = r.left + r.width / 2 - 120;
  left = Math.max(8, Math.min(left, window.innerWidth - 248));
  const above = r.top > 90;
  tip.style.left = left + "px";
  tip.style.top = (above ? r.top - tip.offsetHeight - 8 : r.bottom + 8) + "px";
});
document.addEventListener("mouseout", (e) => {
  if (e.target.closest("[data-tip]")) tip.style.display = "none";
});

/* ══ Старт ══ */
function init() {
  document.getElementById("hlogo").src = L1;
  document.getElementById("glogo").src = L1;
  document.getElementById("logo1").src = L1;
  document.getElementById("logo2").src = L2;
  document.getElementById("logo3").src = L3;

  showDataTime();

  document.getElementById("verBtn").textContent = VERSION;
  checkVersion();

  /* Заказы WB: лёгкое обновление без повторной загрузки остатков. */
  let refreshingOrders = false;
  setInterval(async () => {
    if (refreshingOrders || !loadPass() || loadingCabs.size) return;
    refreshingOrders = true;
    try {
      for (const n of [1, 2]) {
        if (!D[n] || loadingCabs.size) continue;
        loadingCabs.add(n);
        try {
          if (await refreshWBOrders(n)) {
            showDataTime();
            renderCabinet(n);
            if (curTab === 4) renderConso();
            console.log("WB: заказы обновлены", n, new Date().toLocaleTimeString());
          }
        } catch (e) { console.warn("WB: автообновление заказов", n, e.message); }
        finally { loadingCabs.delete(n); }
      }
    } finally { refreshingOrders = false; }
  }, 5 * 60 * 1000);

  /* Возвраты к выдаче — обновляем каждые 15 минут, пока страница открыта */
  setInterval(() => {
    for (const n of [1, 2]) if (D[n]) loadReturns(n).then(() => { if (curTab === 4) renderConso(); else if (curTab === n) repaintReturns(n); });
  }, 15 * 60 * 1000);

  /* Пропуск ещё действует — пускаем сразу, иначе показываем окно входа */
  if (loadPass()) {
    go(1);
  } else {
    document.getElementById("gate").classList.add("show");
    const pw = document.getElementById("pw");
    pw.focus();
    pw.onkeydown = (e) => { if (e.key === "Enter") doLogin(); };
  }
}

init();

/* Погода для графика догрузилась — перерисовать открытые кабинеты */
if (typeof window !== "undefined") window.addEventListener("wx-ready", () => { for (const n of [1, 2, 3]) if (D[n]) renderCabinet(n); });


