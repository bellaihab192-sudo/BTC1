import { describe, expect, test } from "bun:test";
import { assertSafePolicy, isMainnetApprovedWithdrawal, readWorkerPolicy } from "./withdrawal-worker-policy.js";

describe("withdrawal worker policy", () => {
  test("defaults to safe idle with signing and broadcast disabled", () => {
    const policy = readWorkerPolicy({});
    expect(policy.workerEnabled).toBe(false);
    expect(policy.signingEnabled).toBe(false);
    expect(policy.broadcastEnabled).toBe(false);
    expect(policy.canSign).toBe(false);
    expect(policy.canBroadcast).toBe(false);
    expect(assertSafePolicy(policy)).toBe(true);
  });

  test("allows only approved Bitcoin Mainnet withdrawals into the read-only queue", () => {
    expect(isMainnetApprovedWithdrawal({
      network_id: "bitcoin-mainnet",
      asset_id: "bitcoin-mainnet",
      status: "approved"
    })).toBe(true);
    expect(isMainnetApprovedWithdrawal({
      network_id: "testnet",
      asset_id: "bitcoin-mainnet",
      status: "approved"
    })).toBe(false);
    expect(isMainnetApprovedWithdrawal({
      network_id: "bitcoin-mainnet",
      asset_id: "bitcoin-mainnet",
      status: "requested"
    })).toBe(false);
  });

  test("refuses any attempt to enable signing or broadcast", () => {
    expect(() => assertSafePolicy(readWorkerPolicy({
      WITHDRAWAL_SIGNING_ENABLED: "true"
    }))).toThrow(/no audited custody adapter/);
    expect(() => assertSafePolicy(readWorkerPolicy({
      WITHDRAWAL_BROADCAST_ENABLED: "true"
    }))).toThrow(/no audited custody adapter/);
  });
});
