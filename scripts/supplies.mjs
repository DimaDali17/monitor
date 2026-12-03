/* ══════════════════════════════════════════════════════════
   Поставки FBW → Telegram (ежечасно, вместе с проверкой FBS).
   supplies-api.wildberries.ru, токен «Поставки» (WB_SUP_KEY_n в воркере):
     POST /api/v1/supplies          — список (фильтр по датам и статусам)
     GET  /api/v1/supplies/{ID}     — детали: склад, количество, принято, причина отказа

   1) ⏰ Предупреждение: до 00:00 (МСК) дня, на который запланирована поставка, осталось 96 часов
      или меньше — пишем один раз по каждой поставке (статусы «Запланировано», «Отгрузка разрешена»).
   2) 🔄 Смена статуса поставки — пишем при каждом изменении. Первая проверка только запоминает статусы.
   3) 📦 Каждое утро (daily) — все поставки, до дня которых ≤ 96 ч, и сколько часов осталось,
      пока день поставки не прошёл (в сам день — «сегодня»).
   Память — .bot-state/sup.json.
   ══════════════════════════════════════════════════════════ */

export const SUPPLY_CABS = [1, 2];       /* ИП1 (Easyform) и ИП2 (EZFR) */
export const WARN_HOURS = 96;
const MIN_SUPPLY_NOTICE_QTY = 3;          /* единичные и мелкие поставки не уведомляем */
const HOST = "https://supplies-api.wildberries.ru";
const STATUS = { 1: "Не запланировано", 2: "Запланировано", 3: "Отгрузка разрешена", 4: "Идёт приёмка", 5: "Принято", 6: "Отгружено на воротах" };
const BOX = { 0: "без коробов", 1: "короба", 2: "короба", 5: "монопаллеты", 6: "суперсейф" };

const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const mskDate = (s) => { const t = Date.parse(s); if (!t) return "—"; const d = new Date(t + 3 * 3600e3); return `${String(d.getUTCDate()).padStart(2, "0")}.${String(d.getUTCMonth() + 1).padStart(2, "0")}`; };
const nf = (x) => Math.round(+x || 0).toLocaleString("ru-RU").replace(/ /g, " ");

