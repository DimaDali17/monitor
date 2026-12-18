/* Track yesterday's Easyform FBS supplies through scan, sorting and redispatch. */
import fs from "node:fs";
import path from "node:path";
import { WORKER } from "../js/config.js";

const CAB = 1;
const MP = "https://marketplace-api.wildberries.ru";
const MSK = "Europe/Moscow";
const STATE_VERSION = 3;
const STATE_PATH = process.env.BOT_STATE || ".bot-state/fbs-supply-watch/state.json";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WAREHOUSE_ALIASES = {
  Москва: ["москва", "мск"], Казань: ["казань", "кзн"],
  Пятигорск: ["пятигорск", "пятиг", "птг"], Екатеринбург: ["екатеринбург", "екб"],
  Новосибирск: ["новосибирск", "новосиб", "нск"],
};
const FALLBACK_WAREHOUSES = Object.keys(WAREHOUSE_ALIASES);

const mem = new Map();
globalThis.localStorage = {
  getItem: (key) => mem.get(key) ?? null,
  setItem: (key, value) => mem.set(key, String(value)),
  removeItem: (key) => mem.delete(key),
};
globalThis.location = { reload() { throw new Error("Сессия Монитора истекла"); } };

const { login, authHeader } = await import("../js/api/auth.js");
const { DASH_PASSWORD, TG_BOT_TOKEN, TG_CHAT_ID, TG_COMMAND_CHAT_ID } = process.env;
if (!DASH_PASSWORD || !TG_BOT_TOKEN || !TG_CHAT_ID) throw new Error("Нужны DASH_PASSWORD, TG_BOT_TOKEN и TG_CHAT_ID");

const now = Date.now();
const mskParts = (time) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: MSK, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(time)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
};
const todayParts = mskParts(now);
const forceReport = process.env.FORCE_REPORT === "true";
const shiftDay = (day, amount) => {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + amount);
  return d.toISOString().slice(0, 10);
};
const yesterday = shiftDay(todayParts.day, -1);
const formatTime = (time, withDate = false) => new Intl.DateTimeFormat("ru-RU", {
  timeZone: MSK,
  ...(withDate ? { day: "2-digit", month: "2-digit" } : {}),
  hour: "2-digit", minute: "2-digit", hour12: false,
}).format(new Date(time));
const formatDay = (day) => `${day.slice(8, 10)}.${day.slice(5, 7)}`;

// These WB statuses confirm that the order has passed warehouse sorting.
const SORTING_PASSED_STATUSES = new Set(["sorted", "ready_for_pickup", "sold"]);
function recordSortingProgress(item, orderIds, statusById) {
  const previouslyConfirmed = new Set(item.sortingPassedOrderIds ?? []);
  item.sortingPassedOrderIds = orderIds.filter((id) =>
    previouslyConfirmed.has(id) || SORTING_PASSED_STATUSES.has(statusById.get(id)));
  item.sortedCount = item.sortingPassedOrderIds.length;
  return item.sortedCount;
}
function sortingReport(campaign, checkedAt) {
  const rows = campaign.supplies.map(item => ({
    item,
    city: reportWarehouse(item.warehouse).replace(/\s+/g, " "),
    complete: Boolean(item.sortComplete && !item.reshipmentAt),
  })).sort((a, b) => a.city.localeCompare(b.city, "ru", { sensitivity: "base" }) || a.complete - b.complete);
  const cityWidth = Math.max(5, ...rows.map(row => row.city.length));
  const complete = rows.filter(row => row.complete).length;
  const day = formatDay(campaign.day);
  const heading = `<b>📦 Сортировка FBS · поставки ${day}</b>\nПроверка ${formatTime(checkedAt)} МСК · полностью отсортировано ${complete} из ${rows.length}`;
  const header = "Город".padEnd(cityWidth) + "  Дата   №     Сорт./шт  Статус";
  const parts = [];
  let table = header;
  const append = () => parts.push({ text: heading + "\n<pre>" + esc(table) + "</pre>", parseMode: "HTML" });
  for (const { item, city, complete } of rows) {
    const total = item.orderIds?.length;
    const sorted = complete && total ? total : item.sortedCount;
    const progress = (Number.isFinite(sorted) ? sorted : "—") + "/" + (total || "—");
    const status = item.reshipmentAt ? `🔴 Повторно: ${item.reshipmentOrderIds?.length ?? 0}` : complete ? "🟢" : "🟡";
    const line = `${city.padEnd(cityWidth)}  ${day}  ${item.id.slice(-4)}  ${progress.padEnd(8)}  ${status}`;
    if (table !== header && heading.length + table.length + line.length > 3900) {
      append();
      table = header;
    }
    table += "\n" + line;
  }
  append();
  return parts;
}

