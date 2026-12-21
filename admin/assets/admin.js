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
  let orderFilters = { search: "", order_status: "ALL", payment_status: "ALL" };
  let paymentFilter = "ALL";
  let customerSearch = "";

  const TITLES = {
    overview: "Overview",
    orders: "Orders Management",
    payments: "Payment Management",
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
    if (s === "paid" || s === "delivered" || s === "active" || s === "login_success") return "badge-green";
    if (s === "pending" || s === "preparing" || s === "processing" || s === "signup") return "badge-amber";
    if (s === "failed" || s === "cancelled" || s === "login_failed" || s === "admin_login_denied") return "badge-red";
    if (s === "shipped" || s === "refunded") return "badge-blue";
    return "badge-slate";
  }

  function formatItems(items) {
    if (!Array.isArray(items)) {
      if (typeof items === "string") return esc(items);
      return "—";
    }
    if (items.length === 0) return "—";
    return items
      .map((it) => {
        const name = it?.name ?? it?.title ?? "Item";
        const qty = it?.quantity ?? it?.qty ?? 1;
        return `${esc(name)} × ${esc(qty)}`;
      })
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
    setTimeout(() => {
      if (toastRoot.contains(el)) el.remove();
    }, 3400);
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
    if (!res.ok) {
      throw new Error(json.error || `Request failed (${res.status})`);
    }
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

  function closeModal() {
    modalRoot.innerHTML = "";
  }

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
        ${!data.gateway_configured ? `<div class="alert alert-warn"><strong>Payment Gateway Notice:</strong> No external payment gateway (Razorpay, Stripe, PhonePe) is connected yet. Orders use direct UPI deep links or Pay at Counter. Revenue only counts orders verified as <strong>Paid</strong>.</div>` : ""}

        <section class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">Total Orders</div>
            <div class="kpi-value">${esc(s.total_orders)}</div>
            <div class="kpi-sub">From public.orders</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Verified Revenue</div>
            <div class="kpi-value">${money(s.revenue)}</div>
            <div class="kpi-sub">${esc(s.completed_payments)} paid order(s)</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Registered Users</div>
            <div class="kpi-value">${esc(s.registered_users)}</div>
            <div class="kpi-sub">${esc(s.active_users)} with active session</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Pending Payments</div>
            <div class="kpi-value">${esc(s.pending_payments)}</div>
            <div class="kpi-sub">${esc(s.failed_payments)} failed</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Completed Payments</div>
            <div class="kpi-value">${esc(s.completed_payments)}</div>
            <div class="kpi-sub">${esc(s.payment_transactions)} transaction log(s)</div>
          </div>
        </section>

        <section class="grid-2">
          <div class="card">
            <div class="card-head"><h3>Revenue (Last 7 Days)</h3></div>
            <div class="card-body"><div class="chart-wrap"><canvas id="chart-revenue"></canvas></div></div>
          </div>
          <div class="card">
            <div class="card-head"><h3>Orders (Last 7 Days)</h3></div>
            <div class="card-body"><div class="chart-wrap"><canvas id="chart-orders"></canvas></div></div>
          </div>
        </section>

        <section class="grid-2">
          <div class="card">
            <div class="card-head">
              <h3>Recent Orders</h3>
              <button class="btn btn-secondary btn-sm" type="button" id="go-orders">View All</button>
            </div>
            <div class="table-wrap">
              ${data.recent_orders.length === 0
                ? `<div class="empty-state">No orders yet. Orders placed in <code>public.orders</code> will appear here.</div>`
                : `<table>
                    <thead><tr><th>Order</th><th>Customer</th><th>Amount</th><th>Payment</th><th>Status</th></tr></thead>
                    <tbody>
                      ${data.recent_orders.map((o) => `
                        <tr>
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
            <div class="card-head">
              <h3>Latest Customer Activity</h3>
              <button class="btn btn-secondary btn-sm" type="button" id="go-auth">Auth Monitor</button>
            </div>
            <div class="activity-list">
              ${data.recent_activity.length === 0
                ? `<div class="empty-state">No authentication or registration activity recorded yet.</div>`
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

      if (window.Chart) {
        revenueChart = new window.Chart(document.getElementById("chart-revenue"), {
          type: "line",
          data: {
            labels,
            datasets: [{
              label: "Revenue (₹)",
              data: revData,
              borderColor: "#2563eb",
              backgroundColor: "rgba(37, 99, 235, 0.12)",
              fill: true,
              tension: 0.35,
            }],
          },
          options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } } },
        });

        ordersChart = new window.Chart(document.getElementById("chart-orders"), {
          type: "bar",
          data: {
            labels,
            datasets: [{
              label: "Orders",
              data: ordData,
              backgroundColor: "#3b82f6",
              borderRadius: 6,
            }],
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { display: false } },
            scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
          },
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
      });
      const orders = data.orders;

      viewRoot.innerHTML = `
        <div class="card">
          <div class="card-head">
            <h3>Customer Orders (${esc(orders.length)})</h3>
            <div class="toolbar">
              <input class="input" id="ord-search" placeholder="Search code, name, phone, item..." value="${esc(orderFilters.search)}">
              <select class="select" id="ord-status-filter">
                ${["ALL", "Preparing", "Processing", "Shipped", "Delivered", "Cancelled"]
                  .map((s) => `<option value="${s}" ${orderFilters.order_status === s ? "selected" : ""}>Order: ${s}</option>`).join("")}
              </select>
              <select class="select" id="pay-status-filter">
                ${["ALL", "Paid", "Pending", "Failed", "Refunded"]
                  .map((s) => `<option value="${s}" ${orderFilters.payment_status === s ? "selected" : ""}>Payment: ${s}</option>`).join("")}
              </select>
              <button class="btn btn-primary btn-sm" id="ord-apply" type="button">Filter</button>
            </div>
          </div>
          <div class="table-wrap">
            ${orders.length === 0
              ? `<div class="empty-state">No matching orders found.</div>`
              : `<table>
                  <thead>
                    <tr>
                      <th>Order ID</th>
                      <th>Customer</th>
                      <th>Products</th>
                      <th>Qty</th>
                      <th>Total</th>
                      <th>Payment</th>
                      <th>Order Status</th>
                      <th>Date</th>
                      <th>Update</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${orders.map((o) => `
                      <tr>
                        <td class="mono">${esc(o.order_code || "#" + o.id)}</td>
                        <td>
                          <strong>${esc(o.customer_name)}</strong>
                          ${o.phone ? `<div style="font-size:12px;color:var(--muted);">${esc(o.phone)}</div>` : ""}
                        </td>
                        <td style="max-width:220px;">${formatItems(o.items)}</td>
                        <td>${esc(countQty(o.items))}</td>
                        <td><strong>${money(o.total_amount)}</strong></td>
                        <td>
                          <span class="badge ${badgeClass(o.payment_status)}">${esc(o.payment_status)}</span>
                          <div style="font-size:11px;color:var(--muted);margin-top:3px;">${esc(o.payment_method)}</div>
                        </td>
                        <td><span class="badge ${badgeClass(o.order_status)}">${esc(o.order_status)}</span></td>
                        <td style="white-space:nowrap;font-size:12.5px;color:var(--muted);">${esc(fmtDate(o.created_at))}</td>
                        <td>
                          <select class="select ord-update" data-id="${esc(o.id)}" style="min-width:130px;height:32px;font-size:12.5px;">
                            ${["Preparing", "Processing", "Shipped", "Delivered", "Cancelled"]
                              .map((st) => `<option value="${st}" ${o.order_status === st ? "selected" : ""}>${st}</option>`).join("")}
                          </select>
                        </td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>`}
          </div>
        </div>
      `;

      const applyFilters = () => {
        orderFilters.search = document.getElementById("ord-search").value.trim();
        orderFilters.order_status = document.getElementById("ord-status-filter").value;
        orderFilters.payment_status = document.getElementById("pay-status-filter").value;
        renderOrders();
      };
      document.getElementById("ord-apply").addEventListener("click", applyFilters);
      document.getElementById("ord-search").addEventListener("keydown", (e) => {
        if (e.key === "Enter") applyFilters();
      });

      viewRoot.querySelectorAll(".ord-update").forEach((sel) => {
        sel.addEventListener("change", async () => {
          const orderId = Number(sel.dataset.id);
          const nextStatus = sel.value;
          sel.disabled = true;
          try {
            await api({ action: "update-order-status", order_id: orderId, order_status: nextStatus });
            toast(`Order #${orderId} updated to ${nextStatus}`);
            renderOrders();
          } catch (err) {
            toast(err.message, true);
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
      const rows = paymentFilter === "ALL"
        ? data.payments
        : data.payments.filter((p) => p.payment_status === paymentFilter);

      viewRoot.innerHTML = `
        <div class="alert alert-warn">
          <strong>Server-Side Gateway Verification Status:</strong> ${esc(data.gateway_message)}
        </div>

        <div class="card">
          <div class="card-head">
            <h3>Payment Transactions (${esc(rows.length)})</h3>
            <div class="toolbar">
              <select class="select" id="payments-filter">
                ${["ALL", "Paid", "Pending", "Failed", "Refunded"]
                  .map((s) => `<option value="${s}" ${paymentFilter === s ? "selected" : ""}>Status: ${s}</option>`).join("")}
              </select>
            </div>
          </div>
          <div class="table-wrap">
            ${rows.length === 0
              ? `<div class="empty-state">No payment transactions found.</div>`
              : `<table>
                  <thead>
                    <tr>
                      <th>Transaction ID</th>
                      <th>Order</th>
                      <th>Amount</th>
                      <th>Method</th>
                      <th>Status</th>
                      <th>Verification Source</th>
                      <th>Date</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${rows.map((p) => `
                      <tr>
                        <td class="mono">${esc(p.transaction_id)}</td>
                        <td class="mono">${esc(p.order_code || "#" + p.order_id)}${p.customer_name ? `<div style="font-family:inherit;font-size:12px;color:var(--muted);">${esc(p.customer_name)}</div>` : ""}</td>
                        <td><strong>${money(p.amount)}</strong></td>
                        <td>${esc(p.payment_method)}</td>
                        <td><span class="badge ${badgeClass(p.payment_status)}">${esc(p.payment_status)}</span></td>
                        <td style="font-size:12px;color:var(--muted);">
                          ${esc(p.provider)}
                          ${p.verified_at ? `<div>${esc(fmtDate(p.verified_at))}</div>` : ""}
                        </td>
                        <td style="font-size:12.5px;color:var(--muted);white-space:nowrap;">${esc(fmtDate(p.created_at))}</td>
                        <td>
                          <button class="btn btn-secondary btn-sm verify-btn" type="button"
                            data-order-id="${esc(p.order_id)}"
                            data-code="${esc(p.order_code || "#" + p.order_id)}"
                            data-utr="${esc(p.utr_number || "")}"
                            data-status="${esc(p.payment_status)}">
                            Inspect / Verify
                          </button>
                        </td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>`}
          </div>
        </div>
      `;

      document.getElementById("payments-filter").addEventListener("change", (e) => {
        paymentFilter = e.target.value;
        renderPayments();
      });

      viewRoot.querySelectorAll(".verify-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const orderId = Number(btn.dataset.orderId);
          const code = btn.dataset.code;
          const currentUtr = btn.dataset.utr;
          const currentStatus = btn.dataset.status;

          openModal(
            `Verify Payment — ${code}`,
            `
              <div class="alert alert-info" style="font-size:12.5px;">
                Automated gateway verification is not configured. Any status change is recorded in <code>public.payments</code> with your admin user ID and timestamp.
              </div>
              <div class="field">
                <label for="vp-status">Verified Status</label>
                <select class="select" id="vp-status">
                  ${["Paid", "Pending", "Failed", "Refunded"].map((s) => `<option value="${s}" ${currentStatus === s ? "selected" : ""}>${s}</option>`).join("")}
                </select>
              </div>
              <div class="field">
                <label for="vp-utr">UTR / Bank Reference (optional)</label>
                <input class="input" id="vp-utr" value="${esc(currentUtr)}" placeholder="e.g. 435612349876">
              </div>
              <div class="field">
                <label for="vp-note">Audit Verification Note (required for Paid)</label>
                <textarea class="textarea" id="vp-note" placeholder="e.g. Verified ₹30 received in Campus Bites UPI bank statement"></textarea>
              </div>
            `,
            `
              <button class="btn btn-secondary" type="button" id="vp-cancel">Cancel</button>
              <button class="btn btn-primary" type="button" id="vp-save">Save Audited Status</button>
            `
          );

          document.getElementById("vp-cancel").addEventListener("click", closeModal);
          document.getElementById("vp-save").addEventListener("click", async () => {
            const saveBtn = document.getElementById("vp-save");
            saveBtn.disabled = true;
            try {
              await api({
                action: "verify-payment",
                order_id: orderId,
                payment_status: document.getElementById("vp-status").value,
                utr_number: document.getElementById("vp-utr").value.trim(),
                note: document.getElementById("vp-note").value.trim(),
              });
              closeModal();
              toast("Payment verification recorded.");
              renderPayments();
            } catch (err) {
              toast(err.message, true);
              saveBtn.disabled = false;
            }
          });
        });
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
        ? data.customers.filter((c) =>
            [c.full_name, c.email, c.phone, c.id].join(" ").toLowerCase().includes(q)
          )
        : data.customers;

      viewRoot.innerHTML = `
        <div class="card">
          <div class="card-head">
            <h3>Registered Customers (${esc(rows.length)})</h3>
            <div class="toolbar">
              <input class="input" id="cust-search" placeholder="Search name, email, ID..." value="${esc(customerSearch)}">
            </div>
          </div>
          <div class="table-wrap">
            ${rows.length === 0
              ? `<div class="empty-state">No registered customers yet.</div>`
              : `<table>
                  <thead>
                    <tr>
                      <th>Customer</th>
                      <th>Email</th>
                      <th>Session Status</th>
                      <th>Orders</th>
                      <th>Paid Spend</th>
                      <th>Registered</th>
                      <th>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${rows.map((c) => `
                      <tr>
                        <td><strong>${esc(c.full_name)}</strong></td>
                        <td>${esc(c.email || c.phone || "—")}</td>
                        <td>
                          <span class="badge ${c.is_online ? "badge-green" : "badge-slate"}">
                            <span class="${c.is_online ? "dot-online" : "dot-offline"}"></span>
                            ${c.is_online ? `Active (${esc(c.active_sessions)})` : "Offline"}
                          </span>
                        </td>
                        <td>${esc(c.order_count)}</td>
                        <td><strong>${money(c.total_spent)}</strong></td>
                        <td style="font-size:12.5px;color:var(--muted);white-space:nowrap;">${esc(fmtDate(c.created_at))}</td>
                        <td><button class="btn btn-secondary btn-sm cust-view" data-id="${esc(c.id)}" type="button">Inspect</button></td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>`}
          </div>
        </div>
      `;

      document.getElementById("cust-search").addEventListener("input", (e) => {
        customerSearch = e.target.value;
        renderCustomers();
      });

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
                  <div class="kv-box"><span>Provider</span><strong>${esc(c.provider)}</strong></div>
                  <div class="kv-box"><span>Last Sign In</span><strong>${esc(fmtDate(c.last_sign_in_at))}</strong></div>
                  <div class="kv-box"><span>Registered</span><strong>${esc(fmtDate(c.created_at))}</strong></div>
                  <div class="kv-box"><span>Active Sessions</span><strong>${esc(det.sessions.filter((s) => s.is_active).length)}</strong></div>
                </div>
                <h4 style="margin:0 0 8px;font-size:13.5px;">Order History (${esc(det.orders.length)})</h4>
                ${det.orders.length === 0
                  ? `<div class="empty-state" style="padding:18px;">No orders linked to this account.</div>`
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
                <p style="font-size:11.5px;color:var(--muted);margin:14px 0 0;">Passwords, refresh tokens, and sensitive auth credentials are never exposed by the admin API.</p>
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
      { key: "profiles", label: "Users / Profiles" },
      { key: "products", label: "Products" },
      { key: "orders", label: "Orders" },
      { key: "order_items", label: "Order Items" },
      { key: "payments", label: "Payments" },
      { key: "cart_items", label: "Cart" },
    ];

    try {
      const data = await api({
        action: "database-table",
        table: dbState.table,
        page: dbState.page,
        page_size: dbState.pageSize,
        search: dbState.search,
      });

      const cols = data.rows.length > 0 ? Object.keys(data.rows[0]) : [];
      const totalPages = Math.max(1, Math.ceil((data.total || 0) / dbState.pageSize));

      viewRoot.innerHTML = `
        <div class="card">
          <div class="tab-strip">
            ${tables.map((t) => `<button class="tab-btn ${dbState.table === t.key ? "active" : ""}" data-table="${t.key}" type="button">${esc(t.label)}</button>`).join("")}
          </div>
          <div class="card-head">
            <h3><code>public.${esc(data.table)}</code> (${esc(data.total)} rows)</h3>
            <div class="toolbar">
              <input class="input" id="db-search" placeholder="Search current page..." value="${esc(dbState.search)}">
              <button class="btn btn-primary btn-sm" id="db-search-btn" type="button">Search</button>
            </div>
          </div>
          <div class="table-wrap">
            ${data.rows.length === 0
              ? `<div class="empty-state">No records in <code>public.${esc(data.table)}</code>.</div>`
              : `<table>
                  <thead>
                    <tr>
                      ${cols.map((c) => `<th>${esc(c)}</th>`).join("")}
                      ${data.table === "products" ? "<th>Action</th>" : ""}
                    </tr>
                  </thead>
                  <tbody>
                    ${data.rows.map((row) => `
                      <tr>
                        ${cols.map((c) => {
                          const v = row[c];
                          const str = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "—");
                          return `<td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(str)}">${esc(str)}</td>`;
                        }).join("")}
                        ${data.table === "products"
                          ? `<td><button class="btn btn-secondary btn-sm prod-edit" data-json="${esc(JSON.stringify(row))}" type="button">Edit</button></td>`
                          : ""}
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

      viewRoot.querySelectorAll(".tab-btn").forEach((b) => {
        b.addEventListener("click", () => {
          dbState.table = b.dataset.table;
          dbState.page = 1;
          dbState.search = "";
          renderDatabase();
        });
      });

      const doSearch = () => {
        dbState.search = document.getElementById("db-search").value.trim();
        renderDatabase();
      };
      document.getElementById("db-search-btn").addEventListener("click", doSearch);
      document.getElementById("db-search").addEventListener("keydown", (e) => {
        if (e.key === "Enter") doSearch();
      });

      document.getElementById("db-prev").addEventListener("click", () => {
        if (dbState.page > 1) { dbState.page -= 1; renderDatabase(); }
      });
      document.getElementById("db-next").addEventListener("click", () => {
        if (dbState.page < totalPages) { dbState.page += 1; renderDatabase(); }
      });

      viewRoot.querySelectorAll(".prod-edit").forEach((btn) => {
        btn.addEventListener("click", () => {
          const row = JSON.parse(btn.dataset.json);
          openModal(
            `Edit Product #${row.id}`,
            `
              <div class="field"><label for="pe-name">Name</label><input class="input" id="pe-name" value="${esc(row.name)}"></div>
              <div class="field"><label for="pe-price">Price (₹)</label><input class="input" id="pe-price" type="number" min="0" step="0.01" value="${esc(row.price)}"></div>
              <div class="field">
                <label for="pe-active">Status</label>
                <select class="select" id="pe-active">
                  <option value="true" ${row.is_active ? "selected" : ""}>Active</option>
                  <option value="false" ${!row.is_active ? "selected" : ""}>Hidden</option>
                </select>
              </div>
            `,
            `
              <button class="btn btn-secondary" type="button" id="pe-cancel">Cancel</button>
              <button class="btn btn-primary" type="button" id="pe-save">Save Changes</button>
            `
          );
          document.getElementById("pe-cancel").addEventListener("click", closeModal);
          document.getElementById("pe-save").addEventListener("click", async () => {
            try {
              await api({
                action: "update-product",
                id: Number(row.id),
                name: document.getElementById("pe-name").value.trim(),
                price: Number(document.getElementById("pe-price").value),
                is_active: document.getElementById("pe-active").value === "true",
              });
              closeModal();
              toast("Product updated.");
              renderDatabase();
            } catch (err) {
              toast(err.message, true);
            }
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

      viewRoot.innerHTML = `
        <div class="alert alert-info">${esc(data.failed_logins_note)}</div>

        <section class="kpi-grid">
          <div class="kpi-card"><div class="kpi-label">Registered Accounts</div><div class="kpi-value">${esc(data.users.length)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Active Sessions</div><div class="kpi-value">${esc(activeSessions.length)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Auth Audit Entries</div><div class="kpi-value">${esc(data.audit_logs.length)}</div></div>
          <div class="kpi-card"><div class="kpi-label">Security Events</div><div class="kpi-value">${esc(data.activity_logs.length)}</div></div>
        </section>

        <div class="card">
          <div class="card-head"><h3>Registered Users &amp; Last Sign-In</h3></div>
          <div class="table-wrap">
            ${data.users.length === 0
              ? `<div class="empty-state">No users registered in Supabase Auth yet.</div>`
              : `<table>
                  <thead><tr><th>User ID</th><th>Email</th><th>Provider</th><th>Confirmed</th><th>Last Sign In</th><th>Registered</th></tr></thead>
                  <tbody>${data.users.map((u) => `
                    <tr>
                      <td class="mono">${esc(String(u.id).slice(0, 12))}…</td>
                      <td>${esc(u.email || u.phone || "—")}</td>
                      <td>${esc(u.provider)}</td>
                      <td><span class="badge ${u.email_confirmed_at ? "badge-green" : "badge-amber"}">${u.email_confirmed_at ? "Yes" : "Pending"}</span></td>
                      <td style="font-size:12.5px;color:var(--muted);">${esc(fmtDate(u.last_sign_in_at))}</td>
                      <td style="font-size:12.5px;color:var(--muted);">${esc(fmtDate(u.created_at))}</td>
                    </tr>
                  `).join("")}</tbody>
                </table>`}
          </div>
        </div>

        <div class="card">
          <div class="card-head"><h3>Active &amp; Recent Sessions</h3></div>
          <div class="table-wrap">
            ${data.sessions.length === 0
              ? `<div class="empty-state">No sessions found in <code>auth.sessions</code>.</div>`
              : `<table>
                  <thead><tr><th>Email</th><th>Status</th><th>AAL</th><th>IP</th><th>User Agent</th><th>Updated</th></tr></thead>
                  <tbody>${data.sessions.map((s) => `
                    <tr>
                      <td>${esc(s.email || s.user_id)}</td>
                      <td><span class="badge ${s.is_active ? "badge-green" : "badge-slate"}">${s.is_active ? "Active" : "Expired"}</span></td>
                      <td class="mono">${esc(s.aal || "—")}</td>
                      <td class="mono">${esc(s.ip || "—")}</td>
                      <td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(s.user_agent || "")}">${esc(s.user_agent || "—")}</td>
                      <td style="font-size:12.5px;color:var(--muted);">${esc(fmtDate(s.updated_at || s.created_at))}</td>
                    </tr>
                  `).join("")}</tbody>
                </table>`}
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-head"><h3>Supabase Auth Audit Logs</h3></div>
            <div class="table-wrap">
              ${data.audit_logs.length === 0
                ? `<div class="empty-state">No entries in <code>auth.audit_log_entries</code> yet.</div>`
                : `<table>
                    <thead><tr><th>Action</th><th>Actor</th><th>IP</th><th>Time</th></tr></thead>
                    <tbody>${data.audit_logs.map((a) => `
                      <tr>
                        <td class="mono">${esc(a.action || "—")}</td>
                        <td>${esc(a.actor_email || a.actor_id || "—")}</td>
                        <td class="mono">${esc(a.ip_address || "—")}</td>
                        <td style="font-size:12px;">${esc(fmtDate(a.created_at))}</td>
                      </tr>
                    `).join("")}</tbody>
                  </table>`}
            </div>
          </div>

          <div class="card">
            <div class="card-head"><h3>Admin Security / Activity Logs</h3></div>
            <div class="table-wrap">
              ${data.activity_logs.length === 0
                ? `<div class="empty-state">No events in <code>public.auth_activity_logs</code> yet.</div>`
                : `<table>
                    <thead><tr><th>Event</th><th>Email</th><th>Time</th></tr></thead>
                    <tbody>${data.activity_logs.map((l) => `
                      <tr>
                        <td><span class="badge ${badgeClass(l.event_type)}">${esc(l.event_type)}</span></td>
                        <td>${esc(l.email || l.user_id || "—")}</td>
                        <td style="font-size:12px;">${esc(fmtDate(l.created_at))}</td>
                      </tr>
                    `).join("")}</tbody>
                  </table>`}
            </div>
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

  // Boot & verify admin privileges server-side before revealing UI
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
