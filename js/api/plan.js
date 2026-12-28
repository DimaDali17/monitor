import { authHeader } from "./auth.js";
import { CSV_PLAN, WORKER } from "../config.js";
import { parseCSV } from "./sheets.js";
import { PLAN_EXTRA } from "../planMap.js";

/* ══════════════════════════════════════════════════════════
   План / факт по сезону (сен–янв).
   PLAN.plan[арт][месяц 1..12] — штук по плану (размеры сложены)
   PLAN.group[арт]             — группа плана («Кратко»): артикулы плана + PLAN_EXTRA
   PLAN.fact[cab][арт][YYYY-MM-DD] — { q: «Заказано, шт.», r: «Сумма заказов минус комиссия WB, руб.» }
   PLAN.factMax[cab]           — последний день в отчёте
   PLAN.factDays[cab]          — дни, которые есть в ручном отчёте. Правило: день есть в отчёте —
                                 цифры из отчёта; нет — заказы по API монитора (последние 62 дня)
   PLAN.all[арт][YYYY-MM-DD]   — { q, r } по ВСЕМ артикулам обоих кабинетов с 1 сентября
                                 прошлого сезона — для сравнения с прошлым годом
   Артикулы — в нижнем регистре.
   ══════════════════════════════════════════════════════════ */
export const PLAN = { disp: {}, ready: false, error: null, plan: {}, group: {}, months: [], all: {}, lyStart: "", fact: { 1: {}, 2: {} }, factMax: { 1: "", 2: "" }, factDays: { 1: new Set(), 2: new Set() }, seasonStart: "" };

let inflight = null;
const num = (s) => parseFloat(String(s || "0").replace(/\s/g, "").replace(",", ".")) || 0;

/* Начало сезона: 1 сентября текущего года (если сейчас янв–авг — прошлого) */
export function seasonStart(now = new Date()) {
  const y = now.getMonth() + 1 >= 9 ? now.getFullYear() : now.getFullYear() - 1;
  return `${y}-09-01`;
}

export function loadPlan() {
  if (PLAN.ready) return Promise.resolve(PLAN);
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      PLAN.seasonStart = seasonStart();
      const get = (u) => fetch(u, u === CSV_PLAN ? {} : { headers: authHeader(), cache: "no-store", redirect: "error" }).then((r) => { if (!r.ok) throw new Error("таблица " + r.status); return r.text(); });
      const [tp, t1, t2] = await Promise.all([get(CSV_PLAN), get(WORKER + "/reports/1"), get(WORKER + "/reports/2")]);

      /* План: колонки-месяцы вида «9/1/2025» — берём номер месяца (год в шапке не важен) */
      const rows = parseCSV(tp);
      const hdr = rows.length ? Object.keys(rows[0]) : [];
      const mCols = hdr.map((h) => [h, /^(\d{1,2})\/1\/\d{4}$/.exec(h)]).filter(([, m]) => m).map(([h, m]) => [h, +m[1]]);
      PLAN.months = mCols.map(([, m]) => m);
      for (const r of rows) {
        const a = (r["Артикул поставщика"] || "").trim().toLowerCase();
        if (!a) continue;
        PLAN.group[a] ||= (r["Кратко"] || "").trim() || a;
        PLAN.disp[a] ||= (r["Артикул поставщика"] || "").trim();
        const p = (PLAN.plan[a] ||= {});
        for (const [h, m] of mCols) p[m] = (p[m] || 0) + num(r[h]);
      }

      /* Доп. артикулы групп (тот же товар под другим артикулом / в другом кабинете) */
      for (const [g, arts] of Object.entries(PLAN_EXTRA)) for (const a of arts) { PLAN.group[a.toLowerCase()] ||= g; PLAN.disp[a.toLowerCase()] ||= a; }

      /* Факт: только этот сезон и только артикулы групп плана — остальное не нужно */
      const from = PLAN.seasonStart;
      PLAN.lyStart = `${+from.slice(0, 4) - 1}${from.slice(4)}`;
      for (const [cab, txt] of [[1, t1], [2, t2]]) {
        for (const r of parseCSV(txt)) {
          const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(r["День"] || "");
          if (!m) continue;
          const day = `${m[3]}-${m[2]}-${m[1]}`;
          if (day > PLAN.factMax[cab]) PLAN.factMax[cab] = day;
          PLAN.factDays[cab].add(day);   /* этот день есть в ручном отчёте — API за него не берём */
          if (day < PLAN.lyStart) continue;
          const a = (r["Артикул поставщика"] || "").trim().toLowerCase();
          if (!a) continue;
          {
            const q = num(r["Заказано, шт."]);
            if (q) {
              const c = ((PLAN.all[a] ||= {})[day] ||= { q: 0, r: 0 });
              c.q += q;
              c.r += num(r["Сумма заказов минус комиссия WB, руб."]);
              PLAN.disp[a] ||= (r["Артикул поставщика"] || "").trim();
            }
          }
          if (day < from) continue;
          if (!PLAN.group[a]) continue;
          PLAN.disp[a] = (r["Артикул поставщика"] || "").trim();   /* как пишет WB (регистр) */
          const q = num(r["Заказано, шт."]);
          if (!q) continue;
          const f = (PLAN.fact[cab][a] ||= {});
          const c = (f[day] ||= { q: 0, r: 0 });
          c.q += q;
          c.r += num(r["Сумма заказов минус комиссия WB, руб."]);
        }
      }
      PLAN.ready = true;
      PLAN.error = null;
    } catch (e) {
      PLAN.error = e.message;
      inflight = null;   /* можно попробовать снова */
    }
    return PLAN;
  })();
  return inflight;
}