const formatElapsed = (milliseconds) => {
  const totalMinutes = Math.max(0, Math.floor(milliseconds / MINUTE));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours ? `${hours} ч ${minutes} мин` : `${minutes} мин`;
};
const parsedTime = (value) => {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
};
const createdOnDay = (supply, day) => {
  const createdAt = parsedTime(supply.createdAt);
  return supply.id != null && createdAt !== null && mskParts(createdAt).day === day;
};
const reportWarehouse = (value) => {
  const text = String(value || "").toLocaleLowerCase("ru-RU");
  if (text.includes("шушар")) return "Шушары";
  if (text.includes("моск") || text.includes("мск")) return "Мск";
  if (text.includes("урал") || text.includes("екатерин") || text.includes("екб")) return "Урал";
  if (text.includes("новосибир") || text.includes("новосиб") || text.includes("нск")) return "Нск";
  if (text.includes("пятигор") || text.includes("пятиг") || text.includes("птг")) return "Юг";
  if (text.includes("казан") || text.includes("кзн")) return "Казань";
  if (text.includes("краснодар")) return "Краснодар";
  return String(value || "Склад не определён").trim();
};

async function wb(method, route, body) {
  const url = `${WORKER}/?cab=${CAB}&url=${encodeURIComponent(MP + route)}`;
  const response = await fetch(url, {
    method,
    headers: { ...authHeader(), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`WB ${response.status}: ${text.slice(0, 220)}`);
  return text.trim() ? JSON.parse(text) : null;
}

function esc(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function telegram(text, parseMode) {
  for (const chat of TG_CHAT_ID.split(",").map((x) => x.trim()).filter(Boolean)) {
    const response = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text, ...(parseMode ? { parse_mode: parseMode } : {}), disable_web_page_preview: true }),
    });
    if (!response.ok) throw new Error(`Telegram ${response.status}: ${(await response.text()).slice(0, 180)}`);
  }
}

async function telegramTo(chatId, text, parseMode) {
  const response = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, ...(parseMode ? { parse_mode: parseMode } : {}), disable_web_page_preview: true }),
  });
  if (!response.ok) throw new Error(`Telegram ${response.status}: ${(await response.text()).slice(0, 180)}`);
}

async function telegramUpdates(offset) {
  const response = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/getUpdates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ offset, limit: 100, timeout: 0, allowed_updates: ["message"] }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok) {
    const description = result.description || `HTTP ${response.status}`;
    if (/webhook/i.test(description)) throw new Error(`Telegram updates недоступны: ${description}`);
    throw new Error(`Telegram getUpdates: ${description}`);
  }
  return result.result || [];
}

const isStartMessage = (text) => /^\/start(?:@\w+)?(?:\s.*)?$/i.test(String(text || "").trim());
const isFbsReportMessage = (text) => /^\/fbs(?:@ef_return_bot)?$/i.test(String(text || "").trim());
function parseFfPickupMessage(text) {
  const value = String(text || "").trim().toLocaleLowerCase("ru-RU").replace(/ё/g, "е").replace(/[.!?]+$/g, "").trim();
  const match = value.match(/^\/(?:ff|fulfillment)(?:@\w+)?(?:\s+забрал)?(?:\s+(.+))?$/)
    || value.match(/^@ef_return_bot\s*\/(?:ff|fulfillment)(?:\s+(.+))?$/)
    || value.match(/^(?:фф|фулфилмент)\s+забрал(?:\s+товар)?(?:\s+(?:в\s+)?(\d\S*))?$/);
  return match ? { time: match[1] ?? null } : null;
}

