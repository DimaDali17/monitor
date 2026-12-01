import { VM, SS, FSS, FS, FSZ, OA, OAF, EXS, EXFS, FA, STF, STO } from "../state.js";
import { stockFbW } from "../vm.js";
import { LIM } from "../config.js";
import { esc, q, szCmp, normSz } from "../utils.js";
import { getStocksForArt, getStocksForSz, dedupRawTotal, rawPoolForSz } from "../api/sheets.js";
import { ozBase, cabWarehouses, whUsed, canonWh, FBS_LOW, FBS_LOW_DAYS, ruleFor, ruleText, whRequired, poolMates, FBS_RULES_SRC, sizeExcluded } from "../fbsRules.js";
const rulesFrom = () => (FBS_RULES_SRC.from === "sheet" ? `из таблицы «FBS правила», ${FBS_RULES_SRC.count} шт` : "встроенные (js/fbsRules.js)");

/* Из чего можно сделать FBS: СГП артикула + сырьё всего пула (у «спутника» пула
   в колонке сырья «—», но сырьё у него есть — лежит на главном артикуле). */
const srcForArt = (a) => getStocksForArt(a).sgp + dedupRawTotal(poolMates(a));
const srcForSz = (a, sz) => getStocksForSz(a, sz).sgp + rawPoolForSz(poolMates(a), sz);

/* ── Кнопка «Все размеры / Свернуть размеры» (как в дефиците) ── */
export function sizeBtn(id, open, onclick) {
  return `<button class="b" id="${id}" style="padding:3px 9px;font-size:10px" onclick="${onclick}" data-tip="Раскрыть все артикулы до размеров или свернуть обратно">${open ? "▲ Свернуть размеры" : "▼ Все размеры"}</button>`;
}
/* Артикулы с несколькими размерами — в «Остатки FBW + FBS» */
export function stocksSizeArts(n) {
  const vm = VM[n];
  if (!vm) return [];
  const bySz = {};
  for (const v of Object.values(vm.arts || {})) (bySz[v.art] ||= new Set()).add(v.sz);
  return Object.keys(bySz).filter((a) => bySz[a].size > 1);
}
export const stocksAllOpen = (n) => { const a = stocksSizeArts(n); return a.length > 0 && a.every((x) => OA[n].has(x)); };
/* …и в «Остатки по FBS» (там размеры есть только у артикулов с правилами, WB) */
export function fbsSizeArts(n) {
  if (!VM[n]) return [];
  return fbsRows(n).rows.filter((r) => r.sizes && r.sizes.length > 1).map((r) => r.art);
}
export const fbsAllOpen = (n) => { const a = fbsSizeArts(n); return a.length > 0 && a.every((x) => OAF[n].has(x)); };

/* Каркас секции. Тело таблицы рисуется отдельно — сортировка
   и раскрытие артикула перерисовывают только #stbl, а не весь экран. */
export function stocksHTML(n) {
  const vm = VM[n];
  if (!vm) return "";
  const count = Object.keys(vm.arts).length;
  const fbsWhCount = Object.keys(vm.fbsWh || {}).length;
  const whCount = (vm.stockWhList || []).length + fbsWhCount;
  const msk = vm.mskWhs.length
    ? `<span class="sm2" style="color:var(--sgp)">МСК: ${vm.mskWhs.join(", ")}</span>`
    : "";
  const fbsNote = fbsWhCount
    ? `<span class="sm2" style="color:#8B4513">FBS: ${fbsWhCount} скл.</span>`
    : "";

  return `<div class="sec">
    <div class="sh">
      <span class="st" data-tip="Сначала показываем сводный FBW и FBS. Распределение раскрывается по округам и складам. В итогах учитывается один уровень, без сложения округа со складами внутри него. СГП и сырьё сюда не входят.">Остатки FBW + FBS (без сырья и СГП)</span>
      <span style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
        <span class="sm2">${count} позиций · ${whCount} складов</span>${fbsNote}${msk}
        ${stocksSizeArts(n).length ? sizeBtn("szs" + n, stocksAllOpen(n), `App.togAllSizesS(${n})`) : ""}
        <button class="b" style="padding:3px 9px;font-size:10px" onclick="App.exportStocks(this,${n})" data-tip="Скачать полную таблицу остатков со всеми артикулами и размерами">⤓ Excel</button>
      </span>
    </div>
    ${stocksStructureHTML(n)}
    <div class="sw" id="stbl${n}">${stocksTbl(n)}</div>
  </div>`;
}

const stockFbwByDistrict = (v, district) => {
  const cells = Object.entries(v.stockCols || v.wh || {});
  const kinds = v.stockColKinds || {};
  const districts = cells.filter(([name]) => kinds[name] === "district" && name.replace(/ · СГТ$/, "") === district);
  if (districts.length) return districts.reduce((sum, [, qty]) => sum + qty, 0);
  return cells.reduce((sum, [name, qty]) => kinds[name] === "warehouse" && (v.stockColDistricts || {})[name] === district ? sum + qty : sum, 0);
};

