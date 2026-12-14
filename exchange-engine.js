// Deterministic spot limit-order matching core.
// Pure function only: no balances, persistence, custody, or order acceptance.
// Callers must lock balances and persist all results atomically in PostgreSQL.
const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\\.[0-9]{1,18})?$/;

function amount(value, field) {
  const s = String(value);
  if (!DECIMAL.test(s)) throw new TypeError(`invalid ${field}`);
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) throw new TypeError(`invalid ${field}`);
  return n;
}

function time(value) {
  const n = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(n)) throw new TypeError("invalid order timestamp");
  return n;
}

function compareTime(a, b) {
  const delta = time(a.createdAt) - time(b.createdAt);
  if (delta) return delta;
  return String(a.id).localeCompare(String(b.id));
}

export function matchLimitOrder(incoming, restingOrders) {
  if (!incoming || !["buy", "sell"].includes(incoming.side)) throw new TypeError("invalid side");
  if (!incoming.id || !incoming.marketId) throw new TypeError("order id and marketId required");
  const incomingPrice = amount(incoming.price, "price");
  let remaining = amount(incoming.remainingQuantity ?? incoming.quantity, "quantity");
  const opposite = incoming.side === "buy" ? "sell" : "buy";

  const candidates = restingOrders
    .filter(o => o && o.id !== incoming.id && o.marketId === incoming.marketId &&
      o.side === opposite && ["open", "partially_filled"].includes(o.status ?? "open") &&
      amount(o.remainingQuantity ?? o.quantity, "resting quantity") > 0 &&
      (incoming.side === "buy"
        ? amount(o.price, "resting price") <= incomingPrice
        : amount(o.price, "resting price") >= incomingPrice))
    .sort((a, b) => {
      const priceDelta = amount(a.price, "resting price") - amount(b.price, "resting price");
      if (priceDelta) return incoming.side === "buy" ? priceDelta : -priceDelta;
      return compareTime(a, b);
    });

  const trades = [];
  for (const maker of candidates) {
    if (remaining <= 0) break;
    const makerRemaining = amount(maker.remainingQuantity ?? maker.quantity, "resting quantity");
    const quantity = Math.min(remaining, makerRemaining);
    // Price-time priority: execution uses the resting maker's price.
    trades.push({
      makerOrderId: maker.id,
      takerOrderId: incoming.id,
      marketId: incoming.marketId,
      price: String(maker.price),
      quantity: quantity.toFixed(18).replace(/0+$/, "").replace(/\\.$/, ""),
    });
    remaining = Math.max(0, remaining - quantity);
  }
  return {
    trades,
    remainingQuantity: remaining.toFixed(18).replace(/0+$/, "").replace(/\\.$/, ""),
    filled: remaining === 0,
  };
}
