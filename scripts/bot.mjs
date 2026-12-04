/* ══════════════════════════════════════════════════════════
   Бот-оповещения в Telegram на тех же расчётах, что монитор.
   Запускается по расписанию в GitHub Actions (.github/workflows/bot.yml).

   node scripts/bot.mjs morning  — сводка за вчера + «срочно на ВБ» (дефицит) + «закончилось на FBS»
   node scripts/bot.mjs fbs      — только «закончилось на FBS» (каждый час 4:00–0:00 МСК)
   node scripts/bot.mjs drop     — резкое падение заказов сегодня к этому часу
   node scripts/bot.mjs urgent    — только «Срочно на ВБ» (в morning входит)
   node scripts/bot.mjs supplies  — только поставки (в fbs/morning/drop входит — каждый час)
   node scripts/bot.mjs penalties — только «Удержания и замеры WB» (в morning входит)

   «Закончилось на FBS»: бот помнит остатки прошлой проверки (файл BOT_STATE,
   между запусками его хранит кэш GitHub) и пишет, только если на обязательном
   складе было > 0, а стало 0. Первая проверка — молча запоминает остатки.

   Секреты (GitHub → Settings → Secrets and variables → Actions):
     DASH_PASSWORD  пароль от монитора (бот входит через воркер, как человек)
     TG_BOT_TOKEN   токен Telegram-бота
     TG_CHAT_ID     куда слать (id группы; несколько — через запятую)
   ══════════════════════════════════════════════════════════ */

/* Окружение браузера, которого нет в Node: память вместо localStorage */
const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
  key: (i) => [...mem.keys()][i] ?? null,
  get length() { return mem.size; },
};
globalThis.location = { reload() { throw new Error("Сессия истекла — проверьте DASH_PASSWORD"); } };

const MODE = process.argv[2] || "morning";
const { DASH_PASSWORD, TG_BOT_TOKEN, TG_CHAT_ID } = process.env;
if (!DASH_PASSWORD || !TG_BOT_TOKEN || !TG_CHAT_ID) {
  console.error("Нужны секреты DASH_PASSWORD, TG_BOT_TOKEN, TG_CHAT_ID");
  process.exit(1);
}

const { login } = await import("../js/api/auth.js");
const { loadExternal, setRawScope, getStocksForArt, getStocksForSz, artGroup } = await import("../js/api/sheets.js");
const { loadWB, cardByNm } = await import("../js/api/wb.js");
const { WORKER } = await import("../js/config.js");
const { authHeader } = await import("../js/api/auth.js");
const { checkPenalties } = await import("./penalties.mjs");
const { checkSupplies } = await import("./supplies.mjs");
const { loadOZ } = await import("../js/api/ozon.js");
const { D, VM, cabName } = await import("../js/state.js");
const { buildVM } = await import("../js/vm.js");
const { defTbl, statusKey } = await import("../js/render/deficit.js");
const { fbsRows } = await import("../js/render/stocks.js");
const { whRequired, ozBase, isStopped, isStoppedSize, STOP_LIST } = await import("../js/fbsRules.js");   /* isStopped — «стоп» во вкладке правил: в Telegram не пишем */
const { wbPrice, ozRev } = await import("../js/utils.js");
const fs = await import("node:fs");
const STATE = process.env.BOT_STATE || ".bot-state/fbs.json";
const NOTICE_STATE = STATE.replace(/[^/]*$/, "notices.json");
let sentNotices = {};
try { sentNotices = JSON.parse(fs.readFileSync(NOTICE_STATE, "utf8")).sent || {}; } catch { /* первый запуск */ }

