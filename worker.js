/**
 * EasyForm Proxy — Cloudflare Worker v6.1
 *
 * v6.1: реестр штрафов — возвраты WB (rev) отдельной суммой; у строк габаритов свой номер (ID-н1, ID-в1).
 * v6.0: /penalties?k=WIDGET_KEY — реестр штрафов WB (габариты, замеры, подмены, маркировка, самовыкупы)
 *       для Google-таблицы; собирается раз в сутки в 09:00 МСК (тик расписания виджетов), лежит в KV.
 * v5.9: виджеты — цифры собирает расписание "*\/5 * * * *" и кладёт в KV, виджет забирает готовое;
 *       не ответил WB — повтор; старые цифры кабинета только за сегодня и с пометкой «данные на ЧЧ:ММ».
 * v5.8: /widget-ads?k=WIDGET_KEY — реклама для виджета: счёт и бонусы кабинета Продвижения,
 *       кампании (идут / пауза / готовы), остаток бюджета каждой, расход за сегодня. Кэш 10 минут.
 *
 * v5.7: /widget?k=WIDGET_KEY — итоги для виджета iPhone (Scriptable): заказы и выкупы за сегодня
 *       по Easyform, EZFR и Ozon + вчера к этому часу. Кэш 10 минут. Только суммы, без деталей.
 *
 * v5.6: поставки FBW (supplies-api) — ключ категории «Поставки»: WB_SUP_KEY_1 / WB_SUP_KEY_2
 *       (если не задан — берётся WB_ANAL_KEY_n, тогда в нём должна быть отмечена «Поставки»).
 *
 * v5.5: реклама WB (advert-api) — свой ключ категории «Продвижение»: WB_ADV_KEY_1 / WB_ADV_KEY_2.
 *
 * v5.4: бот проверяет FBS с 4:00 до 0:00 МСК (cron «0 1-21 * * *»). Будильник теперь —
 *       любой cron с диапазоном часов («0 A-B * * *»): поменять часы можно
 *       прямо в Triggers, код трогать не нужно.
 *
 * v5.3: будильник для бота оповещений. GitHub запускает по расписанию ненадёжно
 *       (часами опаздывает или пропускает), поэтому воркер каждый час (cron
 *       с диапазоном часов, сейчас «0 1-21 * * *» = 4:00–0:00 МСК) просит GitHub запустить бота:
 *       10:00 — «срочно на ВБ» + FBS, 15:00 — падение заказов + FBS, остальное — FBS.
 *       Нужен секрет GH_DISPATCH_TOKEN (см. ниже). Без него будильник молчит.
 *
 * v5.2: оповещения в Telegram о возвратах к выдаче на ПВЗ (WB «Возвраты и перемещения»).
 *       Включаются, только если заданы TG_BOT_TOKEN и TG_CHAT_ID и добавлены
 *       Cron Triggers (см. блок «Возвраты → Telegram» внизу файла). Без них — ничего не делает.
 * v5.1: второй пароль для входа — секрет DASH_PASSWORD_2 (персональный, для менеджера).
 *
 * Вставляется в панель Cloudflare через «Edit code». Терминал не нужен.
 * Дашборд остаётся на GitHub Pages, воркер — на своём адресе. Ссылки не меняются.
 *
 * Что изменилось против v4:
 *   · Добавлен маршрут ключа для marketplace-api.wildberries.ru (остатки FBS
 *     склада продавца). Домен уже был разрешён; теперь под него подставляется
 *     токен категории «Маркетплейс» (WB_MP_KEY_1/2). Если он не задан — берётся
 *     WB_KEY_*, но тогда в нём должна быть включена категория «Маркетплейс».
 *
 * Что было в v3→v4:
 *   · Ключи WB и Ozon больше не приезжают из браузера — они в секретах воркера.
 *     Браузер называет только номер кабинета: cab=1, 2 или 3.
 *   · Вход по паролю. Воркер сверяет пароль со своим секретом и выдаёт
 *     подписанный пропуск на 12 часов. Без пропуска API не отвечает.
 *   · Кэш на границе, 10 минут. Пять открытых вкладок = один запрос к WB.
 *   · На 429 отдаётся последняя удачная копия вместо ошибки.
 *   · Retry-After прокидывается наружу — без этого клиент не знает, сколько ждать.
 *
 * Секреты (панель → Settings → Variables and Secrets → тип Secret):
 *   DASH_PASSWORD    пароль, который вводят пользователи (общий)
 *   DASH_PASSWORD_2  необязательно: второй, персональный пароль — для менеджера.
 *                    Убрать доступ менеджера = удалить или сменить этот секрет;
 *                    общий пароль при этом не меняется.
 *   SESSION_SECRET   случайная строка для подписи пропуска
 *   WB_KEY_1         WB «Статистика», кабинет Easyform  — заказы
 *   WB_KEY_2         WB «Статистика», кабинет EZFR
 *   WB_ANAL_KEY_1    WB «Аналитика», кабинет Easyform   — остатки (новый метод)
 *   WB_ANAL_KEY_2    WB «Аналитика», кабинет EZFR
 *   WB_MP_KEY_1      WB «Маркетплейс», кабинет Easyform — остатки FBS (v3/stocks)
 *   WB_MP_KEY_2      WB «Маркетплейс», кабинет EZFR
 *                    Если не задан — берётся WB_KEY_*, у которого тогда должна
 *                    быть отмечена категория «Маркетплейс».
 *   WB_ADV_KEY_1     WB «Продвижение», кабинет Easyform — реклама (статистика кампаний)
 *   WB_ADV_KEY_2     WB «Продвижение», кабинет EZFR
 *   WB_SUP_KEY_1     WB «Поставки», кабинет Easyform — статусы и даты поставок FBW
 *   WB_SUP_KEY_2     WB «Поставки», кабинет EZFR
 *   WB_CONTENT_KEY_1 WB «Контент» — необязательно: если не задан, для карточек
 *   WB_CONTENT_KEY_2 берётся WB_ANAL_KEY_*, у которого должны быть
 *                    отмечены обе категории — «Аналитика» и «Контент»
 *   WIDGET_KEY       ключ виджета iPhone (любая длинная строка) — открывает только /widget с итогами
 *   OZON_CLIENT_ID   Client-Id Ozon
 *   OZON_API_KEY     Api-Key Ozon
 *
 *   TG_BOT_TOKEN     необязательно: токен Telegram-бота (от @BotFather) — для оповещений
 *   TG_CHAT_ID       необязательно: куда слать — id чата/группы; несколько — через запятую
 *   GH_DISPATCH_TOKEN необязательно: токен GitHub (fine-grained, репозиторий monitor,
 *                    право Actions: Read and write) — будильник для бота оповещений
 *
 * Привязка KV (Settings → Bindings → KV namespace), необязательно:
 *   RETURNS_KV       помнит, о каких возвратах уже сообщили, — чтобы присылать «новый
 *                    возврат» ровно один раз. Без неё — только сводки по расписанию.
 *
 * Переменная (тип Text, не Secret):
 *   ALLOWED_ORIGIN   адрес дашборда, например https://ваш-ник.github.io
 *                    Если не задать — воркер пустит любой сайт. Пароль он всё
 *                    равно спросит, но лучше задать.
 */

const SESSION_TTL = 12 * 3600;   /* пропуск живёт 12 часов */
const CACHE_TTL = 600;           /* свежий кэш — 10 минут */
const STALE_TTL = 86400;         /* аварийная копия на случай 429 — сутки */

const ALLOWED_API = [
  "https://discounts-prices-api.wildberries.ru",
  "https://statistics-api.wildberries.ru",
  "https://seller-analytics-api.wildberries.ru",
  "https://content-api.wildberries.ru",
  "https://advert-api.wildberries.ru",
  "https://supplies-api.wildberries.ru",
  "https://marketplace-api.wildberries.ru",
  "https://returns-api.wildberries.ru",
  "https://feedbacks-api.wildberries.ru",
  "https://common-api.wildberries.ru",
  "https://api-seller.ozon.ru",
];

/* Какому хосту какой ключ. WB раздаёт токены по категориям, и токен
   «Статистика» на Analytics API получит 401 — это разные ключи. */
function wbSecretFor(target, cab, env) {
  const n = cab === "2" ? "2" : "1";
  if (target.startsWith("https://seller-analytics-api.")) {
    return { key: env[`WB_ANAL_KEY_${n}`], name: `WB_ANAL_KEY_${n}`, cat: "Аналитика" };
  }
  if (target.startsWith("https://supplies-api.")) {
    const own = env[`WB_SUP_KEY_${n}`];
    if (own) return { key: own, name: `WB_SUP_KEY_${n}`, cat: "Поставки" };
    return { key: env[`WB_ANAL_KEY_${n}`], name: `WB_ANAL_KEY_${n}`, cat: "Поставки (включите её в токене WB_ANAL_KEY_" + n + ")" };
  }
  if (target.startsWith("https://advert-api.")) {
    /* Реклама: токен категории «Продвижение». Если отдельного нет — пробуем аналитический
       (тогда в нём должна быть отмечена и категория «Продвижение»). */
    const own = env[`WB_ADV_KEY_${n}`];
    if (own) return { key: own, name: `WB_ADV_KEY_${n}`, cat: "Продвижение" };
    return { key: env[`WB_ANAL_KEY_${n}`], name: `WB_ANAL_KEY_${n}`, cat: "Продвижение (включите её в токене WB_ANAL_KEY_" + n + ")" };
  }
  if (target.startsWith("https://content-api.")) {
    /* Отдельный ключ «Контент» не обязателен: у токена WB может быть
       отмечено несколько категорий сразу. Если WB_CONTENT_KEY не заведён,
       берём аналитический — он подойдёт, когда в нём включён и «Контент». */
    const own = env[`WB_CONTENT_KEY_${n}`];
    if (own) return { key: own, name: `WB_CONTENT_KEY_${n}`, cat: "Контент" };
    return {
      key: env[`WB_ANAL_KEY_${n}`],
      name: `WB_ANAL_KEY_${n}`,
      cat: "Контент (включите её в токене WB_ANAL_KEY_" + n + ")",
    };
  }
  if (target.startsWith("https://marketplace-api.")) {
    /* Остатки FBS (склад продавца). Нужен токен категории «Маркетплейс».
       Если отдельного WB_MP_KEY нет — берём WB_KEY, но тогда в нём должна
       быть включена категория «Маркетплейс». */
    const own = env[`WB_MP_KEY_${n}`];
    if (own) return { key: own, name: `WB_MP_KEY_${n}`, cat: "Маркетплейс" };
    return {
      key: env[`WB_KEY_${n}`],
      name: `WB_KEY_${n}`,
      cat: "Маркетплейс (включите её в токене WB_KEY_" + n + ")",
    };
  }
  if (target.startsWith("https://discounts-prices-api.")) {
    return { key: env[`WB_PRICE_KEY_${n}`], name: `WB_PRICE_KEY_${n}`, cat: "Цены и скидки" };
  }
  return { key: env[`WB_KEY_${n}`], name: `WB_KEY_${n}`, cat: "Статистика" };
}

