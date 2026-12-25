import { RAW_SPLIT_GROUPS, RAW_SPLIT_DEFAULT, RAW_SAME_AS } from "../rawSplit.js";
import { CSV_BUYRATE, CSV_RAW, CSV_MAP, CSV_NOMEN, CSV_NOMEN_2, CSV_SEASON, CSV_FBS_RULES, DEFAULT_BUYRATE } from "../config.js";
import { applyFbsRulesSheet, FBS_RULES_SRC } from "../fbsRules.js";
import { normSz, LAT_RE, latCh } from "../utils.js";

/* ══════════════════════════════════════════════════════════
   Справочники: выкупаемость, сырьё + СГП, маппинг. Индексы строятся
   один раз, читаются за O(1).

   СГП — не отдельный лист. Готовая продукция лежит в «Остатки сводная»
   вместе с сырьём и определяется по префиксу артикула «СГП » (СГП +
   пробел): «СГП TS21num1» → остаток по артикулу ВБ «TS21num1».

   ОБЩИЙ ПУЛ СЫРЬЯ (вариант B). Один произв-артикул сырья (напр. A1905)
   может быть связан с несколькими артикулами ВБ (TS21num1/num3/num4) —
   физически это ОДИН остаток на всех. Пропорции раздела неизвестны,
   поэтому весь пул относим на ОДИН «главный» артикул, остальные видят 0.
   Главный = артикул с наименьшим номером в конце имени (num1 < num3;
   сравнение числовое, поэтому num2 < num10). Так сырьё не задваивается,
   а суммарный остаток совпадает с суммой строк.
   ПРИОРИТЕТ КОЛОНКИ: сначала выбираем среди артикулов из колонки «Арт ВБ»
   (основной столбец в «Арт производ»); «Арт ВБ2» — только запасной вариант.
   Если среди «Арт ВБ» кандидатов нет — тогда берём наименьший из «Арт ВБ2».
   Пример: пул с «Арт ВБ»=Pantal.SK.blacknew.02 и «Арт ВБ2»=Pantal.SK.black.01 —
   главный = blacknew.02 (хотя .01 < .02, но .01 лежит только в «Арт ВБ2»).
   РУЧНОЙ OVERRIDE: колонка «Пул на» (или «Главный») в листе «Арт производ».
   «TS21num4» — весь остаток сырья вешаем на нум4 всегда.
   «TS21num4:862» — вешаем на нум4, ПОКА сырья ≤ 862; станет больше (докупили — материал
   смешался) → авто-правило само вернёт пул на главного (нум1). Ставится один раз.
   Пусто → авто. Артикул должен быть участником пула.
   ══════════════════════════════════════════════════════════ */

const COLOR_MAP = {
  черный: "#2B2B2B", светлочерный: "#555555", серый: "#9E9E9E", светлосерый: "#C4C0B6",
  бордовый: "#7B2233", розовый: "#E48FB0", синий: "#2F5AA0", темносиний: "#1F3A6B",
  голубой: "#6FB1E0", коричневый: "#6B4A2B", светлокоричневый: "#A9835A",
  бежевый: "#D8B98C", рыжий: "#C9612B", белый: "#E3E0D8", зеленый: "#4C9A56",
  изумруд: "#1E8E6A", изумрудный: "#1E8E6A", желтый: "#E0B93B", фиолетовый: "#7E57C2",
  оранжевый: "#E08A2B",
};
/* Название цвета из справочника → hex. Пусто/не найдено → null. */
function colorHex(raw) {
  const v = String(raw || "").trim();
  if (!v) return null;
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(v)) return v;
  const k = v.toLowerCase().replace(/ё/g, "е").replace(/[\s-]/g, "");
  return COLOR_MAP[k] || null;
}

const FF_RE = /^ФФ\s+/i;
const SGP_RE = /^[СC]ГП\s+/i;   /* «С» в «СГП» — русская или английская */

/* Число в конце артикула (…num1 → 1). Нет числа → в конец очереди. */
function trailingNum(s) {
  const m = (s || "").match(/(\d+)\s*$/);
  return m ? parseInt(m[1], 10) : Infinity;
}
/* Главный артикул пула: наименьший номер, при равенстве — по алфавиту. */
function primaryOf(users) {
  return [...users].sort((a, b) => {
    const na = trailingNum(a), nb = trailingNum(b);
    return na !== nb ? na - nb : a.localeCompare(b);
  })[0];
}

