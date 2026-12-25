import { describe, expect, test } from "bun:test";
import { handleAccountRequest, verifyNativeDepositAddressProof, verifyWalletLoginProof } from "./account-api.js";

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

describe("native BTC deposit address ownership proof", () => {
  async function makeProof() {
    const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const publicKeyHex = Buffer.from(publicKey).toString("hex");
    const address = "btc" + Buffer.from(await crypto.subtle.digest("SHA-256", publicKey)).toString("hex");
    const nonce = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
    const userId = "d2719c2a-42b7-4f32-8dd0-7e6c6a0c0d2a";
    const message = "BTC-NATIVE-DEPOSIT-ADDRESS-V1|" + userId + "|" + nonce + "|" + address;
    const signatureHex = Buffer.from(await crypto.subtle.sign(
      { name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(message)
    )).toString("hex");
    return { userId, nonce, address, publicKeyHex, signatureHex };
  }

  test("accepts a valid account-bound Ed25519 signature for the derived native address", async () => {
    const proof = await makeProof();
    expect(await verifyNativeDepositAddressProof(proof)).toBe(true);
  });

  test("rejects a signature replayed for a different account", async () => {
    const proof = await makeProof();
    expect(await verifyNativeDepositAddressProof({ ...proof, userId: "another-user" })).toBe(false);
  });

  test("rejects a public key that does not derive the claimed address", async () => {
    const proof = await makeProof();
    expect(await verifyNativeDepositAddressProof({ ...proof, address: "btc" + "0".repeat(64) })).toBe(false);
  });

  test("rejects malformed or tampered signatures", async () => {
    const proof = await makeProof();
    expect(await verifyNativeDepositAddressProof({ ...proof, signatureHex: "00".repeat(64) })).toBe(false);
    expect(await verifyNativeDepositAddressProof({ ...proof, nonce: "invalid" })).toBe(false);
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