const mskDay = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
const textHash = (s) => {
  let h = 2166136261;
  for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0).toString(36);
};
const alreadySent = (key) => !!sentNotices[key];
const NOTICE_COOLDOWN = 24 * 3600e3;
const recentlySent = (key) => {
  const at = Date.parse(sentNotices[key] || "");
  return Number.isFinite(at) && Date.now() - at < NOTICE_COOLDOWN;
};
const technicalNoticeKey = (text) => "technical:" + String(text)
  .replace(/не загружается уже \d+ проверки подряд/, "не загружается")
  .replace(/Сделано \d+ попытки за ~\d+ с\.?/, "попытки исчерпаны")
  .replace(/requestId["=: ]+[^,\s}]+/gi, "requestId")
  .replace(/\s+/g, " ").trim();
function rememberSent(key) {
  const today = mskDay();
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - 90 * 864e5).toISOString().slice(0, 10);
  sentNotices[key] = new Date().toISOString();
  for (const [k, d] of Object.entries(sentNotices)) if (d < cutoff) delete sentNotices[k];
  fs.mkdirSync(NOTICE_STATE.replace(/\/[^/]*$/, ""), { recursive: true });
  fs.writeFileSync(NOTICE_STATE, JSON.stringify({ sent: sentNotices }));
}

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const MAX_LINES = 15;   /* в одном блоке; остальное — «и ещё N» */
const cap = (arr) => arr.length > MAX_LINES ? [...arr.slice(0, MAX_LINES), `…и ещё ${arr.length - MAX_LINES}`] : arr;

async function send(text) {
  const post = (chat, body) => fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chat, disable_web_page_preview: true, ...body }),
  });
  for (const chat of TG_CHAT_ID.split(",").map((s) => s.trim()).filter(Boolean)) {
    let r = await post(chat, { text: text.slice(0, 4000), parse_mode: "HTML" });
    if (!r.ok) {
      const err = await r.text();
      console.error("Telegram не принял HTML:", r.status, err);
      /* запасной путь: тот же текст без разметки — лучше некрасиво, чем ничего */
      const plain = text.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      r = await post(chat, { text: plain.slice(0, 4000) });
      if (!r.ok) { console.error("Telegram не принял и простой текст:", r.status, await r.text()); process.exitCode = 1; return false; }
    }
  }
  return true;
}

/* Кабинет: загрузить, применить «кабинетный» пул сырья (как в мониторе), построить вьюмодель */
function prepare(n) {
  const d = D[n];
  if (!d) return null;
  if (d.isOz) setRawScope(null);
  else {
    const s = new Set();
    for (const r of d.stocks || []) s.add(r.supplierArticle);
    for (const o of d.allOrders || []) s.add(o.supplierArticle);
    for (const k of Object.keys(d.fbs || {})) s.add(k.split(" · ")[0]);
    setRawScope(s);
  }
  VM[n] = buildVM(n);
  return VM[n];
}

const problems = [];
if (process.env.BOT_FAKE) {
  /* только для проверки: подставные данные вместо загрузки (node scripts/bot.mjs … с BOT_FAKE=путь) */
  await (await import(process.env.BOT_FAKE)).default({ D });
} else {
  await login(DASH_PASSWORD);
  await loadExternal();
  /* Загрузка кабинета: сбой сети («fetch failed») — ещё 2 попытки через 15 и 45 с.
     Не загрузился и так — пишем, только если не загружается 3 запуска подряд (≈3 часа), не чаще раза в день.
     Память — .bot-state/load.json */
  const LOAD_STATE = (process.env.BOT_STATE || ".bot-state/fbs.json").replace(/[^/]*$/, "load.json");
  let ls = { fails: {}, errDay: {} };
  try { ls = { fails: {}, errDay: {}, ...JSON.parse(fs.readFileSync(LOAD_STATE, "utf8")) }; } catch { /* первый запуск */ }
  const mskDay = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);
  const tryLoad = async (key, name, fn) => {
    const waits = [15000, 45000];
    for (let i = 0; ; i++) {
      try { await fn(); ls.fails[key] = 0; return; }
      catch (e) {
        if (i < waits.length) { await new Promise((ok) => setTimeout(ok, waits[i])); continue; }
        ls.fails[key] = (ls.fails[key] || 0) + 1;
        console.log(`${name}: не загрузился (${ls.fails[key]} подряд) — ${e.message}`);
        if (ls.fails[key] >= 3 && ls.errDay[key] !== mskDay) {
          problems.push(`⚠️ ${name}: не загружается уже ${ls.fails[key]} проверки подряд — ${esc(e.message)}`);
          ls.errDay[key] = mskDay;
        }
        return;
      }
    }
  };
  for (const n of [1, 2]) await tryLoad(`wb${n}`, cabName(n), () => loadWB(n, {}));
  if (!["drop", "penalties", "urgent", "supplies"].includes(MODE)) await tryLoad("oz", "Ozon", () => loadOZ({}));
  try { fs.mkdirSync(LOAD_STATE.replace(/\/[^/]*$/, ""), { recursive: true }); fs.writeFileSync(LOAD_STATE, JSON.stringify(ls)); } catch { /* не страшно */ }
}

