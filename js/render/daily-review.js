import { D, VM } from "../state.js";
import { ADS } from "../api/ads.js";
import { artGroup } from "../api/sheets.js";
import { esc, iso, normSz, wbPrice } from "../utils.js";
import { adsProductIndex, filterFor } from "./ads.js";

const BASE_DAYS = 7;
const LEVELS = { subject: "Предмет", group: "Группа", article: "Артикул" };
const NO_GROUP = "Без группы в справочнике";
const THERMAL_SOCK_GROUPS = ["нумы", "кролик", "каши", "аляска"];
const PRIORITY_GROUPS = [...THERMAL_SOCK_GROUPS, "майки ef", "шорты"];
let level = "group";

export function setDailyReviewLevel(value) {
  if (Object.hasOwn(LEVELS, value)) level = value;
}

const number = (value, digits = 0) => value.toLocaleString("ru-RU", { maximumFractionDigits: digits });
const signed = (value) => (value < 0 ? "−" : value > 0 ? "+" : "") + number(Math.abs(value));
const movement = (value) => value < 0 ? "down" : value > 0 ? "up" : "";
const key = (article) => String(article || "").trim().toLowerCase();
const countDelta = (row) => row.yesterday.qty - row.baseline.qty / BASE_DAYS;
const sorted = (a, b) => countDelta(a) - countDelta(b) || b.yesterday.qty - a.yesterday.qty || a.name.localeCompare(b.name, "ru");
const newPeriod = () => ({ qty: 0, revenue: 0, spend: 0, adRevenue: 0 });
const newTotals = () => ({ yesterday: newPeriod(), baseline: newPeriod(), advertised: false });

function reviewData(vm) {
  const moscowNow = Date.now() + 3 * 3600000;
  const yesterday = iso(moscowNow - 86400000);
  const end = iso(moscowNow - 2 * 86400000);
  const start = iso(moscowNow - (BASE_DAYS + 1) * 86400000);
  const period = (day) => day < start || day > yesterday ? null : day === yesterday ? "yesterday" : "baseline";
  const ads = ADS[1];
  const adsReady = ads && !ads.error && ads.from <= start && ads.to >= yesterday;
  const { art, subj } = adsProductIndex(1, D[1] || vm);
  const matchesFilters = filterFor(1);
  const entries = new Map();

  function articleRow(article, subject, knownArticle = true) {
    const id = key(article);
    if (!entries.has(id)) {
      const match = artGroup(article);
      entries.set(id, {
        ...newTotals(), name: article, knownArticle, group: match?.kratko || NO_GROUP,
        adGroup: match?.kratko || id, subject: subject || match?.predmet || "Без предмета",
        fbw: 0, fbs: 0, sizes: new Map(), fbwSizes: new Map(),
      });
    }
    return entries.get(id);
  }

  for (const order of vm.allOrders || []) {
    const bucket = period((order.date || "").slice(0, 10));
    if (!bucket) continue;
    const qty = Number(order.quantity) || 1;
    const row = articleRow(order.supplierArticle || "Без артикула", order.subject || order.category, Boolean(order.supplierArticle));
    row[bucket].qty += qty;
    row[bucket].revenue += wbPrice(order);
    const size = normSz(order.techSize);
    if (size && size !== "0" && size !== "—") row.sizes.set(size, (row.sizes.get(size) || 0) + qty);
  }

  const advertised = new Set();
  if (adsReady) for (const [nm, byDay] of Object.entries(ads.nm)) {
    const article = art[nm];
    if (matchesFilters && (!article || !matchesFilters(article, subj[nm]))) continue;
    for (const [day, stat] of Object.entries(byDay)) {
      const bucket = period(day);
      if (!bucket || !(stat.views || stat.sum)) continue;
      const row = articleRow(article || ("WB " + nm), subj[nm], Boolean(article));
      row[bucket].spend += Number(stat.sum) || 0;
      row.advertised = true;
      advertised.add(row.adGroup);
    }
  }

  for (const stock of Object.values(vm.arts || {})) {
    const row = entries.get(key(stock.art));
    if (!row) continue;
    const qty = Number(stock.total) || 0;
    row.fbw += qty;
    const size = normSz(stock.sz);
    row.fbwSizes.set(size, (row.fbwSizes.get(size) || 0) + qty);
  }
  for (const [id, stock] of Object.entries(vm.fbs || {})) {
    const row = entries.get(key(id.split(" · ")[0]));
    if (row) row.fbs += Number(stock) || 0;
  }

  const articles = [...entries.values()].sort(sorted);
  for (const row of articles) {
    if (!advertised.has(row.adGroup)) continue;
    row.yesterday.adRevenue = row.yesterday.revenue;
    row.baseline.adRevenue = row.baseline.revenue;
  }
  return { ads, adsReady, articles, yesterday, start, end };
}

