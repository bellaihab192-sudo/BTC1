import { describe, expect, test } from "bun:test";
import * as bitcoin from "bitcoinjs-lib";
import {
  validateBitcoinMainnetPayout,
  BitcoinMainnetPayoutValidationError
} from "./bitcoin-mainnet-payout-validation.js";

const destination = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const inputTxid = "11".repeat(32);

function fixture({ amount = 90000, prevout = 100000 } = {}) {
  const tx = new bitcoin.Transaction();
  tx.addInput(Buffer.from(inputTxid, "hex").reverse(), 0);
  tx.addOutput(
    bitcoin.address.toOutputScript(destination, bitcoin.networks.bitcoin),
    amount
  );
  const rawTransactionHex = tx.toHex();
  return {
    rawTransactionHex,
    expectedTxid: tx.getId(),
    destinationAddress: destination,
    amountSats: String(amount),
    changeAddress: null,
    prevouts: [{ txid: inputTxid, vout: 0, valueSats: String(prevout) }],
    maxFeeSats: "10000"
  };
}

describe("Bitcoin Mainnet payout transaction validation", () => {
  test("accepts exact recipient amount and computes fee from trusted prevouts", () => {
    const result = validateBitcoinMainnetPayout(fixture());
    expect(result.valid).toBe(true);
    expect(result.recipientAmountSats).toBe("90000");
    expect(result.feeSats).toBe("10000");
    expect(result.signingEnabled).toBe(false);
    expect(result.broadcastEnabled).toBe(false);
  });

  test("rejects a recipient amount mismatch", () => {
    expect(() => validateBitcoinMainnetPayout({
      ...fixture(), amountSats: "89999"
    })).toThrow(BitcoinMainnetPayoutValidationError);
  });

  test("rejects fee above the approved maximum", () => {
    expect(() => validateBitcoinMainnetPayout({
      ...fixture({ amount: 80000 }), maxFeeSats: "1000"
    })).toThrow(/exceeds the approved maximum/);
  });

  test("rejects an input without a trusted prevout", () => {
    expect(() => validateBitcoinMainnetPayout({
      ...fixture(), prevouts: []
    })).toThrow(/Trusted prevout values are required/);
  });

  test("rejects a mismatched transaction ID", () => {
    expect(() => validateBitcoinMainnetPayout({
      ...fixture(), expectedTxid: "22".repeat(32)
    })).toThrow(/does not match/);
  });
});
