import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const migration034 = readFileSync(new URL("./migrations/034_bitcoin_mainnet_unified_official_reserve.sql", import.meta.url), "utf8");
const migration041 = readFileSync(new URL("./migrations/041_v31_internal_reserve_authority.sql", import.meta.url), "utf8");

describe("unified reserve reconciliation view migrations", () => {
  test("creates the reconciliation view only when it does not already exist", () => {
    expect(migration034).toContain("to_regclass('public.bitcoin_mainnet_unified_reserve_reconciliation') IS NULL");
    expect(migration034).toContain("EXECUTE $reserve_view_sql$");
    expect(migration034).toContain("CREATE VIEW bitcoin_mainnet_unified_reserve_reconciliation AS");
    expect(migration034).not.toContain("CREATE OR REPLACE VIEW bitcoin_mainnet_unified_reserve_reconciliation");
  });

  test("V31 policy alignment does not replace the existing view on service restart", () => {
    expect(migration041).not.toContain("CREATE OR REPLACE VIEW bitcoin_mainnet_unified_reserve_reconciliation");
    expect(migration041).not.toContain("CREATE VIEW bitcoin_mainnet_unified_reserve_reconciliation");
    expect(migration041).toContain("single_non_additive");
    expect(migration041).toContain("external_reserve_address_id = NULL");
  });
});
