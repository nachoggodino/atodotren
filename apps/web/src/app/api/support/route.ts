import { monthlyGoalCents } from "@/lib/domain/support-goal";
import { monthlyCents, parseContribution, recordContribution } from "@/lib/server/support";

export const dynamic = "force-dynamic";

export async function GET() {
  if (!process.env.KOFI_DATABASE_URL) return Response.json({ cents: null });
  try {
    return Response.json({ cents: Math.min(await monthlyCents(), monthlyGoalCents) }, {
      headers: { "Cache-Control": "public, max-age=0, s-maxage=60" },
    });
  } catch {
    return new Response(null, { status: 503 });
  }
}

export async function POST(request: Request) {
  const token = process.env.KOFI_VERIFICATION_TOKEN;
  if (!token) return new Response(null, { status: 503 });
  if (request.headers.get("content-type")?.split(";")[0]?.trim() !== "application/x-www-form-urlencoded") {
    return new Response(null, { status: 415 });
  }
  const limit = 65536;
  if (Number(request.headers.get("content-length")) > limit) return new Response(null, { status: 413 });
  let data;
  try {
    const body = await request.text();
    if (body.length > limit) return new Response(null, { status: 413 });
    data = JSON.parse(new URLSearchParams(body).get("data") ?? "");
    if (!data || typeof data !== "object") return new Response(null, { status: 400 });
  } catch {
    return new Response(null, { status: 400 });
  }
  const payment = parseContribution(data, token);
  if (payment === "unauthorized") return new Response(null, { status: 403 });
  if (payment === "invalid") return new Response(null, { status: 400 });
  if (payment !== "ignored") {
    try {
      await recordContribution(payment);
    } catch {
      return new Response(null, { status: 503 });
    }
  }
  return new Response("OK");
}
