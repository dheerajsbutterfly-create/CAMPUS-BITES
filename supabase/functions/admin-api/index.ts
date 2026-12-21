import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ALLOWED_ORDER_STATUSES = new Set([
  "Order received",
  "Preparing",
  "Ready for pickup",
  "Completed",
  "Cancelled",
  // Legacy aliases retained for backward compatibility
  "Processing",
  "Shipped",
  "Delivered",
]);

const ALLOWED_PAYMENT_STATUSES = new Set([
  "Paid",
  "Pending",
  "Failed",
  "Refunded",
]);

const ALLOWED_DB_TABLES = new Set([
  "profiles",
  "products",
  "orders",
  "order_items",
  "payments",
  "payment_settings",
  "cart_items",
]);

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

function getGatewayFlags() {
  const razorpayConfigured = Boolean(
    Deno.env.get("RAZORPAY_KEY_ID") && Deno.env.get("RAZORPAY_KEY_SECRET")
  );
  const razorpayWebhookConfigured = Boolean(Deno.env.get("RAZORPAY_WEBHOOK_SECRET"));
  const phonepeConfigured = Boolean(
    Deno.env.get("PHONEPE_MERCHANT_ID") && Deno.env.get("PHONEPE_SALT_KEY")
  );
  return {
    razorpay_configured: razorpayConfigured,
    razorpay_webhook_configured: razorpayWebhookConfigured,
    phonepe_configured: phonepeConfigured,
    any_gateway_configured: razorpayConfigured || phonepeConfigured,
  };
}

function sanitizeUser(u: Record<string, unknown>) {
  const meta = (u.user_metadata as Record<string, unknown> | undefined) ?? {};
  const appMeta = (u.app_metadata as Record<string, unknown> | undefined) ?? {};
  return {
    id: u.id,
    email: u.email ?? null,
    phone: u.phone ?? null,
    full_name: meta.full_name ?? meta.name ?? null,
    provider: appMeta.provider ?? "email",
    email_confirmed_at: u.email_confirmed_at ?? null,
    last_sign_in_at: u.last_sign_in_at ?? null,
    created_at: u.created_at ?? null,
    updated_at: u.updated_at ?? null,
    banned_until: u.banned_until ?? null,
  };
}

