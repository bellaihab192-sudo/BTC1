export function isSameOriginBroadcastRequest(req, requestUrl) {
  const origin = req.headers.get("origin") || "";
  const fetchSite = req.headers.get("sec-fetch-site") || "";
  return origin === requestUrl.origin && (!fetchSite || fetchSite === "same-origin");
}
