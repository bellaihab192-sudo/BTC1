import { address as btcAddress, networks as btcNetworks } from "bitcoinjs-lib";

const MAX_MONEY_SAT = 2_100_000_000_000_000n;
const DUST_SAT = 546n;

function parsePositiveSats(value, label) {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,15}$/.test(value)) {
    throw new Error(label + " must be a positive integer satoshi string");
  }
  const sats = BigInt(value);
  if (sats > MAX_MONEY_SAT) throw new Error(label + " exceeds Bitcoin's monetary range");
  return sats;
}

function outputVbytes(scriptHex) {
  if (!/^(?:[0-9a-f]{2})+$/i.test(scriptHex || "")) throw new Error("Invalid destination script");
  const bytes = scriptHex.length / 2;
  return 8 + (bytes < 253 ? 1 : 3) + bytes;
}

function inputVbytes(scriptHex) {
  const script = scriptHex.toLowerCase();
  if (/^0014[0-9a-f]{40}$/.test(script)) return 69; // P2WPKH, conservative witness estimate
  if (/^0020[0-9a-f]{64}$/.test(script)) return 110; // P2WSH
  if (/^a914[0-9a-f]{40}87$/.test(script)) return 150; // P2SH wrapped SegWit / conservative legacy
  if (/^76a914[0-9a-f]{40}88ac$/.test(script)) return 149; // P2PKH
  if (/^5120[0-9a-f]{64}$/.test(script)) return 58; // P2TR key path
  throw new Error("Unsupported treasury UTXO script type; manual review required");
}

export function validateBitcoinMainnetAddress(destination) {
  if (typeof destination !== "string" || destination.length < 14 || destination.length > 90) {
    throw new Error("Enter a Bitcoin Mainnet destination address");
  }
  let script;
  try {
    script = btcAddress.toOutputScript(destination, btcNetworks.bitcoin);
  } catch {
    throw new Error("Destination is not a valid Bitcoin Mainnet address");
  }
  return script.toString("hex");
}

export function selectBitcoinMainnetUtxos({ utxos, amountSats, feeRateSatVbyte, destinationScript, changeScript }) {
  const amount = parsePositiveSats(amountSats, "amountSats");
  if (!Array.isArray(utxos) || utxos.length === 0) throw new Error("No treasury UTXOs are available");
  if (!Number.isFinite(feeRateSatVbyte) || feeRateSatVbyte <= 0 || feeRateSatVbyte > 10000) {
    throw new Error("A valid Bitcoin Core fee estimate is required");
  }
  const feeRateMilli = BigInt(Math.ceil(feeRateSatVbyte * 1000));
  const destinationVbytes = outputVbytes(destinationScript);
  const changeVbytes = outputVbytes(changeScript);
  const candidates = utxos.filter(u => u.eligible === true && /^([0-9a-f]{64})$/.test(u.txid) &&
    Number.isInteger(u.vout) && u.vout >= 0 && /^([0-9]+)$/.test(u.satoshis));
  candidates.sort((a,b) => {
    const aa=BigInt(a.satoshis), bb=BigInt(b.satoshis);
    return aa < bb ? -1 : aa > bb ? 1 : 0;
  });
  let chosen = [];
  let total = 0n;
  let fee = 0n;
  let change = 0n;
  for (const candidate of candidates) {
    chosen.push(candidate);
    total += BigInt(candidate.satoshis);
    const vbytes = 10 + destinationVbytes + chosen.reduce((n,u) => n + inputVbytes(u.scriptPubKey), 0);
    fee = (BigInt(vbytes) * feeRateMilli + 999n) / 1000n;
    if (total >= amount + fee) {
      const withChangeFee = fee + (BigInt(changeVbytes) * feeRateMilli + 999n) / 1000n;
      if (total >= amount + withChangeFee + DUST_SAT) {
        fee = withChangeFee;
        change = total - amount - fee;
      } else {
        change = 0n;
        fee = total - amount;
      }
      break;
    }
  }
  if (total < amount + fee) throw new Error("Treasury UTXO balance is insufficient for amount and estimated network fee");
  if (fee > total / 10n) throw new Error("Estimated fee is disproportionate to the selected amount");
  return Object.freeze({
    inputs: chosen.map(u => ({ txid:u.txid, vout:u.vout, satoshis:u.satoshis, confirmations:u.confirmations, scriptPubKey:u.scriptPubKey })),
    amountSats: amount.toString(),
    feeSats: fee.toString(),
    changeSats: change.toString(),
    totalInputSats: total.toString(),
    feeRateSatVbyte: String(feeRateSatVbyte),
    estimatedVbytes: Number((fee * 1000n + feeRateMilli - 1n) / feeRateMilli),
    changeAddressRequired: change > 0n,
    signingEnabled: false,
    broadcastEnabled: false
  });
}