/* Компактная иерархия: FBW РФ → округ → физический склад; FBS показывается отдельно. */
export function stocksStructureHTML(n) {
  const vm = VM[n];
  if (!vm) return "";
  const filter = STF[n];
  const opened = STO[n];
  const typeBtn = (key, label) => `<button class="${filter.type === key ? "on" : ""}" onclick="App.setStocksType(${n},'${key}')">${label}</button>`;
  const districts = vm.stockDistrictList || [];
  const regionBtn = (key, label) => `<button class="${filter.district === key ? "on" : ""}" onclick="App.setStocksDistrict(${n},'${q(key)}')">${label}</button>`;
  const controls = `<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:8px">
    <span class="ctog">${typeBtn("all", "Все")}${typeBtn("fbw", vm.isOz ? "FBO" : "FBW")}${typeBtn("fbs", "FBS")}</span>
    ${!vm.isOz && filter.type !== "fbs" && districts.length ? `<span class="ctog"><button class="${filter.district === "all" ? "on" : ""}" onclick="App.setStocksDistrict(${n},'all')">Все округа</button>${districts.map((d) => regionBtn(d.name, d.name)).join("")}</span>` : ""}
  </div>`;

  const fbwTotal = vm.stockStructure?.fbw || 0;
  const districtRows = districts.filter((d) => filter.district === "all" || d.name === filter.district);
  const visibleFbw = filter.district === "all" ? fbwTotal : (districtRows[0]?.total || 0);
  const fbs = filter.type === "fbw" ? [] : (vm.stockStructure?.fbs || []);
  const showWb = filter.type !== "fbs";
  const wbOpen = opened.wb || filter.district !== "all";
  const fbsTotal = fbs.reduce((sum, x) => sum + x.total, 0);
  const total = filter.type === "fbw" ? visibleFbw : filter.type === "fbs" ? fbsTotal : visibleFbw + fbsTotal;
  const fmtQty = (value) => Math.round(value).toLocaleString("ru-RU");
  const fmtShare = (value, base = total) => `${base > 0 ? (value / base * 100).toLocaleString("ru-RU", { maximumFractionDigits: 1, minimumFractionDigits: 0 }) : "0"}%`;
  const row = (label, value, depth, options = {}) => {
    const { click = "", open = false, color = "var(--ink)", tip = label, shareBase = total, totalRow = false } = options;
    const disclosure = click ? `<span style="display:inline-block;width:14px;color:var(--ink3)">${open ? "▼" : "▶"}</span>` : `<span style="display:inline-block;width:14px"></span>`;
    return `<tr${totalRow ? ' class="stock-structure-total"' : ""} ${click ? `onclick="${click}"` : ""} title="${esc(tip)}" style="${click ? "cursor:pointer;" : ""}${totalRow ? "font-weight:700;" : ""}">
      <td style="padding-left:${8 + depth * 14}px;color:${color};white-space:nowrap">${disclosure}${esc(label)}</td>
      <td style="text-align:right;color:${color};font-variant-numeric:tabular-nums;font-weight:600">${fmtQty(value)} шт.</td>
      <td style="text-align:right;color:var(--ink2);font-variant-numeric:tabular-nums">${fmtShare(value, shareBase)}</td>
    </tr>`;
  };

  let rows = row("Итого", total, 0, { totalRow: true, tip: "Общий остаток по выбранным фильтрам; сводные и вложенные строки ниже повторно не суммируются" });
  if (showWb) {
    const rootLabel = vm.isOz ? "Склад Ozon FBO" : filter.district === "all" ? "Склад WB РФ" : filter.district;
    rows += row(rootLabel, visibleFbw, 0, { click: filter.district === "all" ? `App.togStocksWb(${n})` : "", open: wbOpen, color: "#2F7D55", tip: `Сводный остаток FBW: ${fmtQty(visibleFbw)} шт.` });
    if (wbOpen && vm.isOz) {
      for (const warehouse of vm.stockWhList || []) {
        const total = Object.values(vm.arts || {}).reduce((sum, item) => sum + (item.stockCols?.[warehouse] || 0), 0);
        rows += row(warehouse, total, 1, { color: "#538B6A", tip: `${warehouse} · FBO` });
      }
    }
    if (wbOpen && !vm.isOz) for (const district of districtRows) {
      const dOpen = opened.districts.has(district.name) || filter.district === district.name;
      if (filter.district === "all") rows += row(district.name, district.total, 1, { click: `App.togStocksDistrict(${n},'${q(district.name)}')`, open: dOpen, color: "#538B6A", tip: `${district.name} · доля от общего итога` });
      if (dOpen || filter.district === district.name) for (const wh of district.warehouses) {
        rows += row(wh.warehouse, wh.total, filter.district === "all" ? 2 : 1, { color: "#538B6A", tip: `${wh.warehouse} (${district.name})` });
      }
    }
  }
  if (filter.type !== "fbw") {
    rows += row("Склады продавца · FBS", fbsTotal, 0, { click: `App.togStocksFbs(${n})`, open: opened.fbs, color: "#8B4513", tip: "Сводный остаток на складах FBS" });
    if (opened.fbs) for (const wh of fbs) rows += row(wh.name, wh.total, 1, { color: "#8B4513", tip: `FBS · ${wh.name}` });
  }
  return `<div class="filter-bar stock-structure" id="stsum${n}" style="width:fit-content;max-width:min(100%,640px);box-sizing:border-box;margin:8px 0 10px;padding:10px 12px">
    <div class="sh" style="margin-bottom:6px;flex-wrap:wrap;gap:6px"><span class="st">Структура остатков · ${Math.round(total).toLocaleString("ru-RU")} шт.</span></div>
    ${controls}<table class="st-structure-table" style="width:auto;max-width:100%;border-collapse:collapse;font-size:11px"><thead><tr><th style="text-align:left;padding:4px 8px;color:var(--ink3);font-size:9px">СКЛАД</th><th style="text-align:right;padding:4px 8px;color:var(--ink3);font-size:9px">ОСТАТОК</th><th style="text-align:right;padding:4px 8px;color:var(--ink3);font-size:9px">ДОЛЯ</th></tr></thead><tbody>${rows}</tbody></table>
    <div class="sm2" style="margin-top:5px">Доля указана от общего итога; вложенные строки входят в сумму родителя.</div>
  </div>`;
}

/* ❗ у «Итого», если FBW+FBS больше общего остатка из дефицита (FBW+СГП+Сырьё),
   т.е. FBS больше, чем СГП+Сырьё, — FBS на WB, вероятно, завышен (как ❗ в других таблицах) */
function totalOverMark(itogo, fbw, fbs, base) {
  return ` <span style="color:#B3261E;font-weight:700;cursor:help" data-tip="Итого FBW+FBS (${fbw} + ${fbs} = ${itogo}) больше общего остатка из дефицита FBW+СГП+Сырьё (${fbw} + ${base} = ${fbw + base}): FBS (${fbs}) больше, чем СГП+Сырьё (${base}) — возможно, остаток FBS на WB завышен">❗</span>`;
}

