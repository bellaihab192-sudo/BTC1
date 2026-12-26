export const WITHDRAWAL_NETWORK = "bitcoin-mainnet";
export const WITHDRAWAL_ASSET = "bitcoin-mainnet";

export function readWorkerPolicy(env = {}) {
  const signingEnabled = env.WITHDRAWAL_SIGNING_ENABLED === "true";
  const broadcastEnabled = env.WITHDRAWAL_BROADCAST_ENABLED === "true";
  return Object.freeze({
    network: WITHDRAWAL_NETWORK,
    asset: WITHDRAWAL_ASSET,
    workerEnabled: env.WITHDRAWAL_WORKER_ENABLED === "true",
    signingEnabled,
    broadcastEnabled,
    safeMode: !signingEnabled && !broadcastEnabled,
    // This release has no custody signer or audited broadcaster adapter.
    canSign: false,
    canBroadcast: false
  });
}

export function isSafeMainnetNetworkConfiguration(row) {
  return Boolean(row &&
    row.id === WITHDRAWAL_NETWORK &&
    row.family === "bitcoin" &&
    row.chain_id === "mainnet" &&
    row.native_asset_id === WITHDRAWAL_ASSET &&
    Number(row.confirmations_required) >= 6 &&
    row.withdrawal_enabled === false &&
    row.bridge_enabled === false);
}

export function isMainnetApprovedWithdrawal(row) {
  return Boolean(row &&
    row.network_id === WITHDRAWAL_NETWORK &&
    row.asset_id === WITHDRAWAL_ASSET &&
    row.status === "approved");
}

export function assertSafePolicy(policy) {
  if (policy.network !== WITHDRAWAL_NETWORK || policy.asset !== WITHDRAWAL_ASSET) {
    throw new Error("withdrawal worker is restricted to Bitcoin Mainnet");
  }
  if (policy.signingEnabled || policy.broadcastEnabled) {
    throw new Error("signing and broadcast are unavailable: no audited custody adapter is installed");
  }
  return true;
}
