import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { handleAccountRequest, nativeDepositAddressListing, verifyNativeDepositAddressProof, verifyWalletLoginProof } from "./account-api.js";

describe("account API routing", () => {
  test("does not intercept unrelated paths", async () => {
    const response = await handleAccountRequest(new Request("https://example.invalid/health"));
    expect(response).toBeNull();
  });

  test("requires a database before exposing account operations", async () => {
    if (Bun.env.DATABASE_URL) return;
    const response = await handleAccountRequest(new Request("https://example.invalid/api/account/me"));
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({
      error: "account service unavailable: DATABASE_URL is not configured"
    });
  });
});

describe("native BTC deposit address listing", () => {
  test("never returns legacy addresses as deposit destinations", () => {
    expect(nativeDepositAddressListing()).toEqual({
      addresses: [],
      enabled: false,
      warning: "Native BTC deposits are disabled until V31 address derivation and on-chain ownership verification are complete. Do not send funds to previously generated addresses."
    });
  });
});

describe("native BTC deposit address ownership proof", () => {
  test("rejects the legacy Ed25519 hash format because it is not a Bitcoin Mainnet address", async () => {
    const proof = {
      userId: "d2719c2a-42b7-4f32-8dd0-7e6c6a0c0d2a",
      nonce: "A".repeat(43),
      address: "btc" + "0".repeat(64),
      publicKeyHex: "11".repeat(32),
      signatureHex: "22".repeat(64)
    };
    expect(await verifyNativeDepositAddressProof(proof)).toBe(false);
  });

  test("fails closed for every unreviewed deposit address proof", async () => {
    expect(await verifyNativeDepositAddressProof({})).toBe(false);
    expect(await verifyNativeDepositAddressProof({
      userId: "user", nonce: "A".repeat(43), address: "bc1qexample",
      publicKeyHex: "11".repeat(32), signatureHex: "22".repeat(64)
    })).toBe(false);
  });
});

describe("native BTC wallet account login proof", () => {
  async function makeWalletProof() {
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const address = "btc" + Buffer.from(await crypto.subtle.digest("SHA-256", publicKey)).toString("hex");
    const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const message = "BTC-WALLET-LOGIN-V1|" + address + "|" + nonce;
    const signatureHex = Buffer.from(await crypto.subtle.sign(
      { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(message)
    )).toString("hex");
    return { address, nonce, publicKeyHex: Buffer.from(publicKey).toString("hex"), signatureHex };
  }

  test("accepts a signature for the exact imported wallet address and one-time nonce", async () => {
    const proof = await makeWalletProof();
    expect(await verifyWalletLoginProof(proof)).toBe(true);
  });

  test("rejects a modified nonce or address", async () => {
    const proof = await makeWalletProof();
    expect(await verifyWalletLoginProof({ ...proof, nonce: proof.nonce + "x" })).toBe(false);
    expect(await verifyWalletLoginProof({ ...proof, address: "btc" + "0".repeat(64) })).toBe(false);
  });

  test("rejects malformed public keys and signatures", async () => {
    const proof = await makeWalletProof();
    expect(await verifyWalletLoginProof({ ...proof, publicKeyHex: "zz" })).toBe(false);
    expect(await verifyWalletLoginProof({ ...proof, signatureHex: "00".repeat(64) })).toBe(false);
  });
});

describe("canonical V31 wallet account network", () => {
  test("uses btc-native for wallet login, wallet linking, and cross-chain source records", () => {
    const source = readFileSync(new URL("./account-api.js", import.meta.url), "utf8");
    expect(source).toContain('const NATIVE_NETWORK_ID = "btc-native"');
    expect(source).not.toContain("btc-mainnet-v10");
    expect(source).toContain("network_id=${NATIVE_NETWORK_ID}");
    expect(source).toContain("source_network_id");
  });
});