export default {
  async fetch(request, env, ctx) {
    const cors = corsFor(request, env);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const url = new URL(request.url);

    if (url.pathname === "/auth") return login(request, env, cors);
    if (url.pathname === "/widget") return widget(request, env, ctx, url, cors);
    if (url.pathname === "/widget-ads") return widgetAds(request, env, ctx, url, cors);
    if (url.pathname === "/penalties") return penaltiesRegistry(request, env, ctx, url, cors);

    const ok = await checkPass(request, env);
    if (!ok) return json({ error: "Нужен вход" }, 401, cors);

    if (url.pathname === "/history/status") return historyStatus(env, cors);
    if ((url.pathname === "/history/run" || url.pathname === "/history/ads/run") && request.method === "POST") {
      if (!env.HISTORY_DB) return json({ error: "Нет привязки HISTORY_DB" }, 503, cors);
      const stage = url.pathname === "/history/ads/run" ? "ads" : (url.searchParams.get("stage") === "ads" ? "ads" : "core");
      await historySync(env, stage);
      return json({ status: "finished", stage, message: "Сбор завершён; статус проверьте в history_sync_runs" }, 200, cors);
    }

    return proxy(request, env, ctx, url, cors);
  },

  // UTC: дневная история в 03:00, виджеты каждые 5 минут, FBS и новые возвраты каждые 10 минут.
  async scheduled(event, env, ctx) {
    const cron = String(event.cron || "").trim();
    const scheduledAt = new Date(event.scheduledTime);
    if (isBotCron(cron)) {
      ctx.waitUntil(botWake(env, scheduledAt));
      return;
    }
    if (cron === "0 3 * * *") {
      ctx.waitUntil((async () => {
        try {
          await historySync(env, "core");
        } finally {
          await historySync(env, "ads");
        }
      })());
      return;
    }
    if (cron === "*/5 * * * *") {
      ctx.waitUntil(widgetPrecompute(env, event.scheduledTime));
      return;
    }
    if (cron === "*/10 7-20 * * *") {
      ctx.waitUntil(returnsAlert(env, "new"));
      if (scheduledAt.getUTCHours() !== 20 || scheduledAt.getUTCMinutes() <= 30) {
        ctx.waitUntil(fbsSupplyWake(env, scheduledAt));
      }
      return;
    }
    console.log("Ignoring unassigned cron trigger", cron);
  },
};

/* ══════════════════ Долгая история WB → D1 ══════════════════
   06:00 Moscow: orders, sales/revenue, prices and stocks, 60 calendar days.
   07:00 Moscow: campaign advertising metrics, 30 calendar days.
   Prices/stocks are current snapshots only; previous values accumulate from activation.
   D1 primary key + UPSERT make reruns idempotent. */
