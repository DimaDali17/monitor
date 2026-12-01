import { D, VM, FA, FP, FG } from "./state.js";
import { MSK_RE } from "./config.js";
import { wbQty } from "./utils.js";
import { artGroup } from "./api/sheets.js";

/* ══════════════════════════════════════════════════════════
   Вьюмодель кабинета: фильтры применены, агрегаты посчитаны.
   Строится один раз на рендер. Все таблицы читают VM[n],
   и никто больше не подменяет D[n] на лету.
   ══════════════════════════════════════════════════════════ */

export function buildVM(n) {
  const d = D[n];
  if (!d) { VM[n] = null; return null; }

  const src = hasFilters(n) ? applyFilters(n, d) : d;
  const { arts, whList, stockWhList, mskWhs } = aggregateStocks(src);

  VM[n] = {
    ...src,
    arts,          /* "арт · размер" → {art, sz, name, total, wh:{склад→шт}} */
    whList,        /* склады, отсортированы по суммарному остатку */
    stockWhList,   /* колонки FBW в таблице: округа + справочные итоги */
    mskWhs,        /* московские склады */
    orderMap: buildOrderMap(src),  /* "арт · размер" → заказов за 7 дней */
  };
  return VM[n];
}

export const hasFilters = (n) => FA[n].length > 0 || FP[n].length > 0 || FG[n].length > 0;

function applyFilters(n, d) {
  const arts = FA[n], subs = FP[n], groups = FG[n], isOz = d.isOz;
  const baseOz = (oid) => { const x = oid || ""; const i = x.lastIndexOf("_"); return i > 0 ? x.slice(0, i) : x; };
  const grpOf = (a) => { const g = artGroup(a); return g ? (g.kratko || "") : ""; };

  /* артикулы сравниваем без учёта регистра и пробелов (WB местами пишет black / Black) */
  const nA = (x) => String(x || "").trim().toLowerCase();
  const artsL = arts.map(nA);
  const hasArt = (x) => artsL.includes(nA(x));

  const orderOk = (o) => {
    const artOk = !arts.length || (isOz
      ? (o.products || []).some((p) => hasArt(p.offer_id))
      : hasArt(o.supplierArticle));
    const subOk = !subs.length || (isOz
      ? (o.products || []).some((p) => subs.some((s) => (p.name || "").startsWith(s)))
      : subs.includes(o.subject || o.category || ""));
    const grpOk = !groups.length || (isOz
      ? (o.products || []).some((p) => groups.includes(grpOf(baseOz(p.offer_id))))
      : groups.includes(grpOf(o.supplierArticle)));
    return artOk && subOk && grpOk;
  };

  const stockOk = (s) => {
    const artOk = !arts.length || (isOz
      ? hasArt(s.item_code || s.offer_id)
      : hasArt(s.supplierArticle));
    const subOk = isOz || !subs.length || subs.includes(s.subject || s.category || "");
    const grpOk = !groups.length || groups.includes(grpOf(isOz ? (s.item_code || s.offer_id) : s.supplierArticle));
    return artOk && subOk && grpOk;
  };

  /* FBS-данные (ключ "артикул · размер") — фильтруем по тем же Предмет/Группа/Артикул.
     Предмет берём тот же, что у заказов и остатков FBW, — из карточек WB (subject),
     а не из номенклатуры: там предмет может быть записан иначе или артикула нет,
     и тогда FBS молча пропадал при фильтре. Артикулы сравниваем без учёта регистра
     и пробелов: WB местами отдаёт «black» и «Black» для одного артикула. */
  const norm = (x) => String(x || "").trim().toLowerCase();
  const artsN = arts.map(norm), subsN = subs.map(norm), groupsN = groups.map(norm);
  const subjByArt = {};
  if (!isOz) {
    for (const r of (d.stocks || [])) { const k = norm(r.supplierArticle); const sj = r.subject || r.category; if (k && sj && !subjByArt[k]) subjByArt[k] = sj; }
    for (const o of (d.allOrders || [])) { const k = norm(o.supplierArticle); const sj = o.subject || o.category; if (k && sj && !subjByArt[k]) subjByArt[k] = sj; }
  }
  const fbsOk = (art) => {
    const a = norm(art);
    const g = artGroup(art) || {};
    const artOk = !artsN.length || artsN.includes(a);
    const subj = subjByArt[a] || g.predmet || "";
    const subOk = isOz || !subsN.length || subsN.includes(norm(subj));   /* у Ozon предмет к остаткам не применяется — как и для FBO */
    const grpOk = !groupsN.length || groupsN.includes(norm(g.kratko));
    return artOk && subOk && grpOk;
  };
  const fbs = {}, fbsCells = {}, fbsWh = {};
  for (const [k, v] of Object.entries(d.fbs || {})) if (fbsOk(k.split(" · ")[0])) fbs[k] = v;
  for (const [k, wm] of Object.entries(d.fbsCells || {})) {
    if (!fbsOk(k.split(" · ")[0])) continue;
    fbsCells[k] = wm;
    for (const [w, qy] of Object.entries(wm)) fbsWh[w] = (fbsWh[w] || 0) + qy;
  }

  return {
    ...d,
    todayO: (d.todayO || []).filter(orderOk),
    yestO: (d.yestO || []).filter(orderOk),
    orders7: (d.orders7 || []).filter(orderOk),
    allOrders: (d.allOrders || []).filter(orderOk),
    stocks: (d.stocks || []).filter(stockOk),
    fbs, fbsCells, fbsWh,
  };
}

