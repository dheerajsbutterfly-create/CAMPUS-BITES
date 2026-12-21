import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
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

function makeOrderCode() {
  const now = new Date();
  const ymd = now.toISOString().slice(0, 10).replace(/-/g, "");
  const rand = crypto.getRandomValues(new Uint8Array(3));
  const code = Array.from(rand).map((b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  return `CB-${ymd}-${code}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const publishableKey = getEnvKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
    const secretKey = getEnvKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !publishableKey || !secretKey) {
      return json({ error: "Server configuration missing" }, 500);
    }

    const adminClient = createClient(supabaseUrl, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const body = req.method === "POST" ? await req.json().catch(() => ({})) : {};
    const action = req.method === "GET" ? "get-storefront-config" : String(body?.action ?? "");

    // Resolve optional authenticated customer strictly from JWT
    let authUser: { id: string; email: string | null } | null = null;
    const authHeader = req.headers.get("Authorization") ?? "";
    if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice("Bearer ".length).trim();
      if (token && token !== publishableKey) {
        const userClient = createClient(supabaseUrl, publishableKey, {
          auth: { persistSession: false, autoRefreshToken: false },
          global: { headers: { Authorization: `Bearer ${token}` } },
        });
        const { data } = await userClient.auth.getUser(token);
        if (data?.user) {
          authUser = { id: data.user.id, email: data.user.email ?? null };
        }
      }
    }

    const gatewayReady = Boolean(
      (Deno.env.get("RAZORPAY_KEY_ID") && Deno.env.get("RAZORPAY_KEY_SECRET")) ||
      (Deno.env.get("PHONEPE_MERCHANT_ID") && Deno.env.get("PHONEPE_SALT_KEY"))
    );

    if (action === "get-storefront-config") {
      const [settingsRes, productsRes] = await Promise.all([
        adminClient
          .from("payment_settings")
          .select("upi_id, merchant_name, qr_code_url, upi_enabled, pay_at_counter_enabled, delivery_charge, active_gateway, gateway_enabled")
          .eq("id", 1)
          .maybeSingle(),
        adminClient
          .from("products")
          .select("id, slug, name, price, image_url, accent_color, is_active")
          .eq("is_active", true)
          .order("id", { ascending: true }),
      ]);

      return json({
        payment_settings: settingsRes.data ?? {
          upi_id: "",
          merchant_name: "Campus Bites",
          qr_code_url: "",
          upi_enabled: true,
          pay_at_counter_enabled: true,
          delivery_charge: 0,
          active_gateway: "none",
          gateway_enabled: false,
        },
        gateway_ready: gatewayReady,
        products: productsRes.data ?? [],
      });
    }

    if (action === "log-auth-event") {
      const allowed = new Set(["signup", "login_success", "login_failed", "logout"]);
      const eventType = String(body?.event_type ?? "");
      if (!allowed.has(eventType)) {
        return json({ error: "Invalid event_type" }, 400);
      }

      const email = authUser?.email ?? (typeof body?.email === "string" ? body.email.trim().slice(0, 160) : null);
      const userId = authUser?.id ?? null;

      await adminClient.from("auth_activity_logs").insert({
        user_id: userId,
        email,
        event_type: eventType,
        details: {
          source: "storefront",
          reason: typeof body?.reason === "string" ? body.reason.slice(0, 160) : null,
        },
      });
      return json({ ok: true });
    }

    if (action === "create-order") {
      const customerName = typeof body?.customer_name === "string" ? body.customer_name.trim() : "";
      const customerEmail = (typeof body?.customer_email === "string" ? body.customer_email.trim() : "") || authUser?.email || "";
      const phone = typeof body?.phone === "string" ? body.phone.trim() : "";
      const deliveryAddress = typeof body?.delivery_address === "string" ? body.delivery_address.trim() : "";
      const notes = typeof body?.notes === "string" ? body.notes.trim() : "";
      const paymentMethod = ["UPI", "PAY_AT_COUNTER", "GATEWAY"].includes(String(body?.payment_method))
        ? String(body.payment_method)
        : "UPI";
      const rawItems = Array.isArray(body?.items) ? body.items : [];

      if (!customerName) return json({ error: "Customer name is required" }, 400);
      if (!phone || phone.length < 7) return json({ error: "Valid phone number is required" }, 400);
      if (rawItems.length === 0) return json({ error: "Your cart is empty" }, 400);

      const [{ data: products, error: prodErr }, { data: settings }] = await Promise.all([
        adminClient.from("products").select("id, slug, name, price, image_url, is_active"),
        adminClient.from("payment_settings").select("*").eq("id", 1).maybeSingle(),
      ]);

      if (prodErr) return json({ error: "Could not load products" }, 500);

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

      let subtotal = 0;
      for (const item of rawItems) {
        const qty = Math.floor(Number(item?.quantity ?? 0));
        if (!Number.isFinite(qty) || qty <= 0 || qty > 99) continue;

        const prod = (item?.slug ? bySlug.get(String(item.slug)) : undefined)
          ?? (item?.product_id ? byId.get(Number(item.product_id)) : undefined);
        if (!prod) {
          return json({ error: `Unknown product in cart: ${String(item?.slug ?? item?.product_id ?? "item")}` }, 400);
        }

        const unitPrice = Number(prod.price);
        const lineTotal = unitPrice * qty;
        subtotal += lineTotal;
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
        return json({ error: "No valid items in cart" }, 400);
      }

      const deliveryCharge = Math.max(0, Number(settings?.delivery_charge ?? 0));
      const totalAmount = subtotal + deliveryCharge;
      const orderCode = makeOrderCode();

      // Always save orders strictly as Pending payment until verified server-side or by admin!
      const { data: orderRow, error: ordErr } = await adminClient
        .from("orders")
        .insert({
          order_code: orderCode,
          user_id: authUser?.id ?? null,
          customer_name: customerName,
          customer_email: customerEmail || null,
          phone,
          delivery_address: deliveryAddress || "Campus Pickup",
          items: orderItems,
          subtotal,
          delivery_charge: deliveryCharge,
          total_amount: totalAmount,
          payment_method: paymentMethod,
          payment_status: "Pending",
          order_status: "Order received",
          notes: notes || null,
        })
        .select("*")
        .single();

      if (ordErr || !orderRow) {
        return json({ error: ordErr?.message ?? "Failed to create order" }, 500);
      }

      // Insert normalized order_items with product image snapshots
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

      // Create initial Pending payment record
      await adminClient.from("payments").insert({
        transaction_id: `INIT-${orderCode}`,
        order_id: orderRow.id,
        amount: totalAmount,
        payment_method: paymentMethod,
        payment_status: "Pending",
        provider: paymentMethod === "GATEWAY"
          ? String(settings?.active_gateway ?? "gateway")
          : paymentMethod === "UPI"
            ? "manual_upi"
            : "pay_at_counter",
        customer_name: customerName,
        customer_email: customerEmail || null,
        notes: "Order created; awaiting payment verification.",
      });

      const upiId = String(settings?.upi_id ?? "").trim();
      const merchantName = String(settings?.merchant_name ?? "Campus Bites").trim() || "Campus Bites";
      const upiUrl = upiId
        ? `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(merchantName)}&am=${totalAmount}&cu=INR&tn=${encodeURIComponent(`Order ${orderCode}`)}`
        : null;

      return json({
        ok: true,
        order: {
          id: orderRow.id,
          order_code: orderCode,
          subtotal,
          delivery_charge: deliveryCharge,
          total_amount: totalAmount,
          payment_status: "Pending",
          order_status: "Order received",
          payment_method: paymentMethod,
          items: orderItems,
        },
        upi: {
          enabled: Boolean(settings?.upi_enabled) && Boolean(upiId),
          upi_id: upiId,
          merchant_name: merchantName,
          qr_code_url: String(settings?.qr_code_url ?? ""),
          upi_url: upiUrl,
        },
        gateway_ready: gatewayReady && Boolean(settings?.gateway_enabled),
      });
    }

    if (action === "submit-utr") {
      const orderCode = typeof body?.order_code === "string" ? body.order_code.trim() : "";
      const utrNumber = typeof body?.utr_number === "string" ? body.utr_number.trim() : "";
      const phone = typeof body?.phone === "string" ? body.phone.trim() : "";
      if (!orderCode || utrNumber.length < 6) {
        return json({ error: "Valid order code and UTR/transaction reference (min 6 chars) are required" }, 400);
      }

      const { data: ord } = await adminClient
        .from("orders")
        .select("*")
        .eq("order_code", orderCode)
        .maybeSingle();

      if (!ord) return json({ error: "Order not found" }, 404);
      const ownerOk = (authUser && ord.user_id === authUser.id) || (phone && ord.phone === phone);
      if (!ownerOk) {
        return json({ error: "Unauthorized to update this order" }, 403);
      }

      // Update UTR only — NEVER mark payment_status as Paid from frontend!
      await adminClient.from("orders").update({ utr_number: utrNumber }).eq("id", ord.id);
      await adminClient
        .from("payments")
        .update({
          utr_number: utrNumber,
          notes: `Customer submitted UTR ${utrNumber} — awaiting admin bank/UPI verification.`,
        })
        .eq("order_id", ord.id)
        .eq("payment_status", "Pending");

      return json({
        ok: true,
        payment_status: "Pending",
        message: "UTR saved! Your payment stays Pending until our admin verifies receipt.",
      });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (err) {
    console.error("storefront-api error:", err);
    return json({ error: err instanceof Error ? err.message : "Internal server error" }, 500);
  }
});