const msgs = [];   /* каждое — отдельным сообщением в Telegram */

if (MODE === "morning") {
  /* ── Сводка за вчера: заказы и сумма по кабинетам (как «Вчера» в мониторе),
     сравнение со средним за 7 полных дней, три лидера по штукам ── */
  const rub = (x) => Math.round(x).toLocaleString("ru-RU").replace(/\u00a0/g, " ") + " ₽";
  const lines = [], top = {};
  let totC = 0, totR = 0;
  for (const n of [1, 2, 3]) {
    const d = D[n];
    if (!d) continue;
    const price = d.isOz ? ozRev : wbPrice;
    const y = d.yestO || [];
    const yC = y.length, yR = y.reduce((a, o) => a + price(o), 0);
    totC += yC; totR += yR;
    lines.push(`${esc(cabName(n))}: ${yC} зак. · ${rub(yR)}`);
    for (const o of y) {
      if (d.isOz) for (const p of o.products || []) { const a = ozBase(p.offer_id); if (!isStopped(a, 3)) top[a] = (top[a] || 0) + (p.quantity || 1); }
      else if (!isStopped(o.supplierArticle, n)) top[o.supplierArticle] = (top[o.supplierArticle] || 0) + (o.quantity || 1);
    }
  }
  if (lines.length) {
    const yISO = new Date(Date.now() + 3 * 3600e3 - 864e5).toISOString().slice(0, 10);
    const yDate = yISO.slice(5, 10).split("-").reverse().join(".");
    const lead = Object.entries(top).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([a, q]) => `${esc(a)} — ${q}`);
    msgs.push({ link: false, dedupeKey: `orders:${yISO}`, text: `📊 <b>Заказы за ${yDate}</b>\n\n` + lines.join("\n") +
      `\n<b>Всего: ${totC} зак. · ${rub(totR)}</b>` +
      (lead.length ? `\n\nТоп: ` + lead.join(", ") : "") });
  }

}

/* ── Недельная сводка: по понедельникам в 10:00 (вместе с morning) или вручную режимом weekly.
   Прошлая неделя пн–вс против позапрошлой: заказы и сумма (после СПП, как в ежедневной сводке),
   вердикт по сумме (±10%), лидеры по штукам, рост/просадка групп «Кратко» (от 50 заказов за неделю). ── */