/* ── Кабинет, в котором смотрим сырьё ──
   Общий пул сырья показывается у одного «главного» артикула. Но главный может
   продаваться в другом кабинете (TB.EF.black.01 — Easyform, а TB.EF.black.02 — EZFR),
   и тогда в этом кабинете сырьё не видно никому. Поэтому при отрисовке кабинета
   задаём набор его артикулов: если главного здесь нет — пул достаётся следующему
   участнику, который в кабинете есть. В «Консо» набор не задан — всё как раньше. */
let rawScope = null;
const effCache = new Map();
export function setRawScope(arts) {
  rawScope = arts ? new Set([...arts].map((a) => String(a || "").toLowerCase().replace(LAT_RE, latCh)).filter(Boolean)) : null;
  effCache.clear();
}
/* ── Как делим общий пул сырья: pool | prop | inv (js/rawSplit.js) ──
   Выбор пользователя запоминается в браузере. */
let rawMode = (() => { try { return localStorage.getItem("ef_raw_split") || RAW_SPLIT_DEFAULT; } catch { return RAW_SPLIT_DEFAULT; } })();
export const rawSplitMode = () => rawMode;
export function setRawSplitMode(m) {
  rawMode = m;
  try { localStorage.setItem("ef_raw_split", m); } catch { /* приватный режим */ }
}
const groupOfArt = (() => {
  const m = {};
  for (const g of RAW_SPLIT_GROUPS) {
    for (const a of Object.keys(g.prop || {})) m[a.toLowerCase().replace(LAT_RE, latCh)] = g;
    for (const a of Object.keys((g.inv && g.inv.weights) || {})) m[a.toLowerCase().replace(LAT_RE, latCh)] = g;
  }
  return m;
})();
const lowerKeys = (o) => Object.fromEntries(Object.entries(o || {}).map(([k, v]) => [k.toLowerCase().replace(LAT_RE, latCh), v]));
/* Инвентаризация действует, только пока остаток сырья в таблице такой же, как на её дату (inv.stock).
   Остаток изменился — инвентаризация устарела, делим по пропорциям. Без inv.stock — действует всегда. */
let invCache = { raw: null, ok: new Map() };
export function invValid(g) {
  if (!g || !g.inv) return false;
  if (!g.inv.stock) return true;
  if (invCache.raw !== sheets.raw) invCache = { raw: sheets.raw, ok: new Map() };
  if (invCache.ok.has(g)) return invCache.ok.get(g);
  let ok = true;
  for (const [code, qty] of Object.entries(g.inv.stock)) {
    const c = code.trim().toLowerCase().replace(LAT_RE, latCh);
    let now = 0;
    for (const [k, v] of Object.entries(sheets.raw)) if (k.split(";")[0].replace(LAT_RE, latCh) === c) now += +v || 0;
    if (Math.round(now) !== Math.round(qty)) { ok = false; break; }
  }
  invCache.ok.set(g, ok);
  return ok;
}
/* Доля пула rk, которая достаётся артикулу ka (0…1), или null — делить «по-старому» (на главного) */
export function rawShare(rk, ka) {
  if (rawMode === "pool") return null;
  const users = sheets.rawUsers[rk];
  if (!users || users.size < 2) return null;
  /* Вес каждого участника пула — из его группы (доли группы нормированы к 1).
     Пул делится ОДИН раз на всех участников: если в нём артикулы из разных групп,
     двойного счёта нет. Участник без группы получает 0. */
  const wOf = (u) => {
    const g = groupOfArt[u];
    if (!g) return 0;
    const w = lowerKeys(rawMode === "inv" && invValid(g) ? g.inv.weights : g.prop);
    const tot = Object.values(w).reduce((a, b) => a + b, 0);
    return tot > 0 ? (w[u] || 0) / tot : 0;
  };
  let sum = 0;
  for (const u of users) sum += wOf(u);
  if (!(sum > 0)) return null;
  return wOf(ka) / sum;
}
/* Как делится пул артикула — для подсказки в ячейке «Сырьё» */
export function rawSplitInfo(ka) {
  ka = (ka || "").toLowerCase().replace(LAT_RE, latCh);
  if (rawMode === "pool") return null;
  const g = groupOfArt[ka];
  if (!g) return null;
  const inv = rawMode === "inv" && invValid(g);
  const stale = rawMode === "inv" && g.inv && !inv;
  /* реальная доля: сколько сырья досталось артикулу от всего его пула */
  const total = dedupRawTotal([ka]);
  const mine = getStocksForArt(ka).raw;
  return { group: g.name, how: inv ? "инвентаризация " + g.inv.date : stale ? `пропорции (инвентаризация ${g.inv.date} устарела — остаток сырья изменился)` : "пропорции", pct: total > 0 ? Math.round(mine / total * 100) : 0 };
}

