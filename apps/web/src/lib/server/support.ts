import "server-only";
import { createHash, timingSafeEqual } from "node:crypto";
import { Pool } from "pg";

// Ko-fi's sample notification uses this placeholder even when the profile accepts EUR.
const KOFI_TEST_TRANSACTION_ID = "00000000-1111-2222-3333-444444444444";

let pool: Pool | undefined;

function database() {
  const connectionString = process.env.KOFI_DATABASE_URL;
  if (!connectionString) throw new Error("Missing support connection");
  pool ??= new Pool({
    connectionString, max: 1, ssl: { rejectUnauthorized: true },
    statement_timeout: 5000, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000,
    application_name: "atodotren-support",
  });
  return pool;
}

export async function monthlyCents() {
  const result = await database().query("SELECT cents FROM support.current_total");
  return Number(result.rows[0].cents);
}

function hash(value: string) {
  return createHash("sha256").update(value).digest();
}

export function parseContribution(data: Record<string, unknown>, token: string) {
  if (!token || typeof data.verification_token !== "string" ||
      !timingSafeEqual(hash(data.verification_token), hash(token))) return "unauthorized";
  if (data.type !== "Donation" && data.type !== "Subscription") return "ignored";
  const { amount, timestamp, kofi_transaction_id: id } = data;
  if (id === KOFI_TEST_TRANSACTION_ID) return "ignored";
  if (data.currency !== "EUR" || typeof id !== "string" || !id.trim() ||
      typeof amount !== "string" || !/^\d{1,7}(\.\d{1,2})?$/.test(amount) ||
      typeof timestamp !== "string" || !/(Z|[+-]\d\d:\d\d)$/.test(timestamp) ||
      !Number.isFinite(Date.parse(timestamp))) return "invalid";
  const cents = Math.round(Number(amount) * 100);
  if (cents <= 0) return "invalid";
  return { paymentHash: hash(id), timestamp: new Date(timestamp), cents };
}

export async function recordContribution(payment: { paymentHash: Buffer; timestamp: Date; cents: number }) {
  await database().query(
    `INSERT INTO support.contributions (payment_hash, month_start, cents)
     VALUES ($1, date_trunc('month', $2::timestamptz AT TIME ZONE 'Europe/Madrid')::date, $3)
     ON CONFLICT DO NOTHING`,
    [payment.paymentHash, payment.timestamp, payment.cents],
  );
}
