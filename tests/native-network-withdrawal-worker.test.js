import { describe, expect, test } from "bun:test";
import {
  assertReservationsAtCanonicalTip,
  validateNativeSignerResult
} from "../native-network-withdrawal-worker.js";

const TIP = "a".repeat(64);
const TXID = "b".repeat(64);
const CHAIN = "btc-mainnet-v10";
const RESERVE = "btc6a296345425b9f4f2d37b7124809986c01547ed7e40feb5c22e67a66d97f337d";
const DESTINATION = "btc" + "c".repeat(64);

function reservation(overrides = {}) {
  return {
    txid: TXID,
    output_index: 0,
    amount_satoshis: "15000",
    coinbase: false,
    output_height: 100,
    snapshot_block_height: 200,
    snapshot_block_hash: TIP,
    ...overrides
  };
}

function signerPayload(overrides = {}) {
  const transaction = {
    id: TXID,
    inputs: [{
      previous: { txid: TXID, index: 0 },
      public_key: "1".repeat(64),
      signature: "2".repeat(128)
    }],
    outputs: [
      { address: DESTINATION, value: "10000", asset_id: "btc:native" },
      { address: RESERVE, value: "4000", asset_id: "btc:native" }
    ]
  };
  return {
    network_id: "btc-native",
    chain_id: CHAIN,
    signed: true,
    broadcast: false,
    txid: TXID,
    transaction,
    fee_satoshis: "1000",
    ...overrides
  };
}

const withdrawal = {
  amount_base_units: "10000",
  fee_base_units: "1000",
  destination_address: DESTINATION
};

describe("V31 native withdrawal reserve snapshot", () => {
  test("accepts reservations anchored to the exact canonical tip", () => {
    expect(assertReservationsAtCanonicalTip(
      [reservation()],
      { height: 200, tip_hash: TIP }
    )).toBe(true);
  });

  test("rejects a stale or mixed-tip reservation", () => {
    expect(() => assertReservationsAtCanonicalTip(
      [reservation({ snapshot_block_height: 199 })],
      { height: 200, tip_hash: TIP }
    )).toThrow(/stale|canonical/i);
    expect(() => assertReservationsAtCanonicalTip(
      [reservation({ snapshot_block_hash: "c".repeat(64) })],
      { height: 200, tip_hash: TIP }
    )).toThrow(/stale|canonical/i);
  });

  test("rejects immature coinbase reserve outputs", () => {
    expect(() => assertReservationsAtCanonicalTip(
      [reservation({ coinbase: true, output_height: 150 })],
      { height: 200, tip_hash: TIP }
    )).toThrow(/100-block maturity/i);
  });

  test("rejects missing reservations and malformed canonical tip", () => {
    expect(() => assertReservationsAtCanonicalTip([], { height: 200, tip_hash: TIP }))
      .toThrow(/no reserved native UTXOs/i);
    expect(() => assertReservationsAtCanonicalTip([reservation()], { height: 200, tip_hash: "bad" }))
      .toThrow(/tip metadata/i);
  });
});

describe("V31 native withdrawal signer result", () => {
  test("accepts an exact signed transaction with conserved value and fee", () => {
    const result = validateNativeSignerResult(signerPayload(), {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    });
    expect(result.txid).toBe(TXID);
    expect(result.inputSatoshis).toBe("15000");
    expect(result.outputSatoshis).toBe("14000");
    expect(result.feeSatoshis).toBe("1000");
  });

  test("rejects a signer response for another network or already-broadcast transaction", () => {
    expect(() => validateNativeSignerResult(signerPayload({ network_id: "bitcoin-mainnet" }), {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/unexpected network/i);
    expect(() => validateNativeSignerResult(signerPayload({ broadcast: true }), {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/unexpected network/i);
  });

  test("rejects changed inputs, destination amount, and fee conservation", () => {
    const changedInput = signerPayload();
    changedInput.transaction.inputs[0].previous.txid = "d".repeat(64);
    expect(() => validateNativeSignerResult(changedInput, {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/outpoint set/i);

    const changedAmount = signerPayload();
    changedAmount.transaction.outputs[0].value = "9999";
    expect(() => validateNativeSignerResult(changedAmount, {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/destination output/i);

    const changedFee = signerPayload({ fee_satoshis: "999" });
    expect(() => validateNativeSignerResult(changedFee, {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/conservation/i);
  });

  test("rejects unsigned inputs and unauthorized change destinations", () => {
    const unsigned = signerPayload();
    unsigned.transaction.inputs[0].signature = "";
    expect(() => validateNativeSignerResult(unsigned, {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/unsigned or malformed/i);

    const foreignChange = signerPayload();
    foreignChange.transaction.outputs[1].address = DESTINATION + "x";
    expect(() => validateNativeSignerResult(foreignChange, {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/unapproved change destination/i);
  });

  test("rejects AMM-tagged outputs and mismatched transaction identifiers", () => {
    const poolOutput = signerPayload();
    poolOutput.transaction.outputs[1].pool_id = "pool-1";
    expect(() => validateNativeSignerResult(poolOutput, {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/invalid or tagged output/i);

    const mismatchedId = signerPayload();
    mismatchedId.transaction.id = "e".repeat(64);
    expect(() => validateNativeSignerResult(mismatchedId, {
      withdrawal, reservations: [reservation()], chainId: CHAIN, reserveAddress: RESERVE
    })).toThrow(/invalid transaction id/i);
  });
});
