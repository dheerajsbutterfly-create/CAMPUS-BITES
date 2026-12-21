(() => {
  const cfg = window.CAMPUS_BITES_CONFIG;
  const store = window.__cbStore;
  if (!cfg || !store || !window.supabase) return;

  const client = window.supabase.createClient(cfg.supabaseUrl, cfg.supabasePublishableKey);
  const fnUrl = `${cfg.supabaseUrl}/functions/v1/storefront-api`;
  const gwUrl = `${cfg.supabaseUrl}/functions/v1/payment-gateway`;

  const accountBtn = document.getElementById("account-btn");
  const authDrawer = document.getElementById("auth-drawer");
  const authClose = document.getElementById("auth-close");
  const authTitle = document.getElementById("auth-drawer-title");
  const authBody = document.getElementById("auth-drawer-body");

  const orderTitle = document.getElementById("order-title");
  const orderSubtitle = document.getElementById("order-subtitle");
  const orderList = document.getElementById("order-list");
  const orderSubtotalEl = document.getElementById("order-subtotal");
  const orderDeliveryEl = document.getElementById("order-delivery");
  const orderTotalEl = document.getElementById("order-total");
  const orderFooter = document.getElementById("order-default-footer");
  const checkoutDynamicRoot = document.getElementById("checkout-dynamic-root");
  const orderClose = document.getElementById("order-close");

  let currentSession = null;
  let paymentSettings = {
    upi_id: "",
    merchant_name: "Campus Bites",
    qr_code_url: "",
    upi_enabled: true,
    pay_at_counter_enabled: true,
    delivery_charge: 0,
    active_gateway: "none",
    gateway_enabled: false,
  };
  let gatewayReady = false;
  let productsMapById = new Map();
  let syncingCart = false;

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

  async function callFn(url, body) {
    const headers = {
      "Content-Type": "application/json",
      "apikey": cfg.supabasePublishableKey,
    };
    if (currentSession?.access_token) {
      headers.Authorization = `Bearer ${currentSession.access_token}`;
    }
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
  }

  async function logAuthEvent(eventType, email, reason) {
    try {
      await callFn(fnUrl, { action: "log-auth-event", event_type: eventType, email: email || null, reason: reason || null });
    } catch {
      // non-blocking
    }
  }

  async function loadStorefrontConfig() {
    try {
      const data = await callFn(fnUrl, { action: "get-storefront-config" });
      if (data.payment_settings) {
        paymentSettings = { ...paymentSettings, ...data.payment_settings };
      }
      gatewayReady = Boolean(data.gateway_ready && paymentSettings.gateway_enabled);
      if (Array.isArray(data.products)) {
        productsMapById = new Map(data.products.map((p) => [p.slug, p]));
        store.applyLiveProducts(data.products);
      }
    } catch (err) {
      console.warn("Could not load storefront config:", err.message);
    }
  }

  async function syncCartToDb(entries) {
    if (!currentSession?.user || syncingCart) return;
    syncingCart = true;
    try {
      const userId = currentSession.user.id;
      const desired = new Map();
      for (const [idx, qty] of entries) {
        const slug = store.SLIDE_SLUGS[idx];
        const prod = productsMapById.get(slug);
        if (prod && qty > 0) desired.set(Number(prod.id), qty);
      }

      const { data: existing } = await client
        .from("cart_items")
        .select("id, product_id, quantity")
        .eq("user_id", userId);

      for (const row of existing ?? []) {
        if (!desired.has(Number(row.product_id))) {
          await client.from("cart_items").delete().eq("id", row.id);
        }
      }

      const rows = Array.from(desired.entries()).map(([product_id, quantity]) => ({
        user_id: userId,
        product_id,
        quantity,
      }));
      if (rows.length > 0) {
        await client.from("cart_items").upsert(rows, { onConflict: "user_id,product_id" });
      }
    } catch {
      // ignore transient cart sync errors
    } finally {
      syncingCart = false;
    }
  }

  window.__cbOnCartChanged = (entries) => {
    syncCartToDb(entries);
  };

  async function hydrateCartFromDb() {
    if (!currentSession?.user) return;
    try {
      const { data: rows } = await client
        .from("cart_items")
        .select("product_id, quantity")
        .eq("user_id", currentSession.user.id);
      if (rows && rows.length > 0 && store.cart.size === 0) {
        const entries = [];
        rows.forEach((r) => {
          const idx = store.SLIDES.findIndex((s) => Number(s.productId) === Number(r.product_id));
          if (idx >= 0) entries.push([idx, Number(r.quantity)]);
        });
        if (entries.length > 0) store.setCartFromEntries(entries);
      } else if (store.cart.size > 0) {
        await syncCartToDb(Array.from(store.cart.entries()));
      }
    } catch {}
  }

  function updateAccountIcon() {
    if (!accountBtn) return;
    accountBtn.classList.toggle("signed-in", Boolean(currentSession?.user));
    accountBtn.setAttribute(
      "aria-label",
      currentSession?.user ? `Account (${currentSession.user.email})` : "Sign in or register"
    );
  }

  function openAuthDrawer(mode = "login") {
    store.closeAllDrawers();
    store.clearAuto();
    authDrawer.classList.add("open");
    authDrawer.setAttribute("aria-hidden", "false");
    store.syncBodyScrollLock();
    if (currentSession?.user) {
      renderAccountView();
    } else {
      renderAuthForm(mode);
    }
  }

  function closeAuthDrawer() {
    authDrawer.classList.remove("open");
    authDrawer.setAttribute("aria-hidden", "true");
    store.syncBodyScrollLock();
    store.scheduleAuto(3000);
  }

  function renderAuthForm(mode) {
    authTitle.textContent = mode === "signup" ? "Create Account" : "Sign In";
    authBody.innerHTML = `
      <div class="cb-auth-tabs">
        <button class="cb-auth-tab ${mode === "login" ? "active" : ""}" id="tab-login" type="button">Sign In</button>
        <button class="cb-auth-tab ${mode === "signup" ? "active" : ""}" id="tab-signup" type="button">Register</button>
      </div>
      <div id="cb-auth-msg" class="cb-note" hidden></div>
      <form class="cb-form" id="cb-auth-form">
        ${mode === "signup" ? `
          <div class="cb-field">
            <label for="cb-name">Full Name</label>
            <input class="cb-input" id="cb-name" type="text" placeholder="Your name" required>
          </div>
          <div class="cb-field">
            <label for="cb-phone">Phone Number</label>
            <input class="cb-input" id="cb-phone" type="tel" placeholder="10-digit mobile number">
          </div>
        ` : ""}
        <div class="cb-field">
          <label for="cb-email">Email</label>
          <input class="cb-input" id="cb-email" type="email" autocomplete="email" placeholder="you@example.com" required>
        </div>
        <div class="cb-field">
          <label for="cb-pass">Password</label>
          <input class="cb-input" id="cb-pass" type="password" autocomplete="${mode === "signup" ? "new-password" : "current-password"}" placeholder="Min 6 characters" required>
        </div>
        <button class="cart-checkout-btn" id="cb-auth-submit" type="submit">${mode === "signup" ? "Create Account" : "Sign In"}</button>
      </form>
    `;

    document.getElementById("tab-login").addEventListener("click", () => renderAuthForm("login"));
    document.getElementById("tab-signup").addEventListener("click", () => renderAuthForm("signup"));

    document.getElementById("cb-auth-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msgEl = document.getElementById("cb-auth-msg");
      const btn = document.getElementById("cb-auth-submit");
      msgEl.hidden = true;
      msgEl.className = "cb-note";
      const email = document.getElementById("cb-email").value.trim();
      const password = document.getElementById("cb-pass").value;

      btn.disabled = true;
      btn.textContent = mode === "signup" ? "Creating..." : "Signing in...";

      try {
        if (mode === "signup") {
          const fullName = document.getElementById("cb-name").value.trim();
          const phone = document.getElementById("cb-phone").value.trim();
          const { data, error } = await client.auth.signUp({
            email,
            password,
            options: { data: { full_name: fullName, phone } },
          });
          if (error) {
            await logAuthEvent("login_failed", email, `signup_error: ${error.message}`);
            msgEl.className = "cb-note err";
            msgEl.textContent = error.message;
            msgEl.hidden = false;
            return;
          }
          currentSession = data.session ?? null;
          updateAccountIcon();
          await logAuthEvent("signup", email, "customer_registered");
          if (data.session) {
            await hydrateCartFromDb();
            renderAccountView();
          } else {
            msgEl.textContent = "Account created! Please check your email to confirm your account, then sign in.";
            msgEl.hidden = false;
          }
        } else {
          const { data, error } = await client.auth.signInWithPassword({ email, password });
          if (error || !data?.session) {
            await logAuthEvent("login_failed", email, error?.message || "invalid_credentials");
            msgEl.className = "cb-note err";
            msgEl.textContent = error?.message || "Invalid email or password.";
            msgEl.hidden = false;
            return;
          }
          currentSession = data.session;
          updateAccountIcon();
          await logAuthEvent("login_success", email, "password_login");
          await hydrateCartFromDb();
          renderAccountView();
        }
      } finally {
        btn.disabled = false;
        btn.textContent = mode === "signup" ? "Create Account" : "Sign In";
      }
    });
  }

  async function renderAccountView() {
    authTitle.textContent = "My Account";
    const user = currentSession?.user;
    if (!user) return renderAuthForm("login");

    authBody.innerHTML = `
      <div class="cb-note">
        <strong>${esc(user.user_metadata?.full_name || "Customer")}</strong><br>
        <span>${esc(user.email)}</span>
      </div>
      <div id="cb-my-orders" style="margin-top:12px;"><p style="font-size:13px;opacity:0.8;">Loading your orders...</p></div>
      <button class="cart-checkout-btn secondary" id="cb-signout-btn" type="button" style="margin-top:14px;">Sign Out</button>
    `;

    document.getElementById("cb-signout-btn").addEventListener("click", async () => {
      await logAuthEvent("logout", user.email, "user_logout");
      await client.auth.signOut();
      currentSession = null;
      updateAccountIcon();
      renderAuthForm("login");
    });

    try {
      const { data: myOrders } = await client
        .from("orders")
        .select("order_code, total_amount, payment_status, order_status, created_at")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(10);

      const box = document.getElementById("cb-my-orders");
      if (!box) return;
      if (!myOrders || myOrders.length === 0) {
        box.innerHTML = `<p style="font-size:13px;opacity:0.8;">You haven't placed any orders yet.</p>`;
      } else {
        box.innerHTML = `<p style="font-size:12.5px;font-weight:700;margin:0 0 8px;">Recent Orders</p><div class="order-list">${myOrders.map((o) => `
          <div class="order-row" style="flex-direction:column;align-items:flex-start;gap:4px;">
            <div style="display:flex;justify-content:space-between;width:100%;">
              <strong>${esc(o.order_code)}</strong>
              <span>${money(o.total_amount)}</span>
            </div>
            <span style="font-size:12px;opacity:0.85;">Order: ${esc(o.order_status)} • Payment: ${esc(o.payment_status)}</span>
          </div>
        `).join("")}</div>`;
      }
    } catch {}
  }

  window.__cbOpenCheckout = async function (items, clearCartOnSave) {
    orderTitle.textContent = "Checkout";
    orderSubtitle.textContent = "Loading live payment settings...";
    orderFooter.hidden = true;
    checkoutDynamicRoot.innerHTML = `<div class="cb-note">Preparing checkout...</div>`;

    // Always fetch freshest payment settings so admin UPI changes reflect immediately!
    await loadStorefrontConfig();

    let subtotal = 0;
    const itemPayload = items.map(({ index, count }) => {
      const slide = store.SLIDES[index];
      const name = slide.name.join("").trim();
      const lineTotal = slide.unitPrice * count;
      subtotal += lineTotal;
      return {
        index,
        slug: store.SLIDE_SLUGS[index],
        product_id: slide.productId || null,
        name,
        thumb: slide.thumb,
        unitPrice: slide.unitPrice,
        quantity: count,
        lineTotal,
      };
    });

    const deliveryCharge = Math.max(0, Number(paymentSettings.delivery_charge ?? 0));
    const total = subtotal + deliveryCharge;

    orderTitle.textContent = "Checkout";
    orderSubtitle.textContent = "Review your order & enter details to place it:";
    orderList.innerHTML = itemPayload
      .map(
        (it) => `
        <div class="order-row" style="gap:10px;">
          <div style="display:flex;align-items:center;gap:10px;min-width:0;">
            <img src="${esc(it.thumb)}" alt="${esc(it.name)}" style="width:36px;height:36px;object-fit:contain;flex-shrink:0;">
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(it.name)} × ${it.quantity}</span>
          </div>
          <strong>${money(it.lineTotal)}</strong>
        </div>
      `
      )
      .join("");

    orderSubtotalEl.textContent = money(subtotal);
    orderDeliveryEl.textContent = money(deliveryCharge);
    orderTotalEl.textContent = money(total);
    orderFooter.hidden = false;
    document.getElementById("order-actions").hidden = true;
    document.getElementById("order-confirm-done").hidden = true;

    const u = currentSession?.user;
    const hasUpi = Boolean(paymentSettings.upi_enabled && paymentSettings.upi_id);
    const hasCounter = paymentSettings.pay_at_counter_enabled !== false;

    checkoutDynamicRoot.innerHTML = `
      <div id="co-msg" class="cb-note err" hidden style="margin-top:10px;"></div>
      <form class="cb-form" id="co-form">
        <div class="cb-field">
          <label for="co-name">Full Name *</label>
          <input class="cb-input" id="co-name" required value="${esc(u?.user_metadata?.full_name || "")}" placeholder="Enter your name">
        </div>
        <div class="cb-field">
          <label for="co-email">Email</label>
          <input class="cb-input" id="co-email" type="email" value="${esc(u?.email || "")}" placeholder="you@example.com">
        </div>
        <div class="cb-field">
          <label for="co-phone">Phone Number *</label>
          <input class="cb-input" id="co-phone" type="tel" required value="${esc(u?.user_metadata?.phone || "")}" placeholder="10-digit mobile number">
        </div>
        <div class="cb-field">
          <label for="co-addr">Delivery Address / Pickup Spot</label>
          <input class="cb-input" id="co-addr" placeholder="e.g. Hostel Block A, Room 204 or Counter Pickup">
        </div>
        <div class="cb-field">
          <label for="co-notes">Notes (optional)</label>
          <input class="cb-input" id="co-notes" placeholder="Extra chocolate, less spice, etc.">
        </div>
        <div class="cb-field">
          <label for="co-method">Payment Method</label>
          <select class="cb-select" id="co-method">
            ${hasUpi ? `<option value="UPI">UPI Transfer (${esc(paymentSettings.upi_id)})</option>` : ""}
            ${gatewayReady ? `<option value="GATEWAY">Online Payment (${esc(paymentSettings.active_gateway)})</option>` : ""}
            ${hasCounter ? `<option value="PAY_AT_COUNTER">Pay at Counter</option>` : ""}
            ${!hasUpi && !hasCounter && !gatewayReady ? `<option value="PAY_AT_COUNTER">Pay at Counter</option>` : ""}
          </select>
        </div>
        ${!hasUpi && paymentSettings.upi_enabled ? `<div class="cb-note">UPI ID is not configured in Admin Settings yet. You can still place your order and pay at the counter.</div>` : ""}
        <button class="cart-checkout-btn" id="co-submit" type="submit" style="margin-top:6px;">Place Order • ${money(total)}</button>
      </form>
    `;

    document.getElementById("co-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = document.getElementById("co-msg");
      const btn = document.getElementById("co-submit");
      msg.hidden = true;

      const customerName = document.getElementById("co-name").value.trim();
      const customerEmail = document.getElementById("co-email").value.trim();
      const phone = document.getElementById("co-phone").value.trim();
      const deliveryAddress = document.getElementById("co-addr").value.trim();
      const notes = document.getElementById("co-notes").value.trim();
      const paymentMethod = document.getElementById("co-method").value;

      btn.disabled = true;
      btn.textContent = "Saving Order...";

      try {
        const res = await callFn(fnUrl, {
          action: "create-order",
          customer_name: customerName,
          customer_email: customerEmail,
          phone,
          delivery_address: deliveryAddress,
          notes,
          payment_method: paymentMethod,
          items: itemPayload.map((it) => ({
            slug: it.slug,
            product_id: it.product_id,
            quantity: it.quantity,
          })),
        });

        // Only clear cart AFTER Supabase confirms order saved!
        if (clearCartOnSave) store.clearCart();

        const saved = res.order;
        const upi = res.upi;
        orderTitle.textContent = `Order ${saved.order_code}`;
        orderSubtitle.textContent = `Status: ${saved.order_status} • Payment: Pending verification`;
        orderFooter.hidden = true;

        checkoutDynamicRoot.innerHTML = `
          <div class="cb-note" style="margin-bottom:10px;">
            <strong>Order saved!</strong> ID: <strong>${esc(saved.order_code)}</strong><br>
            Subtotal: ${money(saved.subtotal)} + Delivery: ${money(saved.delivery_charge)} = <strong>${money(saved.total_amount)}</strong>
          </div>

          ${paymentMethod === "UPI" && upi?.enabled ? `
            <div class="cb-qr-box">
              ${upi.qr_code_url ? `<img src="${esc(upi.qr_code_url)}" alt="Business UPI QR Code">` : ""}
              <strong>${esc(upi.merchant_name)}</strong>
              <span class="cb-upi-id">${esc(upi.upi_id)}</span>
              <span style="font-size:12px;color:#475569;">Amount to pay: ${money(saved.total_amount)}</span>
            </div>
            <a class="cart-checkout-btn" href="${esc(upi.upi_url)}" style="display:grid;place-items:center;margin-bottom:10px;">Open UPI App to Pay</a>
            <form class="cb-form" id="utr-form">
              <div class="cb-field">
                <label for="utr-input">After paying, enter UPI UTR / Reference #</label>
                <input class="cb-input" id="utr-input" placeholder="e.g. 435612349876" required minlength="6">
              </div>
              <button class="cart-checkout-btn secondary" id="utr-btn" type="submit">Submit UTR for Verification</button>
            </form>
            <div id="utr-msg" class="cb-note" hidden style="margin-top:8px;"></div>
            <p style="font-size:11.5px;opacity:0.85;margin:8px 0 0;">Payments stay <strong>Pending</strong> until verified by Campus Bites.</p>
          ` : paymentMethod === "GATEWAY" && res.gateway_ready ? `
            <div id="gw-box" class="cb-note">Preparing secure gateway checkout...</div>
          ` : `
            <div class="cb-note">Please pay <strong>${money(saved.total_amount)}</strong> at the counter and show order code <strong>${esc(saved.order_code)}</strong>.</div>
          `}

          <button class="cart-checkout-btn" id="co-done-btn" type="button" style="margin-top:12px;">Done</button>
        `;

        document.getElementById("co-done-btn").addEventListener("click", () => {
          orderClose.click();
        });

        const utrForm = document.getElementById("utr-form");
        if (utrForm) {
          utrForm.addEventListener("submit", async (ev) => {
            ev.preventDefault();
            const utrBtn = document.getElementById("utr-btn");
            const utrMsg = document.getElementById("utr-msg");
            utrBtn.disabled = true;
            try {
              const r = await callFn(fnUrl, {
                action: "submit-utr",
                order_code: saved.order_code,
                utr_number: document.getElementById("utr-input").value.trim(),
                phone,
              });
              utrMsg.textContent = r.message;
              utrMsg.hidden = false;
              utrBtn.textContent = "UTR Submitted";
            } catch (err) {
              utrMsg.className = "cb-note err";
              utrMsg.textContent = err.message;
              utrMsg.hidden = false;
              utrBtn.disabled = false;
            }
          });
        }

        if (paymentMethod === "GATEWAY" && res.gateway_ready) {
          const gwBox = document.getElementById("gw-box");
          try {
            const gwOrder = await callFn(gwUrl, { action: "create-order", order_code: saved.order_code });
            gwBox.innerHTML = `Gateway order <strong>${esc(gwOrder.gateway_order_id)}</strong> created. Add Razorpay Checkout script to complete online capture.`;
          } catch (err) {
            gwBox.className = "cb-note err";
            gwBox.textContent = err.message;
          }
        }
      } catch (err) {
        msg.textContent = err.message;
        msg.hidden = false;
        btn.disabled = false;
        btn.textContent = `Place Order • ${money(total)}`;
      }
    });
  };

  if (accountBtn) accountBtn.addEventListener("click", () => openAuthDrawer("login"));
  if (authClose) authClose.addEventListener("click", closeAuthDrawer);
  if (authDrawer) {
    authDrawer.addEventListener("click", (e) => {
      if (e.target === authDrawer) closeAuthDrawer();
    });
  }

  client.auth.onAuthStateChange((_event, sess) => {
    currentSession = sess ?? null;
    updateAccountIcon();
  });

  // Boot
  (async () => {
    const { data } = await client.auth.getSession();
    currentSession = data?.session ?? null;
    updateAccountIcon();
    await loadStorefrontConfig();
    if (currentSession?.user) {
      await hydrateCartFromDb();
    }
  })();
})();
