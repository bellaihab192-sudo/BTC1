import { describe, expect, test } from "bun:test";
import {
  isSameOriginBroadcastRequest,
  isBitcoinMainnetBroadcastEnabled
} from "./bitcoin-mainnet-broadcast-auth.js";

const target = new URL("https://btc.example/wallet");

describe("Bitcoin Mainnet broadcast request origin guard", () => {
  test("accepts an exact same-origin browser request", () => {
    const req = new Request(target, { headers: { origin: target.origin, "sec-fetch-site": "same-origin" } });
    expect(isSameOriginBroadcastRequest(req, target)).toBe(true);
  });

  test("rejects a foreign origin", () => {
    const req = new Request(target, { headers: { origin: "https://attacker.example", "sec-fetch-site": "cross-site" } });
    expect(isSameOriginBroadcastRequest(req, target)).toBe(false);
  });

  test("rejects a missing Origin header", () => {
    const req = new Request(target);
    expect(isSameOriginBroadcastRequest(req, target)).toBe(false);
  });

  test("rejects cross-site fetch metadata even if Origin is spoofed to match", () => {
    const req = new Request(target, { headers: { origin: target.origin, "sec-fetch-site": "cross-site" } });
    expect(isSameOriginBroadcastRequest(req, target)).toBe(false);
  });
});

describe("Bitcoin Mainnet broadcast kill switch", () => {
  test("is disabled when the variable is absent", () => {
    expect(isBitcoinMainnetBroadcastEnabled({})).toBe(false);
  });

  test("is disabled for values other than the exact string true", () => {
    for (const value of ["false", "TRUE", "1", "yes", ""]) {
      expect(isBitcoinMainnetBroadcastEnabled({ BTC_MAINNET_BROADCAST_ENABLED: value })).toBe(false);
    }
  });

  test("is enabled only by explicit operator opt-in", () => {
    expect(isBitcoinMainnetBroadcastEnabled({ BTC_MAINNET_BROADCAST_ENABLED: "true" })).toBe(true);
  });
});
