(() => {
  const SUPABASE_URL = "https://onwansubjrjjnvxqygay.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_9v7yefbNiZPE858TD4ltzw_wEcRPVrT";
  const ACTIVE_ORDER_KEY = "campus_bites_active_order_v1";
  const PENDING_CHECKOUT_KEY = "campus_bites_pending_checkout_v1";
  const DEVICE_ID_KEY = "campus_bites_device_id_v1";
  const CUSTOMER_NAME_KEY = "campus_bites_customer_name_v1";

  const store = window.__cbStore;
  if (!store) return;

  // Ordering uses fetch() against storefront-api, so it keeps working even if
  // the Supabase CDN script is blocked or slow (Realtime becomes optional).
  let client = null;
  let realtimeUnavailable = false;
  if (window.supabase && typeof window.supabase.createClient === "function") {
    try {
      client = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
    } catch {
      realtimeUnavailable = true;
    }
  } else {
    realtimeUnavailable = true;
  }

  // Safe storage wrapper: falls back to in-memory Map when localStorage is blocked
  // (e.g., strict private mode or WhatsApp/Instagram in-app WebViews).
  const memoryStorage = new Map();
  let storageBlocked = false;
  try {
    const probeKey = "__cb_probe__";
    localStorage.setItem(probeKey, "1");
    localStorage.removeItem(probeKey);
  } catch {
    storageBlocked = true;
  }

  const safeStorage = {
    getItem(k) {
      if (!storageBlocked) {
        try { return localStorage.getItem(k); } catch { storageBlocked = true; }
      }
      return memoryStorage.has(k) ? memoryStorage.get(k) : null;
    },
    setItem(k, v) {
      memoryStorage.set(k, String(v));
      if (!storageBlocked) {
        try { localStorage.setItem(k, String(v)); } catch { storageBlocked = true; }
      }
    },
    removeItem(k) {
      memoryStorage.delete(k);
      if (!storageBlocked) {
        try { localStorage.removeItem(k); } catch { storageBlocked = true; }
      }
    },
  };
  const fnUrl = `${SUPABASE_URL}/functions/v1/storefront-api`;

  const orderTitle = document.getElementById("order-title");
  const orderSubtitle = document.getElementById("order-subtitle");
  const orderList = document.getElementById("order-list");
  const orderFooter = document.getElementById("order-default-footer");
  const checkoutRoot = document.getElementById("checkout-dynamic-root");
  const orderClose = document.getElementById("order-close");

  let activeChannel = null;
  let pollTimer = null;
  let currentOrderState = null;
  let isOfflineRetrying = false;
  let sendInFlight = false;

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

  function generateUuid() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === "x" ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function getDeviceId() {
    let id = safeStorage.getItem(DEVICE_ID_KEY);
    if (!id) {
      id = generateUuid();
      safeStorage.setItem(DEVICE_ID_KEY, id);
    }
    return id;
  }

  // Combo pricing: any two ₹30 items cost ₹50 (mixing allowed). A single one costs ₹30.
  function computeComboPricing(items) {
    let subtotal = 0;
    let qty30 = 0;
    for (const it of items) {
      const qty = Number(it.quantity ?? it.qty ?? 1);
      const unitPrice = Number(it.unit_price ?? it.unitPrice ?? 0);
      const lineTotal = Number(it.line_total ?? unitPrice * qty);
      subtotal += lineTotal;
      if (Math.abs(unitPrice - 30) < 0.001) qty30 += qty;
    }
    const comboPairs = Math.floor(qty30 / 2);
    const discountAmount = comboPairs * 10;
    const total = Math.max(0, subtotal - discountAmount);
    return { subtotal, comboPairs, discountAmount, total };
  }

  window.__cbComputeCombo = computeComboPricing;

  async function callStoreApi(body) {
    let res;
    try {
      res = await fetch(fnUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": SUPABASE_PUBLISHABLE_KEY,
        },
        body: JSON.stringify(body),
      });
    } catch (netErr) {
      const err = new Error("Network error. Please check your connection.");
      err.isNetwork = true;
      err.status = 0;
      throw err;
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      err.isNetwork = res.status >= 500;
      throw err;
    }
    return data;
  }

  function saveActiveOrder(state) {
    currentOrderState = state;
    if (state) {
      safeStorage.setItem(ACTIVE_ORDER_KEY, JSON.stringify(state));
    } else {
      safeStorage.removeItem(ACTIVE_ORDER_KEY);
    }
  }

  function loadActiveOrder() {
    try {
      const raw = safeStorage.getItem(ACTIVE_ORDER_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.client_token ? parsed : null;
    } catch {
      return null;
    }
  }

  function savePendingCheckout(obj) {
    if (obj) safeStorage.setItem(PENDING_CHECKOUT_KEY, JSON.stringify(obj));
    else safeStorage.removeItem(PENDING_CHECKOUT_KEY);
  }

  function loadPendingCheckout() {
    try {
      const raw = safeStorage.getItem(PENDING_CHECKOUT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  function stopWatchingOrder() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (activeChannel && client) {
      try { client.removeChannel(activeChannel); } catch {}
      activeChannel = null;
    }
  }

  function renderOrderItems(items, total, subtotalOverride, discountOverride) {
    const list = Array.isArray(items) ? items : [];
    const pricing = computeComboPricing(list);
    const subtotal = subtotalOverride !== undefined ? Number(subtotalOverride) : pricing.subtotal;
    const discountAmount = discountOverride !== undefined ? Number(discountOverride) : pricing.discountAmount;
    const comboPairs = discountAmount > 0 ? Math.floor(discountAmount / 10) : 0;
    const finalTotal = total !== undefined ? Number(total) : pricing.total;

    let html = list
      .map((it) => {
        const name = it.product_name ?? it.name ?? "Item";
        const qty = Number(it.quantity ?? it.qty ?? 1);
        const lineTotal = Number(it.line_total ?? Number(it.unit_price ?? 0) * qty);
        return `
          <div class="order-row">
            <span>${esc(name)} × ${esc(qty)}</span>
            <strong>${money(lineTotal)}</strong>
          </div>
        `;
      })
      .join("");

    if (discountAmount > 0) {
      html += `
        <div class="order-row" style="opacity:0.9;">
          <span>Subtotal</span>
          <span>${money(subtotal)}</span>
        </div>
        <div class="order-row" style="background:rgba(16,185,129,0.22);color:#ecfdf5;">
          <span>Combo Offer (2 for ₹50 × ${esc(comboPairs)})</span>
          <strong>−${money(discountAmount)}</strong>
        </div>
      `;
    }

    html += `
      <div class="order-row" style="background:rgba(255,255,255,0.2);font-weight:700;">
        <span>Total</span>
        <span>${money(finalTotal)}</span>
      </div>
    `;
    orderList.innerHTML = html;
  }

  function updateOfflineBanner() {
    const el = document.getElementById("cb-offline-banner");
    if (el) el.hidden = !isOfflineRetrying;
  }

  function loadSavedCustomerName() {
    return (safeStorage.getItem(CUSTOMER_NAME_KEY) || "").trim();
  }

  function saveCustomerName(name) {
    if (name) safeStorage.setItem(CUSTOMER_NAME_KEY, name);
  }

  // Strictly NO QR code, NO UPI ID, NO phone/email/UTR anywhere on customer screens!
  function renderOrderStatus(state) {
    const orderNo = state.order_no;
    const customerName = String(state.customer_name || "").trim();
    const isCash = String(state.payment_method || "PAY_AT_COUNTER").toUpperCase() !== "UPI";
    const payLabel = isCash ? "Cash at Counter" : "UPI at Counter";
    const status = String(state.status || "pending").toLowerCase();
    orderFooter.hidden = true;
    renderOrderItems(state.items, state.total, state.subtotal, state.discount_amount);

    const offlineBanner = `
      <div id="cb-offline-banner" class="cb-note" style="text-align:center;font-size:12px;margin-top:10px;background:rgba(251,191,36,0.25);border-color:rgba(253,230,138,0.65);" ${isOfflineRetrying ? "" : "hidden"}>
        Connection unstable — retrying automatically...
      </div>
    `;

    const compatNotes = [];
    if (realtimeUnavailable) compatNotes.push("Live updates unavailable — checking status every 5 seconds.");
    if (storageBlocked) compatNotes.push("Browser storage is blocked — keep this tab open to track your order.");
    const compatBanner = compatNotes.length
      ? `<div id="cb-compat-banner" class="cb-note" style="text-align:center;font-size:11.5px;margin-top:8px;opacity:0.9;">${esc(compatNotes.join(" "))}</div>`
      : "";

    const nameSub = customerName ? `${customerName} · ${payLabel}` : payLabel;

    if (status === "pending") {
      orderTitle.textContent = orderNo ? `Order #${orderNo}` : "Saved Order";
      orderSubtitle.textContent = nameSub;
      checkoutRoot.innerHTML = `
        <div class="cb-note" style="text-align:center;padding:22px 14px;margin-top:8px;">
          <div style="width:28px;height:28px;border:3px solid rgba(255,255,255,0.35);border-top-color:#fff;border-radius:50%;margin:0 auto 12px;animation:cbSpin 0.8s linear infinite;"></div>
          <strong style="display:block;font-size:15px;">Waiting for the stall to accept your order...</strong>
          <span style="display:block;font-size:12.5px;opacity:0.85;margin-top:6px;">Payment: ${esc(payLabel)}. This screen updates automatically.</span>
        </div>
        ${offlineBanner}
        ${compatBanner}
        <button id="cb-cancel-order" type="button" style="width:100%;margin-top:12px;padding:11px 16px;border-radius:14px;border:1px solid rgba(255,255,255,0.45);background:rgba(0,0,0,0.16);color:#fff;font-size:13.5px;font-weight:600;cursor:pointer;">Cancel Order</button>
      `;
      const cancelBtn = document.getElementById("cb-cancel-order");
      if (cancelBtn) {
        cancelBtn.addEventListener("click", () => handleCancelOrder(state, cancelBtn));
      }
    } else if (status === "accepted") {
      orderTitle.textContent = `Order #${orderNo} Accepted`;
      orderSubtitle.textContent = nameSub;
      const payMsg = isCash
        ? `Please pay ${money(state.total)} cash at the counter.`
        : `Please pay ${money(state.total)} via UPI at the counter.`;
      checkoutRoot.innerHTML = `
        <div class="cb-note" style="text-align:center;padding:22px 14px;margin-top:8px;background:rgba(16,185,129,0.28);border-color:rgba(167,243,208,0.65);">
          <strong style="display:block;font-size:16px;line-height:1.45;">Order accepted${customerName ? `, ${esc(customerName)}` : ""}. Your order number is #${esc(orderNo)}. ${esc(payMsg)}</strong>
        </div>
        ${offlineBanner}
        <button class="cart-checkout-btn" id="cb-new-order" type="button" style="margin-top:14px;">Start New Order</button>
      `;
    } else if (status === "rejected") {
      orderTitle.textContent = `Order #${orderNo}`;
      orderSubtitle.textContent = nameSub;
      checkoutRoot.innerHTML = `
        <div class="cb-note err" style="text-align:center;padding:22px 14px;margin-top:8px;">
          <strong style="display:block;font-size:15.5px;line-height:1.45;">Sorry, this order was not accepted.</strong>
        </div>
        <button class="cart-checkout-btn" id="cb-new-order" type="button" style="margin-top:14px;">Back to Menu</button>
      `;
    } else if (status === "cancelled") {
      orderTitle.textContent = `Order #${orderNo} Cancelled`;
      orderSubtitle.textContent = nameSub;
      checkoutRoot.innerHTML = `
        <div class="cb-note" style="text-align:center;padding:22px 14px;margin-top:8px;">
          <strong style="display:block;font-size:15.5px;line-height:1.45;">Your order was cancelled.</strong>
        </div>
        <button class="cart-checkout-btn" id="cb-new-order" type="button" style="margin-top:14px;">Back to Menu</button>
      `;
    } else if (status === "paid") {
      orderTitle.textContent = `Order #${orderNo} Paid`;
      orderSubtitle.textContent = nameSub;
      checkoutRoot.innerHTML = `
        <div class="cb-note" style="text-align:center;padding:22px 14px;margin-top:8px;background:rgba(16,185,129,0.34);border-color:rgba(167,243,208,0.75);">
          <strong style="display:block;font-size:16px;">Order #${esc(orderNo)} paid. Thank you${customerName ? `, ${esc(customerName)}` : ""}!</strong>
        </div>
        <button class="cart-checkout-btn" id="cb-new-order" type="button" style="margin-top:14px;">Start New Order</button>
      `;
    }

    const newBtn = document.getElementById("cb-new-order");
    if (newBtn) {
      newBtn.addEventListener("click", () => {
        stopWatchingOrder();
        saveActiveOrder(null);
        orderClose.click();
      });
    }
  }

  async function handleCancelOrder(state, cancelBtn) {
    if (!window.confirm(`Cancel Order #${state.order_no}?`)) return;
    cancelBtn.disabled = true;
    cancelBtn.textContent = "Cancelling...";
    try {
      const res = await callStoreApi({
        action: "cancel-request",
        client_token: state.client_token,
      });
      if (res?.order) {
        const updated = {
          ...state,
          status: res.order.status,
          subtotal: res.order.subtotal,
          discount_amount: res.order.discount_amount,
          total: res.order.total,
        };
        saveActiveOrder(updated);
        stopWatchingOrder();
        renderOrderStatus(updated);
      }
    } catch (err) {
      if (err.status === 409) {
        // Order may have just been accepted by admin; refresh immediately.
        await refreshActiveOrderOnce(state);
      } else {
        cancelBtn.disabled = false;
        cancelBtn.textContent = "Cancel Order";
        window.alert(err.message || "Could not cancel order right now. Please try again.");
      }
    }
  }

  function applyOrderPayload(order) {
    if (!currentOrderState || !order) return;
    const normalized = String(order.status || "").toLowerCase();
    const changed =
      currentOrderState.status !== normalized ||
      currentOrderState.order_no !== order.order_no ||
      Number(currentOrderState.total) !== Number(order.total);
    if (!changed) return;

    const updated = {
      ...currentOrderState,
      order_id: order.id ?? currentOrderState.order_id,
      order_no: order.order_no ?? currentOrderState.order_no,
      customer_name: order.customer_name ?? currentOrderState.customer_name,
      payment_method: order.payment_method ?? currentOrderState.payment_method,
      items: order.items ?? currentOrderState.items,
      subtotal: order.subtotal ?? currentOrderState.subtotal,
      discount_amount: order.discount_amount ?? currentOrderState.discount_amount,
      total: order.total ?? currentOrderState.total,
      status: normalized,
    };
    saveActiveOrder(updated);
    renderOrderStatus(updated);
    if (normalized === "rejected" || normalized === "cancelled" || normalized === "paid") {
      stopWatchingOrder();
    }
  }

  async function refreshActiveOrderOnce(state) {
    if (!state?.client_token) return;
    try {
      const res = await callStoreApi({
        action: "order-status",
        client_token: state.client_token,
      });
      isOfflineRetrying = false;
      updateOfflineBanner();
      if (res?.order) {
        applyOrderPayload(res.order);
      }
    } catch (err) {
      if (err.status === 404) {
        // Only clear saved order when the server explicitly confirms it does not exist.
        stopWatchingOrder();
        saveActiveOrder(null);
        return;
      }
      // Network or 5xx error: KEEP saved order and retry automatically!
      isOfflineRetrying = true;
      updateOfflineBanner();
    }
  }

  function watchOrderRealtime(state) {
    stopWatchingOrder();
    if (!state?.client_token) return;

    // 1. Primary (when Supabase JS loaded): Realtime Broadcast on this order's private token channel
    if (client) {
      try {
        activeChannel = client
          .channel(`order-status:${state.client_token}`)
          .on("broadcast", { event: "status_change" }, (msg) => {
            const nextStatus = msg?.payload?.status;
            if (nextStatus) {
              isOfflineRetrying = false;
              applyOrderPayload({
                status: nextStatus,
                order_no: msg?.payload?.order_no,
                total: msg?.payload?.total,
              });
            }
          })
          .subscribe((status) => {
            if (status === "SUBSCRIBED") {
              refreshActiveOrderOnce(state);
            }
          });
      } catch {
        realtimeUnavailable = true;
      }
    }

    // 2. Fallback poll every 5s (primary updater when Supabase CDN is blocked or tab sleeps)
    pollTimer = setInterval(() => {
      refreshActiveOrderOnce(state);
    }, 5000);
  }

  // Re-check status immediately when user returns to tab or comes back online
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && currentOrderState) {
      refreshActiveOrderOnce(currentOrderState);
    }
  });
  window.addEventListener("online", () => {
    if (currentOrderState) refreshActiveOrderOnce(currentOrderState);
  });

  const DOTLOTTIE_PLAYER_URL = "https://cdn.jsdelivr.net/npm/@dotlottie/player-component@2.7.12/dist/dotlottie-player.mjs";
  const LOTTIE_SRC = "/loader.lottie";
  let lottiePlayerState = "idle"; // "idle" | "loading" | "ready" | "failed"
  let lottieFileFailed = false;
  const reducedMotionMq = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : { matches: false };

  function prefersReducedMotion() {
    return Boolean(reducedMotionMq && reducedMotionMq.matches);
  }

  function ensureDotLottiePlayer() {
    if (prefersReducedMotion()) return;
    if (lottiePlayerState === "ready" || lottiePlayerState === "loading" || lottiePlayerState === "failed") return;
    if (window.customElements && window.customElements.get("dotlottie-player")) {
      lottiePlayerState = "ready";
      return;
    }
    lottiePlayerState = "loading";
    try {
      const s = document.createElement("script");
      s.type = "module";
      s.async = true;
      s.src = DOTLOTTIE_PLAYER_URL;
      s.onload = () => {
        if (window.customElements && typeof window.customElements.whenDefined === "function") {
          const timer = setTimeout(() => {
            if (lottiePlayerState !== "ready") lottiePlayerState = "failed";
          }, 3500);
          window.customElements.whenDefined("dotlottie-player").then(() => {
            clearTimeout(timer);
            lottiePlayerState = "ready";
          }).catch(() => {
            clearTimeout(timer);
            lottiePlayerState = "failed";
          });
        } else {
          lottiePlayerState = "failed";
        }
      };
      s.onerror = () => {
        lottiePlayerState = "failed";
      };
      document.head.appendChild(s);
    } catch {
      lottiePlayerState = "failed";
    }
  }

  function createLoaderElement(labelText) {
    const wrap = document.createElement("div");
    wrap.className = "cb-loader-wrap";
    wrap.setAttribute("role", "status");
    wrap.setAttribute("aria-live", "polite");

    const box = document.createElement("div");
    box.className = "cb-loader-box";

    if (prefersReducedMotion()) {
      const staticMark = document.createElement("div");
      staticMark.className = "cb-loader-static";
      staticMark.textContent = "•••";
      box.appendChild(staticMark);
    } else {
      const spinner = document.createElement("div");
      spinner.className = "cb-loader-spinner";
      box.appendChild(spinner);

      if (lottiePlayerState !== "failed" && !lottieFileFailed) {
        ensureDotLottiePlayer();
        const player = document.createElement("dotlottie-player");
        player.setAttribute("src", LOTTIE_SRC);
        player.setAttribute("background", "transparent");
        player.setAttribute("speed", "1");
        player.setAttribute("loop", "");
        player.setAttribute("autoplay", "");
        player.style.width = "180px";
        player.style.height = "180px";
        player.style.display = "block";
        player.style.position = "relative";
        player.style.zIndex = "1";
        player.style.opacity = "0";
        player.style.transition = "opacity 0.15s ease";

        const showLottie = () => {
          player.style.opacity = "1";
          spinner.style.display = "none";
        };
        const fallbackToSpinner = () => {
          lottieFileFailed = true;
          try { player.remove(); } catch {}
          spinner.style.display = "block";
        };

        player.addEventListener("ready", showLottie, { once: true });
        player.addEventListener("error", fallbackToSpinner, { once: true });
        box.appendChild(player);
      }
    }

    wrap.appendChild(box);
    if (labelText) {
      const lbl = document.createElement("div");
      lbl.className = "cb-loader-label";
      lbl.textContent = labelText;
      wrap.appendChild(lbl);
    }
    return wrap;
  }

  let menuLoaderEl = null;
  function showMenuLoader() {
    if (menuLoaderEl) return;
    const overlay = document.createElement("div");
    overlay.id = "cb-menu-loader";
    overlay.className = "cb-menu-loader";
    overlay.appendChild(createLoaderElement("Loading menu..."));
    document.body.appendChild(overlay);
    menuLoaderEl = overlay;
  }

  function hideMenuLoader() {
    if (!menuLoaderEl) return;
    try { menuLoaderEl.remove(); } catch {}
    menuLoaderEl = null;
  }

  if (!document.getElementById("cb-spin-style")) {
    const st = document.createElement("style");
    st.id = "cb-spin-style";
    st.textContent = `
      @keyframes cbSpin { to { transform: rotate(360deg); } }
      .cb-menu-loader {
        position: fixed;
        top: 0; right: 0; bottom: 0; left: 0;
        inset: 0;
        z-index: 60;
        display: flex;
        align-items: center;
        justify-content: center;
        background: #8f3856;
        background: var(--c, #8f3856);
        color: #fff;
        padding: 24px;
      }
      .cb-loader-wrap {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 10px;
        text-align: center;
        margin: 0 auto;
      }
      .cb-loader-box {
        position: relative;
        width: 180px;
        height: 180px;
        max-width: 100%;
        display: flex;
        align-items: center;
        justify-content: center;
        background: transparent;
      }
      .cb-loader-spinner {
        position: absolute;
        width: 44px;
        height: 44px;
        border: 4px solid rgba(255, 255, 255, 0.32);
        border-top-color: #fff;
        border-radius: 50%;
        animation: cbSpin 0.8s linear infinite;
      }
      .cb-loader-static {
        font-size: 28px;
        letter-spacing: 6px;
        opacity: 0.9;
      }
      .cb-loader-label {
        font-size: 14px;
        font-weight: 600;
        color: rgba(255, 255, 255, 0.95);
      }
      @media (prefers-reduced-motion: reduce) {
        .cb-loader-spinner {
          animation: none !important;
          border-top-color: rgba(255, 255, 255, 0.85);
        }
      }
    `;
    document.head.appendChild(st);
  }

  async function loadProducts() {
    showMenuLoader();
    try {
      const data = await callStoreApi({ action: "get-storefront-config" });
      if (Array.isArray(data.products)) {
        store.applyLiveProducts(data.products);
      }
    } catch {
      // keep existing menu prices as fallback
    } finally {
      hideMenuLoader();
    }
  }

  async function submitCheckout(itemPayload, clearCartOnSave, idempotencyKey, customerName, paymentMethod) {
    if (sendInFlight) return;
    sendInFlight = true;
    stopWatchingOrder();
    orderFooter.hidden = true;

    const method = paymentMethod === "UPI" ? "UPI" : "PAY_AT_COUNTER";
    const est = computeComboPricing(itemPayload);
    orderTitle.textContent = "Sending Request...";
    orderSubtitle.textContent = `${customerName} · ${method === "UPI" ? "UPI at Counter" : "Cash at Counter"}`;
    renderOrderItems(itemPayload, est.total, est.subtotal, est.discountAmount);
    checkoutRoot.innerHTML = "";
    const noteEl = document.createElement("div");
    noteEl.className = "cb-note";
    noteEl.style.cssText = "text-align:center;padding:12px;margin-top:8px;background:transparent;border:0;";
    noteEl.appendChild(createLoaderElement("Sending your order request to Campus Bites..."));
    checkoutRoot.appendChild(noteEl);

    try {
      const res = await callStoreApi({
        action: "send-request",
        customer_name: customerName,
        payment_method: method,
        idempotency_key: idempotencyKey,
        device_id: getDeviceId(),
        items: itemPayload.map((it) => ({
          slug: it.slug,
          product_id: it.product_id,
          quantity: it.quantity,
        })),
      });

      savePendingCheckout(null);
      if (clearCartOnSave) store.clearCart();

      const state = {
        order_id: res.order.id,
        order_no: res.order.order_no,
        customer_name: res.order.customer_name || customerName,
        payment_method: res.order.payment_method || method,
        items: res.order.items,
        subtotal: res.order.subtotal,
        discount_amount: res.order.discount_amount,
        total: res.order.total,
        status: res.order.status,
        client_token: res.client_token,
      };
      isOfflineRetrying = false;
      saveActiveOrder(state);
      renderOrderStatus(state);
      watchOrderRealtime(state);
    } catch (err) {
      // Clear idempotency key only on definitive client rejection (4xx excluding 408/429 conflicts)
      // On network/5xx errors, KEEP the exact same idempotency_key so Try Again never duplicates!
      if (err.status >= 400 && err.status < 500 && err.status !== 408) {
        savePendingCheckout(null);
      }

      // Handle sold-out items clearly: refresh live availability, name every sold-out item,
      // and give the customer a 1-tap button to remove them from the cart.
      if (err.data && err.data.code === "sold_out_items" && Array.isArray(err.data.sold_out_slugs)) {
        const soldOutSlugs = err.data.sold_out_slugs.map((s) => String(s));
        loadProducts();
        orderTitle.textContent = "Item Sold Out";
        orderSubtitle.textContent = "";
        checkoutRoot.innerHTML = `
          <div class="cb-note err" style="margin-top:8px;">${esc(err.message)}</div>
          <button class="cart-checkout-btn" id="cb-remove-sold-out" type="button" style="margin-top:12px;">Remove Sold-Out Item${soldOutSlugs.length === 1 ? "" : "s"}</button>
          <button class="cart-checkout-btn secondary" id="cb-back-to-cart" type="button" style="margin-top:8px;">Back to Cart</button>
        `;
        document.getElementById("cb-remove-sold-out")?.addEventListener("click", () => {
          soldOutSlugs.forEach((slug) => {
            const idx = store.SLIDE_SLUGS.indexOf(slug);
            if (idx >= 0) store.cart.delete(idx);
          });
          store.setCartFromEntries(Array.from(store.cart.entries()));
          savePendingCheckout(null);
          orderClose.click();
          document.querySelector(".ic.cart")?.click();
        });
        document.getElementById("cb-back-to-cart")?.addEventListener("click", () => {
          orderClose.click();
          document.querySelector(".ic.cart")?.click();
        });
        return;
      }

      orderTitle.textContent = "Could Not Send Request";
      checkoutRoot.innerHTML = `
        <div class="cb-note err" style="margin-top:8px;">${esc(err.message)}</div>
        <button class="cart-checkout-btn" id="cb-retry-send" type="button" style="margin-top:12px;">Try Again</button>
      `;
      document.getElementById("cb-retry-send")?.addEventListener("click", () => {
        // Reuse the SAME idempotencyKey on retry so duplicate orders are impossible.
        const nextKey = err.status >= 400 && err.status < 500 ? generateUuid() : idempotencyKey;
        savePendingCheckout({ itemPayload, clearCartOnSave, idempotencyKey: nextKey, customerName, paymentMethod: method });
        submitCheckout(itemPayload, clearCartOnSave, nextKey, customerName, method);
      });
    } finally {
      sendInFlight = false;
    }
  }

  // Ask customer's name + payment choice (Cash at Counter or UPI at Counter)
  // Strictly NO phone, email, UTR, QR code, or UPI ID on customer screens!
  function showNamePrompt(itemPayload, clearCartOnSave, idempotencyKey) {
    stopWatchingOrder();
    orderFooter.hidden = true;
    const est = computeComboPricing(itemPayload);
    const savedName = loadSavedCustomerName();

    orderTitle.textContent = "Your Details";
    orderSubtitle.textContent = "Enter your name and choose how you will pay.";
    renderOrderItems(itemPayload, est.total, est.subtotal, est.discountAmount);
    checkoutRoot.innerHTML = `
      <form id="cb-name-form" class="cb-form" novalidate style="margin-top:10px;">
        <div class="cb-field">
          <label for="cb-customer-name">Customer Name</label>
          <input class="cb-input" id="cb-customer-name" type="text" maxlength="60" autocomplete="name" placeholder="Enter your name" value="${esc(savedName)}" required>
        </div>
        <div id="cb-name-error" class="cb-note err" hidden style="padding:8px 10px;"></div>
        <div style="display:flex;flex-direction:column;gap:8px;margin-top:4px;">
          <button class="cart-checkout-btn" id="cb-pay-cash" type="button" data-method="PAY_AT_COUNTER">Pay at Counter (Cash)</button>
          <button class="cart-checkout-btn secondary" id="cb-pay-upi" type="button" data-method="UPI">Pay with UPI (at Counter)</button>
        </div>
      </form>
    `;

    const input = document.getElementById("cb-customer-name");
    const errEl = document.getElementById("cb-name-error");
    const form = document.getElementById("cb-name-form");
    setTimeout(() => {
      try {
        input?.focus();
      } catch {}
    }, 60);

    async function handleChoose(method) {
      const name = String(input?.value || "").replace(/\s+/g, " ").trim().slice(0, 60);
      if (!name) {
        if (errEl) {
          errEl.textContent = "Please enter your name.";
          errEl.hidden = false;
        }
        input?.focus();
        return;
      }
      if (errEl) errEl.hidden = true;
      saveCustomerName(name);
      savePendingCheckout({ itemPayload, clearCartOnSave, idempotencyKey, customerName: name, paymentMethod: method });
      await submitCheckout(itemPayload, clearCartOnSave, idempotencyKey, name, method);
    }

    document.getElementById("cb-pay-cash")?.addEventListener("click", () => handleChoose("PAY_AT_COUNTER"));
    document.getElementById("cb-pay-upi")?.addEventListener("click", () => handleChoose("UPI"));
    form?.addEventListener("submit", (e) => {
      e.preventDefault();
      handleChoose("PAY_AT_COUNTER");
    });
  }

  // Ask customer's name when they tap Send Request — no phone/email/UTR/QR!
  window.__cbOpenCheckout = async function (items, clearCartOnSave) {
    const itemPayload = items.map(({ index, count }) => {
      const slide = store.SLIDES[index];
      return {
        slug: store.SLIDE_SLUGS[index],
        product_id: slide.productId || null,
        product_name: slide.name.join("").trim(),
        unit_price: slide.unitPrice,
        quantity: count,
        line_total: slide.unitPrice * count,
      };
    });

    // If the user is retrying the exact same cart after a failed network send,
    // reuse its idempotency_key so a duplicate order is never created.
    const cartSig = JSON.stringify(itemPayload.map((i) => [i.slug, i.quantity]));
    const pending = loadPendingCheckout();
    const pendingSig = pending?.itemPayload
      ? JSON.stringify(pending.itemPayload.map((i) => [i.slug, i.quantity]))
      : null;

    const idempotencyKey =
      pending?.idempotencyKey && pendingSig === cartSig ? pending.idempotencyKey : generateUuid();

    savePendingCheckout({ itemPayload, clearCartOnSave, idempotencyKey });
    showNamePrompt(itemPayload, clearCartOnSave, idempotencyKey);
  };

  // Boot: load live product prices & resume any pending/accepted order WITHOUT wiping it on network errors
  (async () => {
    await loadProducts();
    const existing = loadActiveOrder();
    if (!existing) return;

    // Immediately show saved state if pending/accepted so refresh never loses it
    if (existing.status === "pending" || existing.status === "accepted") {
      currentOrderState = existing;
      renderOrderStatus(existing);
      store.openOrderModalWindow();
      watchOrderRealtime(existing);
    }

    try {
      const fresh = await callStoreApi({
        action: "order-status",
        client_token: existing.client_token,
      });
      isOfflineRetrying = false;
      if (!fresh?.order) {
        stopWatchingOrder();
        saveActiveOrder(null);
        return;
      }
      const state = {
        order_id: fresh.order.id,
        order_no: fresh.order.order_no,
        customer_name: fresh.order.customer_name || existing.customer_name,
        payment_method: fresh.order.payment_method || existing.payment_method || "PAY_AT_COUNTER",
        items: fresh.order.items,
        subtotal: fresh.order.subtotal,
        discount_amount: fresh.order.discount_amount,
        total: fresh.order.total,
        status: fresh.order.status,
        client_token: existing.client_token,
      };
      if (state.status === "pending" || state.status === "accepted") {
        saveActiveOrder(state);
        renderOrderStatus(state);
        store.openOrderModalWindow();
        watchOrderRealtime(state);
      } else {
        stopWatchingOrder();
        saveActiveOrder(null);
        store.closeAllDrawers();
      }
    } catch (err) {
      if (err.status === 404) {
        stopWatchingOrder();
        saveActiveOrder(null);
        store.closeAllDrawers();
        return;
      }
      // Network/transient failure: KEEP existing saved order in localStorage and keep retrying!
      isOfflineRetrying = true;
      currentOrderState = existing;
      renderOrderStatus(existing);
      store.openOrderModalWindow();
      watchOrderRealtime(existing);
    }
  })();
})();
