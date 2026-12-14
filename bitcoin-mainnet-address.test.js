import { describe, expect, test } from "bun:test";
import { address as bitcoinAddress, networks } from "bitcoinjs-lib";
import { inspectBitcoinMainnetAddress } from "./bitcoin-mainnet-address.js";

const legacy = bitcoinAddress.toBase58Check(Buffer.alloc(20, 1), 0x00);
const p2sh = bitcoinAddress.toBase58Check(Buffer.alloc(20, 2), 0x05);
const segwit = bitcoinAddress.toBech32(Buffer.alloc(20, 3), 0, "bc");
// BIP350 valid Mainnet Taproot vector (Bech32m, not legacy Bech32).
const taproot = "bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0";

describe("Bitcoin Mainnet payout destination validation", () => {
  test.each([
    [legacy, "legacy"],
    [p2sh, "p2sh"],
    [segwit, "segwit"],
    [taproot, "p2tr"]
  ])("accepts valid Mainnet address type %s", (value, expected) => {
    const result = inspectBitcoinMainnetAddress(value);
    expect(result.network).toBe("bitcoin-mainnet");
    expect(result.addressType).toBe(expected);
    expect(result.scriptPubKey).toMatch(/^(?:[0-9a-f]{2})+$/);
  });

  test("rejects testnet addresses", () => {
    const testnet = bitcoinAddress.toBase58Check(Buffer.alloc(20, 9), 0x6f);
    expect(() => inspectBitcoinMainnetAddress(testnet)).toThrow(/Bitcoin Mainnet/);
  });

  test("rejects malformed addresses and non-strings", () => {
    expect(() => inspectBitcoinMainnetAddress("bc1-not-an-address")).toThrow();
    expect(() => inspectBitcoinMainnetAddress("")).toThrow();
    expect(() => inspectBitcoinMainnetAddress(null)).toThrow();
  });
});
