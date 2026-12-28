import { describe, expect, test } from "bun:test";
import { address as btcAddress, networks as btcNetworks } from "bitcoinjs-lib";
import { selectBitcoinMainnetUtxos, validateBitcoinMainnetAddress } from "./bitcoin-mainnet-quote.js";

const p2wpkh = "0014" + "11".repeat(20);
const changeScript = "0014" + "22".repeat(20);
const valid = {
  txid: "a".repeat(64), vout: 0, satoshis: "1000000", confirmations: 120,
  scriptPubKey: p2wpkh, eligible: true
};
const destination = "0014" + "33".repeat(20);

describe("Bitcoin Mainnet quote and UTXO selection", () => {
  test("accepts a valid mainnet bech32 address and rejects testnet", () => {
    const validAddress = btcAddress.fromOutputScript(Buffer.from("0014" + "11".repeat(20), "hex"), btcNetworks.bitcoin);
    expect(validateBitcoinMainnetAddress(validAddress)).toMatch(/^0014/);
    const testnetAddress = btcAddress.fromOutputScript(Buffer.from("0014" + "11".repeat(20), "hex"), btcNetworks.testnet);
    expect(() => validateBitcoinMainnetAddress(testnetAddress)).toThrow(/Mainnet/);
    expect(() => validateBitcoinMainnetAddress("not-an-address")).toThrow(/Mainnet/);
  });

  test("selects eligible UTXOs and reports amount, fee and change in integer satoshis", () => {
    const quote = selectBitcoinMainnetUtxos({
      utxos: [valid], amountSats: "500000", feeRateSatVbyte: 10,
      destinationScript: destination, changeScript
    });
    expect(quote.inputs).toHaveLength(1);
    expect(quote.amountSats).toBe("500000");
    expect(BigInt(quote.totalInputSats)).toBe(
      BigInt(quote.amountSats) + BigInt(quote.feeSats) + BigInt(quote.changeSats)
    );
    expect(quote.changeAddressRequired).toBe(true);
    expect(quote.signingEnabled).toBe(false);
    expect(quote.broadcastEnabled).toBe(false);
  });

  test("never selects immature or otherwise ineligible outputs", () => {
    expect(() => selectBitcoinMainnetUtxos({
      utxos: [{ ...valid, eligible: false }], amountSats: "1000", feeRateSatVbyte: 2,
      destinationScript: destination, changeScript
    })).toThrow(/insufficient/);
  });

  test("rejects invalid satoshi strings and absent fee estimates", () => {
    const args = { utxos:[valid], feeRateSatVbyte:2, destinationScript:destination, changeScript };
    expect(() => selectBitcoinMainnetUtxos({ ...args, amountSats:"0" })).toThrow(/positive integer/);
    expect(() => selectBitcoinMainnetUtxos({ ...args, amountSats:"1", feeRateSatVbyte:0 })).toThrow(/fee estimate/);
  });

  test("rejects unsupported treasury script types instead of guessing their input weight", () => {
    expect(() => selectBitcoinMainnetUtxos({
      utxos:[{...valid,scriptPubKey:"deadbeef"}], amountSats:"1000", feeRateSatVbyte:2,
      destinationScript:destination, changeScript
    })).toThrow(/Unsupported treasury UTXO/);
  });
});