function effPrimary(rk) {
  const base = sheets.rawPrimary[rk];
  if (!rawScope || !base || rawScope.has(base)) return base;
  if (effCache.has(rk)) return effCache.get(rk);
  const here = [...(sheets.rawUsers[rk] || [])].filter((u) => rawScope.has(u));
  let res = base;
  if (here.length) {
    const col1 = [...(sheets.rawPrimaryCol[rk] || [])].filter((u) => rawScope.has(u));
    res = primaryOf(col1.length ? col1 : here);
  }
  effCache.set(rk, res);
  return res;
}

export const sheets = {
  loaded: false,
  error: null,      /* текст ошибки, если справочники не загрузились */
  warn: null,       /* не критично: номенклатура ИП2 не загрузилась (группы EZFR пустые) */
  buyrate: {},      /* artLower → 0..1 */
  ff: {}, ffByArt: {},
  sgp: {},          /* "wbArt;wbSz(norm)" → шт */
  raw: {},          /* "artPr;szPr(norm)" → шт */
  map: {},          /* "wbArt;wbSz" → [{artPr, szPr}] */
  revMap: {},       /* "baseArt;szPr(norm)" → wbSz — разбор Ozon-артикулов */
  artDisplay: {},   /* wbArtLower → как записан в справочнике (для подсказок) */
  nomen: {},        /* артикулПоставщикаLower → { predmet, kratko, season, color } */
  seasonWk: { winter: {}, summer: {} }, /* ISO-неделя → коэффициент */
  /* индексы */
  sgpByArt: {},     /* wbArt → шт (все размеры) */
  rawByArt: {},     /* wbArt → шт (только пулы, где он главный) */
  rawKeysByArt: {}, /* wbArt → Set(ключ сырья) — какие пулы связаны с артикулом */
  rawUsers: {},     /* ключ сырья → Set(wbArt) — кто связан с пулом (size>1 ⇒ общий) */
  rawPrimaryCol: {},/* ключ сырья → Set(wbArt) — кто пришёл из колонки «Арт ВБ» (приоритет для главного) */
  rawPrimary: {},   /* ключ сырья → wbArt-главный, кому отнесён остаток пула */
  rawPrimaryForce: {}, /* ключ сырья → wbArt: ручной override главного (колонка «Пул на» в «Арт производ») */
  setByRawKey: {},  /* ключ сырья → «В наборе штук»: сырьё(штук) / set = наборы */
};

let inflight = null;
const buyrateCache = new Map();

/* ── CSV с учётом кавычек ── */
export function parseCSV(text) {
  const rows = [];
  let row = [], field = "", inQuotes = false;
  const src = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
    else field += c;
  }
  if (field.length || row.length) { row.push(field); rows.push(row); }
  if (!rows.length) return [];

  const hdr = rows[0].map((h) => h.trim());
  return rows.slice(1)
    .filter((r) => r.some((v) => v.trim() !== ""))
    .map((r) => {
      const o = {};
      hdr.forEach((h, i) => { o[h] = (r[i] || "").trim(); });
      return o;
    });
}

