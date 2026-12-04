import { WORKER, WB_BASE, WB_GAP, WB_BACKOFF, WB_TIMEOUT, ORDERS_DAYS } from "../config.js";
import { D } from "../state.js";
import { authHeader, expired, isWorkerAuthFailure } from "./auth.js";
import { td, yd, wd, daysAgo } from "../utils.js";
import { cacheGet, cacheSet } from "./cache.js";

/* ══════════════════════════════════════════════════════════
   Почему раньше сыпался 429 — см. v4. Здесь только новое:

   Остатки FBW загружаются из отчёта warehouse_remains: WB добавляет
   туда округа и ПФЦ. Создание отчёта асинхронное, нужен Analytics token.
   Остатки FBS по-прежнему берутся отдельно из Marketplace API.
   ══════════════════════════════════════════════════════════ */

/* Очередь запросов (один за раз, пауза WB_GAP между ними) */
let chain = Promise.resolve();
let lastAt = 0;

function enqueue(fn, minGap = WB_GAP) {
  const run = chain.then(async () => {
    const gap = Math.max(0, lastAt + minGap - Date.now());
    if (gap > 0) await sleep(gap);
    try { return await fn(); } finally { lastAt = Date.now(); }
  });
  chain = run.catch(() => {});
  return run;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Дедупликация в полёте */
const inflight = new Map();

export function wbGet(url, cab, force, onRetry, minGap = WB_GAP, includeRateLimit = false) {
  const key = cab + "|" + url + (includeRateLimit ? "|rate-meta" : "");
  if (inflight.has(key)) return inflight.get(key);
  const p = enqueue(() => attempt("GET", url, null, cab, force, onRetry, includeRateLimit), minGap)
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

export function wbPost(url, body, cab, onRetry, minGap) {
  /* POST не дедуплицируем — каждый вызов уникален (разный offset) */
  return enqueue(() => attempt("POST", url, body, cab, false, onRetry), minGap);
}

async function attempt(method, url, body, cab, force, onRetry, includeRateLimit = false) {
  const purl = `${WORKER}/?cab=${cab}&url=${encodeURIComponent(url)}`;
  const headers = { ...authHeader(), ...(force ? { "X-Force": "1" } : {}) };
  let reason = "";

  for (let i = 0; i <= WB_BACKOFF.length; i++) {
    let res = null, txt = "";
    try {
      res = await fetchWithTimeout(purl, {
        method,
        headers,
        ...(body ? { body: JSON.stringify(body) } : {}),
      }, WB_TIMEOUT);
      txt = await res.text();
    } catch (e) {
      reason = e.name === "AbortError" ? "таймаут прокси" : "сеть: " + e.message;
    }

    if (res && res.status === 401) {
      /* Только собственный ответ Worker означает, что истёк вход Monitor.
         WB может вернуть 401 из-за ключа кабинета — это не должно стирать сессию. */
      if (isWorkerAuthFailure(txt)) {
        expired();
        throw new Error("Сессия истекла");
      }
      const isAnalDomain = url.includes("analytics-api") || url.includes("content-api");
      const isAdv = url.includes("advert-api");
      const isPrices = url.includes("discounts-prices-api");
      throw new Error(isAdv
        ? `401 — проверьте токен «Продвижение» WB_ADV_KEY_${cab} в секретах воркера`
        : isAnalDomain
        ? `401 — проверьте токен Аналитика WB_ANAL_KEY_${cab} в секретах воркера`
        : isPrices
        ? `401 — нет доступа к WB API «Цены и скидки» для кабинета ${cab}; проверьте токен этой категории и прокси`
        : `WB 401: ${txt.slice(0, 200)}`);
    }

    const empty = res && res.ok && (!txt || !txt.trim());
    const rateLimited = res && res.status === 429;
    const serverErr = res && res.status >= 500;

    /* WB отвечает 204 на пустой готовый отчёт. */
    if (res && res.status === 204) return includeRateLimit ? { data: null, remaining: null } : null;

    if (res && res.ok && !empty) {
      try {
        const data = JSON.parse(txt);
        if (!includeRateLimit) return data;
        const value = res.headers.get("X-Ratelimit-Remaining");
        const remaining = value == null ? null : Number(value);
        return { data, remaining: Number.isFinite(remaining) ? remaining : null };
      }
      catch { throw new Error("WB вернул не JSON: " + txt.slice(0, 160)); }
    }

    if (res && !res.ok && !rateLimited && !serverErr)
      throw new Error(`WB ${res.status}: ${txt.slice(0, 200)}`);

    if (rateLimited) reason = "429 — превышен лимит запросов";
    else if (serverErr) reason = "WB " + res.status;
    else if (empty) reason = "прокси вернул пустой ответ";

    const endpoint = (() => { try { return new URL(url).pathname; } catch { return url; } })();
    if (i === WB_BACKOFF.length) {
      throw new Error(
        `${reason}${rateLimited ? ` (${endpoint})` : ""}. Сделано ${WB_BACKOFF.length + 1} попытки за ~${Math.round(WB_BACKOFF.reduce((a, b) => a + b, 0) / 1000)} с.`
      );
    }

    /* WB сообщает безопасное время повтора в X-Ratelimit-Retry.
       Retry-After — запасной вариант для прокси/других ответов. */
    const retryHeader = res?.headers.get("X-Ratelimit-Retry") || res?.headers.get("Retry-After") || "0";
    const retrySeconds = Number(retryHeader);
    const retryDateMs = Date.parse(retryHeader);
    const ra = Number.isFinite(retrySeconds) && retrySeconds > 0
      ? retrySeconds
      : Number.isFinite(retryDateMs) ? Math.max(0, (retryDateMs - Date.now()) / 1000) : 0;
    const waitMs = Math.max(ra * 1000, WB_BACKOFF[i]);
    onRetry?.(reason, Math.round(waitMs / 1000), i + 1);
    await sleep(waitMs);
  }
}

function fetchWithTimeout(url, opts, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  return fetch(url, { ...opts, signal: ctl.signal }).finally(() => clearTimeout(t));
}

/* ══════════ Справочник карточек ══════════
   Новый Analytics API отдаёт только nmId + chrtId. Артикул поставщика
   и размер живут в карточках товара.

   Из заказов их взять нельзя: Statistics API возвращает nmId, techSize
   и barcode, но НЕ chrtId — сопоставлять размер не по чему. Поэтому
   тянем справочник из Content API: он даёт chrtID → размер напрямую
   и покрывает товары, которых ни разу не заказывали.

   Нужен токен категории «Контент» (WB_CONTENT_KEY_1/2 в секретах воркера).
   Если его нет — откатываемся на nmId из заказов: артикул будет верным,
   размер покажется как chrtId. */

const CARDS_URL = "https://content-api.wildberries.ru/content/v2/get/cards/list";
const PRICES_BASE = "https://discounts-prices-api.wildberries.ru";
const PRICE_CACHE_KEY = "monitor_wb_seller_prices_v1_";
const PRICE_CACHE_TTL = 15 * 60 * 1000;
const PRICE_DATA = { 1: null, 2: null };
const PRICE_ERRORS = { 1: "", 2: "" };

export const wbSellerPrices = cab => PRICE_DATA[cab];
export const wbSellerPricesError = cab => PRICE_ERRORS[cab];

export async function loadWbSellerPrices(cab, { onRetry } = {}) {
  const storageKey=PRICE_CACHE_KEY+cab;
  try {
    const cached=JSON.parse(localStorage.getItem(storageKey)||"null");
    if(cached?.at&&Date.now()-cached.at<PRICE_CACHE_TTL&&cached.data){
      PRICE_DATA[cab]=cached.data;PRICE_ERRORS[cab]="";return cached.data;
    }
  } catch {}
  try {
    const goods=[];let offset=0;
    for(let page=0;page<20;page++){
      const url=`${PRICES_BASE}/api/v2/list/goods/filter?limit=1000&offset=${offset}`;
      const response=await wbGet(url,cab,false,onRetry,700);
      if(response?.error)throw new Error(response.errorText||"WB API «Цены и скидки» вернул ошибку");
      const list=response?.data?.listGoods||response?.listGoods||[];
      if(!Array.isArray(list))throw new Error("WB вернул некорректный список цен");
      goods.push(...list);
      if(list.length<1000)break;
      offset+=list.length;
    }
    if(!goods.length)throw new Error("WB API «Цены и скидки» вернул пустой список");
    const prices={};
    for(const item of goods){
      const art=String(item.vendorCode||"").trim();
      if(art&&Number.isFinite(Number(item.discount)))prices[art.trim().toLowerCase().replace(/\s+/g,"")]={discount:Number(item.discount),price:Number(item.sizes?.[0]?.price)||0,nmId:item.nmID||null};
    }
    PRICE_DATA[cab]=prices;PRICE_ERRORS[cab]="";
    try{localStorage.setItem(storageKey,JSON.stringify({at:Date.now(),data:prices}));}catch{}
    return prices;
  }catch(error){
    PRICE_DATA[cab]=null;PRICE_ERRORS[cab]=error.message||String(error);
    throw error;
  }
}

/* Отдельно на кабинет: у EF и EZFR свои каталоги, общий словарь
   подставлял бы чужие артикулы при переключении вкладок. */
const CARDS = { 1: null, 2: null };
const blank = () => ({ byChrt: {}, byNm: {}, byBarcode: {}, ready: false, degraded: false });
const cardsOf = (cab) => (CARDS[cab] ||= blank());

/* Content API разрешает 100 запросов в минуту — на два порядка мягче
   Statistics. Гнать каталог через общую 20-секундную очередь значило бы
   ждать минутами на ровном месте. */
const CARDS_GAP = 700;

async function loadCards(cab, onRetry) {
  const cards = blank();
  CARDS[cab] = cards;
  let cursor = { limit: 100 };

  for (let page = 0; page < 200; page++) {
    const body = { settings: { cursor, filter: { withPhoto: -1 } } };
    const d = await wbPost(CARDS_URL, body, cab, onRetry, CARDS_GAP);
    const list = d?.cards || d?.data?.cards || [];

    for (const c of list) {
      const art  = c.vendorCode || "";
      const subj = c.subjectName || "";
      const nm   = c.nmID || c.nmId;
      if (nm) cards.byNm[String(nm)] = { supplierArticle: art, subject: subj, imt: c.imtID || c.imtId || null };   /* imt — склейка */

      for (const sz of c.sizes || []) {
        const chrt = sz.chrtID || sz.chrtId;
        if (!chrt) continue;
        cards.byChrt[String(chrt)] = {
          supplierArticle: art,
          techSize: sz.techSize || "—",
          subject: subj,
        };
        /* Баркоды нужны для запроса остатков FBS (marketplace v3/stocks).
           У размера их может быть несколько (наш + GTIN из «Честного знака») —
           берём все, размер один и тот же (chrt). */
        for (const bc of sz.skus || []) {
          if (bc) cards.byBarcode[String(bc)] = {
            supplierArticle: art, techSize: sz.techSize || "—", subject: subj, chrt: String(chrt),
          };
        }
      }
    }

    const cur = d?.cursor || d?.data?.cursor || {};
    /* WB отдаёт страницы курсором: пока вернулось ровно limit — есть ещё */
    if ((cur.total ?? list.length) < (cursor.limit || 100)) break;
    cursor = { limit: 100, updatedAt: cur.updatedAt, nmID: cur.nmID };
    if (!cur.updatedAt && !cur.nmID) break;
  }

  cards.ready = true;
  console.log(`Кабинет ${cab}: каталог ${Object.keys(cards.byChrt).length} размеров, ${Object.keys(cards.byNm).length} товаров`);
  return cards;
}

/* Склейка товара: nmId → imtID (из карточек). Нет карточек — null. */
export const imtOf = (cab, nm) => { const x = CARDS[cab] && CARDS[cab].byNm[String(nm)]; return x ? x.imt || null : null; };
export const cardByNm = (cab, nm) => (CARDS[cab] && CARDS[cab].byNm[String(nm)]) || null;
export const cardsNmList = (cab) => Object.keys((CARDS[cab] && CARDS[cab].byNm) || {});

/* Запасной справочник: артикул по nmId из заказов. Размера в нём нет. */
function buildFallbackFromOrders(cab, orders) {
  const cards = cardsOf(cab);
  let n = 0;
  (orders || []).forEach((o) => {
    const nm = o.nmId || o.nmID;
    if (!nm || cards.byNm[String(nm)]) return;
    cards.byNm[String(nm)] = {
      supplierArticle: o.supplierArticle || "",
      subject: o.subject || o.category || "",
    };
    n++;
  });
  if (n) console.log(`Кабинет ${cab}: из заказов добрано ${n} артикулов`);
}

/* ══════════ Остатки FBW из актуального отчёта WB ══════════
   Старый stocks-report/wb-warehouses отдаёт только сводный «Склад WB РФ».
   Новая разбивка по округам и ПФЦ живёт в асинхронном warehouse_remains.
   В ответе отчёта каждая строка уже содержит артикул, размер и массив складов. */

const STOCK_REPORT_URL = "https://seller-analytics-api.wildberries.ru/api/v1/warehouse_remains";
const STOCK_REPORT_CACHE = (cab) => `wb${cab}:stocks_report_v1`;
const STOCK_REPORT_REQUESTED = (cab) => `ef_wb_stock_report_requested_${cab}`;
const STOCK_REPORT_DOWNLOADED = (cab) => `ef_wb_stock_report_downloaded_${cab}`;
const STOCK_REPORT_TASK = (cab) => `ef_wb_stock_report_task_${cab}`;
const STOCK_REPORT_NEXT_POLL = (cab) => `ef_wb_stock_report_next_poll_${cab}`;
const STOCK_REPORT_POLL_MODE = (cab) => `ef_wb_stock_report_poll_mode_${cab}`;
const STOCK_REPORT_MIN_CREATE_GAP = 15 * 60 * 1000;
const STOCK_REPORT_MIN_DOWNLOAD_GAP = 60 * 1000;
const STOCK_REPORT_FAST_POLL_GAP = 5 * 1000;
const STOCK_REPORT_BASE_POLL_GAP = 15 * 60 * 1000;
const STOCK_REPORT_MAX_WAIT = 30 * 60 * 1000;
const stockReportInflight = {};

async function loadStocksNew(cab, onRetry) {
  if (stockReportInflight[cab]) return stockReportInflight[cab];
  stockReportInflight[cab] = loadWarehouseRemains(cab, onRetry)
    .finally(() => { delete stockReportInflight[cab]; });
  return stockReportInflight[cab];
}

async function loadWarehouseRemains(cab, onRetry) {
  const cachedReport = cacheGet(STOCK_REPORT_CACHE(cab));
  let lastRequested = 0;
  let taskInfo = null;
  let pollMode = "";
  try { lastRequested = Number(localStorage.getItem(STOCK_REPORT_REQUESTED(cab)) || 0); } catch {}
  try { taskInfo = JSON.parse(localStorage.getItem(STOCK_REPORT_TASK(cab)) || "null"); } catch {}
  try { pollMode = localStorage.getItem(STOCK_REPORT_POLL_MODE(cab)) || ""; } catch {}
  /* Даже при принудительном обновлении не бьём лимит создания задания WB.
     Если свежий отчёт уже есть, сразу показываем его. */
  if (cachedReport && !taskInfo?.taskId && Date.now() - lastRequested < STOCK_REPORT_MIN_CREATE_GAP) return cachedReport;

  try {
    if (!taskInfo?.taskId && lastRequested && Date.now() - lastRequested < STOCK_REPORT_MIN_CREATE_GAP) {
      await sleep(STOCK_REPORT_MIN_CREATE_GAP - (Date.now() - lastRequested));
    }
    let taskId = taskInfo?.taskId || "";
    if (!taskId) {
      const createUrl = `${STOCK_REPORT_URL}?locale=ru&groupBySa=true&groupBySize=true&filterVolume=0&filterPics=0`;
      try { localStorage.setItem(STOCK_REPORT_REQUESTED(cab), String(Date.now())); } catch {}
      const task = await wbGet(createUrl, cab, false, onRetry, 0);
      taskId = task?.data?.taskId || task?.data?.id || task?.taskId || task?.id;
      if (!taskId) throw new Error("WB не вернул ID задания отчёта по остаткам");
      taskInfo = { taskId, startedAt: Date.now() };
      try { localStorage.setItem(STOCK_REPORT_TASK(cab), JSON.stringify(taskInfo)); } catch {}
      try { localStorage.removeItem(STOCK_REPORT_NEXT_POLL(cab)); } catch {}
      try { localStorage.removeItem(STOCK_REPORT_POLL_MODE(cab)); } catch {}
      pollMode = "";
    }

    const waitStartedAt = Date.now();
    let status = "";
    while (Date.now() - waitStartedAt < STOCK_REPORT_MAX_WAIT) {
      const timeLeft = STOCK_REPORT_MAX_WAIT - (Date.now() - waitStartedAt);
      if (timeLeft <= 0) break;
      let nextPoll = 0;
      try { nextPoll = Number(localStorage.getItem(STOCK_REPORT_NEXT_POLL(cab)) || 0); } catch {}
      const delay = Math.min(timeLeft, Math.max(0, nextPoll - Date.now()));
      if (delay) await sleep(delay);
      if (Date.now() - waitStartedAt >= STOCK_REPORT_MAX_WAIT) break;
      let response;
      try {
        response = await wbGet(`${STOCK_REPORT_URL}/tasks/${encodeURIComponent(taskId)}/status`, cab, false, onRetry, 0, true);
      } catch (e) {
        if (/\bWB 404\b/.test(e.message || "")) {
          try {
            localStorage.removeItem(STOCK_REPORT_TASK(cab));
            localStorage.removeItem(STOCK_REPORT_NEXT_POLL(cab));
            localStorage.removeItem(STOCK_REPORT_POLL_MODE(cab));
          } catch {}
        }
        throw e;
      }
      const state = response?.data;
      status = String(state?.data?.status || state?.status || "").toLowerCase();
      if (["done", "completed", "success"].includes(status)) break;
      if (["canceled", "cancelled", "purged", "failed", "error"].includes(status)) {
        try {
          localStorage.removeItem(STOCK_REPORT_TASK(cab));
          localStorage.removeItem(STOCK_REPORT_NEXT_POLL(cab));
          localStorage.removeItem(STOCK_REPORT_POLL_MODE(cab));
        } catch {}
        throw new Error(`WB завершил формирование отчёта со статусом «${status}»`);
      }
      if (response?.remaining > 0) pollMode = "fast";
      else if (!pollMode) pollMode = "safe";
      try { localStorage.setItem(STOCK_REPORT_POLL_MODE(cab), pollMode); } catch {}
      const pollGap = pollMode === "fast" ? STOCK_REPORT_FAST_POLL_GAP : STOCK_REPORT_BASE_POLL_GAP;
      try { localStorage.setItem(STOCK_REPORT_NEXT_POLL(cab), String(Date.now() + pollGap)); } catch {}
    }
    if (!["done", "completed", "success"].includes(status))
      throw new Error(`Отчёт ещё формируется в WB (статус: ${status || "неизвестен"}); задание сохранено, повторно создавать его не нужно`);


    let lastDownloaded = 0;
    try { lastDownloaded = Number(localStorage.getItem(STOCK_REPORT_DOWNLOADED(cab)) || 0); } catch {}
    const downloadWait = STOCK_REPORT_MIN_DOWNLOAD_GAP - (Date.now() - lastDownloaded);
    if (lastDownloaded && downloadWait > 0) await sleep(downloadWait);
    try { localStorage.setItem(STOCK_REPORT_DOWNLOADED(cab), String(Date.now())); } catch {}
    const report = await wbGet(`${STOCK_REPORT_URL}/tasks/${encodeURIComponent(taskId)}/download`, cab, false, onRetry, 0);
    const rows = Array.isArray(report) ? report
      : (report?.data?.items || report?.data?.rows || report?.data || report?.items || report?.rows || report?.result || []);
    if (!Array.isArray(rows)) throw new Error("WB вернул неизвестный формат отчёта по остаткам");

    const cards = cardsOf(cab);
    const mapped = [];
    let unknown = 0;
    rows.forEach((r) => {
      const nm = String(r.nmId || r.nmID || 0);
      const byNm = cards.byNm[nm];
      const art = r.vendorCode || r.supplierArticle || byNm?.supplierArticle || nm;
      const subject = r.subjectName || r.subject || byNm?.subject || "";
      if (!r.vendorCode && !r.supplierArticle && !byNm?.supplierArticle) unknown++;
      const whs = Array.isArray(r.warehouses) ? r.warehouses : [];
      /* Отчёт включает сводные и транзитные строки. Для таблицы остатков
         нужны реальные склады; «Склад WB РФ» и СГТ оставляем как справочные. */
      const physical = whs.filter((w) => {
        const name = String(w.warehouseName || "").trim();
        return name && !/^(?:всего находится на складах|в пути до получателей|в пути возвраты на склад wb)$/i.test(name);
      });
      const cells = physical.length ? physical : [{ warehouseName: "Склад WB РФ", quantity: 0 }];
      for (const w of cells) mapped.push({
        supplierArticle: art,
        techSize: r.techSize || "—",
        warehouseName: String(w.warehouseName || ""),
        warehouseId: null,
        quantity: Number(w.quantity || 0),
        subject,
        category: subject,
        inWayToClient: 0,
        inWayFromClient: 0,
        /* WB может передать округ рядом со складом; сохраняем поля, чтобы не
           терять родительский уровень при построении структуры остатков. */
        regionName: String(w.regionName || w.oblastOkrugName || w.federalDistrictName || w.districtName || r.regionName || r.oblastOkrugName || ""),
      });
    });

    if (unknown) console.warn(`Кабинет ${cab}: ${unknown} строк отчёта без артикула продавца`);
    cacheSet(STOCK_REPORT_CACHE(cab), mapped);
    try {
      localStorage.removeItem(STOCK_REPORT_TASK(cab));
      localStorage.removeItem(STOCK_REPORT_NEXT_POLL(cab));
      localStorage.removeItem(STOCK_REPORT_POLL_MODE(cab));
    } catch {}
    return mapped;
  } catch (e) {
    throw new Error("Остатки (отчёт WB): " + e.message);
  }
}

/* ══════════ Остатки FBS (склад продавца) ══════════
   Источник — Marketplace API, ДРУГОЙ домен и ДРУГАЯ область ключа:
     GET  /api/v3/warehouses            — список складов продавца (id)
     POST /api/v3/stocks/{warehouseId}  — { skus:[баркоды] } → { stocks:[{sku,amount}] }
   ВАЖНО: воркер должен пропускать домен marketplace-api.wildberries.ru
   и подставлять для него ключ с областью «Маркетплейс». Если этого нет —
   запросы вернут ошибку, FBS-остаток будет пустым, колонка покажет «—».
   Справочно: в «Общий сток» FBS НЕ входит. */

const MP_BASE = "https://marketplace-api.wildberries.ru";
const FBS_GAP = 700; /* marketplace-api мягче Statistics, свой лимит */

async function loadFBS(cab, onRetry) {
  /* problems — что не загрузилось. Непустой список ⇒ результат НЕ кэшируем
     и показываем пользователю плашку «загрузилось не всё». */
  const problems = [];
  const empty = () => ({ fbs: {}, fbsWh: {}, fbsCells: {}, sridWh: {}, problems });

  /* 1. Склады FBS продавца (id → название) */
  let whs = [];
  try {
    const w = await wbGet(`${MP_BASE}/api/v3/warehouses`, cab, false, onRetry);
    whs = Array.isArray(w) ? w : (w?.warehouses || w?.data || []);
  } catch (e) {
    console.warn(`Кабинет ${cab}: FBS-склады не загрузились — ${e.message}`);
    problems.push({ what: "FBS-остатки: список складов", why: e.message, effect: "колонки FBS пустые" });
    return empty();
  }
  const whName = {};
  (Array.isArray(whs) ? whs : []).forEach((x) => {
    const id = x.id ?? x.warehouseId ?? x.officeId;
    if (id != null) { const nm = String(x.name || x.officeName || "").replace(/^\s*мой\s+склад\s*/i, "").trim(); whName[id] = nm || ("Склад " + id); }
  });
  const whIds = Object.keys(whName);
  if (!whIds.length) { console.warn(`Кабинет ${cab}: нет складов FBS`); return empty(); }   /* складов нет — это не ошибка */

  /* 2. Баркоды товаров из карточек */
  const cards = cardsOf(cab);
  const barcodes = Object.keys(cards.byBarcode || {});
  if (!barcodes.length) {
    console.warn(`Кабинет ${cab}: нет баркодов (нужны карточки) — FBS пропущен`);
    problems.push({ what: "FBS-остатки", why: "нет баркодов товаров (справочник карточек пуст)", effect: "колонки FBS пустые" });
    return empty();
  }

  /* 3. Остатки по каждому складу, батчами по 1000 баркодов.
     fbs    — "арт · размер" → шт (сумма по складам, для дефицита);
     fbsWh  — название склада → шт (сумма по товарам, для «Остатки по складам»). */
  const fbs = {}, fbsWh = {}, fbsCells = {};
  let dupSizes = 0;
  for (const wid of whIds) {
    const nm = whName[wid];
    /* Остатки склада собираем по РАЗМЕРУ: у размера бывает 2 баркода (наш + GTIN).
       Если WB вернул одно и то же количество по обоим — это один и тот же остаток,
       считаем один раз; разные количества — разные остатки, складываем. */
    const bySize = {};   /* chrt (или «арт · размер») → { key, amts: [] } */
    for (let i = 0; i < barcodes.length; i += 1000) {
      const skus = barcodes.slice(i, i + 1000);
      let data;
      try {
        data = await wbPost(`${MP_BASE}/api/v3/stocks/${wid}`, { skus }, cab, onRetry, FBS_GAP);
      } catch (e) {
        console.warn(`Кабинет ${cab}: FBS-остатки склад ${wid} — ${e.message}`);
        problems.push({ what: `FBS-остатки склада «${nm}»`, why: e.message, effect: "FBS занижен — нет этого склада" });
        continue;
      }
      const rows = data?.stocks || data?.data?.stocks || [];
      for (const r of rows) {
        const bc = String(r.sku || r.barcode || "");
        const amt = r.amount ?? r.quantity ?? 0;
        if (!bc || !amt) continue;
        const meta = cards.byBarcode[bc];
        if (!meta) continue; /* баркод не из нашего каталога */
        const key = meta.supplierArticle + " · " + (meta.techSize || "—");
        (bySize[meta.chrt || key] ||= { key, amts: [] }).amts.push(amt);
      }
    }
    for (const { key, amts } of Object.values(bySize)) {
      const same = amts.length > 1 && amts.every((a) => a === amts[0]);
      if (same) dupSizes++;
      const amt = same ? amts[0] : amts.reduce((x, y) => x + y, 0);
      fbs[key] = (fbs[key] || 0) + amt;
      fbsWh[nm] = (fbsWh[nm] || 0) + amt;
      (fbsCells[key] ||= {})[nm] = (fbsCells[key][nm] || 0) + amt;
    }
  }
  if (dupSizes) console.log(`Кабинет ${cab}: FBS — у ${dupSizes} размеров два баркода с одинаковым остатком, посчитан один раз`);
  console.log(`Кабинет ${cab}: FBS-остатки по ${Object.keys(fbs).length} позициям, складов ${whIds.length}`);

  /* Сборочные задания FBS (Marketplace) — чтобы у каждого FBS-заказа знать склад.
     Свяжем со Statistics-заказами по srid (фолбэк rid); склад по warehouseId → имя. */
  const sridWh = {};
  try {
    const d0 = new Date(); d0.setHours(0, 0, 0, 0);
    const from = Math.floor((d0.getTime() - 10 * 864e5) / 1000);   /* ~10 дней, старт суток — стабильный URL для кэша */
    let next = 0, guard = 0;
    while (guard++ < 40) {
      const data = await wbGet(`${MP_BASE}/api/v3/orders?limit=1000&next=${next}&dateFrom=${from}`, cab, false, onRetry);
      const ords = (data && data.orders) || [];
      for (const mo of ords) {
        const wh = whName[mo.warehouseId];
        if (!wh) continue;
        if (mo.srid) sridWh[mo.srid] = wh;
        if (mo.rid) sridWh[mo.rid] = wh;
      }
      const nx = data && data.next;
      if (!ords.length || nx == null || nx === next) break;
      next = nx;
    }
    console.log(`Кабинет ${cab}: FBS-заказы со складом: ${Object.keys(sridWh).length}`);
  } catch (e) {
    console.warn(`Кабинет ${cab}: FBS-заказы (склады) не загрузились — ${e.message}`);
    problems.push({ what: "FBS-заказы: склад отгрузки", why: e.message, effect: "у FBS-заказов не будет названия склада" });
  }

  return { fbs, fbsWh, fbsCells, sridWh };
}

/* ══════════ Основная загрузка кабинета ══════════ */

export async function loadWB(n, { force = false, onRetry } = {}) {
  const issues = [];   /* что не загрузилось (кабинет при этом работает) */
  const ordFrom  = daysAgo(ORDERS_DAYS) + "T00:00:00Z";
  const urlOrders = `${WB_BASE}/orders?dateFrom=${ordFrom}&flag=0`;

  /* Заказы — старый Statistics API (не менялся) */
  const orders = await cached(`wb${n}:orders`, force,
    () => wbGet(urlOrders, n, force, onRetry));

  const all = Array.isArray(orders) ? orders : [];

  /* Справочник карточек. Меняется редко — кэшируем наравне с данными.
     Если токена «Контент» нет, воркер вернёт понятную 500: тогда
     работаем на артикулах из заказов, без размеров. */
  try {
    /* старый кэш без byBarcode не годится — из-за него FBS пропускался */
    const hit0 = force ? null : cacheGet(`wb${n}:cards`);
    /* …и кэш без склеек (imt) — тоже: по ним реклама объединяет артикулы */
    const hit = hit0 && hit0.byBarcode && Object.keys(hit0.byBarcode).length && hit0.withImt ? hit0 : null;
    if (hit) {
      /* byBarcode тоже из кэша: без него FBS-остатки молча пропускались («нет баркодов») */
      CARDS[n] = { byChrt: hit.byChrt, byNm: hit.byNm, byBarcode: hit.byBarcode || {}, ready: true, degraded: false };
      console.log(`Кабинет ${n}: каталог из кэша, ${Object.keys(hit.byChrt).length} размеров`);
    } else {
      onRetry?.("загружаю справочник артикулов", 0, 0);
      const c = await loadCards(n, onRetry);
      cacheSet(`wb${n}:cards`, { byChrt: c.byChrt, byNm: c.byNm, byBarcode: c.byBarcode, withImt: true });
    }
  } catch (e) {
    cardsOf(n).degraded = true;
    issues.push({ what: "Справочник карточек (Content API)", why: e.message,
      effect: "артикулы и размеры взяты из заказов, FBS-остатки не загрузятся" });
    console.warn(`Кабинет ${n}: справочник не загрузился — ${e.message}`);
    onRetry?.("справочник недоступен, беру артикулы из заказов", 0, 0);
  }
  buildFallbackFromOrders(n, all);

  /* Остатки — новый Analytics API */
  const stk = await cached(`wb${n}:stocks_regions_2`, force,
    () => loadStocksNew(n, onRetry));

  /* Остатки FBS (склад продавца) — best-effort, справочно.
     Сбой не роняет кабинет, но и НЕ молчит: попадает в issues → плашка
     в дашборде. Неполный результат не кэшируем, иначе «↻» 10 минут
     отдавал бы те же пустые FBS. */
  let fbsRes = { fbs: {}, fbsWh: {}, fbsCells: {}, sridWh: {} };
  try {
    fbsRes = await cached(`wb${n}:fbs3`, force, () => loadFBS(n, onRetry),
      (r) => !(r.problems && r.problems.length));
    issues.push(...(fbsRes.problems || []));
  } catch (e) {
    console.warn(`Кабинет ${n}: FBS не загрузился — ${e.message}`);
    issues.push({ what: "FBS-остатки", why: e.message, effect: "колонки FBS пустые" });
  }

  /* Обогащаем FBS-заказы именем склада продавца (по srid ↔ v3/orders) */
  const sridWh = fbsRes.sridWh || {};
  if (Object.keys(sridWh).length) {
    all.forEach((o) => { const wh = sridWh[o.srid] || sridWh[o.rid]; if (wh) o.fbsWarehouse = wh; });
  }

  const t = td(), y = yd(), w = wd();

  D[n] = {
    isOz: false,
    allOrders: all,
    todayO:  all.filter((o) => (o.date || "").startsWith(t)),
    yestO:   all.filter((o) => (o.date || "").startsWith(y)),
    orders7: all.filter((o) => { const d = o.date || ""; return d >= w && d < t; }),   /* ровно 7 полных дней, без сегодня */
    stocks:  Array.isArray(stk) ? stk : [],
    fbs:     fbsRes.fbs || {},
    fbsWh:   fbsRes.fbsWh || {},
    fbsCells: fbsRes.fbsCells || {},
    issues,                                   /* что не загрузилось — для плашки */
  };
  return D[n];
}

/* ok(data) === false ⇒ результат неполный, в кэш не кладём */
async function cached(key, force, fn, ok) {
  if (!force) {
    const hit = cacheGet(key);
    if (hit) return hit;
  }
  const data = await fn();
  if (!ok || ok(data)) cacheSet(key, data);
  return data;
}

