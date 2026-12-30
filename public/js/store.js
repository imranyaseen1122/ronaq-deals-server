// Ronaq Deals - storefront logic (product grid, cart, tracking, contact).
(function () {
  'use strict';

  var CART_KEY = 'sdp_cart';
  var productsById = {};
  var activeCategory = '';
  var searchTerm = '';

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatRs(amount) {
    return 'Rs ' + Number(amount || 0).toLocaleString('en-PK');
  }

  // Google Analytics: measure what customers actually do. Until now the
  // stores only counted page views — WhatsApp taps and orders were
  // invisible in Analytics. Guarded so the store still works if Analytics
  // is blocked. Never sends names, phone numbers or addresses.
  // The admin page shows how many people came and how many tapped
  // WhatsApp, so each visit (once per browser session) and each tap is
  // also counted on the server. Best-effort only: a failed count never
  // breaks the store. No names, phone numbers or addresses are sent.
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

  // One visit per browser session, for the admin page.
  try {
    if (!sessionStorage.getItem('ronaqVisitCounted')) {
      sessionStorage.setItem('ronaqVisitCounted', '1');
      countOnServer('/api/visit', {});
    }
  } catch (err) { /* ignore */ }

  // Every WhatsApp tap on the storefront (product card, details modal,
  // hero, floating button, footer, assistant panel) counts as one
  // customer action, with the product name when it is on a card.
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href^="https://wa.me/"]') : null;
    if (!a) return;
    var name = 'store';
    var panel = a.closest('.ra-panel');
    var card = a.closest('.card');
    var modal = a.closest('.modal');
    if (panel) name = 'assistant';
    else if (card && card.querySelector('.card-name')) name = card.querySelector('.card-name').textContent.trim();
    else if (modal && modal.querySelector('h2, h3')) name = modal.querySelector('h2, h3').textContent.trim();
    else if (a.textContent) name = a.textContent.replace(/[^\p{L}\p{N} ]/gu, '').trim() || 'store';
    trackEvent('whatsapp_click', { item_name: name });
  });

  // ---- Cart (stored on the customer's own phone until checkout) ----
  function getCart() {
    try {
      var raw = JSON.parse(localStorage.getItem(CART_KEY) || '{}');
      if (raw && typeof raw === 'object') return raw;
    } catch (err) { /* ignore */ }
    return {};
  }

  function saveCart(cart) {
    localStorage.setItem(CART_KEY, JSON.stringify(cart));
    updateCartBadge();
  }

  function cartCount() {
    var cart = getCart();
    var total = 0;
    Object.keys(cart).forEach(function (id) { total += cart[id]; });
    return total;
  }

  function updateCartBadge() {
    var el = document.getElementById('cartCount');
    if (el) el.textContent = String(cartCount());
  }

  function addToCart(id, qty) {
    var product = productsById[id];
    if (!product) return;
    var cart = getCart();
    var current = cart[id] || 0;
    var next = current + (qty || 1);
    if (next > product.stock) {
      alert('Only ' + product.stock + ' left in stock for this product.');
      return;
    }
    cart[id] = next;
    saveCart(cart);
    alert('Added to cart: ' + product.name);
  }

  // Expose cart helpers for the checkout page.
  window.SDP = {
    getCart: getCart,
    saveCart: saveCart,
    updateCartBadge: updateCartBadge,
    formatRs: formatRs,
    escapeHtml: escapeHtml,
    productsById: productsById,
  };

  // ---- Product grid ----
  var grid = document.getElementById('productGrid');
  if (grid) {
    loadProducts();
    loadFlashSale();
    loadRackAndCategories();
  }

  function loadProducts() {
    var params = new URLSearchParams();
    if (activeCategory) params.set('category', activeCategory);
    if (searchTerm) params.set('q', searchTerm);
    fetch('/api/products?' + params.toString())
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data.error) throw new Error(data.error);
        renderChips(data.categories || []);
        renderGrid(data.products || []);
      })
      .catch(function (err) {
        document.getElementById('loadingState').textContent =
          'Could not load products: ' + err.message + ' The store setup may not be finished yet.';
      });
  }

  function renderChips(categories) {
    var wrap = document.getElementById('categoryChips');
    if (!wrap || wrap.dataset.built) return;
    wrap.dataset.built = '1';
    var all = document.createElement('button');
    all.className = 'chip' + (activeCategory === '' ? ' active' : '');
    all.textContent = 'All Products';
    all.addEventListener('click', function () { activeCategory = ''; loadProducts(); refreshChips(); });
    wrap.appendChild(all);
    categories.forEach(function (cat) {
      var chip = document.createElement('button');
      chip.className = 'chip';
      chip.textContent = cat;
      chip.dataset.cat = cat;
      chip.addEventListener('click', function () { activeCategory = cat; loadProducts(); refreshChips(); });
      wrap.appendChild(chip);
    });
  }

  function refreshChips() {
    var wrap = document.getElementById('categoryChips');
    if (!wrap) return;
    Array.prototype.forEach.call(wrap.children, function (chip) {
      var cat = chip.dataset.cat || '';
      chip.classList.toggle('active', cat === activeCategory);
    });
  }

  var TAG_LABELS = { best: 'BEST SELLER', deal: 'HOT DEAL', featured: 'FEATURED', new: 'NEW', special: 'SPECIAL OFFER' };

  function tagBadge(product) {
    if (!product.tag || !TAG_LABELS[product.tag]) return '';
    return '<div class="tag-badge">' + TAG_LABELS[product.tag] + '</div>';
  }

  function savePercent(product) {
    if (!product.old_price || product.old_price <= product.price) return 0;
    return Math.round((1 - product.price / product.old_price) * 100);
  }

  function priceHtml(product) {
    var html = formatRs(product.price);
    if (product.old_price && product.old_price > product.price) {
      html += '<span class="card-old">' + formatRs(product.old_price) + '</span>';
      var pct = savePercent(product);
      if (pct > 0) html += '<span class="save-badge">SAVE ' + pct + '%</span>';
    }
    return html;
  }

  // Plain WhatsApp link only - no prefilled text. Shown only when the admin
  // left the product's WhatsApp button ON (whatsapp_enabled, default Yes).
  function waButtonHtml(product, label) {
    if (product.whatsapp_enabled === false) return '';
    return '<a class="btn btn-wa btn-small" href="https://wa.me/923372856143" target="_blank" rel="noopener">' +
      (label || '💬 WhatsApp') + '</a>';
  }

  function stockLabel(product) {
    if (product.stock <= 0) return '<div class="card-stock out">Out of stock</div>';
    if (product.stock <= 2) return '<div class="card-stock low">Only ' + product.stock + ' left!</div>';
    return '<div class="card-stock">In stock: ' + product.stock + '</div>';
  }

  function renderGrid(products) {
    document.getElementById('loadingState').classList.add('hidden');
    var countEl = document.getElementById('shopCount');
    if (countEl) countEl.textContent = products.length + ' products — price shown on every card';
    var empty = document.getElementById('emptyState');
    grid.innerHTML = '';
    products.forEach(function (p) { productsById[p.id] = p; });
    if (products.length === 0) {
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');
    products.forEach(function (p, i) {
      grid.appendChild(buildCard(p, i));
    });
    bindCardButtons(grid);
  }


  function videoHtml(video, image, cls) {
    var v = String(video || '').trim(); if (!v) return '';
    var m = v.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{6,})/);
    if (m) return '<div class="' + cls + '" style="aspect-ratio:16/9;background:#000"><iframe src="https://www.youtube.com/embed/' + m[1] + '?autoplay=1&mute=1&loop=1&playlist=' + m[1] + '" style="width:100%;height:100%;border:0" allow="autoplay; encrypted-media" allowfullscreen loading="lazy"></iframe></div>';
    if (/^data:video\//.test(v) || /\.(mp4|webm|mov)(\?|$)/i.test(v))
      return '<video class="' + cls + '" src="' + escapeHtml(v) + '" ' + (image ? 'poster="' + escapeHtml(image) + '" ' : '') + 'muted loop playsinline preload="metadata" onmouseover="this.play()" onmouseout="this.pause()" onclick="this.paused?this.play():this.pause()" style="width:100%;aspect-ratio:16/9;object-fit:cover;background:#000;display:block"></video>';
    return '<div style="padding:8px"><a class="btn btn-ghost btn-small" href="' + escapeHtml(v) + '" target="_blank" rel="noopener">▶ Watch video</a></div>';
  }
  // One card builder for the main grid and the Flash Sale row, so both
  // show the same photo, price, struck-through old price and SAVE % badge.
  function buildCard(p, i) {
    var card = document.createElement('div');
    card.className = 'card';
    // First screen photos load at once (eager); the rest load on scroll (lazy)
    // so the store opens fast instead of downloading all 76 photos up front.
    var loading = i < 6 ? 'eager' : 'lazy';
    var imgHtml = p.video
      ? '<div class="card-img-wrap">' + tagBadge(p) + videoHtml(p.video, p.image, 'card-img') + '</div>'
      : p.image
      ? '<div class="card-img-wrap">' + tagBadge(p) + '<img class="card-img" src="' + escapeHtml(p.image) + '" alt="' + escapeHtml(p.name) + '" loading="' + loading + '"></div>'
      : '<div class="card-img-wrap">' + tagBadge(p) + '<div class="card-img-empty">📦<br>Photo coming soon</div></div>';
    var waHtml = waButtonHtml(p, '💬 WhatsApp');
    card.innerHTML =
      imgHtml +
      '<div class="card-body">' +
        '<div class="card-cat">' + escapeHtml(p.category) + '</div>' +
        '<div class="card-name">' + escapeHtml(p.name) + '</div>' +
        '<div class="card-price">' + priceHtml(p) + '</div>' +
        stockLabel(p) +
        '<div class="card-actions">' +
          '<button class="btn btn-gold btn-small" data-add="' + p.id + '"' + (p.stock <= 0 ? ' disabled' : '') + '>Add to Cart</button>' +
          '<button class="btn btn-ghost btn-small" data-view="' + p.id + '">Details</button>' +
          '<button class="btn btn-red btn-small" data-order="' + p.id + '"' + (p.stock <= 0 ? ' disabled' : '') + '>📝 Order</button>' +
        '</div>' +
        (waHtml ? '<div class="card-wa">' + waHtml + '</div>' : '') +
      '</div>';
    return card;
  }

  function bindCardButtons(container) {
    container.querySelectorAll('[data-add]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = parseInt(btn.dataset.add, 10);
        var p = productsById[id];
        addToCart(id, 1);
        if (p) trackEvent('add_to_cart', {
          items: [{ item_id: String(p.id), item_name: p.name, price: Number(p.price) || 0, quantity: 1 }],
          value: Number(p.price) || 0,
          currency: 'PKR',
        });
      });
    });
    container.querySelectorAll('[data-view]').forEach(function (btn) {
      btn.addEventListener('click', function () { openProductModal(parseInt(btn.dataset.view, 10)); });
    });
    container.querySelectorAll('[data-order]').forEach(function (btn) {
      btn.addEventListener('click', function () { openOrder(parseInt(btn.dataset.order, 10)); });
    });
    container.querySelectorAll('.card-img, .card-name').forEach(function (el) {
      el.addEventListener('click', function () {
        var card = el.closest('.card');
        var viewBtn = card && card.querySelector('[data-view]');
        if (viewBtn) openProductModal(parseInt(viewBtn.dataset.view, 10));
      });
    });
  }

  // Flash Sale (the Daraz pattern): the most-discounted products, taken
  // from the real catalogue — only products with a struck-through old price
  // and stock qualify, sorted by biggest saving first. Fetched once from
  // the full catalogue so searching/filtering never shrinks the row.
  function loadFlashSale() {
    var section = document.getElementById('flashSale');
    var flashGrid = document.getElementById('flashGrid');
    if (!section || !flashGrid) return;
    fetch('/api/products')
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data.error) throw new Error(data.error);
        renderFlashSale(data.products || []);
      })
      .catch(function () { section.classList.add('hidden'); });
  }

  function renderFlashSale(products) {
    var section = document.getElementById('flashSale');
    var flashGrid = document.getElementById('flashGrid');
    if (!section || !flashGrid) return;
    var discounted = products.filter(function (p) {
      return p.old_price && p.old_price > p.price && p.stock > 0;
    }).sort(function (a, b) { return savePercent(b) - savePercent(a); }).slice(0, 8);
    flashGrid.innerHTML = '';
    if (discounted.length === 0) { section.classList.add('hidden'); return; }
    discounted.forEach(function (p, i) {
      productsById[p.id] = p;
      flashGrid.appendChild(buildCard(p, i));
    });
    bindCardButtons(flashGrid);
    section.classList.remove('hidden');
  }


  // ---- 3D rack + category cards (reference-inspired presentation) ----
  // Real catalogue data only: rack picks are tagged/discounted in-stock
  // products; category cards use the store's real categories and counts.
  var CAT_ICONS = {
    'Electronics': '🎧', 'Fashion': '👗', 'Home & Kitchen': '🏠',
    'Beauty & Personal Care': '💄', 'Mobile Accessories': '📱',
    'Sports & Fitness': '🏋️', 'Toys & Gifts': '🧸', 'Other Products': '🛍️'
  };

  function loadRackAndCategories() {
    if (!document.getElementById('rackSec')) return;
    fetch('/api/products')
      .then(function (res) { return res.json(); })
      .then(function (data) {
        if (data.error) return;
        var products = data.products || [];
        products.forEach(function (p) { productsById[p.id] = p; });
        renderRack(products);
        renderCategoryCards(products, data.categories || []);
      })
      .catch(function () { /* rack stays hidden; shop grid still works */ });
  }

  function renderRack(products) {
    var sec = document.getElementById('rackSec');
    var row = document.getElementById('rackRow');
    if (!sec || !row) return;
    var picks = products
      .filter(function (p) { return p.stock > 0 && p.image; })
      .sort(function (a, b) {
        var sa = (a.tag ? 2 : 0) + (savePercent(a) > 0 ? 1 : 0);
        var sb = (b.tag ? 2 : 0) + (savePercent(b) > 0 ? 1 : 0);
        return sb - sa;
      })
      .slice(0, 6);
    if (!picks.length) return;
    row.innerHTML = picks.map(function (p, i) {
      return '<button type="button" class="rack-item" style="--sway:' + ((i % 3) * 0.7) + 's"' +
        ' data-rack-view="' + p.id + '" aria-label="' + escapeHtml(p.name) + '">' +
        '<span class="rack-hook" aria-hidden="true"></span>' +
        '<span class="rack-card">' +
          '<img class="rack-media" src="' + escapeHtml(p.image) + '" alt="' + escapeHtml(p.name) + '" loading="lazy">' +
          '<span class="rack-cat">' + escapeHtml(p.category) + '</span>' +
          '<span class="rack-name">' + escapeHtml(p.name) + '</span>' +
          '<span class="rack-price">' + priceHtml(p) + '</span>' +
          '<span class="rack-stock">' + (p.stock <= 2 ? 'Only ' + p.stock + ' left!' : 'In stock: ' + p.stock) + '</span>' +
          '<span class="rack-cta">View product →</span>' +
        '</span></button>';
    }).join('');
    row.querySelectorAll('[data-rack-view]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        openProductModal(parseInt(btn.dataset.rackView, 10));
      });
    });
    sec.classList.remove('hidden');
  }

  function renderCategoryCards(products, categories) {
    var sec = document.getElementById('catSec');
    var row = document.getElementById('catRow');
    if (!sec || !row || !categories.length) return;
    var counts = {};
    products.forEach(function (p) { counts[p.category] = (counts[p.category] || 0) + 1; });
    row.innerHTML = categories.map(function (cat) {
      var first = null;
      for (var i = 0; i < products.length; i++) {
        if (products[i].category === cat && products[i].image) { first = products[i]; break; }
      }
      return '<button type="button" class="cat-card" data-cat-card="' + escapeHtml(cat) + '">' +
        (first
          ? '<img class="cat-media" src="' + escapeHtml(first.image) + '" alt="" loading="lazy">'
          : '<span class="cat-icon">' + (CAT_ICONS[cat] || '🛍️') + '</span>') +
        '<span class="cat-name">' + escapeHtml(cat) + '</span>' +
        '<span class="cat-count">' + (counts[cat] || 0) + ' products</span>' +
        '<span class="rack-cta">Shop now →</span>' +
        '</button>';
    }).join('');
    row.querySelectorAll('[data-cat-card]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        activeCategory = btn.dataset.catCard;
        loadProducts();
        refreshChips();
        var shop = document.getElementById('shop');
        if (shop) shop.scrollIntoView({ behavior: 'smooth' });
      });
    });
    sec.classList.remove('hidden');
  }

  // Pointer tilt for 3D cards (mouse/pen only — touch scrolling untouched).
  if (window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
    document.addEventListener('pointermove', function (e) {
      var el = e.target && e.target.closest
        ? e.target.closest('.rack-card,.cat-card,.card,.svc-card,.offer') : null;
      if (!el) return;
      var r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      var px = (e.clientX - r.left) / r.width - 0.5;
      var py = (e.clientY - r.top) / r.height - 0.5;
      el.style.setProperty('--ry', (px * 10).toFixed(2) + 'deg');
      el.style.setProperty('--rx', (-py * 8).toFixed(2) + 'deg');
    });
    document.addEventListener('pointerout', function (e) {
      var el = e.target && e.target.closest
        ? e.target.closest('.rack-card,.cat-card,.card,.svc-card,.offer') : null;
      if (el && !el.contains(e.relatedTarget)) {
        el.style.setProperty('--rx', '0deg');
        el.style.setProperty('--ry', '0deg');
      }
    });
  }

  // ---- Quick order (same one-tap flow as the Digital store) ----
  // "📝 Order" on a product card opens this drawer; the order is saved by
  // POST /api/orders and appears in the admin Orders tab, just like a
  // cart checkout order. No WhatsApp step is needed for the order itself.
  var orderDrawer = document.getElementById('orderDrawer');
  var orderForm = document.getElementById('orderForm');
  var orderProductId = null;

  function openOrder(id) {
    var p = productsById[id];
    if (!p || !orderDrawer || !orderForm) return;
    orderProductId = id;
    document.getElementById('orderProductName').textContent = p.name;
    document.getElementById('orderProductPrice').textContent =
      formatRs(p.price) + (p.old_price && p.old_price > p.price ? '  (was ' + formatRs(p.old_price) + ')' : '') +
      ' • In stock: ' + p.stock;
    var qtyInput = document.getElementById('orderQty');
    qtyInput.max = p.stock;
    qtyInput.value = 1;
    var okEl = document.getElementById('orderOk');
    var errEl = document.getElementById('orderError');
    okEl.classList.add('hidden');
    okEl.textContent = '';
    errEl.classList.add('hidden');
    errEl.textContent = '';
    orderForm.classList.remove('hidden');
    orderDrawer.classList.add('open');
  }
  function closeOrder() { if (orderDrawer) orderDrawer.classList.remove('open'); }

  var orderClose = document.getElementById('orderClose');
  if (orderClose) orderClose.addEventListener('click', closeOrder);
  if (orderDrawer) {
    orderDrawer.addEventListener('click', function (e) { if (e.target === orderDrawer) closeOrder(); });
  }

  if (orderForm) orderForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var errEl = document.getElementById('orderError');
    var okEl = document.getElementById('orderOk');
    errEl.classList.add('hidden');
    errEl.textContent = '';
    okEl.classList.add('hidden');
    okEl.textContent = '';
    var pay = document.querySelector('input[name="orderPay"]:checked');
    var qty = parseInt(document.getElementById('orderQty').value, 10) || 1;
    var payload = {
      name: document.getElementById('orderName').value.trim(),
      phone: document.getElementById('orderPhone').value.trim(),
      email: (document.getElementById('orderEmail')||{}).value ? document.getElementById('orderEmail').value.trim() : '',
      city: document.getElementById('orderCity').value.trim(),
      address: document.getElementById('orderAddress').value.trim(),
      notes: document.getElementById('orderNotes').value.trim(),
      payment_method: pay ? pay.value : '',
      coupon: (document.getElementById('orderCoupon')||{}).value ? document.getElementById('orderCoupon').value.trim() : '',
      items: [{ id: orderProductId, quantity: qty }],
    };
    fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error(data.error || 'Request failed.');
          return data;
        });
      })
      .then(function (data) {
        orderForm.classList.add('hidden');
        okEl.innerHTML = 'Order received! <strong>' + escapeHtml(data.order_number) + '</strong>' +
          '<br>Total: ' + escapeHtml(formatRs(data.total)) + ' • Payment: ' + escapeHtml(data.payment_method) +
          '<br>The store will confirm your order on WhatsApp. Save your order number to track it.';
        okEl.classList.remove('hidden');
        trackEvent('purchase', {
          transaction_id: data.order_number,
          value: Number(data.total) || 0,
          currency: 'PKR',
        });
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      });
  });

  var searchBox = document.getElementById('searchBox');
  if (searchBox) {
    var timer = null;
    searchBox.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(function () {
        searchTerm = searchBox.value.trim();
        loadProducts();
      }, 300);
    });
  }

  // ---- Product details modal + reviews ----
  var modal = document.getElementById('productModal');
  var modalContent = document.getElementById('modalContent');
  var modalClose = document.getElementById('modalClose');

  function closeModal() {
    if (modal) modal.classList.remove('open');
  }
  if (modalClose) modalClose.addEventListener('click', closeModal);
  if (modal) {
    modal.addEventListener('click', function (e) { if (e.target === modal) closeModal(); });
  }
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });

  function openProductModal(id) {
    var p = productsById[id];
    if (!p) return;
    var imgHtml = (p.video ? videoHtml(p.video, p.image, 'modal-video') : '') + (p.image
      ? '<img src="' + escapeHtml(p.image) + '" alt="' + escapeHtml(p.name) + '">'
      : '<div class="card-img-empty">📦<br>Photo coming soon</div>');
    modalContent.innerHTML =
      '<div class="detail-grid">' +
        '<div class="detail-media">' + imgHtml + '</div>' +
        '<div class="detail-info">' +
          '<div class="card-cat">' + escapeHtml(p.category) + '</div>' +
          '<h3>' + escapeHtml(p.name) + '</h3>' +
          '<p class="detail-price">' + priceHtml(p) + '</p>' +
          stockLabel(p) +
          '<p>' + escapeHtml(p.description || '') + '</p>' +
          '<div class="detail-actions">' +
            '<button class="btn btn-gold" id="modalAdd"' + (p.stock <= 0 ? ' disabled' : '') + '>Add to Cart</button>' +
            '<button class="btn btn-red" id="modalOrder"' + (p.stock <= 0 ? ' disabled' : '') + '>📝 Order Now</button>' +
            waButtonHtml(p, '💬 Order on WhatsApp') +
          '</div>' +
        '</div>' +
      '</div>' +
      '<h3 style="margin-top:20px">Customer Reviews</h3>' +
      '<div id="reviewList">Loading reviews...</div>' +
      '<h3 style="margin-top:18px">Write a Review</h3>' +
      '<form id="reviewForm">' +
        '<label for="rvName">Your name</label><input id="rvName" required>' +
        '<label for="rvRating">Rating</label>' +
        '<select id="rvRating"><option value="5">⭐⭐⭐⭐⭐ (5)</option><option value="4">⭐⭐⭐⭐ (4)</option><option value="3">⭐⭐⭐ (3)</option><option value="2">⭐⭐ (2)</option><option value="1">⭐ (1)</option></select>' +
        '<label for="rvComment">Review</label><textarea id="rvComment" required></textarea>' +
        '<div style="margin-top:12px"><button class="btn btn-red btn-small" type="submit">Submit Review</button></div>' +
        '<div class="form-error hidden" id="rvError"></div>' +
        '<div class="form-ok hidden" id="rvOk"></div>' +
      '</form>';
    modal.classList.add('open');

    document.getElementById('modalAdd').addEventListener('click', function () {
      addToCart(p.id, 1);
    });
    document.getElementById('modalOrder').addEventListener('click', function () {
      closeModal();
      openOrder(p.id);
    });

    fetch('/api/products/' + p.id + '/reviews')
      .then(function (res) { return res.json(); })
      .then(function (data) {
        var list = document.getElementById('reviewList');
        if (!list) return;
        if (!data.reviews || data.reviews.length === 0) {
          list.innerHTML = '<p style="color:var(--muted)">No reviews yet — reviews appear here after real orders.</p>';
          return;
        }
        list.innerHTML = data.reviews.map(function (r) {
          return '<div style="border-top:1px solid var(--line);padding:8px 0">' +
            '<strong>' + escapeHtml(r.name) + '</strong> ' + '⭐'.repeat(r.rating) +
            '<div>' + escapeHtml(r.comment) + '</div>' + (r.video ? videoHtml(r.video, '', 'review-video') : '') + '</div>';
        }).join('');
      })
      .catch(function () {
        var list = document.getElementById('reviewList');
        if (list) list.textContent = 'Could not load reviews.';
      });

    document.getElementById('reviewForm').addEventListener('submit', function (e) {
      e.preventDefault();
      var errEl = document.getElementById('rvError');
      var okEl = document.getElementById('rvOk');
      errEl.classList.add('hidden');
      okEl.classList.add('hidden');
      fetch('/api/products/' + p.id + '/reviews', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: document.getElementById('rvName').value,
          rating: document.getElementById('rvRating').value,
          comment: document.getElementById('rvComment').value,
        }),
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data.error) { errEl.textContent = data.error; errEl.classList.remove('hidden'); return; }
          okEl.textContent = data.message || 'Review submitted.';
          okEl.classList.remove('hidden');
          e.target.reset();
        })
        .catch(function () {
          errEl.textContent = 'Could not submit the review. Please try again.';
          errEl.classList.remove('hidden');
        });
    });
  }

  // ---- Order tracking ----
  var trackForm = document.getElementById('trackForm');
  if (trackForm) {
    trackForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var errEl = document.getElementById('trackError');
      var resultEl = document.getElementById('trackResult');
      errEl.classList.add('hidden');
      resultEl.classList.add('hidden');
      var number = document.getElementById('trackNumber').value.trim();
      var phone = document.getElementById('trackPhone').value.trim();
      fetch('/api/orders/track?number=' + encodeURIComponent(number) + '&phone=' + encodeURIComponent(phone))
        .then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
        .then(function (wrapped) {
          if (wrapped.data.error) {
            errEl.textContent = wrapped.data.error;
            errEl.classList.remove('hidden');
            return;
          }
          var o = wrapped.data.order;
          var itemsHtml = (o.items || []).map(function (it) {
            return '<tr><td>' + escapeHtml(it.name) + '</td><td>' + it.quantity + '</td><td>' + formatRs(it.price * it.quantity) + '</td></tr>';
          }).join('');
          resultEl.innerHTML =
            '<p><strong>Order:</strong> ' + escapeHtml(o.order_number) + ' &nbsp; <span class="badge ' + escapeHtml(o.status) + '">' + escapeHtml(o.status) + '</span></p>' +
            '<p><strong>Payment:</strong> ' + escapeHtml(o.payment_method) + ' (' + escapeHtml(o.payment_status) + ') &nbsp;•&nbsp; <strong>City:</strong> ' + escapeHtml(o.city) + '</p>' +
            '<div class="table-wrap"><table><thead><tr><th>Item</th><th>Qty</th><th>Total</th></tr></thead><tbody>' + itemsHtml + '</tbody></table></div>' +
            '<p><strong>Items:</strong> ' + formatRs(o.items_total) + ' &nbsp;•&nbsp; <strong>Delivery:</strong> ' + formatRs(o.delivery_fee) +
            ' &nbsp;•&nbsp; <strong>Discount:</strong> ' + formatRs(o.discount) + ' &nbsp;•&nbsp; <strong>Total: ' + formatRs(o.total) + '</strong></p>';
          resultEl.classList.remove('hidden');
        })
        .catch(function () {
          errEl.textContent = 'Could not track the order. Please try again.';
          errEl.classList.remove('hidden');
        });
    });
  }

  // ---- Contact form ----
  var contactForm = document.getElementById('contactForm');
  if (contactForm) {
    contactForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var errEl = document.getElementById('contactError');
      var okEl = document.getElementById('contactOk');
      errEl.classList.add('hidden');
      okEl.classList.add('hidden');
      fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: document.getElementById('contactName').value,
          phone: document.getElementById('contactPhone').value,
          message: document.getElementById('contactMessage').value,
        }),
      })
        .then(function (res) { return res.json(); })
        .then(function (data) {
          if (data.error) { errEl.textContent = data.error; errEl.classList.remove('hidden'); return; }
          okEl.textContent = data.message || 'Message sent.';
          okEl.classList.remove('hidden');
          e.target.reset();
        })
        .catch(function () {
          errEl.textContent = 'Could not send the message. Please try again.';
          errEl.classList.remove('hidden');
        });
    });
  }

  updateCartBadge();
})();