export function stocksTbl(n, { exportAll = false } = {}) {
  const vm = VM[n];
  if (!vm) return '<div class="em">Нет данных</div>';

  const { arts, whList } = vm;
  const stockWhList = vm.stockWhList || whList;
  const fbsCells = vm.fbsCells || {};
  const filter = STF[n];
  const fbwFor = stockFbW;
  /* В широкой таблице оставляем только физические склады. Округа и «Склад WB РФ»
     находятся выше в иерархической сводке и не дублируют строки/колонки. */
  const fbsWhList = Object.keys(vm.fbsWh || {}).sort((a, b) => (vm.fbsWh[b] || 0) - (vm.fbsWh[a] || 0) || a.localeCompare(b));
  const selectedDistrict = filter.district;
  const physicalWb = stockWhList.filter((name) => selectedDistrict === "all" || Object.values(arts).some((v) =>
    v.stockColKinds?.[name] === "warehouse" && v.stockColDistricts?.[name] === selectedDistrict));
  const visibleWb = filter.type === "fbs" ? [] : physicalWb;
  const visibleFbs = filter.type === "fbw" ? [] : fbsWhList;
  const whCols = [
    ...visibleWb.map((name) => ({ name, fbs: false, total: 0, district: "" })),
    ...visibleFbs.map((name) => ({ name, fbs: true, total: 0, district: "" })),
  ];
  for (const col of whCols) {
    col.total = col.fbs ? (vm.fbsWh[col.name] || 0)
      : Object.values(arts).reduce((sum, v) => sum + ((v.stockCols || v.wh)?.[col.name] || 0), 0);
    if (!col.fbs) col.district = vm.isOz ? "FBO" : Object.values(arts).map((v) => v.stockColDistricts?.[col.name]).find(Boolean) || "Округ не указан";
  }
  whCols.sort((a, b) => {
    if (a.fbs !== b.fbs) return a.fbs ? 1 : -1;
    return b.total - a.total || a.name.localeCompare(b.name);
  });

  const { c, d: dir } = SS[n];
  const fa = (FS[n] || "").trim().toLowerCase();
  const fz = (FSZ[n] || "").trim().toLowerCase();

  /* Группировка по артикулу */
  const byArt = {};
  for (const v of Object.values(arts)) {
    if (fa && !v.art.toLowerCase().includes(fa) && !(v.name || "").toLowerCase().includes(fa)) continue;
    if (fz && !v.sz.toLowerCase().includes(fz)) continue;
    const g = (byArt[v.art] ||= { name: v.name, total: 0, fbw: 0, fbs: 0, wh: {}, fbsWh: {}, sizes: [] });
    const fbw = selectedDistrict === "all" ? fbwFor(v) : stockFbwByDistrict(v, selectedDistrict);
    g.fbw += fbw;
    g.sizes.push(v);
    for (const [w, qy] of Object.entries(v.stockCols || v.wh)) g.wh[w] = (g.wh[w] || 0) + qy;
    /* FBS для этого артикул·размера */
    const fc = fbsCells[v.art + " · " + v.sz] || {};
    for (const [w, qy] of Object.entries(fc)) { g.fbsWh[w] = (g.fbsWh[w] || 0) + qy; g.fbs += qy; }
    g.total = (filter.type === "fbw" ? g.fbw : filter.type === "fbs" ? g.fbs : g.fbw + g.fbs);
  }

  const getSort = (o) => c === "total" ? o.total : c === "fbw" ? o.fbw : c === "fbs" ? o.fbs : (o.wh[c] ?? o.fbsWh[c] ?? 0);
  const keys = Object.keys(byArt).sort((a, b) =>
    c === "art" ? a.localeCompare(b) * dir : (getSort(byArt[a]) - getSort(byArt[b])) * dir);

  const arrow = (k) => (SS[n].c === k ? (SS[n].d < 0 ? " ↓" : " ↑") : " ↕");
  const cls = (k) => (SS[n].c === k ? " sa" : "");
  const qc = (v, lo) => (v === 0 ? "qx" : v < lo ? "ql" : "qo");

  const whHead = whCols.map(({ name: w, fbs, district }) =>
    fbs
      ? `<th class="${cls(w)}" data-sort style="background:#FBE9E7;color:#8B4513" onclick="App.sortS(${n},'${q(w)}')" data-tip="FBS-склад продавца: ${esc(w)}"><span style="font-size:8px">FBS·${esc(w)}</span>${arrow(w)}</th>`
      : `<th class="${cls(w)}" data-sort style="background:var(--bg2);color:var(--ink2)" onclick="App.sortS(${n},'${q(w)}')" data-tip="FBW-склад ${esc(w)} · ${esc(district)}"><span style="font-size:8px">${esc(w)} <span style="color:var(--ink3)">(${esc(district)})</span></span>${arrow(w)}</th>`
  ).join("");

  const shown = exportAll || EXS[n] ? keys : keys.slice(0, LIM);
  let rows = "";

  for (const a of shown) {
    const g = byArt[a];
    const open = exportAll || OA[n].has(a);
    const hasSizes = g.sizes.length > 1;
    const tog = hasSizes ? `<span class="tog">${open ? "▼" : "▶"}</span>` : '<span class="tog"> </span>';

    const cells = whCols.map(({ name: w, fbs }) => {
      const qy = fbs ? (g.fbsWh[w] || 0) : (g.wh[w] || 0);
      return fbs
        ? `<td class="${qy === 0 ? "qx" : ""}" style="text-align:center;color:#8B4513">${qy || "—"}</td>`
        : `<td class="${qc(qy, 10)}" style="text-align:center">${qy || "—"}</td>`;
    }).join("");

    /* сверка с дефицитом — только для WB и без фильтра по размеру (иначе суммы неполные) */
    let mark = "";
    if (!vm.isOz && !fz && selectedDistrict === "all" && filter.type === "all" && g.fbs > 0) {
      const base = srcForArt(a);
      if (g.fbs > base) mark = totalOverMark(g.fbw + g.fbs, g.fbw, g.fbs, base);
    }

    rows += `<tr class="ar-row"${hasSizes ? ` onclick="App.togArt(${n},'${q(a)}')"` : ""}>
      <td style="white-space:nowrap">${tog}<span class="art">${esc(a)}</span><span style="font-size:10px;color:var(--ink3);margin-left:6px">${esc(g.name.slice(0, 22))}</span></td>
      <td class="tc ${qc(g.total, 10)}"${mark ? ' style="color:#B3261E"' : ""}>${g.total}${mark}</td>${filter.type === "all" ? `<td class="${qc(g.fbw, 10)}" style="text-align:center;color:#2F7D55">${g.fbw || "—"}</td><td class="${qc(g.fbs, 10)}" style="text-align:center;color:#8B4513">${g.fbs || "—"}</td>` : ""}${cells}
    </tr>`;

    if (open) {
      for (const sv of [...g.sizes].sort((x, y) => szCmp(x.sz, y.sz))) {
        const fc = fbsCells[a + " · " + sv.sz] || {};
        const szFbs = Object.values(fc).reduce((s, x) => s + x, 0);
        const szFbw = selectedDistrict === "all" ? fbwFor(sv) : stockFbwByDistrict(sv, selectedDistrict);
        const sc = whCols.map(({ name: w, fbs }) => {
          const qy = fbs ? (fc[w] || 0) : ((sv.stockCols || sv.wh)[w] || 0);
          return fbs
            ? `<td class="${qy === 0 ? "qx" : ""}" style="text-align:center;font-size:11px;color:#8B4513">${qy || "—"}</td>`
            : `<td class="${qy === 0 ? "qx" : qy < 10 ? "ql" : ""}" style="text-align:center;font-size:11px">${qy || "—"}</td>`;
        }).join("");
        let markSz = "";
        if (!vm.isOz && szFbs > 0 && filter.type === "all" && selectedDistrict === "all") {
          const base = srcForSz(a, sv.sz);
          if (szFbs > base) markSz = totalOverMark(szFbw + szFbs, szFbw, szFbs, base);
        }
        const szTotal = filter.type === "fbw" ? szFbw : filter.type === "fbs" ? szFbs : szFbw + szFbs;
        rows += `<tr class="sz-row">
          <td style="padding-left:28px">${esc(sv.sz)}</td>
          <td class="${qc(szTotal, 10)}" style="text-align:center;font-weight:600${markSz ? ";color:#B3261E" : ""}">${szTotal}${markSz}</td>${filter.type === "all" ? `<td class="${qc(szFbw, 10)}" style="text-align:center;color:#2F7D55">${szFbw || "—"}</td><td class="${qc(szFbs, 10)}" style="text-align:center;color:#8B4513">${szFbs || "—"}</td>` : ""}${sc}
        </tr>`;
      }
    }
  }

  const span = whCols.length + (filter.type === "all" ? 4 : 2);
  const more = keys.length > LIM
    ? `<tr class="er"><td class="stick" colspan="${span}"><button class="eb" onclick="App.togExS(${n})">${EXS[n] ? "▲ Свернуть" : "▼ Все " + keys.length}</button></td></tr>`
    : "";

  return `<table>
    <thead><tr>
      <th class="${cls('art')}" data-sort style="text-align:left" onclick="App.sortS(${n},'art')">Артикул${arrow('art')}</th>
      <th class="${cls("total")}" data-sort style="background:var(--bg3)" onclick="App.sortS(${n},'total')">Итого${filter.type === "fbw" ? " FBW" : filter.type === "fbs" ? " FBS" : ""}${arrow("total")}</th>
      ${filter.type === "all" ? `<th class="${cls("fbw")}" data-sort style="background:#E8F4EE;color:#2F7D55" onclick="App.sortS(${n},'fbw')" data-tip="Сводный остаток WB РФ (FBW), без повторного сложения округов и складов">${vm.isOz ? "FBO" : "Склад WB РФ"}${arrow("fbw")}</th><th class="${cls("fbs")}" data-sort style="background:#FBE9E7;color:#8B4513" onclick="App.sortS(${n},'fbs')" data-tip="Сумма по складам продавца FBS">FBS${arrow("fbs")}</th>` : ""}
      ${whHead}
    </tr></thead>
    <tbody>${rows || '<tr><td class="em" colspan="99">Ничего не найдено</td></tr>'}${more}</tbody>
  </table>`;
}

