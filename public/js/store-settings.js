
// Applies admin-managed store settings (colours, name, logo, announcement,
// maintenance, WhatsApp number, payment toggles) from /api/public-settings.
(function () {
  function applyColors(colors) {
    if (!colors || typeof colors !== 'object') return;
    var map = { primary: '--navy', primary2: '--navy-2', primary3: '--navy-3', accent: '--gold', accent_dark: '--gold-dark', background: '--bg', card: '--card', text: '--ink', muted: '--muted', line: '--line' };
    var root = document.documentElement;
    Object.keys(map).forEach(function (k) {
      if (/^#[0-9a-fA-F]{6}$/.test(colors[k] || '')) root.style.setProperty(map[k], colors[k]);
    });
    if (/^#[0-9a-fA-F]{6}$/.test(colors.button || '')) {
      var st = document.getElementById('storeSettingsStyle') || document.createElement('style');
      st.id = 'storeSettingsStyle';
      st.textContent = '.btn-red,.btn-gold{background:' + colors.button + ' !important;border-color:' + colors.button + ' !important;color:#fff !important}';
      document.head.appendChild(st);
    }
    if (/^#[0-9a-fA-F]{6}$/.test(colors.background || '')) document.body.style.background = colors.background;
  }
  window.applyStoreColors = applyColors;
  function apply(s) {
    if (!s) return;
    window.__storeSettings = s;
    try { applyColors(typeof s.colors === 'string' ? JSON.parse(s.colors) : s.colors); } catch (e) {}
    if (s.seo_title) document.title = s.seo_title;
    if (s.seo_description) {
      var m = document.querySelector('meta[name="description"]');
      if (m) m.setAttribute('content', s.seo_description);
    }
    if (s.store_name) document.querySelectorAll('.brand-name').forEach(function (el) { el.textContent = s.store_name.toUpperCase(); });
    if (s.tagline) document.querySelectorAll('.brand-tag').forEach(function (el) { el.textContent = s.tagline; });
    if (s.logo_image) document.querySelectorAll('.brand img').forEach(function (el) { el.src = s.logo_image; el.style.display = ''; });
    if (s.banner_image) {
      var hero = document.querySelector('.hero');
      if (hero) { hero.style.backgroundImage = 'linear-gradient(rgba(0,0,0,.45),rgba(0,0,0,.45)),url(' + s.banner_image + ')'; hero.style.backgroundSize = 'cover'; hero.style.backgroundPosition = 'center'; }
    }
    var digits = String(s.store_whatsapp || '').replace(/[^0-9]/g, '');
    if (digits) document.querySelectorAll('a[href^="https://wa.me/"]').forEach(function (a) { a.href = 'https://wa.me/' + digits; });
    if (s.announcement_on === 'yes' && s.announcement_text) {
      var bar = document.createElement('div');
      bar.textContent = s.announcement_text;
      bar.style.cssText = 'background:var(--gold);color:#fff;text-align:center;padding:9px 14px;font-weight:700';
      document.body.insertBefore(bar, document.body.firstChild);
    }
    if (s.footer_text) {
      var f = document.querySelector('.footer p');
      if (f) f.textContent = s.footer_text;
    }
    var socials = [['Facebook', s.social_facebook], ['Instagram', s.social_instagram], ['TikTok', s.social_tiktok], ['YouTube', s.social_youtube]];
    var footer = document.querySelector('.footer');
    if (footer && socials.some(function (x) { return x[1]; })) {
      var p = document.createElement('p');
      socials.forEach(function (x) {
        if (!x[1]) return;
        var a = document.createElement('a'); a.href = x[1]; a.target = '_blank'; a.rel = 'noopener'; a.textContent = x[0]; a.style.margin = '0 8px';
        p.appendChild(a);
      });
      footer.appendChild(p);
    }
    [['COD', s.pay_cod], ['JazzCash', s.pay_jazzcash], ['Easypaisa', s.pay_easypaisa]].forEach(function (pair) {
      if (pair[1] === 'no') document.querySelectorAll('input[value="' + pair[0] + '"]').forEach(function (input) {
        var card = input.closest('.radio-card') || input.parentElement;
        if (card) card.style.display = 'none';
        input.disabled = true;
      });
    });
    if (s.maintenance_on === 'yes' && location.pathname.indexOf('/admin') !== 0) {
      var ov = document.createElement('div');
      ov.style.cssText = 'position:fixed;inset:0;background:var(--bg);color:var(--ink);z-index:9999;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px';
      ov.innerHTML = '<div><h1></h1><p></p></div>';
      ov.querySelector('h1').textContent = s.store_name || 'Store';
      ov.querySelector('p').textContent = s.maintenance_text || 'We are updating the store. Please come back soon.';
      document.body.appendChild(ov);
    }
  }
  fetch('/api/public-settings').then(function (r) { return r.json(); }).then(apply).catch(function () {});
})();
