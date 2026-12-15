// Admin Users tab (same file on both stores): customers who signed in
// with Google on this store — name, email, photo, joined, last login,
// order count. Search + delete record. Admin-only API.
(function () {
  var tab = document.getElementById('tab-users');
  if (!tab) return;
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function fmtDate(v) {
    if (!v) return '—';
    var d = new Date(v);
    return isNaN(d) ? '—' : d.toLocaleString();
  }
  var searchInput = document.getElementById('usersSearch');
  var body = document.getElementById('usersBody');
  var empty = document.getElementById('usersEmpty');
  var note = document.getElementById('usersNote');
  var timer = null;

  function load() {
    var q = searchInput ? searchInput.value.trim() : '';
    fetch('/api/admin/users' + (q ? '?q=' + encodeURIComponent(q) : ''), { credentials: 'same-origin' })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        var users = (data && data.users) || [];
        if (note) {
          note.textContent = data && data.google_enabled
            ? 'Google Sign-In is ON. Customers who sign in with Google on this store appear here.'
            : 'Google Sign-In is not set up yet: paste the Google Client ID in Settings (Google Sign-In Client ID), then customers can sign in and will appear here.';
        }
        if (!body) return;
        body.innerHTML = users.map(function (u) {
          return '<tr><td>' +
            (u.picture ? '<img src="' + esc(u.picture) + '" alt="" referrerpolicy="no-referrer" style="width:34px;height:34px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:8px">' : '') +
            '<strong>' + esc(u.name || '—') + '</strong></td>' +
            '<td>' + esc(u.email || '—') + '</td>' +
            '<td>' + fmtDate(u.first_login_at) + '</td>' +
            '<td>' + fmtDate(u.last_login_at) + '</td>' +
            '<td>' + (u.login_count || 0) + '</td>' +
            '<td>' + (u.order_count || 0) + '</td>' +
            '<td><button type="button" class="btn btn-ghost btn-small" data-delete-user="' + u.id + '">🗑️ Delete</button></td></tr>';
        }).join('');
        if (empty) empty.classList.toggle('hidden', users.length > 0);
        body.querySelectorAll('[data-delete-user]').forEach(function (b) {
          b.onclick = function () {
            if (!confirm('Delete this user record from this store? Their orders stay, only the Google sign-in record is removed.')) return;
            fetch('/api/admin/users/' + b.getAttribute('data-delete-user'),
              { method: 'DELETE', credentials: 'same-origin' })
              .then(function () { load(); });
          };
        });
      })
      .catch(function () {
        if (note) note.textContent = 'Could not load users. Please refresh.';
      });
  }

  if (searchInput) {
    searchInput.addEventListener('input', function () {
      clearTimeout(timer);
      timer = setTimeout(load, 300);
    });
  }
  var refresh = document.getElementById('refreshData');
  if (refresh) refresh.addEventListener('click', load);
  document.querySelectorAll('.tab[data-tab="users"]').forEach(function (b) {
    b.addEventListener('click', load);
  });
  load();
})();
