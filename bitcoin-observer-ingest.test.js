import { describe, expect, test } from "bun:test";
import { validateEvent } from "./bitcoin-observer-sync.js";

const confirmed = {
  txid: "a".repeat(64),
  vout: 0,
  state: "confirmed_observation",
  confirmations: 6,
  proof_verified: true,
  block_hash: "b".repeat(64),
  block_height: 900000,
  amount_satoshis: 100000,
  script_pub_key: "0014" + "c".repeat(40),
  observed_at: "2026-12-14T20:00:00.000Z"
};

describe("Bitcoin Mainnet observation validation", () => {
  test("accepts a proof-verified confirmed output", () => {
    expect(validateEvent(confirmed)).toBe(true);
  });

  test("accepts a non-final confirming observation", () => {
    expect(validateEvent({
      txid: "d".repeat(64),
      vout: 1,
      state: "confirming",
      confirmations: 2,
      proof_verified: false,
      observed_at: "2026-12-14T20:00:00.000Z"
    })).toBe(true);
  });

  test("accepts an explicit reorg observation", () => {
    expect(validateEvent({
      txid: "e".repeat(64),
      vout: 0,
      state: "reorged",
      confirmations: 0,
      proof_verified: false,
      observed_at: "2026-12-14T20:00:00.000Z"
    })).toBe(true);
  });

  test("rejects confirmed observations without proof fields or confirmations", () => {
    expect(validateEvent({...confirmed, proof_verified: false})).toBe(false);
    expect(validateEvent({...confirmed, confirmations: 0})).toBe(false);
    expect(validateEvent({...confirmed, block_hash: undefined})).toBe(false);
  });

  test("rejects malformed outpoints and timestamps", () => {
    expect(validateEvent({...confirmed, txid: "not-a-txid"})).toBe(false);
    expect(validateEvent({...confirmed, vout: -1})).toBe(false);
    expect(validateEvent({...confirmed, observed_at: "not-a-date"})).toBe(false);
  });
});