export function loadExternal() {
  if (sheets.loaded) return Promise.resolve();
  if (inflight) return inflight;

  inflight = (async () => {
    try {
      /* Номенклатура ИП2 (EZFR) — необязательная: если не загрузится, остальное работает,
         а пользователь увидит плашку «группы EZFR пустые». */
      const rN2p = fetch(CSV_NOMEN_2).then(async (r) => {
        if (!r.ok) throw new Error(`Номенклатура ИП2: HTTP ${r.status}`);
        const txt = await r.text();
        if (/^\s*<(!doctype|html)/i.test(txt)) throw new Error("Номенклатура ИП2: Google вернул страницу вместо CSV (таблица не опубликована?)");
        return txt;
      }).catch((e) => { console.warn(e.message); return { err: e.message }; });

      /* Правила FBS из таблицы — необязательные: не загрузились — работают встроенные (js/fbsRules.js) */
      const rFbsP = fetch(CSV_FBS_RULES).then(async (r) => {
        if (!r.ok) throw new Error(`FBS правила: HTTP ${r.status}`);
        const txt = await r.text();
        if (/^\s*<(!doctype|html)/i.test(txt)) throw new Error("FBS правила: Google вернул страницу вместо CSV");
        return txt;
      }).catch((e) => { console.warn(e.message); return { err: e.message }; });

      const [rB, rR, rM, rN, rS] = await Promise.all(
        [CSV_BUYRATE, CSV_RAW, CSV_MAP, CSV_NOMEN, CSV_SEASON].map((u, i) => fetch(u).then(async (r) => {
          const nm = ["Выкупаемость", "Остатки сводная (СГП+сырьё)", "Арт производ", "Номенклатура", "Сезон"][i];
          if (!r.ok) throw new Error(`${nm}: HTTP ${r.status}`);
          const txt = await r.text();
          if (/^\s*<(!doctype|html)/i.test(txt)) throw new Error(`${nm}: Google вернул страницу вместо CSV`);
          return txt;
        }))
      );

      sheets.buyrate = {}; sheets.ff = {}; sheets.sgp = {}; sheets.raw = {}; sheets.map = {}; sheets.artDisplay = {}; sheets.setByRawKey = {}; sheets.rawPrimaryForce = {}; sheets.nomen = {}; sheets.seasonWk = { winter: {}, summer: {} };
      buyrateCache.clear();

      /* Выкупаемость */
      parseCSV(rB).forEach((row) => {
        const art = (row["supplierArticle"] || "").toLowerCase().replace(LAT_RE, latCh);
        const p = (row["Выкупаемость"] || "").replace("%", "").trim();
        if (art && p) sheets.buyrate[art] = parseFloat(p) / 100;
      });

      /* Номенклатура: артикул поставщика → Предмет + Кратко (структура спроса).
         По артикулу несколько строк (размеры) — берём первую, пустые поля дозаполняем. */
      /* Две таблицы: ИП1 (Easyform) и ИП2 (EZFR). Колонки ищем по имени без учёта
         регистра и лишних пробелов — в копиях таблицы заголовки бывают чуть иначе. */
      const col = (row, ...names) => {
        for (const n of names) if (row[n] != null && String(row[n]).trim() !== "") return String(row[n]).trim();
        const keys = Object.keys(row);
        for (const n of names) {
          const k = keys.find((x) => x.trim().toLowerCase() === n.toLowerCase());
          if (k && String(row[k]).trim() !== "") return String(row[k]).trim();
        }
        return "";
      };
      const parseNomen = (txt) => {
        let n = 0;
        parseCSV(txt).forEach((row) => {
          const art = col(row, "Артикул поставщика", "Артикул продавца", "Артикул").toLowerCase().replace(LAT_RE, latCh);
          if (!art) return;
          const predmet = col(row, "Предмет");
          const kratko = col(row, "Кратко", "Группа");
          const sRaw = col(row, "Сезон").toLowerCase();
          const season = sRaw.startsWith("зим") ? "winter" : sRaw.startsWith("лет") ? "summer" : null;
          const color = colorHex(col(row, "Цвет"));
          const ex = sheets.nomen[art];
          if (!ex) { sheets.nomen[art] = { predmet, kratko, season, color }; n++; }
          else { if (!ex.predmet && predmet) ex.predmet = predmet; if (!ex.kratko && kratko) ex.kratko = kratko; if (!ex.season && season) ex.season = season; if (!ex.color && color) ex.color = color; }
        });
        return n;
      };
      parseNomen(rN);
      const rN2 = await rN2p;
      sheets.warn = null;
      if (typeof rN2 === "string") {
        const added = parseNomen(rN2);
        console.log(`Номенклатура ИП2: добавлено артикулов ${added}`);
      } else {
        sheets.warn = rN2.err;
      }

      /* Недельные кривые сезонности (вкладка «Сезон»): № недели ISO → Зима/Лето */
      parseCSV(rS).forEach((row) => {
        const wk = parseInt(row["№ недели ISO"] || row["№ недели ISO"] || "0", 10);
        if (!wk) return;
        const num = (v) => parseFloat(String(v || "0").replace(",", ".")) || 0;
        sheets.seasonWk.winter[wk] = num(row["Зима"]);
        sheets.seasonWk.summer[wk] = num(row["Лето"]);
      });

      /* Маппинг: WB-арт + WB-размер → произв-арт + произв-размер */
      parseCSV(rM).forEach((row) => {
        const artPr = row["Артикул произв"] || "";
        const szPr = row["Размер произв"] || "";
        const szWB = row["Размер ВБ"] || "";
        /* Сколько штук сырья в одном наборе (готовом артикуле ВБ). Пусто/1 — не делим. */
        const setN = parseInt(row["В наборе штук"] || row["В набор штук"] || "1", 10) || 1;
        if (artPr && setN > 1) {
          const rkSet = artPr.toLowerCase().replace(LAT_RE, latCh) + ";" + normSz(szPr).toLowerCase().replace(LAT_RE, latCh);
          sheets.setByRawKey[rkSet] = setN;
        }
        /* «Арт ВБ»/«Арт ВБ2» могут содержать несколько артикулов через перенос
           строки — разбиваем, иначе многострочная ячейка станет одним фантомным
           артикулом (дубли в подписи пула, кривой расчёт).
           col помечает столбец-источник: 1 = «Арт ВБ» (основной), 2 = «Арт ВБ2».
           Главный артикул пула выбираем с приоритетом col=1 (см. buildIndexes). */
        const pushLinks = (cell, col) => {
          if (!artPr) return;
          String(cell || "").split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean)
            .forEach((wbArt) => {
              const k = wbArt.toLowerCase().replace(LAT_RE, latCh) + ";" + szWB.toLowerCase().replace(LAT_RE, latCh);
              (sheets.map[k] ||= []).push({ artPr, szPr, col });
              sheets.artDisplay[wbArt.toLowerCase().replace(LAT_RE, latCh)] = wbArt;
            });
        };
        pushLinks(row["Арт ВБ"], 1);
        pushLinks(row["Арт ВБ2"], 2);

        /* Ручной override главного пула: колонка «Пул на» (или «Главный»).
           Формат «АртВБ» — весь пул на этот артикул всегда.
           Формат «АртВБ:МаксШт» — вешаем на артикул, ПОКА сырья ≤ МаксШт; как только
           докупят и станет больше (материал смешался) — авто-правило само вернёт пул
           на главного. Кейс: «862 сырья A1905 сейчас — остаток нум4» → пишем
           «TS21num4:862», ставим один раз и не трогаем. Пусто → авто-логика. */
        const forceRaw = String(row["Пул на"] || row["Главный"] || "").trim();
        if (artPr && forceRaw) {
          const [fa, fc] = forceRaw.split(":");
          const rkF = artPr.toLowerCase().replace(LAT_RE, latCh) + ";" + normSz(szPr).toLowerCase().replace(LAT_RE, latCh);
          const cap = fc != null && String(fc).trim() !== "" ? (parseInt(fc, 10) || null) : null;
          sheets.rawPrimaryForce[rkF] = { art: (fa || "").trim().toLowerCase().replace(LAT_RE, latCh), cap };
        }
      });

      /* Остатки сводная: сырьё + СГП в одном листе.
         «СГП …» и «ФФ …» → готовая продукция; остальное → сырьё (nobrand дублируем). */
      parseCSV(rR).forEach((row) => {
        const art = row["Арт производ"] || "";
        const sz = row["Размер"] || "";
        const qty = parseInt(row["Остаток"] || row["SUM из Штук"] || "0", 10) || 0;
        if (!art) return;

        const prefix = FF_RE.test(art) ? FF_RE : SGP_RE;
        if (prefix.test(art)) {
          const wbArt = art.replace(prefix, "").trim();
          if (!wbArt || !qty) return;
          const k = wbArt.toLowerCase().replace(LAT_RE, latCh) + ";" + normSz(sz).toLowerCase().replace(LAT_RE, latCh);
          const stock = prefix === FF_RE ? sheets.ff : sheets.sgp;
          stock[k] = (stock[k] || 0) + qty;
          return;
        }

        const kSz = normSz(sz).toLowerCase().replace(LAT_RE, latCh);
        const k = art.toLowerCase().replace(LAT_RE, latCh) + ";" + kSz;
        sheets.raw[k] = (sheets.raw[k] || 0) + qty;
        if (art.toLowerCase().replace(LAT_RE, latCh).includes(" nobrand")) {
          const k2 = art.toLowerCase().replace(LAT_RE, latCh).replace(" nobrand", "").trim() + ";" + kSz;
          sheets.raw[k2] = (sheets.raw[k2] || 0) + qty;
        }
      });

      /* «То же сырьё, что у …» (js/rawSplit.js): привязку артикула из «Арт производ»
         заменяем привязкой старшего — по тем же размерам. */
      for (const [art0, anchor0] of Object.entries(RAW_SAME_AS)) {
        const art = art0.toLowerCase().replace(LAT_RE, latCh), anchor = anchor0.toLowerCase().replace(LAT_RE, latCh);
        for (const k of Object.keys(sheets.map)) if (k.split(";")[0] === art) delete sheets.map[k];
        for (const [k, v] of Object.entries(sheets.map)) {
          const [a, z] = k.split(";");
          if (a === anchor) sheets.map[art + ";" + z] = v.map((m) => ({ ...m, col: 2 }));   /* старший остаётся главным в режиме «Пул» */
        }
      }

      /* Правила FBS */
      const rFbs = await rFbsP;
      if (typeof rFbs === "string") {
        const n = applyFbsRulesSheet(parseCSV(rFbs));
        FBS_RULES_SRC.error = n ? null : "в таблице нет правил — работают встроенные";
        console.log(`FBS правила: ${n ? `из таблицы ${n}` : "таблица пустая — встроенные"}${FBS_RULES_SRC.bad.length ? `; не понял: ${FBS_RULES_SRC.bad.join("; ")}` : ""}`);
      } else FBS_RULES_SRC.error = rFbs.err + " — работают встроенные";

      buildIndexes();
      sheets.loaded = true;
      sheets.error = null;
      console.log(
        `Справочники: выкупаемость=${Object.keys(sheets.buyrate).length} ` +
        `СГП=${Object.keys(sheets.sgp).length} сырьё=${Object.keys(sheets.raw).length} ` +
        `маппинг=${Object.keys(sheets.map).length} номенклатура=${Object.keys(sheets.nomen).length} сезон-недель=${Object.keys(sheets.seasonWk.winter).length}`
      );
    } catch (e) {
      console.warn("Справочники не загрузились:", e);
      sheets.error = e.message || String(e);   /* покажем плашкой; при следующем ↻ попробуем снова */
    } finally {
      inflight = null;
    }
  })();

  return inflight;
}

