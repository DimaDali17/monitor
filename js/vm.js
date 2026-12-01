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
  const { arts, whList, stockWhList, stockDistrictList, stockStructure, mskWhs } = aggregateStocks(src);

  VM[n] = {
    ...src,
    arts,          /* "арт · размер" → {art, sz, name, total, wh:{склад→шт}} */
    whList,        /* склады, отсортированы по суммарному остатку */
    stockWhList,   /* физические склады FBW для широкой таблицы */
    stockDistrictList,
    stockStructure,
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
  const norm = (x) => String(x || "").trim().toLowerCase();
  const artsN = arts.map(norm), subsN = subs.map(norm), groupsN = groups.map(norm);

  /* артикулы сравниваем без учёта регистра и пробелов (WB местами пишет black / Black) */
  const nA = (x) => String(x || "").trim().toLowerCase();
  const artsL = arts.map(nA);
  const hasArt = (x) => artsL.includes(nA(x));

  /* Складской отчёт WB содержит остатки и склады, но часто не содержит предмета.
     Берём предмет из заказов/карточки по артикулу, чтобы фильтр не выкидывал FBW. */
  const subjByArt = {};
  if (!isOz) {
    for (const r of (d.stocks || [])) { const k = norm(r.supplierArticle); const sj = r.subject || r.category; if (k && sj && !subjByArt[k]) subjByArt[k] = sj; }
    for (const o of (d.allOrders || [])) { const k = norm(o.supplierArticle); const sj = o.subject || o.category; if (k && sj && !subjByArt[k]) subjByArt[k] = sj; }
  }
  const subjectOf = (row, art) => subjByArt[norm(art)] || row.subject || row.category || (artGroup(art) || {}).predmet || "";

  const orderOk = (o) => {
    const artOk = !arts.length || (isOz
      ? (o.products || []).some((p) => hasArt(p.offer_id))
      : hasArt(o.supplierArticle));
    const subOk = !subs.length || (isOz
      ? (o.products || []).some((p) => subsN.some((s) => norm(p.name).startsWith(s)))
      : subsN.includes(norm(subjectOf(o, o.supplierArticle))));
    const grpOk = !groups.length || (isOz
      ? (o.products || []).some((p) => groups.includes(grpOf(baseOz(p.offer_id))))
      : groups.includes(grpOf(o.supplierArticle)));
    return artOk && subOk && grpOk;
  };

  const stockOk = (s) => {
    const artOk = !arts.length || (isOz
      ? hasArt(s.item_code || s.offer_id)
      : hasArt(s.supplierArticle));
    const subOk = isOz || !subs.length || subsN.includes(norm(subjectOf(s, s.supplierArticle)));
    const grpOk = !groups.length || groups.includes(grpOf(isOz ? (s.item_code || s.offer_id) : s.supplierArticle));
    return artOk && subOk && grpOk;
  };

  /* FBS-данные (ключ "артикул · размер") — фильтруем по тем же Предмет/Группа/Артикул.
     Предмет берём тот же, что у заказов и остатков FBW, — из карточек WB (subject),
     а не из номенклатуры: там предмет может быть записан иначе или артикула нет,
     и тогда FBS молча пропадал при фильтре. Артикулы сравниваем без учёта регистра
     и пробелов: WB местами отдаёт «black» и «Black» для одного артикула. */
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
  const districtForWarehouse = (value) => {
    const s = String(value || "").toLowerCase();
    if (/центральн|\bcfo\b|(?:^|[^а-яё])цфо(?:$|[^а-яё])/i.test(s)) return "ЦФО";
    if (/северо-западн|\bszfo\b|(?:^|[^а-яё])сзфо(?:$|[^а-яё])/i.test(s)) return "СЗФО";
    if (/северо-кавказ|\bskfo\b|(?:^|[^а-яё])скфо(?:$|[^а-яё])/i.test(s)) return "СКФО";
    if (/дальневосточный и сибирский/i.test(s)) return "ДФО + СФО";
    if (/дальневосточн|\b(?:dfo|dvfo)\b|(?:^|[^а-яё])(?:дфо|двфо)(?:$|[^а-яё])/i.test(s)) return "ДФО";
    if (/приволж|\bpfo\b|(?:^|[^а-яё])пфо(?:$|[^а-яё])/i.test(s)) return "ПФО";
    if (/уральск|\bufo\b|(?:^|[^а-яё])уфо(?:$|[^а-яё])/i.test(s)) return "УФО";
    if (/сибирск|\bsfo\b|(?:^|[^а-яё])сфо(?:$|[^а-яё])/i.test(s)) return "СФО";
    if (/южн|\byfo\b|(?:^|[^а-яё])юфо(?:$|[^а-яё])/i.test(s)) return "ЮФО";

    /* В warehouse_remains у физических складов не всегда заполнен округ.
       Этот справочник — запасной вариант; полученное от WB значение главнее. */
    const map = [
      ["ЦФО", /коледино|электросталь|тула|подольск|рязань|обухово|софьино|домодедово|чехов|пушкино|ногинск|вёшки|вешки|белые столбы|котовск/i],
      ["СЗФО", /шушары|уткина заводь|санкт[- ]?петербург|спб|псков/i],
      ["ЮФО", /краснодар|ростов[- ]?на[- ]?дону|волгоград|симферополь|крым/i],
      ["СКФО", /пятигорск|невинномысск|минеральные воды|махачкала|грозный|владикавказ/i],
      ["ПФО", /самара|новосемейкино|казань|пенза|сарапул|нижний новгород|ижевск|уфа|чебоксары|саранск|оренбург/i],
      ["УФО", /екатеринбург|челябинск|тюмень|пермь|курган|сургут|нижневартовск/i],
      ["СФО", /новосибирск|красноярск|омск|иркутск|барнаул|кемерово|томск|абакан/i],
      ["ДФО", /владивосток|хабаровск|благовещенск|якутск|магадан|южно-сахалинск|усть[- ]?кут/i],
    ];
    return map.find(([, re]) => re.test(s))?.[0] || "Округ не указан";
  };
  const columnFor = (s) => {
    const warehouse = (s.warehouseName || "—").trim();
    const region = (s.regionName || "").trim();
    /* Региональное поле у физического склада — это метка родителя, а не
       агрегатная строка. Агрегатом считаем только само имя округа. */
    const district = isDistrict(warehouse) ? warehouse : "";
    const isSgt = /сгт|сверхгабарит/i.test(warehouse);
    if (district) return { name: `${districtLabel(district)}${isSgt ? " · СГТ" : ""}`, kind: "district" };
    if (/склад\s*(?:wb|вб)\s*рф|(?:wb|вб)\s*рф|wildberries\s*рф/i.test(warehouse))
      return { name: isSgt ? "Склад WB СГТ РФ" : "Склад WB РФ", kind: "summary" };
    const name = isSgt && !/ · СГТ$/i.test(warehouse) ? `${warehouse} · СГТ` : warehouse;
    const regionDistrict = districtForWarehouse(region);
    return { name, kind: "warehouse", district: regionDistrict === "Округ не указан" ? districtForWarehouse(warehouse) : regionDistrict };
  };

  (d.stocks || []).forEach((s) => {
    const art = (isOz ? s.item_code || s.offer_id : s.supplierArticle) || "—";
    const sz = isOz ? "—" : s.techSize || "—";
    const wh = (isOz ? s.warehouse_name : s.warehouseName) || "—";
    const q = isOz ? s.free_to_sell_amount || s.quantity || 0 : wbQty(s);
    const name = (isOz ? s.item_name : s.subject || s.category) || "";

    const key = art + " · " + sz;
    (arts[key] ||= { art, sz, name, total: 0, wh: {}, stockCols: {}, stockColKinds: {}, stockColDistricts: {} });
    arts[key].wh[wh] = (arts[key].wh[wh] || 0) + q;
    whTotals[wh] = (whTotals[wh] || 0) + q;
    if (!isOz) {
      const col = columnFor(s);
      arts[key].stockCols[col.name] = (arts[key].stockCols[col.name] || 0) + q;
      arts[key].stockColKinds[col.name] = col.kind;
      if (col.district) arts[key].stockColDistricts[col.name] = col.district;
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
    v.total = stockFbW(v);
  }

  const whList = Object.keys(whTotals).sort((a, b) => whTotals[b] - whTotals[a]);
  const stockWhTotals = {}, stockDistrictTotals = {}, districtWhTotals = {};
  for (const v of Object.values(arts)) for (const [w, q] of Object.entries(v.stockCols)) {
    const kind = v.stockColKinds[w];
    if (kind === "warehouse") {
      stockWhTotals[w] = (stockWhTotals[w] || 0) + q;
      const district = v.stockColDistricts[w] || "Округ не указан";
      ((districtWhTotals[district] ||= {})[w] ||= 0);
      districtWhTotals[district][w] += q;
    } else if (kind === "district") {
      const district = w.replace(/ · СГТ$/, "");
      stockDistrictTotals[district] = (stockDistrictTotals[district] || 0) + q;
    }
  }
  /* Если API не отдал агрегаты округов, формируем структуру из физических складов. */
  const districtNames = new Set([...Object.keys(stockDistrictTotals), ...Object.keys(districtWhTotals)]);
  const stockDistrictList = [...districtNames].map((name) => ({
    name,
    total: stockDistrictTotals[name] ?? Object.values(districtWhTotals[name] || {}).reduce((a, b) => a + b, 0),
    warehouses: Object.entries(districtWhTotals[name] || {}).map(([warehouse, total]) => ({ warehouse, total }))
      .sort((a, b) => b.total - a.total || a.warehouse.localeCompare(b.warehouse)),
  })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  const stockWhList = Object.keys(stockWhTotals).sort((a, b) => stockWhTotals[b] - stockWhTotals[a] || a.localeCompare(b));
  const stockStructure = {
    fbw: Object.values(arts).reduce((sum, v) => sum + v.total, 0),
    districts: stockDistrictList,
    fbs: Object.entries(d.fbsWh || {}).map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name)),
  };
  const mskWhs = isOz ? [] : whList.filter((w) => MSK_RE.test(w));
  return { arts, whList, stockWhList, stockDistrictList, stockStructure, mskWhs };
}

/* Сумма FBW берётся ровно с одного доступного уровня: сводка РФ → округи → склады.
   СГТ и обычные остатки считаются отдельно, чтобы родитель не складывался с детьми. */
export function stockFbW(v) {
  const cells = Object.entries(v.stockCols || v.wh || {});
  const kinds = v.stockColKinds || {};
  const segment = (sgt) => {
    const part = cells.filter(([name]) => /сгт|сверхгабарит/i.test(name) === sgt);
    const sumKind = (kind) => part.reduce((sum, [name, qty]) => sum + (kinds[name] === kind ? qty : 0), 0);
    if (part.some(([name]) => kinds[name] === "summary")) return sumKind("summary");
    if (part.some(([name]) => kinds[name] === "district")) return sumKind("district");
    return sumKind("warehouse");
  };
  return segment(false) + segment(true);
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
