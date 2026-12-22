import { describe, expect, it, vi, afterEach } from "vitest";
import { POST } from "@/app/api/support/route";
import { parseContribution } from "@/lib/server/support";

const payment = {
  verification_token: "test-token", type: "Donation", currency: "EUR", amount: "3.05",
  timestamp: "2026-03-31T22:30:00Z", kofi_transaction_id: "transaction",
};

describe("Ko-fi notifications", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("only keeps payment data and identifies retries independently of the message", () => {
    const parsed = parseContribution({ ...payment, email: "private@example.org" }, "test-token");
    expect(parsed).toEqual({ paymentHash: expect.any(Buffer), timestamp: new Date(payment.timestamp), cents: 305 });
    expect(parseContribution({ ...payment, message_id: "retry" }, "test-token")).toEqual(parsed);
  });

  it("rejects malformed or non-euro amounts and ignores sales", () => {
    for (const change of [{ amount: "0" }, { amount: "3.005" }, { currency: "USD" }, { timestamp: "" }, { kofi_transaction_id: "" }]) {
      expect(parseContribution({ ...payment, ...change }, "test-token")).toBe("invalid");
    }
    expect(parseContribution({ ...payment, type: "Shop Order" }, "test-token")).toBe("ignored");
  });

  it("fails closed before storage if the endpoint is disabled or verification fails", async () => {
    const post = () => POST(new Request("https://example.org/api/support", {
      method: "POST", body: new URLSearchParams({ data: JSON.stringify(payment) }),
    }));
    vi.stubEnv("KOFI_VERIFICATION_TOKEN", "");
    expect((await post()).status).toBe(503);
    vi.stubEnv("KOFI_VERIFICATION_TOKEN", "different-token");
    expect((await post()).status).toBe(403);
  });
});
