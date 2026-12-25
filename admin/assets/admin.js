(() => {
  const cfg = window.CAMPUS_BITES_CONFIG;
  const authGate = document.getElementById("auth-gate");

  if (!window.supabase || !cfg) {
    if (authGate) {
      authGate.innerHTML = `<div style="max-width:420px;padding:24px;"><h2 style="margin:0 0 8px;">Unable to load Admin Panel</h2><p style="color:#64748b;font-size:14px;margin:0 0 14px;">Could not load the Supabase client script. Check your internet connection or disable content blockers, then refresh.</p><button class="btn btn-primary" type="button" onclick="location.reload()">Refresh Page</button></div>`;
    }
    return;
  }

  const supabase = window.supabase.createClient(cfg.supabaseUrl, cfg.supabasePublishableKey);
  const SOUND_PREF_KEY = "campus_bites_admin_sound_enabled";

  const memStore = new Map();
  function safeGet(k) {
    try { return localStorage.getItem(k); } catch { return memStore.has(k) ? memStore.get(k) : null; }
  }
  function safeSet(k, v) {
    memStore.set(k, String(v));
    try { localStorage.setItem(k, String(v)); } catch {}
  }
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
  const pendingPill = document.getElementById("pending-pill");
  const soundToggle = document.getElementById("sound-toggle");
  const rtBadge = document.getElementById("rt-badge");
  const refreshBtn = document.getElementById("refresh-btn");
  const logoutBtn = document.getElementById("logout-btn");
  const navBtns = Array.from(document.querySelectorAll(".nav-btn"));

  let session = null;
  let currentView = "orders";
  let statusFilter = "ALL";
  let ordersCache = [];
  let settingsCache = { upi_id: "", stall_name: "CAMPUS BITES" };
  let dbTable = "orders";
  let realtimeChannel = null;
  let pollTimer = null;
  let audioCtx = null;
  let hasLoadedOrdersOnce = false;
  const seenOrderIds = new Set();

  let soundEnabled = safeGet(SOUND_PREF_KEY) !== "false";

  const TITLES = {
    orders: "Live Orders",
    sales: "Daily Sales (IST)",
    menu: "Menu / Sold Out",
    settings: "UPI Settings",
    database: "Database",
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
    return `₹${Number(n ?? 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  }

  function fmtTime(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString("en-IN", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function statusBadge(status) {
    const s = String(status || "pending").toLowerCase();
    if (s === "pending") return `<span class="badge badge-amber">pending</span>`;
    if (s === "accepted") return `<span class="badge badge-blue">accepted</span>`;
    if (s === "paid") return `<span class="badge badge-green">paid</span>`;
    if (s === "rejected") return `<span class="badge badge-red">rejected</span>`;
    if (s === "cancelled") return `<span class="badge badge-slate">cancelled</span>`;
    return `<span class="badge badge-slate">${esc(s)}</span>`;
  }

  function buildUpiUrl(upiId, stallName, total, orderNo) {
    if (!upiId) return "";
    const pn = stallName || "CAMPUS BITES";
    const am = Number(total || 0).toFixed(2);
    return `upi://pay?pa=${encodeURIComponent(upiId)}&pn=${encodeURIComponent(pn)}&am=${am}&cu=INR&tn=${encodeURIComponent(`Order #${orderNo}`)}`;
  }

  function updateSoundButton() {
    if (!soundToggle) return;
    soundToggle.textContent = soundEnabled ? "Sound On" : "Sound Off";
    soundToggle.classList.toggle("btn-primary", soundEnabled);
    soundToggle.classList.toggle("btn-secondary", !soundEnabled);
  }

  function unlockAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    } catch {}
  }

  // Defer AudioContext creation off the pointerdown event so first button taps stay instant (good INP).
  let audioUnlockScheduled = false;
  function scheduleUnlockAudio() {
    if (!soundEnabled || audioCtx || audioUnlockScheduled) return;
    audioUnlockScheduled = true;
    setTimeout(() => {
      audioUnlockScheduled = false;
      unlockAudio();
    }, 0);
  }
  document.addEventListener("click", scheduleUnlockAudio, { once: true, passive: true });
  if (soundToggle) {
    updateSoundButton();
    soundToggle.addEventListener("click", () => {
      soundEnabled = !soundEnabled;
      safeSet(SOUND_PREF_KEY, String(soundEnabled));
      updateSoundButton();
      if (soundEnabled) {
        unlockAudio();
        playNewOrderChime();
      }
    });
  }

  function playNewOrderChime() {
    if (!soundEnabled) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
      const now = audioCtx.currentTime;
      const freqs = [880, 1174.66];
      freqs.forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, now + idx * 0.14);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.14);
        gain.gain.exponentialRampToValueAtTime(0.22, now + idx * 0.14 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.14 + 0.28);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + idx * 0.14);
        osc.stop(now + idx * 0.14 + 0.3);
      });
    } catch {}
  }

  function alertNewOrder(order) {
    playNewOrderChime();
    try {
      if (navigator.vibrate) navigator.vibrate([220, 100, 220]);
    } catch {}
    const cname = order.customer_name && order.customer_name !== "Guest" ? ` from ${order.customer_name}` : "";
    const pmode = String(order.payment_method || "PAY_AT_COUNTER").toUpperCase() === "UPI" ? "UPI" : "Cash";
    toast(`New Order #${order.order_no ?? order.id}${cname} • ${pmode} (${money(order.total ?? order.total_amount)})!`);
  }

  function toast(msg, isError = false) {
    const el = document.createElement("div");
    el.className = `toast${isError ? " error" : ""}`;
    el.textContent = msg;
    toastRoot.innerHTML = "";
    toastRoot.appendChild(el);
    setTimeout(() => { if (toastRoot.contains(el)) el.remove(); }, 3400);
  }

  function loadingHtml(label = "Loading...") {
    return `<div class="loading-state"><div class="spinner"></div><p>${esc(label)}</p></div>`;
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

    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      await supabase.auth.signOut();
      window.location.replace("/admin/login?reason=unauthorized");
      throw new Error(data.error || "Unauthorized");
    }
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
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

  // For Cash (PAY_AT_COUNTER) orders, show Collect Cash prompt with optional UPI QR switch
  function openCollectCashModal(order, upiOverride) {
    const cname = order.customer_name && order.customer_name !== "Guest" ? ` (${order.customer_name})` : "";
    openModal(
      `Collect Cash — Order #${order.order_no}${cname}`,
      `
        <div class="qr-modal-box">
          <div class="qr-amount">${money(order.total)}</div>
          <span class="badge badge-amber" style="font-size:13px;padding:6px 12px;">Cash at Counter</span>
          <p style="margin:6px 0 0;font-size:13.5px;color:var(--muted);max-width:340px;">
            Collect cash from the customer at the counter, then tap <strong>Mark as Paid</strong>.
          </p>
          <button class="btn btn-secondary btn-sm" type="button" id="cash-show-qr" style="margin-top:6px;">Show UPI QR Instead</button>
        </div>
      `,
      `
        <button class="btn btn-secondary" type="button" id="cash-close">Close</button>
        <button class="btn btn-success" type="button" id="cash-mark-paid">Mark as Paid</button>
      `
    );
    document.getElementById("cash-close").addEventListener("click", closeModal);
    document.getElementById("cash-show-qr").addEventListener("click", () => {
      closeModal();
      openUpiQrModal(order, upiOverride);
    });
    document.getElementById("cash-mark-paid").addEventListener("click", async () => {
      const btn = document.getElementById("cash-mark-paid");
      btn.disabled = true;
      btn.textContent = "Saving...";
      try {
        await api({ action: "set-order-status", order_id: order.id, status: "paid" });
        closeModal();
        toast(`Order #${order.order_no} marked as paid (Cash)!`);
        await fetchOrders();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
        btn.textContent = "Mark as Paid";
      }
    });
  }

  // Generate UPI QR code strictly on the ADMIN screen (never on customer screen!)
  function openUpiQrModal(order, upiOverride) {
    const upiId = (upiOverride?.upi_id ?? settingsCache.upi_id ?? "").trim();
    const stallName = (upiOverride?.stall_name ?? settingsCache.stall_name ?? "CAMPUS BITES").trim() || "CAMPUS BITES";
    const upiUrl = upiOverride?.upi_url || buildUpiUrl(upiId, stallName, order.total, order.order_no);

    if (!upiId) {
      openModal(
        `Order #${order.order_no} Accepted`,
        `<div class="alert alert-warn">No UPI ID is set yet. Go to <strong>UPI Settings</strong> to add your UPI ID so QR codes can be generated automatically.</div>`,
        `<button class="btn btn-secondary" type="button" id="qr-close">Close</button>
         <button class="btn btn-primary" type="button" id="qr-go-settings">Open UPI Settings</button>`
      );
      document.getElementById("qr-close").addEventListener("click", closeModal);
      document.getElementById("qr-go-settings").addEventListener("click", () => {
        closeModal();
        switchView("settings");
      });
      return;
    }

    openModal(
      `Collect Payment — Order #${order.order_no}${order.customer_name && order.customer_name !== "Guest" ? ` (${order.customer_name})` : ""}`,
      `
        <div class="qr-modal-box">
          <div class="qr-amount">${money(order.total)}</div>
          <div style="font-size:13px;color:var(--muted);">${esc(stallName)} • <span class="mono">${esc(upiId)}</span></div>
          <div id="admin-qr-holder" class="qr-canvas-holder"></div>
          <p style="margin:0;font-size:12.5px;color:var(--muted);max-width:340px;">
            Show this QR code to the customer at the counter. After you confirm payment on your phone, tap <strong>Mark as Paid</strong>.
          </p>
          <a class="btn btn-secondary btn-sm" href="${esc(upiUrl)}">Open UPI Link</a>
        </div>
      `,
      `
        <button class="btn btn-secondary" type="button" id="qr-close">Close</button>
        <button class="btn btn-success" type="button" id="qr-mark-paid">Mark as Paid</button>
      `
    );

    const holder = document.getElementById("admin-qr-holder");
    if (holder) {
      holder.style.minWidth = "220px";
      holder.style.minHeight = "220px";
      holder.style.display = "grid";
      holder.style.placeItems = "center";
    }
    // Render QR matrix after the modal paints so the tap response stays fast (low INP).
    requestAnimationFrame(() => {
      setTimeout(() => {
        const target = document.getElementById("admin-qr-holder");
        if (!target) return;
        target.innerHTML = "";
        if (window.QRCode) {
          new window.QRCode(target, {
            text: upiUrl,
            width: 220,
            height: 220,
            colorDark: "#0f172a",
            colorLight: "#ffffff",
            correctLevel: window.QRCode.CorrectLevel.M,
          });
        } else {
          target.innerHTML = `<div class="mono" style="padding:12px;word-break:break-all;font-size:12px;">${esc(upiUrl)}</div>`;
        }
      }, 0);
    });

    document.getElementById("qr-close").addEventListener("click", closeModal);
    document.getElementById("qr-mark-paid").addEventListener("click", async () => {
      const btn = document.getElementById("qr-mark-paid");
      btn.disabled = true;
      btn.textContent = "Saving...";
      try {
        await api({ action: "set-order-status", order_id: order.id, status: "paid" });
        closeModal();
        toast(`Order #${order.order_no} marked as paid!`);
        await fetchOrders();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
        btn.textContent = "Mark as Paid";
      }
    });
  }

  function updatePendingBadge() {
    const pendingCount = ordersCache.filter((o) => !o.archived_at && o.status === "pending").length;
    pendingPill.textContent = String(pendingCount);
    pendingPill.hidden = pendingCount === 0;
  }

  function renderOrderCards() {
    const activeOrders = ordersCache.filter((o) => !o.archived_at);
    const archivedOrders = ordersCache.filter((o) => Boolean(o.archived_at));

    // Revenue ALWAYS includes archived paid orders so totals never drop!
    const allPaidOrders = ordersCache.filter((o) => o.status === "paid");
    const paidTotal = allPaidOrders.reduce((acc, o) => acc + Number(o.total || 0), 0);

    const counts = {
      ALL: activeOrders.length,
      pending: activeOrders.filter((o) => o.status === "pending").length,
      accepted: activeOrders.filter((o) => o.status === "accepted").length,
      paid: activeOrders.filter((o) => o.status === "paid").length,
      rejected: activeOrders.filter((o) => o.status === "rejected" || o.status === "cancelled").length,
      archived: archivedOrders.length,
    };

    const visible =
      statusFilter === "ALL"
        ? activeOrders
        : statusFilter === "archived"
        ? archivedOrders
        : statusFilter === "rejected"
        ? activeOrders.filter((o) => o.status === "rejected" || o.status === "cancelled")
        : activeOrders.filter((o) => o.status === statusFilter);

    viewRoot.innerHTML = `
      <section class="kpi-grid">
        <div class="kpi-card"><div class="kpi-label">Pending Requests</div><div class="kpi-value" style="color:var(--amber);">${esc(counts.pending)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Accepted (Unpaid)</div><div class="kpi-value" style="color:var(--blue);">${esc(counts.accepted)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Paid Orders (Total)</div><div class="kpi-value" style="color:var(--green);">${esc(allPaidOrders.length)}</div></div>
        <div class="kpi-card"><div class="kpi-label">Paid Revenue (Incl. Archived)</div><div class="kpi-value">${money(paidTotal)}</div></div>
      </section>

      <div class="card">
        <div class="tab-strip">
          ${[
            ["ALL", `Active (${counts.ALL})`],
            ["pending", `Pending (${counts.pending})`],
            ["accepted", `Accepted (${counts.accepted})`],
            ["paid", `Paid (${counts.paid})`],
            ["rejected", `Rejected / Cancelled (${counts.rejected})`],
            ["archived", `Archived (${counts.archived})`],
          ].map(([k, lbl]) => `<button class="tab-btn filter-tab ${statusFilter === k ? "active" : ""}" data-status="${k}" type="button">${esc(lbl)}</button>`).join("")}
        </div>
        <div class="card-body">
          ${visible.length === 0
            ? `<div class="empty-state">No ${statusFilter === "ALL" ? "active " : esc(statusFilter) + " "}orders yet. New requests appear here automatically.</div>`
            : `<div class="orders-grid">
                ${visible.map((o) => {
                  const items = Array.isArray(o.items) ? o.items : [];
                  const discount = Number(o.discount_amount || 0);
                  const isArchived = Boolean(o.archived_at);
                  return `
                    <article class="order-card ${o.status === "pending" ? "is-pending" : o.status === "accepted" ? "is-accepted" : ""}">
                      <div class="order-card-head">
                        <span class="order-no">#${esc(o.order_no)}</span>
                        <div style="display:flex;gap:6px;align-items:center;">
                          ${isArchived ? `<span class="badge badge-slate">archived</span>` : ""}
                          ${statusBadge(o.status)}
                        </div>
                      </div>
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
                        <div style="font-size:14px;font-weight:700;color:var(--text);">${esc(o.customer_name || "Guest")}</div>
                        ${String(o.payment_method || "PAY_AT_COUNTER").toUpperCase() === "UPI"
                          ? `<span class="badge badge-blue">UPI</span>`
                          : `<span class="badge badge-amber">Cash</span>`}
                      </div>
                      <div style="font-size:12px;color:var(--muted);">${esc(fmtTime(o.created_at))}</div>
                      <div class="order-items-box">
                        ${items.length === 0
                          ? `<span>—</span>`
                          : items.map((it) => {
                              const name = it.product_name ?? it.name ?? "Item";
                              const qty = Number(it.quantity ?? it.qty ?? 1);
                              const lt = Number(it.line_total ?? Number(it.unit_price ?? 0) * qty);
                              return `<div class="order-item-line"><span>${esc(name)} × <strong>${esc(qty)}</strong></span><span>${money(lt)}</span></div>`;
                            }).join("")}
                        ${discount > 0 ? `<div class="order-item-line" style="color:var(--green);"><span>Combo Offer (2 for ₹50)</span><span>−${money(discount)}</span></div>` : ""}
                        <div class="order-total-line">
                          <span>Total</span>
                          <span>${money(o.total)}</span>
                        </div>
                      </div>
                      <div class="order-card-actions">
                        ${!isArchived && o.status === "pending" ? `
                          <button class="btn btn-success btn-sm act-accept" data-id="${esc(o.id)}" type="button">Accept</button>
                          <button class="btn btn-danger btn-sm act-reject" data-id="${esc(o.id)}" type="button">Reject</button>
                        ` : ""}
                        ${!isArchived && o.status === "accepted" ? `
                          <button class="btn btn-primary btn-sm act-qr" data-id="${esc(o.id)}" type="button">Show UPI QR</button>
                          <button class="btn btn-success btn-sm act-paid" data-id="${esc(o.id)}" type="button">Mark as Paid</button>
                        ` : ""}
                        ${o.status === "paid" && !isArchived ? `
                          <button class="btn btn-secondary btn-sm act-archive" data-id="${esc(o.id)}" data-no="${esc(o.order_no)}" type="button">Archive</button>
                        ` : ""}
                        ${o.status === "paid" && isArchived ? `
                          <button class="btn btn-secondary btn-sm act-unarchive" data-id="${esc(o.id)}" data-no="${esc(o.order_no)}" type="button">Restore</button>
                        ` : ""}
                        ${o.status !== "paid" ? `
                          <button class="btn btn-secondary btn-sm act-del" data-id="${esc(o.id)}" data-no="${esc(o.order_no)}" type="button">Delete</button>
                        ` : ""}
                      </div>
                    </article>
                  `;
                }).join("")}
              </div>`}
        </div>
      </div>
    `;

    viewRoot.querySelectorAll(".filter-tab").forEach((b) =>
      b.addEventListener("click", () => {
        statusFilter = b.dataset.status;
        renderOrderCards();
      })
    );

    viewRoot.querySelectorAll(".act-accept").forEach((btn) =>
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Accepting...";
        try {
          const res = await api({ action: "set-order-status", order_id: Number(btn.dataset.id), status: "accepted" });
          toast(`Order #${res.order.order_no} accepted!`);
          await fetchOrders();
          if (String(res.order.payment_method || "PAY_AT_COUNTER").toUpperCase() === "UPI") {
            openUpiQrModal(res.order, res.upi);
          } else {
            openCollectCashModal(res.order, res.upi);
          }
        } catch (err) {
          toast(err.message, true);
          await fetchOrders();
        }
      })
    );

    viewRoot.querySelectorAll(".act-reject").forEach((btn) =>
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Rejecting...";
        try {
          const res = await api({ action: "set-order-status", order_id: Number(btn.dataset.id), status: "rejected" });
          toast(`Order #${res.order.order_no} rejected.`);
          await fetchOrders();
        } catch (err) {
          toast(err.message, true);
          await fetchOrders();
        }
      })
    );

    viewRoot.querySelectorAll(".act-qr").forEach((btn) =>
      btn.addEventListener("click", () => {
        const order = ordersCache.find((o) => Number(o.id) === Number(btn.dataset.id));
        if (order) openUpiQrModal(order);
      })
    );

    viewRoot.querySelectorAll(".act-paid").forEach((btn) =>
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        btn.textContent = "Saving...";
        try {
          const res = await api({ action: "set-order-status", order_id: Number(btn.dataset.id), status: "paid" });
          toast(`Order #${res.order.order_no} marked as paid!`);
          await fetchOrders();
        } catch (err) {
          toast(err.message, true);
          await fetchOrders();
        }
      })
    );

    viewRoot.querySelectorAll(".act-archive").forEach((btn) =>
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api({ action: "archive-order", order_id: Number(btn.dataset.id) });
          toast(`Order #${btn.dataset.no} archived (kept in revenue total).`);
          await fetchOrders();
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      })
    );

    viewRoot.querySelectorAll(".act-unarchive").forEach((btn) =>
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          await api({ action: "unarchive-order", order_id: Number(btn.dataset.id) });
          toast(`Order #${btn.dataset.no} restored.`);
          await fetchOrders();
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      })
    );

    viewRoot.querySelectorAll(".act-del").forEach((btn) =>
      btn.addEventListener("click", async () => {
        if (!window.confirm(`Permanently delete Order #${btn.dataset.no}?`)) return;
        btn.disabled = true;
        try {
          const res = await api({ action: "delete-order", order_id: Number(btn.dataset.id) });
          toast(res.archived ? `Order #${btn.dataset.no} archived (paid orders cannot be deleted).` : `Order #${btn.dataset.no} deleted.`);
          await fetchOrders();
        } catch (err) {
          toast(err.message, true);
          btn.disabled = false;
        }
      })
    );
  }

  let fetchInFlight = false;
  async function fetchOrders(showLoader = false) {
    if (fetchInFlight && !showLoader) return;
    fetchInFlight = true;
    if (showLoader && currentView === "orders") viewRoot.innerHTML = loadingHtml("Loading orders...");
    try {
      const data = await api({ action: "orders", status: "ALL" });
      const incoming = data.orders ?? [];

      // Alert only once for each genuinely new pending order (deduped across Realtime + polling)
      if (hasLoadedOrdersOnce) {
        for (const o of incoming) {
          if (!seenOrderIds.has(o.id) && o.status === "pending" && !o.archived_at) {
            alertNewOrder(o);
          }
        }
      }
      incoming.forEach((o) => seenOrderIds.add(o.id));
      hasLoadedOrdersOnce = true;

      ordersCache = incoming;
      if (data.settings) settingsCache = data.settings;
      updatePendingBadge();
      if (currentView === "orders") renderOrderCards();
    } catch (err) {
      if (currentView === "orders" && showLoader) {
        viewRoot.innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`;
      }
    } finally {
      fetchInFlight = false;
    }
  }

  async function renderSettings() {
    viewRoot.innerHTML = loadingHtml("Loading UPI settings...");
    try {
      const data = await api({ action: "get-settings" });
      settingsCache = data.settings ?? { upi_id: "", stall_name: "CAMPUS BITES" };

      viewRoot.innerHTML = `
        <div class="card" style="max-width:540px;">
          <div class="card-head"><h3>Editable UPI Setting</h3></div>
          <div class="card-body">
            <div class="alert alert-info" style="font-size:13px;">
              This UPI ID is kept private to the admin panel and used to generate the QR code on <strong>your screen</strong> when you tap <strong>Accept</strong> on an order.
            </div>
            <form id="settings-form">
              <div class="field">
                <label for="st-stall">Stall Name</label>
                <input class="input" id="st-stall" required value="${esc(settingsCache.stall_name || "CAMPUS BITES")}">
              </div>
              <div class="field">
                <label for="st-upi">UPI ID</label>
                <input class="input mono" id="st-upi" placeholder="e.g. 7386766424-2@ybl" value="${esc(settingsCache.upi_id || "")}" required>
              </div>
              <button class="btn btn-primary btn-block" id="st-save" type="submit">Save UPI Setting</button>
            </form>
          </div>
        </div>
      `;

      document.getElementById("settings-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const btn = document.getElementById("st-save");
        btn.disabled = true;
        btn.textContent = "Saving...";
        try {
          const res = await api({
            action: "update-settings",
            stall_name: document.getElementById("st-stall").value.trim(),
            upi_id: document.getElementById("st-upi").value.trim(),
          });
          settingsCache = res.settings;
          toast("UPI setting saved!");
        } catch (err) {
          toast(err.message, true);
        } finally {
          btn.disabled = false;
          btn.textContent = "Save UPI Setting";
        }
      });
    } catch (err) {
      viewRoot.innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`;
    }
  }

  async function renderDatabase() {
    viewRoot.innerHTML = loadingHtml(`Loading ${dbTable}...`);
    const tables = ["orders", "settings", "products", "order_items", "payments", "profiles"];
    try {
      const data = await api({ action: "database-table", table: dbTable });
      const cols = data.rows.length > 0 ? Object.keys(data.rows[0]) : [];
      viewRoot.innerHTML = `
        <div class="card">
          <div class="tab-strip">
            ${tables.map((t) => `<button class="tab-btn db-tab ${dbTable === t ? "active" : ""}" data-table="${t}" type="button">${t}</button>`).join("")}
          </div>
          <div class="card-head"><h3><code>public.${esc(data.table)}</code> (${esc(data.total)} rows)</h3></div>
          <div class="table-wrap">
            ${data.rows.length === 0
              ? `<div class="empty-state">No records.</div>`
              : `<table>
                  <thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
                  <tbody>${data.rows.map((r) => `<tr>${cols.map((c) => {
                    const v = r[c];
                    const s = typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? "—");
                    return `<td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${esc(s)}">${esc(s)}</td>`;
                  }).join("")}</tr>`).join("")}</tbody>
                </table>`}
          </div>
        </div>
      `;
      viewRoot.querySelectorAll(".db-tab").forEach((b) =>
        b.addEventListener("click", () => { dbTable = b.dataset.table; renderDatabase(); })
      );
    } catch (err) {
      viewRoot.innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`;
    }
  }

  function startAdminRealtimeAndPolling() {
    if (realtimeChannel) supabase.removeChannel(realtimeChannel);
    if (pollTimer) clearInterval(pollTimer);
    rtBadge.textContent = "Connecting…";
    rtBadge.className = "badge badge-slate";

    realtimeChannel = supabase
      .channel("admin-orders-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "orders" },
        () => {
          fetchOrders(false);
        }
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          rtBadge.textContent = "● Live";
          rtBadge.className = "badge badge-green";
          // Reload immediately on connect AND on every reconnect so no order is ever missed.
          fetchOrders(false);
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          rtBadge.textContent = "Polling Backup";
          rtBadge.className = "badge badge-amber";
        }
      });

    // Polling backup every 10 seconds alongside Realtime
    pollTimer = setInterval(() => {
      fetchOrders(false);
    }, 10000);
  }

  // Reload right away when admin unlocks phone or returns to tab
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && session) fetchOrders(false);
  });
  window.addEventListener("online", () => {
    if (session) fetchOrders(false);
  });

  async function renderDailySales() {
    viewRoot.innerHTML = loadingHtml("Calculating today's sales (Asia/Kolkata)...");
    try {
      const data = await api({ action: "daily-sales-summary" });
      const s = data.summary ?? {};
      const items = Array.isArray(s.items_sold) ? s.items_sold : [];

      viewRoot.innerHTML = `
        <div class="alert alert-info" style="font-size:13px;margin-bottom:14px;">
          <strong>Today (${esc(s.date_ist || "—")} • Asia/Kolkata / IST)</strong> — Calculated on the server from paid orders only. Includes archived paid orders. Excludes pending, accepted, rejected, and cancelled orders.
        </div>

        <section class="kpi-grid">
          <div class="kpi-card">
            <div class="kpi-label">Paid Revenue</div>
            <div class="kpi-value" style="color:var(--green);">${money(s.paid_revenue)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Paid Orders</div>
            <div class="kpi-value">${esc(s.paid_orders_count ?? 0)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Cash Total</div>
            <div class="kpi-value" style="color:var(--amber);">${money(s.cash_total)}</div>
            <div style="font-size:12px;color:var(--muted);margin-top:4px;">${esc(s.cash_orders_count ?? 0)} order(s)</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">UPI Total</div>
            <div class="kpi-value" style="color:var(--blue);">${money(s.upi_total)}</div>
            <div style="font-size:12px;color:var(--muted);margin-top:4px;">${esc(s.upi_orders_count ?? 0)} order(s)</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Combo Discounts</div>
            <div class="kpi-value">${money(s.total_combo_discount)}</div>
          </div>
          <div class="kpi-card">
            <div class="kpi-label">Items Sold</div>
            <div class="kpi-value">${esc(s.total_items_sold ?? 0)}</div>
          </div>
        </section>

        <div class="card">
          <div class="card-head">
            <h3>Quantity Sold per Item</h3>
          </div>
          <div class="table-wrap">
            ${items.length === 0
              ? `<div class="empty-state">No paid orders yet today (${esc(s.date_ist || "IST")}).</div>`
              : `<table>
                  <thead>
                    <tr>
                      <th>Item</th>
                      <th>Qty Sold</th>
                      <th>Line Total (before combo)</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${items.map((it) => `
                      <tr>
                        <td><strong>${esc(it.product_name)}</strong></td>
                        <td>${esc(it.quantity)}</td>
                        <td>${money(it.revenue)}</td>
                      </tr>
                    `).join("")}
                  </tbody>
                </table>`}
          </div>
        </div>
      `;
    } catch (err) {
      viewRoot.innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`;
    }
  }

  async function renderMenuManager() {
    viewRoot.innerHTML = loadingHtml("Loading menu items...");
    try {
      const data = await api({ action: "products" });
      const products = data.products ?? [];

      viewRoot.innerHTML = `
        <div class="alert alert-info" style="font-size:13px;margin-bottom:14px;">
          Sold-out items remain visible on the customer page with a <strong>Sold out</strong> label and disabled buttons. New or existing cart orders containing them are rejected by the server.
        </div>

        <div class="card">
          <div class="card-head"><h3>Products (${esc(products.length)})</h3></div>
          <div class="table-wrap">
            ${products.length === 0
              ? `<div class="empty-state">No products found.</div>`
              : `<table>
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Price</th>
                      <th>Status</th>
                      <th style="text-align:right;">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${products.map((p) => {
                      const avail = p.is_active !== false;
                      return `
                        <tr>
                          <td>
                            <div style="display:flex;align-items:center;gap:10px;">
                              ${p.image_url ? `<img src="/${esc(String(p.image_url).replace(/^\/+/, ""))}" alt="${esc(p.name)}" style="width:40px;height:40px;object-fit:contain;border-radius:8px;background:#f8fafc;border:1px solid var(--border);flex-shrink:0;">` : ""}
                              <div>
                                <strong>${esc(p.name)}</strong>
                                <div class="mono" style="font-size:11.5px;color:var(--muted);">${esc(p.slug)}</div>
                              </div>
                            </div>
                          </td>
                          <td>${money(p.price)}</td>
                          <td>
                            ${avail
                              ? `<span class="badge badge-green">Available</span>`
                              : `<span class="badge badge-red">Sold out</span>`}
                          </td>
                          <td style="text-align:right;">
                            <button
                              class="btn btn-sm ${avail ? "btn-danger" : "btn-success"} act-toggle-stock"
                              data-id="${esc(p.id)}"
                              data-name="${esc(p.name)}"
                              data-next="${avail ? "false" : "true"}"
                              type="button"
                            >${avail ? "Mark Sold Out" : "Mark Available"}</button>
                          </td>
                        </tr>
                      `;
                    }).join("")}
                  </tbody>
                </table>`}
          </div>
        </div>
      `;

      viewRoot.querySelectorAll(".act-toggle-stock").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const id = Number(btn.dataset.id);
          const nextActive = btn.dataset.next === "true";
          const name = btn.dataset.name;
          btn.disabled = true;
          btn.textContent = "Saving...";
          try {
            await api({ action: "update-product", id, is_active: nextActive });
            toast(`${name} marked as ${nextActive ? "Available" : "Sold out"}.`);
            await renderMenuManager();
          } catch (err) {
            toast(err.message, true);
            await renderMenuManager();
          }
        });
      });
    } catch (err) {
      viewRoot.innerHTML = `<div class="alert alert-error">${esc(err.message)}</div>`;
    }
  }

  function switchView(view) {
    currentView = view;
    pageTitle.textContent = TITLES[view] || "Admin";
    navBtns.forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    closeSidebar();
    if (view === "orders") return fetchOrders(true);
    if (view === "sales") return renderDailySales();
    if (view === "menu") return renderMenuManager();
    if (view === "settings") return renderSettings();
    if (view === "database") return renderDatabase();
  }

  navBtns.forEach((b) => b.addEventListener("click", () => switchView(b.dataset.view)));
  refreshBtn.addEventListener("click", () => switchView(currentView));

  logoutBtn.addEventListener("click", async () => {
    logoutBtn.disabled = true;
    if (pollTimer) clearInterval(pollTimer);
    if (realtimeChannel) supabase.removeChannel(realtimeChannel);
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
      adminEmailEl.textContent = verified.admin.email || session.user.email || "Admin";
      adminRoleEl.textContent = verified.admin.role || "admin";
      authGate.hidden = true;
      appShell.hidden = false;
      await switchView("orders");
      startAdminRealtimeAndPolling();
    } catch {
      window.location.replace("/admin/login?reason=unauthorized");
    }
  })();
})();