function aggregateStocks(d) {
  const isOz = d.isOz;
  const arts = {}, whTotals = {};

  /* В warehouse_remains округ уже включён в warehouseName. */
  const districtCode = /(?:^|[^а-яё])(?:ЦФО|СЗФО|ЮФО|СКФО|ПФО|УФО|СФО|ДФО|ДВФО)(?:$|[^а-яё])/i;
  const isDistrict = (value) => /федеральн|центральн.*округ|северо-западн.*округ|южн.*округ|северо-кавказ.*округ|приволж.*округ|уральск.*округ|сибирск.*округ|дальневосточн.*округ|дальневосточный и сибирский/i.test(String(value || "")) || districtCode.test(String(value || ""));
  const districtLabel = (value) => {
    const s = String(value || "");
    if (/центральн|ЦФО/i.test(s)) return "ЦФО";
    if (/северо-западн|СЗФО/i.test(s)) return "СЗФО";
    if (/северо-кавказ|СКФО/i.test(s)) return "СКФО";
    if (/дальневосточный и сибирский/i.test(s)) return "ДФО + СФО";
    if (/дальневосточн|(?:^|[^а-яё])(?:ДФО|ДВФО)(?:$|[^а-яё])/i.test(s)) return "ДФО";
    if (/приволж|ПФО/i.test(s)) return "ПФО";
    if (/уральск|УФО/i.test(s)) return "УФО";
    if (/сибирск|СФО/i.test(s)) return "СФО";
    if (/южн|ЮФО/i.test(s)) return "ЮФО";
    return s;
  };
  const columnFor = (s) => {
    const warehouse = (s.warehouseName || "—").trim();
    const region = (s.regionName || "").trim();
    const district = isDistrict(region) ? region : isDistrict(warehouse) ? warehouse : "";
    const isSgt = /сгт|сверхгабарит/i.test(warehouse);
    if (district) return { name: `${districtLabel(district)}${isSgt ? " · СГТ" : ""}`, kind: "district" };
    if (/склад\s*(?:wb|вб)\s*рф|(?:wb|вб)\s*рф|wildberries\s*рф/i.test(warehouse))
      return { name: isSgt ? "Склад WB СГТ РФ" : "Склад WB РФ", kind: "summary" };
    return { name: warehouse, kind: "warehouse" };
  };

  (d.stocks || []).forEach((s) => {
    const art = (isOz ? s.item_code || s.offer_id : s.supplierArticle) || "—";
    const sz = isOz ? "—" : s.techSize || "—";
    const wh = (isOz ? s.warehouse_name : s.warehouseName) || "—";
    const q = isOz ? s.free_to_sell_amount || s.quantity || 0 : wbQty(s);
    const name = (isOz ? s.item_name : s.subject || s.category) || "";

    const key = art + " · " + sz;
    (arts[key] ||= { art, sz, name, total: 0, wh: {}, stockCols: {}, stockColKinds: {} });
    arts[key].wh[wh] = (arts[key].wh[wh] || 0) + q;
    whTotals[wh] = (whTotals[wh] || 0) + q;
    if (!isOz) {
      const col = columnFor(s);
      arts[key].stockCols[col.name] = (arts[key].stockCols[col.name] || 0) + q;
      arts[key].stockColKinds[col.name] = col.kind;
    } else {
      arts[key].stockCols[wh] = (arts[key].stockCols[wh] || 0) + q;
      arts[key].stockColKinds[wh] = "warehouse";
      arts[key].total += q;
    }
  });

  /* Если новый ответ содержит только округа, создаём общий справочный столбец
     как их сумму. Если WB уже прислал общий остаток, оставляем его значение. */
  if (!isOz) for (const v of Object.values(arts)) {
    for (const [summary, suffix] of [["Склад WB РФ", ""], ["Склад WB СГТ РФ", " · СГТ"]]) {
      const districts = Object.entries(v.stockCols).filter(([w]) => v.stockColKinds[w] === "district" && (suffix ? w.endsWith(suffix) : !w.endsWith(" · СГТ")));
      if (districts.length && v.stockCols[summary] == null) {
        v.stockCols[summary] = districts.reduce((sum, [, q]) => sum + q, 0);
        v.stockColKinds[summary] = "summary";
      }
    }
    const hasMgtDistricts = Object.entries(v.stockColKinds).some(([w, kind]) => kind === "district" && !w.endsWith(" · СГТ"));
    const hasSgtDistricts = Object.entries(v.stockColKinds).some(([w, kind]) => kind === "district" && w.endsWith(" · СГТ"));
    v.total = Object.entries(v.stockCols).reduce((sum, [w, q]) => {
      if (v.stockColKinds[w] !== "summary") return sum + q;
      const isSgt = /сгт/i.test(w);
      return sum + ((isSgt ? hasSgtDistricts : hasMgtDistricts) ? 0 : q);
    }, 0);
  }

  const whList = Object.keys(whTotals).sort((a, b) => whTotals[b] - whTotals[a]);
  const stockWhTotals = {};
  for (const v of Object.values(arts)) for (const [w, q] of Object.entries(v.stockCols)) stockWhTotals[w] = (stockWhTotals[w] || 0) + q;
  const stockWhList = Object.keys(stockWhTotals).sort((a, b) => {
    const summaryA = /^Склад WB РФ$/.test(a), summaryB = /^Склад WB РФ$/.test(b);
    if (summaryA !== summaryB) return summaryA ? -1 : 1;
    const sgtA = /^Склад WB СГТ РФ$/.test(a), sgtB = /^Склад WB СГТ РФ$/.test(b);
    if (sgtA !== sgtB) return sgtA ? -1 : 1;
    return stockWhTotals[b] - stockWhTotals[a] || a.localeCompare(b);
  });
  const mskWhs = isOz ? [] : whList.filter((w) => MSK_RE.test(w));
  return { arts, whList, stockWhList, mskWhs };
}

