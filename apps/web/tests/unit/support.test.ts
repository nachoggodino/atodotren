import { describe, expect, it, vi, afterEach } from "vitest";
import { GET, POST } from "@/app/api/support/route";
import * as support from "@/lib/server/support";

const payment = {
  verification_token: "test-token", type: "Donation", currency: "EUR", amount: "3.05",
  timestamp: "2026-03-31T22:30:00Z", kofi_transaction_id: "transaction",
};

describe("Ko-fi notifications", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([[2999, 2999], [3000, 3000], [25000, 3000]])("caps public progress for %i cents", async (amount, expected) => {
    vi.stubEnv("KOFI_DATABASE_URL", "mock");
    vi.spyOn(support, "monthlyCents").mockResolvedValue(amount);
    expect(await (await GET()).json()).toEqual({ cents: expected });
  });

  it("only keeps payment data and identifies retries independently of the message", () => {
    const parsed = support.parseContribution({ ...payment, email: "private@example.org" }, "test-token");
    expect(parsed).toEqual({ paymentHash: expect.any(Buffer), timestamp: new Date(payment.timestamp), cents: 305 });
    expect(support.parseContribution({ ...payment, message_id: "retry" }, "test-token")).toEqual(parsed);
  });

  it("rejects malformed or non-euro amounts and ignores sales", () => {
    for (const change of [{ amount: "0" }, { amount: "3.005" }, { currency: "USD" }, { timestamp: "" }, { kofi_transaction_id: "" }]) {
      expect(support.parseContribution({ ...payment, ...change }, "test-token")).toBe("invalid");
    }
    expect(support.parseContribution({ ...payment, type: "Shop Order" }, "test-token")).toBe("ignored");
  });

  it("acknowledges the Ko-fi test transaction only after verification, without storage", async () => {
    const sample = {
      ...payment, currency: "USD", amount: "3.00", timestamp: "2026-12-22T07:34:08Z",
      kofi_transaction_id: "00000000-1111-2222-3333-444444444444",
    };
    vi.stubEnv("KOFI_VERIFICATION_TOKEN", payment.verification_token);
    vi.stubEnv("KOFI_DATABASE_URL", "");
    const post = (data: typeof sample) => POST(new Request("https://example.org/api/support", {
      method: "POST", body: new URLSearchParams({ data: JSON.stringify(data) }),
    }));
    expect((await post(sample)).status).toBe(200);
    expect((await post({ ...sample, currency: "EUR" })).status).toBe(200);
    expect((await post({ ...sample, verification_token: "wrong" })).status).toBe(403);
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
