import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-razorpay-signature, x-verify",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getEnvKey(jsonEnvName: string, fallbackEnvName: string): string {
  const raw = Deno.env.get(jsonEnvName);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.default === "string" && parsed.default.length > 0) {
        return parsed.default;
      }
    } catch {
      // fall back below
    }
  }
  return Deno.env.get(fallbackEnvName) ?? "";
}

async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const secretKey = getEnvKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !secretKey) {
      return json({ error: "Server configuration missing" }, 500);
    }

    const adminClient = createClient(supabaseUrl, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const razorpayKeyId = Deno.env.get("RAZORPAY_KEY_ID") ?? "";
    const razorpayKeySecret = Deno.env.get("RAZORPAY_KEY_SECRET") ?? "";
    const razorpayWebhookSecret = Deno.env.get("RAZORPAY_WEBHOOK_SECRET") ?? "";

    // Razorpay signed webhook handling (server-to-server)
    const rzpSig = req.headers.get("x-razorpay-signature");
    const rawBody = await req.text();

    if (rzpSig) {
      if (!razorpayWebhookSecret) {
        return json({ error: "RAZORPAY_WEBHOOK_SECRET not configured" }, 503);
      }
      const expected = await hmacSha256Hex(razorpayWebhookSecret, rawBody);
      if (!timingSafeEqualHex(expected, rzpSig)) {
        return json({ error: "Invalid webhook signature" }, 401);
      }

      const event = JSON.parse(rawBody);
      const eventName = String(event?.event ?? "");
      const entity = event?.payload?.payment?.entity;
      const gatewayPaymentId = entity?.id ? String(entity.id) : "";
      const gatewayOrderId = entity?.order_id ? String(entity.order_id) : "";

      if (gatewayPaymentId && gatewayOrderId) {
        // Idempotent duplicate check
        const { data: existingPaid } = await adminClient
          .from("payments")
          .select("id, payment_status")
          .eq("gateway_payment_id", gatewayPaymentId)
          .maybeSingle();

        if (existingPaid?.payment_status === "Paid" && eventName === "payment.captured") {
          return json({ ok: true, duplicate: true });
        }

        const { data: payRow } = await adminClient
          .from("payments")
          .select("*")
          .eq("gateway_order_id", gatewayOrderId)
          .order("id", { ascending: false })
          .limit(1)
          .maybeSingle();

        if (payRow) {
          let nextStatus = "Pending";
          if (eventName === "payment.captured") nextStatus = "Paid";
          else if (eventName === "payment.failed") nextStatus = "Failed";
          else if (eventName.startsWith("refund.")) nextStatus = "Refunded";

          await adminClient
            .from("payments")
            .update({
              gateway_payment_id: gatewayPaymentId,
              payment_status: nextStatus,
              provider: "razorpay",
              verified_at: new Date().toISOString(),
              notes: `Webhook event: ${eventName}`,
              raw_metadata: { event: eventName, method: entity?.method ?? null },
            })
            .eq("id", payRow.id);

          await adminClient
            .from("orders")
            .update({ payment_status: nextStatus })
            .eq("id", payRow.order_id);
        }
      }
      return json({ ok: true, event: eventName });
    }

    const body = rawBody ? JSON.parse(rawBody) : {};
    const action = String(body?.action ?? "");

    if (action === "status") {
      return json({
        razorpay_configured: Boolean(razorpayKeyId && razorpayKeySecret),
        razorpay_webhook_configured: Boolean(razorpayWebhookSecret),
        phonepe_configured: Boolean(
          Deno.env.get("PHONEPE_MERCHANT_ID") && Deno.env.get("PHONEPE_SALT_KEY")
        ),
      });
    }

    if (action === "create-order") {
      if (!razorpayKeyId || !razorpayKeySecret) {
        return json(
          {
            error: "Payment gateway is not configured yet. Please pay via UPI or Pay at Counter.",
            code: "gateway_not_configured",
          },
          503
        );
      }

      const orderCode = String(body?.order_code ?? "").trim();
      if (!orderCode) return json({ error: "order_code is required" }, 400);

      const { data: ord } = await adminClient
        .from("orders")
        .select("*")
        .eq("order_code", orderCode)
        .single();
      if (!ord) return json({ error: "Order not found" }, 404);

      const amountPaise = Math.round(Number(ord.total_amount) * 100);
      const basicAuth = btoa(`${razorpayKeyId}:${razorpayKeySecret}`);
      const rzpRes = await fetch("https://api.razorpay.com/v1/orders", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Basic ${basicAuth}`,
        },
        body: JSON.stringify({
          amount: amountPaise,
          currency: "INR",
          receipt: ord.order_code,
          notes: { order_id: String(ord.id), order_code: ord.order_code },
        }),
      });
      const rzpOrder = await rzpRes.json();
      if (!rzpRes.ok) {
        return json({ error: rzpOrder?.error?.description ?? "Gateway order creation failed" }, 502);
      }

      await adminClient
        .from("payments")
        .update({
          gateway_order_id: rzpOrder.id,
          provider: "razorpay",
          payment_method: "GATEWAY",
          notes: "Razorpay order created; awaiting signature verification.",
        })
        .eq("order_id", ord.id)
        .eq("payment_status", "Pending");

      return json({
        ok: true,
        provider: "razorpay",
        key_id: razorpayKeyId, // Public Key ID only — secret NEVER leaves server
        gateway_order_id: rzpOrder.id,
        amount: amountPaise,
        currency: "INR",
        order_code: ord.order_code,
      });
    }

    if (action === "verify-payment") {
      if (!razorpayKeySecret) {
        return json({ error: "Payment gateway secret not configured" }, 503);
      }
      const orderId = String(body?.razorpay_order_id ?? "").trim();
      const paymentId = String(body?.razorpay_payment_id ?? "").trim();
      const signature = String(body?.razorpay_signature ?? "").trim();
      if (!orderId || !paymentId || !signature) {
        return json({ error: "Missing Razorpay verification fields" }, 400);
      }

      const expected = await hmacSha256Hex(razorpayKeySecret, `${orderId}|${paymentId}`);
      if (!timingSafeEqualHex(expected, signature)) {
        return json({ error: "Invalid payment signature" }, 400);
      }

      // Duplicate transaction protection
      const { data: dup } = await adminClient
        .from("payments")
        .select("id, order_id")
        .eq("gateway_payment_id", paymentId)
        .maybeSingle();
      if (dup) {
        return json({ ok: true, duplicate: true, order_id: dup.order_id });
      }

      const { data: payRow } = await adminClient
        .from("payments")
        .select("*")
        .eq("gateway_order_id", orderId)
        .single();
      if (!payRow) return json({ error: "Matching payment order not found" }, 404);

      await adminClient
        .from("payments")
        .update({
          gateway_payment_id: paymentId,
          gateway_signature: signature,
          transaction_id: paymentId,
          payment_status: "Paid",
          provider: "razorpay",
          verified_at: new Date().toISOString(),
          notes: "Verified via Razorpay HMAC-SHA256 signature.",
        })
        .eq("id", payRow.id);

      await adminClient
        .from("orders")
        .update({ payment_status: "Paid" })
        .eq("id", payRow.order_id);

      return json({ ok: true, payment_status: "Paid", transaction_id: paymentId });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (err) {
    console.error("payment-gateway error:", err);
    return json({ error: err instanceof Error ? err.message : "Internal server error" }, 500);
  }
});
