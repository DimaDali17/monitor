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
const SORTED_STATUSES = new Set(["sorted", "sold"]);

const mem = new Map();
globalThis.localStorage = {
  getItem: (key) => mem.get(key) ?? null,
  setItem: (key, value) => mem.set(key, String(value)),
  removeItem: (key) => mem.delete(key),
};
globalThis.location = { reload() { throw new Error("Сессия Монитора истекла"); } };

const { login, authHeader } = await import("../js/api/auth.js");
const { DASH_PASSWORD, TG_BOT_TOKEN, TG_CHAT_ID } = process.env;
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
const parsedTime = (value) => {
  const time = value ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? time : null;
};
const createdInWindow = (supply, day) => {
  const createdAt = parsedTime(supply.createdAt);
  if (!createdAt || mskParts(createdAt).day !== day) return false;
  const local = mskParts(createdAt);
  return local.hour >= 11 && supply.id != null;
};
const knownWarehouse = (value) => {
  const text = String(value || "").toLocaleLowerCase("ru-RU");
  return FALLBACK_WAREHOUSES.find((name) => WAREHOUSE_ALIASES[name].some((alias) => text.includes(alias))) || null;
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

async function telegram(text) {
  for (const chat of TG_CHAT_ID.split(",").map((x) => x.trim()).filter(Boolean)) {
    const response = await fetch(`https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
    });
    if (!response.ok) throw new Error(`Telegram ${response.status}: ${(await response.text()).slice(0, 180)}`);
  }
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
  if (knownWarehouse(raw)) return knownWarehouse(raw);
  if (office?.name) return office.city ? `${office.city} · ${office.name}` : office.name;
  return String(supply.warehouseName || supply.warehouse?.name || supply.name || "Склад не определён").trim();
};

// Create one daily watch-list at/after 10:00 MSK for supplies created yesterday after 11:00.
if ((todayParts.hour >= 10 || forceReport) && !campaigns[yesterday]) {
  const selected = supplies.filter((s) => createdInWindow(s, yesterday));
  campaigns[yesterday] = {
    day: yesterday,
    createdAt: now,
    firstScanAt: null,
    firstScanNoticeAt: null,
    checkpoint30At: null,
    allScannedAt: null,
    sortingStartedAt: null,
    lastSortingReportAt: null,
    supplies: selected.map((s) => ({
      id: String(s.id),
      warehouse: warehouseForSupply(s),
      scanAt: parsedTime(s.scanDt),
      firstSeenAt: null,
      reshipmentAt: null,
      reshipmentOrderIds: [],
      orderIds: null,
      sortedCount: null,
      sortComplete: false,
    })),
  };
  console.log(`Список поставок ${formatDay(yesterday)} создан: ${selected.length}`);
}

const activeCampaigns = Object.values(campaigns).filter((c) =>
  Array.isArray(c.supplies) && (c.day !== yesterday || todayParts.hour >= 11 || forceReport)
    && c.supplies.some((s) => !s.sortComplete && !s.reshipmentAt));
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
for (const campaign of activeCampaigns) {
  const campaignSupplies = campaign.supplies;
  const firstScans = [];
  const newReshipments = [];
  for (const item of campaignSupplies) {
    if (item.sortComplete || item.reshipmentAt) continue;
    const supply = suppliesById.get(item.id);
    if (supply) {
      item.warehouse = warehouseForSupply(supply);
      item.scanAt = parsedTime(supply.scanDt);
      if (item.scanAt && !item.firstSeenAt) {
        item.firstSeenAt = now;
        firstScans.push(item);
      }
    }
    const orderIds = reshipBySupply.get(item.id) || [];
    if (orderIds.length) {
      item.reshipmentAt = now;
      item.reshipmentOrderIds = orderIds;
      newReshipments.push(item);
    }
  }
  if (firstScans.length) {
    campaign.firstScanAt = campaign.firstScanAt
      ? Math.min(campaign.firstScanAt, ...firstScans.map((x) => x.scanAt))
      : Math.min(...firstScans.map((x) => x.scanAt));
    const scanned = campaignSupplies.filter((x) => x.scanAt);
    const lines = scanned.map((x) => `✅ №${x.id.slice(-4)} · ${x.warehouse} · ${formatTime(x.scanAt)}`);
    notifications.push(`📦 FBS ИП1 · ${formatDay(campaign.day)}\nПервую поставку отсканировали на СЦ. Отсканировано ${scanned.length} из ${campaignSupplies.length}:\n${lines.join("\n")}`);
    campaign.firstScanNoticeAt = now;
  }
  for (const item of newReshipments) {
    const id = item.reshipmentOrderIds.map((x) => `№${x}`).join(", ");
    notifications.push(`🔴 FBS · требуется пересборка\nПоставка №${item.id.slice(-4)} · ${item.warehouse}\nЗаказ ${id}\nДальше эту поставку не отслеживаю.`);
  }

  if (campaign.firstScanAt && !campaign.checkpoint30At && now >= campaign.firstScanAt + 30 * MINUTE) {
    const scanned = campaignSupplies.filter((x) => x.scanAt);
    const lines = campaignSupplies.map((x) => `${x.scanAt ? "✅" : "⏳"} №${x.id.slice(-4)} · ${x.warehouse}${x.scanAt ? ` · ${formatTime(x.scanAt)}` : " · сканирования пока нет"}`);
    notifications.push(`📦 FBS ИП1 · ${formatDay(campaign.day)} · контроль через 30 минут\nОтсканировано ${scanned.length} из ${campaignSupplies.length}:\n${lines.join("\n")}`);
    campaign.checkpoint30At = now;
  }

  const remainingForScan = campaignSupplies.filter((x) => !x.reshipmentAt);
  if (remainingForScan.length && remainingForScan.every((x) => x.scanAt) && !campaign.allScannedAt) {
    campaign.allScannedAt = now;
    campaign.sortingStartedAt = now + 3 * HOUR;
    notifications.push(`📦 FBS ИП1 · ${formatDay(campaign.day)}\n✅ Все поставки отгружены на СЦ\nОтсчёт до сводки по сортировке — 3 часа.`);
  }

  if (!campaign.allScannedAt || now < campaign.sortingStartedAt) continue;
  if (campaign.lastSortingReportAt && now < campaign.lastSortingReportAt + HOUR) continue;

  const sortingSupplies = campaignSupplies.filter((x) => !x.sortComplete && !x.reshipmentAt);
  for (const item of sortingSupplies) {
    if (!Array.isArray(item.orderIds)) {
      const result = await wb("GET", `/api/marketplace/v3/supplies/${encodeURIComponent(item.id)}/order-ids`);
      item.orderIds = (result?.orderIds || []).map(String);
    }
  }
  const allIds = sortingSupplies.flatMap((x) => x.orderIds);
  const statuses = [];
  for (let offset = 0; offset < allIds.length; offset += 1000) {
    const result = await wb("POST", "/api/v3/orders/status", { orders: allIds.slice(offset, offset + 1000).map(Number) });
    statuses.push(...(result?.orders || []));
  }
  const statusById = new Map(statuses.map((x) => [String(x.id), String(x.wbStatus || x.status?.wbStatus || "").toLowerCase()]));
  for (const item of sortingSupplies) {
    const total = item.orderIds.length;
    item.sortedCount = item.orderIds.filter((id) => SORTED_STATUSES.has(statusById.get(id))).length;
    if (total > 0 && item.sortedCount === total) item.sortComplete = true;
  }
  const summaryRows = campaignSupplies.map((x) => {
    if (x.reshipmentAt) return `🔴 №${x.id.slice(-4)} · ${x.warehouse} · пересборка`;
    const total = Array.isArray(x.orderIds) ? x.orderIds.length : null;
    const sorted = Number.isFinite(x.sortedCount) ? x.sortedCount : 0;
    const icon = total === 0 ? "🔴" : sorted === total ? "✅" : sorted === 0 ? "🔴" : "🟡";
    return `${icon} №${x.id.slice(-4)} · ${x.warehouse} · ${sorted} / ${total ?? "—"} заказов отсортировано`;
  });
  notifications.push(`📦 FBS ИП1 · ${formatDay(campaign.day)} · сортировка\n${summaryRows.join("\n")}`);
  campaign.lastSortingReportAt = now;
}

if (forceReport) {
  const rows = Object.values(campaigns).flatMap((campaign) => campaign.supplies.map((x) => {
    const scanned = x.scanAt ? `скан СЦ ${formatTime(x.scanAt, true)}` : "сканирования на СЦ нет";
    const sorting = x.reshipmentAt ? "пересборка" : Number.isFinite(x.sortedCount)
      ? `${x.sortedCount} / ${x.orderIds?.length ?? 0} отсортировано` : "сортировка ещё не проверялась";
    return `• №${x.id.slice(-4)} · ${x.warehouse} · ${scanned} · ${sorting}`;
  }));
  await telegram([`📦 FBS ИП1 · ручной отчёт · ${formatTime(now, true)}`, ...(rows.length ? rows : ["Поставки для наблюдения не найдены."])].join("\n"));
} else if (notifications.length) {
  await telegram(notifications.join("\n\n"));
}

// Keep recent campaigns so a supply that takes several days remains monitored.
for (const day of Object.keys(campaigns)) {
  if (shiftDay(day, 7) < todayParts.day && !campaigns[day].supplies.some((x) => !x.sortComplete && !x.reshipmentAt)) delete campaigns[day];
}
fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
fs.writeFileSync(STATE_PATH, JSON.stringify({ version: STATE_VERSION, campaigns }));
console.log(forceReport ? "Отправлен полный ручной отчёт" : notifications.length ? `Отправлено уведомлений: ${notifications.length}` : "Изменений для уведомления нет");

