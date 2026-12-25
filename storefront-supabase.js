(() => {
  const SUPABASE_URL = "https://onwansubjrjjnvxqygay.supabase.co";
  const SUPABASE_PUBLISHABLE_KEY = "sb_publishable_9v7yefbNiZPE858TD4ltzw_wEcRPVrT";
  const ACTIVE_ORDER_KEY = "campus_bites_active_order_v1";

  const store = window.__cbStore;
  if (!store || !window.supabase) return;

  const client = window.supabase.createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY);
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

  async function callStoreApi(body) {
    const res = await fetch(fnUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "apikey": SUPABASE_PUBLISHABLE_KEY,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  function saveActiveOrder(state) {
    currentOrderState = state;
    try {
      if (state) {
        localStorage.setItem(ACTIVE_ORDER_KEY, JSON.stringify(state));
      } else {
        localStorage.removeItem(ACTIVE_ORDER_KEY);
      }
    } catch {}
  }

  function loadActiveOrder() {
    try {
      const raw = localStorage.getItem(ACTIVE_ORDER_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && parsed.client_token ? parsed : null;
    } catch {
      return null;
    }
  }

  function stopWatchingOrder() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (activeChannel) {
      client.removeChannel(activeChannel);
      activeChannel = null;
    }
  }

  function renderOrderItems(items, total) {
    const list = Array.isArray(items) ? items : [];
    orderList.innerHTML = list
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
      .join("") + `
        <div class="order-row" style="background:rgba(255,255,255,0.2);font-weight:700;">
          <span>Total</span>
          <span>${money(total)}</span>
        </div>
      `;
  }

  // Strictly NO QR code, NO UPI ID, NO phone/email/UTR anywhere on customer screens!
  function renderOrderStatus(state) {
    const orderNo = state.order_no;
    const status = String(state.status || "pending").toLowerCase();
    orderFooter.hidden = true;
    renderOrderItems(state.items, state.total);

    if (status === "pending") {
      orderTitle.textContent = `Order #${orderNo}`;
      orderSubtitle.textContent = "";
      checkoutRoot.innerHTML = `
        <div class="cb-note" style="text-align:center;padding:22px 14px;margin-top:8px;">
          <div style="width:28px;height:28px;border:3px solid rgba(255,255,255,0.35);border-top-color:#fff;border-radius:50%;margin:0 auto 12px;animation:cbSpin 0.8s linear infinite;"></div>
          <strong style="display:block;font-size:15px;">Waiting for the stall to accept your order...</strong>
          <span style="display:block;font-size:12.5px;opacity:0.85;margin-top:6px;">This screen updates automatically.</span>
        </div>
      `;
    } else if (status === "accepted") {
      orderTitle.textContent = `Order #${orderNo} Accepted`;
      orderSubtitle.textContent = "";
      checkoutRoot.innerHTML = `
        <div class="cb-note" style="text-align:center;padding:22px 14px;margin-top:8px;background:rgba(16,185,129,0.28);border-color:rgba(167,243,208,0.65);">
          <strong style="display:block;font-size:16px;line-height:1.45;">Order accepted. Your order number is #${esc(orderNo)}. Please pay at the counter.</strong>
        </div>
        <button class="cart-checkout-btn" id="cb-new-order" type="button" style="margin-top:14px;">Start New Order</button>
      `;
    } else if (status === "rejected") {
      orderTitle.textContent = `Order #${orderNo}`;
      orderSubtitle.textContent = "";
      checkoutRoot.innerHTML = `
        <div class="cb-note err" style="text-align:center;padding:22px 14px;margin-top:8px;">
          <strong style="display:block;font-size:15.5px;line-height:1.45;">Sorry, this order was not accepted.</strong>
        </div>
        <button class="cart-checkout-btn" id="cb-new-order" type="button" style="margin-top:14px;">Back to Menu</button>
      `;
    } else if (status === "paid") {
      orderTitle.textContent = `Order #${orderNo} Paid`;
      orderSubtitle.textContent = "";
      checkoutRoot.innerHTML = `
        <div class="cb-note" style="text-align:center;padding:22px 14px;margin-top:8px;background:rgba(16,185,129,0.34);border-color:rgba(167,243,208,0.75);">
          <strong style="display:block;font-size:16px;">Order #${esc(orderNo)} paid. Thank you!</strong>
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

  function applyStatusUpdate(nextStatus) {
    if (!currentOrderState) return;
    const normalized = String(nextStatus || "").toLowerCase();
    if (currentOrderState.status === normalized) return;
    const updated = { ...currentOrderState, status: normalized };
    saveActiveOrder(updated);
    renderOrderStatus(updated);
    if (normalized === "rejected" || normalized === "paid") {
      stopWatchingOrder();
    }
  }

  function watchOrderRealtime(state) {
    stopWatchingOrder();
    if (!state?.client_token) return;

    // 1. Primary: Supabase Realtime Broadcast on this order's private token channel
    activeChannel = client
      .channel(`order-status:${state.client_token}`)
      .on("broadcast", { event: "status_change" }, (msg) => {
        const nextStatus = msg?.payload?.status;
        if (nextStatus) applyStatusUpdate(nextStatus);
      })
      .subscribe();

    // 2. Fallback poll every 5s in case mobile tab sleeps / drops socket
    pollTimer = setInterval(async () => {
      try {
        const res = await callStoreApi({
          action: "order-status",
          client_token: state.client_token,
        });
        if (res?.order?.status) {
          applyStatusUpdate(res.order.status);
        }
      } catch {
        // ignore transient network glitches on mobile
      }
    }, 5000);
  }

  // Inject minimal spinner keyframe once
  if (!document.getElementById("cb-spin-style")) {
    const st = document.createElement("style");
    st.id = "cb-spin-style";
    st.textContent = "@keyframes cbSpin { to { transform: rotate(360deg); } }";
    document.head.appendChild(st);
  }

  async function loadProducts() {
    try {
      const data = await callStoreApi({ action: "get-storefront-config" });
      if (Array.isArray(data.products)) {
        store.applyLiveProducts(data.products);
      }
    } catch {
      // keep existing menu prices as fallback
    }
  }

  // Immediately send request on tap — zero inputs, zero phone/email/UTR/QR!
  window.__cbOpenCheckout = async function (items, clearCartOnSave) {
    stopWatchingOrder();
    orderFooter.hidden = true;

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
    const estTotal = itemPayload.reduce((a, it) => a + it.line_total, 0);

    orderTitle.textContent = "Sending Request...";
    orderSubtitle.textContent = "";
    renderOrderItems(itemPayload, estTotal);
    checkoutRoot.innerHTML = `
      <div class="cb-note" style="text-align:center;padding:20px 14px;margin-top:8px;">
        <div style="width:24px;height:24px;border:3px solid rgba(255,255,255,0.35);border-top-color:#fff;border-radius:50%;margin:0 auto 10px;animation:cbSpin 0.8s linear infinite;"></div>
        Sending your order request to Campus Bites...
      </div>
    `;

    try {
      const res = await callStoreApi({
        action: "send-request",
        items: itemPayload.map((it) => ({
          slug: it.slug,
          product_id: it.product_id,
          quantity: it.quantity,
        })),
      });

      if (clearCartOnSave) store.clearCart();

      const state = {
        order_id: res.order.id,
        order_no: res.order.order_no,
        items: res.order.items,
        total: res.order.total,
        status: res.order.status,
        client_token: res.client_token,
      };
      saveActiveOrder(state);
      renderOrderStatus(state);
      watchOrderRealtime(state);
    } catch (err) {
      orderTitle.textContent = "Could Not Send Request";
      checkoutRoot.innerHTML = `
        <div class="cb-note err" style="margin-top:8px;">${esc(err.message)}</div>
        <button class="cart-checkout-btn" id="cb-retry-send" type="button" style="margin-top:12px;">Try Again</button>
      `;
      document.getElementById("cb-retry-send")?.addEventListener("click", () => {
        window.__cbOpenCheckout(items, clearCartOnSave);
      });
    }
  };

  // Boot: load live product prices & resume any pending/accepted order on refresh
  (async () => {
    await loadProducts();
    const existing = loadActiveOrder();
    if (!existing) return;
    try {
      const fresh = await callStoreApi({
        action: "order-status",
        client_token: existing.client_token,
      });
      if (!fresh?.order) {
        saveActiveOrder(null);
        return;
      }
      const state = {
        order_id: fresh.order.id,
        order_no: fresh.order.order_no,
        items: fresh.order.items,
        total: fresh.order.total,
        status: fresh.order.status,
        client_token: existing.client_token,
      };
      if (state.status === "pending" || state.status === "accepted") {
        saveActiveOrder(state);
        renderOrderStatus(state);
        store.openOrderModalWindow();
        if (state.status === "pending") watchOrderRealtime(state);
        else watchOrderRealtime(state);
      } else {
        saveActiveOrder(null);
      }
    } catch {
      saveActiveOrder(null);
    }
  })();
})();
