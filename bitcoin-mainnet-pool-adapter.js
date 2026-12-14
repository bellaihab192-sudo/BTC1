/**
 * Bitcoin Mainnet mining-pool event boundary.
 *
 * This module accepts ONLY normalized events from a separately configured pool
 * adapter. It never mines, signs, broadcasts, or credits customer balances.
 * Customer credit must be performed by the settlement worker only after an
 * independently verified Bitcoin Mainnet payout transaction is confirmed.
 */

const TXID_RE = /^[0-9a-f]{64}$/i;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

function positiveSafeInteger(value, field) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}

export function normalizePoolShare(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("share event must be an object");
  }
  if (typeof input.poolEventId !== "string" || input.poolEventId.length < 1 || input.poolEventId.length > 160) {
    throw new TypeError("poolEventId is required");
  }
  if (typeof input.userId !== "string" || !USER_ID_RE.test(input.userId)) {
    throw new TypeError("userId is invalid");
  }
  if (input.network !== "bitcoin-mainnet") {
    throw new TypeError("only bitcoin-mainnet events are accepted");
  }
  if (input.status !== "accepted" && input.status !== "rejected") {
    throw new TypeError("share status must be accepted or rejected");
  }
  return Object.freeze({
    poolEventId: input.poolEventId,
    userId: input.userId,
    network: "bitcoin-mainnet",
    status: input.status,
    difficulty: positiveSafeInteger(input.difficulty, "difficulty"),
    observedAt: new Date(input.observedAt).toISOString()
  });
}

export function normalizePoolPayout(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("payout event must be an object");
  }
  if (typeof input.poolPayoutId !== "string" || input.poolPayoutId.length < 1 || input.poolPayoutId.length > 160) {
    throw new TypeError("poolPayoutId is required");
  }
  if (typeof input.userId !== "string" || !USER_ID_RE.test(input.userId)) {
    throw new TypeError("userId is invalid");
  }
  if (input.network !== "bitcoin-mainnet") {
    throw new TypeError("only bitcoin-mainnet payouts are accepted");
  }
  if (typeof input.txid !== "string" || !TXID_RE.test(input.txid)) {
    throw new TypeError("a valid Bitcoin transaction id is required");
  }
  const amountSats = positiveSafeInteger(input.amountSats, "amountSats");
  if (!Number.isSafeInteger(input.confirmations) || input.confirmations < 0) {
    throw new TypeError("confirmations must be a non-negative safe integer");
  }
  return Object.freeze({
    poolPayoutId: input.poolPayoutId,
    userId: input.userId,
    network: "bitcoin-mainnet",
    txid: input.txid.toLowerCase(),
    amountSats,
    confirmations: input.confirmations,
    // Deliberately informational: this event is NOT authorization to credit.
    creditEligible: false
  });
}

export function isPayoutCreditEligible(payout, requiredConfirmations = 6, independentlyVerified = false) {
  if (!Number.isSafeInteger(requiredConfirmations) || requiredConfirmations < 1) {
    throw new TypeError("requiredConfirmations must be a positive safe integer");
  }
  return independentlyVerified === true &&
    payout?.network === "bitcoin-mainnet" &&
    TXID_RE.test(payout?.txid ?? "") &&
    Number.isSafeInteger(payout?.amountSats) &&
    payout.amountSats > 0 &&
    Number.isSafeInteger(payout?.confirmations) &&
    payout.confirmations >= requiredConfirmations;
}
