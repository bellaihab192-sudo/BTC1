// Constant-product AMM math. All values are integer base units; no floating point.
const BPS = 10_000n;

function positive(value, field) {
  const s = String(value);
  if (!/^(0|[1-9][0-9]*)$/.test(s) || BigInt(s) <= 0n) {
    throw new TypeError(field + " must be a positive integer base-unit value");
  }
  return BigInt(s);
}

export function quoteExactIn({ reserveIn, reserveOut, amountIn, feeBps = 30 }) {
  const rin = positive(reserveIn, "reserveIn");
  const rout = positive(reserveOut, "reserveOut");
  const input = positive(amountIn, "amountIn");
  const fee = Number(feeBps);
  if (!Number.isInteger(fee) || fee < 0 || fee > 1_000) {
    throw new TypeError("feeBps must be an integer from 0 to 1000");
  }
  const feeUnits = input * BigInt(fee) / BPS;
  const effectiveIn = input - feeUnits;
  if (effectiveIn <= 0n) throw new RangeError("input is too small after fees");
  const numerator = rout * effectiveIn;
  const denominator = rin + effectiveIn;
  const amountOut = numerator / denominator;
  if (amountOut <= 0n || amountOut >= rout) throw new RangeError("trade produces no output or exhausts the pool");
  return Object.freeze({
    amountIn: input.toString(),
    amountOut: amountOut.toString(),
    feeAmount: feeUnits.toString(),
    reserveInAfter: (rin + input).toString(),
    reserveOutAfter: (rout - amountOut).toString(),
    feeBps: fee
  });
}

export function quotePoolSwap({ reserve0, reserve1, assetIn, amountIn, feeBps = 30 }) {
  if (assetIn === "asset0") {
    return { direction: "0_to_1", ...quoteExactIn({ reserveIn: reserve0, reserveOut: reserve1, amountIn, feeBps }) };
  }
  if (assetIn === "asset1") {
    return { direction: "1_to_0", ...quoteExactIn({ reserveIn: reserve1, reserveOut: reserve0, amountIn, feeBps }) };
  }
  throw new TypeError("assetIn must be asset0 or asset1");
}
