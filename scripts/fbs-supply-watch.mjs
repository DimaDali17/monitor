/* Watch the five Easyform (cabinet 1) FBS supplies created yesterday.
   Send one compact Telegram snapshot when any supply status changes. */

import fs from "node:fs";
import path from "node:path";
import { WORKER } from "../js/config.js";

const CAB = 1;
const MP = "https://marketplace-api.wildberries.ru";
const SUPPLY_NAMES = ["Москва", "Казань", "Пятигорск", "Екатеринбург", "Новосибирск"];
const GROUPS = [...SUPPLY_NAMES, "Другие склады"];
const STATE_VERSION = 2;
const WAREHOUSE_ALIASES = {
  Москва: ["москва", "мск"], Казань: ["казань", "кзн"],
  Пятигорск: ["пятигорск", "пятиг", "птг"], Екатеринбург: ["екатеринбург", "екб"],
  Новосибирск: ["новосибирск", "новосиб", "нск"],
};
const OK_WB_STATUSES = new Set(["sorted", "sold", "ready_for_pickup", "canceled", "canceled_by_client", "declined_by_client"]);
const MSK = "Europe/Moscow";
const STATE_PATH = process.env.BOT_STATE || ".bot-state/fbs-supply-watch.json";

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

const localDate = (time) => new Intl.DateTimeFormat("en-CA", {
  timeZone: MSK, year: "numeric", month: "2-digit", day: "2-digit",
}).format(new Date(time));
const yesterday = localDate(Date.now() - 86400000);
await login(DASH_PASSWORD);
const createdDay = (value) => value ? localDate(Date.parse(value)) : "";
const startOfWatch = (day) => Date.parse(`${day}T07:00:00Z`); // 10:00 Moscow
const warehouseGroup = (value) => {
  const text = String(value || "").toLocaleLowerCase("ru-RU");
  return SUPPLY_NAMES.find((name) => WAREHOUSE_ALIASES[name].some((alias) => text.includes(alias))) || "Другие склады";
};
const humanDuration = (ms) => {
  const mins = Math.max(0, Math.round(ms / 60000));
  const hours = Math.floor(mins / 60), rest = mins % 60;
  return hours ? `${hours} ч${rest ? ` ${rest} мин` : ""}` : `${rest} мин`;
};
async function wb(method, route, body) {
  const url = `${WORKER}/?cab=${CAB}&url=${encodeURIComponent(MP + route)}`;
  const response = await fetch(url, {
    method,
    headers: { ...authHeader(), ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`WB ${response.status}: ${text.slice(0, 180)}`);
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
const previousSnapshot = Object.fromEntries(GROUPS.map((name) => [name, []]));
for (const [oldGroup, rows] of Object.entries(prior.snapshot || {})) {
  for (const row of rows || []) {
    const group = GROUPS.includes(oldGroup) ? oldGroup : warehouseGroup(row.name || oldGroup);
    previousSnapshot[group].push(row);
  }
}
for (const rows of Object.values(previousSnapshot)) rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
const supplies = [];
let supplyNext = 0;
for (let page = 0; page < 20; page++) {
  const result = await wb("GET", `/api/v3/supplies?limit=1000&next=${supplyNext}`);
  supplies.push(...(Array.isArray(result) ? result : (result?.supplies || [])));
  const next = result?.next;
  if (next == null || next === 0 || next === supplyNext) break;
  supplyNext = next;
}
const yesterdaySupplies = supplies.filter((s) => createdDay(s.createdAt) === yesterday && s.id);
const idsBySupply = new Map();
const allOrderIds = [];
for (const supply of yesterdaySupplies) {
  const result = await wb("GET", `/api/marketplace/v3/supplies/${encodeURIComponent(supply.id)}/order-ids`);
  const ids = result?.orderIds || [];
  idsBySupply.set(String(supply.id), ids.map(String));
  allOrderIds.push(...ids);
}

const orderStatuses = [];
for (let offset = 0; offset < allOrderIds.length; offset += 1000) {
  const result = await wb("POST", "/api/v3/orders/status", { orders: allOrderIds.slice(offset, offset + 1000) });
  orderStatuses.push(...(result?.orders || []));
}
const byOrder = new Map();
for (const order of orderStatuses) {
  if (order.id != null) byOrder.set(String(order.id), order);
}

const rowsByWarehouse = new Map();
for (const supply of yesterdaySupplies) {
  const id = String(supply.id);
  const ids = idsBySupply.get(id) || [];
  const orders = ids.map((orderId) => byOrder.get(orderId)).filter(Boolean);
  const rawName = supply.warehouseName || supply.warehouse?.name || supply.name || "";
  const name = warehouseGroup(rawName);
  const allSorted = orders.length > 0 && orders.every((o) => OK_WB_STATUSES.has(String(o.wbStatus || o.status?.wbStatus || "").toLowerCase()));
  const done = supply.done === true || !!supply.closedAt;
  const status = allSorted ? "Поставка в обработке" : done ? "Передано в доставку" : "Сборка";
  const row = { id, name, orderCount: ids.length || orders.length, status };
  if (!rowsByWarehouse.has(name)) rowsByWarehouse.set(name, []);
  rowsByWarehouse.get(name).push(row);
}

const snapshot = {};
for (const name of GROUPS) {
  const rows = rowsByWarehouse.get(name) || [];
  snapshot[name] = rows.map((row) => {
    const old = previousSnapshot[name].find((x) => x.id === row.id);
    const processing = row.status === "Поставка в обработке";
    return {
      ...row,
      processingSeenAt: processing
        ? (old?.status === "Поставка в обработке" ? old.processingSeenAt : Date.now())
        : null,
    };
  });
}

const firstSnapshot = !prior.day || prior.day !== yesterday;
const forceReport = process.env.FORCE_REPORT === "true";
const changed = forceReport || firstSnapshot
  ? true
  : GROUPS.some((name) => JSON.stringify(previousSnapshot[name].map(({ id, status }) => ({ id, status }))) !==
    JSON.stringify((snapshot[name] || []).map(({ id, status }) => ({ id, status })).sort((a, b) => String(a.id).localeCompare(String(b.id)))));

if (changed) {
  const now = Date.now();
  const formatRow = (name, row) => {
    const old = previousSnapshot[name].find((x) => x.id === row.id);
    const newlyProcessing = !firstSnapshot && row.status === "Поставка в обработке" && old?.status !== row.status;
    const elapsed = newlyProcessing
      ? ` (≈${humanDuration((row.processingSeenAt || now) - startOfWatch(localDate(now)))} от 10:00)`
      : "";
    const shortId = String(row.id).slice(-4);
    const status = row.status === "Поставка в обработке" ? "В обработке" : row.status;
    return `№${shortId} · ${row.orderCount} зак. · ${status}${elapsed}`;
  };
  const lines = GROUPS.map((name) => {
    const rows = snapshot[name];
    if (!rows.length && name !== "Другие склады") return `${name}: нет поставки`;
    if (!rows.length) return "";
    return `${name}: ${rows.map((row) => formatRow(name, row)).join("; ")}`;
  });
  const dateLabel = yesterday.slice(8, 10) + "." + yesterday.slice(5, 7);
  const clock = new Intl.DateTimeFormat("ru-RU", { timeZone: MSK, hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(now));
  const header = `📦 FBS ИП1 · ${dateLabel} · с 10:00${firstSnapshot ? ` · первый опрос ${clock}` : ""}`;
  await telegram([header, ...lines.filter(Boolean)].join("\n"));
}

fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
fs.writeFileSync(STATE_PATH, JSON.stringify({ version: STATE_VERSION, day: yesterday, snapshot }));
console.log(changed ? "Отправлен единый статус по пяти складам" : "Статусы не изменились; уведомление не отправлялось");
