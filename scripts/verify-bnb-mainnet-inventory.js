import postgres from "postgres";

const RPC_URL = Bun.env.BNB_MAINNET_RPC_URL || "";
const HOLDER = (Bun.env.BNB_PAYOUT_INVENTORY_HOLDER_ADDRESS || "").trim();
const DATABASE_URL = Bun.env.DATABASE_URL || "";
const ZERO = "0x0000000000000000000000000000000000000000";
const ASSETS = [
  { symbol: "BTC", address: "0x5542ba9116f2888615be7be1f082d712896ef047", decimals: 8, mode: "erc20" },
  { symbol: "BTCB", address: "0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c", decimals: 18, mode: "erc20" },
  { symbol: "WBNB", address: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", decimals: 18, mode: "erc20" },
  { symbol: "USDT", address: "0x55d398326f99059fF775485246999027B3197955", decimals: 18, mode: "erc20" },
  { symbol: "BNB", address: ZERO, decimals: 18, mode: "native" }
];

function validAddress(value) { return /^0x[a-fA-F0-9]{40}$/.test(value) && !/^0x0{40}$/i.test(value); }
function quantity(value, name) {
  if (typeof value !== "string" || !/^0x[0-9a-f]+$/i.test(value)) throw new Error("invalid " + name);
  return BigInt(value);
}
function decodeSymbol(hex) {
  const raw = Buffer.from(hex.replace(/^0x/, ""), "hex");
  if (raw.length < 32) throw new Error("malformed symbol response");
  const offset = Number(BigInt("0x" + raw.subarray(0, 32).toString("hex")));
  if (offset === 0 && raw.length === 32) return raw.toString("utf8").replace(/\0+$/, "");
  if (offset + 32 <= raw.length) {
    const length = Number(BigInt("0x" + raw.subarray(offset, offset + 32).toString("hex")));
    if (length <= raw.length - offset - 32) return raw.subarray(offset + 32, offset + 32 + length).toString("utf8");
  }
  return raw.subarray(0, 32).toString("utf8").replace(/\0+$/, "");
}
async function main() {
  if (!DATABASE_URL || !RPC_URL) throw new Error("DATABASE_URL and BNB_MAINNET_RPC_URL are required");
  if (!validAddress(HOLDER)) throw new Error("Set BNB_PAYOUT_INVENTORY_HOLDER_ADDRESS to the actual funded BNB Mainnet holder");
  const endpoint = new URL(RPC_URL);
  if (endpoint.protocol !== "https:") throw new Error("HTTPS BNB Mainnet RPC is required");
  let rpcId = 0;
  async function rpc(method, params) {
    const response = await fetch(endpoint, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
      signal: AbortSignal.timeout(12000)
    });
    if (!response.ok) throw new Error("BNB RPC HTTP " + response.status + " for " + method);
    const payload = await response.json();
    if (payload.error || payload.result === undefined) throw new Error("BNB RPC " + method + " failed");
    return payload.result;
  }
  if ((await rpc("eth_chainId", [])).toLowerCase() !== "0x38") throw new Error("RPC is not BNB Mainnet chain ID 56");
  const block = quantity(await rpc("eth_blockNumber", []), "block number");
  if (block <= 0n) throw new Error("BNB Mainnet head unavailable");
  const blockTag = "0x" + block.toString(16);
  const nativeBalance = quantity(await rpc("eth_getBalance", [HOLDER, blockTag]), "native balance");
  const sql = postgres(DATABASE_URL, { max: 1, connect_timeout: 10 });
  const report = [];
  try {
    for (const asset of ASSETS) {
      let balance = nativeBalance;
      if (asset.mode === "erc20") {
        const code = await rpc("eth_getCode", [asset.address, blockTag]);
        if (typeof code !== "string" || !/^0x[0-9a-f]+$/i.test(code) || code === "0x") throw new Error(asset.symbol + " has no contract bytecode");
        const calls = await Promise.all([
          rpc("eth_call", [{ to: asset.address, data: "0x95d89b41" }, blockTag]),
          rpc("eth_call", [{ to: asset.address, data: "0x313ce567" }, blockTag]),
          rpc("eth_call", [{ to: asset.address, data: "0x70a08231" + HOLDER.slice(2).toLowerCase().padStart(64, "0") }, blockTag])
        ]);
        const symbol = decodeSymbol(calls[0]);
        const decimals = Number(quantity(calls[1], "decimals"));
        if (symbol !== asset.symbol || decimals !== asset.decimals) throw new Error(asset.symbol + " metadata mismatch: " + symbol + "/" + decimals);
        balance = quantity(calls[2], asset.symbol + " balance");
      }
      const inventoryVerified = balance > 0n;
      const params = [asset.symbol, block.toString(), inventoryVerified ? "verified" : "pending",
        inventoryVerified ? new Date() : null, inventoryVerified ? block.toString() : null,
        inventoryVerified ? HOLDER : null, balance.toString(), asset.address, asset.decimals, asset.mode];
      const updated = await sql.unsafe(
        "UPDATE bnb_mainnet_assets SET verification_status='verified',verified_at=now(),verification_block=$2," +
        "inventory_verification_status=$3,inventory_verified_at=$4,inventory_verified_block=$5," +
        "inventory_holder_address=$6,verified_inventory_base_units=$7,updated_at=now() " +
        "WHERE symbol=$1 AND chain_id=56 AND lower(token_address)=lower($8) AND decimals=$9 AND payout_mode=$10 RETURNING symbol",
        params
      );
      if (!updated.length) throw new Error("DB catalogue mismatch for " + asset.symbol);
      report.push({ symbol: asset.symbol, holder: HOLDER, balanceBaseUnits: balance.toString(),
        contractVerified: true, inventoryVerified, block: block.toString() });
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
  process.stdout.write(JSON.stringify({ network: "bnb-smart-chain-mainnet", chainId: 56,
    block: block.toString(), holder: HOLDER, readOnly: true, report }, null, 2) + "\n");
}
main().catch(error => {
  console.error("BNB inventory verification failed:", error?.message || String(error));
  process.exitCode = 1;
});