function rollup(name, articles) {
  const result = { ...newTotals(), name };
  for (const article of articles) {
    result.advertised ||= article.advertised;
    for (const bucket of ["yesterday", "baseline"]) {
      for (const metric of Object.keys(result[bucket])) result[bucket][metric] += article[bucket][metric];
    }
  }
  return result;
}

function stockCells(row) {
  if (!row.knownArticle) return "<span>—</span><span>—</span><span></span>";
  const sizes = [...row.sizes].sort((a, b) => b[1] - a[1]).slice(0, 2);
  const missing = sizes.filter(([size]) => !row.fbwSizes.get(size)).map(([size]) => size);
  return `<span>${number(row.fbw)}</span><span>${number(row.fbs)}</span>
    <span class="down">${missing.length ? `Нет на FBW: ${esc(missing.join(", "))}` : ""}</span>`;
}

function signedCell(change, unit = "") {
  if (change === null) return "<span>—</span>";
  const rounded = Math.sign(change) * Math.round(Math.abs(change));
  return `<span class="delta ${movement(rounded)}">${signed(rounded)}${unit}</span>`;
}

function valueCells(row, adsReady, article = false) {
  const y = row.yesterday, b = row.baseline;
  const avgQty = b.qty / BASE_DAYS;
  const avgSpend = b.spend / BASE_DAYS;
  const percentChange = (current, baseline) => baseline > 0 ? 100 * (current - baseline) / baseline : null;
  const money = (x) => adsReady ? number(x) : "—";
  const ratio = (x) => {
    const revenues = article ? x.revenue : x.adRevenue;
    return adsReady && row.advertised && revenues > 0 ? number(100 * x.spend / revenues, 1) + "%" : "—";
  };
  return `<span><strong>${number(y.qty)}</strong></span>
    <span class="base">${number(avgQty)}</span>
    ${signedCell(countDelta(row))}
    ${signedCell(percentChange(y.qty, avgQty), "%")}
    <span><strong>${money(y.spend)}</strong></span>
    <span class="base">${money(avgSpend)}</span>
    ${signedCell(adsReady ? percentChange(y.spend, avgSpend) : null, "%")}
    <span><strong>${ratio(y)}</strong></span>
    <span class="base">${ratio(b)}</span>`;
}

function priorityRank(row) {
  return PRIORITY_GROUPS.indexOf(row.group.trim().toLowerCase().replace(/\s+/g, " "));
}

