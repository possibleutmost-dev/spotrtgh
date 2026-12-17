import { NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import { db } from "@/lib/supabase";
import { adapterFor, settledAmount } from "@/lib/gateways";
import { applyDepositCredit } from "@/lib/money";

export const dynamic = "force-dynamic";

/** A browser that lands here goes to /deposit, which does the polling. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const ref = (url.searchParams.get("ref") ?? url.searchParams.get("reference") ?? "").trim();
  const target = new URL("/deposit", url.origin);
  if (/^[A-Za-z0-9_-]{1,64}$/.test(ref)) target.searchParams.set("ref", ref);
  return NextResponse.redirect(target, 303);
}

/**
 * X-AlphaPay-Signature is the hex HMAC-SHA256 of the exact raw body, keyed
 * with the merchant secret. Compared in constant time.
 */
function signatureMatches(raw: Buffer, header: string | null): boolean {
  const secret = process.env.VELORA_SECRET_KEY;
  if (!secret || !header) return false;
  const given = Buffer.from(header.trim().replace(/^sha256=/i, "").toLowerCase());
  const expected = Buffer.from(createHmac("sha256", secret).update(raw).digest("hex"));
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * payment.succeeded from Velora.
 *
 * The signature only proves Velora sent it. The credit still comes from
 * Velora's authenticated verify endpoint for our saved reference, checked for
 * status, exact amount and GHS, and applyDepositCredit claims the row so a
 * repeated callback can never credit twice.
 */
export async function POST(req: Request) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ ok: false }, { status: 503 });

  const raw = Buffer.from(await req.arrayBuffer());
  if (!signatureMatches(raw, req.headers.get("x-alphapay-signature"))) {
    console.warn(`[velora] ${new Date().toISOString()} callback rejected: bad signature`);
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  let event = "";
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as Record<string, unknown> | null;
    if (parsed && typeof parsed === "object") {
      event = String(parsed.event ?? "");
      if (parsed.data && typeof parsed.data === "object") data = parsed.data as Record<string, unknown>;
    }
  } catch {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const reference = typeof data.reference === "string" ? data.reference.trim() : "";
  console.info(`[velora] ${new Date().toISOString()} callback event=${event} ref=${reference}`);
  if (event !== "payment.succeeded" || !/^[A-Za-z0-9_-]{1,64}$/.test(reference)) {
    return NextResponse.json({ ok: true, ignored: true });
  }

  // Only our own saved orders are verified.
  const { data: payment } = await supabase
    .from("payments")
    .select("reference, user_id, amount, currency, provider, status, metadata")
    .eq("reference", reference)
    .eq("provider", "velora")
    .maybeSingle();

  if (!payment) return NextResponse.json({ ok: true, ignored: true });
  if (payment.status === "confirmed" || payment.status === "resolved") return NextResponse.json({ ok: true });
  if (payment.status !== "pending" && payment.status !== "failed") {
    return NextResponse.json({ ok: true, ignored: true });
  }

  const meta = (payment.metadata ?? {}) as Record<string, unknown>;
  // Rows from before velora_amount was saved are checked against the row's own amount.
  if (meta.velora_amount === undefined) meta.velora_amount = Number(payment.amount).toFixed(2);

  const outcome = await adapterFor("velora")!.status(reference, meta);
  if (outcome.status !== "confirmed") {
    // Not confirmed yet. A 5xx asks Velora to deliver this again; the
    // reconciler also keeps checking the pending row either way.
    return NextResponse.json({ ok: false, pending: true }, { status: 503 });
  }

  await applyDepositCredit({
    userId: payment.user_id,
    amount: settledAmount(outcome, Number(payment.amount), payment.currency),
    currency: payment.currency,
    reference,
    provider: payment.provider,
  });

  return NextResponse.json({ ok: true });
}
