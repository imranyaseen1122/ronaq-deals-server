// Ronaq Deals - admin panel logic.
// The admin email address is never displayed anywhere in this panel.
(function () {
  'use strict';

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

  function formatDate(value) {
    if (!value) return '';
    return new Date(value).toLocaleString('en-PK', { dateStyle: 'medium', timeStyle: 'short' });
  }

  function show(id) { document.getElementById(id).classList.remove('hidden'); }
  function hide(id) { document.getElementById(id).classList.add('hidden'); }

  function api(path, options) {
    return fetch(path, options).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || 'Request failed.');
        return data;
      });
    });
  }

  // ---- Initial state ----
  api('/api/admin/status')
    .then(function (status) {
      if (status.logged_in) {
        if (!status.totp_enabled) return startTotpSetup();
        return showDashboard();
      }
      if (!status.has_admin) show('setupCard');
      else show('loginCard');
    })
    .catch(function (err) {
      var fatal = document.getElementById('fatalError');
      fatal.textContent = 'Could not reach the server: ' + err.message + ' Is the database set up? See README.md.';
      fatal.classList.remove('hidden');
    });

  // ---- Setup ----
  document.getElementById('setupForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var errEl = document.getElementById('setupError');
    errEl.classList.add('hidden');
    api('/api/admin/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('setupUser').value,
        password: document.getElementById('setupPass').value,
      }),
    })
      .then(function () {
        hide('setupCard');
        startTotpSetup();
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      });
  });

  // ---- Login ----
  document.getElementById('loginForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var errEl = document.getElementById('loginError');
    errEl.classList.add('hidden');
    api('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('loginUser').value,
        password: document.getElementById('loginPass').value,
      }),
    })
      .then(function (data) {
        hide('loginCard');
        if (data.need_totp) { show('totpCard'); return; }
        if (data.totp_setup_required) { startTotpSetup(); return; }
        showDashboard();
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      });
  });

  // ---- TOTP code (login step 2) ----
  document.getElementById('totpForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var errEl = document.getElementById('totpError');
    errEl.classList.add('hidden');
    api('/api/admin/totp-verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: document.getElementById('totpCode').value }),
    })
      .then(function () {
        hide('totpCard');
        showDashboard();
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      });
  });

  // ---- TOTP setup (first login) ----
  function startTotpSetup() {
    api('/api/admin/totp-setup')
      .then(function (data) {
        document.getElementById('totpQr').src = data.qr;
        document.getElementById('totpKey').textContent = data.manual_key;
        show('totpSetupCard');
      })
      .catch(function (err) {
        var fatal = document.getElementById('fatalError');
        fatal.textContent = 'Could not start 2FA setup: ' + err.message;
        fatal.classList.remove('hidden');
      });
  }

  document.getElementById('totpSkipBtn').addEventListener('click', function () {
    hide('totpSetupCard');
    showDashboard();
  });

  document.getElementById('totpEnableForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var errEl = document.getElementById('totpSetupError');
    errEl.classList.add('hidden');
    api('/api/admin/totp-enable', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: document.getElementById('totpEnableCode').value }),
    })
      .then(function () {
        hide('totpSetupCard');
        showDashboard();
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      });
  });

  // ---- Logout ----
  document.getElementById('logoutLink').addEventListener('click', function (e) {
    e.preventDefault();
    fetch('/api/admin/logout', { method: 'POST' }).then(function () {
      window.location.reload();
    });
  });

  // ---- Dashboard ----
  var categories = [];
  var loadedTabs = {};

  function showDashboard() {
    show('dashboard');
    show('logoutLink');
    loadOrders();
    loadStats();
    startAutoRefresh();
    loadedTabs.orders = true;
  }

  document.getElementById('refreshData').addEventListener('click', function () {
    loadStats();
    loadOrders();
  });

  document.querySelectorAll('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      document.querySelectorAll('.tab').forEach(function (t) { t.classList.remove('active'); });
      tab.classList.add('active');
      ['orders', 'products', 'settings', 'coupons', 'reviews', 'messages', 'users'].forEach(function (name) {
        document.getElementById('tab-' + name).classList.toggle('hidden', name !== tab.dataset.tab);
      });
      var name = tab.dataset.tab;
      if (loadedTabs[name]) return;
      loadedTabs[name] = true;
      if (name === 'products') loadProducts();
      if (name === 'settings') loadSettings();
      if (name === 'coupons') loadCoupons();
      if (name === 'reviews') loadReviews();
      if (name === 'messages') loadMessages();
    });
  });

  // ---- Stats: how many people came, how many tapped WhatsApp ----
  function loadStats() {
    api('/api/admin/stats')
      .then(function (data) {
        document.getElementById('statVisitors').textContent = String(data.visitors || 0);
        document.getElementById('statWhatsapp').textContent = String(data.whatsapp_clicks || 0);
      })
      .catch(function () { /* stats are best-effort */ });
  }

  // Keep ALL the data fresh while the admin page stays open: every
  // 30 seconds re-fetch the numbers and, when the Orders tab is showing,
  // the orders list too. The orders refresh is skipped while he is
  // editing a row (a dropdown focused), so an unsaved change is never
  // wiped. Silent: a failed background refresh never pops an alert.
  // Guarded so repeated logins never stack timers.
  var statsTimer = null;
  function startAutoRefresh() {
    if (statsTimer) return;
    statsTimer = setInterval(function () {
      loadStats();
      var tab = document.getElementById('tab-orders');
      var ae = document.activeElement;
      if (tab && !tab.classList.contains('hidden') && !(ae && tab.contains(ae))) loadOrders(true);
    }, 30000);
  }

  // ---- Orders ----
  function loadOrders(silent) {
    var status = document.getElementById('orderFilter').value;
    var url = '/api/admin/orders' + (status ? '?status=' + encodeURIComponent(status) : '');
    api(url)
      .then(function (data) {
        var body = document.getElementById('ordersBody');
        body.innerHTML = '';
        document.getElementById('ordersEmpty').classList.toggle('hidden', data.orders.length > 0);
        data.orders.forEach(function (o) {
          var itemsHtml = (o.items || []).map(function (it) {
            return escapeHtml(it.name) + ' × ' + it.quantity;
          }).join('<br>');
          var tr = document.createElement('tr');
          tr.innerHTML =
            '<td><strong>' + escapeHtml(o.order_number) + '</strong><br><small>' + formatDate(o.created_at) + '</small></td>' +
            '<td>' + escapeHtml(o.customer_name) + '<br>' + escapeHtml(o.phone) + '<br><small>' + escapeHtml(o.city) + ' — ' + escapeHtml(o.address) + '</small>' +
              (o.notes ? '<br><small>Note: ' + escapeHtml(o.notes) + '</small>' : '') + '</td>' +
            '<td>' + itemsHtml + '</td>' +
            '<td>' + formatRs(o.total) + '<br><small>Items ' + formatRs(o.items_total) + ' + Delivery ' + formatRs(o.delivery_fee) +
              (o.discount ? ' − Disc ' + formatRs(o.discount) : '') + '</small></td>' +
            '<td>' + escapeHtml(o.payment_method) + '<br>' +
              '<select class="inline" data-pay="' + o.id + '">' +
                ['Unpaid', 'Paid', 'Refunded'].map(function (s) {
                  return '<option' + (s === o.payment_status ? ' selected' : '') + '>' + s + '</option>';
                }).join('') +
              '</select></td>' +
            '<td><span class="badge ' + escapeHtml(o.status) + '">' + escapeHtml(o.status) + '</span><br>' +
              '<select class="inline" data-status="' + o.id + '" style="margin-top:6px">' +
                ['Pending', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled'].map(function (s) {
                  return '<option' + (s === o.status ? ' selected' : '') + '>' + s + '</option>';
                }).join('') +
              '</select></td>' +
            '<td><button class="btn btn-ghost btn-small" data-save-order="' + o.id + '">Save</button> <button class="btn btn-ghost btn-small" data-del-order="' + o.id + '" data-num="' + escapeHtml(o.order_number) + '">Delete</button></td>';
          body.appendChild(tr);
        });
        body.querySelectorAll('[data-save-order]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var id = btn.dataset.saveOrder;
            var statusSel = body.querySelector('[data-status="' + id + '"]');
            var paySel = body.querySelector('[data-pay="' + id + '"]');
            api('/api/admin/orders/' + id, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: statusSel.value, payment_status: paySel.value }),
            })
              .then(function () { loadOrders(); })
              .catch(function (err) { alert(err.message); });
          });
        });
        body.querySelectorAll('[data-del-order]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            if (!confirm('Delete this order?\n\n' + btn.dataset.num + '\nThe stock will be restored.')) return;
            api('/api/admin/orders/' + btn.dataset.delOrder, { method: 'DELETE' })
              .then(function () { loadOrders(); })
              .catch(function (err) { alert(err.message); });
          });
        });
      })
      .catch(function (err) { if (!silent) alert(err.message); });
  }

  document.getElementById('orderFilter').addEventListener('change', loadOrders);

  // ---- Products ----
  function loadProducts() {
    api('/api/admin/products')
      .then(function (data) {
        categories = data.categories || [];
        var select = document.getElementById('pfCategory');
        select.innerHTML = categories.map(function (c) {
          return '<option>' + escapeHtml(c) + '</option>';
        }).join('');
        var body = document.getElementById('productsBody');
        body.innerHTML = '';
        data.products.forEach(function (p) {
          var tr = document.createElement('tr');
          tr.innerHTML =
            '<td>' + escapeHtml(p.name) + '</td>' +
            '<td>' + escapeHtml(p.category) + '</td>' +
            '<td>' + formatRs(p.price) + '</td>' +
            '<td>' + p.stock + '</td>' +
            '<td>' + (p.whatsapp_enabled !== false ? 'Yes' : 'No') + '</td>' +
            '<td>' + (p.active ? 'Yes' : 'No') + '</td>' +
            '<td style="white-space:nowrap">' +
              '<button class="btn btn-ghost btn-small" data-edit="' + p.id + '">Edit</button> ' +
              '<button class="btn btn-ghost btn-small" data-del="' + p.id + '">Delete</button>' +
            '</td>';
          tr.dataset.product = JSON.stringify(p);
          body.appendChild(tr);
        });
        body.querySelectorAll('[data-edit]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var p = JSON.parse(btn.closest('tr').dataset.product);
            openProductForm(p);
          });
        });
        body.querySelectorAll('[data-del]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            if (!confirm('Delete this product? If it is in past orders it will be hidden instead.')) return;
            api('/api/admin/products/' + btn.dataset.del, { method: 'DELETE' })
              .then(function (data) {
                if (data.message) alert(data.message);
                loadProducts();
              })
              .catch(function (err) { alert(err.message); });
          });
        });
      })
      .catch(function (err) { alert(err.message); });
  }

  // "Add image" button: pick a photo from the phone/gallery, shrink it in the
  // browser (max 900px, JPEG) and store it with the product. Vercel has no
  // persistent disk, so the photo travels as a data URL in the image field.
  function bindImagePicker(btnId, fileId, inputId, previewId) {
    var btn = document.getElementById(btnId);
    var file = document.getElementById(fileId);
    var input = document.getElementById(inputId);
    var preview = document.getElementById(previewId);
    if (!btn || !file || !input) return;
    btn.addEventListener('click', function () { file.click(); });
    file.addEventListener('change', function () {
      var f = file.files && file.files[0];
      if (!f) return;
      if (!/^image\//.test(f.type)) { alert('Please choose an image file.'); return; }
      var reader = new FileReader();
      reader.onload = function (ev) {
        var img = new Image();
        img.onload = function () {
          var max = 900, w = img.width, h = img.height;
          if (w > max || h > max) { var s = Math.min(max / w, max / h); w = Math.round(w * s); h = Math.round(h * s); }
          var c = document.createElement('canvas');
          c.width = w; c.height = h;
          c.getContext('2d').drawImage(img, 0, 0, w, h);
          var dataUrl = c.toDataURL('image/jpeg', 0.8);
          input.value = dataUrl;
          if (preview) { preview.src = dataUrl; preview.classList.remove('hidden'); }
        };
        img.onerror = function () { alert('Could not read that image. Try another photo.'); };
        img.src = ev.target.result;
      };
      reader.readAsDataURL(f);
    });
  }

  function showImagePreview(inputId, previewId) {
    var input = document.getElementById(inputId);
    var preview = document.getElementById(previewId);
    if (!input || !preview) return;
    var v = (input.value || '').trim();
    if (v) { preview.src = v; preview.classList.remove('hidden'); }
    else { preview.removeAttribute('src'); preview.classList.add('hidden'); }
  }

  bindImagePicker('pfImageBtn', 'pfImageFile', 'pfImage', 'pfImagePreview');
  var removeBtn = document.getElementById('pfImageRemove');
  if (removeBtn) removeBtn.addEventListener('click', function () {
    document.getElementById('pfImage').value = '';
    var prev = document.getElementById('pfImagePreview');
    prev.removeAttribute('src'); prev.classList.add('hidden');
  });

  function openProductForm(product) {
    var wrap = document.getElementById('productFormWrap');
    document.getElementById('productFormTitle').textContent = product ? 'Edit Product' : 'Add Product';
    document.getElementById('pfId').value = product ? product.id : '';
    document.getElementById('pfName').value = product ? product.name : '';
    document.getElementById('pfDesc').value = product ? product.description : '';
    document.getElementById('pfPrice').value = product ? product.price : '';
    document.getElementById('pfOld').value = product && product.old_price != null ? product.old_price : '';
    document.getElementById('pfTag').value = product ? (product.tag || '') : '';
    var waYes = !product || product.whatsapp_enabled !== false;
    document.querySelector('input[name="pfWa"][value="yes"]').checked = waYes;
    document.querySelector('input[name="pfWa"][value="no"]').checked = !waYes;
    document.getElementById('pfCategory').value = product ? product.category : categories[0];
    document.getElementById('pfImage').value = product ? product.image : '';
    showImagePreview('pfImage', 'pfImagePreview');
    if (window.setItemVideo) window.setItemVideo(product ? (product.video || '') : '');
    document.getElementById('pfStock').value = product ? product.stock : 0;
    document.getElementById('pfActive').checked = product ? Boolean(product.active) : true;
    document.getElementById('productFormError').classList.add('hidden');
    wrap.classList.remove('hidden');
    wrap.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  document.getElementById('addProductBtn').addEventListener('click', function () { openProductForm(null); });
  document.getElementById('productFormCancel').addEventListener('click', function () {
    document.getElementById('productFormWrap').classList.add('hidden');
  });

  document.getElementById('productForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var errEl = document.getElementById('productFormError');
    errEl.classList.add('hidden');
    var id = document.getElementById('pfId').value;
    var waChecked = document.querySelector('input[name="pfWa"]:checked');
    var payload = {
      name: document.getElementById('pfName').value,
      description: document.getElementById('pfDesc').value,
      price: document.getElementById('pfPrice').value,
      old_price: document.getElementById('pfOld').value,
      tag: document.getElementById('pfTag').value,
      category: document.getElementById('pfCategory').value,
      image: document.getElementById('pfImage').value,
      video: window.getItemVideo ? window.getItemVideo() : '',
      stock: document.getElementById('pfStock').value,
      whatsapp_enabled: waChecked ? waChecked.value === 'yes' : true,
      active: document.getElementById('pfActive').checked,
    };
    api(id ? '/api/admin/products/' + id : '/api/admin/products', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(function () {
        document.getElementById('productFormWrap').classList.add('hidden');
        loadProducts();
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      });
  });

  // ---- Settings ----
  function loadSettings() {
    api('/api/admin/settings')
      .then(function (data) {
        document.getElementById('setFreeMin').value = data.settings.free_delivery_min;
        document.getElementById('setFees').value = data.settings.delivery_fees;
        document.getElementById('setJazz').value = data.settings.jazzcash_instructions;
        document.getElementById('setEasy').value = data.settings.easypaisa_instructions;
      })
      .catch(function (err) { alert(err.message); });
  }

  document.getElementById('settingsForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var errEl = document.getElementById('settingsError');
    var okEl = document.getElementById('settingsOk');
    errEl.classList.add('hidden');
    okEl.classList.add('hidden');
    api('/api/admin/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          free_delivery_min: document.getElementById('setFreeMin').value,
          delivery_fees: document.getElementById('setFees').value,
          jazzcash_instructions: document.getElementById('setJazz').value,
          easypaisa_instructions: document.getElementById('setEasy').value,
        },
      }),
    })
      .then(function () {
        okEl.textContent = 'Settings saved.';
        okEl.classList.remove('hidden');
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      });
  });

  // ---- Seed data (fills a fresh database from the admin panel) ----
  document.getElementById('seedBtn').addEventListener('click', function () {
    if (!confirm('Load the 76 products into the database? Existing products are updated, never duplicated.')) return;
    var btn = document.getElementById('seedBtn');
    var errEl = document.getElementById('seedError');
    var okEl = document.getElementById('seedOk');
    btn.disabled = true;
    errEl.classList.add('hidden');
    okEl.classList.add('hidden');
    api('/api/admin/seed', { method: 'POST' })
      .then(function (data) {
        okEl.textContent = 'Done. Products in database: ' + data.products + '.';
        okEl.classList.remove('hidden');
        loadProducts();
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      })
      .finally(function () { btn.disabled = false; });
  });

  // ---- Coupons ----
  function loadCoupons() {
    api('/api/admin/coupons')
      .then(function (data) {
        var body = document.getElementById('couponsBody');
        body.innerHTML = '';
        data.coupons.forEach(function (c) {
          var tr = document.createElement('tr');
          tr.innerHTML =
            '<td><strong>' + escapeHtml(c.code) + '</strong></td>' +
            '<td>' + (c.discount_type === 'percent' ? c.discount_value + '%' : formatRs(c.discount_value)) + '</td>' +
            '<td>' + formatRs(c.min_order) + '</td>' +
            '<td>' + (c.expires_at ? formatDate(c.expires_at) : '—') + '</td>' +
            '<td style="white-space:nowrap"><button class="btn btn-ghost btn-small" data-edit-coupon="' + c.id + '">Edit</button> <button class="btn btn-ghost btn-small" data-del-coupon="' + c.id + '">Delete</button></td>';
          body.appendChild(tr);
        });
        body.querySelectorAll('[data-edit-coupon]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var c = data.coupons.find(function (x) { return String(x.id) === btn.dataset.editCoupon; });
            if (!c) return;
            document.getElementById('cpCode').value = c.code;
            document.getElementById('cpType').value = c.discount_type;
            document.getElementById('cpValue').value = c.discount_value;
            document.getElementById('cpMin').value = c.min_order;
            document.getElementById('cpExp').value = c.expires_at ? String(c.expires_at).slice(0, 10) : '';
            document.getElementById('couponForm').dataset.editId = c.id;
            document.getElementById('cpCode').focus();
          });
        });
        body.querySelectorAll('[data-del-coupon]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            if (!confirm('Delete this coupon?')) return;
            api('/api/admin/coupons/' + btn.dataset.delCoupon, { method: 'DELETE' })
              .then(loadCoupons)
              .catch(function (err) { alert(err.message); });
          });
        });
      })
      .catch(function (err) { alert(err.message); });
  }

  document.getElementById('couponForm').addEventListener('submit', function (e) {
    e.preventDefault();
    var errEl = document.getElementById('couponError');
    errEl.classList.add('hidden');
    var exp = document.getElementById('cpExp').value;
    var editId = e.target.dataset.editId;
    api('/api/admin/coupons' + (editId ? '/' + editId : ''), {
      method: editId ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: document.getElementById('cpCode').value,
        discount_type: document.getElementById('cpType').value,
        discount_value: document.getElementById('cpValue').value,
        min_order: document.getElementById('cpMin').value,
        expires_at: exp ? exp + 'T23:59:59' : '',
      }),
    })
      .then(function () {
        e.target.reset(); delete e.target.dataset.editId;
        document.getElementById('cpMin').value = '0';
        loadCoupons();
      })
      .catch(function (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      });
  });

  // ---- Reviews ----
  function loadReviews() {
    api('/api/admin/reviews')
      .then(function (data) {
        var body = document.getElementById('reviewsBody');
        body.innerHTML = '';
        document.getElementById('reviewsEmpty').classList.toggle('hidden', data.reviews.length > 0);
        data.reviews.forEach(function (r) {
          var tr = document.createElement('tr');
          tr.innerHTML =
            '<td>' + escapeHtml(r.product_name) + '</td>' +
            '<td>' + escapeHtml(r.name) + '</td>' +
            '<td>' + '⭐'.repeat(r.rating) + '</td>' +
            '<td>' + escapeHtml(r.comment) + '</td>' +
            '<td>' + (r.approved ? 'Yes' : 'No') + '</td>' +
            '<td style="white-space:nowrap">' +
              '<button class="btn btn-ghost btn-small" data-approve="' + r.id + '" data-value="' + (r.approved ? 'false' : 'true') + '">' + (r.approved ? 'Hide' : 'Approve') + '</button> ' +
              '<button class="btn btn-ghost btn-small" data-edit-review="' + r.id + '">Edit</button> ' +
              '<button class="btn btn-ghost btn-small" data-del-review="' + r.id + '">Delete</button>' +
            '</td>';
          body.appendChild(tr);
        });
        body.querySelectorAll('[data-approve]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            api('/api/admin/reviews/' + btn.dataset.approve, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ approved: btn.dataset.value === 'true' }),
            })
              .then(loadReviews)
              .catch(function (err) { alert(err.message); });
          });
        });
        body.querySelectorAll('[data-edit-review]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            var r = data.reviews.find(function (x) { return String(x.id) === btn.dataset.editReview; });
            var comment = prompt('Edit review text:', r ? r.comment : '');
            if (comment === null) return;
            var video = prompt('Review video link (YouTube/TikTok/mp4, empty for none):', r ? (r.video || '') : '');
            if (video === null) return;
            api('/api/admin/reviews/' + btn.dataset.editReview, {
              method: 'PUT', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ comment: comment, video: video }),
            }).then(loadReviews).catch(function (err) { alert(err.message); });
          });
        });
        body.querySelectorAll('[data-del-review]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            if (!confirm('Delete this review?')) return;
            api('/api/admin/reviews/' + btn.dataset.delReview, { method: 'DELETE' })
              .then(loadReviews)
              .catch(function (err) { alert(err.message); });
          });
        });
      })
      .catch(function (err) { alert(err.message); });
  }

  // ---- Messages ----
  function loadMessages() {
    api('/api/admin/messages')
      .then(function (data) {
        var body = document.getElementById('messagesBody');
        body.innerHTML = '';
        document.getElementById('messagesEmpty').classList.toggle('hidden', data.messages.length > 0);
        data.messages.forEach(function (m) {
          var tr = document.createElement('tr');
          var waNum = String(m.phone || '').replace(/[^0-9]/g, '');
          if (waNum.charAt(0) === '0') waNum = '92' + waNum.slice(1);
          tr.innerHTML =
            '<td>' + escapeHtml(m.name) + (m.is_read ? '' : ' <strong>(new)</strong>') + (m.replied ? ' <strong>✓ replied</strong>' : '') + '</td>' +
            '<td>' + escapeHtml(m.phone || '—') + '</td>' +
            '<td>' + escapeHtml(m.message) + '</td>' +
            '<td>' + formatDate(m.created_at) + '</td>' +
            '<td style="white-space:nowrap">' +
            (waNum.length >= 10 ? '<a class="btn btn-ghost btn-small" href="https://wa.me/' + waNum + '" target="_blank" rel="noopener">💬 Reply</a> ' : '') +
            (m.is_read ? '' : '<button class="btn btn-ghost btn-small" data-read="' + m.id + '">Mark read</button> ') +
            '<button class="btn btn-ghost btn-small" data-replied="' + m.id + '" data-val="' + (m.replied ? '0' : '1') + '">' + (m.replied ? 'Undo replied' : 'Mark replied') + '</button> ' +
            '<button class="btn btn-ghost btn-small" data-del-message="' + m.id + '">Delete</button></td>';
          body.appendChild(tr);
        });
        body.querySelectorAll('[data-del-message]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            if (!confirm('Delete this message?')) return;
            api('/api/admin/messages/' + btn.dataset.delMessage, { method: 'DELETE' })
              .then(loadMessages).catch(function (err) { alert(err.message); });
          });
        });
        body.querySelectorAll('[data-replied]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            api('/api/admin/messages/' + btn.dataset.replied + '/replied', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ replied: btn.dataset.val === '1' }),
            }).then(loadMessages).catch(function (err) { alert(err.message); });
          });
        });
        body.querySelectorAll('[data-read]').forEach(function (btn) {
          btn.addEventListener('click', function () {
            api('/api/admin/messages/' + btn.dataset.read + '/read', { method: 'PUT' })
              .then(loadMessages)
              .catch(function (err) { alert(err.message); });
          });
        });
      })
      .catch(function (err) { alert(err.message); });
  }
})();