const HIST_CORE_DAYS = 60;
const HIST_ADS_DAYS = 30;
const HIST_COLUMNS = ["day", "cabinet", "source", "nm_id", "vendor_article", "tech_size", "warehouse", "campaign_id", "campaign_name", "placement", "search_query", "orders_qty", "revenue", "stock_qty", "price", "discount_pct", "views", "clicks", "carts", "ad_orders", "ad_spend", "ad_revenue", "avg_position", "ad_ctr", "ad_cpc", "ad_cpm", "ad_canceled", "ad_shks"];
const HIST_UPSERT = `INSERT INTO daily_history (${HIST_COLUMNS.join(",")}) VALUES (${HIST_COLUMNS.map(() => "?").join(",")}) ON CONFLICT(day,cabinet,source,nm_id,vendor_article,tech_size,warehouse,campaign_id,placement,search_query) DO UPDATE SET campaign_name=excluded.campaign_name,orders_qty=excluded.orders_qty,revenue=excluded.revenue,stock_qty=excluded.stock_qty,price=excluded.price,discount_pct=excluded.discount_pct,views=excluded.views,clicks=excluded.clicks,carts=excluded.carts,ad_orders=excluded.ad_orders,ad_spend=excluded.ad_spend,ad_revenue=excluded.ad_revenue,avg_position=excluded.avg_position,ad_ctr=excluded.ad_ctr,ad_cpc=excluded.ad_cpc,ad_cpm=excluded.ad_cpm,ad_canceled=excluded.ad_canceled,ad_shks=excluded.ad_shks,captured_at=CURRENT_TIMESTAMP WHERE daily_history.campaign_name IS NOT excluded.campaign_name OR daily_history.orders_qty IS NOT excluded.orders_qty OR daily_history.revenue IS NOT excluded.revenue OR daily_history.stock_qty IS NOT excluded.stock_qty OR daily_history.price IS NOT excluded.price OR daily_history.discount_pct IS NOT excluded.discount_pct OR daily_history.views IS NOT excluded.views OR daily_history.clicks IS NOT excluded.clicks OR daily_history.carts IS NOT excluded.carts OR daily_history.ad_orders IS NOT excluded.ad_orders OR daily_history.ad_spend IS NOT excluded.ad_spend OR daily_history.ad_revenue IS NOT excluded.ad_revenue OR daily_history.avg_position IS NOT excluded.avg_position OR daily_history.ad_ctr IS NOT excluded.ad_ctr OR daily_history.ad_cpc IS NOT excluded.ad_cpc OR daily_history.ad_cpm IS NOT excluded.ad_cpm OR daily_history.ad_canceled IS NOT excluded.ad_canceled OR daily_history.ad_shks IS NOT excluded.ad_shks`;
const histEmpty = () => ({ day: "", cabinet: "", source: "", nm_id: 0, vendor_article: "", tech_size: "", warehouse: "", campaign_id: "", campaign_name: "", placement: "", search_query: "", orders_qty: null, revenue: null, stock_qty: null, price: null, discount_pct: null, views: null, clicks: null, carts: null, ad_orders: null, ad_spend: null, ad_revenue: null, avg_position: null, ad_ctr: null, ad_cpc: null, ad_cpm: null, ad_canceled: null, ad_shks: null });
const histNum = (v) => Number.isFinite(Number(v)) ? Number(v) : 0;
const histDate = (value) => { const s = String(value || ""); if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10); const t = Date.parse(s); return Number.isFinite(t) ? wDay(t) : ""; };
const histShift = (day, delta) => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + delta); return d.toISOString().slice(0, 10); };
const histSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function histJson(url, key, method = "GET", body) {
  if (!key) throw new Error("нет API-токена для нужной категории WB");
  const r = await fetch(url, { method, headers: { Authorization: String(key).replace(/^Bearer\s+/i, ""), "Content-Type": "application/json", "User-Agent": "EasyFormHistory/1.0" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await r.text();
  if (!r.ok) throw new Error(`WB ${r.status}: ${text.slice(0, 180)}`);
  if (r.status === 204 || !text.trim()) return [];
  try { return JSON.parse(text); } catch { throw new Error("WB вернул некорректный JSON"); }
}

async function histSave(env, rows) {
  if (!rows.length) return 0;
  const sql = env.HISTORY_DB.prepare(HIST_UPSERT);
  let saved = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const batch = rows.slice(i, i + 100).map((row) => sql.bind(...HIST_COLUMNS.map((c) => row[c] ?? null)));
    await env.HISTORY_DB.batch(batch);
    saved += batch.length;
  }
  return saved;
}

async function histOrders(env, cab, from, to) {
  const key = env[`WB_KEY_${cab}`];
  const base = "https://statistics-api.wildberries.ru/api/v1/supplier";
  const byKey = new Map();
  const getRow = (item, day) => {
    const nm = histNum(item.nmId || item.nmID), art = String(item.supplierArticle || "").trim();
    const size = String(item.techSize || "").trim(), wh = String(item.warehouseName || "").trim();
    const k = [day, nm, art, size, wh].join("|");
    let row = byKey.get(k);
    if (!row) { row = { ...histEmpty(), day, cabinet: cab === 1 ? "EF" : "EZFR", source: "orders", nm_id: nm, vendor_article: art, tech_size: size, warehouse: wh, orders_qty: 0, revenue: 0 }; byKey.set(k, row); }
    return row;
  };
  const fetchStats = async (path) => {
    const unique = new Map();
    let dateFrom = `${from}T00:00:00`;
    for (let page = 0; page < 10; page++) {
      const result = await histJson(`${base}/${path}?dateFrom=${encodeURIComponent(dateFrom)}&flag=0`, key);
      const list = Array.isArray(result) ? result : [];
      for (const row of list) {
        const id = String(row.srid || row.gNumber || "");
        unique.set(id || JSON.stringify(row), row);
      }
      if (list.length < 80000) break;
      const next = String(list[list.length - 1]?.lastChangeDate || "");
      if (!next || next <= dateFrom) throw new Error(`${path}: WB вернул лимит 80 000 строк, курсор не продвинулся`);
      if (page === 9) throw new Error(`${path}: превышено 10 страниц выгрузки`);
      dateFrom = next;
      await histSleep(61000);
    }
    return [...unique.values()];
  };
  const orders = await fetchStats("orders");
  for (const o of Array.isArray(orders) ? orders : []) {
    const day = histDate(o.date); if (!day || day < from || day > to || o.isCancel) continue;
    getRow(o, day).orders_qty += 1;
  }
  /* Statistics API is limited to one orders/sales request per minute per seller. */
  await histSleep(61000);
  const sales = await fetchStats("sales");
  for (const s of Array.isArray(sales) ? sales : []) {
    const day = histDate(s.date); if (!day || day < from || day > to) continue;
    const row = getRow(s, day);
    const sign = String(s.saleID || "").startsWith("R") ? -1 : 1;
    row.revenue += sign * histNum(s.forPay || s.finishedPrice || s.priceWithDisc || s.totalPrice);
  }
  return [...byKey.values()];
}

async function histCards(env, cab) {
  const key = env[`WB_CONTENT_KEY_${cab}`] || env[`WB_ANAL_KEY_${cab}`];
  const result = { byNm: {}, byBarcode: {}, bySizeId: {} };
  let cursor = { limit: 100 };
  for (let page = 0; page < 200; page++) {
    const data = await histJson("https://content-api.wildberries.ru/content/v2/get/cards/list", key, "POST", { settings: { cursor, filter: { withPhoto: -1 } } });
    const cards = data.cards || data.data?.cards || [];
    for (const c of cards) {
      const nm = String(c.nmID || c.nmId || ""), art = String(c.vendorCode || "");
      if (nm) result.byNm[nm] = art;
      for (const size of c.sizes || []) {
        const sizeId = size.chrtID || size.chrtId;
        if (sizeId) result.bySizeId[String(sizeId)] = String(size.techSize || "");
        for (const sku of size.skus || []) result.byBarcode[String(sku)] = { nm_id: histNum(c.nmID || c.nmId), vendor_article: art, tech_size: String(size.techSize || "") };
      }
    }
    const next = data.cursor || data.data?.cursor || {};
    if ((next.total ?? cards.length) < cursor.limit || !next.updatedAt || !next.nmID) break;
    cursor = { limit: 100, updatedAt: next.updatedAt, nmID: next.nmID };
    await histSleep(750);
  }
  return result;
}

async function histPrices(env, cab, day, cards) {
  const key = env[`WB_PRICE_KEY_${cab}`];
  const goods = [];
  for (let offset = 0; offset < 20000; offset += 1000) {
    const d = await histJson(`https://discounts-prices-api.wildberries.ru/api/v2/list/goods/filter?limit=1000&offset=${offset}`, key);
    const list = d.data?.listGoods || d.listGoods || [];
    goods.push(...list);
    if (list.length < 1000) break;
    await histSleep(750);
  }
  const out = [];
  for (const item of goods) {
    const nm = histNum(item.nmID), art = String(item.vendorCode || cards.byNm[String(nm)] || "");
    for (const size of item.sizes || []) {
      const row = { ...histEmpty(), day, cabinet: cab === 1 ? "EF" : "EZFR", source: "prices", nm_id: nm, vendor_article: art, tech_size: String(size.name || size.techSize || cards.bySizeId[String(size.sizeID)] || size.sizeID || ""), price: histNum(size.price), discount_pct: histNum(item.discount), revenue: null };
      out.push(row);
    }
    if (!(item.sizes || []).length) out.push({ ...histEmpty(), day, cabinet: cab === 1 ? "EF" : "EZFR", source: "prices", nm_id: nm, vendor_article: art, price: histNum(item.price), discount_pct: histNum(item.discount) });
  }
  return out;
}

async function histStocks(env, cab, day) {
  const key = env[`WB_ANAL_KEY_${cab}`];
  const base = "https://seller-analytics-api.wildberries.ru/api/v1/warehouse_remains";
  const created = await histJson(`${base}?locale=ru&groupBySa=true&groupBySize=true&filterVolume=0&filterPics=0`, key);
  const taskId = created.data?.taskId || created.data?.id || created.taskId || created.id;
  if (!taskId) throw new Error("WB не вернул ID задания warehouse_remains");
  let done = false;
  for (let i = 0; i < 18; i++) {
    await histSleep(5000);
    const state = await histJson(`${base}/tasks/${encodeURIComponent(taskId)}/status`, key);
    const status = String(state.data?.status || state.status || "").toLowerCase();
    if (["done", "completed", "success"].includes(status)) { done = true; break; }
    if (["cancelled", "canceled", "purged", "failed", "error"].includes(status)) throw new Error(`Отчёт остатков завершился: ${status}`);
  }
  if (!done) throw new Error("WB не подготовил отчёт остатков за 90 секунд");
  const data = await histJson(`${base}/tasks/${encodeURIComponent(taskId)}/download`, key);
  const rows = Array.isArray(data) ? data : (data.data?.items || data.data?.rows || data.data || data.items || data.rows || []);
  if (!Array.isArray(rows)) throw new Error("Неизвестный формат отчёта остатков");
  const out = [];
  for (const item of rows) {
    for (const wh of item.warehouses || []) {
      const name = String(wh.warehouseName || "");
      if (!name || /^(?:всего находится на складах|в пути до получателей|в пути возвраты на склад wb)$/i.test(name)) continue;
      out.push({ ...histEmpty(), day, cabinet: cab === 1 ? "EF" : "EZFR", source: "stocks", nm_id: histNum(item.nmId || item.nmID), vendor_article: String(item.vendorCode || item.supplierArticle || ""), tech_size: String(item.techSize || ""), warehouse: name, stock_qty: histNum(wh.quantity) });
    }
  }
  return out;
}

async function histFbsStocks(env, cab, day, cards) {
  const key = env[`WB_MP_KEY_${cab}`] || env[`WB_KEY_${cab}`];
  const warehouseData = await histJson("https://marketplace-api.wildberries.ru/api/v3/warehouses", key);
  const warehouses = Array.isArray(warehouseData) ? warehouseData : (warehouseData.warehouses || warehouseData.data || []);
  const skus = Object.keys(cards.byBarcode || {});
  const out = [];
  for (const wh of warehouses) {
    const id = wh.id || wh.warehouseId;
    if (!id) continue;
    for (let i = 0; i < skus.length; i += 1000) {
      const part = skus.slice(i, i + 1000);
      const data = await histJson(`https://marketplace-api.wildberries.ru/api/v3/stocks/${id}`, key, "POST", { skus: part });
      for (const stock of data.stocks || data.data?.stocks || []) {
        const card = cards.byBarcode[String(stock.sku)];
        if (!card) continue;
        out.push({ ...histEmpty(), day, cabinet: cab === 1 ? "EF" : "EZFR", source: "stocks", nm_id: card.nm_id, vendor_article: card.vendor_article, tech_size: card.tech_size, warehouse: String(wh.name || wh.warehouseName || `FBS ${id}`), stock_qty: histNum(stock.amount) });
      }
      if (i + 1000 < skus.length) await histSleep(500);
    }
  }
  return out;
}

async function histAds(env, cab, from, to) {
  const key = env[`WB_ADV_KEY_${cab}`] || env[`WB_ANAL_KEY_${cab}`];
  const count = await histJson("https://advert-api.wildberries.ru/adv/v1/promotion/count", key);
  const ids = [];
  for (const group of count.adverts || []) if ([7, 9, 11].includes(group.status)) for (const ad of group.advert_list || []) {
    if (group.status === 7 && String(ad.changeTime || "").slice(0, 10) < from) continue;
    ids.push(ad.advertId);
  }
  const campaignIds = [...new Set(ids)];
  const names = new Map();
  for (let i = 0; i < campaignIds.length; i += 50) {
    const part = campaignIds.slice(i, i + 50);
    try {
      const ad = await histJson(`https://advert-api.wildberries.ru/api/advert/v3/adverts?advertIds=${part.join(",")}`, key);
      for (const item of ad.adverts || []) names.set(String(item.id || item.advertId), String(item.settings?.name || item.name || `Кампания ${item.id || item.advertId}`));
    } catch { /* names are optional; preserve the statistics under campaign ID */ }
    if (i + 50 < campaignIds.length) await histSleep(21000);
  }
  const out = [];
  for (let i = 0; i < campaignIds.length; i += 50) {
    const part = campaignIds.slice(i, i + 50);
    const windows = [[from, to]];
    for (const [begin, end] of windows) {
      if (begin > to || end < begin) continue;
      const stats = await histJson(`https://advert-api.wildberries.ru/api/advert/v4/fullstats?advertIds=${part.join(",")}&beginDate=${begin}&endDate=${end}`, key);
      for (const item of stats.rows || []) {
        const day = String(item.date || "").slice(0, 10), id = String(item.advertId || "");
        if (!day || day < from || day > to) continue;
        out.push({ ...histEmpty(), day, cabinet: cab === 1 ? "EF" : "EZFR", source: "ads", nm_id: histNum(item.nmId), campaign_id: id, campaign_name: names.get(id) || `Кампания ${id}`, placement: `${String(item.placement || "")}/${String(item.conversionType || "")}`, search_query: String(item.normQuery || ""), views: histNum(item.views), clicks: histNum(item.clicks), carts: histNum(item.atbs), ad_orders: histNum(item.orders), ad_spend: histNum(item.sum), ad_revenue: histNum(item.sumPrice), avg_position: item.avgPos == null ? null : histNum(item.avgPos), ad_ctr: histNum(item.ctr), ad_cpc: histNum(item.cpc), ad_cpm: histNum(item.cpm), ad_canceled: histNum(item.canceled), ad_shks: histNum(item.shks) });
      }
      await histSleep(21000);
    }
  }
  return out;
}

async function historySync(env, stage = "core") {
  if (!env.HISTORY_DB) { console.error("history: no HISTORY_DB binding"); return; }
  if (stage !== "ads") stage = "core";
  const today = wDay(Date.now()), yesterday = histShift(today, -1);
  const days = stage === "ads" ? HIST_ADS_DAYS : HIST_CORE_DAYS;
  /* Count exactly N calendar days ending yesterday. */
  const from = histShift(yesterday, -(days - 1));
  const stageLike = `%"stage":"${stage}"%`;
  const completed = await env.HISTORY_DB.prepare("SELECT id FROM history_sync_runs WHERE window_to=? AND status='ok' AND details LIKE ? ORDER BY id DESC LIMIT 1").bind(yesterday, stageLike).first();
  if (completed) { console.log(`history ${stage}: already completed for ${yesterday}, skip`); return; }
  const inFlight = await env.HISTORY_DB.prepare("SELECT id FROM history_sync_runs WHERE window_to=? AND status='running' AND started_at >= datetime('now','-20 minutes') AND details LIKE ? ORDER BY id DESC LIMIT 1").bind(yesterday, stageLike).first();
  if (inFlight) { console.log(`history ${stage}: run ${inFlight.id} still in progress, skip`); return; }
  let runId = 0, errors = [], saved = 0;
  try {
    const run = await env.HISTORY_DB.prepare("INSERT INTO history_sync_runs(window_from,window_to,status,details) VALUES(?,?,?,?)").bind(from, yesterday, "running", JSON.stringify({ stage, days })).run();
    runId = run.meta?.last_row_id || 0;
  } catch (e) { console.error("history: cannot create run log", e.message); return; }
  for (const cab of [1, 2]) {
    const cabinet = cab === 1 ? "EF" : "EZFR";
    if (stage === "ads") {
      try {
        const rows = await histAds(env, cab, from, yesterday);
        saved += await histSave(env, rows);
        console.log(`history ${cabinet}/ads: ${rows.length} rows`);
      } catch (e) { errors.push(`${cabinet}/ads: ${String(e.message || e)}`); console.error("history sync", cabinet, "ads", e.message); }
      continue;
    }
    let cards = { byNm: {}, byBarcode: {}, bySizeId: {} };
    try { cards = await histCards(env, cab); } catch (e) { errors.push(`${cabinet}/cards: ${String(e.message || e)}`); }
    const collectors = [
      { source: "orders", collect: () => histOrders(env, cab, from, yesterday) },
      { source: "prices", collect: () => histPrices(env, cab, today, cards) },
      { source: "stocks", collect: () => histStocks(env, cab, today) },
    ];
    for (const { source, collect } of collectors) {
      try { const rows = await collect(); saved += await histSave(env, rows); console.log(`history ${cabinet}/${source}: ${rows.length} rows`); }
      catch (e) { errors.push(`${cabinet}/${source}: ${String(e.message || e)}`); console.error("history sync", cabinet, source, e.message); }
      if (source === "stocks") {
        try { const rows = await histFbsStocks(env, cab, today, cards); saved += await histSave(env, rows); console.log(`history ${cabinet}/stocks-fbs: ${rows.length} rows`); }
        catch (e) { errors.push(`${cabinet}/stocks-fbs: ${String(e.message || e)}`); console.error("history sync", cabinet, "stocks-fbs", e.message); }
      }
    }
  }
  const status = errors.length ? "partial" : "ok";
  try {
    const totals = await env.HISTORY_DB.prepare("SELECT COUNT(*) AS rows, COALESCE(SUM(length(day)+length(cabinet)+length(source)+length(vendor_article)+length(tech_size)+length(warehouse)+length(campaign_name)+length(placement)+length(search_query)+COALESCE(length(nm_id),0)+COALESCE(length(campaign_id),0)+COALESCE(length(orders_qty),0)+COALESCE(length(revenue),0)+COALESCE(length(stock_qty),0)+COALESCE(length(price),0)+COALESCE(length(discount_pct),0)+COALESCE(length(views),0)+COALESCE(length(clicks),0)+COALESCE(length(carts),0)+COALESCE(length(ad_orders),0)+COALESCE(length(ad_spend),0)+COALESCE(length(ad_revenue),0)+COALESCE(length(avg_position),0)+COALESCE(length(ad_ctr),0)+COALESCE(length(ad_cpc),0)+COALESCE(length(ad_cpm),0)+COALESCE(length(ad_canceled),0)+COALESCE(length(ad_shks),0)),0) AS data_bytes FROM daily_history").first();
    await env.HISTORY_DB.prepare("UPDATE history_sync_runs SET finished_at=CURRENT_TIMESTAMP,status=?,details=? WHERE id=?").bind(status, JSON.stringify({ stage, days, requestedRows: saved, rows: totals?.rows || 0, estimatedDataBytes: totals?.data_bytes || 0, errors }), runId).run();
  } catch (e) { console.error("history: cannot close run log", e.message); }
}

async function historyStatus(env, cors) {
  if (!env.HISTORY_DB) return json({ error: "Нет привязки HISTORY_DB" }, 503, cors);
  const runs = await env.HISTORY_DB.prepare("SELECT id,started_at,finished_at,window_from,window_to,status,details FROM history_sync_runs ORDER BY id DESC LIMIT 10").all();
  const count = await env.HISTORY_DB.prepare("SELECT source,cabinet,COUNT(*) AS rows,MIN(day) AS first_day,MAX(day) AS last_day FROM daily_history GROUP BY source,cabinet ORDER BY source,cabinet").all();
  const size = await env.HISTORY_DB.prepare("SELECT COUNT(*) AS rows, COALESCE(SUM(length(day)+length(cabinet)+length(source)+length(vendor_article)+length(tech_size)+length(warehouse)+length(campaign_name)+length(placement)+length(search_query)+COALESCE(length(nm_id),0)+COALESCE(length(campaign_id),0)+COALESCE(length(orders_qty),0)+COALESCE(length(revenue),0)+COALESCE(length(stock_qty),0)+COALESCE(length(price),0)+COALESCE(length(discount_pct),0)+COALESCE(length(views),0)+COALESCE(length(clicks),0)+COALESCE(length(carts),0)+COALESCE(length(ad_orders),0)+COALESCE(length(ad_spend),0)+COALESCE(length(ad_revenue),0)+COALESCE(length(avg_position),0)+COALESCE(length(ad_ctr),0)+COALESCE(length(ad_cpc),0)+COALESCE(length(ad_cpm),0)+COALESCE(length(ad_canceled),0)+COALESCE(length(ad_shks),0)),0) AS estimated_data_bytes FROM daily_history").first();
  return json({ runs: runs.results || [], data: count.results || [], size }, 200, cors);
}

/* ══════════════════ Прокси к маркетплейсам ══════════════════ */

async function proxy(request, env, ctx, url, cors) {
  const target = url.searchParams.get("url");
  const cab = url.searchParams.get("cab") || "1";
  const force = request.headers.get("X-Force") === "1";

  if (!target) return json({ error: "Нет параметра url" }, 400, cors);
  if (!ALLOWED_API.some((a) => target.startsWith(a))) return json({ error: "Домен не разрешён" }, 403, cors);

  const isOzon = target.startsWith("https://api-seller.ozon.ru");

  /* Ключ подставляет воркер из своих секретов. В браузере его нет. */
  const headers = { "Content-Type": "application/json", "User-Agent": "EasyFormDash/5.0" };
  if (isOzon) {
    if (!env.OZON_CLIENT_ID || !env.OZON_API_KEY) return json({ error: "Ozon: секреты не заданы" }, 500, cors);
    headers["Client-Id"] = env.OZON_CLIENT_ID;
    headers["Api-Key"] = env.OZON_API_KEY;
  } else {
    const { key, name, cat } = wbSecretFor(target, cab, env);
    if (!key) {
      return json({ error: `WB: секрет ${name} не задан (нужен токен категории «${cat}»)` }, 500, cors);
    }
    headers["Authorization"] = String(key).replace(/^Bearer\s+/i, "");
  }

  /* Кэшируем только GET к WB. Ozon ходит POST'ом, у него лимиты мягче. */
  const cacheable = request.method === "GET" && !isOzon;
  const cache = caches.default;
  const ck = cacheKey(cab, target);
  const staleKey = cacheKey(cab, target, ":stale");

  if (cacheable && !force) {
    const hit = await cache.match(ck);
    if (hit) return tag(hit, "hit", cors);
  }

  let resp;
  try {
    resp = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === "POST" ? await request.text() : undefined,
    });
  } catch (e) {
    if (cacheable) {
      const stale = await cache.match(staleKey);
      if (stale) return tag(stale, "stale-network", cors);
    }
    return json({ error: "Не достучались до маркетплейса: " + String(e) }, 502, cors);
  }

  const body = await resp.text();

  /* WB упёрся в лимит. Ретраить прямо здесь нельзя — WB продлевает бан
     за каждую попытку внутри окна. Отдаём последнюю удачную копию. */
  if (resp.status === 429 && cacheable) {
    const stale = await cache.match(staleKey);
    if (stale) return tag(stale, "stale-429", cors, resp.headers.get("Retry-After"));
  }

  const out = new Response(body, {
    status: resp.status,
    headers: {
      ...cors,
      "Content-Type": "application/json; charset=utf-8",
      ...(resp.headers.get("Retry-After") ? { "Retry-After": resp.headers.get("Retry-After") } : {}),
    },
  });

  if (cacheable && resp.ok && body.trim()) {
    const fresh = out.clone();
    fresh.headers.set("Cache-Control", `max-age=${CACHE_TTL}`);
    ctx.waitUntil(cache.put(ck, fresh));

    const backup = out.clone();
    backup.headers.set("Cache-Control", `max-age=${STALE_TTL}`);
    ctx.waitUntil(cache.put(staleKey, backup));
  }

  return tag(out, "miss", cors);
}

