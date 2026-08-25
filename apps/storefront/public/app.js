// ===========================================================================
// Northwind Supply — the customer's view.
//
// This client deliberately knows NOTHING about sagas. It calls the same public
// gateway API any real client would, and it renders only what a customer
// should see. Everything about how the order is actually coordinated is an
// implementation detail it never asks about.
//
// Except in one place: the "behind the scenes" disclosure on the order page,
// which exists purely because you are learning. Fold it away and this is an
// ordinary shop.
// ===========================================================================

const GATEWAY = window.__CONFIG__?.gatewayUrl ?? 'http://localhost:3000';

const $ = (id) => document.getElementById(id);
const money = (cents) => '$' + (cents / 100).toFixed(2);

/** No product images in a lab, so: emoji. */
const ART = {
  'SKU-KEYBOARD': '⌨️',
  'SKU-MONITOR': '🖥️',
  'SKU-LAPTOP': '💻',
  'SKU-LASTONE': '☕',
  'SKU-SOLDOUT': '📦',
  'SKU-CABLE': '🔌',
};
const art = (sku) => ART[sku] ?? '📦';

const CUSTOMER_ID = 'cust-web';

// --------------------------------------------------------------------- api
async function api(path, options) {
  const res = await fetch(`${GATEWAY}${path}`, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { ok: res.ok, status: res.status, body };
}

// -------------------------------------------------------------------- cart
// localStorage: the right tool here. Per-browser, survives a refresh, and
// nobody else ever needs to read it.
const cart = {
  read() {
    try { return JSON.parse(localStorage.getItem('cart') ?? '{}'); } catch { return {}; }
  },
  write(next) {
    try { localStorage.setItem('cart', JSON.stringify(next)); } catch { /* private mode */ }
    renderCartBadge();
  },
  add(sku, qty = 1) {
    const c = this.read();
    c[sku] = (c[sku] ?? 0) + qty;
    this.write(c);
  },
  set(sku, qty) {
    const c = this.read();
    if (qty <= 0) delete c[sku]; else c[sku] = qty;
    this.write(c);
  },
  clear() { this.write({}); },
  count() { return Object.values(this.read()).reduce((a, b) => a + b, 0); },
};

let PRODUCTS = [];
const product = (sku) => PRODUCTS.find((p) => p.sku === sku);

function cartLines() {
  return Object.entries(cart.read())
    .map(([sku, qty]) => ({ sku, qty, p: product(sku) }))
    .filter((l) => l.p);
}
const cartTotal = () => cartLines().reduce((sum, l) => sum + l.p.unitPriceCents * l.qty, 0);

function renderCartBadge() {
  $('cartCount').textContent = cart.count();
}

// ------------------------------------------------------------------ router
const routes = {
  '': renderShop,
  'orders': renderOrders,
  'order': renderOrder,     // #/order/ord_xxx
  'checkout': renderCheckout,
};

async function route() {
  const [, head, param] = (location.hash || '#/').split('/');
  const fn = routes[head ?? ''] ?? renderShop;
  window.scrollTo(0, 0);
  await fn(param);
}

// -------------------------------------------------------------------- shop
async function loadProducts() {
  const { ok, body } = await api('/products');
  PRODUCTS = ok ? body.products.filter((p) => p.active) : [];
  return ok;
}

async function renderShop() {
  $('view').innerHTML = `<div class="empty">Loading the shop…</div>`;
  const ok = await loadProducts();

  if (!ok) {
    $('view').innerHTML = `
      <div class="empty">
        <div class="glyph">🔌</div>
        <h2>The shop is offline</h2>
        <p class="muted">Cannot reach the API at ${GATEWAY}.<br>Is <code>npm run dev</code> running?</p>
      </div>`;
    return;
  }

  $('view').innerHTML = `
    <div class="page-head">
      <h1>Developer gear</h1>
      <p>Everything you need, assuming what you need is six things.</p>
    </div>
    <div class="grid">${PRODUCTS.map(productCard).join('')}</div>`;

  $('view').querySelectorAll('[data-add]').forEach((b) => {
    b.onclick = () => { cart.add(b.dataset.add); openCart(); };
  });
}

function productCard(p) {
  const { available } = p.stock;
  const stockClass = available === 0 ? 'out' : available <= 3 ? 'low' : 'in';
  const stockText =
    available === 0 ? 'Out of stock' : available <= 3 ? `Only ${available} left` : 'In stock';

  return `
    <article class="card">
      <div class="thumb">${art(p.sku)}</div>
      <div class="card-body">
        <div class="card-name">${p.name}</div>
        <div class="card-desc">${p.description}</div>
        <div class="stock ${stockClass}">${stockText}</div>
        <div class="card-row">
          <span class="price">${money(p.unitPriceCents)}</span>
          <button class="btn-primary btn-add" data-add="${p.sku}" ${available === 0 ? 'disabled' : ''}>
            ${available === 0 ? 'Sold out' : 'Add to cart'}
          </button>
        </div>
      </div>
    </article>`;
}

// ------------------------------------------------------------------- drawer
function openCart() { renderCart(); $('cart').classList.add('open'); $('scrim').classList.add('open'); }
function closeCart() { $('cart').classList.remove('open'); $('scrim').classList.remove('open'); }

function renderCart() {
  const lines = cartLines();

  if (lines.length === 0) {
    $('cartBody').innerHTML = `<div class="empty"><div class="glyph">🛒</div><p>Your cart is empty.</p></div>`;
    $('cartFoot').innerHTML = '';
    return;
  }

  $('cartBody').innerHTML = lines.map((l) => `
    <div class="line">
      <div class="line-thumb">${art(l.sku)}</div>
      <div class="line-main">
        <div class="line-name">${l.p.name}</div>
        <div class="line-meta">${money(l.p.unitPriceCents)} each</div>
        <div class="qty">
          <button data-dec="${l.sku}">−</button>
          <span>${l.qty}</span>
          <button data-inc="${l.sku}" ${l.qty >= l.p.stock.available ? 'disabled' : ''}>+</button>
          <button data-rm="${l.sku}" style="margin-left:6px;color:#8b95a5">Remove</button>
        </div>
      </div>
      <div class="line-total">${money(l.p.unitPriceCents * l.qty)}</div>
    </div>`).join('');

  $('cartFoot').innerHTML = `
    <div class="totals"><span>Total</span><span class="grand">${money(cartTotal())}</span></div>
    <button class="btn-primary btn-block" id="toCheckout">Checkout</button>`;

  $('cartBody').querySelectorAll('[data-inc]').forEach((b) => {
    b.onclick = () => { cart.add(b.dataset.inc); renderCart(); };
  });
  $('cartBody').querySelectorAll('[data-dec]').forEach((b) => {
    b.onclick = () => { cart.set(b.dataset.dec, (cart.read()[b.dataset.dec] ?? 1) - 1); renderCart(); };
  });
  $('cartBody').querySelectorAll('[data-rm]').forEach((b) => {
    b.onclick = () => { cart.set(b.dataset.rm, 0); renderCart(); };
  });
  $('toCheckout').onclick = () => { closeCart(); location.hash = '#/checkout'; };
}

// ---------------------------------------------------------------- checkout
/**
 * The test-card selector.
 *
 * Real payment providers do exactly this: Stripe's 4242… always succeeds and
 * 4000 0000 0000 0002 always declines. Modelling failure injection as test
 * cards means the shop stays believable while every failure stays one click
 * away -- and it puts the UNKNOWN-outcome case in front of you as a card
 * number, which is roughly how it feels in production too.
 */
const TEST_CARDS = [
  { num: '4242 4242 4242 4242', label: 'succeeds', sim: {} },
  { num: '4000 0000 0000 0002', label: 'always declined', sim: { payment: 'fail' } },
  { num: '4000 0000 0000 0069', label: 'times out — outcome unknown', sim: { payment: 'timeout' } },
  { num: '4000 0000 0000 0119', label: 'charges, then loses the response', sim: { payment: 'lost_response' } },
];

async function renderCheckout() {
  if (PRODUCTS.length === 0) await loadProducts();
  const lines = cartLines();
  if (lines.length === 0) { location.hash = '#/'; return; }

  $('view').innerHTML = `
    <div class="page-head"><h1>Checkout</h1></div>
    <div class="two-col">
      <div>
        <div class="box">
          <h2>Delivery</h2>
          <label class="field"><span>Name</span><input id="fName" value="Test Customer"></label>
          <label class="field"><span>Address</span><input id="fAddr" value="1 Test Street, Springfield"></label>
        </div>

        <div class="box">
          <h2>Payment</h2>
          <label class="field">
            <span>Card number</span>
            <select id="fCard">
              ${TEST_CARDS.map((c, i) => `<option value="${i}">${c.num} — ${c.label}</option>`).join('')}
            </select>
          </label>
          <p class="muted" style="font-size:13px;margin:0">
            Test cards only. Nothing real is ever charged.
          </p>
        </div>

        <div class="testmode">
          <h3>⚠ Demo controls</h3>
          <p>Force a failure further down the chain, after your card has been charged.</p>
          <div class="checks">
            <label><input type="checkbox" id="simShip"> Warehouse can't ship it (carrier unavailable)</label>
            <label><input type="checkbox" id="simRefund"> …and the refund fails too</label>
            <label><input type="checkbox" id="simInv"> Stock reservation fails</label>
          </div>
        </div>
      </div>

      <div class="box summary">
        <h2>Order summary</h2>
        ${lines.map((l) => `
          <div class="line">
            <div class="line-thumb">${art(l.sku)}</div>
            <div class="line-main">
              <div class="line-name">${l.p.name}</div>
              <div class="line-meta">Qty ${l.qty}</div>
            </div>
            <div class="line-total">${money(l.p.unitPriceCents * l.qty)}</div>
          </div>`).join('')}
        <div class="totals" style="margin-top:14px;padding-top:14px;border-top:1px solid var(--line)">
          <span>Total</span><span class="grand">${money(cartTotal())}</span>
        </div>
        <button class="btn-primary btn-block" id="placeOrder">Place order</button>
        <p id="checkoutMsg" class="muted" style="font-size:13px;margin:10px 0 0;text-align:center"></p>
      </div>
    </div>`;

  $('placeOrder').onclick = placeOrder;
}

async function placeOrder() {
  const btn = $('placeOrder');
  btn.disabled = true;
  $('checkoutMsg').textContent = 'Placing your order…';

  const simulate = {
    ...TEST_CARDS[Number($('fCard').value)].sim,
    ...($('simShip').checked ? { shipping: 'fail' } : {}),
    ...($('simRefund').checked ? { refund: 'fail' } : {}),
    ...($('simInv').checked ? { inventory: 'fail' } : {}),
  };

  const items = cartLines().map((l) => ({ sku: l.sku, quantity: l.qty }));

  const { ok, body } = await api('/orders', {
    method: 'POST',
    body: JSON.stringify({ customerId: CUSTOMER_ID, items, coordinationMode: 'ORCHESTRATED', simulate }),
  });

  // Even a failure usually produced an order — go and show its real state
  // rather than pretending nothing happened.
  const orderId = body?.order?.id ?? body?.error?.orderId;

  if (!ok && !orderId) {
    btn.disabled = false;
    $('checkoutMsg').innerHTML =
      `<span style="color:#d1332e">${body?.error?.message ?? 'Something went wrong. Please try again.'}</span>`;
    return;
  }

  cart.clear();
  location.hash = `#/order/${orderId}`;
}

// ------------------------------------------------------------ order status
/**
 * ###########################################################################
 *   THIS PAGE IS WHAT EVENTUAL CONSISTENCY LOOKS LIKE TO A HUMAN
 * ###########################################################################
 *
 * `POST /orders` returned 202 Accepted, not "done". The order is real, it has
 * an id, and its outcome is genuinely not decided yet. So the page polls, and
 * the customer watches it resolve over a few seconds.
 *
 * A transactional system would have made them wait on a spinner for the whole
 * chain and then shown one final answer. This shows progress instead, and it
 * can honestly say "we're preparing your order" -- because that is true.
 *
 * The cost is real too: the customer can see a state that later becomes
 * untrue. "Payment confirmed" can be followed by "order cancelled, refunded".
 * That is not a bug in the UI; it is the shape of the architecture reaching
 * the surface, and someone has to decide how to word it.
 */
const CUSTOMER_STEPS = [
  { key: 'placed',   label: 'Order placed',        after: ['PENDING', 'INVENTORY_RESERVED', 'PAYMENT_PROCESSING', 'PAID', 'SHIPPING', 'COMPLETED'] },
  { key: 'reserved', label: 'Items reserved',      after: ['INVENTORY_RESERVED', 'PAYMENT_PROCESSING', 'PAID', 'SHIPPING', 'COMPLETED'] },
  { key: 'paid',     label: 'Payment confirmed',   after: ['PAID', 'SHIPPING', 'COMPLETED'] },
  { key: 'shipped',  label: 'Preparing shipment',  after: ['SHIPPING', 'COMPLETED'] },
  { key: 'done',     label: 'Confirmed',           after: ['COMPLETED'] },
];

const TERMINAL = ['COMPLETED', 'CANCELLED', 'FAILED'];
let pollTimer = null;

async function renderOrder(orderId) {
  clearTimeout(pollTimer);
  if (!orderId) { location.hash = '#/orders'; return; }

  const [orderRes, sagaRes] = await Promise.allSettled([
    api(`/orders/${orderId}`),
    api(`/sagas/${orderId}`),
  ]);

  const order = orderRes.status === 'fulfilled' && orderRes.value.ok ? orderRes.value.body.order : null;
  const saga = sagaRes.status === 'fulfilled' && sagaRes.value.ok ? sagaRes.value.body : null;

  if (!order) {
    $('view').innerHTML = `<div class="empty"><div class="glyph">🔎</div><h2>Order not found</h2></div>`;
    return;
  }

  const s = order.status;
  const settled = TERMINAL.includes(s);
  const cancelled = s === 'CANCELLED' || s === 'FAILED';

  $('view').innerHTML = `
    <div class="status-hero">
      ${hero(s)}
      ${cancelled ? '' : `<div class="steps">${CUSTOMER_STEPS.map((st) => progressStep(st, s)).join('')}</div>`}
      ${outcomeNotice(order, saga)}
      <div style="margin-top:26px">
        <a href="#/orders"><button>My orders</button></a>
        <a href="#/"><button>Continue shopping</button></a>
      </div>
      ${peek(order, saga)}
    </div>`;

  wirePeek();

  // Keep polling until the outcome is decided. This loop IS the eventual
  // consistency: the answer does not exist yet when the page first loads.
  if (!settled) {
    pollTimer = setTimeout(() => {
      if (location.hash === `#/order/${orderId}`) renderOrder(orderId);
    }, 900);
  }
}

function hero(status) {
  if (status === 'COMPLETED') {
    return `<div class="glyph">✅</div>
      <h1>Thank you — your order is confirmed</h1>
      <p>We've charged your card and your items are on their way.</p>`;
  }
  if (status === 'CANCELLED') {
    // Deliberately says nothing about money here -- outcomeNotice() does, and
    // it knows whether a refund actually ran. Asserting "you have not been
    // charged" at this point would be a guess, and in the shipping-failure
    // case a wrong one: the customer WAS charged, then refunded. Two bits of
    // UI confidently contradicting each other about someone's money is worse
    // than either being vague.
    return `<div class="glyph">😔</div>
      <h1>We couldn't complete your order</h1>
      <p>Something went wrong while we were preparing it, so we've cancelled it.</p>`;
  }
  if (status === 'FAILED') {
    return `<div class="glyph">⚠️</div>
      <h1>There's a problem with your order</h1>
      <p>We cancelled your order but hit a problem processing your refund. Our team has been notified.</p>`;
  }
  return `<div class="spinner"></div>
    <h1>We're preparing your order</h1>
    <p>This usually takes a few seconds. You can safely leave this page — we'll email you either way.</p>`;
}

function progressStep(step, status) {
  const done = step.after.includes(status);
  const idx = CUSTOMER_STEPS.indexOf(step);
  const firstUndone = CUSTOMER_STEPS.findIndex((st) => !st.after.includes(status));
  const active = idx === firstUndone;
  const cls = done ? 'done' : active ? 'active' : 'pending';
  return `<div class="pstep ${cls}">
      <div class="pdot">${done ? '✓' : idx + 1}</div>
      <div class="ptext">${step.label}${active ? '<div class="psub">in progress…</div>' : ''}</div>
    </div>`;
}

function outcomeNotice(order, saga) {
  if (order.status === 'CANCELLED') {
    const refunded = saga?.steps?.some((s) => s.step === 'COMPENSATE_PAYMENT' && s.status === 'SUCCESS');
    return `<div class="notice warn">
      <b>Nothing is owed.</b>
      ${refunded
        ? 'Your card was charged during checkout and has been fully refunded. It may take a few days to appear on your statement.'
        : 'Your card was never charged.'}
    </div>`;
  }
  if (order.status === 'FAILED') {
    return `<div class="notice bad">
      <b>We owe you a refund.</b>
      Your card was charged ${money(order.totalCents)} and our refund attempt did not go through.
      This has been escalated and someone will resolve it manually.
    </div>`;
  }
  if (order.status === 'COMPLETED') {
    return `<div class="notice good"><b>Order ${order.id.replace('ord_', '')}</b>
      ${money(order.totalCents)} charged. A confirmation email is on its way.</div>`;
  }
  return '';
}

/** The one place this shop admits there is a saga behind it. */
function peek(order, saga) {
  const steps = saga?.steps ?? [];
  return `
    <details class="peek">
      <summary>🔍 Behind the scenes — what the system is actually doing</summary>
      <div class="peek-body">
${steps.length === 0
  ? '  (no saga recorded — this order was placed in NAIVE mode)'
  : steps.map((s) => {
      const cmp = s.direction === 'COMPENSATION';
      const mark = { SUCCESS: '✔', FAILED: '✘', SKIPPED: '·', RUNNING: '…' }[s.status] ?? '?';
      const cls = s.status === 'FAILED' ? 'err' : cmp ? 'cmp' : 'fwd';
      return `  <span class="${cls}">${cmp ? '↩' : '→'} ${mark} ${s.step}${s.error ? '  ' + s.error : ''}</span>`;
    }).join('\n')}
      </div>
      <div class="peek-note">
        Order status <b>${order.status}</b>${saga ? ` · saga <b>${saga.state}</b>` : ''}
        · correlationId <code>${order.correlationId}</code><br>
        You are seeing a saga run across five services. The customer above sees none of it —
        and that is the point.
      </div>
    </details>`;
}

function wirePeek() {
  // Keep the disclosure open across polls, otherwise it snaps shut every 900ms.
  const el = document.querySelector('.peek');
  if (!el) return;
  if (sessionStorage.getItem('peekOpen') === '1') el.open = true;
  el.addEventListener('toggle', () => {
    try { sessionStorage.setItem('peekOpen', el.open ? '1' : '0'); } catch { /* ignore */ }
  });
}

// ------------------------------------------------------------- order list
async function renderOrders() {
  clearTimeout(pollTimer);
  $('view').innerHTML = `<div class="empty">Loading…</div>`;

  const { ok, body } = await api(`/orders?customerId=${CUSTOMER_ID}&limit=30`);
  const orders = ok ? body.orders : [];

  if (orders.length === 0) {
    $('view').innerHTML = `
      <div class="page-head"><h1>My orders</h1></div>
      <div class="empty"><div class="glyph">📦</div><p>You haven't placed any orders yet.</p>
      <a href="#/">Start shopping</a></div>`;
    return;
  }

  $('view').innerHTML = `
    <div class="page-head"><h1>My orders</h1><p>${orders.length} order${orders.length === 1 ? '' : 's'}</p></div>
    <div class="olist">${orders.map(orderRow).join('')}</div>`;

  $('view').querySelectorAll('[data-order]').forEach((row) => {
    row.onclick = () => { location.hash = `#/order/${row.dataset.order}`; };
  });

  // Anything still in flight will change on its own — keep the list honest.
  if (orders.some((o) => !TERMINAL.includes(o.status))) {
    pollTimer = setTimeout(() => { if (location.hash === '#/orders') renderOrders(); }, 1200);
  }
}

function orderRow(o) {
  const label = {
    PENDING: ['Preparing', 'info'],
    INVENTORY_RESERVED: ['Preparing', 'info'],
    PAYMENT_PROCESSING: ['Preparing', 'info'],
    PAID: ['Preparing', 'info'],
    SHIPPING: ['Preparing', 'info'],
    CANCELLING: ['Cancelling', 'warn'],
    COMPLETED: ['Confirmed', 'good'],
    CANCELLED: ['Cancelled', 'warn'],
    FAILED: ['Needs attention', 'bad'],
  }[o.status] ?? ['Preparing', 'info'];

  return `<div class="orow" data-order="${o.id}" style="cursor:pointer">
      <div class="line-thumb">${art(o.items[0]?.sku ?? '')}</div>
      <div class="oitems">
        <div>${o.items.map((i) => `${i.productName} × ${i.quantity}`).join(', ')}</div>
        <div class="oid">${o.id.replace('ord_', '')} · ${new Date(o.createdAt).toLocaleString()}</div>
      </div>
      <div class="line-total">${money(o.totalCents)}</div>
      <span class="pill ${label[1]}">${label[0]}</span>
    </div>`;
}

// -------------------------------------------------------------------- boot
$('cartBtn').onclick = openCart;
$('cartClose').onclick = closeCart;
$('scrim').onclick = closeCart;
window.addEventListener('hashchange', route);

renderCartBadge();
await route();