/* Остаток пула в НАБОРАХ: штуки сырья / «В наборе штук» (целое число наборов). */
function rawSets(rk) {
  return Math.floor((sheets.raw[rk] || 0) / (sheets.setByRawKey[rk] || 1));
}

/* Индексы. Порядок: связи артикул↔пул → главный пула → остаток на главного. */
function buildIndexes() {
  sheets.ffByArt = {};
  for (const [key, qty] of Object.entries(sheets.ff)) {
    const art = key.split(";")[0];
    sheets.ffByArt[art] = (sheets.ffByArt[art] || 0) + qty;
  }
  sheets.sgpByArt = {};
  sheets.rawByArt = {};
  sheets.rawKeysByArt = {};
  sheets.rawUsers = {};
  sheets.rawPrimaryCol = {};
  sheets.rawPrimary = {};
  sheets.revMap = {};
  /* setByRawKey строится при разборе маппинга (в loadExternal), здесь не трогаем */

  for (const [k, v] of Object.entries(sheets.sgp)) {
    const art = k.split(";")[0];
    sheets.sgpByArt[art] = (sheets.sgpByArt[art] || 0) + v;
  }

  /* Pass 1: артикул ВБ ↔ ключи сырья (через маппинг, дедуп на артикул) */
  const seenPerArt = {};
  for (const [k, mappings] of Object.entries(sheets.map)) {
    const wbArt = k.split(";")[0];
    (seenPerArt[wbArt] ||= new Set());
    for (const { artPr, szPr, col } of mappings) {
      const kp = artPr.toLowerCase().replace(LAT_RE, latCh) + ";" + normSz(szPr).toLowerCase().replace(LAT_RE, latCh);
      /* приоритет главного: артикулы из колонки «Арт ВБ» (col=1) — вне дедупа,
         чтобы пометка не потерялась, если артикул есть и в «Арт ВБ», и в «Арт ВБ2» */
      if (col === 1) (sheets.rawPrimaryCol[kp] ||= new Set()).add(wbArt);
      if (seenPerArt[wbArt].has(kp)) continue;
      seenPerArt[wbArt].add(kp);
      (sheets.rawKeysByArt[wbArt] ||= new Set()).add(kp);
      (sheets.rawUsers[kp] ||= new Set()).add(wbArt);

      const rk = wbArt + ";" + normSz(szPr).toLowerCase().replace(LAT_RE, latCh);
      if (!sheets.revMap[rk]) sheets.revMap[rk] = k.split(";")[1] || "";
    }
  }

  /* Фолбэк: сырьё без маппинга — артикул сырья сам себе пул */
  for (const [k] of Object.entries(sheets.raw)) {
    const art = k.split(";")[0];
    if (!sheets.rawUsers[k] && !seenPerArt[art]) {
      (sheets.rawKeysByArt[art] ||= new Set()).add(k);
      (sheets.rawUsers[k] ||= new Set()).add(art);
    }
  }

  /* Pass 2: главный артикул каждого пула.
     Приоритет — артикулы из колонки «Арт ВБ» (col=1): среди них берём наименьший
     порядковый номер. Если в пуле нет ни одного из «Арт ВБ» (все пришли из «Арт ВБ2»)
     — выбираем среди всех участников. Так остаток пула лежит на «настоящем»
     артикуле ВБ, а не на том, что случайно оказался в «Арт ВБ2» с меньшим номером. */
  for (const [rk, users] of Object.entries(sheets.rawUsers)) {
    /* ручной override («Пул на») — только если артикул реально участник пула (иначе
       остаток «повис» бы ни на ком). С порогом «:МаксШт» действует, пока сырья не больше
       порога; сверх порога (докупили) — авто-логика вернёт пул на главного. */
    const force = sheets.rawPrimaryForce[rk];
    if (force && force.art && users.has(force.art)) {
      const qty = Math.floor((sheets.raw[rk] || 0) / (sheets.setByRawKey[rk] || 1));
      if (force.cap == null || qty <= force.cap) { sheets.rawPrimary[rk] = force.art; continue; }
    }
    const col1 = sheets.rawPrimaryCol[rk];
    const pool = col1 && col1.size ? [...col1] : [...users];
    sheets.rawPrimary[rk] = primaryOf(pool);
  }

  /* Pass 3: остаток сырья на артикул — только пулы, где он главный */
  for (const [wbArt, keys] of Object.entries(sheets.rawKeysByArt)) {
    let sum = 0;
    for (const rk of keys) if (sheets.rawPrimary[rk] === wbArt) sum += rawSets(rk);
    sheets.rawByArt[wbArt] = sum;
  }
}

