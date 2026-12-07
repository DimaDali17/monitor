/* Test watcher for the five Easyform (cabinet 1) FBS supplies created yesterday.
   It sends one compact Telegram snapshot when any supply status changes. */

import fs from "node:fs";
import path from "node:path";
import { WORKER } from "../js/config.js";

const CAB = 1;
const MP = "https://marketplace-api.wildberries.ru";
const SUPPLY_NAMES = ["Москва", "Казань", "Пятигорск", "Екатеринбург", "Новосибирск"];
const OK_WB_STATUSES = new Set(["sorted", "sold", "ready_for_pickup", "canceled", "canceled_by_client", "declined_by_client"]);
const MSK = "Europe/Moscow";
const STATE_PATH = process.env.BOT_STATE || ".bot-state/fbs-supply-watch.json";
const TEST_UNTIL = process.env.FBS_WATCH_TEST_UNTIL || "2026-12-10";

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
if (localDate(Date.now()) > TEST_UNTIL) {
  console.log(`Тест наблюдения завершён ${TEST_UNTIL}; проверка пропущена`);
  process.exit(0);
}
await login(DASH_PASSWORD);
const createdDay = (value) => value ? localDate(Date.parse(value)) : "";
const startOfWatch = (day) => Date.parse(`${day}T06:00:00Z`); // 09:00 Moscow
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
const suppliesResponse = await wb("GET", "/api/v3/supplies");
const supplies = Array.isArray(suppliesResponse) ? suppliesResponse : (suppliesResponse?.supplies || []);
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
  const aliases = {
    Москва: ["москва", "мск"], Казань: ["казань"], Пятигорск: ["пятигорск", "пятиг"],
    Екатеринбург: ["екатеринбург", "екб"], Новосибирск: ["новосибирск", "новосиб"],
  };
  const normalizedName = String(rawName).toLocaleLowerCase("ru-RU");
  const expected = SUPPLY_NAMES.find((x) => aliases[x].some((alias) => normalizedName.includes(alias)));
  const name = expected || String(rawName || "Склад не определён");
  const allSorted = orders.length > 0 && orders.every((o) => OK_WB_STATUSES.has(String(o.wbStatus || o.status?.wbStatus || "").toLowerCase()));
  const done = supply.done === true || !!supply.closedAt;
  const status = allSorted ? "Поставка в обработке" : done ? "Передано в доставку" : "Сборка";
  const row = { id, name, orderCount: ids.length || orders.length, status };
  const key = expected || name;
  if (!rowsByWarehouse.has(key)) rowsByWarehouse.set(key, []);
  rowsByWarehouse.get(key).push(row);
}

const snapshot = {};
for (const name of SUPPLY_NAMES) {
  const rows = rowsByWarehouse.get(name) || [];
  snapshot[name] = rows.map((row) => {
    const old = prior.snapshot?.[name]?.find((x) => x.id === row.id);
    const processing = row.status === "Поставка в обработке";
    const firstPoll = !prior.day || prior.day !== yesterday;
    return {
      ...row,
      sinceNine: processing
        ? (old?.status === "Поставка в обработке" ? old.sinceNine : Date.now())
        : null,
      atFirstPoll: processing && (old?.status === "Поставка в обработке" ? !!old.atFirstPoll : firstPoll),
    };
  });
}

const changed = !prior.day || prior.day !== yesterday
  ? true
  : SUPPLY_NAMES.some((name) => JSON.stringify((prior.snapshot?.[name] || []).map(({ id, status }) => ({ id, status }))) !==
    JSON.stringify((snapshot[name] || []).map(({ id, status }) => ({ id, status }))));

if (changed) {
  const now = Date.now();
  const firstSnapshot = !prior.day || prior.day !== yesterday;
  const formatRow = (name, row) => {
    const elapsed = row.status === "Поставка в обработке"
      ? row.atFirstPoll
        ? ` (уже было при первом опросе; не позже ${humanDuration(now - startOfWatch(localDate(now)))} после 9:00)`
        : ` (≈${humanDuration((row.sinceNine || now) - startOfWatch(localDate(now)))} с 9:00)`
      : "";
    return `${name} · ${row.id} · ${row.orderCount} зак. — ${row.status}${elapsed}`;
  };
  const lines = SUPPLY_NAMES.map((name) => {
    const rows = snapshot[name];
    if (!rows.length) return `${name} — поставка за вчера не найдена`;
    return rows.map((row) => formatRow(name, row)).join("\n");
  });
  for (const [name, rows] of rowsByWarehouse) {
    if (SUPPLY_NAMES.includes(name)) continue;
    for (const row of rows) lines.push(formatRow(name, row));
  }
  const dateLabel = yesterday.slice(8, 10) + "." + yesterday.slice(5, 7);
  await telegram(`📦 FBS ИП1 · поставки от ${dateLabel}${firstSnapshot ? " · старт наблюдения" : ""}\n${lines.join("\n")}`);
}

fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
fs.writeFileSync(STATE_PATH, JSON.stringify({ day: yesterday, snapshot }));
console.log(changed ? "Отправлен единый статус по пяти складам" : "Статусы не изменились; уведомление не отправлялось");