/* ══════════ Остатки по FBS (отдельный блок) ══════════
   Артикул · Сырьё+СГП · FBS общий · FBS по складам (колонки).
   Каркас + тело: сортировка перерисовывает только #fbstbl, как и в остальных таблицах. */
/* ── «Остатки по FBS» + правила наличия на складах (js/fbsRules.js) ── */
export function fbsRows(n) {
  const vm = VM[n];
  const fbsMap = vm.fbs || {};
  const fbsCells = vm.fbsCells || {};
  /* Колонки: всегда наши 5 FBS-складов (по правилам «все склады» — это они), плюс
     склады кабинета, которые не удалось сопоставить, — справа. */
  const fixed = cabWarehouses(n).map((w) => w.name);
  /* «FBS» — условный склад, когда маркетплейс не дал разбивку (Ozon): отдельной колонкой
     не показываем — это дубль «FBS общий». */
  const noBreakdown = Object.keys(vm.fbsWh || {}).some((w) => w === "FBS");
  const extraWh = [...new Set(Object.keys(vm.fbsWh || {}).map(canonWh))].filter((w) => !fixed.includes(w) && w !== "FBS").sort();
  /* Ozon: FBS одной общей цифрой — колонок складов нет, правила проверяем по общему остатку */
  const whList = vm.isOz ? [] : [...fixed, ...extraWh];
  const whInCab = new Set(Object.keys(vm.fbsWh || {}).map(canonWh));

  /* У Ozon артикул бывает с размером («…_XL») — сводим к базовому, как у WB */
  const artOf = (k) => { const a = k.split(" · ")[0]; return vm.isOz ? ozBase(a) : a; };
  const byArt = {};
  const add = (art) => (byArt[(art || "").toLowerCase()] ||= { art, fbs: 0, wh: {} });
  for (const [k, v] of Object.entries(fbsMap)) { const g = add(artOf(k)); g.fbs += v; }
  for (const [k, wm] of Object.entries(fbsCells)) { const g = add(artOf(k)); for (const [w0, qy] of Object.entries(wm)) { const w = canonWh(w0); g.wh[w] = (g.wh[w] || 0) + qy; } }

  /* Артикулы с правилом, у которых FBS нет совсем, — тоже показываем (это и есть тревога).
     Только те, что есть в кабинете (с учётом фильтров). */
  {
    const present = new Set();
    if (vm.isOz) {
      for (const r of vm.stocks || []) present.add(ozBase(r.item_code || r.offer_id));
      for (const o of vm.allOrders || []) for (const p of o.products || []) present.add(ozBase(p.offer_id));
    } else {
      for (const r of vm.stocks || []) present.add(r.supplierArticle);
      for (const o of vm.allOrders || []) present.add(o.supplierArticle);
    }
    for (const art of present) if (art && ruleFor(art, n) && !byArt[art.toLowerCase()]) add(art);
  }

  /* Темп FBS-заказов по складу: заказы 7 дней (с учётом фильтров), у которых известен
     склад продавца (сопоставлено по сборочным заданиям). Шт/день. */
  const rate = {};
  let hasWhData = false;
  const rateTot = {};   /* Ozon: FBS-заказов в день по товару (все склады вместе) */
  if (vm.isOz) for (const o of vm.orders7 || []) {
    if (!o._fbs) continue;
    for (const p of o.products || []) { const k = ozBase(p.offer_id).toLowerCase(); rateTot[k] = (rateTot[k] || 0) + (p.quantity || 1) / 7; }
  }
  for (const o of vm.orders7 || []) {
    if (!o.fbsWarehouse) continue;
    hasWhData = true;
    const w = canonWh(o.fbsWarehouse);
    const lines = vm.isOz ? (o.products || []).map((p) => [ozBase(p.offer_id), p.quantity || 1]) : [[o.supplierArticle, o.quantity || 1]];
    for (const [a, qn] of lines) {
      const k = (a || "").toLowerCase();
      (rate[k] ||= {})[w] = ((rate[k] || {})[w] || 0) + qn / 7;
    }
  }
  const daysAt = (art, w, qy) => {
    const r = (rate[art.toLowerCase()] || {})[w] || 0;
    return r > 0 ? qy / r : Infinity;
  };
  const isLow = (art, w, qy) => qy > 0 && (hasWhData ? daysAt(art, w, qy) <= FBS_LOW_DAYS : qy <= FBS_LOW);

  /* Темп по размеру и складу (WB): «артикул|размер» → склад → шт/день */
  const rateSz = {};
  if (!vm.isOz) for (const o of vm.orders7 || []) {
    if (!o.fbsWarehouse) continue;
    const k = (o.supplierArticle || "").toLowerCase() + "|" + normSz(o.techSize || "");
    const w = canonWh(o.fbsWarehouse);
    (rateSz[k] ||= {})[w] = ((rateSz[k] || {})[w] || 0) + (o.quantity || 1) / 7;
  }
  const rateOf = (art, sz, w) => sz == null ? ((rate[art.toLowerCase()] || {})[w] || 0) : ((rateSz[art.toLowerCase() + "|" + normSz(sz)] || {})[w] || 0);
  const isLowU = (art, sz, w, qy) => {
    if (!(qy > 0)) return false;
    if (!hasWhData) return qy <= FBS_LOW;
    const r = rateOf(art, sz, w);
    return r > 0 && qy / r <= FBS_LOW_DAYS;
  };

  /* Оценка одной «единицы» — артикула целиком или одного размера */
  const evalUnit = (art, sz, rule, wh, fbsQty) => {
    let empty = [], low = [], extra = [], st = "none";
    if (rule && rule.rule === "none") {
      extra = vm.isOz ? (fbsQty > 0 ? ["всего"] : []) : whList.filter((w) => wh[w] > 0);
      st = extra.length ? "amber" : "ok";
    } else if (rule && vm.isOz) {
      /* Ozon — по общему FBS: 0 → пусто; хватит на ≤2 дн. по FBS-заказам → мало */
      const r = rateTot[art.toLowerCase()] || 0;
      st = !(fbsQty > 0) ? "red" : (r > 0 && fbsQty / r <= FBS_LOW_DAYS) ? "amber" : "ok";
      if (st === "amber") low = ["всего"];
    } else if (rule && noBreakdown) {
      st = fbsQty > 0 ? "nobd" : "red";
    } else if (rule) {
      const req = whList.filter((w) => whRequired(rule.rule, w, n));
      empty = req.filter((w) => !(wh[w] > 0));
      low = req.filter((w) => isLowU(art, sz, w, wh[w] || 0));
      st = !req.length || empty.length ? "red" : low.length ? "amber" : "ok";
    }
    return { empty, low, extra, st };
  };

  /* Размеры артикула (WB): из остатков FBW и из FBS. «—»/«0» — безразмерный товар. */
  const sizesOf = {};
  if (!vm.isOz) {
    const addSz = (art, sz) => { if (!art || !sz || sz === "—" || sz === "0") return; (sizesOf[art.toLowerCase()] ||= new Set()).add(sz); };
    for (const r of vm.stocks || []) addSz(r.supplierArticle, r.techSize);
    for (const k of Object.keys(fbsCells)) { const [a, z] = k.split(" · "); addSz(a, z); }
  }

  /* Потребность по размеру: заказы за 7 дней (любой канал). Размер без заказов —
     выведен или не продаётся — правилом не проверяем. Размеры сравниваем точно
     («42-44» и «42 44» — разные размеры), без учёта регистра. */
  const szKey = (a, z) => String(a || "").toLowerCase() + "|" + String(z || "").trim().toLowerCase();
  const demand = {};
  if (!vm.isOz) for (const o of vm.orders7 || []) {
    const k = szKey(o.supplierArticle, o.techSize);
    demand[k] = (demand[k] || 0) + (o.quantity || 1);
  }

  const RANK = { red: 0, amber: 1, nobd: 2, ok: 3, nodem: 4, none: 5 };
  const rows = Object.values(byArt).map((g) => {
    const base = srcForArt(g.art);   /* у Ozon g.art уже базовый — те же СГП/сырьё, что у WB */
    const rule = ruleFor(g.art, n);
    /* WB с размерами — правило проверяем по каждому размеру; строка артикула = худший размер */
    const szSet = sizesOf[g.art.toLowerCase()];
    let sizes = null;
    if (rule && szSet && szSet.size > 1) {
      sizes = [...szSet].sort(szCmp).map((sz) => {
        /* размер у FBS-ключа может быть записан иначе (регистр) — ищем без учёта регистра */
        const wh = {};
        let fq = 0;
        for (const [k, wm] of Object.entries(fbsCells)) {
          const [a, z] = k.split(" · ");
          if (szKey(a, z) !== szKey(g.art, sz)) continue;
          for (const [w0, qy] of Object.entries(wm)) { const w = canonWh(w0); wh[w] = (wh[w] || 0) + qy; fq += qy; }
        }
        const dem = demand[szKey(g.art, sz)] || 0;
        let ev;
        if (sizeExcluded(rule, g.art, sz)) {
          ev = { st: "nodem", skip: true, empty: [], low: [], extra: [] };   /* размер в «Кроме» правила — не проверяем */
        } else if (rule.rule !== "none" && !dem) {
          ev = { st: "nodem", empty: [], low: [], extra: [] };       /* нет заказов за 7 дней — не проверяем */
        } else {
          ev = evalUnit(g.art, sz, rule, wh, fq);
          /* нехватка отдельного размера — жёлтым, не красным */
          if (ev.st === "red" && rule.rule !== "none") ev.st = "amber";
        }
        return { sz, wh, fbs: fq, dem, base: srcForSz(g.art, sz), ...ev, rank: RANK[ev.st] };
      });
    }
    let ev;
    if (sizes) {
      const worst = Math.min(...sizes.map((x) => x.rank));
      let st = Object.keys(RANK).find((k) => RANK[k] === worst);
      if (st === "nodem") st = "ok";   /* ни у одного размера нет спроса — тревоги нет */
      ev = { st, empty: [], low: [], extra: [],
        badSizes: sizes.filter((x) => x.st === "red" || x.st === "amber") };
    } else {
      ev = evalUnit(g.art, null, rule, g.wh, g.fbs);
    }
    return { art: g.art, base, fbs: g.fbs, wh: g.wh, rule, sizes, ...ev, rank: RANK[ev.st] };
  });
  return { rows, whList, whInCab, isLow, isLowU, rateOf, daysAt, rate, rateTot, hasWhData, noBreakdown };
}