function resolveFfPickupTime(time, sentAt, pickupDay) {
  if (time === null) return { startedAt: sentAt };
  const match = time.match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  if (!match) return { error: "Укажи время по Москве в формате ЧЧ:ММ. Например: /ff@ef_return_bot 12:45." };
  const startedAt = Date.parse(`${pickupDay}T${match[1].padStart(2, "0")}:${match[2]}:00+03:00`);
  if (startedAt > sentAt) return { error: "Время приезда ФФ не может быть позже отправки сообщения. Проверь время по Москве." };
  return { startedAt };
}

const prior = (() => {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, "utf8")); } catch { return {}; }
})();
const campaigns = prior.version === STATE_VERSION && prior.campaigns && typeof prior.campaigns === "object"
  ? prior.campaigns : {};
await login(DASH_PASSWORD);

const supplies = [];
let next = 0;
for (let page = 0; page < 20; page++) {
  const result = await wb("GET", `/api/v3/supplies?limit=1000&next=${next}`);
  supplies.push(...(Array.isArray(result) ? result : (result?.supplies || [])));
  const cursor = result?.next;
  if (cursor == null || cursor === 0 || cursor === next) break;
  next = cursor;
}
const suppliesById = new Map(supplies.filter((s) => s.id != null).map((s) => [String(s.id), s]));
const officesResult = await wb("GET", "/api/v3/offices");
const officesById = new Map((Array.isArray(officesResult) ? officesResult : []).map((x) => [String(x.id), x]));
const warehouseForSupply = (supply) => {
  const office = officesById.get(String(supply.destinationOfficeId));
  const raw = [office?.city, office?.name, supply.warehouseName, supply.warehouse?.name, supply.name].filter(Boolean).join(" ");
  return reportWarehouse(raw || office?.name || supply.warehouseName || supply.warehouse?.name || supply.name);
};
const orderIdsForSupply = async (item) => {
  if (!Array.isArray(item.orderIds)) {
    const result = await wb("GET", `/api/marketplace/v3/supplies/${encodeURIComponent(item.id)}/order-ids`);
    item.orderIds = (result?.orderIds || []).map(String);
  }
  return item.orderIds;
};

async function orderStatuses(orderIds) {
  const statusById = new Map();
  for (let offset = 0; offset < orderIds.length; offset += 1000) {
    const orders = orderIds.slice(offset, offset + 1000).map(Number);
    const result = await wb("POST", "/api/v3/orders/status", { orders });
    for (const order of result?.orders || []) {
      statusById.set(String(order.id), String(order.wbStatus || order.status?.wbStatus || "").toLowerCase());
    }
  }
  return statusById;
}

// At 10:00 MSK, start the watch-list for the full previous calendar day.
if (todayParts.hour >= 10 || forceReport) {
  const campaign = campaigns[yesterday] ||= {
    day: yesterday,
    createdAt: now,
    firstScanAt: null,
    firstScanNoticeAt: null,
    checkpoint30At: null,
    allScannedAt: null,
    sortingStartedAt: null,
    lastSortingReportAt: null,
    supplies: [],
  };
  const existing = new Set(campaign.supplies.map((item) => item.id));
  let added = 0;
  for (const supply of suppliesById.values()) {
    if (!createdOnDay(supply, yesterday) || existing.has(String(supply.id))) continue;
    campaign.supplies.push({
      id: String(supply.id),
      warehouse: warehouseForSupply(supply),
      scanAt: parsedTime(supply.scanDt),
      firstSeenAt: null,
      reshipmentAt: null,
      reshipmentOrderIds: [],
      orderIds: null,
      sortedCount: null,
      sortComplete: false,
    });
    added++;
  }
  if (added) {
    if (campaign.firstScanNoticeAt || campaign.allScannedNoticeAt) campaign.rosterNoticePending = true;
    console.log(`Список поставок ${formatDay(yesterday)}: ${campaign.supplies.length}, добавлено ${added}`);
  }
}

