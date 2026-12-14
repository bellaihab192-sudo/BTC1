// Deterministic spot limit-order matching core using integer fixed-point math.
// Pure function only: no balances, persistence, custody, or order acceptance.
// Callers must lock balances and persist all results atomically in PostgreSQL.
const DECIMAL = /^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/;
const SCALE = 10n ** 18n;

function units(value, field, allowZero = false) {
  const s = String(value);
  if (!DECIMAL.test(s)) throw new TypeError(`invalid ${field}`);
  const [whole, fraction = ""] = s.split(".");
  const result = BigInt(whole) * SCALE + BigInt((fraction + "0".repeat(18)).slice(0, 18));
  if (allowZero ? result < 0n : result <= 0n) throw new TypeError(`invalid ${field}`);
  return result;
}

function formatUnits(value) {
  const whole = value / SCALE;
  const fraction = (value % SCALE).toString().padStart(18, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : String(whole);
}

function timestamp(value) {
  const n = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(n)) throw new TypeError("invalid order timestamp");
  return n;
}

function compareTime(a, b) {
  const delta = timestamp(a.createdAt) - timestamp(b.createdAt);
  if (delta) return delta;
  return String(a.id).localeCompare(String(b.id));
}

export function matchLimitOrder(incoming, restingOrders) {
  if (!incoming || !["buy", "sell"].includes(incoming.side)) throw new TypeError("invalid side");
  if (!incoming.id || !incoming.marketId) throw new TypeError("order id and marketId required");
  // Validate timestamps independently of Array.sort: its comparator is not
  // guaranteed to run for a single candidate, so malformed dates could pass.
  timestamp(incoming.createdAt);
  for (const order of restingOrders) {
    if (order && order.id !== incoming.id && order.marketId === incoming.marketId &&
        order.side === (incoming.side === "buy" ? "sell" : "buy") &&
        ["open", "partially_filled"].includes(order.status ?? "open")) {
      if (!order.id) throw new TypeError("resting order id required");
      timestamp(order.createdAt);
    }
  }
  const incomingPrice = units(incoming.price, "price");
  let remaining = units(incoming.remainingQuantity ?? incoming.quantity, "quantity");
  const opposite = incoming.side === "buy" ? "sell" : "buy";

  const candidates = restingOrders
    .filter(o => o && o.id !== incoming.id && o.marketId === incoming.marketId &&
      o.side === opposite && ["open", "partially_filled"].includes(o.status ?? "open") &&
      units(o.remainingQuantity ?? o.quantity, "resting quantity", true) > 0n &&
      (incoming.side === "buy"
        ? units(o.price, "resting price") <= incomingPrice
        : units(o.price, "resting price") >= incomingPrice))
    .sort((a, b) => {
      const ap = units(a.price, "resting price");
      const bp = units(b.price, "resting price");
      if (ap !== bp) {
        const delta = ap < bp ? -1 : 1;
        return incoming.side === "buy" ? delta : -delta;
      }
      return compareTime(a, b);
    });

  const trades = [];
  for (const maker of candidates) {
    if (remaining === 0n) break;
    const makerRemaining = units(maker.remainingQuantity ?? maker.quantity, "resting quantity", true);
    const quantity = remaining < makerRemaining ? remaining : makerRemaining;
    trades.push({
      makerOrderId: maker.id,
      takerOrderId: incoming.id,
      marketId: incoming.marketId,
      price: formatUnits(units(maker.price, "resting price")),
      quantity: formatUnits(quantity),
    });
    remaining -= quantity;
  }
  return { trades, remainingQuantity: formatUnits(remaining), filled: remaining === 0n };
}
