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
      await sql`INSERT INTO exchange_assets(id,name,symbol,network,decimals,is_native)
        VALUES ('btc-native','Bitcoin Mainnet','BTC','btc-native',8,TRUE)
        ON CONFLICT(id) DO UPDATE SET decimals=8,is_native=TRUE`;
      await sql`INSERT INTO exchange_networks(id,display_name,family,chain_id,native_asset_id,confirmations_required)
        VALUES ('bitcoin-mainnet','Bitcoin Mainnet','bitcoin','mainnet','btc-native',6)
        ON CONFLICT(id) DO UPDATE SET family='bitcoin',chain_id='mainnet',
          native_asset_id='btc-native',confirmations_required=6`;
      await sql`INSERT INTO app_users(id,email,password_hash)
        VALUES (${firstUser},${firstUser + "@deposit-ci.invalid"},'test-hash'),
               (${secondUser},${secondUser + "@deposit-ci.invalid"},'test-hash')`;

      const first = await createUserBitcoinMainnetDepositAddress(firstUser);
      const replay = await createUserBitcoinMainnetDepositAddress(firstUser);
      const second = await createUserBitcoinMainnetDepositAddress(secondUser);
      const [firstIdentity] = await sql`SELECT asset_id,network_id FROM user_deposit_addresses WHERE id=${first.id}`;

      expect(firstIdentity.asset_id).toBe('btc-native');
      expect(firstIdentity.network_id).toBe('bitcoin-mainnet');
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
      await sql`DELETE FROM ledger_postings
        WHERE account_id IN (SELECT id FROM ledger_accounts WHERE owner_user_id IN (${firstUser},${secondUser}))`;
      await sql`DELETE FROM ledger_accounts WHERE owner_user_id IN (${firstUser},${secondUser})`;
      await sql`DELETE FROM app_users WHERE id IN (${firstUser},${secondUser})`;
      if (previousXpub === undefined) delete Bun.env.BTC_MAINNET_DEPOSIT_XPUB;
      else Bun.env.BTC_MAINNET_DEPOSIT_XPUB = previousXpub;
    }
  });

  test("credits only confirmed canonical outputs after flags are enabled and reverses on reorg", async () => {
    if (!enabled || Bun.env.CI !== "true") return;
    const previousXpub = Bun.env.BTC_MAINNET_DEPOSIT_XPUB;
    const accountXpub = bip32.fromSeed(
      Buffer.from("000102030405060708090a0b0c0d0e0f", "hex"),
      networks.bitcoin
    ).derivePath("m/84'/0'/0'").neutered().toBase58();
    Bun.env.BTC_MAINNET_DEPOSIT_XPUB = accountXpub;

    const userId = crypto.randomUUID();
    const suffix = crypto.randomUUID();
    const txid = crypto.randomUUID().replaceAll("-", "").padEnd(64, "0").slice(0, 64);
    const blockHash = crypto.randomUUID().replaceAll("-", "").padEnd(64, "1").slice(0, 64);
    let previousAssetFlag = false, previousNetworkFlag = false;
    try {
      await sql`INSERT INTO exchange_assets(id,name,symbol,network,decimals,deposit_enabled,is_native)
        VALUES ('btc-native','Bitcoin Mainnet','BTC','btc-native',8,FALSE,TRUE)
        ON CONFLICT(id) DO UPDATE SET decimals=8,is_native=TRUE`;
      await sql`INSERT INTO exchange_networks(id,display_name,family,chain_id,native_asset_id,confirmations_required,deposit_enabled)
        VALUES ('bitcoin-mainnet','Bitcoin Mainnet','bitcoin','mainnet','btc-native',6,FALSE)
        ON CONFLICT(id) DO UPDATE SET family='bitcoin',chain_id='mainnet',
          native_asset_id='btc-native',confirmations_required=6`;
      const flags = await sql`SELECT a.deposit_enabled AS asset_flag,n.deposit_enabled AS network_flag
        FROM exchange_assets a JOIN exchange_networks n ON n.native_asset_id=a.id
        WHERE a.id='btc-native' AND n.id='bitcoin-mainnet'`;
      previousAssetFlag = flags[0]?.asset_flag ?? false;
      previousNetworkFlag = flags[0]?.network_flag ?? false;
      await sql`INSERT INTO app_users(id,email,password_hash)
        VALUES (${userId},${userId + "@settlement-ci.invalid"},'test-hash')`;

      const destination = await createUserBitcoinMainnetDepositAddress(userId);
      const scripts = await sql`SELECT script_pub_key FROM user_deposit_addresses WHERE id=${destination.id}`;
      const now = new Date();
      await sql`INSERT INTO bitcoin_mainnet_observations
        (txid,output_index,state,block_hash,block_height,confirmations,amount_satoshis,
         script_pub_key,proof_verified,source_observed_at,raw_event)
        VALUES (${txid},0,'confirmed_observation',${blockHash},900000,6,12345,
          ${scripts[0].script_pub_key},TRUE,${now},${sql.json({source:"settlement-ci"})})`;

      await reconcileBitcoinMainnetDepositsOnce();
      let deposits = await sql`SELECT status,ledger_journal_id FROM chain_deposits WHERE txid=${txid}`;
      expect(deposits[0]?.status).toBe("confirming");
      expect(deposits[0]?.ledger_journal_id).toBeNull();

      await sql`UPDATE exchange_assets SET deposit_enabled=TRUE WHERE id='btc-native'`;
      await sql`UPDATE exchange_networks SET deposit_enabled=TRUE WHERE id='bitcoin-mainnet'`;
      await reconcileBitcoinMainnetDepositsOnce();
      deposits = await sql`SELECT status,ledger_journal_id,asset_id FROM chain_deposits WHERE txid=${txid}`;
      expect(deposits[0]?.status).toBe("credited");
      expect(deposits[0]?.ledger_journal_id).toBeTruthy();
      expect(deposits[0]?.asset_id).toBe("btc-native");
      const creditedJournalAssets = await sql`SELECT DISTINCT asset_key FROM ledger_postings WHERE journal_id=${deposits[0].ledger_journal_id}`;
      expect(creditedJournalAssets.map(row => row.asset_key)).toEqual(["btc-native"]);

      await reconcileBitcoinMainnetDepositsOnce();
      const creditedBalance = await sql`SELECT COALESCE(SUM(p.amount_base_units),0)::text AS balance
        FROM ledger_accounts a JOIN ledger_postings p ON p.account_id=a.id
        WHERE a.owner_user_id=${userId} AND a.asset_id='btc-native'
          AND a.account_type='user_available'`;
      expect(BigInt(creditedBalance[0].balance)).toBe(12345n);
      const [creditedAccount] = await sql`SELECT asset_id FROM ledger_accounts WHERE owner_user_id=${userId} AND account_type='user_available'`;
      expect(creditedAccount.asset_id).toBe('btc-native');

      // A transient observer "confirming" state on the same credited block
      // must not reverse a customer balance.
      await sql`UPDATE bitcoin_mainnet_observations
        SET state='confirming',proof_verified=FALSE,source_observed_at=now()+interval '1 second'
        WHERE txid=${txid} AND output_index=0`;
      await reconcileBitcoinMainnetDepositsOnce();
      deposits = await sql`SELECT status FROM chain_deposits WHERE txid=${txid}`;
      expect(deposits[0]?.status).toBe("credited");
      const transientBalance = await sql`SELECT COALESCE(SUM(p.amount_base_units),0)::text AS balance
        FROM ledger_accounts a JOIN ledger_postings p ON p.account_id=a.id
        WHERE a.owner_user_id=${userId} AND a.asset_id='btc-native'
          AND a.account_type='user_available'`;
      expect(BigInt(transientBalance[0].balance)).toBe(12345n);

      await sql`UPDATE bitcoin_mainnet_observations
        SET state='reorged',block_hash=NULL,block_height=NULL,confirmations=0,
          amount_satoshis=NULL,proof_verified=FALSE,source_observed_at=now()+interval '1 second'
        WHERE txid=${txid} AND output_index=0`;
      await reconcileBitcoinMainnetDepositsOnce();
      deposits = await sql`SELECT status FROM chain_deposits WHERE txid=${txid}`;
      expect(deposits[0]?.status).toBe("reorged");
      const reversedBalance = await sql`SELECT COALESCE(SUM(p.amount_base_units),0)::text AS balance
        FROM ledger_accounts a JOIN ledger_postings p ON p.account_id=a.id
        WHERE a.owner_user_id=${userId} AND a.asset_id='btc-native'
          AND a.account_type='user_available'`;
      expect(BigInt(reversedBalance[0].balance)).toBe(0n);
    } finally {
      await sql`UPDATE exchange_assets SET deposit_enabled=${previousAssetFlag} WHERE id='btc-native'`;
      await sql`UPDATE exchange_networks SET deposit_enabled=${previousNetworkFlag} WHERE id='bitcoin-mainnet'`;
      if (previousXpub === undefined) delete Bun.env.BTC_MAINNET_DEPOSIT_XPUB;
      else Bun.env.BTC_MAINNET_DEPOSIT_XPUB = previousXpub;
    }
  });

});
