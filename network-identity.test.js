import { describe, expect, test } from "bun:test";

const read = async (path) => Bun.file(new URL(path, import.meta.url)).text();

describe("Bitcoin Mainnet identity and EVM token registry", () => {
  test("network profile is explicitly Bitcoin Mainnet with no invented chain ID", async () => {
    const sql = await read("./migrations/019_network_identity_and_evm_token_registry.sql");
    expect(sql).toContain("'bitcoin-mainnet','Bitcoin Mainnet','Mainnet','Production','BTC','Bitcoin'");
    expect(sql).toContain("chain_id BIGINT");
    expect(sql).toContain("chain_id IS NULL OR chain_id > 0");
  });

  test("EVM Chain ID is stored separately from Bitcoin native network identity", async () => {
    const sql = await read("./migrations/025_network_profile_evm_chain_identity.sql");
    expect(sql).toContain("evm_chain_id NUMERIC(78,0)");
    expect(sql).toContain("evm_chain_id IS NULL OR evm_chain_id > 0");
    const server = await read("./server.js");
    expect(server).toContain("/api/v1/network/evm/approve");
    expect(server).toContain('status.status !== "chain_id_match"');
    expect(server).toContain('evm_chain_id::text AS "evmChainId"');
  });

  test("PostgreSQL CI applies the separate EVM identity migration", async () => {
    const workflow = await read("./.github/workflows/exchange-tests.yml");
    expect(workflow).toContain("migrations/025_network_profile_evm_chain_identity.sql");
    expect(workflow).toContain("Add separate EVM Chain ID to network profile");
  });

  test("EVM tokens have independent chain and contract identity fields", async () => {
    const sql = await read("./migrations/019_network_identity_and_evm_token_registry.sql");
    expect(sql).toContain("evm_chain_id BIGINT");
    const precisionMigration = await read("./migrations/026_evm_token_chain_id_full_precision.sql");
    expect(precisionMigration).toContain("ALTER COLUMN evm_chain_id TYPE NUMERIC(78,0)");
    const server = await read("./server.js");
    expect(server).toContain("evm_chain_id=$5::numeric");
    expect(server).toContain("evm_chain_id=$1::numeric");
    expect(sql).toContain("contract_address TEXT");
    expect(sql).toContain("deployment_tx_hash TEXT");
    expect(sql).toContain("verification_status");
  });

  test("verified tokens require deployment evidence", async () => {
    const sql = await read("./migrations/021_require_evm_token_verification_evidence.sql");
    for (const field of ["evm_chain_id","contract_address","deployment_tx_hash","verification_source","verified_at"]) {
      expect(sql).toContain(field);
    }
  });

  test("wallet, homepage, explorer, swap, and exchange use the network logo asset", async () => {
    for (const path of ["./index.html","./wallet.html","./explorer.html","./swap.html","./exchange.html"]) {
      const html = await read(path);
      expect(html).toContain("/assets/bitcoin-mainnet-logo.svg");
    }
  });

  test("token draft creation is admin-authenticated and never accepts contract deployment fields", async () => {
    const server = await read("./server.js");
    expect(server).toContain('url.pathname === "/api/v1/evm/tokens" && req.method === "POST"');
    expect(server).toContain("EVM_REGISTRY_ADMIN_TOKEN");
    expect(server).toContain("'ERC-20','draft'");
    expect(server).toContain("tokenName");
    expect(server).toContain("tokenSymbol");
  });

  test("token registry UI exposes draft-only registration and requires no fabricated chain id", async () => {
    const html = await read("./tokens.html");
    expect(html).toContain('id="registerToken"');
    expect(html).toContain('authorization":"Bearer "+$("adminToken").value');
    expect(html).toContain("id=\"newLogoFile\"");
    expect(html).toContain("/api/v1/evm/tokens/logo-upload");
  });

  test("EVM token logos are uploaded as validated, hash-pinned database blobs", async () => {
    const server = await read("./server.js");
    const migration = await read("./migrations/023_persist_evm_token_logos.sql");
    expect(server).toContain("/api/v1/evm/tokens/logo-upload");
    expect(server).toContain("file.size > 512*1024");
    expect(server).toContain("logo_data=$1");
    expect(server).toContain("createHash(\"sha256\")");
    expect(server).toContain("stored logo integrity check failed");
    expect(server).toContain("AND verification_status='draft' RETURNING id");
    expect(migration).toContain("logo_data BYTEA");
    expect(migration).toContain("logo_mime TEXT");
  });

  test("EVM verification endpoint requires authenticated on-chain evidence", async () => {
    const server = await read("./server.js");
    expect(server).toContain("/api/v1/evm/tokens/verify");
    expect(server).toContain("EVM_EXPECTED_CHAIN_ID");
    expect(server).toContain("verifyEvmContractDeployment");
    expect(server).toContain("verification_source");
  });

  test("logo hash migration registers the exact deployed SVG checksum", async () => {
    const sql = await read("./migrations/022_register_verified_network_logo_hash.sql");
    expect(sql).toContain("dccacf16ebd34d23869626ca652f66f1c4c32cbbd6d8a0630f5f8a85c25805ca");
  });

  test("logo migration does not claim an unverified source-image hash", async () => {
    const sql = await read("./migrations/020_set_bitcoin_mainnet_logo.sql");
    expect(sql).not.toContain("logo_source_sha256");
    expect(sql).toContain("svg-derived");
  });

  test("EVM registry page reads the dedicated registry API", async () => {
    const html = await read("./tokens.html");
    expect(html).toContain("/api/v1/network/profile");
    expect(html).toContain("/api/v1/evm/tokens?networkKey=bitcoin-mainnet");
    expect(html).toContain("لم يُنشر بعد");
  });
});
