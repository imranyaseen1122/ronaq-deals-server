// Ronaq Deals - cart page + checkout.
(function () {
  'use strict';

  var cartBody = document.getElementById('cartBody');
  if (!cartBody) return; // Not the cart page.

  var products = {};
  var publicSettings = null;
  var quoteTimer = null;

  function escapeHtml(value) { return window.SDP.escapeHtml(value); }
  function formatRs(amount) { return window.SDP.formatRs(amount); }

  // Google Analytics: measure what customers actually do (see store.js).
  // Guarded so checkout still works if Analytics is blocked. Never sends
  // names, phone numbers or addresses.
  // The admin page shows how many people tapped WhatsApp, so each tap
  // is also counted on the server. Best-effort only: a failed count
  // never breaks checkout. No names, phone numbers or addresses sent.
  function countOnServer(path, payload) {
    try {
      var body = JSON.stringify(payload || {});
      if (navigator.sendBeacon) {
        navigator.sendBeacon(path, new Blob([body], { type: 'application/json' }));
      } else if (window.fetch) {
        fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body, keepalive: true }).catch(function () {});
      }
    } catch (err) { /* ignore */ }
  }

  function trackEvent(name, params) {
    try {
      if (typeof gtag === 'function') gtag('event', name, params || {});
    } catch (err) { /* ignore */ }
    if (name === 'whatsapp_click') countOnServer('/api/whatsapp-click', { source: params && params.item_name });
  }

  // Every WhatsApp tap on the cart page counts as one customer action.
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href^="https://wa.me/"]') : null;
    if (!a) return;
    var name = (a.textContent || '').replace(/[^\p{L}\p{N} ]/gu, '').trim() || 'store';
    trackEvent('whatsapp_click', { item_name: name });
  });

  function cartItems() {
    var cart = window.SDP.getCart();
    return Object.keys(cart).map(function (id) {
      return { id: parseInt(id, 10), quantity: cart[id] };
    });
  }

  function loadCartProducts() {
    var items = cartItems();
    if (items.length === 0) {
      renderCart([]);
      return;
    }
    fetch('/api/products')
      .then(function (res) { return res.json(); })
      .then(function (data) {
        (data.products || []).forEach(function (p) { products[p.id] = p; });
        // Drop items that no longer exist.
        var cart = window.SDP.getCart();
        var changed = false;
        Object.keys(cart).forEach(function (id) {
          if (!products[id]) { delete cart[id]; changed = true; }
        });
        if (changed) window.SDP.saveCart(cart);
        renderCart(cartItems());
      })
      .catch(function () {
        renderCart(cartItems());
      });
  }

  function renderCart(items) {
    var emptyEl = document.getElementById('cartEmpty');
    var checkoutSection = document.getElementById('checkoutSection');
    cartBody.innerHTML = '';
    if (items.length === 0) {
      emptyEl.classList.remove('hidden');
      checkoutSection.classList.add('hidden');
      updateTotals(null);
      return;
    }
    emptyEl.classList.add('hidden');
    checkoutSection.classList.remove('hidden');
    items.forEach(function (item) {
      var p = products[item.id];
      var name = p ? p.name : 'Product #' + item.id;
      var price = p ? p.price : 0;
      var max = p ? p.stock : 0;
      var tr = document.createElement('tr');
      tr.innerHTML =
        '<td>' + escapeHtml(name) + '</td>' +
        '<td>' + formatRs(price) + '</td>' +
        '<td><span class="qty-control">' +
          '<button type="button" data-dec="' + item.id + '">−</button>' +
          '<span>' + item.quantity + '</span>' +
          '<button type="button" data-inc="' + item.id + '"' + (item.quantity >= max ? ' disabled' : '') + '>+</button>' +
        '</span></td>' +
        '<td>' + formatRs(price * item.quantity) + '</td>' +
        '<td><button type="button" class="btn btn-ghost btn-small" data-remove="' + item.id + '">Remove</button></td>';
      cartBody.appendChild(tr);
    });
    cartBody.querySelectorAll('[data-dec]').forEach(function (btn) {
      btn.addEventListener('click', function () { changeQty(parseInt(btn.dataset.dec, 10), -1); });
    });
    cartBody.querySelectorAll('[data-inc]').forEach(function (btn) {
      btn.addEventListener('click', function () { changeQty(parseInt(btn.dataset.inc, 10), 1); });
    });
    cartBody.querySelectorAll('[data-remove]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var cart = window.SDP.getCart();
        delete cart[btn.dataset.remove];
        window.SDP.saveCart(cart);
        renderCart(cartItems());
        refreshQuote();
      });
    });
    refreshQuote();
  }

  function changeQty(id, delta) {
    var cart = window.SDP.getCart();
    var next = (cart[id] || 0) + delta;
    var p = products[id];
    if (p && next > p.stock) {
      alert('Only ' + p.stock + ' left in stock for this product.');
      return;
    }
    if (next <= 0) delete cart[id];
    else cart[id] = next;
    window.SDP.saveCart(cart);
    renderCart(cartItems());
  }

  function updateTotals(quote) {
    var tItems = document.getElementById('tItems');
    var tDiscount = document.getElementById('tDiscount');
    var tDelivery = document.getElementById('tDelivery');
    var tTotal = document.getElementById('tTotal');
    var hint = document.getElementById('freeDeliveryHint');
    if (!quote) {
      tItems.textContent = 'Rs 0';
      tDiscount.textContent = 'Rs 0';
      tDelivery.textContent = '—';
      tTotal.textContent = 'Rs 0';
      hint.textContent = '';
      return;
    }
    tItems.textContent = formatRs(quote.items_total);
    tDiscount.textContent = '− ' + formatRs(quote.discount);
    tDelivery.textContent = quote.delivery_fee === 0 ? 'FREE' : formatRs(quote.delivery_fee);
    tTotal.textContent = formatRs(quote.total);
    var threshold = publicSettings ? publicSettings.free_delivery_min : 5000;
    if (quote.delivery_fee === 0) {
      hint.textContent = '🎉 You got FREE delivery (orders above Rs ' + threshold.toLocaleString('en-PK') + ').';
    } else {
      var remaining = threshold - (quote.items_total - quote.discount);
      hint.textContent = remaining > 0
        ? 'Add ' + formatRs(remaining) + ' more to get FREE delivery.'
        : '';
    }
  }

  function refreshQuote() {
    clearTimeout(quoteTimer);
    quoteTimer = setTimeout(function () {
      var items = cartItems();
      if (items.length === 0) { updateTotals(null); return; }
      fetch('/api/checkout-quote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: items,
          city: document.getElementById('coCity').value,
          coupon: document.getElementById('coCoupon').value,
        }),
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data.error) {
            updateTotals(null);
            return;
          }
          updateTotals(data);
        })
        .catch(function () { updateTotals(null); });
    }, 300);
  }

  // Payment instructions shown when JazzCash/Easypaisa is selected.
  function refreshPayNote() {
    var selected = document.querySelector('input[name="payment_method"]:checked');
    var note = document.getElementById('payNote');
    document.querySelectorAll('#payMethods .radio-card').forEach(function (label) {
      label.classList.toggle('selected', label.contains(selected));
    });
    if (!selected || selected.value === 'COD' || !publicSettings) {
      note.classList.add('hidden');
      note.textContent = '';
      return;
    }
    note.textContent = selected.value === 'JazzCash'
      ? publicSettings.jazzcash_instructions
      : publicSettings.easypaisa_instructions;
    note.classList.remove('hidden');
  }

  document.querySelectorAll('input[name="payment_method"]').forEach(function (radio) {
    radio.addEventListener('change', refreshPayNote);
  });
  document.getElementById('coCity').addEventListener('input', refreshQuote);
  document.getElementById('coCoupon').addEventListener('input', refreshQuote);

  fetch('/api/public-settings')
    .then(function (res) { return res.json(); })
    .then(function (data) {
      publicSettings = data;
      refreshPayNote();
      refreshQuote();
    })
    .catch(function () { refreshQuote(); });

  // ---- Order summary for WhatsApp (copy + paste by the customer) ----
  var itemsForSummary = [];
  function buildOrderSummary(data, items) {
    var lines = ['Ronaq Deals - New Order', 'Order number: ' + data.order_number, ''];
    items.forEach(function (it) {
      lines.push('- ' + it.name + ' x' + it.quantity + ' = ' + formatRs(it.price * it.quantity));
    });
    lines.push('', 'Total: ' + formatRs(data.total), 'Payment: ' + data.payment_method);
    return lines.join('\n');
  }
  function wireCopyOrder(summaryText) {
    var btn = document.getElementById('copyOrderBtn');
    var okEl = document.getElementById('copyOrderOk');
    if (!btn) return;
    btn.onclick = function () {
      function done() { if (okEl) okEl.textContent = 'Copied! Now open WhatsApp and paste it in the chat.'; }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(summaryText).then(done, function () {
          if (okEl) okEl.textContent = 'Copy did not work on this browser - please type the order number in WhatsApp instead.';
        });
      } else if (okEl) {
        okEl.textContent = 'Copy is not supported on this browser - please type the order number in WhatsApp instead.';
      }
    };
  }

  // ---- Place order ----
  document.getElementById('checkoutForm').addEventListener('submit', function (e) {
    e.preventDefault();
    itemsForSummary = cartItems().map(function (it) {
      var pr = products[it.id] || {};
      return { name: pr.name || ('Product #' + it.id), price: pr.price || 0, quantity: it.quantity };
    });
    var errEl = document.getElementById('checkoutError');
    var btn = document.getElementById('placeOrderBtn');
    errEl.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = 'Placing order...';
    var selected = document.querySelector('input[name="payment_method"]:checked');
    fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: document.getElementById('coName').value,
        phone: document.getElementById('coPhone').value,
        email: (document.getElementById('coEmail')||{}).value || '',
        city: document.getElementById('coCity').value,
        address: document.getElementById('coAddress').value,
        notes: document.getElementById('coNotes').value,
        payment_method: selected ? selected.value : '',
        coupon: document.getElementById('coCoupon').value,
        items: cartItems(),
      }),
    })
      .then(function (res) { return res.json(); })
      .then(function (data) {
        btn.disabled = false;
        btn.textContent = 'Place Order';
        if (data.error) {
          errEl.textContent = data.error;
          errEl.classList.remove('hidden');
          return;
        }
        // Keep a copy of the order for the WhatsApp summary (cart is cleared below).
        var orderSummary = buildOrderSummary(data, itemsForSummary);
        window.SDP.saveCart({});
        document.getElementById('cartSection').classList.add('hidden');
        document.getElementById('confirmNumber').textContent = data.order_number;
        document.getElementById('confirmTotal').textContent = formatRs(data.total);
        document.getElementById('confirmPay').textContent = data.payment_method === 'COD'
          ? 'Cash on Delivery'
          : data.payment_method;
        var noteEl = document.getElementById('confirmPayNote');
        if (data.payment_method === 'JazzCash' && publicSettings) {
          noteEl.textContent = publicSettings.jazzcash_instructions;
        } else if (data.payment_method === 'Easypaisa' && publicSettings) {
          noteEl.textContent = publicSettings.easypaisa_instructions;
        } else {
          noteEl.textContent = 'Pay in cash when your order arrives.';
        }
        document.getElementById('confirmationSection').classList.remove('hidden');
        wireCopyOrder(orderSummary);
        trackEvent('purchase', {
          transaction_id: data.order_number,
          value: Number(data.total) || 0,
          currency: 'PKR',
          items: itemsForSummary.map(function (it) {
            return { item_name: it.name, price: Number(it.price) || 0, quantity: it.quantity };
          }),
        });
        window.scrollTo(0, 0);
      })
      .catch(function () {
        btn.disabled = false;
        btn.textContent = 'Place Order';
        errEl.textContent = 'Could not place the order. Please check your connection and try again.';
        errEl.classList.remove('hidden');
      });
  });

  loadCartProducts();
  refreshPayNote();
})();