/* ── Выкупаемость (мемоизирована) ── */
export function getBuyrate(art) {
  if (!art) return { val: DEFAULT_BUYRATE, est: true };
  const k = art.toLowerCase().replace(LAT_RE, latCh);
  if (buyrateCache.has(k)) return buyrateCache.get(k);

  let res = { val: DEFAULT_BUYRATE, est: true };
  if (sheets.buyrate[k] != null) {
    res = { val: sheets.buyrate[k], est: false };
  } else {
    for (const [ka, v] of Object.entries(sheets.buyrate)) {
      if (k.includes(ka) || ka.includes(k)) { res = { val: v, est: false }; break; }
    }
  }
  buyrateCache.set(k, res);
  return res;
}

/* ── Остатки СГП/Сырьё ── */
export function getStocksForSz(wbArt, wbSz) {
  const ka = (wbArt || "").toLowerCase().replace(LAT_RE, latCh);
  const kzRaw = (wbSz || "").toLowerCase().replace(LAT_RE, latCh);            /* маппинг хранит сырой размер ВБ */
  const kzNorm = normSz(wbSz || "").toLowerCase().replace(LAT_RE, latCh);     /* СГП хранится нормализованным */
  const sgp = sheets.sgp[ka + ";" + kzNorm] || 0;
  let raw = 0;
  for (const { artPr, szPr } of sheets.map[ka + ";" + kzRaw] || []) {
    const rk = artPr.toLowerCase().replace(LAT_RE, latCh) + ";" + normSz(szPr).toLowerCase().replace(LAT_RE, latCh);
    const sh = rawShare(rk, ka);
    if (sh != null) { raw += rawSets(rk) * sh; continue; }   /* пул делится по пропорциям/инвентаризации */
    const pr = effPrimary(rk);
    if (pr && pr !== ka) continue; /* пул — у главного (в пределах кабинета) */
    raw += rawSets(rk); /* в наборах */
  }
  return { sgp, ff: sheets.ff[ka + ";" + kzNorm] || 0, raw: Math.round(raw) };
}

