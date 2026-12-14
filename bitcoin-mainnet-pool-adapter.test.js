import { describe, expect, test } from "bun:test";
import {
  normalizePoolShare,
  normalizePoolPayout,
  isPayoutCreditEligible
} from "./bitcoin-mainnet-pool-adapter.js";

describe("Bitcoin Mainnet pool adapter boundary", () => {
  test("accepts a normalized accepted share without creating a balance", () => {
    const share = normalizePoolShare({
      poolEventId: "pool-share-001",
      userId: "user_1",
      network: "bitcoin-mainnet",
      status: "accepted",
      difficulty: 1024,
      observedAt: "2026-12-14T12:00:00.000Z"
    });
    expect(share.status).toBe("accepted");
    expect(share.network).toBe("bitcoin-mainnet");
  });

  test("rejects non-mainnet shares", () => {
    expect(() => normalizePoolShare({
      poolEventId: "share-1",
      userId: "user_1",
      network: "bitcoin-testnet",
      status: "accepted",
      difficulty: 1,
      observedAt: "2026-12-14T12:00:00.000Z"
    })).toThrow();
  });

  test("normalizes a payout but never marks it creditable by itself", () => {
    const payout = normalizePoolPayout({
      poolPayoutId: "payout-001",
      userId: "user_1",
      network: "bitcoin-mainnet",
      txid: "A".repeat(64),
      amountSats: 25000,
      confirmations: 6
    });
    expect(payout.txid).toBe("a".repeat(64));
    expect(payout.creditEligible).toBe(false);
    expect(isPayoutCreditEligible(payout, 6, false)).toBe(false);
    expect(isPayoutCreditEligible(payout, 6, true)).toBe(true);
  });

  test("requires six confirmations and independent chain verification", () => {
    const payout = {
      network: "bitcoin-mainnet",
      txid: "b".repeat(64),
      amountSats: 1000,
      confirmations: 5
    };
    expect(isPayoutCreditEligible(payout, 6, true)).toBe(false);
    expect(isPayoutCreditEligible(payout, 6, false)).toBe(false);
  });

  test("rejects malformed txids and non-positive satoshi amounts", () => {
    expect(() => normalizePoolPayout({
      poolPayoutId: "payout-002",
      userId: "user_1",
      network: "bitcoin-mainnet",
      txid: "not-a-txid",
      amountSats: 1000,
      confirmations: 0
    })).toThrow();

    expect(() => normalizePoolPayout({
      poolPayoutId: "payout-003",
      userId: "user_1",
      network: "bitcoin-mainnet",
      txid: "c".repeat(64),
      amountSats: 0,
      confirmations: 0
    })).toThrow();
  });
});
