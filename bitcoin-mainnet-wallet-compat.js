import { BIP32Factory } from "bip32";
import * as ecc from "tiny-secp256k1";
import { initEccLib, networks, payments } from "bitcoinjs-lib";

initEccLib(ecc);
const bip32 = BIP32Factory(ecc);
const ACCOUNT_ZERO = 0x80000000;

const PURPOSES = Object.freeze({
  legacy: 44,
  nested_segwit: 49,
  native_segwit: 84,
  taproot: 86
});

/**
 * Derive a public Bitcoin Mainnet receiving/change address from an account xpub.
 *
 * The supplied xpub must be a purpose-specific Mainnet account xpub
 * (public account node at m/purpose'/0'/0'): purpose 44 (P2PKH),
 * 49 (P2SH-P2WPKH), 84 (P2WPKH), or 86 (P2TR).
 * accountPath is caller-attested metadata and must be bound to a verified
 * wallet descriptor; an xpub alone cannot prove its purpose path.
 * This function never accepts or exports private keys. Keep the matching seed
 * and account xprv in the user's self-custody wallet, not in this service.
 */
export function deriveBitcoinMainnetWalletAddress({
  accountXpub,
  accountPath,
  addressType = "native_segwit",
  index,
  change = 0
}) {
  const purpose = PURPOSES[addressType];
  if (!purpose) {
    throw Object.assign(new Error("unsupported Bitcoin Mainnet address type"), { status: 400 });
  }
  const expectedAccountPath = `m/${purpose}'/0'/0'`;
  if (accountPath !== expectedAccountPath) {
    throw Object.assign(new Error(`Bitcoin account path metadata must match ${expectedAccountPath}`), { status: 400 });
  }
  if (typeof accountXpub !== "string" || !accountXpub.startsWith("xpub")) {
    throw Object.assign(new Error("a Bitcoin Mainnet account-level xpub is required"), { status: 400 });
  }
  if (!Number.isSafeInteger(index) || index < 0 || index > 0x7fffffff) {
    throw Object.assign(new Error("invalid Bitcoin address derivation index"), { status: 400 });
  }
  if (change !== 0 && change !== 1) {
    throw Object.assign(new Error("Bitcoin derivation branch must be 0 (receive) or 1 (change)"), { status: 400 });
  }

  let account;
  try {
    account = bip32.fromBase58(accountXpub, networks.bitcoin);
  } catch {
    throw Object.assign(new Error("account xpub is not valid for Bitcoin Mainnet"), { status: 400 });
  }
  if (account.depth !== 3 || account.index !== ACCOUNT_ZERO || !account.isNeutered()) {
    throw Object.assign(new Error(`Bitcoin Mainnet account xpub required: expected a depth-3 account node ending in /0'; xpub metadata cannot prove the purpose path`), { status: 400 });
  }

  const child = account.derive(change).derive(index);
  const pubkey = Buffer.from(child.publicKey);
  let payment;
  if (addressType === "legacy") {
    payment = payments.p2pkh({ pubkey, network: networks.bitcoin });
  } else if (addressType === "nested_segwit") {
    const redeem = payments.p2wpkh({ pubkey, network: networks.bitcoin });
    payment = payments.p2sh({ redeem, network: networks.bitcoin });
  } else if (addressType === "native_segwit") {
    payment = payments.p2wpkh({ pubkey, network: networks.bitcoin });
  } else {
    const internalPubkey = Buffer.from(ecc.xOnlyPointFromPoint(pubkey));
    payment = payments.p2tr({ internalPubkey, network: networks.bitcoin });
  }

  if (!payment.address || !payment.output) {
    throw Object.assign(new Error("Bitcoin Mainnet address derivation failed"), { status: 500 });
  }

  return {
    network: "bitcoin-mainnet",
    addressType,
    address: payment.address,
    scriptPubKey: Buffer.from(payment.output).toString("hex"),
    purpose,
    derivationPath: `${change}/${index}`,
    change,
    index,
    derivationIndex: index
  };
}
