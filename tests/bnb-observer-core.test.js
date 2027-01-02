import { describe, expect, test } from "bun:test";
import { addressFromTopic, assertBnbAssetCatalogueIdentity, assertVerifiedAssetCatalogue, bnbRpcEndpointList, shouldFailoverBnbRpc, shouldFailoverBnbNetworkError, verifyBnbRpcChainId, chunkValues, confirmationsAt, decodeAbiText, decodeTransferLog, initialCheckpoint, isSuccessfulCanonicalReceipt, normalizeAddress, normalizeHash, toHexBlock, TRANSFER_TOPIC } from "../bnb-observer-core.js";

const address = "0x1234567890abcdef1234567890abcdef12345678";
const topicAddress = "0x" + address.slice(2).padStart(64,"0");
const hash = "0x" + "a".repeat(64);
const word = value => BigInt(value).toString(16).padStart(64, "0");

describe("BNB observer core", () => {
  test("uses only unique HTTPS primary and fallback RPC endpoints", () => {
    expect(bnbRpcEndpointList("https://primary.example", "https://fallback.example"))
      .toEqual(["https://primary.example", "https://fallback.example"]);
    expect(bnbRpcEndpointList("https://same.example", "https://same.example"))
      .toEqual(["https://same.example"]);
    expect(() => bnbRpcEndpointList("http://insecure.example", "")).toThrow("HTTPS");
    expect(() => bnbRpcEndpointList("not-a-url", "")).toThrow("Invalid BNB RPC");
  });

  test("probes fallback RPC and accepts only chain ID 56", async () => {
    const good = async (_url, init) => {
      expect(JSON.parse(init.body).method).toBe("eth_chainId");
      return Response.json({ jsonrpc: "2.0", id: 1, result: "0x38" });
    };
    expect(await verifyBnbRpcChainId("https://fallback.example", good)).toBe(true);
    await expect(verifyBnbRpcChainId("https://fallback.example", async () =>
      new Response("forbidden", { status: 403 }))).rejects.toThrow("HTTP 403");
    await expect(verifyBnbRpcChainId("https://fallback.example", async () =>
      Response.json({ jsonrpc: "2.0", id: 1, result: "0x61" }))).rejects.toThrow("chain ID 56");
    await expect(verifyBnbRpcChainId("https://fallback.example", async () =>
      Response.json({ jsonrpc: "2.0", id: 1, error: { message: "denied" } }))).rejects.toThrow("chain ID 56");
  });
  test("fails over immediately on authorization errors and after bounded transient retries", () => {
    expect(shouldFailoverBnbRpc(401)).toBe(true);
    expect(shouldFailoverBnbRpc(403)).toBe(true);
    for (const status of [429, 500, 502, 503, 504]) {
      expect(shouldFailoverBnbRpc(status, 0)).toBe(false);
      expect(shouldFailoverBnbRpc(status, 2)).toBe(false);
      expect(shouldFailoverBnbRpc(status, 3)).toBe(true);
    }
    for (const status of [400, 404]) {
      expect(shouldFailoverBnbRpc(status, 3)).toBe(false);
    }
  });
  test("fails over after bounded consecutive network transport failures", () => {
    expect(shouldFailoverBnbNetworkError(0)).toBe(false);
    expect(shouldFailoverBnbNetworkError(1)).toBe(false);
    expect(shouldFailoverBnbNetworkError(2)).toBe(false);
    expect(shouldFailoverBnbNetworkError(3)).toBe(true);
    expect(shouldFailoverBnbNetworkError(4)).toBe(true);
  });
  test("requires the complete verified BNB ERC-20 catalogue", () => {
    const assets = [
      {symbol:"BTC",verification_status:"verified",address:"0x5542ba9116f2888615be7be1f082d712896ef047",decimals:18},
      {symbol:"BTCB",verification_status:"verified",address:"0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c",decimals:18},
      {symbol:"USDT",verification_status:"verified",address:"0x55d398326f99059fF775485246999027B3197955",decimals:18},
      {symbol:"WBNB",verification_status:"verified",address:"0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",decimals:18}
    ];
    expect(assertVerifiedAssetCatalogue(assets)).toBe(true);
    expect(() => assertVerifiedAssetCatalogue(assets.slice(1))).toThrow();
    expect(() => assertVerifiedAssetCatalogue([...assets, assets[0]])).toThrow();
    expect(() => assertVerifiedAssetCatalogue(assets.map((a,i)=>i===3?{...a,decimals:19}:a))).toThrow();
    expect(() => assertVerifiedAssetCatalogue(assets.map((a,i)=>i===2?{...a,verification_status:"pending"}:a))).toThrow();
  });
  test("accepts pending entries only when all four BNB contract identities match the allowlist", () => {
    const assets = [
      {symbol:"BTC",verification_status:"pending",address:"0x5542ba9116f2888615be7be1f082d712896ef047",decimals:18},
      {symbol:"BTCB",verification_status:"pending",address:"0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c",decimals:18},
      {symbol:"USDT",verification_status:"pending",address:"0x55d398326f99059fF775485246999027B3197955",decimals:18},
      {symbol:"WBNB",verification_status:"pending",address:"0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",decimals:18}
    ];
    expect(assertBnbAssetCatalogueIdentity(assets)).toBe(true);
    expect(() => assertBnbAssetCatalogueIdentity(assets.map((a,i)=>i===0?{...a,address:"0x1234567890abcdef1234567890abcdef12345678"}:a))).toThrow();
    expect(() => assertBnbAssetCatalogueIdentity(assets.slice(1))).toThrow();
    expect(() => assertBnbAssetCatalogueIdentity(assets.map((a,i)=>i===2?{...a,verification_status:"rejected"}:a))).toThrow();
  });
  test("decodes standard ABI dynamic strings and bytes32 symbols", () => {
    const dynamic = "0x" + word(32) + word(3) + "425443".padEnd(64, "0");
    expect(decodeAbiText(dynamic)).toBe("BTC");
    expect(decodeAbiText("0x" + "425443".padEnd(64, "0"))).toBe("BTC");
    expect(() => decodeAbiText("0x12")).toThrow();
  });
  test("chunks recipient topics within bounded RPC request sizes", () => {
    expect(chunkValues([1,2,3,4,5],2)).toEqual([[1,2],[3,4],[5]]);
    expect(chunkValues([],100)).toEqual([]);
    expect(() => chunkValues([1],0)).toThrow();
  });
  test("starts at the current BNB head when configured for latest", () => {
    expect(initialCheckpoint("latest", 100n)).toBe(99n);
    expect(initialCheckpoint("100", 120n)).toBe(99n);
    expect(() => initialCheckpoint("0", 100n)).toThrow();
  });
  test("encodes block numbers without losing precision", () => {
    expect(toHexBlock(56n)).toBe("0x38");
    expect(() => toHexBlock(-1n)).toThrow();
  });
  test("normalizes and validates EVM identifiers", () => {
    expect(normalizeAddress(address.toUpperCase().replace("0X","0x"))).toBe(address);
    expect(normalizeHash(hash.toUpperCase().replace("0X","0x"))).toBe(hash);
    expect(() => normalizeAddress("0x1234")).toThrow();
    expect(() => normalizeHash("0x1234")).toThrow();
    expect(addressFromTopic(topicAddress)).toBe(address);
  });
  test("computes confirmations inclusively and safely", () => {
    expect(confirmationsAt(100n,100n)).toBe(1);
    expect(confirmationsAt(110n,100n)).toBe(11);
    expect(confirmationsAt(99n,100n)).toBe(0);
  });
  test("accepts only successful receipts matching the canonical transaction and block", () => {
    const receipt = {status:"0x1",transactionHash:hash,blockHash:hash,blockNumber:"0x10"};
    expect(isSuccessfulCanonicalReceipt(receipt,hash,hash,16n)).toBe(true);
    expect(isSuccessfulCanonicalReceipt({...receipt,status:"0x0"},hash,hash,16n)).toBe(false);
    expect(isSuccessfulCanonicalReceipt({...receipt,blockNumber:"0xf"},hash,hash,16n)).toBe(false);
    expect(isSuccessfulCanonicalReceipt(null,hash,hash,16n)).toBe(false);
  });
  test("decodes only positive transfers to a tracked wallet", () => {
    const wallets = new Map([[address,{id:"link",user_id:"user"}]]);
    const asset = {symbol:"BTC",address:"0x5542ba9116f2888615be7be1f082d712896ef047"};
    const decoded = decodeTransferLog({
      address:asset.address, topics:[TRANSFER_TOPIC,topicAddress,topicAddress],
      data:"0x64", transactionHash:hash, blockHash:hash, blockNumber:"0x10", logIndex:"0x2"
    },asset,wallets);
    expect(decoded?.amount).toBe("100");
    expect(decoded?.eventIndex).toBe("2");
    expect(decodeTransferLog({topics:[TRANSFER_TOPIC]},asset,wallets)).toBeNull();
    expect(decodeTransferLog({
      address:asset.address,topics:[TRANSFER_TOPIC,topicAddress,topicAddress],
      data:"0x0",transactionHash:hash,blockHash:hash,blockNumber:"0x10",logIndex:"0x2"
    },asset,wallets)).toBeNull();
  });
});