const mskNow = new Date(Date.now() + 3 * 3600e3);
if ((MODE === "morning" && mskNow.getUTCDay() === 1) || MODE === "weekly") {
  const WEEK_TREND = 10, GROUP_MIN = 50;
  const rubM = (x) => x >= 1e6 ? (x / 1e6).toLocaleString("ru-RU", { maximumFractionDigits: 2 }) + " млн ₽"
    : Math.round(x / 1000).toLocaleString("ru-RU").replace(/\u00a0/g, " ") + " тыс ₽";
  const nfw = (x) => Math.round(x).toLocaleString("ru-RU").replace(/\u00a0/g, " ");
  const pctCh = (a, b) => (b > 0 ? Math.round(((a - b) / b) * 100) : null);
  const arrow = (p) => (p == null ? "" : p > 0 ? `▲ +${p}%` : p < 0 ? `▼ −${-p}%` : "→ 0%");
  const dISO = (msAgo) => new Date(mskNow.getTime() - msAgo).toISOString().slice(0, 10);
  /* прошлая неделя: пн…вс перед текущим понедельником (для weekly в другой день — последняя полная неделя) */
  const sinceMon = (mskNow.getUTCDay() + 6) % 7;                    /* сколько дней прошло с понедельника */
  const curFrom = dISO((sinceMon + 7) * 864e5), curTo = dISO((sinceMon + 1) * 864e5);
  const prvFrom = dISO((sinceMon + 14) * 864e5), prvTo = dISO((sinceMon + 8) * 864e5);
  const ddmm = (d) => d.slice(8, 10) + "." + d.slice(5, 7);
  const lines = [], arts = { cur: {}, prv: {} }, grp = { cur: {}, prv: {} };
  let T = { cur: { c: 0, r: 0 }, prv: { c: 0, r: 0 } };
  for (const n of [1, 2, 3]) {
    const d = D[n];
    if (!d) continue;
    const price = d.isOz ? ozRev : wbPrice;
    const dayOf = (o) => (d.isOz ? (o.created_at || o.in_process_at || "") : (o.date || "")).slice(0, 10);
    const sum = { cur: { c: 0, r: 0 }, prv: { c: 0, r: 0 } };
    for (const o of d.allOrders || []) {
      const day = dayOf(o);
      const w = day >= curFrom && day <= curTo ? "cur" : day >= prvFrom && day <= prvTo ? "prv" : null;
      if (!w) continue;
      sum[w].c++; sum[w].r += price(o);
      const items = d.isOz ? (o.products || []).map((p) => [ozBase(p.offer_id), p.quantity || 1]) : [[o.supplierArticle, o.quantity || 1]];
      for (const [a, q] of items) {
        if (!a || isStopped(a, n)) continue;
        arts[w][a] = (arts[w][a] || 0) + q;
        const g = artGroup(a)?.kratko;
        if (g) grp[w][g] = (grp[w][g] || 0) + q;
      }
    }
    T.cur.c += sum.cur.c; T.cur.r += sum.cur.r; T.prv.c += sum.prv.c; T.prv.r += sum.prv.r;
    const ar = arrow(pctCh(sum.cur.r, sum.prv.r));
    lines.push(`${esc(cabName(n))}: ${nfw(sum.cur.c)} зак. · ${rubM(sum.cur.r)}${ar ? ` (${ar})` : ""}`);
  }
  if (lines.length && T.cur.c) {
    const ch = pctCh(T.cur.r, T.prv.r);
    const verdict = ch == null ? "" : ch >= WEEK_TREND ? "🚀 <b>Газуем</b>" : ch <= -WEEK_TREND ? "🛑 <b>Тормозим</b>" : "🚗 <b>Катимся ровно</b>";
    const lead = Object.entries(arts.cur).sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([a, q], i) => `${i + 1}. <code>${esc(a)}</code> — ${nfw(q)}${arts.prv[a] ? ` (${arrow(pctCh(q, arts.prv[a]))})` : ""}`);
    const gch = Object.entries(grp.cur).filter(([g, q]) => q >= GROUP_MIN && grp.prv[g] >= GROUP_MIN)
      .map(([g, q]) => [g, pctCh(q, grp.prv[g])]).filter(([, p]) => p != null);
    const up = gch.filter(([, p]) => p > 0).sort((a, b) => b[1] - a[1]).slice(0, 2).map(([g, p]) => `${esc(g)} ${arrow(p)}`);
    const dn = gch.filter(([, p]) => p < 0).sort((a, b) => a[1] - b[1]).slice(0, 2).map(([g, p]) => `${esc(g)} ${arrow(p)}`);
    msgs.push({ link: false, dedupeKey: `weekly:${curFrom}:${curTo}`, text: `📅 <b>Неделя ${ddmm(curFrom)}–${ddmm(curTo)}</b>\n\n` + lines.join("\n") +
      `\n<b>Всего: ${nfw(T.cur.c)} зак. · ${rubM(T.cur.r)}</b>${ch != null ? ` (${arrow(ch)} к ${ddmm(prvFrom)}–${ddmm(prvTo)})` : ""}` +
      `\nВ среднем ${rubM(T.cur.r / 7)} в день` +
      (verdict ? `\n\n${verdict}` : "") +
      (lead.length ? `\n\nЛидеры (шт, к прошлой неделе):\n` + lead.join("\n") : "") +
      (up.length ? `\n\nСильнее всех выросли: ` + up.join(", ") : "") +
      (dn.length ? `\nСильнее всех просели: ` + dn.join(", ") : "") });
  }
}

