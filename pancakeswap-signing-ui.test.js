import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const exchange = readFileSync(new URL("./exchange.html", import.meta.url), "utf8");

describe("PancakeSwap wallet signing UI", () => {
  test("visually distinguishes enabled execution from disabled controls", () => {
    expect(exchange).toContain(".tradebtn:not(:disabled)");
    expect(exchange).toContain("cursor:pointer");
  });

  test("shows an explicit wallet-signing action after a fresh quote", () => {
    expect(exchange).toContain('executeButton.textContent = "طلب توقيع التبديل في محفظة BNB"');
    expect(exchange).toContain('executeButton.textContent = "جارٍ فتح طلب التوقيع في المحفظة…"');
    expect(exchange).toContain('provider.request({ method: "eth_sendTransaction"');
  });

  test("reports wallet rejection and pending approval without claiming execution", () => {
    expect(exchange).toContain("error?.code === 4001");
    expect(exchange).toContain("error?.code === -32002");
    expect(exchange).toContain("لم نعلن نجاح أي معاملة.");
  });

  test("expires the quote and requires a new quote before another signing attempt", () => {
    expect(exchange).toContain("Date.now() - prepared.at <= 30000");
    expect(exchange).toContain('executeButton.textContent = quoteFresh ?');
    expect(exchange).toContain('"اطلب عرض سعر جديداً أولاً"');
  });
});