export async function checkSupplies({ WORKER, authHeader, cabName, statePath, fs, now = Date.now(), daily = false }) {
  let state = { warned: {}, status: {} };
  try { state = { warned: {}, status: {}, ...JSON.parse(fs.readFileSync(statePath, "utf8")) }; } catch { /* первый запуск */ }
  const first = !state.ran;
  state.saleHalf ||= {};   /* уведомление о 50% поступления в продажу: один раз на поставку */
  state.saleProgress ||= {}; /* предыдущий уровень продажи для фиксации нового перехода через 50% */
  state.saleCursor ||= {}; /* ротация активных поставок, чтобы не опрашивать все детали разом */

  /* запрос через воркер; сетевой сбой, 429 и 5xx — до 3 попыток с паузой 10 и 30 с */
  const call = async (cab, method, url, body) => {
    const waits = [10000, 30000];
    for (let i = 0; ; i++) {
      let r, t;
      try {
        r = await fetch(`${WORKER}/?cab=${cab}&url=${encodeURIComponent(url)}`, {
          method, headers: { ...authHeader(), "X-Force": "1", "Content-Type": "application/json" },
          body: body ? JSON.stringify(body) : undefined,
        });
        if (r.status === 204) return null;
        t = await r.text();
      } catch (e) {
        if (i < waits.length) { await new Promise((ok) => setTimeout(ok, waits[i])); continue; }
        throw new Error("нет связи с воркером (" + e.message + ")");
      }
      if (r.ok) return t.trim() ? JSON.parse(t) : null;
      if ((r.status === 429 || r.status >= 500) && i < waits.length) { await new Promise((ok) => setTimeout(ok, waits[i])); continue; }
      throw new Error(`WB ${r.status}: ${t.slice(0, 150)}`);
    }
  };
  state.fails ||= {};   /* сколько проверок подряд кабинет не проверился */

  const warn = [], changed = [], saleReady = [], errors = [], remind = [];
  for (const cab of SUPPLY_CABS) {
    let list = [];
    try {
      /* поставки, созданные за последние 60 дней (активные — среди них) */
      const from = isoDay(now - 60 * 864e5), till = isoDay(now + 864e5);
      list = (await call(cab, "POST", `${HOST}/api/v1/supplies?limit=1000&offset=0`, { dates: [{ from, till, type: "createDate" }] })) || [];
      console.log(`${cabName(cab)}: поставки WB — API OK, записей: ${list.length}`);
    } catch (e) {
      state.fails[cab] = (state.fails[cab] || 0) + 1;
      console.log(`${cabName(cab)}: поставки WB — ошибка API: ${esc(e.message)}`);
      /* разовый сбой — молчим; пишем, только если не проверилось 3 раза подряд (≈3 часа) */
      if (state.fails[cab] >= 3) errors.push(`${cabName(cab)}: ${esc(e.message)} (уже ${state.fails[cab]} проверки подряд)`);
      continue;
    }
    state.fails[cab] = 0;
    /* Статус «Принято» не меняется, пока товары постепенно выходят в продажу.
       Детали проверяем по одной поставке за запуск и кабинету, по кругу. */
    const saleWatch = list.filter((s) => s.statusID === 5 && (s.supplyID || s.preorderID) && !state.saleHalf[`${cab}:${s.supplyID ? "s" : "p"}${s.supplyID || s.preorderID}`]);
    let salePick = null;
    if (saleWatch.length) {
      const prevKey = state.saleCursor[cab];
      const prevIndex = saleWatch.findIndex((s) => `${cab}:${s.supplyID ? "s" : "p"}${s.supplyID || s.preorderID}` === prevKey);
      const next = saleWatch[(prevIndex + 1 + saleWatch.length) % saleWatch.length];
      salePick = `${cab}:${next.supplyID ? "s" : "p"}${next.supplyID || next.preorderID}`;
    }
    for (const s of list) {
      const id = s.supplyID || s.preorderID;
      if (!id) continue;
      const key = `${cab}:${s.supplyID ? "s" : "p"}${id}`;
      const st = s.statusID;
      const prev = state.status[key];
      state.status[key] = st;
      let why = null;
      /* 1) до 00:00 МСК дня поставки ≤ 96 ч (supplyDate WB отдаёт как 00:00+03:00) */
      const t0 = Date.parse(s.supplyDate || "");
      const hours = t0 ? (t0 - now) / 3600e3 : null;
      if (t0 && hours > 0 && hours <= WARN_HOURS && [2, 3].includes(st) && !state.warned[key]) { state.warned[key] = isoDay(now); why = "warn"; }
      /* 2) смена статуса (не в первую проверку) */
      const statusChanged = !first && prev != null && prev !== st;
      /* 3) утренняя сводка: до дня поставки ≤ 96 ч или уже сегодня; кроме тех, о ком пишем прямо сейчас */
      const soon = daily && t0 && hours > -24 && hours <= WARN_HOURS && [2, 3].includes(st) && why !== "warn";
      const checkSaleProgress = st === 5 && key === salePick;
      if (!why && !statusChanged && !soon && !checkSaleProgress) continue;
      let det = {}, detailsOk = false;
      try {
        det = (await call(cab, "GET", `${HOST}/api/v1/supplies/${id}${s.supplyID ? "" : "?isPreorderID=true"}`)) || {};
        detailsOk = true;
        if (checkSaleProgress) state.saleCursor[cab] = key;
      } catch { /* без деталей */ }
      const supplyQty = Number(det.quantity ?? s.quantity ?? det.acceptedQuantity);
      if (Number.isFinite(supplyQty) && supplyQty < MIN_SUPPLY_NOTICE_QTY) continue;
      const no = s.supplyID ? `№${s.supplyID}` : `заказ №${s.preorderID}`;
      const wh = det.actualWarehouseName || det.warehouseName || "";
      const qty = det.quantity != null ? `${nf(det.quantity)} шт` : "";
      const base = `<b>${esc(cabName(cab))}</b> · поставка ${no}${wh ? ` → ${esc(wh)}` : ""}${qty ? `, ${qty}` : ""}${BOX[s.boxTypeID] ? `, ${BOX[s.boxTypeID]}` : ""}`;
      let saleHalfReached = false;
      if (st === 5 && detailsOk && !state.saleHalf[key] && det.acceptedQuantity != null && det.readyForSaleQuantity != null) {
        const accepted = Number(det.acceptedQuantity), ready = Number(det.readyForSaleQuantity);
        const reached = accepted > 0 && ready >= 0 && ready * 2 >= accepted;
        const prevProgress = state.saleProgress[key];
        const crossed = !!prevProgress && Number(prevProgress.accepted) > 0 && Number(prevProgress.ready) * 2 < Number(prevProgress.accepted) && reached;
        if (reached) {
          state.saleHalf[key] = isoDay(now);
          delete state.saleProgress[key];
          if (crossed) {
            saleHalfReached = true;
            const progress = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(ready / accepted * 100);
            if (!statusChanged) saleReady.push(`${base}\n🔔 В продаже ${nf(ready)} из ${nf(accepted)} принятых шт (${progress}%; порог уведомления — 50%)`);
          }
        } else state.saleProgress[key] = { accepted, ready };
      }
      if (soon) {
        const left = hours <= 0 ? "<b>сегодня</b>" : `осталось <b>${Math.floor(hours)} ч</b>${hours >= 24 ? ` (${Math.floor(hours / 24)} дн. ${Math.floor(hours % 24)} ч)` : ""}`;
        remind.push({ t0, text: `${base}\nплановая дата ${mskDate(s.supplyDate)} — ${left} · ${esc(STATUS[st] || st)}` });
      }
      if (why === "warn") {
        const d = Math.floor(hours / 24), h = Math.floor(hours % 24);
        warn.push(`${base}\nплановая дата ${mskDate(s.supplyDate)} — осталось ${d ? `${d} дн. ` : ""}${h} ч · ${esc(STATUS[st] || st)}`);
      }
      if (statusChanged) {
        const extra = [
          st === 5 && det.acceptedQuantity != null ? `· принято ${nf(det.acceptedQuantity)}${det.quantity != null ? ` из ${nf(det.quantity)}` : ""} шт` : "",
          st === 5 && det.unloadingQuantity != null ? `· на раскладке ${nf(det.unloadingQuantity)} шт` : "",
          st === 5 && det.readyForSaleQuantity != null ? `· в продаже ${nf(det.readyForSaleQuantity)} шт` : "",
          saleHalfReached ? `· 🔔 поступило в продажу не менее половины принятого количества (${nf(det.readyForSaleQuantity)} из ${nf(det.acceptedQuantity)} шт)` : "",
          det.discrepancies ? `· расхождение ${nf(det.discrepancies)} шт` : "",
          det.rejectReason ? `· ❗ ${esc(det.rejectReason)}` : "",
          s.supplyDate ? `· плановая дата ${mskDate(s.supplyDate)}` : "",
        ].filter(Boolean).join("\n");
        changed.push(`${base}\n${esc(STATUS[prev] || prev)} → <b>${esc(STATUS[st] || st)}</b>${extra ? `\n${extra}` : ""}`);
      }
    }
  }

  /* память: предупреждения старше 30 дней забываем */
  const cut = isoDay(now - 30 * 864e5);
  for (const [k, d] of Object.entries(state.warned)) if (d < cut) delete state.warned[k];
  state.ran = isoDay(now);
  fs.mkdirSync(statePath.replace(/\/[^/]*$/, ""), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state));

  const out = [];
  if (warn.length) out.push(`⏰ <b>До поставки ${WARN_HOURS} ч или меньше</b> (считаем до 00:00 дня поставки)\n\n` + warn.join("\n\n"));
  if (remind.length) out.push(`📦 <b>Поставки в ближайшие ${WARN_HOURS} ч</b> (до 00:00 дня поставки)\n\n` + remind.sort((a, b) => a.t0 - b.t0).map((x) => x.text).join("\n\n"));
  if (saleReady.length) out.push(`✅ <b>Поставка поступила в продажу</b>\n\n` + saleReady.join("\n\n"));
  if (changed.length) out.push(`🔄 <b>Статус поставки изменился</b>\n\n` + changed.join("\n\n"));
  /* устойчивую ошибку (например, нет токена) — не чаще раза в день */
  if (errors.length && state.errDay !== isoDay(now)) {
    out.push(`⚠️ Поставки: не удалось проверить — ${errors.join("; ")}`);
    state.errDay = isoDay(now);
    fs.writeFileSync(statePath, JSON.stringify(state));
  }
  return out;   /* каждое — отдельным сообщением; пусто — молчим */
}

