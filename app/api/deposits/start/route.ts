import { NextResponse } from "next/server";
import { db } from "@/lib/supabase";
import { getCountry } from "@/lib/countries";
import { alphapaySessionUrl, httpsCheckoutUrl } from "@/lib/alphapay-url";
import { adapterFor, alphapayHostedUrl, paymultiReady, shinobipayReady, veloraReady } from "@/lib/gateways";
import type { Gateway } from "@/lib/countries";
import { paymentReference } from "@/lib/codes";
import { isFrozen, FROZEN_MESSAGE } from "@/lib/schema";

/** How long one MoMo prompt is given before the player may send another. */
const RECENT_WINDOW_MS = 90_000;

/**
 * Start a deposit on the player's country gateway.
 *
 * A pending payment row is written before the gateway is called, so the
 * reference exists no matter how the player leaves the flow. Reconciliation and
 * webhooks both key off that row.
 */
export async function POST(req: Request) {
  const supabase = db();
  if (!supabase) return NextResponse.json({ error: "Service unavailable" }, { status: 503 });

  let body: { userId?: string; amount?: number; phone?: string; network?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 });
  }

  const amount = Number(body.amount);
  if (!body.userId) return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  if (!Number.isFinite(amount) || amount <= 0) {
    return NextResponse.json({ error: "Enter an amount" }, { status: 400 });
  }

  const { data: user } = await supabase
    .from("users")
    .select("id, name, phone, email, country_code, currency, first_deposit_at, referred_by")
    .eq("id", body.userId)
    .maybeSingle();

  if (!user) return NextResponse.json({ error: "Sign in first" }, { status: 401 });
  if (await isFrozen(user.id)) {
    return NextResponse.json({ error: FROZEN_MESSAGE, frozen: true }, { status: 403 });
  }

  const country = getCountry(user.country_code);
  // A rail with no live key on this deployment is skipped instead of failing:
  // Velora falls back to PayMulti, PayMulti to ShinobiPay, ShinobiPay to OpusTack.
  let gateway: Gateway | null = country.gateway;
  if (gateway === "velora" && !veloraReady()) gateway = "paymulti";
  if (gateway === "paymulti" && !paymultiReady()) gateway = "shinobipay";
  if (gateway === "shinobipay" && !shinobipayReady()) gateway = "opustack";
  const adapter = gateway ? adapterFor(gateway) : undefined;
  if (!adapter) {
    return NextResponse.json(
      { error: "Online deposits are not available in your country yet." },
      { status: 503 },
    );
  }

  let partnerMinimum = 0;
  if (user.referred_by) {
    const { data: referrer } = await supabase
      .from("sub_admins")
      .select("min_deposit")
      .eq("id", user.referred_by)
      .maybeSingle();
    const set = Number(referrer?.min_deposit);
    if (Number.isFinite(set) && set > 0) partnerMinimum = set;
  }

  // A partner's deposit adjustment is the minimum for their players, first
  // deposit included, never below the country's normal minimum.
  const floor = partnerMinimum > 0
    ? Math.max(country.minDeposit, partnerMinimum)
    : user.first_deposit_at
      ? country.minDeposit
      : country.minFirstDeposit;
  if (amount < floor) {
    return NextResponse.json(
      { error: `Minimum deposit is ${country.currencySymbol}${floor}` },
      { status: 400 },
    );
  }

  // Players were tapping Deposit again every few seconds while the first MoMo
  // prompt was still on their phone. Each tap sent a new prompt and the
  // network dropped the earlier one, so most attempts ended "failed". While a
  // recent attempt is still waiting, hand that one back instead of a new one.
  const recentCutoff = new Date(Date.now() - RECENT_WINDOW_MS).toISOString();
  const { data: recent } = await supabase
    .from("payments")
    .select("reference, amount, provider, metadata, created_at")
    .eq("user_id", user.id)
    .eq("status", "pending")
    .eq("metadata->>type", "deposit")
    .gte("created_at", recentCutoff)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  // These finish on the rail's own page; there is no handset prompt to wait on.
  const hosted =
    adapter.id === "opustack" || adapter.id === "paypulse" || adapter.id === "potpay" || adapter.id === "velora";
  if (recent && recent.provider === adapter.id) {
    const recentMeta = (recent.metadata ?? {}) as Record<string, unknown>;
    const outcome = await adapter.status(recent.reference, recentMeta);
    if (outcome.status === "pending") {
      // Still waiting on the SMS code: there is no prompt on the phone yet, so
      // the player goes back to the page where the code is typed in.
      const awaitingCode = recentMeta.otp_required === true && recentMeta.otp_verified !== true;
      const checkout =
        hosted
          ? httpsCheckoutUrl(recentMeta.checkout_url)
          : awaitingCode
            ? alphapayHostedUrl(recent.reference, recentMeta) || null
            : alphapaySessionUrl(recentMeta.checkout_url);
      // A Velora start that timed out has an unknown outcome. Until the
      // window passes, it is verified rather than replaced by a new payment.
      if (hosted && !checkout && recentMeta.velora_uncertain === true) {
        return NextResponse.json(
          { error: "Your last deposit is still being checked. Wait a minute, then try again.", reference: recent.reference },
          { status: 409 },
        );
      }
      // A hosted row with no https page cannot be reused. Start a new one.
      if (!hosted || checkout) {
        const waitSeconds = Math.max(
          5,
          Math.ceil((Date.parse(recent.created_at) + RECENT_WINDOW_MS - Date.now()) / 1000),
        );
        return NextResponse.json({
          reference: recent.reference,
          provider: adapter.id,
          redirectUrl: checkout,
          awaitingPrompt: hosted ? false : !awaitingCode,
          awaitingOtp: hosted ? false : awaitingCode,
          reused: true,
          amount: Number(recent.amount),
          waitSeconds,
        });
      }
    }
  }

  const reference = paymentReference();
  const origin = new URL(req.url).origin;

  const { error: insertErr } = await supabase.from("payments").insert({
    reference,
    user_id: user.id,
    amount,
    currency: user.currency,
    provider: adapter.id,
    status: "pending",
    metadata: { type: "deposit", gateway: adapter.id },
  });

  if (insertErr) {
    console.error("[deposit] could not record payment", insertErr);
    return NextResponse.json({ error: "Could not start your deposit" }, { status: 500 });
  }

  const result = await adapter.start({
    reference,
    amount,
    currency: user.currency,
    phone: body.phone?.replace(/\D/g, "") || user.phone,
    email: user.email ?? "",
    name: user.name,
    redirectUrl: `${origin}/deposit?ref=${reference}`,
    network: typeof body.network === "string" ? body.network.slice(0, 40) : undefined,
  });

  if (!result.ok) {
    if (result.keepPending) {
      // Unknown outcome (a timeout, a duplicate reference). The row stays
      // pending under this same reference so the reconciler verifies it; no
      // new payment is started automatically.
      await supabase
        .from("payments")
        .update({ metadata: { type: "deposit", gateway: adapter.id, ...(result.metadata ?? {}) } })
        .eq("reference", reference);
    } else {
      await supabase.from("payments").update({ status: "failed" }).eq("reference", reference);
    }
    const code = result.httpStatus && result.httpStatus >= 400 && result.httpStatus < 600 ? result.httpStatus : 502;
    // 401/403 are about our merchant key or domain, not the player's request.
    const status = code === 401 || code === 403 ? 502 : code;
    return NextResponse.json({ error: result.error ?? "Could not start your deposit", reference }, { status });
  }

  // The rail's own charge id is the authoritative way to ask after this
  // payment later, so it goes on the row the moment we have it.
  if (result.metadata) {
    await supabase
      .from("payments")
      .update({ metadata: { type: "deposit", gateway: adapter.id, ...result.metadata } })
      .eq("reference", reference);
  }

  return NextResponse.json({
    reference,
    provider: adapter.id,
    redirectUrl: result.redirectUrl ?? null,
    awaitingPrompt: result.awaitingPrompt ?? false,
    awaitingOtp: result.awaitingOtp ?? false,
  });
}
