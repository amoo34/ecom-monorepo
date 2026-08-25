// ===========================================================================
// The control panel is a BFF-less aggregator: it calls every service itself.
//
// There is deliberately NO endpoint on the gateway that returns "everything
// about order X". The browser fans out to five services and stitches the
// answer together, so you can watch in DevTools that this view is FIVE
// separate network calls to five processes holding five databases -- not one
// query against one system.
//
// It is also the honest limit of what an application can see. The panel shows
// what the services will TELL you. `npm run lab -- state <id>` bypasses the
// services and reads all six databases directly, which is how you catch a
// service lying about, or simply unaware of, the state of the world.
// ===========================================================================

const $ = (id) => document.getElementById(id);

/**
 * The API base, injected by the server at /config.js.
 *
 * This client is served from :3007 and the gateway lives on :3000 — a
 * DIFFERENT ORIGIN. Every call below is therefore a cross-origin request, and
 * the browser will refuse it outright unless the gateway opts in with CORS
 * headers. See the CORS middleware in services/api-gateway/src/index.ts.
 *
 * When the panel was served from inside the gateway this was invisible,
 * because everything was same-origin. Moving the client out surfaced a real
 * constraint that every production SPA has to deal with.
 */
const GATEWAY = window.__CONFIG__?.gatewayUrl ?? 'http://localhost:3000';

const SERVICES = [
  'order-service', 'inventory-service', 'payment-service',
  'shipping-service', 'notification-service', 'saga-orchestrator',
];

const state = {
  cart: new Map(),        // sku -> qty
  products: [],
  orders: [],
  selected: null,
  detail: null,
  machine: null,          // { statuses, transitions }
};