export function fbsStocksHTML(n) {
  const vm = VM[n];
  if (!vm) return "";
  const { rows, whList, hasWhData } = fbsRows(n);
  if (!rows.length) return "";          /* нет FBS-данных и правил — блок не показываем */

  const red = rows.filter((r) => r.st === "red").length, amber = rows.filter((r) => r.st === "amber").length;
  const okN = rows.filter((r) => r.st === "ok").length;
  const summary = (red || amber || okN)
    ? `<span class="sm2" data-tip="По правилам наличия на FBS-складах (${rulesFrom()}): пусто или мало (${hasWhData ? "хватит на ≤" + FBS_LOW_DAYS + " дн. по FBS-заказам этого склада за 7 дней" : "≤" + FBS_LOW + " шт — нет данных о складах заказов"}) на обязательном складе">Правила:
         ${red ? `<b style="color:#B3261E">🔴 ${red}</b>` : ""} ${amber ? `<b style="color:#8A5A00">🟠 ${amber}</b>` : ""} ${okN ? `<span style="color:#2F7D55">✅ ${okN}</span>` : ""}</span>`
    : "";
  /* что не так с таблицей правил — видно сразу, а не молча */
  const rulesWarn = [...FBS_RULES_SRC.bad, ...(FBS_RULES_SRC.error && FBS_RULES_SRC.from !== "sheet" ? [FBS_RULES_SRC.error] : [])];
  const rulesNote = rulesWarn.length ? `<div style="font-size:11px;color:#8A5A00;margin:4px 0">⚠︎ Таблица «FBS правила»: ${esc(rulesWarn.join("; "))}</div>` : "";

  return `<div class="sec">
    <div class="sh">
      <span class="st">Остатки по FBS</span>
      <span style="display:flex;align-items:center;gap:8px">
        ${summary}
        <span class="sm2">${rows.length} позиций · ${whList.length} складов</span>
        ${rows.some((r) => r.sizes && r.sizes.length > 1) ? sizeBtn("szf" + n, fbsAllOpen(n), `App.togAllSizesF(${n})`) : ""}
        <button class="b" style="padding:3px 9px;font-size:10px" onclick="App.exportXlsx(this,'FBS','fbs')" data-tip="Скачать в Excel — как на экране">⤓ Excel</button>
      </span>
    </div>
    ${rulesNote}
    <div class="sw" id="fbstbl${n}">${fbsStocksTbl(n)}</div>
  </div>`;
}