const cacheKey = (cab, target, suffix = "") =>
  new Request(`https://cache.internal/${cab}${suffix}?u=${encodeURIComponent(target)}`);

function tag(resp, state, cors, retryAfter) {
  const r = new Response(resp.body, resp);
  for (const [k, v] of Object.entries(cors)) r.headers.set(k, v);
  r.headers.set("X-Cache", state);
  if (retryAfter) r.headers.set("Retry-After", retryAfter);
  return r;
}

/* ══════════════════ Вход ══════════════════ */

async function login(request, env, cors) {
  if (!env.DASH_PASSWORD || !env.SESSION_SECRET) {
    return json({ error: "Секреты DASH_PASSWORD / SESSION_SECRET не заданы" }, 500, cors);
  }

  const { password } = await request.json().catch(() => ({}));

  /* Пускаем по общему паролю ИЛИ по персональному (DASH_PASSWORD_2, если задан) */
  const pw = String(password || "");
  const okPass = !!password && (
    timingSafeEqual(pw, String(env.DASH_PASSWORD)) ||
    (env.DASH_PASSWORD_2 ? timingSafeEqual(pw, String(env.DASH_PASSWORD_2)) : false)
  );

  if (!okPass) {
    await new Promise((r) => setTimeout(r, 1000)); /* тормозим перебор */
    return json({ error: "Неверный пароль" }, 401, cors);
  }

  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL;
  const pass = await sign(String(exp), env.SESSION_SECRET);
  return json({ pass, exp }, 200, cors);
}

