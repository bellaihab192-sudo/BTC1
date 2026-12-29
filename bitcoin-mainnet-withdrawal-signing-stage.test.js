import { describe, expect, it } from "bun:test";
import { address, networks, Transaction } from "bitcoinjs-lib";
import { createBitcoinMainnetWithdrawalSigningStage, validateSignedBitcoinMainnetWithdrawal } from "./bitcoin-mainnet-withdrawal-signing-stage.js";

const destination = "1BoatSLRHtKNngkdXEeobR76b53LETtpyT";
const treasury = "1BitcoinEaterAddressDontSendf59kuE";
const other = "1dice8EMZmqKvrGE4Qc9bUFf9PX3xaYDp";
const txid = "11".repeat(32);
const reserveAddress = "bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh";

function fixture({ destinationAmount = 90_000, changeAddress = treasury, changeAmount = 9_000 } = {}) {
  const tx = new Transaction();
  tx.addInput(Buffer.from(txid, "hex").reverse(), 0);
  tx.addOutput(address.toOutputScript(destination, networks.bitcoin), destinationAmount);
  tx.addOutput(address.toOutputScript(changeAddress, networks.bitcoin), changeAmount);
  const reservedUtxos = [{
    txid,
    output_index: 0,
    amount_satoshis: "100000",
    reserve_address: reserveAddress,
    script_pub_key: address.toOutputScript(reserveAddress, networks.bitcoin).toString("hex"),
    address_status: "active",
    status: "confirmed_unspent",
    proof_verified: true,
    confirmations: 6,
    spent_by_txid: null,
  }];
  const withdrawal = {
    network_id: "bitcoin-mainnet",
    asset_id: "btc-native",
    status: "approved",
    destination_address: destination,
    amount_base_units: "90000",
    fee_base_units: "2000",
  };
  return { rawTxHex: tx.toHex(), withdrawal, reservedUtxos, treasuryAddresses: [treasury] };
}

describe("Bitcoin Mainnet signed withdrawal guard", () => {
  it("accepts an exact destination output and allowlisted change within the fee cap", () => {
    const result = validateSignedBitcoinMainnetWithdrawal(fixture());
    expect(result.destinationSatoshis).toBe("90000");
    expect(result.networkFeeSatoshis).toBe("1000");
    expect(result.broadcast).toBeUndefined();
    expect(result.txid).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects a destination amount that differs from the approved request", () => {
    expect(() => validateSignedBitcoinMainnetWithdrawal(
      fixture({ destinationAmount: 89_999, changeAmount: 9_001 })
    )).toThrow("does not exactly match");
  });

  it("rejects a change output outside the treasury allowlist", () => {
    expect(() => validateSignedBitcoinMainnetWithdrawal(
      fixture({ changeAddress: other })
    )).toThrow("unapproved non-destination output");
  });

  it("rejects fees above the approved fee cap", () => {
    expect(() => validateSignedBitcoinMainnetWithdrawal(
      fixture({ changeAmount: 7_000 })
    )).toThrow("exceeds the approved fee cap");
  });

  it("rejects an immature or unverified reserve input", () => {
    const args = fixture();
    args.reservedUtxos[0].confirmations = 5;
    expect(() => validateSignedBitcoinMainnetWithdrawal(args)).toThrow("mature on Bitcoin Mainnet");
  });

  it("rejects a reserve script that does not match its registered address", () => {
    const args = fixture();
    args.reservedUtxos[0].script_pub_key = "0014" + "00".repeat(20);
    expect(() => validateSignedBitcoinMainnetWithdrawal(args)).toThrow("does not match");
  });

  it("rejects an input that was not reserved for this withdrawal", () => {
    const args = fixture();
    const tx = Transaction.fromHex(args.rawTxHex);
    tx.ins[0].hash = Buffer.from("22".repeat(32), "hex").reverse();
    args.rawTxHex = tx.toHex();
    expect(() => validateSignedBitcoinMainnetWithdrawal(args)).toThrow("outside this withdrawal");
  });

  it("refuses to construct a signing stage without an isolated signer", () => {
    const sql = Object.assign(() => {}, { begin: async (fn) => fn(() => {}) });
    expect(() => createBitcoinMainnetWithdrawalSigningStage({
      sql, rpc: { verifyMainnet: async () => ({ chain: "main" }), getTxOut: async () => ({ spent: false, valueSatoshis: "100000", scriptPubKeyHex: "00", confirmations: 6 }), testMempoolAccept: async () => ({ allowed: true }) },
      treasuryAddresses: [treasury],
    })).toThrow("isolated custody PSBT signer is not installed");
  });

  it("refuses to construct a signing stage without a live Mainnet RPC verifier", () => {
    const sql = Object.assign(() => {}, { begin: async (fn) => fn(() => {}) });
    expect(() => createBitcoinMainnetWithdrawalSigningStage({
      sql, signer: { signPsbt: async () => ({ rawTxHex: "00" }) },
      rpc: { verifyMainnet: async () => ({ chain: "main" }), getTxOut: async () => ({ spent: false }) },
      treasuryAddresses: [treasury],
    })).toThrow("verified Bitcoin Mainnet RPC adapter with testmempoolaccept is not installed");
  });

  it("rejects Testnet destinations", () => {
    const args = fixture();
    args.withdrawal.destination_address = "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn";
    expect(() => validateSignedBitcoinMainnetWithdrawal(args)).toThrow("valid Bitcoin Mainnet address");
  });
});