function isValidUpiId(upi: string) {
  return /^[a-zA-Z0-9._-]{2,256}@[a-zA-Z0-9.-]{2,64}$/.test(upi);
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
    const publishableKey = getEnvKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
    const secretKey = getEnvKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !publishableKey || !secretKey) {
      return json({ error: "Server configuration missing" }, 500);
    }

    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) {
      return json({ error: "Missing Authorization bearer token" }, 401);
    }
    const token = authHeader.slice("Bearer ".length).trim();
    if (!token) {
      return json({ error: "Empty bearer token" }, 401);
    }

    const userClient = createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${token}` } },
    });

    const { data: userData, error: userErr } = await userClient.auth.getUser(token);
    if (userErr || !userData?.user) {
      return json({ error: "Invalid or expired session" }, 401);
    }
    const caller = userData.user;

    const adminClient = createClient(supabaseUrl, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { data: adminRow, error: adminErr } = await adminClient
      .from("admin_users")
      .select("user_id, email, role, created_at")
      .eq("user_id", caller.id)
      .maybeSingle();

    if (adminErr) {
      console.error("admin_users lookup failed:", adminErr.message);
      return json({ error: "Authorization check failed" }, 500);
    }

    if (!adminRow || !["super_admin", "admin"].includes(String(adminRow.role))) {
      await adminClient.from("auth_activity_logs").insert({
        user_id: caller.id,
        email: caller.email ?? null,
        event_type: "admin_login_denied",
        details: { reason: adminRow ? "invalid_role" : "not_in_admin_users" },
      });
      return json({ error: "Access denied: not an authorized admin account" }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const action = typeof body?.action === "string" ? body.action : "";
    const gatewayFlags = getGatewayFlags();

    if (action === "verify-admin") {
      return json({
        ok: true,
        admin: {
          user_id: adminRow.user_id,
          email: adminRow.email,
          role: adminRow.role,
          created_at: adminRow.created_at,
        },
        gateway: gatewayFlags,
      });
    }

    if (action === "dashboard") {
      const [ordersRes, usersRes, paymentsRes, logsRes, sessionsRes, settingsRes] = await Promise.all([
        adminClient.from("orders").select("*").order("created_at", { ascending: false }).limit(500),
        adminClient.auth.admin.listUsers({ page: 1, perPage: 500 }),
        adminClient.from("payments").select("*").order("created_at", { ascending: false }).limit(500),
        adminClient.from("auth_activity_logs").select("*").order("created_at", { ascending: false }).limit(30),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 500 }),
        adminClient.from("payment_settings").select("*").eq("id", 1).maybeSingle(),
      ]);

      const orders = ordersRes.data ?? [];
      const users = usersRes.data?.users ?? [];
      const payments = paymentsRes.data ?? [];
      const logs = logsRes.data ?? [];
      const sessions = sessionsRes.data ?? [];

      const todayKey = new Date().toISOString().slice(0, 10);
      let revenue = 0;
      let todaysOrders = 0;
      let pendingPayments = 0;
      let completedPayments = 0;
      let failedPayments = 0;
      let refundedPayments = 0;

      const dayBuckets = new Map<string, { date: string; revenue: number; orders: number }>();
      for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setUTCHours(0, 0, 0, 0);
        d.setUTCDate(d.getUTCDate() - i);
        const key = d.toISOString().slice(0, 10);
        dayBuckets.set(key, { date: key, revenue: 0, orders: 0 });
      }

      for (const o of orders) {
        const amt = Number(o.total_amount ?? 0);
        const status = String(o.payment_status ?? "Pending");
        const dayKey = o.created_at ? String(o.created_at).slice(0, 10) : "";
        if (dayKey === todayKey) todaysOrders += 1;

        if (status === "Paid") {
          revenue += amt;
          completedPayments += 1;
        } else if (status === "Failed") {
          failedPayments += 1;
        } else if (status === "Refunded") {
          refundedPayments += 1;
        } else {
          pendingPayments += 1;
        }

        if (dayBuckets.has(dayKey)) {
          const b = dayBuckets.get(dayKey)!;
          b.orders += 1;
          if (status === "Paid") b.revenue += amt;
        }
      }

      const activeUsers = new Set(
        sessions.filter((s: Record<string, unknown>) => s.is_active).map((s: Record<string, unknown>) => s.user_id)
      ).size;

      return json({
        stats: {
          total_orders: orders.length,
          todays_orders: todaysOrders,
          revenue,
          registered_users: users.length,
          active_users: activeUsers,
          pending_payments: pendingPayments,
          completed_payments: completedPayments,
          failed_payments: failedPayments,
          refunded_payments: refundedPayments,
          payment_transactions: payments.length,
        },
        chart: Array.from(dayBuckets.values()),
        recent_orders: orders.slice(0, 8),
        recent_activity: [
          ...logs.slice(0, 12).map((l: Record<string, unknown>) => ({
            type: l.event_type,
            label: `${l.email ?? "Guest/Unknown"} — ${String(l.event_type).replace(/_/g, " ")}`,
            created_at: l.created_at,
          })),
          ...orders.slice(0, 6).map((o: Record<string, unknown>) => ({
            type: "order",
            label: `${o.customer_name ?? "Customer"} placed ${o.order_code ?? "#" + o.id} (₹${Number(o.total_amount ?? 0)})`,
            created_at: o.created_at,
          })),
          ...users
            .slice()
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
            .slice(0, 5)
            .map((u) => ({
              type: "signup",
              label: `${u.email ?? u.phone ?? u.id} registered`,
              created_at: u.created_at,
            })),
        ]
          .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
          .slice(0, 12),
        gateway: gatewayFlags,
        gateway_configured: gatewayFlags.any_gateway_configured,
        upi_configured: Boolean(settingsRes.data?.upi_id),
      });
    }

    if (action === "orders") {
      const search = typeof body.search === "string" ? body.search.trim().toLowerCase() : "";
      const orderStatus = typeof body.order_status === "string" ? body.order_status.trim() : "";
      const paymentStatus = typeof body.payment_status === "string" ? body.payment_status.trim() : "";
      const dateFilter = typeof body.date_filter === "string" ? body.date_filter.trim() : "ALL";

      let query = adminClient.from("orders").select("*").order("created_at", { ascending: false }).limit(500);
      if (orderStatus && orderStatus !== "ALL") query = query.eq("order_status", orderStatus);
      if (paymentStatus && paymentStatus !== "ALL") query = query.eq("payment_status", paymentStatus);

      if (dateFilter === "TODAY") {
        const d = new Date();
        d.setUTCHours(0, 0, 0, 0);
        query = query.gte("created_at", d.toISOString());
      } else if (dateFilter === "7D") {
        const d = new Date(Date.now() - 7 * 86400_000);
        query = query.gte("created_at", d.toISOString());
      } else if (dateFilter === "30D") {
        const d = new Date(Date.now() - 30 * 86400_000);
        query = query.gte("created_at", d.toISOString());
      }

      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);

      let rows = data ?? [];
      if (search) {
        rows = rows.filter((o: Record<string, unknown>) => {
          const hay = [
            o.id,
            o.order_code,
            o.customer_name,
            o.customer_email,
            o.phone,
            o.delivery_address,
            o.utr_number,
            JSON.stringify(o.items ?? []),
          ]
            .join(" ")
            .toLowerCase();
          return hay.includes(search);
        });
      }
      return json({ orders: rows });
    }

    if (action === "order-detail") {
      const orderId = Number(body.order_id);
      if (!Number.isInteger(orderId) || orderId <= 0) {
        return json({ error: "Invalid order_id" }, 400);
      }

      const [orderRes, itemsRes, paymentsRes] = await Promise.all([
        adminClient.from("orders").select("*").eq("id", orderId).single(),
        adminClient.from("order_items").select("*").eq("order_id", orderId).order("id", { ascending: true }),
        adminClient.from("payments").select("*").eq("order_id", orderId).order("created_at", { ascending: false }),
      ]);

      if (orderRes.error || !orderRes.data) {
        return json({ error: "Order not found" }, 404);
      }

      let profile = null;
      if (orderRes.data.user_id) {
        const { data: prof } = await adminClient
          .from("profiles")
          .select("id, full_name, email, phone, created_at")
          .eq("id", orderRes.data.user_id)
          .maybeSingle();
        profile = prof ?? null;
      }

      return json({
        order: orderRes.data,
        items: itemsRes.data ?? [],
        payments: paymentsRes.data ?? [],
        profile,
      });
    }

    if (action === "update-order-status") {
      const orderId = Number(body.order_id);
      const nextStatus = typeof body.order_status === "string" ? body.order_status.trim() : "";
      if (!Number.isInteger(orderId) || orderId <= 0) {
        return json({ error: "Invalid order_id" }, 400);
      }
      if (!ALLOWED_ORDER_STATUSES.has(nextStatus)) {
        return json({ error: "Invalid order status" }, 400);
      }

      const { data, error } = await adminClient
        .from("orders")
        .update({ order_status: nextStatus })
        .eq("id", orderId)
        .select("*")
        .single();

      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, order: data });
    }

    if (action === "payments") {
      const [paymentsRes, ordersRes] = await Promise.all([
        adminClient.from("payments").select("*").order("created_at", { ascending: false }).limit(500),
        adminClient.from("orders").select("*").order("created_at", { ascending: false }).limit(500),
      ]);
      if (paymentsRes.error) return json({ error: paymentsRes.error.message }, 500);
      if (ordersRes.error) return json({ error: ordersRes.error.message }, 500);

      const payments = paymentsRes.data ?? [];
      const orders = ordersRes.data ?? [];
      const orderMap = new Map(orders.map((o: Record<string, unknown>) => [o.id, o]));
      const ordersWithPayments = new Set(payments.map((p: Record<string, unknown>) => p.order_id));

      const normalized = [
        ...payments.map((p: Record<string, unknown>) => {
          const ord = orderMap.get(p.order_id) as Record<string, unknown> | undefined;
          return {
            source: "payments_table",
            id: p.id,
            transaction_id: p.gateway_payment_id ?? p.transaction_id ?? `PAY-${p.id}`,
            gateway_order_id: p.gateway_order_id ?? null,
            gateway_payment_id: p.gateway_payment_id ?? null,
            order_id: p.order_id,
            order_code: ord?.order_code ?? null,
            customer_name: p.customer_name ?? ord?.customer_name ?? null,
            customer_email: p.customer_email ?? ord?.customer_email ?? null,
            customer_phone: ord?.phone ?? null,
            amount: Number(p.amount ?? 0),
            payment_method: p.payment_method,
            payment_status: p.payment_status,
            provider: p.provider,
            utr_number: p.utr_number ?? ord?.utr_number ?? null,
            verified_by: p.verified_by,
            verified_at: p.verified_at,
            notes: p.notes ?? null,
            created_at: p.created_at,
          };
        }),
        ...orders
          .filter((o: Record<string, unknown>) => !ordersWithPayments.has(o.id))
          .map((o: Record<string, unknown>) => ({
            source: "orders_fallback",
            id: null,
            transaction_id: o.utr_number ? String(o.utr_number) : `ORD-${o.order_code ?? o.id}`,
            gateway_order_id: null,
            gateway_payment_id: null,
            order_id: o.id,
            order_code: o.order_code ?? null,
            customer_name: o.customer_name ?? null,
            customer_email: o.customer_email ?? null,
            customer_phone: o.phone ?? null,
            amount: Number(o.total_amount ?? 0),
            payment_method: o.payment_method,
            payment_status: o.payment_status,
            provider: "unverified_order_record",
            utr_number: o.utr_number ?? null,
            verified_by: null,
            verified_at: null,
            notes: "Awaiting verification.",
            created_at: o.created_at,
          })),
      ].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));

      return json({
        payments: normalized,
        gateway: gatewayFlags,
        gateway_configured: gatewayFlags.any_gateway_configured,
        gateway_message: gatewayFlags.any_gateway_configured
          ? "Server-side payment gateway secrets are configured. Online payments are verified via HMAC signature and signed webhooks."
          : "No external payment gateway secret keys (Razorpay / PhonePe) are configured in Supabase Edge Function secrets yet. Manual UPI transfers remain Pending until an authorized admin verifies receipt.",
      });
    }

    if (action === "verify-payment") {
      const orderId = Number(body.order_id);
      const nextStatus = typeof body.payment_status === "string" ? body.payment_status.trim() : "";
      const utrNumber = typeof body.utr_number === "string" ? body.utr_number.trim() : "";
      const note = typeof body.note === "string" ? body.note.trim() : "";

      if (!Number.isInteger(orderId) || orderId <= 0) {
        return json({ error: "Invalid order_id" }, 400);
      }
      if (!ALLOWED_PAYMENT_STATUSES.has(nextStatus)) {
        return json({ error: "Invalid payment_status" }, 400);
      }
      if (nextStatus === "Paid" && !note) {
        return json({ error: "Verification note is required when manually marking an order Paid" }, 400);
      }

      const { data: ord, error: ordErr } = await adminClient
        .from("orders")
        .select("*")
        .eq("id", orderId)
        .single();
      if (ordErr || !ord) {
        return json({ error: "Order not found" }, 404);
      }

      // Duplicate UTR guard across OTHER orders
      if (utrNumber) {
        const { data: dup } = await adminClient
          .from("payments")
          .select("id, order_id")
          .eq("utr_number", utrNumber)
          .neq("order_id", orderId)
          .eq("payment_status", "Paid")
          .maybeSingle();
        if (dup) {
          return json({ error: `Duplicate UTR detected: already verified on order #${dup.order_id}` }, 409);
        }
      }

      const txId = utrNumber ? `UTR-${utrNumber}-${Date.now().toString().slice(-4)}` : `MANUAL-${ord.order_code ?? orderId}-${Date.now()}`;
      const { data: paymentRow, error: payErr } = await adminClient
        .from("payments")
        .insert({
          transaction_id: txId,
          order_id: orderId,
          amount: ord.total_amount,
          payment_method: ord.payment_method,
          payment_status: nextStatus,
          provider: "manual_admin_verification",
          utr_number: utrNumber || ord.utr_number || null,
          customer_name: ord.customer_name ?? null,
          customer_email: ord.customer_email ?? null,
          verified_by: caller.id,
          verified_at: new Date().toISOString(),
          notes: note || `Updated to ${nextStatus} by admin ${caller.email ?? caller.id}`,
          raw_metadata: {
            gateway_configured: gatewayFlags.any_gateway_configured,
            verified_by_email: caller.email ?? null,
            method: "manual_admin_audit",
          },
        })
        .select("*")
        .single();

      if (payErr) return json({ error: payErr.message }, 400);

      const orderPatch: Record<string, unknown> = { payment_status: nextStatus };
      if (utrNumber) orderPatch.utr_number = utrNumber;

      const { data: updatedOrder, error: updErr } = await adminClient
        .from("orders")
        .update(orderPatch)
        .eq("id", orderId)
        .select("*")
        .single();

      if (updErr) return json({ error: updErr.message }, 400);

      return json({ ok: true, payment: paymentRow, order: updatedOrder });
    }

    if (action === "get-payment-settings") {
      const { data, error } = await adminClient
        .from("payment_settings")
        .select("*")
        .eq("id", 1)
        .maybeSingle();
      if (error) return json({ error: error.message }, 500);
      return json({
        settings: data ?? {
          id: 1,
          upi_id: "",
          merchant_name: "Campus Bites",
          qr_code_url: "",
          upi_enabled: true,
          pay_at_counter_enabled: true,
          delivery_charge: 0,
          active_gateway: "none",
          gateway_enabled: false,
        },
        gateway: gatewayFlags,
      });
    }

    if (action === "update-payment-settings") {
      const upiId = typeof body.upi_id === "string" ? body.upi_id.trim() : "";
      const merchantName = typeof body.merchant_name === "string" ? body.merchant_name.trim() : "Campus Bites";
      const qrCodeUrl = typeof body.qr_code_url === "string" ? body.qr_code_url.trim() : "";
      const upiEnabled = Boolean(body.upi_enabled);
      const payAtCounterEnabled = body.pay_at_counter_enabled !== false;
      const deliveryCharge = Math.max(0, Number(body.delivery_charge ?? 0));
      const activeGateway = ["none", "razorpay", "phonepe"].includes(String(body.active_gateway))
        ? String(body.active_gateway)
        : "none";
      const gatewayEnabled = Boolean(body.gateway_enabled) && activeGateway !== "none";

      if (upiId && !isValidUpiId(upiId)) {
        return json({ error: "Invalid UPI ID format (expected format like name@bank)." }, 400);
      }
      if (!merchantName) {
        return json({ error: "Merchant name is required." }, 400);
      }
      if (qrCodeUrl && !/^https?:\/\//i.test(qrCodeUrl)) {
        return json({ error: "QR code URL must start with https:// or http://" }, 400);
      }
      if (!Number.isFinite(deliveryCharge) || deliveryCharge < 0) {
        return json({ error: "Delivery charge must be 0 or greater." }, 400);
      }

      const { data, error } = await adminClient
        .from("payment_settings")
        .upsert({
          id: 1,
          upi_id: upiId,
          merchant_name: merchantName,
          qr_code_url: qrCodeUrl,
          upi_enabled: upiEnabled,
          pay_at_counter_enabled: payAtCounterEnabled,
          delivery_charge: deliveryCharge,
          active_gateway: activeGateway,
          gateway_enabled: gatewayEnabled,
          updated_by: caller.id,
        })
        .select("*")
        .single();

      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, settings: data, gateway: gatewayFlags });
    }

    if (action === "customers") {
      const [usersRes, profilesRes, ordersRes, sessionsRes] = await Promise.all([
        adminClient.auth.admin.listUsers({ page: 1, perPage: 500 }),
        adminClient.from("profiles").select("*").limit(500),
        adminClient.from("orders").select("id, user_id, customer_email, customer_name, total_amount, payment_status, order_status, created_at").limit(1000),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 500 }),
      ]);

      const users = usersRes.data?.users ?? [];
      const profiles = profilesRes.data ?? [];
      const orders = ordersRes.data ?? [];
      const sessions = sessionsRes.data ?? [];

      const profileMap = new Map(profiles.map((p: Record<string, unknown>) => [p.id, p]));
      const activeSessionsByUser = new Map<string, number>();
      for (const s of sessions) {
        if (!s.is_active || !s.user_id) continue;
        activeSessionsByUser.set(s.user_id, (activeSessionsByUser.get(s.user_id) ?? 0) + 1);
      }

      const customers = users.map((u) => {
        const clean = sanitizeUser(u as unknown as Record<string, unknown>);
        const prof = profileMap.get(u.id) as Record<string, unknown> | undefined;
        const userOrders = orders.filter(
          (o: Record<string, unknown>) => o.user_id === u.id || (u.email && o.customer_email === u.email)
        );
        const totalSpent = userOrders
          .filter((o: Record<string, unknown>) => o.payment_status === "Paid")
          .reduce((acc: number, o: Record<string, unknown>) => acc + Number(o.total_amount ?? 0), 0);
        const activeSessions = activeSessionsByUser.get(u.id) ?? 0;

        return {
          ...clean,
          full_name: prof?.full_name ?? clean.full_name ?? "Customer",
          phone: prof?.phone ?? clean.phone ?? null,
          order_count: userOrders.length,
          total_spent: totalSpent,
          active_sessions: activeSessions,
          is_online: activeSessions > 0,
        };
      });

      return json({ customers });
    }

    if (action === "customer-detail") {
      const userId = typeof body.user_id === "string" ? body.user_id.trim() : "";
      if (!userId) return json({ error: "user_id is required" }, 400);

      const [userRes, profileRes, sessionsRes] = await Promise.all([
        adminClient.auth.admin.getUserById(userId),
        adminClient.from("profiles").select("*").eq("id", userId).maybeSingle(),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 500 }),
      ]);

      if (userRes.error || !userRes.data?.user) {
        return json({ error: "Customer not found" }, 404);
      }

      const email = userRes.data.user.email ?? "";
      const { data: userOrders } = await adminClient
        .from("orders")
        .select("*")
        .or(email ? `user_id.eq.${userId},customer_email.eq.${email}` : `user_id.eq.${userId}`)
        .order("created_at", { ascending: false })
        .limit(100);

      const sessions = (sessionsRes.data ?? []).filter(
        (s: Record<string, unknown>) => s.user_id === userId
      );

      return json({
        customer: {
          ...sanitizeUser(userRes.data.user as unknown as Record<string, unknown>),
          profile: profileRes.data ?? null,
        },
        orders: userOrders ?? [],
        sessions,
      });
    }

    if (action === "auth-monitor") {
      const [usersRes, sessionsRes, auditRes, customLogsRes] = await Promise.all([
        adminClient.auth.admin.listUsers({ page: 1, perPage: 500 }),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 200 }),
        adminClient.rpc("admin_get_auth_audit_logs", { p_limit: 200 }),
        adminClient.from("auth_activity_logs").select("*").order("created_at", { ascending: false }).limit(200),
      ]);

      const users = (usersRes.data?.users ?? []).map((u) =>
        sanitizeUser(u as unknown as Record<string, unknown>)
      );

      return json({
        users,
        sessions: sessionsRes.data ?? [],
        audit_logs: auditRes.data ?? [],
        activity_logs: customLogsRes.data ?? [],
        failed_logins_note:
          "Successful logins, registrations, logouts, failed customer login attempts, and denied admin attempts are logged in auth_activity_logs and never store passwords or tokens.",
      });
    }

    if (action === "database-table") {
      const table = typeof body.table === "string" ? body.table.trim() : "";
      if (!ALLOWED_DB_TABLES.has(table)) {
        return json({ error: "Table not allowed" }, 400);
      }
      const page = Math.max(1, Number(body.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(body.page_size) || 25));
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;
      const search = typeof body.search === "string" ? body.search.trim().toLowerCase() : "";

      const { data, count, error } = await adminClient
        .from(table)
        .select("*", { count: "exact" })
        .order("id", { ascending: false })
        .range(from, to);

      if (error) return json({ error: error.message }, 500);

      let rows = data ?? [];
      if (search) {
        rows = rows.filter((row: Record<string, unknown>) =>
          JSON.stringify(row).toLowerCase().includes(search)
        );
      }

      return json({
        table,
        rows,
        total: count ?? rows.length,
        page,
        page_size: pageSize,
      });
    }

    if (action === "update-product") {
      const id = Number(body.id);
      if (!Number.isInteger(id) || id <= 0) return json({ error: "Invalid product id" }, 400);
      const patch: Record<string, unknown> = {};
      if (typeof body.name === "string" && body.name.trim()) patch.name = body.name.trim();
      if (typeof body.price === "number" && body.price >= 0) patch.price = body.price;
      if (typeof body.is_active === "boolean") patch.is_active = body.is_active;
      if (Object.keys(patch).length === 0) return json({ error: "No valid fields to update" }, 400);

      const { data, error } = await adminClient
        .from("products")
        .update(patch)
        .eq("id", id)
        .select("*")
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, product: data });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (err) {
    console.error("admin-api error:", err);
    return json({ error: err instanceof Error ? err.message : "Internal server error" }, 500);
  }
});
