import { describe, expect, test } from "bun:test";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import { networks } from "bitcoinjs-lib";
import { deriveBitcoinMainnetDepositAddress } from "./bitcoin-deposit-address.js";

const bip32 = BIP32Factory(ecc);
const seed = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");
const accountXpub = bip32.fromSeed(seed, networks.bitcoin)
  .derivePath("m/84'/0'/0'").neutered().toBase58();

describe("Bitcoin Mainnet deposit address derivation", () => {
  test("derives deterministic native SegWit addresses from account xpub", () => {
    const first = deriveBitcoinMainnetDepositAddress(accountXpub, 0);
    const again = deriveBitcoinMainnetDepositAddress(accountXpub, 0);
    const second = deriveBitcoinMainnetDepositAddress(accountXpub, 1);
    expect(first.address).toMatch(/^bc1q[0-9ac-hj-np-z]{20,}$/);
    expect(first.scriptPubKey).toMatch(/^(?:[0-9a-f]{2})+$/);
    expect(first.address).toBe(again.address);
    expect(first.scriptPubKey).toBe(again.scriptPubKey);
    expect(second.address).not.toBe(first.address);
    expect(second.derivationIndex).toBe(1);
  });

  test("rejects a root xpub instead of an account-level BIP84 xpub", () => {
    const rootXpub = bip32.fromSeed(seed, networks.bitcoin).neutered().toBase58();
    expect(() => deriveBitcoinMainnetDepositAddress(rootXpub, 0)).toThrow(/BIP84 account xpub/);
  });

  test("rejects invalid derivation indexes and testnet extended keys", () => {
    expect(() => deriveBitcoinMainnetDepositAddress(accountXpub, -1)).toThrow(/index/);
    expect(() => deriveBitcoinMainnetDepositAddress(accountXpub, 0x80000000)).toThrow(/index/);
    const testnetXpub = bip32.fromSeed(seed, networks.testnet)
      .derivePath("m/84'/1'/0'").neutered().toBase58();
    expect(() => deriveBitcoinMainnetDepositAddress(testnetXpub, 0)).toThrow();
  });
});