// Poll Telegram once per workflow run. “ФФ забрал” starts the clock for
// all supplies in yesterday's watch-list, using Telegram's original message time.
const reportChats = new Set();
let telegramUpdateOffset = Number.isSafeInteger(prior.telegramUpdateOffset) ? prior.telegramUpdateOffset : 0;
try {
  const allowedChats = new Set([...TG_CHAT_ID.split(","), ...(TG_COMMAND_CHAT_ID || "").split(",")].map((x) => x.trim()).filter(Boolean));
  const updates = await telegramUpdates(telegramUpdateOffset + 1);
  const commandStats = { updates: updates.length, ffFromAllowedChat: 0, ffFromOtherChat: 0, fbsFromAllowedChat: 0, fbsFromOtherChat: 0, alreadyStarted: 0 };
  for (const update of updates) {
    telegramUpdateOffset = Math.max(telegramUpdateOffset, Number(update.update_id) || 0);
    const message = update.message;
    if (!message?.chat?.id || message.from?.is_bot) continue;
    const chatId = String(message.chat.id);
    const ffCommand = parseFfPickupMessage(message.text);
    const isFbsCommand = isFbsReportMessage(message.text);
    if (!allowedChats.has(chatId)) {
      if (ffCommand) commandStats.ffFromOtherChat++;
      if (isFbsCommand) commandStats.fbsFromOtherChat++;
      continue;
    }
    if (isStartMessage(message.text)) {
      await telegramTo(chatId, "/ff — ФФ забрал все поставки из вчерашнего списка. /ff 12:45 — указать фактическое время приезда ФФ по Москве. Без времени беру время сообщения. /fbs — полный отчёт по поставкам.");
      continue;
    }
    if (isFbsCommand) {
      commandStats.fbsFromAllowedChat++;
      reportChats.add(chatId);
      continue;
    }
    if (!ffCommand) continue;
    commandStats.ffFromAllowedChat++;

    const sentAt = Number(message.date) * 1000;
    const age = Date.now() - sentAt;
    if (!Number.isFinite(age) || age < 0) {
      await telegramTo(chatId, "Не удалось определить время отправки. Отправь /ff@ef_return_bot новым сообщением.");
      continue;
    }
    if (age > 24 * HOUR) {
      await telegramTo(chatId, "Не запускаю отсчёт: сообщение слишком старое. Отправь /ff@ef_return_bot новым сообщением.");
      continue;
    }
    const pickupDay = mskParts(sentAt).day;
    const { startedAt, error } = resolveFfPickupTime(ffCommand.time, sentAt, pickupDay);
    if (error) {
      await telegramTo(chatId, error);
      continue;
    }
    const campaignDay = shiftDay(pickupDay, -1);
    const campaign = campaigns[campaignDay];
    if (!campaign || !campaign.supplies?.length) {
      await telegramTo(chatId, `Не нашёл список поставок за ${formatDay(campaignDay)}. Отсчёт не запущен.`);
      continue;
    }
    if (campaign.fulfillmentAt) {
      commandStats.alreadyStarted++;
      await telegramTo(chatId, `Отсчёт для поставок за ${formatDay(campaignDay)} уже запущен: ${formatTime(campaign.fulfillmentAt)} МСК.`);
      continue;
    }
    campaign.fulfillmentAt = startedAt;
    campaign.fulfillmentScanNotices = {};
    const timeLabel = ffCommand.time === null ? "время сообщения" : "указанное время";
    await telegramTo(chatId, `⏱ Принял «ФФ забрал» за ${formatDay(campaignDay)}. Начало отсчёта: ${formatTime(startedAt)} МСК (${timeLabel}). Проверяю все ${campaign.supplies.length} поставок до сканирования на СЦ.`);
    console.log(`Отсчёт ФФ для поставок ${formatDay(campaignDay)}: ${new Date(startedAt).toISOString()} (${timeLabel})`);
  }
  console.log(`Входящие Telegram: ${JSON.stringify(commandStats)}`);
} catch (error) {
  // Do not let an unavailable Telegram update channel interrupt WB status checks.
  console.error(`Не удалось прочитать входящие сообщения Telegram: ${String(error).slice(0, 240)}`);
}

const hasReachedSc = (item) => Boolean(item.scanAt || item.acceptedAt);
const needsScanTime = (campaign, item) => Boolean(
  campaign.fulfillmentAt && item.acceptedAt && !item.scanAt && shiftDay(campaign.day, 7) >= todayParts.day
);
function supplyHeading(item, day) {
  const date = formatDay(day).replace(/^0/, "");
  return `<b>№${esc(item.id.slice(-4))} · ${esc(item.warehouse)} (${date})</b>`;
}

