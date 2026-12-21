(() => {
  const cfg = window.CAMPUS_BITES_CONFIG;
  const supabase = window.supabase.createClient(cfg.supabaseUrl, cfg.supabasePublishableKey);

  const authGate = document.getElementById("auth-gate");
  const appShell = document.getElementById("app-shell");
  const sidebar = document.getElementById("sidebar");
  const sidebarBackdrop = document.getElementById("sidebar-backdrop");
  const menuToggle = document.getElementById("menu-toggle");
  const pageTitle = document.getElementById("page-title");
  const viewRoot = document.getElementById("view-root");
  const modalRoot = document.getElementById("modal-root");
  const toastRoot = document.getElementById("toast-root");
  const adminEmailEl = document.getElementById("admin-email");
  const adminRoleEl = document.getElementById("admin-role");
  const refreshBtn = document.getElementById("refresh-btn");
  const logoutBtn = document.getElementById("logout-btn");
  const navBtns = Array.from(document.querySelectorAll(".nav-btn"));

  let session = null;
  let adminInfo = null;
  let currentView = "overview";
  let revenueChart = null;
  let ordersChart = null;
  let dbState = { table: "orders", page: 1, pageSize: 25, search: "" };
  let orderFilters = { search: "", order_status: "ALL", payment_status: "ALL", date_filter: "ALL" };
  let paymentFilter = "ALL";
  let customerSearch = "";

  const ORDER_STATUSES = ["Order received", "Preparing", "Ready for pickup", "Completed", "Cancelled"];

  const TITLES = {
    overview: "Overview",
    orders: "Orders Management",
    payments: "Payment Management",
    settings: "UPI & Payment Settings",
    customers: "Customers",
    database: "Database Explorer",
    auth: "Auth & Login Monitoring",
  };

  function esc(val) {
    return String(val ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function money(n) {
    const num = Number(n ?? 0);
    return `₹${num.toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  }

  function fmtDate(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function badgeClass(status) {
    const s = String(status ?? "").toLowerCase();
    if (s === "paid" || s === "completed" || s === "delivered" || s === "active" || s === "login_success") return "badge-green";
    if (s === "pending" || s === "order received" || s === "preparing" || s === "processing" || s === "signup") return "badge-amber";
    if (s === "failed" || s === "cancelled" || s === "login_failed" || s === "admin_login_denied") return "badge-red";
    if (s === "ready for pickup" || s === "shipped" || s === "refunded" || s === "order") return "badge-blue";
    return "badge-slate";
  }

  function formatItems(items) {
    if (!Array.isArray(items) || items.length === 0) return "—";
    return items
      .map((it) => `${esc(it?.product_name ?? it?.name ?? it?.title ?? "Item")} × ${esc(it?.quantity ?? it?.qty ?? 1)}`)
      .join(", ");
  }

  function countQty(items) {
    if (!Array.isArray(items)) return "—";
    return items.reduce((acc, it) => acc + Number(it?.quantity ?? it?.qty ?? 1), 0);
  }

  function toast(msg, isError = false) {
    const el = document.createElement("div");
    el.className = `toast${isError ? " error" : ""}`;
    el.textContent = msg;
    toastRoot.innerHTML = "";
    toastRoot.appendChild(el);
    setTimeout(() => { if (toastRoot.contains(el)) el.remove(); }, 3400);
  }

  function loadingHtml(label = "Loading data from Supabase...") {
    return `<div class="loading-state"><div class="spinner"></div><p>${esc(label)}</p></div>`;
  }

  function errorHtml(msg) {
    return `<div class="alert alert-error">${esc(msg)}</div>`;
  }

  async function api(body) {
    const { data: sessionData } = await supabase.auth.getSession();
    if (!sessionData?.session) {
      window.location.replace("/admin/login?reason=unauthorized");
      throw new Error("Session expired");
    }
    session = sessionData.session;

    const res = await fetch(`${cfg.supabaseUrl}/functions/v1/${cfg.adminFunctionName}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": cfg.supabasePublishableKey,
        "Authorization": `Bearer ${session.access_token}`,
      },
      body: JSON.stringify(body),
    });

    const json = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      await supabase.auth.signOut();
      window.location.replace("/admin/login?reason=unauthorized");
      throw new Error(json.error || "Unauthorized");
    }
    if (!res.ok) throw new Error(json.error || `Request failed (${res.status})`);
    return json;
  }

  function closeSidebar() {
    sidebar.classList.remove("open");
    sidebarBackdrop.classList.remove("open");
  }

  menuToggle.addEventListener("click", () => {
    sidebar.classList.toggle("open");
    sidebarBackdrop.classList.toggle("open");
  });
  sidebarBackdrop.addEventListener("click", closeSidebar);

  function closeModal() { modalRoot.innerHTML = ""; }

  function openModal(title, bodyHtml, footHtml = "") {
    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal-card" role="dialog" aria-modal="true">
          <div class="modal-head">
            <h3>${esc(title)}</h3>
            <button class="modal-close" type="button" id="modal-close" aria-label="Close">×</button>
          </div>
          <div class="modal-body">${bodyHtml}</div>
          ${footHtml ? `<div class="modal-foot">${footHtml}</div>` : ""}
        </div>
      </div>
    `;
    document.getElementById("modal-close").addEventListener("click", closeModal);
    document.getElementById("modal-backdrop").addEventListener("click", (e) => {
      if (e.target.id === "modal-backdrop") closeModal();
    });
  }

  function destroyCharts() {
    if (revenueChart) { revenueChart.destroy(); revenueChart = null; }
    if (ordersChart) { ordersChart.destroy(); ordersChart = null; }
  }

  async function openOrderDetailModal(orderId) {
    openModal("Order Details", loadingHtml("Fetching complete order details..."));
    try {
      const det = await api({ action: "order-detail", order_id: orderId });
      const o = det.order;
      const lineItems = det.items.length > 0 ? det.items : (Array.isArray(o.items) ? o.items : []);
      const subtotal = Number(o.subtotal || lineItems.reduce((a, i) => a + Number(i.line_total ?? Number(i.unit_price ?? 0) * Number(i.quantity ?? 1)), 0));
      const delivery = Number(o.delivery_charge ?? 0);

      const resolveImg = (raw) => {
        if (!raw) return "";
        if (/^https?:\/\//i.test(raw)) return raw;
        return `/${String(raw).replace(/^\/+/, "")}`;
      };

      openModal(
        `Order ${o.order_code || "#" + o.id}`,
        `
          <div class="kv-grid">
            <div class="kv-box"><span>Order ID</span><strong class="mono">${esc(o.order_code || "#" + o.id)}</strong></div>
            <div class="kv-box"><span>Placed On</span><strong>${esc(fmtDate(o.created_at))}</strong></div>
            <div class="kv-box"><span>Customer Name</span><strong>${esc(o.customer_name)}</strong></div>
            <div class="kv-box"><span>Email</span><strong>${esc(o.customer_email || det.profile?.email || "—")}</strong></div>
            <div class="kv-box"><span>Phone</span><strong>${esc(o.phone || det.profile?.phone || "—")}</strong></div>
            <div class="kv-box"><span>Delivery Address</span><strong>${esc(o.delivery_address || "Campus Pickup")}</strong></div>
            <div class="kv-box"><span>Order Status</span><strong><span class="badge ${badgeClass(o.order_status)}">${esc(o.order_status)}</span></strong></div>
            <div class="kv-box"><span>Payment Status</span><strong><span class="badge ${badgeClass(o.payment_status)}">${esc(o.payment_status)}</span> (${esc(o.payment_method)})</strong></div>
          </div>

          ${o.notes ? `<div class="alert alert-info" style="font-size:12.5px;"><strong>Customer Note:</strong> ${esc(o.notes)}</div>` : ""}
          ${o.utr_number ? `<div class="alert alert-ok" style="font-size:12.5px;"><strong>UPI / UTR Ref:</strong> <span class="mono">${esc(o.utr_number)}</span></div>` : ""}

          <h4 style="margin:0 0 8px;font-size:13.5px;">Ordered Products (${esc(lineItems.length)})</h4>
          <div class="table-wrap" style="border:1px solid var(--border);border-radius:10px;margin-bottom:14px;">
            <table>
              <thead><tr><th>Product</th><th>Price</th><th>Qty</th><th>Line Total</th></tr></thead>
              <tbody>
                ${lineItems.map((it) => {
                  const name = it.product_name ?? it.name ?? "Item";
                  const img = resolveImg(it.image_url);
                  const unit = Number(it.unit_price ?? 0);
                  const qty = Number(it.quantity ?? 1);
                  const lt = Number(it.line_total ?? unit * qty);
                  return `
                    <tr>
                      <td>
                        <div style="display:flex;align-items:center;gap:10px;">
                          ${img ? `<img src="${esc(img)}" alt="${esc(name)}" style="width:40px;height:40px;object-fit:contain;border-radius:8px;background:#f8fafc;border:1px solid var(--border);">` : ""}
                          <strong>${esc(name)}</strong>
                        </div>
                      </td>
                      <td>${money(unit)}</td>
                      <td>${esc(qty)}</td>
                      <td><strong>${money(lt)}</strong></td>
                    </tr>
                  `;
                }).join("")}
              </tbody>
            </table>
          </div>

          <div class="kv-grid" style="grid-template-columns:repeat(3,minmax(0,1fr));">
            <div class="kv-box"><span>Subtotal</span><strong>${money(subtotal)}</strong></div>
            <div class="kv-box"><span>Delivery</span><strong>${money(delivery)}</strong></div>
            <div class="kv-box"><span>Final Total</span><strong style="color:var(--blue);">${money(o.total_amount)}</strong></div>
          </div>

          <div class="field">
            <label for="od-status">Update Order Status (separate from payment status)</label>
            <select class="select" id="od-status">
              ${ORDER_STATUSES.map((s) => `<option value="${esc(s)}" ${o.order_status === s ? "selected" : ""}>${esc(s)}</option>`).join("")}
            </select>
          </div>

          ${det.payments.length > 0 ? `
            <h4 style="margin:12px 0 8px;font-size:13.5px;">Payment History (${esc(det.payments.length)})</h4>
            <div class="table-wrap" style="border:1px solid var(--border);border-radius:10px;">
              <table>
                <thead><tr><th>Txn / UTR</th><th>Status</th><th>Provider</th><th>Time</th></tr></thead>
                <tbody>
                  ${det.payments.map((p) => `
                    <tr>
                      <td class="mono">${esc(p.gateway_payment_id || p.utr_number || p.transaction_id)}</td>
                      <td><span class="badge ${badgeClass(p.payment_status)}">${esc(p.payment_status)}</span></td>
                      <td style="font-size:12px;">${esc(p.provider)}</td>
                      <td style="font-size:12px;color:var(--muted);">${esc(fmtDate(p.verified_at || p.created_at))}</td>
                    </tr>
                  `).join("")}
                </tbody>
              </table>
            </div>
          ` : ""}
        `,
        `
          <button class="btn btn-secondary" type="button" id="od-close">Close</button>
          <button class="btn btn-primary" type="button" id="od-save-status">Save Order Status</button>
        `
      );

      document.getElementById("od-close").addEventListener("click", closeModal);
      document.getElementById("od-save-status").addEventListener("click", async () => {
        const nextStatus = document.getElementById("od-status").value;
        try {
          await api({ action: "update-order-status", order_id: o.id, order_status: nextStatus });
          toast(`Order ${o.order_code || "#" + o.id} updated to ${nextStatus}`);
          closeModal();
          if (currentView === "orders") renderOrders();
          else if (currentView === "overview") renderOverview();
        } catch (err) {
          toast(err.message, true);
        }
      });
    } catch (err) {
      openModal("Order Details", errorHtml(err.message));
    }
  }

  async function renderOverview() {
    destroyCharts();
    viewRoot.innerHTML = loadingHtml();
    try {
      const data = await api({ action: "dashboard" });
      const s = data.stats;
      const labels = data.chart.map((c) => c.date.slice(5));
      const revData = data.chart.map((c) => c.revenue);
      const ordData = data.chart.map((c) => c.orders);

      viewRoot.innerHTML = `
        ${!data.upi_configured ? `<div class="alert alert-warn"><strong>Business UPI Not Configured:</strong> Go to <strong>UPI &amp; Settings</strong> to set your real UPI ID and QR code. The checkout page will automatically update once saved.</div>` : ""}
        ${!data.gateway_configured ? `<div class="alert alert-info"><strong>Payment Gateway Status:</strong> No Razorpay/PhonePe secret keys are configured yet. Manual UPI transfers remain <strong>Pending</strong> until verified by an admin.</div>` : ""}

        <section class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">Total Orders</div><div class="kpi-value">${esc(s.total_orders)}</div><div class="kpi-sub">All saved orders</div></div>
          <div class="kpi-card"><div class="kpi-label">Today's Orders</div><div class="kpi-value">${esc(s.todays_orders)}</div><div class="kpi-sub">UTC day count</div></div>
          <div class="kpi-card"><div class="kpi-label">Verified Revenue</div><div class="kpi-value">${money(s.revenue)}</div><div class="kpi-sub">Paid orders only</div></div>
          <div class="kpi-card"><div class="kpi-label">Successful Payments</div><div class="kpi-value">${esc(s.completed_payments)}</div><div class="kpi-sub">Verified Paid</div></div>
          <div class="kpi-card"><div class="kpi-label">Pending Payments</div><div class="kpi-value">${esc(s.pending_payments)}</div><div class="kpi-sub">Awaiting verification</div></div>
          <div class="kpi-card"><div class="kpi-label">Failed Payments</div><div class="kpi-value">${esc(s.failed_payments)}</div><div class="kpi-sub">${esc(s.refunded_payments)} refunded</div></div>
          <div class="kpi-card"><div class="kpi-label">Registered Customers</div><div class="kpi-value">${esc(s.registered_users)}</div><div class="kpi-sub">${esc(s.active_users)} active session(s)</div></div>
        </section>

        <section class="grid-2">
          <div class="card"><div class="card-head"><h3>Verified Revenue (Last 7 Days)</h3></div><div class="card-body"><div class="chart-wrap"><canvas id="chart-revenue"></canvas></div></div></div>
          <div class="card"><div class="card-head"><h3>Orders (Last 7 Days)</h3></div><div class="card-body"><div class="chart-wrap"><canvas id="chart-orders"></canvas></div></div></div>
        </section>

        <section class="grid-2">
          <div class="card">
            <div class="card-head"><h3>Recent Orders</h3><button class="btn btn-secondary btn-sm" type="button" id="go-orders">Manage All</button></div>
            <div class="table-wrap">
              ${data.recent_orders.length === 0
                ? `<div class="empty-state">No orders yet. Customer orders will appear here automatically.</div>`
                : `<table>
                    <thead><tr><th>Order</th><th>Customer</th><th>Amount</th><th>Payment</th><th>Status</th></tr></thead>
                    <tbody>
                      ${data.recent_orders.map((o) => `
                        <tr class="click-order" data-id="${esc(o.id)}" style="cursor:pointer;">
                          <td class="mono">${esc(o.order_code || "#" + o.id)}</td>
                          <td>${esc(o.customer_name)}</td>
                          <td><strong>${money(o.total_amount)}</strong></td>
                          <td><span class="badge ${badgeClass(o.payment_status)}">${esc(o.payment_status)}</span></td>
                          <td><span class="badge ${badgeClass(o.order_status)}">${esc(o.order_status)}</span></td>
                        </tr>
                      `).join("")}
                    </tbody>
                  </table>`}
            </div>
          </div>

          <div class="card">
            <div class="card-head"><h3>Recent Customer Activity</h3><button class="btn btn-secondary btn-sm" type="button" id="go-auth">Auth Monitor</button></div>
            <div class="activity-list">
              ${data.recent_activity.length === 0
                ? `<div class="empty-state">No customer activity yet.</div>`
                : data.recent_activity.map((a) => `
                    <div class="activity-item">
                      <span><span class="badge ${badgeClass(a.type)}" style="margin-right:8px;">${esc(a.type)}</span>${esc(a.label)}</span>
                      <span class="activity-time">${esc(fmtDate(a.created_at))}</span>
                    </div>
                  `).join("")}
            </div>
          </div>
        </section>
      `;

      document.getElementById("go-orders")?.addEventListener("click", () => switchView("orders"));
      document.getElementById("go-auth")?.addEventListener("click", () => switchView("auth"));
      viewRoot.querySelectorAll(".click-order").forEach((tr) =>
        tr.addEventListener("click", () => openOrderDetailModal(Number(tr.dataset.id)))
      );

      if (window.Chart) {
        revenueChart = new window.Chart(document.getElementById("chart-revenue"), {
          type: "line",
          data: { labels, datasets: [{ label: "Revenue (₹)", data: revData, borderColor: "#2563eb", backgroundColor: "rgba(37,99,235,0.12)", fill: true, tension: 0.35 }] },
          options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } },
        });
        ordersChart = new window.Chart(document.getElementById("chart-orders"), {
          type: "bar",
          data: { labels, datasets: [{ label: "Orders", data: ordData, backgroundColor: "#3b82f6", borderRadius: 6 }] },
          options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, ticks: { precision: 0 } } } },
        });
      }
    } catch (err) {
      viewRoot.innerHTML = errorHtml(err.message);
    }
  }

  async function renderOrders() {
    viewRoot.innerHTML = loadingHtml("Loading orders...");
    try {
      const data = await api({
        action: "orders",
        search: orderFilters.search,
        order_status: orderFilters.order_status,
        payment_status: orderFilters.payment_status,
        date_filter: orderFilters.date_filter,
      });
      const orders = data.orders;

      viewRoot.innerHTML = `
        <div class="card">
          <div class="card-head">
            <h3>Customer Orders (${esc(orders.length)})</h3>
            <div class="toolbar">
              <input class="input" id="ord-search" placeholder="Search ID, name, email, phone, item..." value="${esc(orderFilters.search)}">
              <select class="select" id="ord-date-filter">
                <option value="ALL" ${orderFilters.date_filter === "ALL" ? "selected" : ""}>All Dates</option>
                <option value="TODAY" ${orderFilters.date_filter === "TODAY" ? "selected" : ""}>Today</option>
                <option value="7D" ${orderFilters.date_filter === "7D" ? "selected" : ""}>Last 7 Days</option>
                <option value="30D" ${orderFilters.date_filter === "30D" ? "selected" : ""}>Last 30 Days</option>
              </select>
              <select class="select" id="ord-status-filter">
                <option value="ALL" ${orderFilters.order_status === "ALL" ? "selected" : ""}>Order: All</option>
                ${ORDER_STATUSES.map((s) => `<option value="${esc(s)}" ${orderFilters.order_status === s ? "selected" : ""}>${esc(s)}</option>`).join("")}
              </select>
              <select class="select" id="pay-status-filter">
                ${["ALL", "Paid", "Pending", "Failed", "Refunded"].map((s) => `<option value="${s}" ${orderFilters.payment_status === s ? "selected" : ""}>Payment: ${s}</option>`).join("")}
              </select>
              <button class="btn btn-primary btn-sm" id="ord-apply" type="button">Filter</button>
            </div>
          </div>
          <div class="table-wrap">
            ${orders.length === 0
              ? `<div class="empty-state">No matching orders found.</div>`
              : `<table>
                  <thead><tr><th>Order ID</th><th>Customer</th><th>Products</th><th>Qty</th><th>Total</th><th>Payment</th><th>Order Status</th><th>Date</th><th>Action</th></tr></thead>
                  <tbody>
                    ${orders.map((o) => `
                      <tr>
                        <td class="mono"><button class="btn btn-secondary btn-sm view-ord" data-id="${esc(o.id)}" type="button">${esc(o.order_code || "#" + o.id)}</button></td>
                        <td>
                          <strong>${esc(o.customer_name)}</strong>
                          ${o.customer_email ? `<div style="font-size:11.5px;color:var(--muted);">${esc(o.customer_email)}</div>` : ""}
                          ${o.phone ? `<div style="font-size:11.5px;color:var(--muted);">${esc(o.phone)}</div>` : ""}
                        </td>
                        <td style="max-width:220px;">${formatItems(o.items)}</td>
                        <td>${esc(countQty(o.items))}</td>
                        <td><strong>${money(o.total_amount)}</strong></td>
                        <td><span class="badge ${badgeClass(o.payment_status)}">${esc(o.payment_status)}</span><div style="font-size:11px;color:var(--muted);margin-top:3px;">${esc(o.payment_method)}</div></td>
                        <td>
                          <select class="select ord-update" data-id="${esc(o.id)}" style="min-width:142px;height:32px;font-size:12.5px;">
                            ${ORDER_STATUSES.map((st) => `<option value="${esc(st)}" ${o.order_status === st ? "selected" : ""}>${esc(st)}</option>`).join("")}
                          </select>
                        </td>
                        <td style="white-space:nowrap;font-size:12px;color:var(--muted);">${esc(fmtDate(o.created_at))}</td>
                        <td><button class="btn btn-secondary btn-sm view-ord" data-id="${esc(o.id)}" type="button">Details</button></td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>`}
          </div>
        </div>
      `;

      const apply = () => {
        orderFilters.search = document.getElementById("ord-search").value.trim();
        orderFilters.date_filter = document.getElementById("ord-date-filter").value;
        orderFilters.order_status = document.getElementById("ord-status-filter").value;
        orderFilters.payment_status = document.getElementById("pay-status-filter").value;
        renderOrders();
      };
      document.getElementById("ord-apply").addEventListener("click", apply);
      document.getElementById("ord-search").addEventListener("keydown", (e) => { if (e.key === "Enter") apply(); });

      viewRoot.querySelectorAll(".view-ord").forEach((b) =>
        b.addEventListener("click", () => openOrderDetailModal(Number(b.dataset.id)))
      );

      viewRoot.querySelectorAll(".ord-update").forEach((sel) => {
        sel.addEventListener("change", async () => {
          sel.disabled = true;
          try {
            await api({ action: "update-order-status", order_id: Number(sel.dataset.id), order_status: sel.value });
            toast(`Order #${sel.dataset.id} updated to ${sel.value}`);
          } catch (err) {
            toast(err.message, true);
          } finally {
            sel.disabled = false;
          }
        });
      });
    } catch (err) {
      viewRoot.innerHTML = errorHtml(err.message);
    }
  }

  async function renderPayments() {
    viewRoot.innerHTML = loadingHtml("Loading payment transactions...");
    try {
      const data = await api({ action: "payments" });
      const all = data.payments;
      const counts = {
        Paid: all.filter((p) => p.payment_status === "Paid").length,
        Pending: all.filter((p) => p.payment_status === "Pending").length,
        Failed: all.filter((p) => p.payment_status === "Failed").length,
        Refunded: all.filter((p) => p.payment_status === "Refunded").length,
      };
      const rows = paymentFilter === "ALL" ? all : all.filter((p) => p.payment_status === paymentFilter);

      viewRoot.innerHTML = `
        <div class="alert ${data.gateway_configured ? "alert-ok" : "alert-warn"}">
          <strong>Payment Gateway Verification:</strong> ${esc(data.gateway_message)}
        </div>

        <section class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">Successful (Paid)</div><div class="kpi-value" style="color:var(--green);">${esc(counts.Paid)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Pending</div><div class="kpi-value" style="color:var(--amber);">${esc(counts.Pending)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Failed</div><div class="kpi-value" style="color:var(--red);">${esc(counts.Failed)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Refunded</div><div class="kpi-value" style="color:var(--blue);">${esc(counts.Refunded)}</div></div>
        </section>

        <div class="card">
          <div class="tab-strip">
            ${["ALL", "Paid", "Pending", "Failed", "Refunded"].map((s) => `<button class="tab-btn pay-tab ${paymentFilter === s ? "active" : ""}" data-status="${s}" type="button">${s}</button>`).join("")}
          </div>
          <div class="card-head"><h3>Transactions (${esc(rows.length)})</h3></div>
          <div class="table-wrap">
            ${rows.length === 0
              ? `<div class="empty-state">No ${paymentFilter === "ALL" ? "" : esc(paymentFilter.toLowerCase()) + " "}payments found.</div>`
              : `<table>
                  <thead><tr><th>Transaction ID</th><th>Order ID</th><th>Customer</th><th>Amount</th><th>Method</th><th>UTR</th><th>Status</th><th>Timestamp</th><th>Action</th></tr></thead>
                  <tbody>
                    ${rows.map((p) => `
                      <tr>
                        <td class="mono">${esc(p.transaction_id)}</td>
                        <td class="mono">${esc(p.order_code || "#" + p.order_id)}</td>
                        <td>
                          <strong>${esc(p.customer_name || "—")}</strong>
                          ${p.customer_email ? `<div style="font-size:11.5px;color:var(--muted);">${esc(p.customer_email)}</div>` : ""}
                        </td>
                        <td><strong>${money(p.amount)}</strong></td>
                        <td>${esc(p.payment_method)}<div style="font-size:11px;color:var(--muted);">${esc(p.provider)}</div></td>
                        <td class="mono">${esc(p.utr_number || "—")}</td>
                        <td><span class="badge ${badgeClass(p.payment_status)}">${esc(p.payment_status)}</span></td>
                        <td style="font-size:12px;color:var(--muted);white-space:nowrap;">${esc(fmtDate(p.verified_at || p.created_at))}</td>
                        <td>
                          <button class="btn btn-secondary btn-sm verify-btn" type="button"
                            data-order-id="${esc(p.order_id)}"
                            data-code="${esc(p.order_code || "#" + p.order_id)}"
                            data-utr="${esc(p.utr_number || "")}"
                            data-status="${esc(p.payment_status)}">
                            Verify
                          </button>
                        </td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>`}
          </div>
        </div>
      `;

      viewRoot.querySelectorAll(".pay-tab").forEach((b) =>
        b.addEventListener("click", () => { paymentFilter = b.dataset.status; renderPayments(); })
      );

      viewRoot.querySelectorAll(".verify-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const orderId = Number(btn.dataset.orderId);
          openModal(
            `Verify Payment — ${btn.dataset.code}`,
            `
              <div class="alert alert-info" style="font-size:12.5px;">Manual verification records your admin ID, timestamp, and UTR audit note. Never mark Paid until bank/UPI receipt is confirmed.</div>
              <div class="field"><label for="vp-status">Status</label><select class="select" id="vp-status">${["Paid", "Pending", "Failed", "Refunded"].map((s) => `<option value="${s}" ${btn.dataset.status === s ? "selected" : ""}>${s}</option>`).join("")}</select></div>
              <div class="field"><label for="vp-utr">UTR / Bank Reference</label><input class="input" id="vp-utr" value="${esc(btn.dataset.utr)}" placeholder="e.g. 435612349876"></div>
              <div class="field"><label for="vp-note">Audit Note (required for Paid)</label><textarea class="textarea" id="vp-note" placeholder="Confirmed in business bank/UPI statement"></textarea></div>
            `,
            `<button class="btn btn-secondary" type="button" id="vp-cancel">Cancel</button><button class="btn btn-primary" type="button" id="vp-save">Save Verification</button>`
          );
          document.getElementById("vp-cancel").addEventListener("click", closeModal);
          document.getElementById("vp-save").addEventListener("click", async () => {
            const sb = document.getElementById("vp-save");
            sb.disabled = true;
            try {
              await api({
                action: "verify-payment",
                order_id: orderId,
                payment_status: document.getElementById("vp-status").value,
                utr_number: document.getElementById("vp-utr").value.trim(),
                note: document.getElementById("vp-note").value.trim(),
              });
              closeModal();
              toast("Payment verification saved.");
              renderPayments();
            } catch (err) {
              toast(err.message, true);
              sb.disabled = false;
            }
          });
        });
      });
    } catch (err) {
      viewRoot.innerHTML = errorHtml(err.message);
    }
  }

  async function renderSettings() {
    viewRoot.innerHTML = loadingHtml("Loading UPI & payment settings...");
    try {
      const data = await api({ action: "get-payment-settings" });
      const s = data.settings;
      const g = data.gateway;

      viewRoot.innerHTML = `
        <div class="grid-2">
          <div class="card">
            <div class="card-head"><h3>Editable Business UPI Settings</h3></div>
            <div class="card-body">
              <div class="alert alert-info" style="font-size:12.5px;">Changes saved here immediately reflect on your live customer checkout page without editing any code.</div>
              <form id="upi-settings-form">
                <div class="field">
                  <label for="st-merchant">Merchant / Business Name</label>
                  <input class="input" id="st-merchant" required value="${esc(s.merchant_name || "Campus Bites")}">
                </div>
                <div class="field">
                  <label for="st-upi">Business UPI ID</label>
                  <input class="input mono" id="st-upi" placeholder="e.g. campusbites@okicici" value="${esc(s.upi_id || "")}">
                </div>
                <div class="field">
                  <label for="st-qr-url">UPI QR Code Image URL (or upload below)</label>
                  <input class="input" id="st-qr-url" placeholder="https://..." value="${esc(s.qr_code_url || "")}">
                </div>
                <div class="field">
                  <label for="st-qr-file">Upload New UPI QR Code (PNG / JPG / WebP, max 5 MB)</label>
                  <input class="input" id="st-qr-file" type="file" accept="image/png,image/jpeg,image/webp" style="padding:8px;">
                </div>
                <div id="qr-preview-wrap" style="margin-bottom:14px;${s.qr_code_url ? "" : "display:none;"}">
                  <img id="qr-preview-img" class="qr-preview" src="${esc(s.qr_code_url || "")}" alt="UPI QR Preview">
                </div>
                <div class="field">
                  <label for="st-delivery">Delivery Charge (₹)</label>
                  <input class="input" id="st-delivery" type="number" min="0" step="1" value="${esc(s.delivery_charge ?? 0)}">
                </div>
                <div class="toggle-row">
                  <div><strong>Enable UPI Payment</strong><span>Show UPI ID, QR code &amp; UPI app link at checkout</span></div>
                  <input id="st-upi-enabled" type="checkbox" ${s.upi_enabled ? "checked" : ""}>
                </div>
                <div class="toggle-row">
                  <div><strong>Enable Pay at Counter</strong><span>Allow students to pay on pickup</span></div>
                  <input id="st-counter-enabled" type="checkbox" ${s.pay_at_counter_enabled !== false ? "checked" : ""}>
                </div>
                <button class="btn btn-primary btn-block" id="st-save" type="submit">Save Payment Settings</button>
              </form>
            </div>
          </div>

          <div class="card">
            <div class="card-head"><h3>Payment Gateway Readiness</h3></div>
            <div class="card-body">
              <div class="alert alert-warn" style="font-size:12.5px;">
                Entering a bank account number alone does <strong>not</strong> enable automatic payment confirmation. Complete merchant onboarding with Razorpay or PhonePe and store API secrets in <strong>Supabase Edge Function Secrets</strong>.
              </div>
              <div class="kv-grid" style="grid-template-columns:1fr;">
                <div class="kv-box"><span>Razorpay API Secrets</span><strong><span class="badge ${g.razorpay_configured ? "badge-green" : "badge-amber"}">${g.razorpay_configured ? "Configured" : "Not Set"}</span></strong></div>
                <div class="kv-box"><span>Razorpay Webhook Secret</span><strong><span class="badge ${g.razorpay_webhook_configured ? "badge-green" : "badge-amber"}">${g.razorpay_webhook_configured ? "Configured" : "Not Set"}</span></strong></div>
                <div class="kv-box"><span>PhonePe Salt Secrets</span><strong><span class="badge ${g.phonepe_configured ? "badge-green" : "badge-amber"}">${g.phonepe_configured ? "Configured" : "Not Set"}</span></strong></div>
                <div class="kv-box"><span>Webhook Endpoint URL</span><strong class="mono">${esc(cfg.supabaseUrl)}/functions/v1/payment-gateway</strong></div>
              </div>
              <div class="field">
                <label for="st-gateway">Active Gateway Provider</label>
                <select class="select" id="st-gateway">
                  <option value="none" ${s.active_gateway === "none" ? "selected" : ""}>None (Manual UPI / Counter)</option>
                  <option value="razorpay" ${s.active_gateway === "razorpay" ? "selected" : ""}>Razorpay</option>
                  <option value="phonepe" ${s.active_gateway === "phonepe" ? "selected" : ""}>PhonePe</option>
                </select>
              </div>
              <div class="toggle-row">
                <div><strong>Enable Online Gateway</strong><span>Only activates once server secrets are set</span></div>
                <input id="st-gw-enabled" type="checkbox" ${s.gateway_enabled ? "checked" : ""}>
              </div>
              <p style="font-size:12px;color:var(--muted);margin:0;">Required Edge Function secret names for Razorpay: <code>RAZORPAY_KEY_ID</code>, <code>RAZORPAY_KEY_SECRET</code>, <code>RAZORPAY_WEBHOOK_SECRET</code>.</p>
            </div>
          </div>
        </div>
      `;

      const qrUrlInput = document.getElementById("st-qr-url");
      const qrFileInput = document.getElementById("st-qr-file");
      const qrWrap = document.getElementById("qr-preview-wrap");
      const qrImg = document.getElementById("qr-preview-img");

      qrUrlInput.addEventListener("input", () => {
        const val = qrUrlInput.value.trim();
        qrImg.src = val;
        qrWrap.style.display = val ? "" : "none";
      });

      qrFileInput.addEventListener("change", async () => {
        const file = qrFileInput.files?.[0];
        if (!file) return;
        const ext = file.name.split(".").pop()?.toLowerCase() || "png";
        const path = `upi-qr-${Date.now()}.${ext}`;
        toast("Uploading QR code to Supabase Storage...");
        const { error } = await supabase.storage.from("payment-assets").upload(path, file, {
          upsert: true,
          contentType: file.type,
        });
        if (error) {
          toast(`Upload failed: ${error.message}`, true);
          return;
        }
        const { data: pub } = supabase.storage.from("payment-assets").getPublicUrl(path);
        qrUrlInput.value = pub.publicUrl;
        qrImg.src = pub.publicUrl;
        qrWrap.style.display = "";
        toast("QR code uploaded! Click Save Payment Settings to publish.");
      });

      document.getElementById("upi-settings-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const saveBtn = document.getElementById("st-save");
        saveBtn.disabled = true;
        saveBtn.textContent = "Saving...";
        try {
          await api({
            action: "update-payment-settings",
            merchant_name: document.getElementById("st-merchant").value.trim(),
            upi_id: document.getElementById("st-upi").value.trim(),
            qr_code_url: qrUrlInput.value.trim(),
            delivery_charge: Number(document.getElementById("st-delivery").value || 0),
            upi_enabled: document.getElementById("st-upi-enabled").checked,
            pay_at_counter_enabled: document.getElementById("st-counter-enabled").checked,
            active_gateway: document.getElementById("st-gateway").value,
            gateway_enabled: document.getElementById("st-gw-enabled").checked,
          });
          toast("Payment settings saved! Storefront checkout will now use the updated UPI info.");
        } catch (err) {
          toast(err.message, true);
        } finally {
          saveBtn.disabled = false;
          saveBtn.textContent = "Save Payment Settings";
        }
      });
    } catch (err) {
      viewRoot.innerHTML = errorHtml(err.message);
    }
  }

  async function renderCustomers() {
    viewRoot.innerHTML = loadingHtml("Loading registered customers...");
    try {
      const data = await api({ action: "customers" });
      const q = customerSearch.toLowerCase();
      const rows = q
        ? data.customers.filter((c) => [c.full_name, c.email, c.phone, c.id].join(" ").toLowerCase().includes(q))
        : data.customers;

      viewRoot.innerHTML = `
        <div class="card">
          <div class="card-head">
            <h3>Registered Customers (${esc(rows.length)})</h3>
            <div class="toolbar"><input class="input" id="cust-search" placeholder="Search name, email, ID..." value="${esc(customerSearch)}"></div>
          </div>
          <div class="table-wrap">
            ${rows.length === 0
              ? `<div class="empty-state">No registered customers yet.</div>`
              : `<table>
                  <thead><tr><th>Customer</th><th>Email</th><th>Session</th><th>Orders</th><th>Paid Spend</th><th>Last Login</th><th>Registered</th><th>Action</th></tr></thead>
                  <tbody>
                    ${rows.map((c) => `
                      <tr>
                        <td><strong>${esc(c.full_name)}</strong></td>
                        <td>${esc(c.email || c.phone || "—")}</td>
                        <td><span class="badge ${c.is_online ? "badge-green" : "badge-slate"}"><span class="${c.is_online ? "dot-online" : "dot-offline"}"></span>${c.is_online ? `Active (${esc(c.active_sessions)})` : "Offline"}</span></td>
                        <td>${esc(c.order_count)}</td>
                        <td><strong>${money(c.total_spent)}</strong></td>
                        <td style="font-size:12px;color:var(--muted);">${esc(fmtDate(c.last_sign_in_at))}</td>
                        <td style="font-size:12px;color:var(--muted);white-space:nowrap;">${esc(fmtDate(c.created_at))}</td>
                        <td><button class="btn btn-secondary btn-sm cust-view" data-id="${esc(c.id)}" type="button">Inspect</button></td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>`}
          </div>
        </div>
      `;

      document.getElementById("cust-search").addEventListener("input", (e) => { customerSearch = e.target.value; renderCustomers(); });

      viewRoot.querySelectorAll(".cust-view").forEach((btn) => {
        btn.addEventListener("click", async () => {
          openModal("Customer Details", loadingHtml("Fetching customer details..."));
          try {
            const det = await api({ action: "customer-detail", user_id: btn.dataset.id });
            const c = det.customer;
            openModal(
              c.profile?.full_name || c.email || "Customer Details",
              `
                <div class="kv-grid">
                  <div class="kv-box"><span>User ID</span><strong class="mono">${esc(c.id)}</strong></div>
                  <div class="kv-box"><span>Email</span><strong>${esc(c.email || "—")}</strong></div>
                  <div class="kv-box"><span>Registered</span><strong>${esc(fmtDate(c.created_at))}</strong></div>
                  <div class="kv-box"><span>Last Sign In</span><strong>${esc(fmtDate(c.last_sign_in_at))}</strong></div>
                </div>
                <h4 style="margin:0 0 8px;font-size:13.5px;">Order History (${esc(det.orders.length)})</h4>
                ${det.orders.length === 0
                  ? `<div class="empty-state" style="padding:18px;">No orders linked to this customer.</div>`
                  : `<div class="table-wrap"><table>
                      <thead><tr><th>Order</th><th>Total</th><th>Payment</th><th>Status</th><th>Date</th></tr></thead>
                      <tbody>${det.orders.map((o) => `
                        <tr>
                          <td class="mono">${esc(o.order_code || "#" + o.id)}</td>
                          <td>${money(o.total_amount)}</td>
                          <td><span class="badge ${badgeClass(o.payment_status)}">${esc(o.payment_status)}</span></td>
                          <td><span class="badge ${badgeClass(o.order_status)}">${esc(o.order_status)}</span></td>
                          <td style="font-size:12px;">${esc(fmtDate(o.created_at))}</td>
                        </tr>
                      `).join("")}</tbody>
                    </table></div>`}
                <p style="font-size:11.5px;color:var(--muted);margin:14px 0 0;">Passwords and authentication tokens are never exposed.</p>
              `
            );
          } catch (err) {
            openModal("Customer Details", errorHtml(err.message));
          }
        });
      });
    } catch (err) {
      viewRoot.innerHTML = errorHtml(err.message);
    }
  }

  async function renderDatabase() {
    viewRoot.innerHTML = loadingHtml(`Loading ${dbState.table}...`);
    const tables = [
      { key: "profiles", label: "Profiles" },
      { key: "products", label: "Products" },
      { key: "orders", label: "Orders" },
      { key: "order_items", label: "Order Items" },
      { key: "payments", label: "Payments" },
      { key: "payment_settings", label: "Payment Settings" },
      { key: "cart_items", label: "Cart" },
    ];

    try {
      const data = await api({ action: "database-table", table: dbState.table, page: dbState.page, page_size: dbState.pageSize, search: dbState.search });
      const cols = data.rows.length > 0 ? Object.keys(data.rows[0]) : [];
      const totalPages = Math.max(1, Math.ceil((data.total || 0) / dbState.pageSize));

      viewRoot.innerHTML = `
        <div class="card">
          <div class="tab-strip">
            ${tables.map((t) => `<button class="tab-btn ${dbState.table === t.key ? "active" : ""}" data-table="${t.key}" type="button">${esc(t.label)}</button>`).join("")}
          </div>
          <div class="card-head">
            <h3><code>public.${esc(data.table)}</code> (${esc(data.total)} rows)</h3>
            <div class="toolbar"><input class="input" id="db-search" placeholder="Search current page..." value="${esc(dbState.search)}"><button class="btn btn-primary btn-sm" id="db-search-btn" type="button">Search</button></div>
          </div>
          <div class="table-wrap">
            ${data.rows.length === 0
              ? `<div class="empty-state">No records in <code>public.${esc(data.table)}</code>.</div>`
              : `<table>
                  <thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}${data.table === "products" ? "<th>Action</th>" : ""}</tr></thead>
                  <tbody>
                    ${data.rows.map((row) => `
                      <tr>
                        ${cols.map((c) => {
                          const v = row[c];
                          const str = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "—");
                          return `<td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(str)}">${esc(str)}</td>`;
                        }).join("")}
                        ${data.table === "products" ? `<td><button class="btn btn-secondary btn-sm prod-edit" data-json="${esc(JSON.stringify(row))}" type="button">Edit</button></td>` : ""}
                      </tr>
                    `).join("")}
                  </tbody>
                </table>`}
          </div>
          <div class="pagination">
            <span>Page ${esc(dbState.page)} of ${esc(totalPages)}</span>
            <div style="display:flex;gap:8px;">
              <button class="btn btn-secondary btn-sm" id="db-prev" ${dbState.page <= 1 ? "disabled" : ""} type="button">Previous</button>
              <button class="btn btn-secondary btn-sm" id="db-next" ${dbState.page >= totalPages ? "disabled" : ""} type="button">Next</button>
            </div>
          </div>
        </div>
      `;

      viewRoot.querySelectorAll(".tab-btn").forEach((b) =>
        b.addEventListener("click", () => { dbState.table = b.dataset.table; dbState.page = 1; dbState.search = ""; renderDatabase(); })
      );
      const doSearch = () => { dbState.search = document.getElementById("db-search").value.trim(); renderDatabase(); };
      document.getElementById("db-search-btn").addEventListener("click", doSearch);
      document.getElementById("db-search").addEventListener("keydown", (e) => { if (e.key === "Enter") doSearch(); });
      document.getElementById("db-prev").addEventListener("click", () => { if (dbState.page > 1) { dbState.page -= 1; renderDatabase(); } });
      document.getElementById("db-next").addEventListener("click", () => { if (dbState.page < totalPages) { dbState.page += 1; renderDatabase(); } });

      viewRoot.querySelectorAll(".prod-edit").forEach((btn) => {
        btn.addEventListener("click", () => {
          const row = JSON.parse(btn.dataset.json);
          openModal(
            `Edit Product #${row.id}`,
            `<div class="field"><label for="pe-name">Name</label><input class="input" id="pe-name" value="${esc(row.name)}"></div>
             <div class="field"><label for="pe-price">Price (₹)</label><input class="input" id="pe-price" type="number" min="0" step="0.01" value="${esc(row.price)}"></div>
             <div class="field"><label for="pe-active">Status</label><select class="select" id="pe-active"><option value="true" ${row.is_active ? "selected" : ""}>Active</option><option value="false" ${!row.is_active ? "selected" : ""}>Hidden</option></select></div>`,
            `<button class="btn btn-secondary" type="button" id="pe-cancel">Cancel</button><button class="btn btn-primary" type="button" id="pe-save">Save Changes</button>`
          );
          document.getElementById("pe-cancel").addEventListener("click", closeModal);
          document.getElementById("pe-save").addEventListener("click", async () => {
            try {
              await api({ action: "update-product", id: Number(row.id), name: document.getElementById("pe-name").value.trim(), price: Number(document.getElementById("pe-price").value), is_active: document.getElementById("pe-active").value === "true" });
              closeModal(); toast("Product updated."); renderDatabase();
            } catch (err) { toast(err.message, true); }
          });
        });
      });
    } catch (err) {
      viewRoot.innerHTML = errorHtml(err.message);
    }
  }

  async function renderAuthMonitor() {
    viewRoot.innerHTML = loadingHtml("Loading authentication logs...");
    try {
      const data = await api({ action: "auth-monitor" });
      const activeSessions = data.sessions.filter((s) => s.is_active);
      const failedCount = data.activity_logs.filter((l) => l.event_type === "login_failed" || l.event_type === "admin_login_denied").length;

      viewRoot.innerHTML = `
        <div class="alert alert-info">${esc(data.failed_logins_note)}</div>

        <section class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">Registered Accounts</div><div class="kpi-value">${esc(data.users.length)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Active Sessions</div><div class="kpi-value">${esc(activeSessions.length)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Failed / Denied Attempts</div><div class="kpi-value">${esc(failedCount)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Activity Events</div><div class="kpi-value">${esc(data.activity_logs.length)}</div></div>
        </section>

        <div class="card">
          <div class="card-head"><h3>Registered Users &amp; Last Sign-In</h3></div>
          <div class="table-wrap">
            ${data.users.length === 0
              ? `<div class="empty-state">No users registered yet.</div>`
              : `<table>
                  <thead><tr><th>User ID</th><th>Email</th><th>Provider</th><th>Confirmed</th><th>Last Login</th><th>Registered</th></tr></thead>
                  <tbody>${data.users.map((u) => `
                    <tr>
                      <td class="mono">${esc(String(u.id).slice(0, 12))}…</td>
                      <td>${esc(u.email || u.phone || "—")}</td>
                      <td>${esc(u.provider)}</td>
                      <td><span class="badge ${u.email_confirmed_at ? "badge-green" : "badge-amber"}">${u.email_confirmed_at ? "Yes" : "Pending"}</span></td>
                      <td style="font-size:12px;color:var(--muted);">${esc(fmtDate(u.last_sign_in_at))}</td>
                      <td style="font-size:12px;color:var(--muted);">${esc(fmtDate(u.created_at))}</td>
                    </tr>
                  `).join("")}</tbody>
                </table>`}
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h3>Authentication Activity &amp; Failed Attempts</h3></div>
          <div class="table-wrap">
            ${data.activity_logs.length === 0
              ? `<div class="empty-state">No login/registration events logged yet.</div>`
              : `<table>
                  <thead><tr><th>Event</th><th>Email</th><th>Details</th><th>Time</th></tr></thead>
                  <tbody>${data.activity_logs.map((l) => `
                    <tr>
                      <td><span class="badge ${badgeClass(l.event_type)}">${esc(l.event_type)}</span></td>
                      <td>${esc(l.email || l.user_id || "—")}</td>
                      <td style="font-size:12px;color:var(--muted);">${esc(l.details?.reason || l.details?.source || "—")}</td>
                      <td style="font-size:12px;">${esc(fmtDate(l.created_at))}</td>
                    </tr>
                  `).join("")}</tbody>
                </table>`}
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h3>Active &amp; Recent Sessions</h3></div>
          <div class="table-wrap">
            ${data.sessions.length === 0
              ? `<div class="empty-state">No sessions found.</div>`
              : `<table>
                  <thead><tr><th>Email</th><th>Status</th><th>AAL</th><th>IP</th><th>User Agent</th><th>Updated</th></tr></thead>
                  <tbody>${data.sessions.map((s) => `
                    <tr>
                      <td>${esc(s.email || s.user_id)}</td>
                      <td><span class="badge ${s.is_active ? "badge-green" : "badge-slate"}">${s.is_active ? "Active" : "Expired"}</span></td>
                      <td class="mono">${esc(s.aal || "—")}</td>
                      <td class="mono">${esc(s.ip || "—")}</td>
                      <td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(s.user_agent || "")}">${esc(s.user_agent || "—")}</td>
                      <td style="font-size:12px;color:var(--muted);">${esc(fmtDate(s.updated_at || s.created_at))}</td>
                    </tr>
                  `).join("")}</tbody>
                </table>`}
          </div>
        </div>
      `;
    } catch (err) {
      viewRoot.innerHTML = errorHtml(err.message);
    }
  }

  function switchView(view) {
    currentView = view;
    pageTitle.textContent = TITLES[view] || "Admin";
    navBtns.forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    closeSidebar();
    if (view === "overview") return renderOverview();
    if (view === "orders") return renderOrders();
    if (view === "payments") return renderPayments();
    if (view === "settings") return renderSettings();
    if (view === "customers") return renderCustomers();
    if (view === "database") return renderDatabase();
    if (view === "auth") return renderAuthMonitor();
  }

  navBtns.forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));
  refreshBtn.addEventListener("click", () => switchView(currentView));

  logoutBtn.addEventListener("click", async () => {
    logoutBtn.disabled = true;
    await supabase.auth.signOut();
    window.location.replace("/admin/login?reason=signed_out");
  });

  (async () => {
    try {
      const { data } = await supabase.auth.getSession();
      if (!data?.session) {
        window.location.replace("/admin/login");
        return;
      }
      session = data.session;
      const verified = await api({ action: "verify-admin" });
      adminInfo = verified.admin;
      adminEmailEl.textContent = adminInfo.email || session.user.email || "Admin";
      adminRoleEl.textContent = adminInfo.role || "admin";

      authGate.hidden = true;
      appShell.hidden = false;
      await switchView("overview");
    } catch {
      window.location.replace("/admin/login?reason=unauthorized");
    }
  })();
})();