/* Пропуск = срок годности + подпись. Подделать срок, не зная SESSION_SECRET, нельзя. */
async function checkPass(request, env) {
  if (!env.SESSION_SECRET) return false;
  const h = request.headers.get("Authorization") || "";
  const token = h.replace(/^Bearer\s+/i, "");
  const [exp, sig] = token.split(".");
  if (!exp || !sig) return false;
  if (Number(exp) < Math.floor(Date.now() / 1000)) return false;
  return timingSafeEqual(token, await sign(exp, env.SESSION_SECRET));
}

async function sign(payload, secret) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${payload}.${hex}`;
}

/* Обычное === выдаёт длину общего префикса по времени сравнения */
function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/* ══════════════════ Мелочи ══════════════════ */

function corsFor(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = env.ALLOWED_ORIGIN && origin === env.ALLOWED_ORIGIN ? origin
    : env.ALLOWED_ORIGIN ? env.ALLOWED_ORIGIN : "*";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Force",
    /* Без этой строки браузер прячет Retry-After, и клиент ждёт вслепую */
    "Access-Control-Expose-Headers": "Retry-After, X-Cache",
    "Access-Control-Max-Age": "86400",
  };
}

const json = (obj, status, cors) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
  });


/* ══════════════════ Возвраты → Telegram ══════════════════
   Источник — тот же отчёт, что в кабинете WB «Возвраты и перемещения товаров»:
   GET seller-analytics-api /api/analytics/v1/item-returns (ключ «Аналитика»).
   «new»    — сообщить о каждом новом возврате «Готов к выдаче» (один раз; помним в KV).
   «digest» — сводка: сколько к выдаче, где, с какого числа лежит на ПВЗ. */

const CAB_NAMES = { "1": "Easyform", "2": "EZFR" };
const RET_URL = "https://seller-analytics-api.wildberries.ru/api/analytics/v1/item-returns";

async function returnArticlesByNm(env, cab, returns, from) {
  const articles = new Map();
  const ids = new Set();
  for (const x of returns) {
    const nm = String(x.nmId ?? "");
    if (!/^\d+$/.test(nm)) continue;
    const article = String(x.supplierArticle || "").trim();
    if (article) articles.set(nm, article);
    ids.add(nm);
  }
  const missing = () => [...ids].filter((id) => !articles.has(id));
  if (env.HISTORY_DB && missing().length) {
    try {
      const remaining = missing();
      for (let offset = 0; offset < remaining.length; offset += 90) {
        const batch = remaining.slice(offset, offset + 90);
        const params = batch.map(() => "?").join(",");
        const { results = [] } = await env.HISTORY_DB.prepare(
          `SELECT nm_id, vendor_article FROM (
            SELECT nm_id, vendor_article, ROW_NUMBER() OVER (
              PARTITION BY nm_id ORDER BY
              CASE source WHEN 'orders' THEN 0 WHEN 'prices' THEN 1 ELSE 2 END, day DESC,
              captured_at DESC, vendor_article
            ) AS position
            FROM daily_history
            WHERE cabinet = ? AND day >= ? AND source IN ('prices', 'orders', 'stocks')
              AND nm_id IN (${params}) AND trim(vendor_article) <> ''
          ) WHERE position = 1`
        ).bind(cab === "1" ? "EF" : "EZFR", from, ...batch.map(Number)).all();
        for (const row of results) articles.set(String(row.nm_id), row.vendor_article.trim());
      }
    } catch (error) {
      console.warn("returns article history lookup failed", CAB_NAMES[cab]);
    }
  }

  for (const x of returns) {
    const nm = String(x.nmId ?? ""), code = String(x.vendorCode || "").trim();
    if (code && !articles.has(nm)) articles.set(nm, code);
  }
  const remaining = missing();
  if (remaining.length && (env[`WB_CONTENT_KEY_${cab}`] || env[`WB_ANAL_KEY_${cab}`])) {
    try {
      const { byNm } = await histCards(env, cab);
      for (const nm of remaining) {
        const article = String(byNm[nm] || "").trim();
        if (article) articles.set(nm, article);
      }
    } catch (error) {
      console.warn("returns article catalog lookup failed", CAB_NAMES[cab]);
    }
  }
  return articles;
}

async function persistentReturnFailure(kv, cab) {
  if (!kv) return true;
  const key = `returns:transient:${cab}`;
  const count = Number(await kv.get(key) || 0) + 1;
  await kv.put(key, String(count), { expirationTtl: 3600 });
  return count >= 3;
}

async function returnsAlert(env, mode) {
  if (!env.TG_BOT_TOKEN || !env.TG_CHAT_ID) return;
  const isoD = (d) => d.toISOString().slice(0, 10);
  const from = isoD(new Date(Date.now() - 30 * 864e5)), to = isoD(new Date());
  const errors = [];
  const errorKeys = [];
  const pendingSnapshots = [];
  const saveSnapshots = async () => {
    for (const [key, value] of pendingSnapshots) await env.RETURNS_KV.put(key, value);
  };
  const addError = async (cab, reason, message) => {
    console.warn("returns check failed", CAB_NAMES[cab], reason);
    if (!env.RETURNS_KV) return;
    const key = `returns:notice:${cab}:${reason}`;
    if (await env.RETURNS_KV.get(key)) return;
    errorKeys.push(key);
    errors.push(`⚠️ ${CAB_NAMES[cab]}: ${message}`);
  };
  const all = [];   /* { cab, x } — возвраты «Готов к выдаче», которые попадут в сообщение */

  for (const cab of ["1", "2"]) {
    const key = env[`WB_ANAL_KEY_${cab}`];
    if (!key) continue;
    let items = [];
    try {
      const r = await fetch(`${RET_URL}?dateFrom=${from}&dateTo=${to}&status=active&limit=1000&offset=0`, {
        headers: { Authorization: String(key).replace(/^Bearer\s+/i, ""), "User-Agent": "EasyFormDash/5.2" },
      });
      if (r.status === 204) items = [];
      else if (r.ok) {
        const data = await r.json();
        if (!Array.isArray(data.report)) throw new Error("Invalid returns report");
        items = data.report;
      }
      else {
        const message = r.status === 522 ? "WB не ответил вовремя (522)" : `WB ответил ${r.status}`;
        if (r.status >= 500) {
          console.warn("WB returns upstream error", cab, r.status, r.headers.get("x-request-id"));
          if (await persistentReturnFailure(env.RETURNS_KV, cab)) {
            await addError(cab, "transient", `${message} · несколько проверок подряд без ответа с данными`);
          }
        } else {
          await addError(cab, r.status, message);
        }
        continue;
      }
    } catch (e) {
      if (await persistentReturnFailure(env.RETURNS_KV, cab)) {
        await addError(cab, "transient", "несколько проверок подряд без корректного отчёта WB");
      }
      continue;
    }

    if (env.RETURNS_KV && await env.RETURNS_KV.get(`returns:transient:${cab}`)) {
      await env.RETURNS_KV.delete(`returns:transient:${cab}`);
    }
    const ready = items.filter((x) => /готов.*выдач/i.test(x.returnStatus || x.status || ""));
    if (mode === "new") {
      if (!env.RETURNS_KV) continue;                 /* без памяти «новые» не определить — только сводки */
      // Один сигнал на артикул в ПВЗ, пока он остаётся в выдаче.
      const stateKey = `returns:active:v2:${cab}`;
      const previous = new Map(JSON.parse(await env.RETURNS_KV.get(stateKey) || "[]"));
      const active = new Map();
      const groupsByProduct = new Map();
      for (const x of ready) {
        const office = String(x.dstOfficeAddress || x.dstOfficeId || "").toLowerCase().replace(/[^а-яёa-z0-9]/gi, "");
        const product = x.nmId || x.supplierArticle || x.vendorCode || x.srid || x.shkId || x.stickerId || x.subjectName;
        const id = JSON.stringify([office, String(product)]);
        active.set(id, 0);
        if (!groupsByProduct.has(id)) groupsByProduct.set(id, []);
        groupsByProduct.get(id).push(x);
      }
      for (const [id, rows] of groupsByProduct) {
        if (previous.has(id)) continue;
        // Учитываем уже отправленные уведомления прежней версии.
        let notified = false;
        for (const x of rows) {
          const ids = [x.srid, x.shkId, x.stickerId].map(v => String(v ?? "").trim()).filter(v => v && v !== "0");
          const keys = ids.map(v => `ret:${cab}:${v}`);
          if (!keys.length) {
            const fields = [x.nmId, x.techSize, x.dstOfficeAddress, x.returnType, x.readyToReturnDt];
            const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(fields)));
            keys.push(`ret:anon:${cab}:${Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("")}`);
          }
          if ((await Promise.all(keys.map(k => env.RETURNS_KV.get(k)))).some(Boolean)) {
            notified = true;
            break;
          }
        }
        if (!notified) for (const x of rows) all.push({ cab, x });
      }
      // Переживаем временное исчезновение строк из отчёта WB.
      for (const [id, misses] of previous) {
        if (!active.has(id) && (items.length >= 1000 || misses < 2)) {
          active.set(id, items.length >= 1000 ? misses : misses + 1);
        }
      }
      const snapshot = JSON.stringify([...active]);
      if (snapshot !== JSON.stringify([...previous])) pendingSnapshots.push([stateKey, snapshot]);
    } else {
      for (const x of ready) all.push({ cab, x });
    }
  }

  if (!all.length && !errors.length) return saveSnapshots();        /* забирать нечего — не беспокоим */

  /* Компактно: ПВЗ и тип возврата — один раз в шапке блока, в строке только товар и дата */
  const fmtDay = (s) => s ? new Date(s).toLocaleDateString("ru", { timeZone: "Europe/Moscow", day: "2-digit", month: "2-digit" }) : "";
  const since = (x) => x.readyToReturnDt ? new Date(x.readyToReturnDt).getTime() : Infinity;
  const articlesByCab = new Map(await Promise.all(["1", "2"].map(async (cab) => {
    const returns = all.filter((it) => it.cab === cab).map((it) => it.x);
    return [cab, await returnArticlesByNm(env, cab, returns, from)];
  })));
  const line = (x, cab) => {
    const nm = String(x.nmId ?? "");
    const article = articlesByCab.get(cab).get(nm);
    const product = article ? `<b>${esc(article)}</b>` : esc(x.subjectName || "Товар");
    const size = x.techSize ? ` · ${esc(x.techSize)}` : "";
    const link = /^\d+$/.test(nm) ? ` · <a href="https://www.wildberries.ru/catalog/${nm}/detail.aspx">${article ? "WB" : nm}</a>` : "";
    const date = x.readyToReturnDt ? ` · с ${fmtDay(x.readyToReturnDt)}` : "";
    return `• ${product}${size}${link}${date}`;
  };

  const groups = new Map();   /* «ПВЗ · тип» → [{cab, x}] */
  for (const it of all) {
    const g = `${it.x.dstOfficeAddress || "ПВЗ не указан"} · ${it.x.returnType || "Возврат"}`;
    (groups.get(g) || groups.set(g, []).get(g)).push(it);
  }

  const parts = all.length
    ? [`📦 <b>${mode === "new" ? "Новые возвраты" : "Возвраты"} к выдаче — ${all.length} шт</b>`]
    : ["⚠️ <b>Возвраты: проверка не завершена</b>"];
  for (const [g, list] of groups) {
    parts.push(`📍 ${esc(g)}`);
    for (const cab of ["1", "2"]) {
      const mine = list.filter((it) => it.cab === cab).map((it) => it.x).sort((a, b) => since(a) - since(b));
      if (!mine.length) continue;
      parts.push(`\n<b>${CAB_NAMES[cab]} (${mine.length})</b>\n` + mine.map((x) => line(x, cab)).join("\n"));
    }
    parts.push("");
  }
  if (errors.length) parts.push(errors.join("\n"), "");
  parts.push(`<a href="https://seller.wildberries.ru/return-transfer-reports/active">Открыть в кабинете WB</a>`);
  const text = parts.join("\n").replace(/\n{3,}/g, "\n\n");

  let delivered = true;
  for (const chat of new Set(String(env.TG_CHAT_ID).split(",").map((s) => s.trim()).filter(Boolean))) {
    const response = await fetch(`https://api.telegram.org/bot${env.TG_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), parse_mode: "HTML", disable_web_page_preview: true }),
    });
    if (!response.ok) {
      delivered = false;
      console.warn("returns Telegram notification failed", response.status);
    }
  }
  if (delivered) {
    await saveSnapshots();
    for (const key of errorKeys) await env.RETURNS_KV.put(key, "1", { expirationTtl: 86400 });
  }
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");


