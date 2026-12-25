import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const ALLOWED_STALL_STATUSES = new Set(["pending", "accepted", "rejected", "cancelled", "paid"]);
const VALID_STATUS_TRANSITIONS: Record<string, Set<string>> = {
  pending: new Set(["accepted", "rejected", "cancelled"]),
  accepted: new Set(["paid"]),
  rejected: new Set([]),
  cancelled: new Set([]),
  paid: new Set([]),
};

function canTransitionStatus(fromStatus: string, toStatus: string): boolean {
  const from = String(fromStatus || "").toLowerCase();
  const to = String(toStatus || "").toLowerCase();
  if (from === to) return true;
  return VALID_STATUS_TRANSITIONS[from]?.has(to) ?? false;
}

const ALLOWED_ORDER_STATUSES = new Set([
  "Order received",
  "Preparing",
  "Ready for pickup",
  "Completed",
  "Cancelled",
  "Processing",
  "Shipped",
  "Delivered",
  "pending",
  "accepted",
  "rejected",
  "cancelled",
  "paid",
]);
const ALLOWED_PAYMENT_STATUSES = new Set(["Paid", "Pending", "Failed", "Refunded"]);
const ALLOWED_DB_TABLES = new Set([
  "profiles",
  "products",
  "orders",
  "order_items",
  "payments",
  "payment_settings",
  "settings",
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

function getIstDayBounds(now = new Date()) {
  const dateIst = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const startMs = Date.parse(`${dateIst}T00:00:00+05:30`);
  const endMs = startMs + 24 * 60 * 60 * 1000;
  return {
    dateIst,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
  };
}

function buildUpiUrl(upiId: string, stallName: string, amount: number, orderNo: number) {
  if (!upiId) return null;
  const pn = stallName || "CAMPUS BITES";
  const am = Number(amount || 0).toFixed(2);
  return `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(pn)}&am=${am}&cu=INR&tn=${encodeURIComponent(`Order #${orderNo}`)}`;
}

async function broadcastOrderStatus(
  supabaseUrl: string,
  secretKey: string,
  clientToken: string,
  payload: Record<string, unknown>
) {
  try {
    await fetch(`${supabaseUrl}/realtime/v1/api/broadcast`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": secretKey,
        "Authorization": `Bearer ${secretKey}`,
      },
      body: JSON.stringify({
        messages: [
          {
            topic: `order-status:${clientToken}`,
            event: "status_change",
            payload,
          },
        ],
      }),
    });
  } catch (err) {
    console.warn("Realtime broadcast warning:", err);
  }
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
        adminClient.from("settings").select("*").eq("id", 1).maybeSingle(),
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
        const amt = Number(o.total ?? o.total_amount ?? 0);
        const pStatus = String(o.payment_status ?? "Pending");
        const stallStatus = String(o.status ?? "").toLowerCase();
        const isPaid = pStatus === "Paid" || stallStatus === "paid";
        const isFailed = pStatus === "Failed" || stallStatus === "rejected";
        const dayKey = o.created_at ? String(o.created_at).slice(0, 10) : "";
        if (dayKey === todayKey) todaysOrders += 1;

        if (isPaid) {
          revenue += amt;
          completedPayments += 1;
        } else if (isFailed) {
          failedPayments += 1;
        } else if (pStatus === "Refunded") {
          refundedPayments += 1;
        } else {
          pendingPayments += 1;
        }

        if (dayBuckets.has(dayKey)) {
          const b = dayBuckets.get(dayKey)!;
          b.orders += 1;
          if (isPaid) b.revenue += amt;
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
            label: `${l.email ?? "Guest"} — ${String(l.event_type).replace(/_/g, " ")}`,
            created_at: l.created_at,
          })),
          ...orders.slice(0, 6).map((o: Record<string, unknown>) => ({
            type: "order",
            label: `Order #${o.order_no ?? o.id} (${o.status ?? "pending"}) — ₹${Number(o.total ?? o.total_amount ?? 0)}`,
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
      const search = typeof body?.search === "string" ? body.search.trim().toLowerCase() : "";
      const orderStatus = typeof body?.order_status === "string" ? body.order_status.trim() : "";
      const paymentStatus = typeof body?.payment_status === "string" ? body.payment_status.trim() : "";
      const statusFilter = typeof body?.status === "string" ? body.status.trim() : "";
      const dateFilter = typeof body?.date_filter === "string" ? body.date_filter.trim() : "ALL";

      let query = adminClient.from("orders").select("*").order("created_at", { ascending: false }).limit(500);
      if (statusFilter && statusFilter !== "ALL") query = query.eq("status", statusFilter);
      if (orderStatus && orderStatus !== "ALL") query = query.eq("order_status", orderStatus);
      if (paymentStatus && paymentStatus !== "ALL") query = query.eq("payment_status", paymentStatus);

      if (dateFilter === "TODAY") {
        const d = new Date();
        d.setUTCHours(0, 0, 0, 0);
        query = query.gte("created_at", d.toISOString());
      } else if (dateFilter === "7D") {
        query = query.gte("created_at", new Date(Date.now() - 7 * 86400_000).toISOString());
      } else if (dateFilter === "30D") {
        query = query.gte("created_at", new Date(Date.now() - 30 * 86400_000).toISOString());
      }

      const [ordersRes, settingsRes] = await Promise.all([
        query,
        adminClient.from("settings").select("upi_id, stall_name, updated_at").eq("id", 1).maybeSingle(),
      ]);

      if (ordersRes.error) return json({ error: ordersRes.error.message }, 500);
      const settings = settingsRes.data ?? { upi_id: "", stall_name: "CAMPUS BITES" };

      let rows = (ordersRes.data ?? []).map((o: Record<string, unknown>) => ({
        ...o,
        order_no: o.order_no ?? o.id,
        subtotal: Number(o.subtotal ?? o.total ?? o.total_amount ?? 0),
        discount_amount: Number(o.discount_amount ?? 0),
        total: Number(o.total ?? o.total_amount ?? 0),
        total_amount: Number(o.total_amount ?? o.total ?? 0),
        status: o.status ?? "pending",
        archived_at: o.archived_at ?? null,
        upi_url:
          o.status === "accepted"
            ? buildUpiUrl(
                String(settings.upi_id ?? ""),
                String(settings.stall_name ?? "CAMPUS BITES"),
                Number(o.total ?? o.total_amount ?? 0),
                Number(o.order_no ?? o.id)
              )
            : null,
      }));

      if (search) {
        rows = rows.filter((o: Record<string, unknown>) =>
          [o.id, o.order_no, o.order_code, o.customer_name, o.customer_email, o.phone, o.utr_number, JSON.stringify(o.items ?? [])]
            .join(" ")
            .toLowerCase()
            .includes(search)
        );
      }

      return json({ orders: rows, settings });
    }

    if (action === "order-detail") {
      const orderId = Number(body?.order_id);
      if (!Number.isInteger(orderId) || orderId <= 0) return json({ error: "Invalid order_id" }, 400);

      const [orderRes, itemsRes, paymentsRes] = await Promise.all([
        adminClient.from("orders").select("*").eq("id", orderId).single(),
        adminClient.from("order_items").select("*").eq("order_id", orderId).order("id", { ascending: true }),
        adminClient.from("payments").select("*").eq("order_id", orderId).order("created_at", { ascending: false }),
      ]);
      if (orderRes.error || !orderRes.data) return json({ error: "Order not found" }, 404);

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

    if (action === "set-order-status") {
      const orderId = Number(body?.order_id);
      const nextStatus = typeof body?.status === "string" ? body.status.trim().toLowerCase() : "";
      if (!Number.isInteger(orderId) || orderId <= 0) return json({ error: "Invalid order_id" }, 400);
      if (!ALLOWED_STALL_STATUSES.has(nextStatus)) {
        return json({ error: "Invalid status. Must be pending, accepted, rejected, cancelled, or paid." }, 400);
      }

      const { data: currentOrder, error: curErr } = await adminClient
        .from("orders")
        .select("id, order_no, status")
        .eq("id", orderId)
        .maybeSingle();
      if (curErr || !currentOrder) return json({ error: "Order not found" }, 404);

      if (!canTransitionStatus(String(currentOrder.status), nextStatus)) {
        return json(
          { error: `Invalid status change: Order #${currentOrder.order_no} cannot move from "${currentOrder.status}" to "${nextStatus}".` },
          409
        );
      }

      const patch: Record<string, unknown> = { status: nextStatus };
      if (nextStatus === "pending") {
        patch.order_status = "Order received";
        patch.payment_status = "Pending";
      } else if (nextStatus === "accepted") {
        patch.order_status = "Preparing";
        patch.payment_status = "Pending";
      } else if (nextStatus === "rejected" || nextStatus === "cancelled") {
        patch.order_status = "Cancelled";
        patch.payment_status = "Failed";
      } else if (nextStatus === "paid") {
        patch.order_status = "Completed";
        patch.payment_status = "Paid";
      }

      const { data: updated, error } = await adminClient
        .from("orders")
        .update(patch)
        .eq("id", orderId)
        .select("id, order_no, customer_name, payment_method, items, subtotal, discount_amount, total, status, created_at, archived_at, client_token")
        .single();

      if (error || !updated) return json({ error: error?.message ?? "Order not found" }, 400);

      if (updated.client_token) {
        await broadcastOrderStatus(supabaseUrl, secretKey, String(updated.client_token), {
          order_no: updated.order_no,
          status: updated.status,
          total: Number(updated.total),
          updated_at: new Date().toISOString(),
        });
      }

      let upi = null;
      if (nextStatus === "accepted") {
        const { data: settings } = await adminClient
          .from("settings")
          .select("upi_id, stall_name")
          .eq("id", 1)
          .maybeSingle();
        const upiId = String(settings?.upi_id ?? "").trim();
        const stallName = String(settings?.stall_name ?? "CAMPUS BITES").trim() || "CAMPUS BITES";
        upi = {
          upi_id: upiId,
          stall_name: stallName,
          upi_url: buildUpiUrl(upiId, stallName, Number(updated.total), Number(updated.order_no)),
        };
      }

      return json({
        ok: true,
        order: {
          id: updated.id,
          order_no: updated.order_no,
          customer_name: updated.customer_name || "Guest",
          payment_method: updated.payment_method || "PAY_AT_COUNTER",
          items: updated.items,
          subtotal: Number(updated.subtotal ?? updated.total ?? 0),
          discount_amount: Number(updated.discount_amount ?? 0),
          total: Number(updated.total),
          status: updated.status,
          archived_at: updated.archived_at ?? null,
          created_at: updated.created_at,
        },
        upi,
      });
    }

    if (action === "update-order-status") {
      const orderId = Number(body?.order_id);
      const nextStatus = typeof body?.order_status === "string" ? body.order_status.trim() : "";
      if (!Number.isInteger(orderId) || orderId <= 0) return json({ error: "Invalid order_id" }, 400);
      if (!ALLOWED_ORDER_STATUSES.has(nextStatus)) return json({ error: "Invalid order status" }, 400);

      const { data: currentOrder, error: curErr } = await adminClient
        .from("orders")
        .select("id, order_no, status")
        .eq("id", orderId)
        .maybeSingle();
      if (curErr || !currentOrder) return json({ error: "Order not found" }, 404);

      const patch: Record<string, unknown> = { order_status: nextStatus };
      const low = nextStatus.toLowerCase();
      if (low === "cancelled") patch.status = "cancelled";
      else if (low === "rejected") patch.status = "rejected";
      else if (low === "preparing" || low === "ready for pickup" || low === "accepted") patch.status = "accepted";
      else if (low === "completed" || low === "paid") patch.status = "paid";
      else if (low === "order received" || low === "pending") patch.status = "pending";

      if (patch.status && !canTransitionStatus(String(currentOrder.status), String(patch.status))) {
        return json(
          { error: `Invalid status change: Order #${currentOrder.order_no} cannot move from "${currentOrder.status}" to "${patch.status}".` },
          409
        );
      }

      const { data, error } = await adminClient
        .from("orders")
        .update(patch)
        .eq("id", orderId)
        .select("*")
        .single();
      if (error) return json({ error: error.message }, 400);

      if (data?.client_token && patch.status) {
        await broadcastOrderStatus(supabaseUrl, secretKey, String(data.client_token), {
          order_no: data.order_no,
          status: data.status,
          total: Number(data.total ?? data.total_amount ?? 0),
          updated_at: new Date().toISOString(),
        });
      }
      return json({ ok: true, order: data });
    }

    if (action === "archive-order" || action === "unarchive-order") {
      const orderId = Number(body?.order_id);
      if (!Number.isInteger(orderId) || orderId <= 0) return json({ error: "Invalid order_id" }, 400);
      const archivedAt = action === "archive-order" ? new Date().toISOString() : null;
      const { data, error } = await adminClient
        .from("orders")
        .update({ archived_at: archivedAt })
        .eq("id", orderId)
        .select("id, order_no, status, archived_at")
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, archived: Boolean(archivedAt), order: data });
    }

    if (action === "delete-order") {
      const orderId = Number(body?.order_id);
      if (!Number.isInteger(orderId) || orderId <= 0) return json({ error: "Invalid order_id" }, 400);

      const { data: ord, error: fetchErr } = await adminClient
        .from("orders")
        .select("id, order_no, status, payment_status")
        .eq("id", orderId)
        .maybeSingle();
      if (fetchErr || !ord) return json({ error: "Order not found" }, 404);

      // Never permanently delete paid orders — archive them so revenue totals remain intact.
      if (ord.status === "paid" || ord.payment_status === "Paid") {
        const { data: archived, error: archErr } = await adminClient
          .from("orders")
          .update({ archived_at: new Date().toISOString() })
          .eq("id", orderId)
          .select("id, order_no, status, archived_at")
          .single();
        if (archErr) return json({ error: archErr.message }, 400);
        return json({ ok: true, archived: true, order: archived, message: "Paid orders are archived instead of deleted to preserve revenue totals." });
      }

      const { error } = await adminClient.from("orders").delete().eq("id", orderId);
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, deleted_id: orderId });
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
            order_id: p.order_id,
            order_code: ord?.order_code ?? (ord?.order_no ? `#${ord.order_no}` : null),
            customer_name: p.customer_name ?? ord?.customer_name ?? "Guest",
            customer_email: p.customer_email ?? ord?.customer_email ?? null,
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
            transaction_id: o.utr_number ? String(o.utr_number) : `ORD-${o.order_no ?? o.id}`,
            order_id: o.id,
            order_code: o.order_code ?? `#${o.order_no ?? o.id}`,
            customer_name: o.customer_name ?? "Guest",
            customer_email: o.customer_email ?? null,
            amount: Number(o.total ?? o.total_amount ?? 0),
            payment_method: o.payment_method ?? "PAY_AT_COUNTER",
            payment_status: o.status === "paid" ? "Paid" : o.status === "rejected" ? "Failed" : (o.payment_status ?? "Pending"),
            provider: "counter_upi",
            utr_number: o.utr_number ?? null,
            verified_by: null,
            verified_at: null,
            notes: "Pay at counter / manual UPI.",
            created_at: o.created_at,
          })),
      ].sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));

      return json({
        payments: normalized,
        gateway: gatewayFlags,
        gateway_configured: gatewayFlags.any_gateway_configured,
        gateway_message:
          "Stall counter mode active: admin marks orders as Paid after verifying payment on their phone.",
      });
    }

    if (action === "verify-payment") {
      const orderId = Number(body?.order_id);
      const nextStatus = typeof body?.payment_status === "string" ? body.payment_status.trim() : "";
      const utrNumber = typeof body?.utr_number === "string" ? body.utr_number.trim() : "";
      const note = typeof body?.note === "string" ? body.note.trim() : "";
      if (!Number.isInteger(orderId) || orderId <= 0) return json({ error: "Invalid order_id" }, 400);
      if (!ALLOWED_PAYMENT_STATUSES.has(nextStatus)) return json({ error: "Invalid payment_status" }, 400);

      const { data: ord, error: ordErr } = await adminClient.from("orders").select("*").eq("id", orderId).single();
      if (ordErr || !ord) return json({ error: "Order not found" }, 404);

      const txId = utrNumber || `MANUAL-${ord.order_no ?? orderId}-${Date.now()}`;
      const { data: paymentRow } = await adminClient
        .from("payments")
        .insert({
          transaction_id: txId,
          order_id: orderId,
          amount: Number(ord.total ?? ord.total_amount ?? 0),
          payment_method: ord.payment_method ?? "PAY_AT_COUNTER",
          payment_status: nextStatus,
          provider: "manual_admin_verification",
          utr_number: utrNumber || ord.utr_number || null,
          customer_name: ord.customer_name ?? "Guest",
          customer_email: ord.customer_email ?? null,
          verified_by: caller.id,
          verified_at: new Date().toISOString(),
          notes: note || `Updated to ${nextStatus} by admin ${caller.email ?? caller.id}`,
        })
        .select("*")
        .single();

      const orderPatch: Record<string, unknown> = { payment_status: nextStatus };
      const desiredStatus = nextStatus === "Paid" ? "paid" : nextStatus === "Failed" ? "rejected" : null;
      if (desiredStatus && canTransitionStatus(String(ord.status), desiredStatus)) {
        orderPatch.status = desiredStatus;
      } else if (desiredStatus && String(ord.status) !== desiredStatus) {
        return json(
          { error: `Invalid status change: Order #${ord.order_no ?? orderId} cannot move from "${ord.status}" to "${desiredStatus}".` },
          409
        );
      }
      if (utrNumber) orderPatch.utr_number = utrNumber;

      const { data: updatedOrder, error: updErr } = await adminClient
        .from("orders")
        .update(orderPatch)
        .eq("id", orderId)
        .select("*")
        .single();
      if (updErr) return json({ error: updErr.message }, 400);

      if (updatedOrder?.client_token && orderPatch.status) {
        await broadcastOrderStatus(supabaseUrl, secretKey, String(updatedOrder.client_token), {
          order_no: updatedOrder.order_no,
          status: updatedOrder.status,
          total: Number(updatedOrder.total ?? updatedOrder.total_amount ?? 0),
          updated_at: new Date().toISOString(),
        });
      }

      return json({ ok: true, payment: paymentRow, order: updatedOrder });
    }

    if (action === "get-settings" || action === "get-payment-settings") {
      const [sRes, psRes] = await Promise.all([
        adminClient.from("settings").select("id, upi_id, stall_name, updated_at").eq("id", 1).maybeSingle(),
        adminClient.from("payment_settings").select("*").eq("id", 1).maybeSingle(),
      ]);
      const s = sRes.data ?? { id: 1, upi_id: psRes.data?.upi_id ?? "", stall_name: psRes.data?.merchant_name ?? "CAMPUS BITES" };
      const ps = psRes.data ?? {
        id: 1,
        upi_id: s.upi_id,
        merchant_name: s.stall_name,
        qr_code_url: "",
        upi_enabled: true,
        pay_at_counter_enabled: true,
        delivery_charge: 0,
        active_gateway: "none",
        gateway_enabled: false,
      };
      return json({
        settings: action === "get-settings" ? s : { ...ps, upi_id: s.upi_id || ps.upi_id, merchant_name: s.stall_name || ps.merchant_name, stall_name: s.stall_name },
        gateway: gatewayFlags,
      });
    }

    if (action === "update-settings" || action === "update-payment-settings") {
      const upiId = typeof body?.upi_id === "string" ? body.upi_id.trim() : "";
      const stallName =
        (typeof body?.stall_name === "string" && body.stall_name.trim()) ||
        (typeof body?.merchant_name === "string" && body.merchant_name.trim()) ||
        "CAMPUS BITES";

      if (upiId && !isValidUpiId(upiId)) {
        return json({ error: "Invalid UPI ID format (expected format like name@ybl)." }, 400);
      }

      const { data: savedSettings, error: sErr } = await adminClient
        .from("settings")
        .upsert({ id: 1, upi_id: upiId, stall_name: stallName, updated_by: caller.id })
        .select("id, upi_id, stall_name, updated_at")
        .single();
      if (sErr) return json({ error: sErr.message }, 400);

      const psPatch: Record<string, unknown> = {
        id: 1,
        upi_id: upiId,
        merchant_name: stallName,
        updated_by: caller.id,
      };
      if (typeof body?.qr_code_url === "string") psPatch.qr_code_url = body.qr_code_url.trim();
      if (typeof body?.upi_enabled === "boolean") psPatch.upi_enabled = body.upi_enabled;
      if (typeof body?.pay_at_counter_enabled === "boolean") psPatch.pay_at_counter_enabled = body.pay_at_counter_enabled;
      if (body?.delivery_charge !== undefined) psPatch.delivery_charge = Math.max(0, Number(body.delivery_charge || 0));
      if (["none", "razorpay", "phonepe"].includes(String(body?.active_gateway))) {
        psPatch.active_gateway = String(body.active_gateway);
        psPatch.gateway_enabled = Boolean(body?.gateway_enabled) && psPatch.active_gateway !== "none";
      }

      const { data: savedPs } = await adminClient
        .from("payment_settings")
        .upsert(psPatch)
        .select("*")
        .single();

      return json({
        ok: true,
        settings: action === "update-settings" ? savedSettings : { ...(savedPs ?? {}), ...savedSettings },
        gateway: gatewayFlags,
      });
    }

    if (action === "customers") {
      const [usersRes, profilesRes, ordersRes, sessionsRes] = await Promise.all([
        adminClient.auth.admin.listUsers({ page: 1, perPage: 500 }),
        adminClient.from("profiles").select("*").limit(500),
        adminClient.from("orders").select("id, user_id, customer_email, total, total_amount, payment_status, status, created_at").limit(1000),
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
          .filter((o: Record<string, unknown>) => o.payment_status === "Paid" || o.status === "paid")
          .reduce((acc: number, o: Record<string, unknown>) => acc + Number(o.total ?? o.total_amount ?? 0), 0);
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
      const userId = typeof body?.user_id === "string" ? body.user_id.trim() : "";
      if (!userId) return json({ error: "user_id is required" }, 400);

      const [userRes, profileRes, sessionsRes] = await Promise.all([
        adminClient.auth.admin.getUserById(userId),
        adminClient.from("profiles").select("*").eq("id", userId).maybeSingle(),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 500 }),
      ]);
      if (userRes.error || !userRes.data?.user) return json({ error: "Customer not found" }, 404);

      const email = userRes.data.user.email ?? "";
      const { data: userOrders } = await adminClient
        .from("orders")
        .select("*")
        .or(email ? `user_id.eq.${userId},customer_email.eq.${email}` : `user_id.eq.${userId}`)
        .order("created_at", { ascending: false })
        .limit(100);

      return json({
        customer: {
          ...sanitizeUser(userRes.data.user as unknown as Record<string, unknown>),
          profile: profileRes.data ?? null,
        },
        orders: userOrders ?? [],
        sessions: (sessionsRes.data ?? []).filter((s: Record<string, unknown>) => s.user_id === userId),
      });
    }

    if (action === "auth-monitor") {
      const [usersRes, sessionsRes, auditRes, customLogsRes] = await Promise.all([
        adminClient.auth.admin.listUsers({ page: 1, perPage: 500 }),
        adminClient.rpc("admin_get_auth_sessions", { p_limit: 200 }),
        adminClient.rpc("admin_get_auth_audit_logs", { p_limit: 200 }),
        adminClient.from("auth_activity_logs").select("*").order("created_at", { ascending: false }).limit(200),
      ]);
      return json({
        users: (usersRes.data?.users ?? []).map((u) => sanitizeUser(u as unknown as Record<string, unknown>)),
        sessions: sessionsRes.data ?? [],
        audit_logs: auditRes.data ?? [],
        activity_logs: customLogsRes.data ?? [],
        failed_logins_note:
          "Successful logins, registrations, logouts, failed attempts, and denied admin attempts are logged without passwords or tokens.",
      });
    }

    if (action === "database-table") {
      const table = typeof body?.table === "string" ? body.table.trim() : "";
      if (!ALLOWED_DB_TABLES.has(table)) return json({ error: "Table not allowed" }, 400);
      const page = Math.max(1, Number(body?.page) || 1);
      const pageSize = Math.min(100, Math.max(1, Number(body?.page_size) || 25));
      const from = (page - 1) * pageSize;
      const to = from + pageSize - 1;
      const search = typeof body?.search === "string" ? body.search.trim().toLowerCase() : "";

      const { data, count, error } = await adminClient
        .from(table)
        .select("*", { count: "exact" })
        .order("id", { ascending: false })
        .range(from, to);

      if (error) return json({ error: error.message }, 500);
      let rows = data ?? [];
      if (search) rows = rows.filter((row: Record<string, unknown>) => JSON.stringify(row).toLowerCase().includes(search));

      return json({ table, rows, total: count ?? rows.length, page, page_size: pageSize });
    }

    if (action === "products") {
      const { data: products, error } = await adminClient
        .from("products")
        .select("id, slug, name, price, image_url, accent_color, is_active, updated_at")
        .order("id", { ascending: true });
      if (error) return json({ error: error.message }, 500);
      return json({ products: products ?? [] });
    }

    if (action === "daily-sales-summary") {
      const { dateIst, startIso, endIso } = getIstDayBounds(new Date());

      // Strictly today's PAID orders in Asia/Kolkata — INCLUDES archived paid orders,
      // EXCLUDES pending, accepted, rejected, and cancelled.
      const { data: paidOrders, error } = await adminClient
        .from("orders")
        .select("id, order_no, total, total_amount, discount_amount, payment_method, items, archived_at, created_at")
        .eq("status", "paid")
        .gte("created_at", startIso)
        .lt("created_at", endIso)
        .order("created_at", { ascending: false });

      if (error) return json({ error: error.message }, 500);

      let paidRevenue = 0;
      let cashTotal = 0;
      let cashOrdersCount = 0;
      let upiTotal = 0;
      let upiOrdersCount = 0;
      let totalComboDiscount = 0;
      let totalItemsSold = 0;
      const itemMap = new Map<string, { product_name: string; quantity: number; revenue: number }>();

      for (const o of paidOrders ?? []) {
        const orderTotal = Number(o.total ?? o.total_amount ?? 0);
        const discount = Number(o.discount_amount ?? 0);
        const isUpi = String(o.payment_method ?? "PAY_AT_COUNTER").toUpperCase() === "UPI";

        paidRevenue += orderTotal;
        totalComboDiscount += discount;
        if (isUpi) {
          upiTotal += orderTotal;
          upiOrdersCount += 1;
        } else {
          cashTotal += orderTotal;
          cashOrdersCount += 1;
        }

        const items = Array.isArray(o.items) ? o.items : [];
        for (const it of items) {
          const name = String(it?.product_name ?? it?.name ?? "Item").trim() || "Item";
          const qty = Math.max(0, Math.floor(Number(it?.quantity ?? it?.qty ?? 0)));
          const lineRev = Number(it?.line_total ?? Number(it?.unit_price ?? 0) * qty);
          if (qty <= 0) continue;
          totalItemsSold += qty;
          const prev = itemMap.get(name) ?? { product_name: name, quantity: 0, revenue: 0 };
          prev.quantity += qty;
          prev.revenue += lineRev;
          itemMap.set(name, prev);
        }
      }

      const itemsSold = Array.from(itemMap.values()).sort(
        (a, b) => b.quantity - a.quantity || a.product_name.localeCompare(b.product_name)
      );

      return json({
        summary: {
          date_ist: dateIst,
          timezone: "Asia/Kolkata",
          window_start_utc: startIso,
          window_end_utc: endIso,
          paid_orders_count: (paidOrders ?? []).length,
          paid_revenue: paidRevenue,
          cash_total: cashTotal,
          cash_orders_count: cashOrdersCount,
          upi_total: upiTotal,
          upi_orders_count: upiOrdersCount,
          total_combo_discount: totalComboDiscount,
          total_items_sold: totalItemsSold,
          items_sold: itemsSold,
        },
      });
    }

    if (action === "update-product") {
      const id = Number(body?.id);
      if (!Number.isInteger(id) || id <= 0) return json({ error: "Invalid product id" }, 400);
      const patch: Record<string, unknown> = {};
      if (typeof body?.name === "string" && body.name.trim()) patch.name = body.name.trim();
      if (typeof body?.price === "number" && body.price >= 0) patch.price = body.price;
      if (typeof body?.is_active === "boolean") patch.is_active = body.is_active;
      if (Object.keys(patch).length === 0) return json({ error: "No valid fields to update" }, 400);

      const { data, error } = await adminClient.from("products").update(patch).eq("id", id).select("*").single();
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true, product: data });
    }

    return json({ error: `Unknown action: ${action}` }, 400);
  } catch (err) {
    console.error("admin-api error:", err);
    return json({ error: err instanceof Error ? err.message : "Internal server error" }, 500);
  }
});