export function fbsStocksTbl(n) {
  const vm = VM[n];
  if (!vm) return '<div class="em">Нет данных</div>';
  const { rows, whList, whInCab, isLowU, rateOf, rateTot, hasWhData, noBreakdown } = fbsRows(n);
  const lowTxt = hasWhData ? `хватит на ≤${FBS_LOW_DAYS} дн.` : `≤${FBS_LOW} шт`;
  const daysTip = (art, w, qy, sz = null) => {
    const r = rateOf(art, sz, w);
    if (!hasWhData) return "";
    return r > 0 ? `${w}: ${qy} шт, FBS-заказов ~${(Math.round(r * 10) / 10).toLocaleString("ru")}/день → хватит на ~${Math.round(qy / r * 10) / 10} дн.`
                 : `${w}: ${qy} шт, FBS-заказов с этого склада за 7 дней не было`;
  };

  /* Сортировка: статус (сначала проблемы), артикул, Сырьё+СГП, FBS общий, любой склад. */
  const { c, d: dir } = FSS[n];
  const keyOf = (r) => (c === "st" ? r.rank : c === "base" ? r.base : c === "fbs" ? r.fbs : (r.wh[c] || 0));
  rows.sort((a, b) => {
    if (c === "art") return a.art.localeCompare(b.art) * dir;
    const d = (keyOf(a) - keyOf(b)) * dir;
    return d || a.art.localeCompare(b.art);
  });

  const arrow = (k) => (FSS[n].c === k ? (FSS[n].d < 0 ? " ↓" : " ↑") : " ↕");
  const cls = (k) => (FSS[n].c === k ? " sa" : "");

  const whHead = whList.map((w) =>
    `<th class="${cls(w)}" data-sort style="text-align:center;background:#FBE9E7;color:#8B4513${whInCab.has(w) || noBreakdown ? "" : ";opacity:.6"}" onclick="App.sortFS(${n},'${q(w)}')" data-tip="${esc(whInCab.has(w) ? "FBS-склад продавца: " + w : "Склада «" + w + "» в этом кабинете нет — по правилу «все склады» он считается пустым")}">` +
    `<span style="font-size:9px">${esc(w)}${whInCab.has(w) || noBreakdown ? "" : " ⚠"}</span>${arrow(w)}</th>`).join("");

  const RED = "background:#F7DDD9;color:#B3261E;font-weight:700", AMB = "background:#FBEBCF;color:#8A5A00;font-weight:700";
  const chip = (style, txt) => `<span style="${style};padding:1px 8px;border-radius:10px;font-size:11px">${txt}</span>`;
  const statusCell = (r) => {
    if (!r.rule) return `<td style="text-align:center;color:var(--ink3)">—</td>`;
    if (r.sizes && r.rule.rule !== "none") {
      /* правило по размерам: сколько размеров с проблемой, подсказка — какие и где */
      const bad = r.sizes.filter((x) => x.st === "amber" || x.st === "red");
      if (!bad.length) return `<td style="text-align:center">${chip("background:#E1EFE4;color:#2F7D55;font-weight:700", "✅")}</td>`;
      const lines = bad.map((x) => `${x.sz}: ${[x.empty.length ? "нет — " + x.empty.join(", ") : "", x.low.length ? "мало — " + x.low.join(", ") : ""].filter(Boolean).join("; ")}`);
      const parts = chip(AMB, `🟠 ${bad.length} разм.`);
      return `<td style="text-align:center;white-space:nowrap" data-tip="${esc(lines.join("; "))}">${parts}${!(r.base > 0) ? `<div style="font-size:9px;color:#B3261E">нечем пополнить</div>` : ""}</td>`;
    }
    if (r.rule.rule === "none") {
      return r.st === "amber"
        ? `<td style="text-align:center;white-space:nowrap" data-tip="${esc("По правилу на FBS должно быть 0 (всё на FBO), а есть: " + (vm.isOz ? r.fbs + " шт" : r.extra.map((w) => w + " " + r.wh[w]).join(", ")))}"><span style="${AMB};padding:1px 8px;border-radius:10px;font-size:11px">🟠 есть на FBS</span></td>`
        : `<td style="text-align:center" data-tip="По правилу на FBS ничего нет — всё на FBO"><span style="background:#E1EFE4;color:#2F7D55;font-weight:700;padding:1px 8px;border-radius:10px;font-size:11px">✅ FBO</span></td>`;
    }
    if (r.st === "nobd") return `<td style="text-align:center;white-space:nowrap" data-tip="Маркетплейс не отдал FBS по складам — правило по складам проверить нельзя, всего на FBS ${r.fbs} шт"><span style="background:var(--bg2);color:var(--ink2);font-weight:700;padding:1px 8px;border-radius:10px;font-size:11px">без разбивки</span></td>`;
    const noSrc = r.sz == null && (r.st === "red" || r.st === "amber") && !(r.base > 0);   /* только у артикула, не у размера */
    const srcNote = noSrc ? `<div style="font-size:9px;color:#B3261E">нечем пополнить</div>` : "";
    if (vm.isOz && (r.st === "red" || r.st === "amber")) {
      const rt = rateTot[r.art.toLowerCase()] || 0;
      const tip = r.st === "red" ? "На FBS Ozon 0 шт" : `На FBS ${r.fbs} шт, FBS-заказов ~${(Math.round(rt * 10) / 10).toLocaleString("ru")}/день → хватит на ~${Math.round(r.fbs / rt * 10) / 10} дн.`;
      const chip = r.st === "red" ? `<span style="${RED};padding:1px 8px;border-radius:10px;font-size:11px">🔴 пусто</span>` : `<span style="${AMB};padding:1px 8px;border-radius:10px;font-size:11px">🟠 мало</span>`;
      return `<td style="text-align:center;white-space:nowrap" data-tip="${esc(tip)}">${chip}${noSrc ? `<div style="font-size:9px;color:#B3261E">нечем пополнить</div>` : ""}</td>`;
    }
    if (r.st === "nodem") return r.skip
      ? `<td style="text-align:center" data-tip="Размер указан в колонке «Кроме» правила — не проверяем, бот о нём не пишет"><span style="color:var(--ink3);font-size:10px">исключён правилом</span></td>`
      : `<td style="text-align:center" data-tip="Заказов этого размера за 7 дней не было — правило к нему не применяется"><span style="color:var(--ink3);font-size:10px">нет спроса</span></td>`;
    if (r.sz != null && r.st === "amber" && r.empty.length) {
      return `<td style="text-align:center;white-space:nowrap" data-tip="${esc("Нет на складах: " + r.empty.join(", ") + (r.low.length ? "; мало: " + r.low.join(", ") : ""))}">${chip(AMB, "🟠 нет " + r.empty.length)}</td>`;
    }
    if (r.st === "red") {
      const tip = r.empty.length ? "Пусто на обязательных складах: " + r.empty.join(", ") : "Нет обязательного склада среди FBS-складов";
      return `<td style="text-align:center;white-space:nowrap" data-tip="${esc(tip)}"><span style="${RED};padding:1px 8px;border-radius:10px;font-size:11px">🔴 пусто ${r.empty.length || ""}</span>${srcNote}</td>`;
    }
    if (r.st === "amber") return `<td style="text-align:center;white-space:nowrap" data-tip="${esc("Мало (" + lowTxt + "): " + r.low.map((w) => hasWhData ? daysTip(r.art, w, r.wh[w], r.sz ?? null) : w + " " + r.wh[w]).join("; "))}"><span style="${AMB};padding:1px 8px;border-radius:10px;font-size:11px">🟠 мало</span>${srcNote}</td>`;
    return `<td style="text-align:center"><span style="background:#E1EFE4;color:#2F7D55;font-weight:700;padding:1px 8px;border-radius:10px;font-size:11px">✅</span></td>`;
  };

  /* Свёрнуто до LIM строк, ниже — кнопка «Все N / Свернуть» (как в «Остатки по складам»). */
  const shown = EXFS[n] ? rows : rows.slice(0, LIM);
  /* Ячейки складов для «единицы» (артикул без размеров или один размер) */
  const unitCell = (u, art, sz, w) => {
    const qy = u.wh[w] || 0;
    if (!u.rule) return `<td style="text-align:center;font-size:11px;color:#8B4513">${qy || "—"}</td>`;
    if (noBreakdown) return `<td style="text-align:center;font-size:11px;color:var(--ink3)" data-tip="Нет разбивки по складам">—</td>`;
    if (u.rule.rule === "none") {
      return qy > 0
        ? `<td style="text-align:center;font-size:11px;${AMB}" data-tip="По правилу здесь должно быть 0">${qy}</td>`
        : `<td style="text-align:center;font-size:11px;color:var(--ink3)">·</td>`;
    }
    if (!whRequired(u.rule.rule, w, n)) return `<td style="text-align:center;font-size:11px;color:var(--ink3)" data-tip="${whUsed(n, w) ? `По правилу «${esc(ruleText(u.rule.rule))}» этот склад не обязателен` : "Кабинет на этом складе не работает"}">${qy || "·"}</td>`;
    if (u.st === "nodem") return `<td style="text-align:center;font-size:11px;color:var(--ink3)">${qy || "·"}</td>`;
    const style = qy === 0 ? (sz != null ? AMB : RED) : isLowU(art, sz, w, qy) ? AMB : "color:#8B4513";
    const tip = qy > 0 ? daysTip(art, w, qy, sz) : "";
    return `<td style="text-align:center;font-size:11px;${style}"${tip ? ` data-tip="${esc(tip)}"` : ""}>${qy || "0"}</td>`;
  };

  /* Строка артикула с размерами: сумма по складу, цвет — худший размер на этом складе */
  const artCell = (r, w) => {
    if (r.rule.rule === "none" || !whRequired(r.rule.rule, w, n)) return unitCell(r, r.art, null, w);
    const qy = r.wh[w] || 0;
    const act = r.sizes.filter((x) => x.st !== "nodem");   /* размеры со спросом */
    const emptySz = act.filter((x) => !(x.wh[w] > 0)).map((x) => x.sz);
    const lowSz = act.filter((x) => isLowU(r.art, x.sz, w, x.wh[w] || 0)).map((x) => x.sz);
    const style = emptySz.length || lowSz.length ? AMB : "color:#8B4513";
    const tip = emptySz.length ? `${w}: нет размеров ${emptySz.join(", ")}` : lowSz.length ? `${w}: мало — ${lowSz.join(", ")}` : "";
    return `<td style="text-align:center;font-size:11px;${style}"${tip ? ` data-tip="${esc(tip)}"` : ""}>${qy}</td>`;
  };

  const rowHTML = (r, isSz, open) => {
    const over = !isSz && (!vm.isOz || r.base > 0) && r.fbs > r.base;   /* у Ozon — только если справочник нашёл СГП/сырьё */
    const hasSz = !isSz && !!r.sizes && r.sizes.length > 1;
    const tog = hasSz ? `<span class="tog">${open ? "▼" : "▶"}</span>` : '<span class="tog"> </span>';
    const name = isSz
      ? `<td style="padding-left:28px;font-weight:600">${esc(r.sz)}</td>`
      : `<td style="white-space:nowrap">${tog}<span class="art">${esc(r.art)}</span></td>`;
    const cells = whList.map((w) => (hasSz ? artCell(r, w) : unitCell(r, r.art, isSz ? r.sz : null, w))).join("");
    const baseRed = !isSz && !(r.base > 0) && r.rule && r.rule.rule !== "none" && r.st !== "ok";
    return `<tr class="${isSz ? "sz-row" : hasSz ? "ar-row" : ""}"${hasSz ? ` onclick="App.togArtF(${n},'${q(r.art)}')"` : ""}>
      ${name}
      <td style="text-align:center;font-size:10px;color:var(--ink2);white-space:nowrap">${isSz ? "" : r.rule ? `<span data-tip="${esc(r.rule.name)}">${esc(ruleText(r.rule.rule))}</span>` : "—"}</td>
      ${statusCell(r)}
      <td style="text-align:center;${isSz ? "font-size:11px;" : ""}${baseRed ? "color:#B3261E;font-weight:700" : ""}">${r.base || "—"}</td>
      <td class="${isSz ? "" : "tc"}" style="text-align:center;font-weight:700;${isSz ? "font-size:11px;" : ""}${over ? "color:#B3261E" : ""}">${r.fbs || "0"}${over ? ` <span style="cursor:help" data-tip="FBS (${r.fbs}) больше, чем Сырьё+СГП (${r.base}) — возможно завышен">❗</span>` : ""}</td>
      ${cells}
    </tr>`;
  };

  const body = shown.map((r) => {
    const open = OAF[n].has(r.art);
    let h = rowHTML(r, false, open);
    if (open && r.sizes) for (const z of r.sizes) h += rowHTML({ ...z, art: r.art, rule: r.rule }, true, false);
    return h;
  }).join("");

  const span = whList.length + 5;
  const more = rows.length > LIM
    ? `<tr class="er"><td class="stick" colspan="${span}"><button class="eb" onclick="App.togExFS(${n})">${EXFS[n] ? "▲ Свернуть" : "▼ Все " + rows.length}</button></td></tr>`
    : "";

  return `<table>
    <thead><tr>
      <th class="${cls('art')}" data-sort style="text-align:left" onclick="App.sortFS(${n},'art')">Артикул${arrow('art')}</th>
      <th style="text-align:center" data-tip="Где товар должен быть на FBS. Правила — ${rulesFrom()}">Правило</th>
      <th class="${cls('st')}" data-sort style="text-align:center" onclick="App.sortFS(${n},'st')" data-tip="🔴 пусто на обязательном складе · 🟠 мало (${lowTxt}) · ✅ правило выполняется. Клик — сортировка, проблемы сверху">Статус${arrow('st')}</th>
      <th class="${cls('base')}" data-sort style="text-align:center" onclick="App.sortFS(${n},'base')" data-tip="Из чего пополнить: СГП + сырьё (в наборах, всего пула)">Сырьё+СГП${arrow('base')}</th>
      <th class="${cls('fbs')}" data-sort style="text-align:center" onclick="App.sortFS(${n},'fbs')" data-tip="Остаток FBS по всем вашим складам">FBS общий${arrow('fbs')}</th>
      ${whHead}
    </tr></thead>
    <tbody>${body || '<tr><td class="em" colspan="99">Нет FBS-остатков</td></tr>'}${more}</tbody>
  </table>`;
}