/* ══════════════════════════════════════════════════════════
   Будильник бота оповещений (GitHub Actions, .github/workflows/bot.yml).
   Cron: каждые 30 минут с 04:00 до 00:30 МСК (в Cloudflare задаётся в UTC).
   ══════════════════════════════════════════════════════════ */
const isBotCron = (cron) => cron === "*/30 1-21 * * *";
const BOT_WORKFLOW = "https://api.github.com/repos/DimaDali17/monitor/actions/workflows/bot.yml/dispatches";

const FBS_SUPPLY_WORKFLOW = "https://api.github.com/repos/DimaDali17/monitor/actions/workflows/fbs-supply-watch.yml/dispatches";

async function fbsSupplyWake(env, now) {
  if (!env.GH_DISPATCH_TOKEN) {
    console.log("FBS supply watcher skipped: GH_DISPATCH_TOKEN is not configured");
    return;
  }
  const r = await fetch(FBS_SUPPLY_WORKFLOW, {
    method: "POST",
    headers: { Authorization: "Bearer " + env.GH_DISPATCH_TOKEN, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "wb-proxy-fbs-supply-wake" },
    body: JSON.stringify({ ref: "main", inputs: { force_report: "false" } }),
  });
  if (!r.ok) console.log("FBS supply watcher dispatch", r.status, await r.text());
  else console.log("FBS supply watcher dispatched", new Date(now).toISOString());
}

async function botWake(env, now) {
  if (!env.GH_DISPATCH_TOKEN) return;
  const h = now.getUTCHours();   /* МСК = UTC + 3 */
  const minute = now.getUTCMinutes();
  const modes =
    h === 7 && minute === 0 ? ["morning"] :
    h === 12 && minute === 0 ? ["drop", "fbs"] :
    ["fbs"];
  for (const mode of modes) {
    const r = await fetch(BOT_WORKFLOW, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "wb-proxy-bot-wake",
      },
      body: JSON.stringify({ ref: "main", inputs: { mode } }),
    });
    if (!r.ok) console.log("bot wake", mode, r.status, await r.text());
  }
}


/* ══════════════════════════════════════════════════════════
   Виджеты iPhone (Scriptable): GET /widget?k=WIDGET_KEY и /widget-ads?k=WIDGET_KEY

   Цифры собирает сам воркер каждые 5 минут (Cron Trigger "*\/5 * * * *") и кладёт готовый
   ответ в KV (RETURNS_KV). Виджет только забирает готовое — быстро, и не зависит от того,
   ответил ли WB в ту секунду, когда iOS перерисовывает виджет.
   Если готовое старше 12 минут или его нет — считаем сразу, как раньше.
   force=1 (скрипт открыт в самом Scriptable) — считаем сразу, но не чаще раза в минуту.

   Не ответил кабинет — берём его прошлые цифры, ТОЛЬКО за сегодня и с пометкой
   stale = «данные на ЧЧ:ММ»; вчерашние не подставляем никогда.
   ══════════════════════════════════════════════════════════ */
const W_MSK = 3 * 3600e3;
const wDay = (t) => new Date(t + W_MSK).toISOString().slice(0, 10);
const wHM = (t) => new Date(t + W_MSK).toISOString().slice(11, 16);
const wSleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const W_KV = { orders: "widget:orders:v2", ads: "widget:ads:v2" };
const W_FRESH = { orders: 12 * 60e3, ads: 12 * 60e3 };   /* расписание раз в 5 или 10 минут */

async function wLoad(env, kind) {
  try {
    if (env.RETURNS_KV) { const t = await env.RETURNS_KV.get(W_KV[kind]); return t ? JSON.parse(t) : null; }
    const hit = await caches.default.match(new Request(`https://widget.cache/${kind}-v2`));
    return hit ? await hit.json() : null;
  } catch { return null; }
}
async function wSave(env, kind, out) {
  const body = JSON.stringify(out);
  if (env.RETURNS_KV) return env.RETURNS_KV.put(W_KV[kind], body, { expirationTtl: 2 * 86400 });
  return caches.default.put(new Request(`https://widget.cache/${kind}-v2`), new Response(body, { headers: { "Cache-Control": "max-age=172800" } }));
}

/* Не ответил кабинет — его прошлые цифры, если они за сегодня; с пометкой, на какое время */
function wMergeStale(out, prev) {
  if (!out.errors.length || !prev || prev.day !== out.day) return out;
  out.cabs = out.cabs.map((c) => {
    if (!c.error) return c;
    const p = (prev.cabs || []).find((x) => x.name === c.name);
    if (!p || (p.error && !p.stale)) return c;
    return { ...p, stale: p.stale || p.time || prev.time, error: c.error };
  });
  return out;
}

/* запрос с повтором: сеть, 429, 5xx. В расписании ждём дольше (лимит статистики WB — 1 запрос в минуту) */
async function wFetch(u, opt, slow) {
  const waits = slow ? [20e3, 45e3] : [3e3];
  for (let i = 0; ; i++) {
    let r;
    try { r = await fetch(u, opt); }
    catch (e) { if (i < waits.length) { await wSleep(waits[i]); continue; } throw new Error("нет связи"); }
    if (r.ok || r.status === 204) return r;
    if ((r.status === 429 || r.status >= 500) && i < waits.length) {
      const ra = +r.headers.get("X-Ratelimit-Retry") || +r.headers.get("Retry-After") || 0;
      await wSleep(Math.min(Math.max(waits[i], ra * 1000), slow ? 65e3 : 5e3));
      continue;
    }
    throw new Error(`${r.status}`);
  }
}

