import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import { networks, payments } from "bitcoinjs-lib";

const bip32 = BIP32Factory(ecc);
const ACCOUNT_ZERO = 0x80000000;

/**
 * Derive an external BIP84 P2WPKH address from an account-level mainnet xpub
 * at m/84'/0'/0'. The corresponding private key is never loaded by this service.
 */
export function deriveBitcoinMainnetDepositAddress(accountXpub, index) {
  if (typeof accountXpub !== "string" || !accountXpub.startsWith("xpub")) {
    throw new Error("BTC_MAINNET_DEPOSIT_XPUB must be a Bitcoin Mainnet account-level xpub");
  }
  if (!Number.isSafeInteger(index) || index < 0 || index > 0x7fffffff) {
    throw new Error("invalid Bitcoin deposit derivation index");
  }

  let account;
  try {
    account = bip32.fromBase58(accountXpub, networks.bitcoin);
  } catch {
    throw new Error("BTC_MAINNET_DEPOSIT_XPUB is not a valid Bitcoin Mainnet extended public key");
  }
  if (account.depth !== 3 || account.index !== ACCOUNT_ZERO) {
    throw new Error("BTC_MAINNET_DEPOSIT_XPUB must be the BIP84 account xpub at m/84'/0'/0'");
  }

  const child = account.derive(0).derive(index);
  const payment = payments.p2wpkh({
    pubkey: Buffer.from(child.publicKey),
    network: networks.bitcoin
  });
  if (!payment.address || !payment.output || !payment.address.startsWith("bc1q")) {
    throw new Error("failed to derive a native SegWit Bitcoin Mainnet address");
  }

  return {
    address: payment.address,
    scriptPubKey: Buffer.from(payment.output).toString("hex"),
    derivationPath: `0/${index}`,
    derivationIndex: index
  };
}