function scTableMessages(title, day, entries) {
  const rows = entries.map(({ item, count }) => ({
    city: String(item.warehouse || "—").replace(/\s+/g, " ").trim(),
    id: item.id.slice(-4),
    count: Number.isFinite(count) ? String(count) : "—",
    arrived: hasReachedSc(item),
    reship: Boolean(item.reshipmentAt),
  })).sort((a, b) => a.city.localeCompare(b.city, "ru", { sensitivity: "base" }) || a.arrived - b.arrived);
  const cityWidth = Math.max(5, ...rows.map(row => row.city.length));
  const arrived = rows.filter(row => row.arrived).length;
  const heading = `<b>📦 ${title}</b>\n✅ На СЦ ${arrived} из ${rows.length} · 🟡 Ждём ${rows.length - arrived}`;
  const header = "Город".padEnd(cityWidth) + "  Дата   №      Шт  Ждём  На СЦ";
  let table = header;
  const parts = [];
  const append = () => parts.push({ text: heading + "\n<pre>" + esc(table) + "</pre>", parseMode: "HTML" });
  for (const row of rows) {
    const status = row.arrived ? "      ✅" : "🟡";
    const line = `${row.city.padEnd(cityWidth)}  ${formatDay(day)}  ${row.id}  ${row.count.padStart(3)}  ${status}${row.reship ? "  🔴 Повторная отгрузка" : ""}`;
    if (table.length + line.length + heading.length > 3900 && table !== header) {
      append();
      table = header;
    }
    table += "\n" + line;
  }
  append();
  return parts;
}

const activeCampaigns = Object.values(campaigns).filter((c) =>
  Array.isArray(c.supplies) && (c.day !== yesterday || todayParts.hour >= 11 || forceReport)
    && (c.rosterNoticePending || c.supplies.some((s) => (!s.sortComplete && !s.reshipmentAt) || needsScanTime(c, s))));
const trackedSupplyIds = new Set(activeCampaigns.flatMap((c) => c.supplies.map((s) => s.id)));
const reshipments = activeCampaigns.length
  ? ((await wb("GET", "/api/v3/supplies/orders/reshipment"))?.orders || [])
  : [];
const reshipBySupply = new Map();
for (const item of reshipments) {
  const supplyId = String(item.supplyID ?? "");
  if (trackedSupplyIds.has(supplyId)) {
    if (!reshipBySupply.has(supplyId)) reshipBySupply.set(supplyId, []);
    reshipBySupply.get(supplyId).push(String(item.orderID));
  }
}