async function wServe(kind, compute, env, ctx, url, cors) {
  if (!env.WIDGET_KEY || url.searchParams.get("k") !== env.WIDGET_KEY) return json({ error: "Нет доступа" }, 401, cors);
  const H = { ...cors, "Content-Type": "application/json; charset=utf-8" };
  const force = url.searchParams.get("force") === "1";
  const prev = await wLoad(env, kind);
  const age = prev ? Date.now() - Date.parse(prev.at) : Infinity;
  if (prev && (age < 60e3 || (!force && age < W_FRESH[kind]))) return new Response(JSON.stringify(prev), { headers: { ...H, "X-Widget": "ready" } });
  const out = wMergeStale(await compute(env, false), prev);
  ctx.waitUntil(wSave(env, kind, out));
  return new Response(JSON.stringify(out), { headers: { ...H, "X-Widget": "fresh" } });
}

/* по расписанию: каждые 5 минут заказы, каждые 10 — реклама */
async function widgetPrecompute(env, when) {
  /* раз в сутки, в 09:00 МСК (06:00 UTC), этот тик отдаём реестру штрафов — у него свой лимит запросов */
  const t = new Date(when);
  if (t.getUTCHours() === 6 && t.getUTCMinutes() < 5) return registryPrecompute(env);
  try { const prev = await wLoad(env, "orders"); await wSave(env, "orders", wMergeStale(await widgetCompute(env, true), prev)); }
  catch (e) { console.log("widget cron", e && e.message); }
  /* Не запускаем рекламный виджет в 07:00 МСК одновременно с 30-дневной историей рекламы.
     Он обновится следующим обычным 10-минутным тиком, в 07:10. */
  const atAdHistoryTick = t.getUTCHours() === 4 && t.getUTCMinutes() < 5;
  if (new Date(when).getUTCMinutes() % 10 === 0 && !atAdHistoryTick) {
    try { const prev = await wLoad(env, "ads"); await wSave(env, "ads", wMergeStale(await widgetAdsCompute(env, true), prev)); }
    catch (e) { console.log("widget-ads cron", e && e.message); }
  }
}

/* ══════════════════════════════════════════════════════════
   Реестр штрафов WB для Google-таблицы («Учет товаров» → лист «Штрафы»)
   GET /penalties?k=WIDGET_KEY        — готовые строки из KV (собираются раз в сутки в 09:00 МСК)
   GET /penalties?k=WIDGET_KEY&force=1 — собрать сейчас (не чаще раза в 10 минут)
   Разделы: габариты упаковки, замеры склада, подмены, маркировка, самовыкупы — оба кабинета,
   за последние 60 дней (не раньше 01.10.2026). Скрипт в таблице дописывает только новые строки.
   ══════════════════════════════════════════════════════════ */
const REG_KV = "registry:v1", REG_START = "2026-10-01", REG_DAYS = 60;
const regDMY = (s) => { const t = Date.parse(s); if (!t) return ""; return new Date(t + W_MSK).toISOString().slice(0, 10); };   /* ГГГГ-ММ-ДД */
const regRU = (s) => { const d = regDMY(s); return d ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : ""; };          /* ДД.ММ.ГГГГ — в тексте */

async function registryCompute(env) {
  const H = "https://seller-analytics-api.wildberries.ru";
  const now = Date.now(), today = wDay(now);
  const start = [wDay(now - (REG_DAYS - 1) * 864e5), REG_START].sort().pop();
  /* куски по 30 дней — у части отчётов WB ограничение на период */
  const chunks = [];
  for (let a = start; a <= today; ) {
    const b = [wDay(Date.parse(a + "T12:00:00Z") + 29 * 864e5), today].sort()[0];
    chunks.push([a, b]);
    a = wDay(Date.parse(b + "T12:00:00Z") + 864e5);
  }
  const rows = [], errors = [];
  const n1 = (x) => String(Math.round(+x * 1000) / 1000).replace(".", ",");
  for (const [cab, cabName] of [[1, "Easyform"], [2, "EZFR"]]) {
    const key = env[`WB_ANAL_KEY_${cab}`];
    if (!key) { errors.push(`${cabName}: нет WB_ANAL_KEY_${cab}`); continue; }
    const HD = { Authorization: String(key).replace(/^Bearer\s+/i, ""), "Content-Type": "application/json", "User-Agent": "EasyFormRegistry/1.0" };
    const get = async (u, opt = {}) => {
      const r = await wFetch(u, { headers: HD, ...opt }, true);
      if (r.status === 204) return null;
      const t = await r.text(); return t.trim() ? JSON.parse(t) : null;
    };
    const nms = new Set(), part = [];
    try {
      for (const [a, b] of chunks) {
        const f = encodeURIComponent(`${a}T00:00:00+03:00`), t = encodeURIComponent(`${b}T23:59:59+03:00`);
        const mp = await get(`${H}/api/analytics/v1/measurement-penalties?dateFrom=${f}&dateTo=${t}&limit=1000`);
        /* У одного замера в один день много строк (начисление на каждый заказ, возвраты) — у строки нет
           своего ID, поэтому нумеруем: «141017348-н3» — 3-е начисление дня, «-в5» — 5-й возврат дня. */
        const seq = {};
        for (const x of (mp && mp.data && mp.data.reports) || []) {
          nms.add(x.nmId);
          const isRev = +x.reversalAmount < 0 && !(+x.penaltyAmount > 0);
          const sk = `${x.dimId}|${regDMY(x.dtBonus)}|${isRev ? "в" : "н"}`;
          seq[sk] = (seq[sk] || 0) + 1;
          part.push({ type: "Габариты упаковки", date: regDMY(x.dtBonus), nm: x.nmId, subject: x.subjectName || "",
            what: `замер ${x.length}×${x.width}×${x.height} см (${n1(x.volume)} л), в карточке ${x.lengthSup}×${x.widthSup}×${x.heightSup} (${n1(x.volumeSup)} л), +${n1(x.prcOver)}%` +
              (x.dateStart ? `; коэффициент ${regRU(x.dateStart)}–${regRU(x.dateEnd)}` : ""),
            sum: +x.penaltyAmount || 0, rev: +x.reversalAmount || 0,
            status: x.isValid === false ? "обмер отменён" : isRev ? "возврат" : "начислено",
            photo: (x.photoUrls || [])[0] || "", id: `${x.dimId}-${isRev ? "в" : "н"}${seq[sk]}` });
        }
        const wm = await get(`${H}/api/analytics/v1/warehouse-measurements?dateFrom=${f}&dateTo=${t}&limit=1000`);
        for (const x of (wm && wm.data && wm.data.reports) || []) {
          nms.add(x.nmId);
          part.push({ type: "Замеры склада", date: regDMY(x.dt), nm: x.nmId, subject: x.subjectName || "",
            what: `${x.length}×${x.width}×${x.height} см, ${n1(x.volume)} л`, sum: null, status: "", photo: (x.photoUrls || [])[0] || "", id: x.dimId });
        }
        const dd = await get(`${H}/api/analytics/v1/deductions?dateFrom=${f}&dateTo=${t}&limit=1000&sort=dtBonus&order=desc`);
        for (const x of (dd && dd.data && dd.data.reports) || []) {
          part.push({ type: "Подмены", date: regDMY(x.dtBonus), nm: x.nmId, art: x.oldVendorCode || "", subject: "",
            what: `${[x.oldColor, x.oldSize].filter(Boolean).join(" ")} → ${x.newVendorCode && x.newVendorCode !== x.oldVendorCode ? x.newVendorCode + " " : ""}${[x.newColor, x.newSize].filter(Boolean).join(" ")} · ${x.bonusType || ""}`,
            sum: +x.bonusSumm || 0, status: "", photo: (x.photoUrls || [])[0] || "", id: x.newShkId || x.oldShkId || "" });
        }
        const gl = await get(`${H}/api/v1/analytics/goods-labeling?dateFrom=${a}&dateTo=${b}`);
        for (const x of (gl && gl.report) || []) {
          nms.add(x.nmID);
          part.push({ type: "Маркировка товара", date: regDMY(x.date), nm: x.nmID, subject: "",
            what: `поставка ${x.incomeId}, баркод ${x.sku}`, sum: +x.amount || 0, status: "", photo: "", id: x.shkID });
        }
      }
      for (const d of [today, wDay(now - 7 * 864e5)]) {
        const af = await get(`${H}/api/v1/analytics/antifraud-details?date=${d}`);
        for (const x of (af && af.details) || []) {
          nms.add(x.nmID);
          part.push({ type: "Самовыкупы", date: regDMY(x.dateTo || x.dateFrom), nm: x.nmID, subject: "",
            what: `заказ на ${x.sum} ₽, неделя ${regRU(x.dateFrom)}–${regRU(x.dateTo)}`, sum: +x.sum || 0, status: "", photo: "", id: `${x.dateFrom}:${x.sum}` });
        }
      }
    } catch (e) { errors.push(`${cabName}: ${e.message}`); }

    /* артикулы по nmID — из карточек (запоминаем в KV, чтобы не спрашивать каждый день) */
    const arts = {};
    for (const nm of nms) {
      const kk = `vc:${cab}:${nm}`;
      let vc = env.RETURNS_KV ? await env.RETURNS_KV.get(kk) : null;
      if (vc == null) {
        try {
          const ck = env[`WB_CONTENT_KEY_${cab}`] || key;
          const r = await wFetch("https://content-api.wildberries.ru/content/v2/get/cards/list", { method: "POST",
            headers: { ...HD, Authorization: String(ck).replace(/^Bearer\s+/i, "") },
            body: JSON.stringify({ settings: { cursor: { limit: 10 }, filter: { textSearch: String(nm), withPhoto: -1 } } }) }, false);
          const d = await r.json();
          const c = (d.cards || []).find((x) => String(x.nmID) === String(nm));
          vc = c ? c.vendorCode : "";
          if (env.RETURNS_KV && vc) await env.RETURNS_KV.put(kk, vc, { expirationTtl: 90 * 86400 });
        } catch { vc = ""; }
      }
      arts[nm] = vc;
    }
    for (const x of part) rows.push({ cab: cabName, ...x, art: x.art || arts[x.nm] || "" });
  }
  return { at: new Date(now).toISOString(), from: start, to: today, rows, errors };
}

