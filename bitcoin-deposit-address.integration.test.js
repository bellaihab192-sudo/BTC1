import { describe, expect, test } from "bun:test";
import postgres from "postgres";
import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import { networks } from "bitcoinjs-lib";
import { createUserBitcoinMainnetDepositAddress } from "./exchange-service.js";
import { reconcileBitcoinMainnetDepositsOnce } from "./bitcoin-deposit-settlement.js";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
const enabled = Boolean(DATABASE_URL);
const sql = enabled ? postgres(DATABASE_URL, { max: 2 }) : null;
const bip32 = BIP32Factory(ecc);

describe("Bitcoin Mainnet deposit address allocation", () => {
  test("allocates unique addresses idempotently without private-key custody", async () => {
    if (!enabled) return;
    const previousXpub = Bun.env.BTC_MAINNET_DEPOSIT_XPUB;
    const accountXpub = bip32.fromSeed(
      Buffer.from("000102030405060708090a0b0c0d0e0f", "hex"),
      networks.bitcoin
    ).derivePath("m/84'/0'/0'").neutered().toBase58();
    Bun.env.BTC_MAINNET_DEPOSIT_XPUB = accountXpub;

    const firstUser = crypto.randomUUID();
    const secondUser = crypto.randomUUID();
    const suffix = crypto.randomUUID();
    try {
      await sql`INSERT INTO exchange_assets(id,name,symbol,network,decimals)
        VALUES ('bitcoin-mainnet','Bitcoin Mainnet',${"BTC-MAINNET-" + suffix.slice(0,8)},'bitcoin-mainnet',8)
        ON CONFLICT(id) DO UPDATE SET decimals=8`;
      await sql`INSERT INTO exchange_networks(id,display_name,family,chain_id,native_asset_id,confirmations_required)
        VALUES ('bitcoin-mainnet','Bitcoin Mainnet','bitcoin','mainnet','bitcoin-mainnet',6)
        ON CONFLICT(id) DO UPDATE SET family='bitcoin',chain_id='mainnet',
          native_asset_id='bitcoin-mainnet',confirmations_required=6`;
      await sql`INSERT INTO app_users(id,email,password_hash)
        VALUES (${firstUser},${firstUser + "@deposit-ci.invalid"},'test-hash'),
               (${secondUser},${secondUser + "@deposit-ci.invalid"},'test-hash')`;

      const first = await createUserBitcoinMainnetDepositAddress(firstUser);
      const replay = await createUserBitcoinMainnetDepositAddress(firstUser);
      const second = await createUserBitcoinMainnetDepositAddress(secondUser);

      expect(first.created).toBe(true);
      expect(replay.created).toBe(false);
      expect(replay.address).toBe(first.address);
      expect(second.address).not.toBe(first.address);
      expect(first.address).toMatch(/^bc1q/);
      expect(second.address).toMatch(/^bc1q/);
      expect(first.depositEnabled).toBe(false);
      expect(second.depositEnabled).toBe(false);
      expect(Number(first.derivationIndex)).not.toBe(Number(second.derivationIndex));
    } finally {
      await sql`DELETE FROM user_deposit_addresses WHERE user_id IN (${firstUser},${secondUser})`;
      await sql`DELETE FROM app_users WHERE id IN (${firstUser},${secondUser})`;
      if (previousXpub === undefined) delete Bun.env.BTC_MAINNET_DEPOSIT_XPUB;
      else Bun.env.BTC_MAINNET_DEPOSIT_XPUB = previousXpub;
    }
  });
});
