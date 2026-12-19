import { describe, expect, test } from "bun:test";
import { validateWithdrawalDestination } from "./withdrawal-service.js";

describe("withdrawal destination validation", () => {
  test("accepts Bitcoin Mainnet bech32 and legacy addresses", () => {
    expect(() => validateWithdrawalDestination("bitcoin","bitcoin-mainnet","bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh")).not.toThrow();
    expect(() => validateWithdrawalDestination("bitcoin","bitcoin-mainnet","1BoatSLRHtKNngkdXEeobR76b53LETtpyT")).not.toThrow();
  });
  test("rejects testnet and malformed Bitcoin addresses", () => {
    expect(() => validateWithdrawalDestination("bitcoin","bitcoin-mainnet","tb1qexampleaddress")).toThrow();
    expect(() => validateWithdrawalDestination("bitcoin","bitcoin-mainnet","not-an-address")).toThrow();
    // Shape-valid but checksum-invalid Bech32 must not pass.
    expect(() => validateWithdrawalDestination("bitcoin","bitcoin-mainnet","bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlg")).toThrow();
  });
  test("accepts EVM address shapes only on explicitly supported network IDs", () => {
    const address = "0x52908400098527886E0F7030069857D2E4169EE7";
    expect(() => validateWithdrawalDestination("evm","ethereum",address)).not.toThrow();
    expect(() => validateWithdrawalDestination("evm","bnb-smart-chain",address)).not.toThrow();
    expect(() => validateWithdrawalDestination("evm","unknown-evm-network",address))
      .toThrow("withdrawals are not supported for this EVM network");
    expect(() => validateWithdrawalDestination("evm","ethereum","0x1234")).toThrow();
  });
  test("accepts only the BTC Native address shape on its native network", () => {
    expect(() => validateWithdrawalDestination("other","btc-native","btc"+"a".repeat(64))).not.toThrow();
    expect(() => validateWithdrawalDestination("other","btc-native","bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh")).toThrow();
  });
});