export function dailyReviewHTML(vm) {
  const data = reviewData(vm);
  const { ads, adsReady, articles } = data;
  const total = rollup("Всего", articles);
  const priority = articles.filter((row) => priorityRank(row) >= 0)
    .sort((a, b) => priorityRank(a) - priorityRank(b) || sorted(a, b));
  const other = articles.filter((row) => priorityRank(row) < 0);
  const noStock = "<span></span><span></span><span></span>";
  const renderArticle = (row) => `<div class="daily-review-row article">
    <span>${row.knownArticle ? `<button type="button" class="daily-review-article" title="Применить фильтр по артикулу" data-article="${esc(row.name)}" onclick="App.addFA(1,this.dataset.article)">${esc(row.name)}</button>` : esc(row.name)}</span>
    ${valueCells(row, adsReady, true)}${stockCells(row)}</div>`;

  const unavailableCells = (items) => {
    const unavailable = items.filter((x) => x.knownArticle && x.baseline.qty > 0 && x.fbw === 0).length;
    return `<span></span><span></span><span>${unavailable ? `Без FBW: ${unavailable} арт.` : ""}</span>`;
  };

  const section = (name, items, children, className = "") => {
    if (!items.length) return "";
    return `<details class="${className}">
      <summary class="daily-review-row"><span><strong>${esc(name)}</strong></span>
        ${valueCells(rollup(name, items), adsReady)}${unavailableCells(items)}</summary>
      ${children}</details>`;
  };

  const renderGrouped = (items, field, ordered = false) => {
    const grouped = new Map();
    for (const article of items) {
      const name = article[field];
      if (!grouped.has(name)) grouped.set(name, []);
      grouped.get(name).push(article);
    }
    const groups = [...grouped].map(([name, members]) => ({ ...rollup(name, members), members }));
    if (!ordered) groups.sort(sorted);
    return groups.map(({ name, members }) =>
      section(name, members, members.map(renderArticle).join(""), "daily-review-group")).join("");
  };

  const socks = priority.filter((row) => priorityRank(row) < THERMAL_SOCK_GROUPS.length);
  const shirts = priority.filter((row) => priorityRank(row) === THERMAL_SOCK_GROUPS.length);
  const shorts = priority.filter((row) => priorityRank(row) === THERMAL_SOCK_GROUPS.length + 1);
  const rows = section("Термоноски", socks, level === "article" ? socks.map(renderArticle).join("") :
    renderGrouped(socks, "group", true), "daily-review-category") +
    section("Майки EF", shirts, shirts.map(renderArticle).join(""), "daily-review-category") +
    section("Шорты", shorts, shorts.map(renderArticle).join(""), "daily-review-category");
  const otherRows = section("Остальное", other,
    level === "article" ? other.map(renderArticle).join("") : renderGrouped(other, level),
    "daily-review-other");

  const date = (day) => day.slice(8, 10) + "." + day.slice(5, 7);
  const adStatus = !ads ? " · Реклама загружается"
    : ads.error ? " · Реклама недоступна: " + esc(ads.error)
    : !adsReady ? " · Обновите статистику рекламы для выбранных дат" : "";

  return `<section class="filter-bar daily-review" id="dailyReview">
    <div class="daily-review-head"><span class="st">Разбор вчерашнего дня · ${date(data.yesterday)}</span>
      <span class="ctog">${Object.entries(LEVELS).map(([k, label]) => `<button type="button" class="${level === k ? "on" : ""}" aria-pressed="${level === k}" onclick="App.setDailyReviewLevel('${k}')">${label}</button>`).join("")}</span></div>
    <div class="daily-review-note">Вчера / база ${date(data.start)}–${date(data.end)} · заказы и расход в среднем за день · ДРР по суммам периода${adStatus}</div>
    <div class="sw"><div class="daily-review-grid">
      <div class="daily-review-row bands"><span></span><span class="orders">Заказы, шт.</span><span class="spend">Расход, ₽</span><span class="drr">ДРР</span><span class="stocks">Остатки сейчас, шт.</span></div>
      <div class="daily-review-row header"><span>Категория</span><span>Вчера</span><span>Среднее</span><span>Δ шт.</span><span>Δ %</span>
        <span>Вчера</span><span>Среднее</span><span>Δ %</span><span>Вчера</span><span>База</span><span>FBW</span><span>FBS</span><span>Примечание</span></div>
      <div class="daily-review-row total"><span>Всего</span>${valueCells(total, adsReady)}${noStock}</div>
      ${rows}${otherRows}${articles.length ? "" : '<div class="em">За выбранный период данных нет</div>'}</div></div>
    <div class="daily-review-note">ДРР по группе — расход к сумме всех заказов группы. В остатках выделены отсутствующие на FBW размеры из двух самых заказываемых за период.</div></section>`;
}

export function repaintDailyReview() {
  const node = document.getElementById("dailyReview");
  if (node && VM[1]) node.outerHTML = dailyReviewHTML(VM[1]);
}