const notifications = [];
let detailBudget = 8;
const scanChecks = { details: 0, timesFound: 0, missing: 0, ordersPastSorting: 0 };
for (const campaign of activeCampaigns) {
  const campaignSupplies = campaign.supplies;
  const newReshipments = [];
  const suppliesWithoutScanTime = [];
  for (const item of campaignSupplies) {
    if ((item.sortComplete || item.reshipmentAt) && !needsScanTime(campaign, item)) continue;
    const supply = suppliesById.get(item.id);
    if (supply) {
      item.warehouse = warehouseForSupply(supply);
      item.scanAt = parsedTime(supply.scanDt) ?? item.scanAt ?? null;
      if (!item.scanAt && (supply.done === true || supply.closedAt) && detailBudget > 0) {
        detailBudget--;
        scanChecks.details++;
        try {
          const detail = await wb("GET", `/api/v3/supplies/${encodeURIComponent(item.id)}`);
          item.scanAt = parsedTime(detail?.scanDt);
          if (item.scanAt) scanChecks.timesFound++;
          else {
            scanChecks.missing++;
            if (!item.acceptedAt && !reshipBySupply.has(item.id)) suppliesWithoutScanTime.push(item);
          }
        } catch (error) {
          console.warn("Не удалось уточнить сканирование поставки WB:", String(error).slice(0, 100));
          detailBudget = 0;
        }
      }
    }
    const orderIds = reshipBySupply.get(item.id) || [];
    if (orderIds.length) {
      item.reshipmentAt = now;
      item.reshipmentOrderIds = orderIds;
      newReshipments.push(item);
    }
  }
  if (suppliesWithoutScanTime.length) {
    try {
      const idsBySupply = new Map();
      for (const item of suppliesWithoutScanTime) idsBySupply.set(item, await orderIdsForSupply(item));
      const statusById = await orderStatuses([...idsBySupply.values()].flat());
      for (const [item, ids] of idsBySupply) {
        const sorted = recordSortingProgress(item, ids, statusById);
        scanChecks.ordersPastSorting += sorted;
        if (sorted > 0) item.acceptedAt ??= now;
      }
    } catch (error) {
      console.warn("Не удалось уточнить сортировку поставок без времени сканирования:", String(error).slice(0, 100));
    }
  }
  const arrived = campaignSupplies.filter(hasReachedSc);
  const allArrived = campaignSupplies.length > 0 && arrived.length === campaignSupplies.length;
  const checkpointDue = campaign.firstScanNoticeAt && !campaign.checkpoint30At
    && now >= campaign.firstScanNoticeAt + 30 * MINUTE;
  const arrivalSummary = `На СЦ: ${arrived.length} из ${campaignSupplies.length}`;
  if (campaign.rosterNoticePending) {
    const rows = [];
    for (const item of campaignSupplies) {
      const ids = hasReachedSc(item) ? await orderIdsForSupply(item) : item.orderIds;
      rows.push({ item, count: ids?.length });
    }
    notifications.push(...scTableMessages("Уточнение по отгрузке на СЦ", campaign.day, rows));
    campaign.rosterNoticePending = false;
    if (checkpointDue) campaign.checkpoint30At = now;
    if (allArrived) campaign.allScannedNoticeAt ||= now;
    else if (campaign.allScannedAt) {
      campaign.allScannedAt = null;
      campaign.allScannedNoticeAt = null;
      campaign.sortingStartedAt = null;
    }
  }
  if (arrived.length && !campaign.firstScanNoticeAt) {
    campaign.firstScanAt = now;
    campaign.scanDay = formatDay(campaign.day);
    const lines = [];
    for (const item of campaignSupplies) {
      const ids = hasReachedSc(item) ? await orderIdsForSupply(item) : item.orderIds;
      lines.push({ item, count: ids?.length });
    }
    if (allArrived) campaign.allScannedNoticeAt = now;
    notifications.push(...scTableMessages("Отгрузка на СЦ", campaign.day, lines));
    campaign.firstScanNoticeAt = now;
  }
  const sortingDue = Boolean(campaign.allScannedAt && now >= campaign.sortingStartedAt);
  for (const item of newReshipments) {
    const ids = await orderIdsForSupply(item);
    const statusById = await orderStatuses(ids);
    const sorted = recordSortingProgress(item, ids, statusById);
    if (sortingDue) continue;
    const reshipmentCount = item.reshipmentOrderIds.length;
    notifications.push({
      text: `<b>📦 Приёмка FBS на СЦ</b>\n\n${supplyHeading(item, campaign.day)}\n🔴 Повторно отгрузить: ${reshipmentCount} · прошли сортировку: ${sorted} из ${ids.length}`,
      parseMode: "HTML",
    });
  }

  if (checkpointDue && !campaign.checkpoint30At) {
    campaign.checkpoint30At = now;
    if (!allArrived || !campaign.allScannedNoticeAt) {
      const lines = [];
      for (const item of campaignSupplies) {
        const ids = await orderIdsForSupply(item);
        lines.push({ item, count: ids.length });
      }
      notifications.push(...scTableMessages("Отгрузка на СЦ · контроль через 30 минут", campaign.day, lines));
      if (allArrived) campaign.allScannedNoticeAt = now;
    }
  }

  if (allArrived && !campaign.allScannedAt) {
    campaign.allScannedAt = now;
    campaign.sortingStartedAt = now + 3 * HOUR;
    if (!campaign.allScannedNoticeAt) {
      notifications.push(`Отгрузка на СЦ · поставки ${formatDay(campaign.day)}\n✅ Все поставки отгружены на СЦ · ${arrivalSummary}`);
      campaign.allScannedNoticeAt = now;
    }
  }

  if (!campaign.allScannedAt || now < campaign.sortingStartedAt) continue;
  const sortingSupplies = campaignSupplies.filter((x) => !x.sortComplete && !x.reshipmentAt);
  for (const item of sortingSupplies) {
    await orderIdsForSupply(item);
  }
  const statusById = await orderStatuses(sortingSupplies.flatMap((x) => x.orderIds));
  let newlySorted = false;
  for (const item of sortingSupplies) {
    const total = item.orderIds.length;
    const sorted = recordSortingProgress(item, item.orderIds, statusById);
    if (total > 0 && sorted === total) {
      item.sortComplete = true;
      newlySorted = true;
    }
  }
  if (!campaign.lastSortingReportAt || newlySorted || newReshipments.length) {
    notifications.push(...sortingReport(campaign, now));
    campaign.lastSortingReportAt = now;
  }
}