function buildOrderMap(d) {
  const m = {};
  (d.orders7 || []).forEach((o) => {
    if (d.isOz) {
      (o.products || []).forEach((p) => {
        const k = (p.offer_id || "—") + " · —";
        m[k] = (m[k] || 0) + (p.quantity || 1);
      });
    } else {
      const k = (o.supplierArticle || "—") + " · " + (o.techSize || "—");
      m[k] = (m[k] || 0) + (o.quantity || 1);
    }
  });
  return m;
}

/* Списки для выпадашек фильтров — из НЕотфильтрованных данных */
export function getSubjects(n) {
  const d = D[n];
  if (!d) return [];
  const s = new Set();
  const orders = [...(d.todayO || []), ...(d.yestO || []), ...(d.orders7 || [])];
  if (d.isOz) {
    orders.forEach((o) => (o.products || []).forEach((p) => {
      if (p.name) s.add(p.name.split(" ")[0] || p.name);
    }));
  } else {
    orders.forEach((o) => s.add(o.subject || o.category || ""));
    (d.stocks || []).forEach((r) => s.add(r.subject || r.category || ""));
  }
  s.delete("");
  return [...s].sort();
}

export function getGroups(n) {
  const d = D[n];
  if (!d) return [];
  const s = new Set();
  const baseOz = (oid) => { const x = oid || ""; const i = x.lastIndexOf("_"); return i > 0 ? x.slice(0, i) : x; };
  const add = (a) => { const g = artGroup(a); if (g && g.kratko) s.add(g.kratko); };
  const orders = [...(d.todayO || []), ...(d.yestO || []), ...(d.orders7 || [])];
  if (d.isOz) {
    orders.forEach((o) => (o.products || []).forEach((p) => add(baseOz(p.offer_id))));
    (d.stocks || []).forEach((r) => add(r.item_code || r.offer_id || ""));
  } else {
    orders.forEach((o) => add(o.supplierArticle || ""));
    (d.stocks || []).forEach((r) => add(r.supplierArticle || ""));
  }
  return [...s].sort();
}

export function getArts(n) {
  const d = D[n];
  if (!d) return [];
  const s = new Set();
  const orders = [...(d.todayO || []), ...(d.yestO || []), ...(d.orders7 || [])];
  if (d.isOz) {
    orders.forEach((o) => (o.products || []).forEach((p) => s.add(p.offer_id || "")));
    (d.stocks || []).forEach((r) => s.add(r.item_code || r.offer_id || ""));
  } else {
    orders.forEach((o) => s.add(o.supplierArticle || ""));
    (d.stocks || []).forEach((r) => s.add(r.supplierArticle || ""));
  }
  s.delete(""); s.delete("—");
  return [...s].sort();
}
