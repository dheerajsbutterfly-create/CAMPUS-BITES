import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ALLOWED_ORDER_STATUSES = new Set([
  "Preparing",
  "Processing",
  "Shipped",
  "Delivered",
  "Cancelled",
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
      // fall back below
    }
  }
  return Deno.env.get(fallbackEnvName) ?? "";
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

    // Strict server-side admin allowlist check
    const { data: adminRow, error: adminErr } = await adminClient
      .from("admin_users")
      .select("user_id, email, role, created_at")
      .eq("user_id", caller.id)
      .maybeSingle();

    if (adminErr) {
      console.error("admin_users lookup failed:", adminErr.message);
      return json({ error: "Authorization check failed" }, 500);
    }

    if (!adminRow) {
      await adminClient.from("auth_activity_logs").insert({
        user_id: caller.id,
        email: caller.email ?? null,
        event_type: "admin_login_denied",
        details: { reason: "not_in_admin_users" },
      });
      return json({ error: "Access denied: not an authorized admin account" }, 403);
    }

    const body = await req.json().catch(() => ({}));
    const action = typeof body?.action === "string" ? body.action : "";

    if (action === "verify-admin") {
      return json({
        ok: true,
        admin: {
          user_id: adminRow.user_id,
          email: adminRow.email,
          role: adminRow.role,
          created_at: adminRow.created_at,
        },
      });
    }

    if (action === "dashboard") {
      const [ordersRes, usersRes, paymentsRes, logsRes, sessionsRes] = await Promise.all([
        adminClient.from("orders").select("*").order("created_at", { ascending: false }).limit(200),
        adminClient.auth.admin.listUsers({ page: 1, perPage: 200 }),
        adminClient.from("payments").select("*").order("created_at", { ascending: false }).limit(200),
        adminClient.from("auth_activity_logs").select("*").order("created_at", { ascending: false }).limit(20),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 200 }),
      ]);

      const orders = ordersRes.data ?? [];
      const users = usersRes.data?.users ?? [];
      const payments = paymentsRes.data ?? [];
      const logs = logsRes.data ?? [];
      const sessions = sessionsRes.data ?? [];

      let revenue = 0;
      let pendingPayments = 0;
      let completedPayments = 0;
      let failedPayments = 0;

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
        if (status === "Paid") {
          revenue += amt;
          completedPayments += 1;
        } else if (status === "Failed") {
          failedPayments += 1;
        } else if (status === "Pending") {
          pendingPayments += 1;
        }

        const dayKey = o.created_at ? String(o.created_at).slice(0, 10) : "";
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
          revenue,
          registered_users: users.length,
          active_users: activeUsers,
          pending_payments: pendingPayments,
          completed_payments: completedPayments,
          failed_payments: failedPayments,
          payment_transactions: payments.length,
        },
        chart: Array.from(dayBuckets.values()),
        recent_orders: orders.slice(0, 8),
        recent_activity: [
          ...logs.slice(0, 10).map((l: Record<string, unknown>) => ({
            type: l.event_type,
            label: `${l.email ?? "Unknown"} — ${String(l.event_type).replace(/_/g, " ")}`,
            created_at: l.created_at,
          })),
          ...users
            .slice()
            .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
            .slice(0, 5)
            .map((u) => ({
              type: "registered",
              label: `${u.email ?? u.phone ?? u.id} registered`,
              created_at: u.created_at,
            })),
        ]
          .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
          .slice(0, 10),
        gateway_configured: false,
      });
    }

    if (action === "orders") {
      const search = typeof body.search === "string" ? body.search.trim().toLowerCase() : "";
      const orderStatus = typeof body.order_status === "string" ? body.order_status.trim() : "";
      const paymentStatus = typeof body.payment_status === "string" ? body.payment_status.trim() : "";

      let query = adminClient.from("orders").select("*").order("created_at", { ascending: false }).limit(500);
      if (orderStatus && orderStatus !== "ALL") query = query.eq("order_status", orderStatus);
      if (paymentStatus && paymentStatus !== "ALL") query = query.eq("payment_status", paymentStatus);

      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);

      let rows = data ?? [];
      if (search) {
        rows = rows.filter((o: Record<string, unknown>) => {
          const hay = [
            o.id,
            o.order_code,
            o.customer_name,
            o.phone,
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
            transaction_id: p.transaction_id ?? `PAY-${p.id}`,
            order_id: p.order_id,
            order_code: ord?.order_code ?? null,
            customer_name: ord?.customer_name ?? null,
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
            order_id: o.id,
            order_code: o.order_code ?? null,
            customer_name: o.customer_name ?? null,
            amount: Number(o.total_amount ?? 0),
            payment_method: o.payment_method,
            payment_status: o.payment_status,
            provider: "unverified_order_record",
            utr_number: o.utr_number ?? null,
            verified_by: null,
            verified_at: null,
            notes: "No payment gateway record linked yet.",
            created_at: o.created_at,
          })),
      ].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));

      return json({
        payments: normalized,
        gateway_configured: false,
        gateway_message:
          "No external payment gateway API (e.g. Razorpay, Stripe, PhonePe) is connected to this Supabase project. Orders currently use direct UPI deep links or Pay at Counter. Admins can record audited manual verification after confirming bank/UPI receipt.",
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

      const txId = utrNumber || `MANUAL-${ord.order_code ?? orderId}-${Date.now()}`;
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
          verified_by: caller.id,
          verified_at: new Date().toISOString(),
          notes: note || `Updated to ${nextStatus} by admin ${caller.email ?? caller.id}`,
          raw_metadata: {
            gateway_configured: false,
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

    if (action === "customers") {
      const [usersRes, profilesRes, ordersRes, sessionsRes] = await Promise.all([
        adminClient.auth.admin.listUsers({ page: 1, perPage: 200 }),
        adminClient.from("profiles").select("*").limit(500),
        adminClient.from("orders").select("id, user_id, customer_name, total_amount, payment_status, order_status, created_at").limit(1000),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 500 }),
      ]);

      const users = usersRes.data?.users ?? [];
      const profiles = profilesRes.data ?? [];
      const orders = ordersRes.data ?? [];
      const sessions = sessionsRes.data ?? [];

      const profileMap = new Map(profiles.map((p: Record<string, unknown>) => [p.id, p]));
      const ordersByUser = new Map<string, Record<string, unknown>[]>();
      for (const o of orders) {
        if (!o.user_id) continue;
        const arr = ordersByUser.get(o.user_id) ?? [];
        arr.push(o);
        ordersByUser.set(o.user_id, arr);
      }

      const activeSessionsByUser = new Map<string, number>();
      for (const s of sessions) {
        if (!s.is_active || !s.user_id) continue;
        activeSessionsByUser.set(s.user_id, (activeSessionsByUser.get(s.user_id) ?? 0) + 1);
      }

      const customers = users.map((u) => {
        const clean = sanitizeUser(u as unknown as Record<string, unknown>);
        const prof = profileMap.get(u.id) as Record<string, unknown> | undefined;
        const userOrders = ordersByUser.get(u.id) ?? [];
        const totalSpent = userOrders
          .filter((o) => o.payment_status === "Paid")
          .reduce((acc, o) => acc + Number(o.total_amount ?? 0), 0);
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

      const [userRes, profileRes, ordersRes, sessionsRes] = await Promise.all([
        adminClient.auth.admin.getUserById(userId),
        adminClient.from("profiles").select("*").eq("id", userId).maybeSingle(),
        adminClient.from("orders").select("*").eq("user_id", userId).order("created_at", { ascending: false }).limit(100),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 500 }),
      ]);

      if (userRes.error || !userRes.data?.user) {
        return json({ error: "Customer not found" }, 404);
      }

      const sessions = (sessionsRes.data ?? []).filter(
        (s: Record<string, unknown>) => s.user_id === userId
      );

      return json({
        customer: {
          ...sanitizeUser(userRes.data.user as unknown as Record<string, unknown>),
          profile: profileRes.data ?? null,
        },
        orders: ordersRes.data ?? [],
        sessions,
      });
    }

    if (action === "auth-monitor") {
      const [usersRes, sessionsRes, auditRes, customLogsRes] = await Promise.all([
        adminClient.auth.admin.listUsers({ page: 1, perPage: 200 }),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 200 }),
        adminClient.rpc("admin_get_auth_audit_logs", { p_limit: 200 }),
        adminClient.from("auth_activity_logs").select("*").order("created_at", { ascending: false }).limit(200),
      ]);

      const users = (usersRes.data?.users ?? []).map((u) =>
        sanitizeUser(u as unknown as Record<string, unknown>)
      );
      const sessions = sessionsRes.data ?? [];
      const auditLogs = auditRes.data ?? [];
      const customLogs = customLogsRes.data ?? [];

      return json({
        users,
        sessions,
        audit_logs: auditLogs,
        activity_logs: customLogs,
        failed_logins_note:
          "Supabase Auth audit_log_entries records successful auth events and admin actions; failed password attempts are not stored in auth.audit_log_entries by default on all tiers and are shown if logged in auth_activity_logs.",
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