if (MODE === "morning" || MODE === "urgent") {
  /* ── 2. Срочно на ВБ: запаса FBW+FBS меньше URGENT_DAYS дней. Только то, что есть чем пополнить
     (СГП или сырьё) — остальное в сообщение не идёт. Коротко: артикул и дни. ── */
  const URGENT_DAYS = 7;
  const urgent = [];
  for (const n of [1, 2]) {
    if (!prepare(n)) continue;
    const rows = defTbl(n, { rowsOnly: true })
      .filter((r) => !isStopped(r.art, n) && r.o7 > 0 && Math.round(r.dr) >= 1 && r.dStock != null && r.dStock < URGENT_DAYS && (r.sgp || 0) + (r.raw || 0) > 0)
      .sort((a, b) => (a.dStock ?? 0) - (b.dStock ?? 0));
    if (!rows.length) continue;
    const lines = rows.map((r) => `• <code>${esc(r.art)}</code> — ${r.dStock} дн.`);
    urgent.push(`\n<b>${cabName(n)}</b>\n` + cap(lines).join("\n"));
  }
  if (urgent.length) {
    const text = `🔥 <b>Срочно на ВБ</b> (запаса меньше ${URGENT_DAYS} дн.)\n` + urgent.join("\n");
    msgs.push({ link: false, dedupeKey: `urgent:${mskDay()}:${textHash(text)}`, text });
  }
}

