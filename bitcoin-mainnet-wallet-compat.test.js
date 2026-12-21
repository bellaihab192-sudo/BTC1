import { describe, expect, test } from "bun:test";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import { networks } from "bitcoinjs-lib";
import { deriveBitcoinMainnetWalletAddress } from "./bitcoin-mainnet-wallet-compat.js";

const bip32 = BIP32Factory(ecc);
const seed = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
const purposes = {
  legacy: 44,
  nested_segwit: 49,
  native_segwit: 84,
  taproot: 86
};
function accountXpub(type, network = networks.bitcoin) {
  return bip32.fromSeed(seed, network)
    .derivePath(`m/${purposes[type]}'/${network === networks.testnet ? 1 : 0}'/0'`)
    .neutered().toBase58();
}

describe("Bitcoin Mainnet wallet compatibility derivation", () => {
  test.each([
    ["legacy", /^1/, /^76a914[0-9a-f]{40}88ac$/],
    ["nested_segwit", /^3/, /^a914[0-9a-f]{40}87$/],
    ["native_segwit", /^bc1q/, /^0014[0-9a-f]{40}$/],
    ["taproot", /^bc1p/, /^5120[0-9a-f]{64}$/]
  ])("derives %s addresses and matching scripts", (addressType, addressPattern, scriptPattern) => {
    const xpub = accountXpub(addressType);
    const first = deriveBitcoinMainnetWalletAddress({ accountXpub: xpub, accountPath: `m/${purposes[addressType]}'/0'/0'`, addressType, index: 0 });
    const repeat = deriveBitcoinMainnetWalletAddress({ accountXpub: xpub, accountPath: `m/${purposes[addressType]}'/0'/0'`, addressType, index: 0 });
    const second = deriveBitcoinMainnetWalletAddress({ accountXpub: xpub, accountPath: `m/${purposes[addressType]}'/0'/0'`, addressType, index: 1 });
    expect(first.network).toBe("bitcoin-mainnet");
    expect(first.address).toMatch(addressPattern);
    expect(first.scriptPubKey).toMatch(scriptPattern);
    expect(first.address).toBe(repeat.address);
    expect(first.scriptPubKey).toBe(repeat.scriptPubKey);
    expect(second.address).not.toBe(first.address);
  });

  test("rejects purpose metadata that does not match the selected address type", () => {
    expect(() => deriveBitcoinMainnetWalletAddress({
      accountXpub: accountXpub("native_segwit"), accountPath: "m/44'/0'/0'",
      addressType: "native_segwit", index: 0
    })).toThrow(/account path metadata/);
  });

  test("supports the BIP change branch independently of receive addresses", () => {
    const xpub = accountXpub("native_segwit");
    const receive = deriveBitcoinMainnetWalletAddress({
      accountXpub: xpub, accountPath: "m/84'/0'/0'", addressType: "native_segwit", index: 7, change: 0
    });
    const change = deriveBitcoinMainnetWalletAddress({
      accountXpub: xpub, accountPath: "m/84'/0'/0'", addressType: "native_segwit", index: 7, change: 1
    });
    expect(receive.derivationPath).toBe("0/7");
    expect(change.derivationPath).toBe("1/7");
    expect(change.address).not.toBe(receive.address);
  });

  test("rejects testnet xpubs, root xpubs, and invalid branch/index values", () => {
    const testnetXpub = accountXpub("native_segwit", networks.testnet);
    expect(() => deriveBitcoinMainnetWalletAddress({
      accountXpub: testnetXpub, accountPath: "m/84'/0'/0'", addressType: "native_segwit", index: 0
    })).toThrow(/Bitcoin Mainnet/);

    const rootXpub = bip32.fromSeed(seed, networks.bitcoin).neutered().toBase58();
    expect(() => deriveBitcoinMainnetWalletAddress({
      accountXpub: rootXpub, accountPath: "m/84'/0'/0'", addressType: "native_segwit", index: 0
    })).toThrow(/account node/);
    expect(() => deriveBitcoinMainnetWalletAddress({
      accountXpub: accountXpub("native_segwit"), accountPath: "m/84'/0'/0'", addressType: "native_segwit", index: -1
    })).toThrow(/index/);
    expect(() => deriveBitcoinMainnetWalletAddress({
      accountXpub: accountXpub("native_segwit"), accountPath: "m/84'/0'/0'", addressType: "native_segwit", index: 0, change: 2
    })).toThrow(/branch/);
  });




  test("rejects unsupported address types", () => {
    expect(() => deriveBitcoinMainnetWalletAddress({
      accountXpub: accountXpub("native_segwit"), accountPath: "m/84'/0'/0'", addressType: "bech32m", index: 0
    })).toThrow(/unsupported/);
  });
});
