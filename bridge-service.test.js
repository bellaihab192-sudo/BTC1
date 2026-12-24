import { describe, expect, test } from "bun:test";
import { listBridgeRoutes, listUserBridgeTransfers } from "./bridge-service.js";

describe("manual multichain bridge read API", () => {
  test("fails closed when the persistent database is unavailable", async () => {
    if (Bun.env.DATABASE_URL) return;
    await expect(listBridgeRoutes()).rejects.toMatchObject({ status: 503 });
    await expect(listUserBridgeTransfers("00000000-0000-4000-8000-000000000001")).rejects.toMatchObject({ status: 503 });
  });

  test("requires an authenticated UUID before querying transfer history", async () => {
    await expect(listUserBridgeTransfers("")).rejects.toMatchObject({ status: 401 });
  });
});
