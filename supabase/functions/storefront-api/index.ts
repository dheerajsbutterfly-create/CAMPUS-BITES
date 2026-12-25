import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Generous limits designed for college Wi-Fi (many students sharing one public IP):
// - Per browser/device: max 5 order requests per 2 minutes (blocks single-device spam)
// - Per shared IP:      max 120 order requests per minute (blocks bot floods without hurting campus Wi-Fi)
const DEVICE_RATE_LIMIT = 5;
const DEVICE_WINDOW_SECONDS = 120;
const IP_RATE_LIMIT = 120;
const IP_WINDOW_SECONDS = 60;

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json", ...extraHeaders },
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
      // fallback below
    }
  }
  return Deno.env.get(fallbackEnvName) ?? "";
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function getClientIp(req: Request): string {
  const xff = req.headers.get("x-forwarded-for") ?? "";
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  return req.headers.get("cf-connecting-ip")?.trim() || req.headers.get("x-real-ip")?.trim() || "unknown";
}

// Combo rule: any two ₹30 items cost ₹50 (mixing allowed). A single one costs ₹30.
function computeComboPricing(orderItems: Array<{ unit_price: number; quantity: number; line_total: number }>) {
  let subtotal = 0;
  let qty30 = 0;
  for (const item of orderItems) {
    subtotal += Number(item.line_total);
    if (Math.abs(Number(item.unit_price) - 30) < 0.001) {
      qty30 += Number(item.quantity);
    }
  }
  const comboPairs = Math.floor(qty30 / 2);
  const discountAmount = comboPairs * 10;
  const total = Math.max(0, subtotal - discountAmount);
  return { subtotal, comboPairs, discountAmount, total };
}

function serializeOrder(orderRow: Record<string, unknown>) {
  const subtotal = Number(orderRow.subtotal ?? orderRow.total ?? 0);
  const discountAmount = Number(orderRow.discount_amount ?? 0);
  const total = Number(orderRow.total ?? orderRow.total_amount ?? 0);
  return {
    id: orderRow.id,
    order_no: orderRow.order_no,
    customer_name: String(orderRow.customer_name || "Guest"),
    payment_method: String(orderRow.payment_method || "PAY_AT_COUNTER"),
    items: orderRow.items,
    subtotal,
    discount_amount: discountAmount,
    combo_pairs: discountAmount > 0 ? Math.floor(discountAmount / 10) : 0,
    total,
    status: orderRow.status,
    created_at: orderRow.created_at,
  };
}

function sanitizeCustomerName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\x00-\x1F\x7F]/g, "").replace(/\s+/g, " ").trim().slice(0, 60);
}