// A late pickup command can arrive after all supplies have finished sorting.
for (const campaign of Object.values(campaigns)) {
  if (!campaign.fulfillmentAt) continue;
  campaign.fulfillmentScanNotices ||= {};
  const acceptedAfterFf = campaign.supplies.filter((item) => item.scanAt >= campaign.fulfillmentAt
    && !campaign.fulfillmentScanNotices[item.id]);
  if (acceptedAfterFf.length) {
    const lines = acceptedAfterFf.map((item) => {
      campaign.fulfillmentScanNotices[item.id] = item.scanAt;
      return `✅ №${item.id.slice(-4)} · ${item.warehouse} · скан СЦ ${formatTime(item.scanAt)} · от ФФ до СЦ ${formatElapsed(item.scanAt - campaign.fulfillmentAt)}`;
    });
    notifications.push(`⏱ ФФ забрал · поставки ${formatDay(campaign.day)}\n${lines.join("\n")}`);
  }
}

console.log(`Проверка сканов WB: ${JSON.stringify(scanChecks)}`);

if (forceReport || reportChats.size) {
  const rows = Object.values(campaigns).flatMap((campaign) => campaign.supplies.map((x) => {
    const scanned = x.scanAt ? formatTime(x.scanAt, true)
      : x.acceptedAt ? "в обработке (WB пока не указал время сканирования)"
      : "WB не предоставил время сканирования";
    const total = Array.isArray(x.orderIds) ? x.orderIds.length : null;
    const sorting = x.reshipmentAt ? `🔴 пересборка: ${x.reshipmentOrderIds?.length ?? 0} заказов`
      : Number.isFinite(x.sortedCount) ? `отсортировано: ${x.sortedCount} из ${total ?? "—"}`
      : "ещё не проверялась";
    const supplyDay = formatDay(campaign.day).replace(/^0/, "");
    return `<b>№${esc(x.id.slice(-4))} · ${esc(x.warehouse)} (${esc(supplyDay)})</b>\nСЦ: ${esc(scanned)}\nСортировка: ${sorting}`;
  }));
  const heading = `<b>📦 FBS ИП1 · ручной отчёт</b>\n${formatTime(now, true)}`;
  const reportParts = [heading];
  for (const row of rows.length ? rows : ["Поставки для наблюдения не найдены."]) {
    const last = reportParts.length - 1;
    const combined = reportParts[last] + "\n\n" + row;
    if (combined.length <= 3900) reportParts[last] = combined;
    else reportParts.push(row);
  }
  const destinations = new Set(reportChats);
  if (forceReport) {
    for (const id of TG_CHAT_ID.split(",").map((value) => value.trim()).filter(Boolean)) destinations.add(id);
  }
  for (const chatId of destinations) {
    for (const part of reportParts) await telegramTo(chatId, part, "HTML");
  }
  console.log("Отправлен полный ручной отчёт");
}
if (notifications.length) {
  for (const notification of notifications) {
    if (typeof notification === "string") await telegram(notification);
    else await telegram(notification.text, notification.parseMode);
  }
}

// Keep recent campaigns so a supply that takes several days remains monitored.
for (const day of Object.keys(campaigns)) {
  if (shiftDay(day, 7) < todayParts.day && !campaigns[day].supplies.some((x) => !x.sortComplete && !x.reshipmentAt)) delete campaigns[day];
}
fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
fs.writeFileSync(STATE_PATH, JSON.stringify({ version: STATE_VERSION, telegramUpdateOffset, campaigns }));
if (!forceReport) {
  console.log(notifications.length ? `Отправлено уведомлений: ${notifications.length}` : "Изменений для уведомления нет");
}

