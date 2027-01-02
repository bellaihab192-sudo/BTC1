import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

describe("native BTC deposit observer V31 endpoint pinning", () => {
  test("requires explicit V31 URL, chain ID, and genesis hash", () => {
    const source = readFileSync(new URL("./native-btc-deposit-observer.js", import.meta.url), "utf8");
    expect(source).toContain("BTC_V31_NODE_URL");
    expect(source).toContain("BTC_V31_CHAIN_ID");
    expect(source).toContain("BTC_V31_GENESIS_HASH");
    expect(source).toContain("assertV31NodeConfiguration();");
    expect(source).not.toContain("BTC_NODE_URL");
    expect(source).not.toContain("btc-mainnet-node.railway.internal");
    expect(source).not.toContain('NETWORK_ID = "btc-mainnet-v10"');
    const launcher = readFileSync(new URL("./native-btc-deposit-observer-worker.js", import.meta.url), "utf8");
    expect(launcher).toContain("BTC_V31_NODE_URL");
    expect(launcher).not.toContain("BTC_NODE_URL");
  });

  test("distinguishes the database registry ID from the V31 node chain ID", () => {
    const source = readFileSync(new URL("./native-btc-deposit-observer.js", import.meta.url), "utf8");
    expect(source).toContain('NETWORK_ID = "btc-native"');
    expect(source).toContain("identity.chain_id !== EXPECTED_CHAIN_ID");
    expect(source).toContain("history.network_id !== EXPECTED_CHAIN_ID");
  });
});
