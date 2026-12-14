import { describe, expect, test } from "bun:test";
import { btcToSats } from "./bitcoin-observer-sync.js";

describe("Bitcoin amount conversion", () => {
  test.each([
    ["1", "100000000"],
    ["0.1", "10000000"],
    ["0.00000001", "1"],
    [0.00000001, "1"],
    [0.00000001, "1"],
    [0.00000001, "1"],
    [21000000, "2100000000000000"]
  ])("converts %s BTC to exact satoshis", (btc, expected) => {
    expect(btcToSats(btc)).toBe(expected);
  });

  test.each(["-1", "1e-8", "0.000000001", "NaN", "Infinity", ""])(
    "rejects invalid BTC amount %s",
    value => expect(() => btcToSats(value)).toThrow("invalid BTC amount")
  );
});
