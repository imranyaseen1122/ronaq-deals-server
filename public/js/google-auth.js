// Customer Google Sign-In (same file on Ronaq Deals + Ronaq Digital).
// Shows a "Sign in with Google" button in the header and at checkout/order
// when the store has a Google Client ID set (admin Settings or env).
// The ID token is verified on the server; this file never trusts it alone.
(function () {
  var slots = document.querySelectorAll('[data-google-signin]');
  if (!slots.length) return;
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function api(path, opts) {
    return fetch(path, Object.assign({ credentials: 'same-origin' }, opts || {}))
      .then(function (r) { return r.json().catch(function () { return {}; }); });
  }
  var currentUser = null;

  function renderSignedIn() {
    slots.forEach(function (slot) {
      var where = slot.getAttribute('data-google-signin');
      if (where === 'header') {
        slot.innerHTML =
          '<span style="display:inline-flex;align-items:center;gap:8px;vertical-align:middle">' +
          (currentUser.picture ? '<img src="' + esc(currentUser.picture) + '" alt="" referrerpolicy="no-referrer" style="width:28px;height:28px;border-radius:50%;object-fit:cover">' : '') +
          '<strong style="font-size:14px">' + esc(currentUser.name || currentUser.email) + '</strong>' +
          '<button type="button" class="btn btn-ghost btn-small" data-my-orders>My Orders</button>' +
          '<button type="button" class="btn btn-ghost btn-small" data-google-logout>Logout</button></span>';
      } else {
        slot.innerHTML = '<p style="margin:8px 0;font-size:14px">✅ Signed in as <strong>' +
          esc(currentUser.name || '') + '</strong> (' + esc(currentUser.email || '') +
          ') — this order will be saved to your account.</p>';
      }
    });
    bindButtons();
  }

  function bindButtons() {
    document.querySelectorAll('[data-google-logout]').forEach(function (b) {
      b.onclick = function () {
        api('/api/auth/logout', { method: 'POST' }).then(function () { location.reload(); });
      };
    });
    document.querySelectorAll('[data-my-orders]').forEach(function (b) {
      b.onclick = showMyOrders;
    });
  }

  function showMyOrders() {
    var old = document.getElementById('myOrdersBox');
    if (old) old.remove();
    var box = document.createElement('div');
    box.id = 'myOrdersBox';
    box.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:9999;display:flex;align-items:center;justify-content:center;padding:16px';
    box.innerHTML = '<div style="background:#fff;color:#17201b;border-radius:14px;max-width:520px;width:100%;max-height:85vh;overflow:auto;padding:20px">' +
      '<div style="display:flex;justify-content:space-between;align-items:center"><h3 style="margin:0">📦 My Orders</h3>' +
      '<button type="button" class="btn btn-ghost btn-small" id="myOrdersClose">✕ Close</button></div>' +
      '<div id="myOrdersList" style="margin-top:12px">Loading your orders…</div></div>';
    document.body.appendChild(box);
    document.getElementById('myOrdersClose').onclick = function () { box.remove(); };
    box.addEventListener('click', function (e) { if (e.target === box) box.remove(); });
    api('/api/auth/my-orders').then(function (data) {
      var list = document.getElementById('myOrdersList');
      if (!list) return;
      var orders = (data && data.orders) || [];
      if (!orders.length) {
        list.innerHTML = '<p>No orders on this account yet. Orders you place while signed in will appear here.</p>';
        return;
      }
      list.innerHTML = orders.map(function (o) {
        var when = o.created_at ? new Date(o.created_at).toLocaleDateString() : '';
        var detail = o.service_name ? esc(o.service_name)
          : (o.total != null ? 'Rs ' + Number(o.total).toLocaleString() : '');
        return '<div style="border:1px solid #e7e0d4;border-radius:10px;padding:10px 12px;margin-bottom:8px">' +
          '<strong>' + esc(o.order_number) + '</strong> · ' + esc(o.status) + '<br>' +
          '<span style="font-size:14px">' + detail + (detail ? ' · ' : '') +
          esc(o.payment_method || '') + ' · ' + esc(o.payment_status || '') +
          (when ? ' · ' + when : '') + '</span></div>';
      }).join('');
    }).catch(function () {
      var list = document.getElementById('myOrdersList');
      if (list) list.textContent = 'Could not load your orders. Please try again.';
    });
  }

  function onCredential(response) {
    api('/api/auth/google', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credential: response.credential }),
    }).then(function (data) {
      if (data && data.user) {
        currentUser = data.user;
        renderSignedIn();
      } else {
        alert((data && data.error) || 'Google sign-in failed. Please try again.');
      }
    }).catch(function () { alert('Google sign-in failed. Please try again.'); });
  }

  function renderButtons(clientId) {
    var script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.onload = function () {
      if (!window.google || !google.accounts || !google.accounts.id) return;
      google.accounts.id.initialize({ client_id: clientId, callback: onCredential });
      slots.forEach(function (slot) {
        var where = slot.getAttribute('data-google-signin');
        slot.innerHTML = where === 'header' ? '' :
          '<p style="margin:8px 0 4px;font-size:14px">Sign in to save this order to your account:</p>';
        var holder = document.createElement('span');
        slot.appendChild(holder);
        google.accounts.id.renderButton(holder, {
          theme: 'outline', size: where === 'header' ? 'medium' : 'large',
          text: 'signin_with', shape: 'pill',
        });
      });
    };
    document.head.appendChild(script);
  }

  api('/api/auth/me').then(function (me) {
    if (me && me.user) { currentUser = me.user; renderSignedIn(); return; }
    return api('/api/auth/config').then(function (cfg) {
      if (cfg && cfg.google_enabled && cfg.google_client_id) {
        renderButtons(cfg.google_client_id);
      } else {
        slots.forEach(function (slot) { slot.style.display = 'none'; });
      }
    });
  }).catch(function () {
    slots.forEach(function (slot) { slot.style.display = 'none'; });
  });
})();