export function getStocksForArt(wbArt) {
  const ka = (wbArt || "").toLowerCase().replace(LAT_RE, latCh);
  if (!rawScope && rawMode === "pool") return { ff: sheets.ffByArt[ka] || 0, sgp: sheets.sgpByArt[ka] || 0, raw: sheets.rawByArt[ka] || 0 };
  let raw = 0;
  for (const rk of sheets.rawKeysByArt[ka] || []) {
    const sh = rawShare(rk, ka);
    if (sh != null) raw += rawSets(rk) * sh;
    else if (effPrimary(rk) === ka) raw += rawSets(rk);
  }
  return { ff: sheets.ffByArt[ka] || 0, sgp: sheets.sgpByArt[ka] || 0, raw: Math.round(raw) };
}

/* Диагностика: из чего складывается «Сырьё» артикула. В консоли браузера:
   rawDebug("TermSocks.Al-ESS.black.01") — покажет все ключи сырья, их остаток,
   делитель «В наборе штук», кто назначен главным и что реально идёт в сумму. */
export function rawDebug(wbArt) {
  const ka = (wbArt || "").toLowerCase().replace(LAT_RE, latCh);
  const keys = sheets.rawKeysByArt[ka] ? [...sheets.rawKeysByArt[ka]].sort() : [];
  console.log(`=== Сырьё для «${wbArt}» ===  (rawByArt = ${sheets.rawByArt[ka] || 0})`);
  let total = 0;
  for (const rk of keys) {
    const rawQ = sheets.raw[rk] || 0;
    const setN = sheets.setByRawKey[rk] || 1;
    const sets = Math.floor(rawQ / setN);
    const prim = sheets.rawPrimary[rk] || "—";
    const users = sheets.rawUsers[rk] ? [...sheets.rawUsers[rk]] : [];
    const mine = prim === ka;
    if (mine) total += sets;
    console.log(`  ${rk} | сырьё ${rawQ} ÷ набор ${setN} = ${sets} | главный: ${prim}${mine ? "  ← идёт в сумму" : ""} | делят: ${users.join(", ") || "—"}`);
  }
  console.log(`  — ИТОГО в «Сырьё» у ${wbArt}: ${total} шт`);
  return total;
}
if (typeof window !== "undefined") window.rawDebug = rawDebug;