if (MODE === "morning" || MODE === "fbs") {
  /* ── 3. Закончилось на FBS: на обязательном складе было > 0 — стало 0 ── */
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch { /* первый запуск */ }
  const next = { at: new Date().toISOString(), cabs: { ...(prev?.cabs || {}) }, zero: { ...(prev?.zero || {}) } };
  const gone = [], again = [], weekLeft = [];
  /* Понедельник 10:00 (morning) — итог недели по FBS: что так и не пополнили. После итога про это молчим. */
  const isMonMorning = MODE === "morning" && new Date(Date.now() + 3 * 3600e3).getUTCDay() === 1;
  const FBS_MIN_HAVE = 10;  /* меньше 10 шт СГП + сырья у размера — пополнять толком нечем, не пишем */
  const REPEAT_H = 23.5;   /* «сутки» — с запасом на то, что запуски идут в начале часа с разбросом */
  for (const n of [1, 2, 3]) {
    if (!D[n] || !prepare(n)) continue;           /* кабинет не загрузился — помним прошлое */
    const { rows, whList } = fbsRows(n);
    const snap = {};
    for (const r of rows) {
      if (!r.rule || r.rule.rule === "none") continue;
      if (n === 3) { snap[`${r.art}||всего`] = r.fbs || 0; continue; }
      const units = r.sizes ? r.sizes.filter((x) => x.st !== "nodem") : [{ sz: "", wh: r.wh }];
      for (const u of units) for (const w of whList) if (whRequired(r.rule.rule, w, n)) snap[`${r.art}|${u.sz}|${w}`] = u.wh[w] || 0;
    }
    const old = prev?.cabs?.[n];
    const sum = (o) => Object.values(o || {}).reduce((a, b) => a + b, 0);
    const fbsIssue = (D[n].issues || []).find((x) => /остатки/i.test(x.what || "") && /FBS|product\/info\/stocks/i.test(`${x.what || ""} ${x.effect || ""}`));
    const apiFbsTotal = sum(D[n].fbs || {});
    if (n === 3 && !fbsIssue) {
      next.ozonFbsZeroBaseline = true;
      if (!prev?.ozonFbsZeroBaseline && apiFbsTotal === 0) {
        /* Однократно заменяем старый снимок новой базой: он мог застыть,
           пока предыдущая версия бота берегла старые остатки при нулевом API-ответе. */
        next.cabs[n] = snap;
        next.zero[n] = {};
        continue;
      }
    }
    if (old && sum(old) > 0 && sum(snap) === 0) {   /* всё разом в ноль — скорее сбой загрузки FBS */
      const message = fbsIssue?.why
        ? `⚠️ ${cabName(n)}: остатки FBS не удалось проверить — ${esc(fbsIssue.why)}. Предыдущий снимок сохранён.`
        : apiFbsTotal === 0
        ? `⚠️ ${cabName(n)}: API вернул 0 шт FBS при ненулевом прошлом снимке. Предыдущие данные сохранены, проверка пропущена.`
        : `⚠️ ${cabName(n)}: по правилам не осталось позиций FBS для проверки. Предыдущие данные сохранены.`;
      if (fbsIssue) {
        problems.push(message);
        continue;
      }
      if (!(n === 3 && apiFbsTotal === 0 && prev?.ozonFbsZeroBaseline)) {
        problems.push(message);
        continue;
      }
    }
    next.cabs[n] = snap;
    if (!old) continue;
    /* Память о нулях: ключ → { since: когда стал 0, last: когда последний раз писали,
       al: писали ли вообще, reps: сколько было повторов, wk: попал в итог недели }.
       Стал 0 — пишем сразу. Через сутки всё ещё 0 — ОДИН повтор. Дальше молчим; в понедельник 10:00 —
       итог «так и не пополнили», после него молчим совсем. Пополнили (>0) или правило/спрос пропали — забываем. */
    const zm = (next.zero[n] ||= {});
    const nowMs = Date.now(), nowIso = new Date(nowMs).toISOString();
    const byArt = {}, rep = {}, wk = {};
    const EPOCH = new Date(0).toISOString();
    for (const [k, q] of Object.entries(snap)) {
      if (q > 0) { delete zm[k]; continue; }
      const [art, sz, w] = k.split("|");
      if (isStopped(art, n) || isStoppedSize(art, sz, n)) { delete zm[k]; continue; }   /* стоп-артикул или стоп-размер — молчим */
      /* Пополнить нечем: СГП + сырьё у размера меньше FBS_MIN_HAVE шт (1–2 шт, ноль и минусы считаем как 0) —
         не пишем ни «закончилось», ни повтор. Ноль запоминаем; как только станет ≥ FBS_MIN_HAVE,
         а на FBS всё ещё 0 — сразу придёт повтор. */
      const have = sz && n !== 3 ? getStocksForSz(art, sz) : getStocksForArt(art);
      if ((+have.sgp || 0) + (+have.raw || 0) < FBS_MIN_HAVE) {
        if (!zm[k]) zm[k] = { since: old[k] > 0 ? nowIso : null, last: new Date(0).toISOString() };
        else zm[k].last = new Date(0).toISOString();
        continue;
      }
      const z = zm[k];
      if (z) {   /* старые записи (до этой версии): писали ли и был ли уже повтор — восстанавливаем по датам */
        if (z.al == null) z.al = !!z.since && z.last !== EPOCH;
        if (z.reps == null) z.reps = z.al && Date.parse(z.last) - Date.parse(z.since) >= REPEAT_H * 3600e3 ? 1 : 0;
      }
      const daysZ = (x) => (x.since ? Math.floor((nowMs - Date.parse(x.since)) / 864e5) : null);
      if (old[k] > 0) {                                   /* только что закончилось */
        zm[k] = { since: nowIso, last: nowIso, al: true, reps: 0 };
        ((byArt[art] ||= {})[w] ||= []).push(sz);
      } else if (!z) {
        zm[k] = { since: null, last: nowIso, al: false, reps: 0 };   /* был 0 ещё до этой функции: с какого дня — не знаем; сутки считаем с сейчас */
      } else if (z.wk) {
        /* уже было в итоге недели — больше не напоминаем */
      } else if (isMonMorning && z.al && (z.reps >= 1 || nowMs - Date.parse(z.last) >= REPEAT_H * 3600e3)) {
        z.wk = true;                                       /* итог недели: так и не пополнили — и забываем */
        ((wk[art] ||= {})[w] ||= []).push({ sz, days: daysZ(z) });
      } else if (z.reps < 1 && nowMs - Date.parse(z.last) >= REPEAT_H * 3600e3) {
        z.last = nowIso; z.al = true; z.reps = (z.reps || 0) + 1;      /* один повтор через сутки */
        ((rep[art] ||= {})[w] ||= []).push({ sz, days: daysZ(z) });
      }
    }
    for (const k of Object.keys(zm)) if (!(k in snap)) delete zm[k];
    const lines = Object.entries(byArt).map(([art, ws]) => {
      if (n === 3) return `• <code>${esc(art)}</code> — FBS 0`;
      const where = Object.entries(ws).map(([w, szs]) => szs.filter(Boolean).length ? `${w} (${szs.map(esc).join(", ")})` : w).join(", ");
      return `• <code>${esc(art)}</code> — ${where}`;
    });
    if (lines.length) gone.push(`\n<b>${cabName(n)}</b>\n` + cap(lines).join("\n"));
    const rlines = Object.entries(rep).map(([art, ws]) => {
      const dmax = Math.max(0, ...Object.values(ws).flat().map((x) => x.days || 0));
      const ago = dmax >= 1 ? ` · 0 уже ${dmax} дн.` : "";
      if (n === 3) return `• <code>${esc(art)}</code> — FBS 0${ago}`;
      const where = Object.entries(ws).map(([w, xs]) => xs.some((x) => x.sz) ? `${w} (${xs.map((x) => esc(x.sz)).join(", ")})` : w).join(", ");
      return `• <code>${esc(art)}</code> — ${where}${ago}`;
    });
    if (rlines.length) again.push(`\n<b>${cabName(n)}</b>\n` + cap(rlines).join("\n"));
    const wlines = Object.entries(wk).map(([art, ws]) => {
      const dmax = Math.max(0, ...Object.values(ws).flat().map((x) => x.days || 0));
      const ago = dmax >= 1 ? ` · 0 уже ${dmax} дн.` : "";
      if (n === 3) return `• <code>${esc(art)}</code> — FBS 0${ago}`;
      const where = Object.entries(ws).map(([w, xs]) => xs.some((x) => x.sz) ? `${w} (${xs.map((x) => esc(x.sz)).join(", ")})` : w).join(", ");
      return `• <code>${esc(art)}</code> — ${where}${ago}`;
    });
    if (wlines.length) weekLeft.push(`\n<b>${cabName(n)}</b>\n` + cap(wlines).join("\n"));
  }
  fs.mkdirSync(STATE.replace(/\/[^/]*$/, ""), { recursive: true });
  fs.writeFileSync(STATE, JSON.stringify(next));
  if (gone.length) msgs.push(`🔴 <b>Закончилось на FBS</b>\n` + gone.join("\n"));
  if (again.length) msgs.push(`🔁 <b>Повтор: всё ещё 0 на FBS</b> (прошли сутки с сообщения, не пополнили)\n` + again.join("\n"));
  if (weekLeft.length) msgs.push(`📋 <b>Итог недели: так и не пополнили FBS</b>\n` + weekLeft.join("\n") + `\n\nБольше про эти позиции не напоминаем — до следующего обнуления.`);
}

