import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
      // fallback below
    }
  }
  return Deno.env.get(fallbackEnvName) ?? "";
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
      // Public products only — NEVER send UPI ID or QR code to customer pages!
      const { data: products, error } = await adminClient
        .from("products")
        .select("id, slug, name, price, image_url, accent_color, is_active")
        .eq("is_active", true)
        .order("id", { ascending: true });

      if (error) return json({ error: error.message }, 500);
      return json({ products: products ?? [] });
    }

    if (action === "send-request") {
      const rawItems = Array.isArray(body?.items) ? body.items : [];
      if (rawItems.length === 0) {
        return json({ error: "Your cart is empty." }, 400);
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

      let total = 0;
      for (const item of rawItems) {
        const qty = Math.floor(Number(item?.quantity ?? 0));
        if (!Number.isFinite(qty) || qty <= 0 || qty > 99) continue;

        const prod =
          (item?.slug ? bySlug.get(String(item.slug)) : undefined) ??
          (item?.product_id ? byId.get(Number(item.product_id)) : undefined);
        if (!prod) {
          return json({ error: `Unknown item in cart.` }, 400);
        }

        const unitPrice = Number(prod.price);
        const lineTotal = unitPrice * qty;
        total += lineTotal;
        orderItems.push({
          product_id: Number(prod.id),
          product_name: String(prod.name),
          image_url: String(prod.image_url ?? ""),
          unit_price: unitPrice,
          quantity: qty,
          line_total: lineTotal,
        });
      }

      if (orderItems.length === 0) {
        return json({ error: "No valid items in cart." }, 400);
      }

      const clientToken = crypto.randomUUID();
      const { data: orderRow, error: ordErr } = await adminClient
        .from("orders")
        .insert({
          customer_name: "Guest",
          items: orderItems,
          subtotal: total,
          delivery_charge: 0,
          total_amount: total,
          total,
          payment_method: "PAY_AT_COUNTER",
          payment_status: "Pending",
          order_status: "Order received",
          status: "pending",
          client_token: clientToken,
        })
        .select("id, order_no, items, total, status, created_at, client_token")
        .single();

      if (ordErr || !orderRow) {
        return json({ error: ordErr?.message ?? "Failed to send order request." }, 500);
      }

      await adminClient.from("order_items").insert(
        orderItems.map((it) => ({
          order_id: orderRow.id,
          product_id: it.product_id,
          product_name: it.product_name,
          image_url: it.image_url,
          unit_price: it.unit_price,
          quantity: it.quantity,
        }))
      );

      // Return ONLY this order's info + secret tracking token (no UPI ID, no QR!)
      return json({
        ok: true,
        client_token: orderRow.client_token,
        order: {
          id: orderRow.id,
          order_no: orderRow.order_no,
          items: orderRow.items,
          total: Number(orderRow.total),
          status: orderRow.status,
          created_at: orderRow.created_at,
        },
      });
    }

    if (action === "order-status") {
      const token = typeof body?.client_token === "string" ? body.client_token.trim() : "";
      if (!UUID_RE.test(token)) {
        return json({ error: "Invalid order token." }, 400);
      }

      const { data: orderRow, error } = await adminClient
        .from("orders")
        .select("id, order_no, items, total, status, created_at")
        .eq("client_token", token)
        .maybeSingle();

      if (error) return json({ error: error.message }, 500);
      if (!orderRow) return json({ error: "Order not found." }, 404);

      return json({
        ok: true,
        order: {
          id: orderRow.id,
          order_no: orderRow.order_no,
          items: orderRow.items,
          total: Number(orderRow.total),
          status: orderRow.status,
          created_at: orderRow.created_at,
        },
      });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (err) {
    console.error("storefront-api error:", err);
    return json({ error: err instanceof Error ? err.message : "Internal server error" }, 500);
  }
});
