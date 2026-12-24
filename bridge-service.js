import postgres from "postgres";

const DATABASE_URL = Bun.env.DATABASE_URL || "";
let sql;

function db() {
  if (!DATABASE_URL) {
    const error = new Error("bridge database unavailable");
    error.status = 503;
    throw error;
  }
  if (!sql) sql = postgres(DATABASE_URL, { max: 5, idle_timeout: 20, connect_timeout: 10 });
  return sql;
}

function boundedLimit(value) {
  const parsed = Number(value ?? 50);
  if (!Number.isSafeInteger(parsed) || parsed < 1) return 50;
  return Math.min(parsed, 100);
}

// Read-only catalogue. Disabled routes remain visible; this never enables one.
export async function listBridgeRoutes({ sourceNetworkId = null, destinationNetworkId = null } = {}) {
  const client = db();
  return client`
    SELECT r.id,
      r.source_network_id AS "sourceNetworkId",
      sn.display_name AS "sourceNetwork",
      r.source_asset_id AS "sourceAssetId",
      sa.symbol AS "sourceAsset",
      sa.decimals AS "sourceDecimals",
      r.destination_network_id AS "destinationNetworkId",
      dn.display_name AS "destinationNetwork",
      r.destination_asset_id AS "destinationAssetId",
      da.symbol AS "destinationAsset",
      da.decimals AS "destinationDecimals",
      r.destination_contract_address AS "destinationContractAddress",
      r.conversion_mode AS "conversionMode",
      r.status,
      r.min_source_base_units::text AS "minSourceBaseUnits",
      r.max_source_base_units::text AS "maxSourceBaseUnits",
      (r.status = 'enabled' AND sn.bridge_enabled = TRUE AND dn.bridge_enabled = TRUE) AS "availableForQuote"
    FROM bridge_transfer_routes r
    JOIN exchange_networks sn ON sn.id = r.source_network_id
    JOIN exchange_networks dn ON dn.id = r.destination_network_id
    JOIN exchange_assets sa ON sa.id = r.source_asset_id
    JOIN exchange_assets da ON da.id = r.destination_asset_id
    WHERE (${sourceNetworkId}::text IS NULL OR r.source_network_id = ${sourceNetworkId})
      AND (${destinationNetworkId}::text IS NULL OR r.destination_network_id = ${destinationNetworkId})
    ORDER BY sn.display_name, sa.symbol, dn.display_name, da.symbol
  `;
}

export async function listUserBridgeTransfers(userId, limit = 50) {
  if (typeof userId !== "string" || !/^[0-9a-f-]{36}$/i.test(userId)) {
    const error = new Error("authenticated user required");
    error.status = 401;
    throw error;
  }
  const client = db();
  return client`
    SELECT t.id,
      t.asset_id AS "sourceAssetId",
      sa.symbol AS "sourceAsset",
      t.source_network_id AS "sourceNetworkId",
      sn.display_name AS "sourceNetwork",
      t.destination_asset_id AS "destinationAssetId",
      da.symbol AS "destinationAsset",
      t.destination_network_id AS "destinationNetworkId",
      dn.display_name AS "destinationNetwork",
      t.destination_recipient AS "destinationRecipient",
      t.destination_contract_address AS "destinationContractAddress",
      t.amount_base_units::text AS "sourceAmountBaseUnits",
      t.destination_amount_base_units::text AS "destinationAmountBaseUnits",
      t.fee_base_units::text AS "sourceFeeBaseUnits",
      t.status,
      t.source_txid AS "sourceTxid",
      t.destination_txid AS "destinationTxid",
      t.manual_approval_required AS "manualApprovalRequired",
      (t.manual_approved_by IS NOT NULL AND t.manual_approved_at IS NOT NULL
        AND t.manual_approval_digest ~ '^[0-9a-f]{64}$') AS "manuallyApproved",
      t.created_at AS "createdAt",
      t.updated_at AS "updatedAt"
    FROM bridge_transfers t
    JOIN exchange_assets sa ON sa.id = t.asset_id
    JOIN exchange_networks sn ON sn.id = t.source_network_id
    JOIN exchange_networks dn ON dn.id = t.destination_network_id
    LEFT JOIN exchange_assets da ON da.id = t.destination_asset_id
    WHERE t.user_id = ${userId}
    ORDER BY t.created_at DESC
    LIMIT ${boundedLimit(limit)}
  `;
}