/* ── Общий пул сырья ── */

/* Как артикул записан в справочнике (для подсказок). */
export function artDisp(a) {
  const ka = (a || "").toLowerCase().replace(LAT_RE, latCh);
  return sheets.artDisplay[ka] || a || "";
}

/* Группа спроса по артикулу поставщика: { predmet, kratko } или null. */
export function artGroup(art) {
  return sheets.nomen[(art || "").toLowerCase().replace(LAT_RE, latCh)] || null;
}

/* Сезон по артикулу поставщика: "winter" | "summer" | null. */
export function artSeason(art) {
  const g = sheets.nomen[(art || "").toLowerCase().replace(LAT_RE, latCh)];
  return g ? (g.season || null) : null;
}

/* Цвет артикула (hex из справочника) или null. */
export function artColor(art) {
  const g = sheets.nomen[(art || "").toLowerCase().replace(LAT_RE, latCh)];
  return g ? (g.color || null) : null;
}

/* Другие артикулы ВБ, делящие пул сырья с wbArt (пусто — если сырьё эксклюзивно). */
export function rawSharedWith(wbArt) {
  const ka = (wbArt || "").toLowerCase().replace(LAT_RE, latCh);
  const sibs = new Set();
  for (const rk of sheets.rawKeysByArt[ka] || []) {
    const users = sheets.rawUsers[rk];
    if (users && users.size > 1) for (const u of users) if (u !== ka) sibs.add(u);
  }
  return [...sibs];
}

/* Главный артикул пула, на котором лежит сырьё для wbArt (если wbArt — спутник).
   Если wbArt сам главный или пул не общий — вернёт его же. */
export function rawPrimaryFor(wbArt) {
  const ka = (wbArt || "").toLowerCase().replace(LAT_RE, latCh);
  for (const rk of sheets.rawKeysByArt[ka] || []) {
    const users = sheets.rawUsers[rk];
    if (rawShare(rk, ka) != null) continue;   /* пул поделён — у артикула своя доля, «спутника» нет */
    const pr = effPrimary(rk);
    if (users && users.size > 1 && pr && pr !== ka) return pr;
  }
  return ka;
}

/* Суммарное сырьё по набору артикулов ВБ — каждый физический пул один раз
   (не зависит от того, какой артикул назначен главным). */
export function dedupRawTotal(wbArts) {
  const keys = new Set();
  for (const a of wbArts) {
    for (const rk of sheets.rawKeysByArt[(a || "").toLowerCase().replace(LAT_RE, latCh)] || []) keys.add(rk);
  }
  let sum = 0;
  for (const rk of keys) sum += rawSets(rk); /* в наборах */
  return sum;
}

/* Сырьё пула для размера — у всех артикулов из списка, каждый пул один раз и
   независимо от того, у какого артикула пул «показан». Для проверки «FBS завышен». */
export function rawPoolForSz(wbArts, wbSz) {
  const kz = (wbSz || "").toLowerCase().replace(LAT_RE, latCh);
  const keys = new Set();
  for (const a of wbArts) {
    for (const { artPr, szPr } of sheets.map[(a || "").toLowerCase().replace(LAT_RE, latCh) + ";" + kz] || []) {
      keys.add(artPr.toLowerCase().replace(LAT_RE, latCh) + ";" + normSz(szPr).toLowerCase().replace(LAT_RE, latCh));
    }
  }
  let sum = 0;
  for (const rk of keys) sum += rawSets(rk);
  return sum;
}

/* ── Ozon: "Pantal.SK.bejnew.02_XL" → базовый артикул + размер в терминах WB ── */
export function parseOzonArt(offerId) {
  const s = offerId || "";
  const i = s.lastIndexOf("_");
  if (i < 0) return { baseArt: s, ozSz: "", wbSz: "" };
  const baseArt = s.slice(0, i);
  const ozSz = s.slice(i + 1);
  const rk = baseArt.toLowerCase().replace(LAT_RE, latCh) + ";" + normSz(ozSz).toLowerCase().replace(LAT_RE, latCh);
  return { baseArt, ozSz, wbSz: sheets.revMap[rk] || ozSz };
}