// ---------------------------------------------------------------- helpers
async function api(path, options) {
  const res = await fetch(`${GATEWAY}${path}`, {
    headers: { 'content-type': 'application/json' },
    ...options,
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  return { ok: res.ok, status: res.status, body, correlationId: res.headers.get('x-correlation-id') };
}

const money = (cents) => '$' + (cents / 100).toFixed(2);
const short = (id) => (id ? id.slice(0, 12) + '…' : '—');
const timeOf = (iso) => new Date(iso).toLocaleTimeString([], { hour12: false }) +
  '.' + String(new Date(iso).getMilliseconds()).padStart(3, '0');

let toastTimer;
function toast(message, kind = 'ok', extra = '') {
  clearTimeout(toastTimer);
  document.querySelector('.toast')?.remove();
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<div></div>${extra ? `<span class="mono"></span>` : ''}`;
  el.firstChild.textContent = message;
  if (extra) el.querySelector('.mono').textContent = extra;
  document.body.appendChild(el);
  toastTimer = setTimeout(() => el.remove(), 6000);
}

// ---------------------------------------------------------------- health
async function loadHealth() {
  const { body } = await api('/system/health').catch(() => ({ body: null }));
  const byName = new Map((body?.services ?? []).map((s) => [s.service, s]));

  $('health').innerHTML = SERVICES.map((name) => {
    const s = byName.get(name);
    const pending = name === 'saga-orchestrator' && !s?.reachable;
    const cls = pending ? 'pending' : s?.reachable && s?.healthy !== false ? 'up' : 'down';
    const label = name.replace('-service', '').replace('saga-orchestrator', 'saga');
    const title = pending ? 'not built yet — Phase 4'
      : s?.reachable ? `${s.url} → ${s.database?.name ?? 'no database'}`
      : 'unreachable';
    return `<div class="svc" title="${title}"><span class="dot ${cls}"></span>${label}</div>`;
  }).join('');
}

// ---------------------------------------------------------------- catalog
async function loadCatalog() {
  const { ok, body } = await api('/products');
  if (!ok) { $('catalog').innerHTML = `<div class="empty-state">inventory-service unreachable</div>`; return; }
  state.products = body.products;

  $('catalog').innerHTML = body.products.map((p) => {
    const { onHand, reserved, available } = p.stock;
    const pctAvail = onHand ? (available / onHand) * 100 : 0;
    const pctRes = onHand ? (reserved / onHand) * 100 : 0;
    return `
      <div class="product">
        <div class="product-top">
          <span class="product-name">${p.name}</span>
          <span class="product-price">${money(p.unitPriceCents)}</span>
        </div>
        <div class="sku">${p.sku}</div>
        <div class="stockbar">
          <i class="avail" style="width:${pctAvail}%"></i>
          <i class="res" style="width:${pctRes}%"></i>
        </div>
        <div class="stockline">
          <span class="${available === 0 ? 'zero' : ''}">avail ${available}</span>
          <span>res ${reserved}</span>
          <span>hand ${onHand}</span>
          <button class="add" data-sku="${p.sku}" ${available === 0 ? 'disabled' : ''}>+ add</button>
        </div>
      </div>`;
  }).join('');

  $('catalog').querySelectorAll('button.add').forEach((btn) => {
    btn.onclick = () => {
      const sku = btn.dataset.sku;
      state.cart.set(sku, (state.cart.get(sku) ?? 0) + 1);
      renderCart();
    };
  });
}

function renderCart() {
  if (state.cart.size === 0) {
    $('cart').innerHTML = `<div class="hint">click <b>+ add</b> on a product above</div>`;
    $('place').disabled = true;
    return;
  }
  $('place').disabled = false;

  let total = 0;
  const rows = [...state.cart.entries()].map(([sku, qty]) => {
    const p = state.products.find((x) => x.sku === sku);
    total += (p?.unitPriceCents ?? 0) * qty;
    return `<div class="cart-row">
      <span class="sku">${sku}</span>
      <input type="number" min="1" max="100" value="${qty}" data-sku="${sku}">
      <button class="danger" data-rm="${sku}" style="padding:3px 8px">×</button>
    </div>`;
  }).join('');

  $('cart').innerHTML = rows +
    `<div class="cart-total"><span>subtotal</span><span>${money(total)}</span></div>
     <div class="hint">Prices come from inventory-service via <code>POST /catalog/price-quote</code> —
     a snapshot, not a lock. Nothing is reserved.</div>`;

  $('cart').querySelectorAll('input').forEach((input) => {
    input.onchange = () => {
      const qty = Math.max(1, Number(input.value) || 1);
      state.cart.set(input.dataset.sku, qty);
      renderCart();
    };
  });
  $('cart').querySelectorAll('[data-rm]').forEach((btn) => {
    btn.onclick = () => { state.cart.delete(btn.dataset.rm); renderCart(); };
  });
}

// ---------------------------------------------------------------- orders
async function loadOrders() {
  const { ok, body } = await api('/orders?limit=25');
  if (!ok) { $('orders').innerHTML = `<div class="empty-state">order-service unreachable</div>`; return; }
  state.orders = body.orders;

  if (body.orders.length === 0) {
    $('orders').innerHTML = `<div class="empty-state">no orders yet — place one on the left</div>`;
    return;
  }

  $('orders').innerHTML = `
    <table>
      <thead><tr>
        <th>order</th><th>status</th><th>items</th><th>total</th><th>mode</th><th>created</th><th></th>
      </tr></thead>
      <tbody>${body.orders.map((o) => `
        <tr class="order-row ${o.id === state.selected ? 'sel' : ''}" data-id="${o.id}">
          <td class="mono">${o.id.replace('ord_', '')}</td>
          <td><span class="badge s-${o.status}">${o.status}</span></td>
          <td class="mono">${o.items.reduce((n, i) => n + i.quantity, 0)}</td>
          <td class="mono">${money(o.totalCents)}</td>
          <td class="mono" style="color:var(--dimmer)">${o.coordinationMode}</td>
          <td class="mono" style="color:var(--dimmer)">${timeOf(o.createdAt)}</td>
          <td>${canCancel(o.status) ? `<button class="danger" data-cancel="${o.id}" style="padding:2px 8px;font-size:11px">cancel</button>` : ''}</td>
        </tr>`).join('')}
      </tbody>
    </table>`;

  $('orders').querySelectorAll('tr.order-row').forEach((row) => {
    row.onclick = (e) => {
      if (e.target.dataset.cancel) return;
      selectOrder(row.dataset.id);
    };
  });
  $('orders').querySelectorAll('[data-cancel]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      await cancelOrder(btn.dataset.cancel);
    };
  });
}

function canCancel(status) {
  const allowed = state.machine?.transitions?.[status] ?? [];
  return allowed.includes('CANCELLED') || allowed.includes('CANCELLING');
}

async function cancelOrder(orderId) {
  const { ok, body, correlationId } = await api(`/orders/${orderId}/cancel`, {
    method: 'POST',
    body: JSON.stringify({ reason: 'cancelled from control panel' }),
  });
  if (!ok) {
    toast(body?.error?.message ?? 'cancel failed', 'err', body?.error?.code ?? '');
    return;
  }
  toast(`${orderId.replace('ord_', '')} → ${body.order.status}`, 'ok', `correlationId ${correlationId}`);
  await refresh();
}

// ---------------------------------------------------------------- detail
async function selectOrder(orderId, scroll = true) {
  state.selected = orderId;
  // Deep-linkable: /#ord_xxx reopens this exact order. Useful when you want to
  // put a broken saga in front of someone else.
  if (location.hash.slice(1) !== orderId) location.hash = orderId;
  $('detailPanel').style.display = '';
  await loadDetail();
  if (scroll) $('detailPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function loadDetail() {
  const orderId = state.selected;
  if (!orderId) return;

  // SEVEN independent calls to SEVEN processes. Promise.allSettled, never
  // Promise.all: one dead service must not blank out the other six.
  const [order, payments, refunds, shipments, notifications, reservations, saga] = await Promise.allSettled([
    api(`/orders/${orderId}`),
    api(`/payments?orderId=${orderId}`),
    api(`/refunds?orderId=${orderId}`),
    api(`/shipments?orderId=${orderId}`),
    api(`/notifications?orderId=${orderId}`),
    api(`/reservations?orderId=${orderId}`),
    api(`/sagas/${orderId}`),
  ]);

  const val = (r) => (r.status === 'fulfilled' && r.value.ok ? r.value.body : null);
  const o = val(order)?.order;
  if (!o) { $('detail').innerHTML = `<div class="empty-state">order not found</div>`; return; }
  const history = val(order)?.history ?? [];

  $('detail').innerHTML =
    detailHead(o) +
    stateMachineStrip(o.status) +
    sagaPanel(val(saga), o) +
    `<div class="timeline">${history.map(timelineRow).join('')}</div>` +
    servicesGrid(o, {
      payments: val(payments)?.payments,
      refunds: val(refunds)?.refunds,
      shipments: val(shipments)?.shipments,
      notifications: val(notifications)?.notifications,
      reservations: val(reservations)?.reservations,
    });
}

/**
 * The saga's step history — forward steps and compensations, interleaved in
 * execution order.
 *
 * This view is the single biggest practical argument for orchestration. One
 * service knows the whole story and can hand it to you in one request. In
 * Phase 11's choreography there is no equivalent, because no component has
 * this picture.
 */
function sagaPanel(saga, order) {
  if (!saga) {
    return order.coordinationMode === 'NAIVE'
      ? `<div class="saga"><div class="saga-head"><span class="saga-state g-FAILED">NO SAGA</span>
           <span style="color:var(--dim);font-size:12px">NAIVE mode — nothing recorded what happened, and nothing will compensate it.</span>
         </div></div>`
      : '';
  }

  const rows = saga.steps.map((s) => {
    const comp = s.direction === 'COMPENSATION';
    const mark = { SUCCESS: '✔', FAILED: '✘', SKIPPED: '·', RUNNING: '…' }[s.status] ?? '?';
    const color = s.status === 'SUCCESS' ? 'var(--green)' : s.status === 'FAILED' ? 'var(--red)' : 'var(--dimmer)';
    return `<div class="step ${comp ? 'comp' : ''}">
      <span class="step-mark" style="color:${color}">${comp ? '↩' : '→'}</span>
      <span class="step-mark" style="color:${color}">${mark}</span>
      <span class="step-name ${comp ? 'comp' : ''}">${s.step}
        ${s.error ? `<div class="step-err">${s.error}</div>` : ''}</span>
      <span class="step-ms">${s.durationMs != null ? s.durationMs + 'ms' : ''}</span>
    </div>`;
  }).join('');

  const stranded = saga.state === 'FAILED';

  return `<div class="saga">
    <div class="saga-head">
      <span class="saga-state g-${saga.state}">${saga.state}</span>
      <span class="mono" style="color:var(--dim);font-size:12px">${saga.sagaId}</span>
      ${saga.compensated ? `<span style="color:var(--orange);font-size:12px">${saga.compensated} step(s) compensated</span>` : ''}
    </div>
    ${rows}
    ${saga.failureReason ? `<div class="hint" style="margin-top:9px;color:var(--dim)">${saga.failureReason}</div>` : ''}
    ${stranded ? `<div class="warnbox"><b>Compensation did not complete.</b> The system is NOT consistent —
      something is still owed to the customer. No automated path remains; a human has to resolve this.
      This is the honest answer to "is a saga as good as a transaction?" — it is not.</div>` : ''}
  </div>`;
}

function detailHead(o) {
  return `
    <div class="detail-head">
      <span class="badge s-${o.status}">${o.status}</span>
      <span class="mono">${o.id}</span>
      <span class="spacer" style="flex:1"></span>
      <span class="mono" style="color:var(--dim)">v${o.version}</span>
    </div>
    <div class="panel-body" style="border-bottom:1px solid var(--line)">
      <dl class="kv">
        <dt>customer</dt><dd>${o.customerId}</dd>
        <dt>total</dt><dd>${money(o.totalCents)} ${o.currency}</dd>
        <dt>coordination</dt><dd>${o.coordinationMode}</dd>
        <dt>correlationId</dt><dd>${o.correlationId}</dd>
        <dt>sagaId</dt><dd>${o.sagaId ?? '<span style="color:var(--dimmer)">none — no saga yet</span>'}</dd>
        ${o.failureReason ? `<dt>failure</dt><dd style="color:var(--red)">${o.failureReason}</dd>` : ''}
        <dt>items</dt><dd>${o.items.map((i) => `${i.sku} × ${i.quantity} @ ${money(i.unitPriceCents)}`).join('<br>')}</dd>
      </dl>
    </div>`;
}

/** The transition table, rendered around wherever this order currently sits. */
function stateMachineStrip(current) {
  if (!state.machine) return '';
  const happy = ['PENDING','INVENTORY_RESERVED','PAYMENT_PROCESSING','PAID','SHIPPING','COMPLETED'];
  const next = state.machine.transitions[current] ?? [];
  const idx = happy.indexOf(current);

  const path = happy.map((s, i) => {
    const cls = s === current ? 'cur' : idx > i && idx !== -1 ? 'done' : next.includes(s) ? 'next' : '';
    return `<span class="node ${cls}">${s}</span>`;
  }).join('<span class="arrow">→</span>');

  const offPath = next.filter((s) => !happy.includes(s))
    .map((s) => `<span class="node next">${s}</span>`).join(' ');

  return `<div class="machine">
    ${path}
    ${offPath ? `<span class="arrow" style="margin-left:10px">or →</span> ${offPath}` : ''}
    ${next.length === 0 ? `<span class="arrow" style="margin-left:10px">terminal — no legal move out</span>` : ''}
  </div>`;
}

function timelineRow(h) {
  return `<div class="tl">
    <div class="tl-dot" style="background:var(--${h.toStatus === 'FAILED' ? 'red' : h.toStatus === 'CANCELLED' ? 'dim' : 'accent'})"></div>
    <div class="tl-body">
      <div>${h.fromStatus ? `<span class="mono" style="color:var(--dimmer)">${h.fromStatus} →</span> ` : ''}
        <span class="badge s-${h.toStatus}">${h.toStatus}</span>
        <span style="color:var(--dim);margin-left:6px">${h.reason ?? ''}</span></div>
      <div class="tl-meta">${timeOf(h.occurredAt)} · <span class="actor">${h.actor}</span> · req ${short(h.requestId)}</div>
    </div>
  </div>`;
}

function servicesGrid(o, data) {
  const card = (title, source, rows, emptyNote) => `
    <div class="svc-card">
      <h3>${title}</h3>
      <div class="src">${source}</div>
      ${rows && rows.length
        ? rows.map((r) => `<div class="row">${r}</div>`).join('')
        : `<div class="empty">${emptyNote}</div>`}
    </div>`;

  return `<div class="svc-grid">
    ${card('inventory', 'GET /reservations?orderId · inventory_db',
      (data.reservations ?? []).map((r) => `${r.sku} × ${r.quantity} · ${r.status}`),
      'nothing reserved')}
    ${card('payments', 'GET /payments?orderId · payment_db',
      (data.payments ?? []).map((p) => `${p.status} · ${money(p.amountCents)} · ${short(p.id)}`),
      'nothing charged')}
    ${card('refunds', 'GET /refunds?orderId · payment_db',
      (data.refunds ?? []).map((r) => `${r.status} · ${money(r.amountCents)} · attempts ${r.attemptCount}`),
      'no compensation run')}
    ${card('shipments', 'GET /shipments?orderId · shipping_db',
      (data.shipments ?? []).map((s) => `${s.status} · ${s.trackingNumber ?? 'no tracking'}`),
      'nothing shipped')}
    ${card('notifications', 'GET /notifications?orderId · notification_db',
      (data.notifications ?? []).map((n) => `${n.kind} · ${n.status} · ${timeOf(n.sentAt)}`),
      'nothing sent')}
  </div>
  <div class="panel-body" style="border-top:1px solid var(--line);color:var(--dimmer);font-size:12px">
    Seven separate HTTP calls to seven processes built this view. No JOIN produced it, and no
    single service could have answered it. For the ground truth underneath the APIs, run
    <code>npm run lab -- state ${o.id}</code> — that reads all six databases directly.
  </div>`;
}

// ---------------------------------------------------------------- create
/** Collect the ticked failure boxes into the directive the services understand. */
function collectSimulation() {
  const sim = {};
  document.querySelectorAll('.sims input:checked').forEach((box) => {
    sim[box.dataset.sim] = box.value;
  });
  return sim;
}

$('place').onclick = async () => {
  const items = [...state.cart.entries()].map(([sku, quantity]) => ({ sku, quantity }));
  if (items.length === 0) return;

  const mode = $('mode').value;
  const simulate = collectSimulation();

  $('place').disabled = true;
  $('placeHint').textContent = mode === 'NAIVE' ? 'POST /orders … (client waits for the whole chain)' : 'POST /orders …';

  const { ok, status, body, correlationId } = await api('/orders', {
    method: 'POST',
    body: JSON.stringify({ customerId: $('customer').value || 'cust-demo', items, coordinationMode: mode, simulate }),
  });

  $('place').disabled = false;

  // A NAIVE failure still returns the order, and the mess is the point --
  // select it so you can look at what was left behind.
  if (!ok) {
    const orderId = body?.error?.orderId ?? body?.order?.id;
    $('placeHint').innerHTML = `<span style="color:var(--red)">${status} ${body?.error?.code ?? ''}</span>
      ${body?.error?.warning ? `<br><span style="color:var(--red)">${body.error.warning}</span>` : ''}`;
    toast(body?.error?.message ?? 'order failed', 'err', body?.error?.warning ?? body?.error?.code ?? '');
    state.cart.clear(); renderCart();
    await refresh();
    if (orderId) await selectOrder(orderId);
    return;
  }

  state.cart.clear();
  renderCart();
  $('placeHint').innerHTML =
    status === 202
      ? `<span style="color:var(--accent)">202 Accepted</span> — the saga is running in the background. Watch the status change.`
      : `<span style="color:var(--green)">201 Created</span> — the whole chain completed while you waited.`;
  toast(`order ${status === 202 ? 'accepted' : 'created'} · ${body.order.status}`, 'ok', `correlationId ${correlationId}`);
  await refresh();
  await selectOrder(body.order.id);
};

// ---------------------------------------------------------------- boot
$('phaseBanner').innerHTML = `
  <b>Phase 5 — saga orchestration with compensation.</b>
  Tick <b>shipping fails</b> and place an <code>ORCHESTRATED</code> order: it returns
  <code>202</code> instantly, then moves <code>PENDING → INVENTORY_RESERVED → PAID →
  CANCELLING → CANCELLED</code> on its own while the saga refunds the card and releases the
  stock. Run the same thing in <code>NAIVE</code> mode and the customer stays charged forever.
  <br><br>Tick <b>shipping fails</b> <i>and</i> <b>refund fails</b> to reach the state that proves a saga
  is not a transaction.`;

async function refresh() {
  await Promise.allSettled([loadHealth(), loadCatalog(), loadOrders()]);
  if (state.selected) await loadDetail();
}

$('refresh').onclick = refresh;

// The state machine is static, so fetch it once — and before the first render,
// since the orders table needs it to decide which rows may be cancelled.
const machine = await api('/orders/_meta/state-machine');
if (machine.ok) state.machine = machine.body;

window.addEventListener('hashchange', () => {
  const id = location.hash.slice(1);
  if (id && id !== state.selected) selectOrder(id, false);
});

renderCart();
await refresh();

if (location.hash.length > 1) await selectOrder(location.hash.slice(1), false);

setInterval(() => { if ($('auto').checked) refresh(); }, 2500);
