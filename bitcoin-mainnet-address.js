import { address as bitcoinAddress, networks } from "bitcoinjs-lib";
import { bech32m } from "bech32";

/**
 * Validate and classify a Bitcoin Mainnet destination.
 * Base58 and SegWit v0 are checked by bitcoinjs-lib. Taproot v1 is decoded
 * with the BIP350 Bech32m checksum implementation and converted to P2TR script.
 * No address is considered funded or owned merely because it is syntactically valid.
 */
export function inspectBitcoinMainnetAddress(value) {
  if (typeof value !== "string") throw Object.assign(new Error("Bitcoin address is required"), { status: 400 });
  const candidate = value.trim();
  if (!candidate || candidate.length > 90) {
    throw Object.assign(new Error("invalid Bitcoin Mainnet address"), { status: 400 });
  }

  let script;
  let addressType;
  if (/^bc1p/i.test(candidate)) {
    try {
      const decoded = bech32m.decode(candidate);
      const [version, ...programWords] = decoded.words;
      const program = Buffer.from(bech32m.fromWords(programWords));
      if (decoded.prefix !== "bc" || version !== 1 || program.length !== 32) {
        throw new Error("invalid Taproot witness program");
      }
      script = Buffer.concat([Buffer.from([0x51, 0x20]), program]);
      addressType = "p2tr";
    } catch {
      throw Object.assign(new Error("address is invalid or does not belong to Bitcoin Mainnet"), { status: 400 });
    }
  } else {
    try {
      script = bitcoinAddress.toOutputScript(candidate, networks.bitcoin);
    } catch {
      throw Object.assign(new Error("address is invalid or does not belong to Bitcoin Mainnet"), { status: 400 });
    }

    if (/^bc1q/i.test(candidate)) addressType = "segwit";
    else if (/^1/.test(candidate)) addressType = "legacy";
    else if (/^3/.test(candidate)) addressType = "p2sh";
    else throw Object.assign(new Error("unsupported Bitcoin Mainnet address type"), { status: 400 });
  }

  return {
    address: candidate,
    network: "bitcoin-mainnet",
    addressType,
    scriptPubKey: Buffer.from(script).toString("hex")
  };
}