async function registryPrecompute(env) {
  try { const out = await registryCompute(env); if (env.RETURNS_KV) await env.RETURNS_KV.put(REG_KV, JSON.stringify(out), { expirationTtl: 7 * 86400 }); }
  catch (e) { console.log("registry cron", e && e.message); }
}

async function penaltiesRegistry(request, env, ctx, url, cors) {
  if (!env.WIDGET_KEY || url.searchParams.get("k") !== env.WIDGET_KEY) return json({ error: "Нет доступа" }, 401, cors);
  const H = { ...cors, "Content-Type": "application/json; charset=utf-8" };
  let prev = null;
  try { prev = env.RETURNS_KV ? JSON.parse((await env.RETURNS_KV.get(REG_KV)) || "null") : null; } catch { prev = null; }
  const age = prev ? Date.now() - Date.parse(prev.at) : Infinity;
  if (prev && (url.searchParams.get("force") !== "1" || age < 10 * 60e3)) return new Response(JSON.stringify(prev), { headers: H });
  const out = await registryCompute(env);
  if (env.RETURNS_KV) ctx.waitUntil(env.RETURNS_KV.put(REG_KV, JSON.stringify(out), { expirationTtl: 7 * 86400 }));
  return new Response(JSON.stringify(out), { headers: H });
}

async function widget(request, env, ctx, url, cors) { return wServe("orders", widgetCompute, env, ctx, url, cors); }
async function widgetAds(request, env, ctx, url, cors) { return wServe("ads", widgetAdsCompute, env, ctx, url, cors); }

/* Заказы: сегодня и вчера (по Москве) — заказы (шт, ₽) и выкупы WB, Ozon — заказы.
   «Вчера к этому часу» — для стрелок. Цены — как в мониторе: WB finishedPrice, Ozon price × quantity. */
async function widgetCompute(env, slow) {
  const now = Date.now();
  const today = wDay(now), yest = wDay(now - 864e5);
  const hms = new Date(now + W_MSK).toISOString().slice(11, 19);
  const z = () => ({ q: 0, r: 0 });
  const add = (o, q, r) => { o.q += q; o.r += r; };
  const wbP = (o) => o.finishedPrice || o.priceWithDisc || o.totalPrice * (1 - (o.discountPercent || 0) / 100) || o.totalPrice || 0;
  const out = { at: new Date(now).toISOString(), day: today, time: wHM(now), cabs: [], errors: [] };

  const wbGetJ = async (cab, u) => {
    const key = env[`WB_KEY_${cab}`];
    if (!key) throw new Error(`нет WB_KEY_${cab}`);
    const r = await wFetch(u, { headers: { Authorization: String(key).replace(/^Bearer\s+/i, ""), "User-Agent": "EasyFormWidget/1.0" } }, slow).catch((e) => { throw new Error("WB " + e.message); });
    return r.status === 204 ? [] : r.json();
  };
  for (const [cab, name] of [[1, "Easyform"], [2, "EZFR"]]) {
    const c = { name, kind: "wb", time: out.time, today: z(), yest: z(), yestNow: z(), buy: z(), buyYest: z(), buyYestNow: z() };
    try {
      const orders = await wbGetJ(cab, `https://statistics-api.wildberries.ru/api/v1/supplier/orders?dateFrom=${yest}T00:00:00`);
      for (const o of orders || []) {
        const d = String(o.date || "").slice(0, 10), t = String(o.date || "").slice(11, 19);
        const r = wbP(o);
        if (d === today) add(c.today, 1, r);
        else if (d === yest) { add(c.yest, 1, r); if (t <= hms) add(c.yestNow, 1, r); }
      }
      const sales = await wbGetJ(cab, `https://statistics-api.wildberries.ru/api/v1/supplier/sales?dateFrom=${yest}T00:00:00`);
      for (const s of sales || []) {
        if (!String(s.saleID || "").startsWith("S")) continue;              /* только выкупы, без возвратов */
        const d = String(s.date || "").slice(0, 10), t = String(s.date || "").slice(11, 19);
        const r = wbP(s);
        if (d === today) add(c.buy, 1, r);
        else if (d === yest) { add(c.buyYest, 1, r); if (t <= hms) add(c.buyYestNow, 1, r); }
      }
    } catch (e) { c.error = String(e.message || e); out.errors.push(`${name}: ${c.error}`); }
    out.cabs.push(c);
  }

  /* Ozon: FBO + FBS отправления со вчерашнего 00:00 МСК */
  const oz = { name: "Ozon", kind: "oz", time: out.time, today: z(), yest: z(), yestNow: z() };
  try {
    if (!env.OZON_CLIENT_ID || !env.OZON_API_KEY) throw new Error("нет ключей Ozon");
    const since = new Date(Date.parse(yest + "T00:00:00Z") - W_MSK).toISOString(), to = new Date(now).toISOString();
    for (const path of ["/v3/posting/fbo/list", "/v4/posting/fbs/list"]) {
      let cursor = "";
      for (let p = 0; p < 10; p++) {
        const r = await wFetch("https://api-seller.ozon.ru" + path, {
          method: "POST",
          headers: { "Client-Id": env.OZON_CLIENT_ID, "Api-Key": env.OZON_API_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({ cursor, filter: { since, to }, limit: 100, sort_dir: "DESC" }),
        }, slow).catch((e) => { throw new Error("Ozon " + e.message); });
        const d = await r.json();
        const arr = d.postings || (d.result && d.result.postings) || (Array.isArray(d.result) ? d.result : []);
        for (const o of arr) {
          const ts = Date.parse(o.created_at || o.in_process_at || "");
          if (!ts) continue;
          const dd = wDay(ts), tt = new Date(ts + W_MSK).toISOString().slice(11, 19);
          const rub = (o.products || []).reduce((s, x) => { const pr = x.price && typeof x.price === "object" ? x.price.amount : x.price; return s + (parseFloat(pr) || 0) * (x.quantity || 1); }, 0);
          if (dd === today) add(oz.today, 1, rub);
          else if (dd === yest) { add(oz.yest, 1, rub); if (tt <= hms) add(oz.yestNow, 1, rub); }
        }
        const next = d.cursor ?? (d.result && d.result.cursor) ?? "";
        if (!(d.has_next ?? (d.result && d.result.has_next)) || !next || !arr.length) break;
        cursor = next;
      }
    }
  } catch (e) { oz.error = String(e.message || e); out.errors.push(`Ozon: ${oz.error}`); }
  out.cabs.push(oz);
  return out;
}

/* Реклама по кабинетам WB (ключ WB_ADV_KEY_n, «Продвижение»):
     GET  /adv/v1/balance                        — счёт, баланс, бонусы
     GET  /api/advert/v2/adverts?statuses=9,11,4 — кампании: название, статус
     POST /api/advert/v2/budget                  — остаток бюджета (до 50 за запрос)
     GET  /adv/v1/upd?from=сегодня&to=сегодня     — списания за сегодня */
async function widgetAdsCompute(env, slow) {
  const now = Date.now();
  const today = wDay(now);
  const out = { at: new Date(now).toISOString(), day: today, time: wHM(now), cabs: [], errors: [] };
  const BASE = "https://advert-api.wildberries.ru";

  for (const [cab, name] of [[1, "Easyform"], [2, "EZFR"]]) {
    const c = { name, time: out.time, balance: null, net: null, bonus: null, spentToday: 0, campaigns: [] };
    try {
      const key = env[`WB_ADV_KEY_${cab}`] || env[`WB_ANAL_KEY_${cab}`];
      if (!key) throw new Error(`нет WB_ADV_KEY_${cab}`);
      const H = { Authorization: String(key).replace(/^Bearer\s+/i, ""), "Content-Type": "application/json", "User-Agent": "EasyFormWidget/1.0" };
      const get = async (u, opt = {}) => {
        const r = await wFetch(u, { headers: H, ...opt }, slow).catch((e) => { throw new Error(`WB ${e.message} ${u.split("?")[0].split("/").slice(-2).join("/")}`); });
        if (r.status === 204) return null;
        const t = await r.text(); return t.trim() ? JSON.parse(t) : null;
      };

      const bal = await get(`${BASE}/adv/v1/balance`);
      if (bal) { c.balance = bal.balance ?? null; c.net = bal.net ?? null; c.bonus = bal.bonus ?? null; }

      const ad = await get(`${BASE}/api/advert/v2/adverts?statuses=9,11,4`);
      const list = ((ad && ad.adverts) || []).map((a) => ({ id: a.id, name: (a.settings && a.settings.name) || `Кампания ${a.id}`, status: a.status, budget: null, spent: 0 }));
      for (let i = 0; i < list.length; i += 50) {
        const part = list.slice(i, i + 50);
        const b = await get(`${BASE}/api/advert/v2/budget`, { method: "POST", body: JSON.stringify({ advertIds: part.map((x) => x.id) }) });
        for (const x of (b && b.adverts) || []) { const k = part.find((p) => p.id === x.advertId); if (k) k.budget = x.total; }
      }
      try {
        const upd = await get(`${BASE}/adv/v1/upd?from=${today}&to=${today}`);
        for (const u of upd || []) {
          c.spentToday += u.updSum || 0;
          const k = list.find((p) => p.id === u.advertId);
          if (k) k.spent += u.updSum || 0;
        }
      } catch (e) { c.spentErr = String(e.message || e); }     /* расход — не главное, без него тоже покажем */
      c.campaigns = list;
    } catch (e) { c.error = String(e.message || e); out.errors.push(`${name}: ${c.error}`); }
    out.cabs.push(c);
  }
  return out;
}
