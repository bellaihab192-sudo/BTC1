import { describe, expect, test } from "bun:test";
import { handleAccountRequest } from "./account-api.js";

describe("account API routing", () => {
  test("does not intercept unrelated paths", async () => {
    const response = await handleAccountRequest(new Request("https://example.invalid/health"));
    expect(response).toBeNull();
  });

  test("requires a database before exposing account operations", async () => {
    if (Bun.env.DATABASE_URL) return;
    const response = await handleAccountRequest(new Request("https://example.invalid/api/account/me"));
    expect(response?.status).toBe(503);
    expect(await response?.json()).toEqual({
      error: "account service unavailable: DATABASE_URL is not configured"
    });
  });
});
