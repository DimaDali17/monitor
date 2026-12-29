import { authHeader } from "./api/auth.js";
import { WORKER } from "./config.js";

const routes = new Set(["1/arts","2/arts","1/season","1/econ","2/econ","1/rashod","2/rashod"]);
const inflight = new Map();
export function readBook(path) {
  if (!routes.has(path)) throw Error("Неизвестный лист");
  if (inflight.has(path)) return inflight.get(path);
  const job = fetch(WORKER + "/books/" + path, {
    headers: authHeader(), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(60000)
  }).then(async response => {
    if (!response.ok || !response.headers.get("content-type")?.includes("text/csv")) {
      throw Error("Cloudflare " + path + " HTTP " + response.status);
    }
    const csv = await response.text();
    if (!csv.trim() || /^\s*</.test(csv)) throw Error("Пустой ответ " + path);
    return csv;
  }).finally(() => inflight.delete(path));
  inflight.set(path, job);
  return job;
}
