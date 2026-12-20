export function isSameOriginBroadcastRequest(req, requestUrl) {
  const origin = req.headers.get("origin") || "";
  const fetchSite = req.headers.get("sec-fetch-site") || "";
  return origin === requestUrl.origin && (!fetchSite || fetchSite === "same-origin");
}

// Broadcasting is opt-in and remains disabled unless the operator explicitly
// sets BTC_MAINNET_BROADCAST_ENABLED=true after all safety gates pass.
export function isBitcoinMainnetBroadcastEnabled(env = {}) {
  return env.BTC_MAINNET_BROADCAST_ENABLED === "true";
}
