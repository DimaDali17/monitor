const MSK_OFFSET = 3 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

export function buyerPriceWindow(now = Date.now()) {
  const todayMsk = Math.floor((now + MSK_OFFSET) / DAY) * DAY - MSK_OFFSET;
  return {
    since: new Date(todayMsk - 7 * DAY).toISOString(),
    to: new Date(todayMsk - 1).toISOString(),
  };
}

export function isCanceledPosting(order) {
  return [order.status, order.substatus].some((value) =>
    /^(?:canceled|cancelled)(?:_|$)|^posting_cancel(?:ed|led)(?:_|$)/i.test(String(value || "")));
}

function rubAmount(value, currencyCode) {
  const currency = String(value?.currency || value?.currency_code || currencyCode || "").trim().toUpperCase();
  if (!["RUB", "RUR", "643"].includes(currency)) return null;
  const amount = typeof value === "object" ? (value?.amount ?? value?.value) : value;
  if (amount == null || String(amount).trim() === "") return null;
  const number = Number(amount);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

export function buyerPriceForProduct(product, finance) {
  const direct = rubAmount(product.customer_price, product.customer_currency_code);
  if (direct !== null) return direct;
  if (product.sku == null) return null;
  const lines = (finance?.products || []).filter((line) => String(line.product_id ?? line.sku) === String(product.sku));
  if (lines.length !== 1) return null;
  const line = lines[0];
  return rubAmount(line.customer_price, line.customer_currency_code);
}

export function weightedBuyerPrices(lines) {
  const totals = new Map();
  for (const { article, quantity, price } of lines) {
    if (!article) continue;
    const total = totals.get(article) || { amount: 0, quantity: 0, missing: false };
    const count = Number(quantity);
    if (!Number.isFinite(price) || price < 0 || !Number.isInteger(count) || count <= 0) total.missing = true;
    else {
      total.amount += price * count;
      total.quantity += count;
    }
    totals.set(article, total);
  }
  return Object.fromEntries([...totals].flatMap(([article, t]) =>
    t.missing || !t.quantity ? [] : [[article, t.amount / t.quantity]]));
}