if (MODE === "drop") {
  /* ── 5. Падение заказов: сегодня к этому часу против среднего за 7 прошлых дней к тому же часу.
     Даты заказов WB — московское время без пояса, сравниваем строками. ── */
  const msk = new Date(Date.now() + 3 * 3600e3).toISOString();       /* «сейчас» по Москве */
  const today = msk.slice(0, 10), hhmm = msk.slice(11, 16);
  const days = [...Array(7)].map((_, i) => new Date(Date.now() + 3 * 3600e3 - (i + 1) * 864e5).toISOString().slice(0, 10));
  const MIN_EXPECTED = 6;    /* артикул обычно продаёт к этому часу хотя бы столько */
  const DROP = 0.4;          /* сегодня ≤ 40% от обычного — тревога */

  const drops = [];
  for (const n of [1, 2]) {
    const d = D[n];
    if (!d) continue;
    const cnt = {};   /* арт → { day → шт к этому часу } */
    let totToday = 0, totPast = 0;
    for (const o of d.allOrders || []) {
      const day = (o.date || "").slice(0, 10), t = (o.date || "").slice(11, 16);
      if (t > hhmm) continue;
      if (day !== today && !days.includes(day)) continue;
      const q = o.quantity || 1;
      ((cnt[o.supplierArticle] ||= {})[day] = (cnt[o.supplierArticle][day] || 0) + q);
      if (day === today) totToday += q; else totPast += q;
    }
    const lines = [];
    for (const [art, byDay] of Object.entries(cnt)) {
      const expected = days.reduce((s, dd) => s + (byDay[dd] || 0), 0) / 7;
      const now = byDay[today] || 0;
      if (expected >= MIN_EXPECTED && now <= expected * DROP && !isStopped(art, n)) lines.push({ art, now, expected });
    }
    lines.sort((a, b) => b.expected - a.expected);
    const avgTot = totPast / 7;
    const cabDrop = avgTot >= 20 && totToday <= avgTot * (1 - 0.3);   /* весь кабинет −30% и больше */
    if (!lines.length && !cabDrop) continue;
    drops.push(`<b>${cabName(n)}</b>` +
      (cabDrop ? ` — всего ${totToday} заказов против обычных ~${Math.round(avgTot)} (${Math.round((totToday / avgTot - 1) * 100)}%)` : "") +
      (lines.length ? "\n" + cap(lines.map((x) => `• <code>${esc(x.art)}</code> — ${x.now} вместо обычных ~${Math.round(x.expected)}`)).join("\n") : ""));
  }
  if (drops.length) msgs.push({
    link: false,
    /* Срабатывает при :00 и :30: сохраняем только первое уведомление за день. */
    dedupeKey: `drop:${today}`,
    text: `📉 <b>Заказы упали — сегодня к ${hhmm}</b>\nСравнение со средним за 7 дней к тому же часу. Проверьте карточку, цену, остатки по размерам.\n\n` + drops.join("\n\n"),
  });
}

