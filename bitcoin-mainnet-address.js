import { address as bitcoinAddress, networks } from "bitcoinjs-lib";

/**
 * Validate and classify a Bitcoin Mainnet destination.
 * bitcoinjs-lib performs Base58Check / Bech32 checksum and network validation.
 * No address is considered funded or owned merely because it is syntactically valid.
 */
export function inspectBitcoinMainnetAddress(value) {
  if (typeof value !== "string") throw Object.assign(new Error("Bitcoin address is required"), { status: 400 });
  const candidate = value.trim();
  if (!candidate || candidate.length > 90 || candidate !== value.trim()) {
    throw Object.assign(new Error("invalid Bitcoin Mainnet address"), { status: 400 });
  }

  let script;
  try {
    script = bitcoinAddress.toOutputScript(candidate, networks.bitcoin);
  } catch {
    throw Object.assign(new Error("address is invalid or does not belong to Bitcoin Mainnet"), { status: 400 });
  }

  let addressType;
  if (/^bc1p/i.test(candidate)) addressType = "p2tr";
  else if (/^bc1q/i.test(candidate)) addressType = "segwit";
  else if (/^1/.test(candidate)) addressType = "legacy";
  else if (/^3/.test(candidate)) addressType = "p2sh";
  else throw Object.assign(new Error("unsupported Bitcoin Mainnet address type"), { status: 400 });

  return {
    address: candidate,
    network: "bitcoin-mainnet",
    addressType,
    scriptPubKey: Buffer.from(script).toString("hex")
  };
}