async function checkRateLimit(
  adminClient: ReturnType<typeof createClient>,
  bucketKey: string,
  limit: number,
  windowSeconds: number
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const since = new Date(Date.now() - windowSeconds * 1000).toISOString();
  const { count, error } = await adminClient
    .from("order_rate_limits")
    .select("id", { count: "exact", head: true })
    .eq("bucket_key", bucketKey)
    .gte("created_at", since);

  if (error) {
    console.warn("Rate limit check error:", error.message);
    // Avoid taking down ordering if the rate-limit table is transiently unavailable.
    return { allowed: true, retryAfterSeconds: 0 };
  }

  if ((count ?? 0) >= limit) {
    return { allowed: false, retryAfterSeconds: windowSeconds };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

async function recordRateLimitHits(
  adminClient: ReturnType<typeof createClient>,
  bucketKeys: string[]
) {
  if (bucketKeys.length === 0) return;
  const rows = bucketKeys.map((bucket_key) => ({ bucket_key }));
  await adminClient.from("order_rate_limits").insert(rows).then(({ error }) => {
    if (error) console.warn("Rate limit insert warning:", error.message);
  });
  // Best-effort cleanup of entries older than 10 minutes
  const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  await adminClient.from("order_rate_limits").delete().lt("created_at", cutoff).then(() => {});
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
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

    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const action = req.method === "GET" ? "get-storefront-config" : String(body?.action ?? "");

    if (action === "get-storefront-config") {
      // Return ALL products including sold-out items (is_active = false) so customers
      // still see them marked "Sold out" instead of hiding them. Never expose UPI ID/QR.
      const { data: products, error } = await adminClient
        .from("products")
        .select("id, slug, name, price, image_url, accent_color, is_active")
        .order("id", { ascending: true });

      if (error) return json({ error: error.message }, 500);
      return json({ products: products ?? [] });
    }

    if (action === "send-request") {
      const rawItems = Array.isArray(body?.items) ? body.items : [];
      if (rawItems.length === 0) {
        return json({ error: "Your cart is empty." }, 400);
      }

      const customerName = sanitizeCustomerName(body?.customer_name);
      if (!customerName) {
        return json({ error: "Please enter your name before sending the request." }, 400);
      }

      const rawMethod = typeof body?.payment_method === "string" ? body.payment_method.trim().toUpperCase() : "PAY_AT_COUNTER";
      const paymentMethod = rawMethod === "UPI" ? "UPI" : "PAY_AT_COUNTER";

      const rawIdemKey = typeof body?.idempotency_key === "string" ? body.idempotency_key.trim() : "";
      const idempotencyKey = UUID_RE.test(rawIdemKey) ? rawIdemKey : null;

      // Idempotency check FIRST so safe retries of an already-saved order never duplicate
      // and never get blocked by rate limiting.
      if (idempotencyKey) {
        const { data: existing } = await adminClient
          .from("orders")
          .select("id, order_no, customer_name, payment_method, items, subtotal, discount_amount, total, total_amount, status, created_at, client_token")
          .eq("idempotency_key", idempotencyKey)
          .maybeSingle();

        if (existing) {
          return json({
            ok: true,
            duplicate: true,
            client_token: existing.client_token,
            order: serializeOrder(existing as Record<string, unknown>),
          });
        }
      }

      // Wi-Fi-friendly rate limiting: strict per device, generous per shared IP.
      const rawDeviceId = typeof body?.device_id === "string" ? body.device_id.trim() : "";
      const deviceBucket = UUID_RE.test(rawDeviceId)
        ? `dev:${await sha256Hex(rawDeviceId)}`
        : null;
      const clientIp = getClientIp(req);
      const ipBucket = clientIp !== "unknown" ? `ip:${await sha256Hex(clientIp)}` : null;

      if (deviceBucket) {
        const devCheck = await checkRateLimit(adminClient, deviceBucket, DEVICE_RATE_LIMIT, DEVICE_WINDOW_SECONDS);
        if (!devCheck.allowed) {
          return json(
            { error: "Too many order requests from this device. Please wait a couple of minutes before ordering again." },
            429,
            { "Retry-After": String(devCheck.retryAfterSeconds) }
          );
        }
      }
      if (ipBucket) {
        const ipCheck = await checkRateLimit(adminClient, ipBucket, IP_RATE_LIMIT, IP_WINDOW_SECONDS);
        if (!ipCheck.allowed) {
          return json(
            { error: "Campus network is sending too many requests right now. Please wait a moment and try again." },
            429,
            { "Retry-After": String(ipCheck.retryAfterSeconds) }
          );
        }
      }

      const { data: products, error: prodErr } = await adminClient
        .from("products")
        .select("id, slug, name, price, image_url, is_active");

      if (prodErr) return json({ error: "Could not load menu prices." }, 500);

      const bySlug = new Map((products ?? []).map((p: Record<string, unknown>) => [String(p.slug), p]));
      const byId = new Map((products ?? []).map((p: Record<string, unknown>) => [Number(p.id), p]));

      const orderItems: Array<{
        product_id: number;
        product_name: string;
        image_url: string;
        unit_price: number;
        quantity: number;
        line_total: number;
      }> = [];

      const soldOutItems: Array<{ id: number; slug: string; name: string }> = [];

      for (const item of rawItems) {
        const qty = Math.floor(Number(item?.quantity ?? 0));
        if (!Number.isFinite(qty) || qty <= 0 || qty > 99) continue;

        const prod =
          (item?.slug ? bySlug.get(String(item.slug)) : undefined) ??
          (item?.product_id ? byId.get(Number(item.product_id)) : undefined);
        if (!prod) {
          return json({ error: "Unknown item in cart." }, 400);
        }
        if (prod.is_active === false) {
          if (!soldOutItems.some((s) => s.slug === String(prod.slug))) {
            soldOutItems.push({
              id: Number(prod.id),
              slug: String(prod.slug),
              name: String(prod.name),
            });
          }
          continue;
        }

        const unitPrice = Number(prod.price);
        const lineTotal = unitPrice * qty;
        orderItems.push({
          product_id: Number(prod.id),
          product_name: String(prod.name),
          image_url: String(prod.image_url ?? ""),
          unit_price: unitPrice,
          quantity: qty,
          line_total: lineTotal,
        });
      }

      if (soldOutItems.length > 0) {
        const names = soldOutItems.map((s) => s.name).join(", ");
        const verb = soldOutItems.length === 1 ? "is" : "are";
        return json(
          {
            error: `${names} ${verb} sold out. Please remove ${soldOutItems.length === 1 ? "it" : "them"} from your cart to continue.`,
            code: "sold_out_items",
            sold_out_slugs: soldOutItems.map((s) => s.slug),
            sold_out_items: soldOutItems,
          },
          400
        );
      }

      if (orderItems.length === 0) {
        return json({ error: "No valid items in cart." }, 400);
      }

      const { subtotal, comboPairs, discountAmount, total } = computeComboPricing(orderItems);
      const clientToken = crypto.randomUUID();

      const insertPayload: Record<string, unknown> = {
        customer_name: customerName,
        items: orderItems,
        subtotal,
        discount_amount: discountAmount,
        delivery_charge: 0,
        total_amount: total,
        total,
        payment_method: paymentMethod,
        payment_status: "Pending",
        order_status: "Order received",
        status: "pending",
        client_token: clientToken,
        notes: comboPairs > 0 ? `Combo offer applied: ${comboPairs} × ₹10 off (2 for ₹50)` : null,
      };
      if (idempotencyKey) insertPayload.idempotency_key = idempotencyKey;

      const { data: orderRow, error: ordErr } = await adminClient
        .from("orders")
        .insert(insertPayload)
        .select("id, order_no, customer_name, payment_method, items, subtotal, discount_amount, total, total_amount, status, created_at, client_token")
        .single();

      // Handle concurrent duplicate retry race condition on idempotency_key
      if (ordErr && ordErr.code === "23505" && idempotencyKey) {
        const { data: winner } = await adminClient
          .from("orders")
          .select("id, order_no, customer_name, payment_method, items, subtotal, discount_amount, total, total_amount, status, created_at, client_token")
          .eq("idempotency_key", idempotencyKey)
          .maybeSingle();
        if (winner) {
          return json({
            ok: true,
            duplicate: true,
            client_token: winner.client_token,
            order: serializeOrder(winner as Record<string, unknown>),
          });
        }
      }

      if (ordErr || !orderRow) {
        return json({ error: ordErr?.message ?? "Failed to send order request." }, 500);
      }

      // Insert normalized order_items; roll back parent order on failure so no half-saved order remains.
      const { error: itemsErr } = await adminClient.from("order_items").insert(
        orderItems.map((it) => ({
          order_id: orderRow.id,
          product_id: it.product_id,
          product_name: it.product_name,
          image_url: it.image_url,
          unit_price: it.unit_price,
          quantity: it.quantity,
        }))
      );

      if (itemsErr) {
        console.error("order_items insert failed; rolling back order", orderRow.id, itemsErr.message);
        await adminClient.from("orders").delete().eq("id", orderRow.id);
        return json({ error: "Could not save order items. Please try again." }, 500);
      }

      // Record rate limit hit only after order creation succeeds.
      const bucketsToRecord = [deviceBucket, ipBucket].filter((k): k is string => Boolean(k));
      await recordRateLimitHits(adminClient, bucketsToRecord);

      return json({
        ok: true,
        client_token: orderRow.client_token,
        order: serializeOrder(orderRow as Record<string, unknown>),
      });
    }

    if (action === "order-status") {
      const token = typeof body?.client_token === "string" ? body.client_token.trim() : "";
      if (!UUID_RE.test(token)) {
        return json({ error: "Invalid order token." }, 400);
      }

      const { data: orderRow, error } = await adminClient
        .from("orders")
        .select("id, order_no, customer_name, payment_method, items, subtotal, discount_amount, total, total_amount, status, created_at")
        .eq("client_token", token)
        .maybeSingle();

      if (error) return json({ error: error.message }, 500);
      if (!orderRow) return json({ error: "Order not found." }, 404);

      return json({
        ok: true,
        order: serializeOrder(orderRow as Record<string, unknown>),
      });
    }

    if (action === "cancel-request") {
      const token = typeof body?.client_token === "string" ? body.client_token.trim() : "";
      if (!UUID_RE.test(token)) {
        return json({ error: "Invalid order token." }, 400);
      }

      const { data: updated, error } = await adminClient
        .from("orders")
        .update({
          status: "cancelled",
          order_status: "Cancelled",
          payment_status: "Failed",
        })
        .eq("client_token", token)
        .eq("status", "pending")
        .select("id, order_no, customer_name, payment_method, items, subtotal, discount_amount, total, total_amount, status, created_at")
        .maybeSingle();

      if (error) return json({ error: error.message }, 500);
      if (!updated) {
        const { data: existing } = await adminClient
          .from("orders")
          .select("status")
          .eq("client_token", token)
          .maybeSingle();
        if (!existing) return json({ error: "Order not found." }, 404);
        return json({ error: `Cannot cancel order because it is already ${existing.status}.` }, 409);
      }

      return json({
        ok: true,
        order: serializeOrder(updated as Record<string, unknown>),
      });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (err) {
    console.error("storefront-api error:", err);
    return json({ error: err instanceof Error ? err.message : "Internal server error" }, 500);
  }
});