/* ── Удержания и замеры WB (габариты, замеры склада, подмены, самовыкупы, маркировка) — раз в день ── */
if ((MODE === "morning" || MODE === "penalties") && !process.env.BOT_FAKE) {
  const artOf = (cab, nm) => {
    const c = cardByNm(cab, nm);
    if (c && c.supplierArticle) return c.supplierArticle;
    const o = ((D[cab] && D[cab].allOrders) || []).find((x) => String(x.nmId) === String(nm));
    return o ? o.supplierArticle : null;
  };
  try {
    const result = await checkPenalties({ WORKER, authHeader, cabName, artOf, skip: (cab, a) => !!a && isStopped(a, cab), fs, statePath: (process.env.BOT_STATE || ".bot-state/fbs.json").replace(/[^/]*$/, "pen.json") });
    const day = mskDay();
    const eventMarker = `penalties-events:${day}`;
    if (result.noNew) {
      if (!alreadySent(eventMarker)) msgs.push({ link: false, dedupeKey: `penalties-empty:${day}`, text: result.text });
    } else {
      const eventful = result.text.includes("новое за ");
      msgs.push({
        link: false,
        dedupeKey: `penalties:${day}:${textHash(result.text)}`,
        rememberKeys: eventful ? [eventMarker] : [],
        text: result.text,
      });
    }
  } catch (e) {
    problems.push(`⚠️ Удержания и замеры: проверка не удалась — ${esc(e.message)}`);
  }
}

/* ── Поставки FBW: за 96 ч до дня поставки + смена статуса (каждый час) ── */
if (["morning", "fbs", "drop", "supplies"].includes(MODE) && !process.env.BOT_FAKE) {
  try {
    const out = await checkSupplies({ WORKER, authHeader, cabName, fs, statePath: (process.env.BOT_STATE || ".bot-state/fbs.json").replace(/[^/]*$/, "sup.json"), daily: MODE === "morning" || MODE === "supplies" });
    for (const text of out) msgs.push({ link: false, dedupeKey: `supplies:${mskDay()}:${textHash(text)}`, text });
  } catch (e) {
    problems.push(`⚠️ Поставки: проверка не удалась — ${esc(e.message)}`);
  }
}

if (problems.length) {
  const fresh = problems
    .map((text) => ({ text, key: technicalNoticeKey(text) }))
    .filter((x) => !recentlySent(x.key));
  if (fresh.length) msgs.push({
    link: false,
    dedupeKeys: fresh.map((x) => x.key),
    text: fresh.map((x) => x.text).join("\n"),
  });
}

if (!msgs.length) {
  console.log("Нечего сообщать — молчим");
} else {
  for (const m of msgs) {
    const { text, link = true, dedupeKey, dedupeKeys = [], rememberKeys = [] } = typeof m === "string" ? { text: m } : m;
    if (dedupeKey && alreadySent(dedupeKey)) {
      console.log(`Повтор уведомления пропущен: ${dedupeKey}`);
      continue;
    }
    const freshKeys = dedupeKeys.filter((key) => !recentlySent(key));
    if (dedupeKeys.length && !freshKeys.length) {
      console.log("Повтор технических уведомлений за последние 24 часа пропущен");
      continue;
    }
    const full = text + (link ? `\n\n<a href="https://dimadali17.github.io/monitor/">Открыть монитор</a>` : "");
    console.log(full + "\n---");
    if (await send(full)) {
      if (dedupeKey) rememberSent(dedupeKey);
      for (const key of freshKeys) rememberSent(key);
      for (const key of rememberKeys) rememberSent(key);
    }
  }
}

