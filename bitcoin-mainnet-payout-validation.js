import * as bitcoin from "bitcoinjs-lib";

export class BitcoinMainnetPayoutValidationError extends Error {
  constructor(message, code = "PAYOUT_VALIDATION_FAILED") {
    super(message);
    this.name = "BitcoinMainnetPayoutValidationError";
    this.code = code;
  }
}

/**
 * Validate a fully signed/unsigned serialized Bitcoin Mainnet transaction
 * against the immutable withdrawal terms and independently observed prevouts.
 * prevouts must come from trusted Bitcoin Core gettxout/getrawtransaction data.
 * This function never signs or broadcasts.
 */
export function validateBitcoinMainnetPayout({
  rawTransactionHex,
  expectedTxid,
  destinationAddress,
  amountSats,
  changeAddress,
  prevouts,
  maxFeeSats
}) {
  if (typeof rawTransactionHex !== "string" ||
      !/^(?:[0-9a-fA-F]{2})+$/.test(rawTransactionHex)) {
    throw new BitcoinMainnetPayoutValidationError("Raw transaction hex is malformed", "RAW_TX_INVALID");
  }
  if (!Array.isArray(prevouts) || prevouts.length === 0) {
    throw new BitcoinMainnetPayoutValidationError("Trusted prevout values are required", "PREVOUTS_REQUIRED");
  }
  for (const [name, value] of Object.entries({ amountSats, maxFeeSats })) {
    if (!/^(0|[1-9][0-9]*)$/.test(String(value)) || BigInt(value) <= 0n) {
      throw new BitcoinMainnetPayoutValidationError(name + " must be a positive integer number of satoshis", "AMOUNT_INVALID");
    }
  }
  let tx;
  try {
    tx = bitcoin.Transaction.fromHex(rawTransactionHex);
  } catch {
    throw new BitcoinMainnetPayoutValidationError("Serialized Bitcoin transaction cannot be decoded", "RAW_TX_INVALID");
  }
  const txid = tx.getId();
  if (typeof expectedTxid !== "string" || txid !== expectedTxid.toLowerCase()) {
    throw new BitcoinMainnetPayoutValidationError("Computed transaction ID does not match the supplied TXID", "TXID_MISMATCH");
  }

  let destinationScript, changeScript;
  try {
    destinationScript = bitcoin.address.toOutputScript(destinationAddress, bitcoin.networks.bitcoin);
    changeScript = changeAddress
      ? bitcoin.address.toOutputScript(changeAddress, bitcoin.networks.bitcoin)
      : null;
  } catch {
    throw new BitcoinMainnetPayoutValidationError("Destination or change address is not a valid Bitcoin Mainnet address", "ADDRESS_INVALID");
  }

  const matchingPayments = tx.outs.filter(out => out.script.equals(destinationScript));
  if (matchingPayments.length !== 1 ||
      BigInt(matchingPayments[0].value) !== BigInt(amountSats)) {
    throw new BitcoinMainnetPayoutValidationError("Transaction must contain exactly one recipient output for the exact reserved amount", "RECIPIENT_OUTPUT_MISMATCH");
  }

  let outputTotal = 0n;
  for (const output of tx.outs) {
    if (!Number.isSafeInteger(output.value) || output.value < 0) {
      throw new BitcoinMainnetPayoutValidationError("Transaction contains an invalid output value", "OUTPUT_VALUE_INVALID");
    }
    outputTotal += BigInt(output.value);
    if (!output.script.equals(destinationScript) &&
        (!changeScript || !output.script.equals(changeScript))) {
      throw new BitcoinMainnetPayoutValidationError("Transaction contains an unapproved non-recipient output", "UNAPPROVED_OUTPUT");
    }
  }

  const prevoutMap = new Map();
  for (const item of prevouts) {
    if (!item || typeof item.txid !== "string" || !/^[0-9a-f]{64}$/.test(item.txid) ||
        !Number.isSafeInteger(item.vout) || item.vout < 0 ||
        !/^(0|[1-9][0-9]*)$/.test(String(item.valueSats))) {
      throw new BitcoinMainnetPayoutValidationError("Trusted prevout record is malformed", "PREVOUT_INVALID");
    }
    const key = item.txid + ":" + item.vout;
    if (prevoutMap.has(key)) {
      throw new BitcoinMainnetPayoutValidationError("Duplicate trusted prevout record", "PREVOUT_DUPLICATE");
    }
    prevoutMap.set(key, BigInt(item.valueSats));
  }

  let inputTotal = 0n;
  const usedInputs = new Set();
  for (const input of tx.ins) {
    const inputTxid = Buffer.from(input.hash).reverse().toString("hex");
    const inputKey = inputTxid + ":" + input.index;
    if (usedInputs.has(inputKey)) {
      throw new BitcoinMainnetPayoutValidationError("Transaction contains a duplicate input", "INPUT_DUPLICATE");
    }
    usedInputs.add(inputKey);
    if (!prevoutMap.has(inputKey)) {
      throw new BitcoinMainnetPayoutValidationError("A transaction input has no matching trusted prevout value", "PREVOUT_MISSING");
    }
    inputTotal += prevoutMap.get(inputKey);
  }
  if (usedInputs.size !== prevoutMap.size) {
    throw new BitcoinMainnetPayoutValidationError("Trusted prevout set does not exactly match transaction inputs", "PREVOUT_SET_MISMATCH");
  }

  const feeSats = inputTotal - outputTotal;
  if (feeSats < 0n) {
    throw new BitcoinMainnetPayoutValidationError("Transaction outputs exceed input value", "NEGATIVE_FEE");
  }
  if (feeSats > BigInt(maxFeeSats)) {
    throw new BitcoinMainnetPayoutValidationError("Transaction fee exceeds the approved maximum", "FEE_LIMIT_EXCEEDED");
  }
  return Object.freeze({
    valid: true,
    network: "bitcoin-mainnet",
    txid,
    recipientAmountSats: String(amountSats),
    inputTotalSats: String(inputTotal),
    outputTotalSats: String(outputTotal),
    feeSats: String(feeSats),
    signingEnabled: false,
    broadcastEnabled: false
  });
}
