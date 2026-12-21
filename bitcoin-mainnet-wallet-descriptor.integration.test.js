import { describe, expect, test } from "bun:test";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import { networks } from "bitcoinjs-lib";
import { deriveBitcoinMainnetWalletAddress } from "./bitcoin-mainnet-wallet-compat.js";

const endpoint = String(Bun.env.BTC_MAINNET_WALLET_RPC_URL || "").trim();
const username = String(Bun.env.BTC_MAINNET_WALLET_RPC_USER || "");
const password = String(Bun.env.BTC_MAINNET_WALLET_RPC_PASSWORD || "");
const wallet = String(Bun.env.BTC_MAINNET_WALLET_NAME || "").trim();
const enabled = Boolean(endpoint && username && password && wallet);
const required = String(Bun.env.BTC_MAINNET_DESCRIPTOR_INTEGRATION_REQUIRED || "").toLowerCase() === "true";
const purposes = { legacy: 44, nested_segwit: 49, native_segwit: 84, taproot: 86 };
const bip32 = BIP32Factory(ecc);
const seed = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");

async function core(method, params = [], useWallet = false) {
  const url = new URL(endpoint);
  if (useWallet) url.pathname = `/wallet/${encodeURIComponent(wallet)}`;
  const auth = Buffer.from(`${username}:${password}`).toString("base64");
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Basic ${auth}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error(`Bitcoin Core RPC HTTP ${response.status} for ${method}`);
  const payload = await response.json();
  if (payload.error) throw new Error(`Bitcoin Core RPC failed for ${method}: ${payload.error.code}`);
  return payload.result;
}

describe("Bitcoin Core Mainnet descriptor parity (live, broadcast-free)", () => {
  test("live Bitcoin Core credentials are present when this integration gate is required", () => {
    if (!enabled && required) {
      throw new Error("LIVE_MAINNET_DESCRIPTOR_CHECK_REQUIRED: configure BTC_MAINNET_WALLET_RPC_URL, BTC_MAINNET_WALLET_RPC_USER, BTC_MAINNET_WALLET_RPC_PASSWORD, and BTC_MAINNET_WALLET_NAME; skipped is not a passing validation.");
    }
    if (!enabled) console.warn("SKIPPED LIVE MAINNET DESCRIPTOR PARITY: RPC credentials are not configured; this is not evidence of Bitcoin Core compatibility.");
    expect(required || !enabled || enabled).toBe(true);
  });

  test.skipIf(!enabled)(
    "matches Core-derived addresses and scriptPubKeys for BIP44/49/84/86 receive and change branches",
    async () => {
      const chain = await core("getblockchaininfo");
      expect(chain.chain).toBe("main");
      expect(chain.initialblockdownload).toBe(false);

      const master = bip32.fromSeed(seed, networks.bitcoin);
      const fingerprint = Buffer.from(master.fingerprint).toString("hex");

      for (const [addressType, purpose] of Object.entries(purposes)) {
        const account = master.derivePath(`m/${purpose}'/0'/0'`);
        const accountXpub = account.neutered().toBase58();
        for (const change of [0, 1]) {
          const descriptorBody = addressType === "legacy"
            ? `pkh([${fingerprint}/${purpose}h/0h/0h]${accountXpub}/${change}/*)`
            : addressType === "nested_segwit"
              ? `sh(wpkh([${fingerprint}/${purpose}h/0h/0h]${accountXpub}/${change}/*))`
              : addressType === "native_segwit"
                ? `wpkh([${fingerprint}/${purpose}h/0h/0h]${accountXpub}/${change}/*)`
                : `tr([${fingerprint}/${purpose}h/0h/0h]${accountXpub}/${change}/*)`;
          const info = await core("getdescriptorinfo", [descriptorBody]);
          expect(info.descriptor).toContain("#");
          for (const index of [0, 7]) {
            const [coreAddress] = await core("deriveaddresses", [info.descriptor, [index, index]]);
            const local = deriveBitcoinMainnetWalletAddress({
              accountXpub,
              accountPath: `m/${purpose}'/0'/0'`,
              addressType,
              index,
              change
            });
            const addressInfo = await core("getaddressinfo", [coreAddress], true);
            expect(local.address).toBe(coreAddress);
            expect(local.scriptPubKey).toBe(addressInfo.scriptPubKey);
          }
        }
      }
    },
    30000
  );
});
