
// Full store settings editor (company-style): colours, pictures, complete
// settings, categories and custom setting rows. Talks to /api/admin/settings.
(function () {
  var tab = document.getElementById('tab-settings');
  if (!tab) return;
  var isDeals = location.hostname.indexOf('digital') === -1 && document.title.indexOf('Digital') === -1;
  var DEFAULT_COLORS = isDeals
    ? { primary: '#064e3b', primary2: '#065f46', primary3: '#047857', accent: '#f97316', accent_dark: '#ea580c', button: '#f97316', background: '#faf6ef', card: '#ffffff', text: '#17201b', muted: '#5b6b62', line: '#e7e0d4' }
    : { primary: '#2e1065', primary2: '#4c1d95', primary3: '#6d28d9', accent: '#ec4899', accent_dark: '#db2777', button: '#ec4899', background: '#f7f3ff', card: '#ffffff', text: '#241733', muted: '#6d6480', line: '#e9e2f7' };
  var FIELDS = [
    ['store_name', 'Store name'], ['tagline', 'Tagline'], ['store_phone', 'Phone number'],
    ['store_whatsapp', 'WhatsApp number (with country code, e.g. +923372856143)'],
    ['contact_email', 'Contact email (never shown on the store)'],
    ['store_city', 'City / address'], ['footer_text', 'Footer text'],
    ['seo_title', 'SEO title (browser / Google title)'], ['seo_description', 'SEO description'],
    ['social_facebook', 'Facebook link'], ['social_instagram', 'Instagram link'],
    ['social_tiktok', 'TikTok link'], ['social_youtube', 'YouTube link'],
    ['announcement_text', 'Announcement bar text'], ['maintenance_text', 'Maintenance notice text'],
    ['opening_text', '🎉 Opening banner text'], ['opening_open_text', '🎉 Opening banner text after opening (We are OPEN)'],
    ['opening_at', '🎉 Opening date/time (e.g. 2026-12-30T03:00:00+05:00)'],
    ['order_note', 'Order note (shown to customers)']
  ];
  var TOGGLES = [['opening_on', '🎉 Opening countdown banner on'], ['announcement_on', 'Announcement bar on'], ['maintenance_on', 'Maintenance mode on'],
    ['pay_cod', 'Cash on Delivery on'], ['pay_jazzcash', 'JazzCash on'], ['pay_easypaisa', 'Easypaisa on']];
  var wrap = document.createElement('div');
  wrap.innerHTML = '<h3>🎨 Store Design &amp; Complete Settings</h3>' +
    '<p style="font-size:14px;color:var(--muted)">Change colours, pictures and every store setting here. Save, then refresh the store to see it.</p>' +
    '<div id="fullSettingsBody">Loading settings…</div>';
  tab.appendChild(wrap);
  var oldForm = document.getElementById('settingsForm');
  if (oldForm) oldForm.style.display = 'none';
  var state = {};
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function imageField(id, label, value, videoValue) {
    return '<label>' + label + '</label>' +
      '<input id="' + id + '" placeholder="Paste image link, or add a picture below" value="' + (String(value || '').indexOf('data:') === 0 ? '' : esc(value)) + '">' +
      '<div style="display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap">' +
      '<button class="btn btn-ghost btn-small" type="button" data-imgbtn="' + id + '">📷 Add picture</button>' +
      '<button class="btn btn-ghost btn-small" type="button" data-imgremove="' + id + '">Remove picture</button></div>' +
      '<input type="file" accept="image/*" class="hidden" data-imgfile="' + id + '">' +
      '<img data-imgpreview="' + id + '" alt="" style="max-width:160px;max-height:120px;object-fit:cover;border-radius:8px;margin-top:8px;border:1px solid var(--line);' + (value ? '' : 'display:none') + '" src="' + esc(value || '') + '">' +
      '<label>' + label.replace(' picture', '') + ' video link (YouTube / TikTok / mp4)</label>' +
      '<input id="' + id + '_video" placeholder="Paste video link, or add a small video below" value="' + (String(videoValue || '').indexOf('data:') === 0 ? '' : esc(videoValue || '')) + '">' +
      '<div style="display:flex;gap:8px;align-items:center;margin-top:6px;flex-wrap:wrap">' +
      '<button class="btn btn-ghost btn-small" type="button" data-vidbtn="' + id + '_video">🎬 Add video</button>' +
      '<span style="font-size:13px;color:var(--muted)">Small video only (max 1.2 MB)</span>' +
      '<button class="btn btn-ghost btn-small" type="button" data-vidremove="' + id + '_video">Remove video</button></div>' +
      '<input type="file" accept="video/*" class="hidden" data-vidfile="' + id + '_video">' +
      '<video data-vidpreview="' + id + '_video" controls muted playsinline style="max-width:240px;border-radius:8px;margin-top:8px;' + (videoValue && !/youtube|youtu\.be|tiktok/i.test(videoValue) ? '' : 'display:none') + '" src="' + esc(videoValue && !/youtube|youtu\.be|tiktok/i.test(videoValue) ? videoValue : '') + '"></video>';
  }
  function bindImages(scope) {
    scope.querySelectorAll('[data-imgbtn]').forEach(function (btn) {
      btn.addEventListener('click', function () { scope.querySelector('[data-imgfile="' + btn.dataset.imgbtn + '"]').click(); });
    });
    scope.querySelectorAll('[data-imgremove]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.imgremove;
        document.getElementById(id).value = ''; state[id] = '';
        var p = scope.querySelector('[data-imgpreview="' + id + '"]'); if (p) { p.removeAttribute('src'); p.style.display = 'none'; }
      });
    });
    scope.querySelectorAll('[data-imgfile]').forEach(function (file) {
      file.addEventListener('change', function () {
        var f = file.files && file.files[0]; if (!f) return;
        var img = new Image();
        img.onload = function () {
          var scale = Math.min(1, 900 / Math.max(img.width, img.height));
          var c = document.createElement('canvas');
          c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          var url = c.toDataURL('image/jpeg', 0.8);
          var id = file.dataset.imgfile;
          state[id] = url;
          var input = document.getElementById(id); if (input) input.value = '';
          var p = scope.querySelector('[data-imgpreview="' + id + '"]');
          if (p) { p.src = url; p.style.display = ''; }
          URL.revokeObjectURL(img.src);
        };
        img.onerror = function () { alert('Could not read that image. Try another photo.'); };
        img.src = URL.createObjectURL(f);
      });
    });
    scope.querySelectorAll('[data-vidbtn]').forEach(function (btn) {
      btn.addEventListener('click', function () { scope.querySelector('[data-vidfile="' + btn.dataset.vidbtn + '"]').click(); });
    });
    scope.querySelectorAll('[data-vidremove]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.dataset.vidremove;
        document.getElementById(id).value = ''; state[id] = '';
        var p = scope.querySelector('[data-vidpreview="' + id + '"]'); if (p) { p.removeAttribute('src'); p.style.display = 'none'; }
      });
    });
    scope.querySelectorAll('[data-vidfile]').forEach(function (file) {
      file.addEventListener('change', function () {
        var f = file.files && file.files[0]; if (!f) return;
        if (f.size > 1.2 * 1024 * 1024) { alert('Video is too large (max 1.2 MB). Paste a YouTube/TikTok link instead.'); file.value = ''; return; }
        var reader = new FileReader();
        reader.onload = function () {
          var id = file.dataset.vidfile;
          state[id] = String(reader.result || '');
          var input = document.getElementById(id); if (input) input.value = '';
          var p = scope.querySelector('[data-vidpreview="' + id + '"]');
          if (p) { p.src = state[id]; p.style.display = ''; }
        };
        reader.onerror = function () { alert('Could not read that video. Try a video link instead.'); };
        reader.readAsDataURL(f);
      });
    });
  }
  function catVideoRow(cat, video, i) {
    var id = 'catvid_' + i + '_' + Math.random().toString(36).slice(2, 7);
    return '<div class="cat-video-row" style="border:1px solid var(--line);border-radius:10px;padding:12px;margin-bottom:10px">' +
      '<label>Category name</label><input data-catvideo-cat value="' + esc(cat || '') + '" placeholder="Exact category name">' +
      imageField(id, 'Category picture', '', video || '') +
      '<div style="margin-top:8px"><button class="btn btn-ghost btn-small" type="button" data-catvideo-delete>🗑️ Delete</button></div></div>';
  }
  function catVideoRows(s) {
    var map = {};
    try { map = JSON.parse(s.category_videos || '{}'); } catch (e) {}
    return Object.keys(map).map(function (k, i) { return catVideoRow(k, map[k], i); }).join('');
  }
  function render(s) {
    state = s || {};
    var colors = {};
    try { colors = typeof state.colors === 'string' ? JSON.parse(state.colors) : (state.colors || {}); } catch (e) {}
    colors = Object.assign({}, DEFAULT_COLORS, colors);
    var custom = [];
    try { custom = JSON.parse(state.custom_settings || '[]'); } catch (e) {}
    if (!Array.isArray(custom)) custom = [];
    var html = '<form id="fullSettingsForm">';
    FIELDS.forEach(function (f) {
      var long = /text|description|note/.test(f[0]);
      html += '<label for="fs_' + f[0] + '">' + f[1] + '</label>' +
        (long ? '<textarea id="fs_' + f[0] + '">' + esc(state[f[0]] || '') + '</textarea>'
              : '<input id="fs_' + f[0] + '" value="' + esc(state[f[0]] || '') + '">');
    });
    html += imageField('fs_logo_image', 'Logo picture', state.logo_image, state.logo_video);
    html += imageField('fs_banner_image', 'Banner / hero picture', state.banner_image, state.banner_video);
    TOGGLES.forEach(function (t) {
      html += '<label><input type="checkbox" id="fs_' + t[0] + '" style="width:auto" ' + (state[t[0]] === 'yes' || (state[t[0]] == null && t[0].indexOf('pay_') === 0) ? 'checked' : '') + '> ' + t[1] + '</label>';
    });
    if (isDeals) {
      html += '<label for="fs_free_delivery_min">Free delivery when order total reaches (PKR)</label><input id="fs_free_delivery_min" type="number" min="0" value="' + esc(state.free_delivery_min || '5000') + '">';
      html += '<label for="fs_delivery_charge">Delivery charge (PKR, default city)</label><input id="fs_delivery_charge" type="number" min="0" value="' + esc(state.delivery_charge || '200') + '">';
      html += '<label for="fs_delivery_fees">Delivery charges by city (JSON)</label><textarea id="fs_delivery_fees" class="mono">' + esc(state.delivery_fees || '{"default":200}') + '</textarea>';
    }
    html += '<label for="fs_jazzcash_instructions">JazzCash instructions</label><textarea id="fs_jazzcash_instructions">' + esc(state.jazzcash_instructions || '') + '</textarea>';
    html += '<label for="fs_easypaisa_instructions">Easypaisa instructions</label><textarea id="fs_easypaisa_instructions">' + esc(state.easypaisa_instructions || '') + '</textarea>';
    html += '<label for="fs_categories">Categories (one per line' + (isDeals ? '' : ', format: slug | Label') + ')</label><textarea id="fs_categories" style="min-height:110px">' + esc(categoriesText(state.categories)) + '</textarea>';
    html += '<h4>🎬 Category videos</h4><div id="catVideoRows">' + catVideoRows(state) + '</div>' +
      '<button class="btn btn-ghost btn-small" type="button" id="addCatVideo">+ Add category video</button>';
    html += '<h4>🎨 Store colours</h4><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px">';
    Object.keys(DEFAULT_COLORS).forEach(function (k) {
      html += '<label>' + k.replace(/_/g, ' ') + '<br><input type="color" id="color_' + k + '" value="' + esc(colors[k]) + '" style="width:100%;height:42px"></label>';
    });
    html += '</div><div id="colorPreview" style="margin-top:12px;border:1px solid var(--line);border-radius:12px;padding:16px"><strong>Preview</strong> — store colours <button type="button" class="btn btn-red btn-small" id="colorPreviewBtn">Button</button></div>';
    html += '<div style="margin-top:10px"><button class="btn btn-ghost" type="button" id="resetColors">Reset colours to default</button></div>';
    html += '<h4>➕ Custom settings</h4><div id="customRows">';
    custom.forEach(function (row, i) { html += customRow(row, i); });
    html += '</div><button class="btn btn-ghost btn-small" type="button" id="addCustom">+ Add custom setting</button>';
    html += '<div style="margin-top:18px"><button class="btn btn-red" type="submit">Save All Settings</button></div>' +
      '<div class="form-error hidden" id="fullSettingsError"></div><div class="form-ok hidden" id="fullSettingsOk"></div></form>';
    document.getElementById('fullSettingsBody').innerHTML = html;
    bindImages(document.getElementById('fullSettingsBody'));
    bindCatVideos();
    state.logo_image = state.logo_image || ''; state.banner_image = state.banner_image || '';
    // imageField ids are fs_*; keep uploaded data under those keys too
    state.fs_logo_image = state.logo_image; state.fs_banner_image = state.banner_image;
    state.fs_logo_image_video = state.logo_video || ''; state.fs_banner_image_video = state.banner_video || '';
    var preview = function () {
      var c = collectColors();
      var box = document.getElementById('colorPreview');
      box.style.background = c.background; box.style.color = c.text; box.style.borderColor = c.line;
      document.getElementById('colorPreviewBtn').style.background = c.button;
      if (window.applyStoreColors) window.applyStoreColors(c);
    };
    Object.keys(DEFAULT_COLORS).forEach(function (k) { document.getElementById('color_' + k).addEventListener('input', preview); });
    preview();
    document.getElementById('resetColors').addEventListener('click', function () {
      Object.keys(DEFAULT_COLORS).forEach(function (k) { document.getElementById('color_' + k).value = DEFAULT_COLORS[k]; });
      preview();
    });
    document.getElementById('addCustom').addEventListener('click', function () {
      var rows = document.getElementById('customRows');
      var div = document.createElement('div'); div.innerHTML = customRow({}, rows.children.length);
      rows.appendChild(div.firstChild); bindImages(rows); bindCustomDeletes();
    });
    bindCustomDeletes();
    document.getElementById('fullSettingsForm').addEventListener('submit', save);
    populateCategorySelect(state.categories);
  }
  function bindCatVideos() {
    var add = document.getElementById('addCatVideo');
    if (add) add.onclick = function () {
      var rows = document.getElementById('catVideoRows');
      var div = document.createElement('div');
      div.innerHTML = catVideoRow('', '', rows.children.length);
      rows.appendChild(div.firstChild);
      bindImages(rows); bindCatVideos();
    };
    document.querySelectorAll('[data-catvideo-delete]').forEach(function (btn) {
      btn.onclick = function () { if (confirm('Delete this category video?')) btn.closest('.cat-video-row').remove(); };
    });
  }
  function categoriesText(raw) {
    try {
      var arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(arr) && arr.length) return arr.map(function (c) { return typeof c === 'string' ? c : (c.slug + ' | ' + c.label); }).join('\n');
    } catch (e) {}
    return isDeals ? 'Electronics\nFashion\nHome & Kitchen\nBeauty & Personal Care\nMobile Accessories\nSports & Fitness\nToys & Gifts\nOther Products'
      : 'video | Video Editing\ndesign | Design\nsetup | Account Setup\nsocial | Social Media\nextra | More Services';
  }
  function populateCategorySelect(raw) {
    var sel = document.getElementById(isDeals ? 'pfCategory' : 'sfCategory');
    if (!sel) return;
    var lines = categoriesText(raw).split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
    var current = sel.value;
    sel.innerHTML = lines.map(function (line) {
      if (isDeals) return '<option>' + esc(line) + '</option>';
      var parts = line.split('|').map(function (x) { return x.trim(); });
      return '<option value="' + esc(parts[0]) + '">' + esc(parts[1] || parts[0]) + '</option>';
    }).join('');
    if (current) sel.value = current;
  }
  function customRow(row, i) {
    return '<div class="custom-row" style="border:1px solid var(--line);border-radius:10px;padding:12px;margin-bottom:10px">' +
      '<label>Setting name</label><input data-custom-key value="' + esc(row.key || '') + '">' +
      '<label>Value</label><input data-custom-value value="' + esc(row.value || '') + '">' +
      imageField('custom_img_' + i + '_' + Math.random().toString(36).slice(2, 7), 'Picture', row.image || '', row.video || '') +
      '<div style="margin-top:8px"><button class="btn btn-ghost btn-small" type="button" data-custom-delete>🗑️ Delete this setting</button></div></div>';
  }
  function bindCustomDeletes() {
    document.querySelectorAll('[data-custom-delete]').forEach(function (btn) {
      btn.onclick = function () { if (confirm('Delete this custom setting?')) btn.closest('.custom-row').remove(); };
    });
  }
  function collectColors() {
    var c = {};
    Object.keys(DEFAULT_COLORS).forEach(function (k) { c[k] = document.getElementById('color_' + k).value; });
    return c;
  }
  function val(id) { var el = document.getElementById(id); return el ? el.value.trim() : ''; }
  function save(e) {
    e.preventDefault();
    var settings = {};
    FIELDS.forEach(function (f) { settings[f[0]] = val('fs_' + f[0]); });
    TOGGLES.forEach(function (t) { settings[t[0]] = document.getElementById('fs_' + t[0]).checked ? 'yes' : 'no'; });
    settings.logo_image = state.fs_logo_image && state.fs_logo_image.indexOf('data:') === 0 ? state.fs_logo_image : val('fs_logo_image');
    settings.banner_image = state.fs_banner_image && state.fs_banner_image.indexOf('data:') === 0 ? state.fs_banner_image : val('fs_banner_image');
    settings.logo_video = state.fs_logo_image_video && state.fs_logo_image_video.indexOf('data:') === 0 ? state.fs_logo_image_video : val('fs_logo_image_video');
    settings.banner_video = state.fs_banner_image_video && state.fs_banner_image_video.indexOf('data:') === 0 ? state.fs_banner_image_video : val('fs_banner_image_video');
    settings.jazzcash_instructions = val('fs_jazzcash_instructions');
    settings.easypaisa_instructions = val('fs_easypaisa_instructions');
    if (isDeals) {
      settings.free_delivery_min = val('fs_free_delivery_min');
      settings.delivery_charge = val('fs_delivery_charge');
      var fees = {};
      try { fees = JSON.parse(val('fs_delivery_fees') || '{}'); } catch (err) { alert('Delivery charges by city must be valid JSON.'); return; }
      fees.default = parseInt(settings.delivery_charge, 10) || 0;
      settings.delivery_fees = JSON.stringify(fees);
    }
    var lines = val('fs_categories').split('\n').map(function (x) { return x.trim(); }).filter(Boolean);
    settings.categories = JSON.stringify(isDeals ? lines : lines.map(function (line) {
      var p = line.split('|').map(function (x) { return x.trim(); });
      return { slug: p[0].toLowerCase().replace(/[^a-z0-9-]/g, '-'), label: p[1] || p[0] };
    }));
    settings.colors = JSON.stringify(collectColors());
    var custom = [];
    document.querySelectorAll('.custom-row').forEach(function (row) {
      var key = row.querySelector('[data-custom-key]').value.trim();
      if (!key) return;
      var imgInput = row.querySelector('input[id^="custom_img_"]');
      var preview = row.querySelector('img[data-imgpreview]');
      var image = imgInput && imgInput.value.trim() ? imgInput.value.trim() : (preview && preview.src && preview.style.display !== 'none' ? preview.src : '');
      var vidInput = row.querySelector('input[id$="_video"]'); var vidPrev = row.querySelector('video[data-vidpreview]');
      var video = vidInput && vidInput.value.trim() ? vidInput.value.trim() : (vidPrev && vidPrev.src && vidPrev.style.display !== 'none' ? vidPrev.src : '');
      custom.push({ key: key, value: row.querySelector('[data-custom-value]').value.trim(), image: image, video: video });
    });
    settings.custom_settings = JSON.stringify(custom);
    var catVideos = {};
    document.querySelectorAll('.cat-video-row').forEach(function (row) {
      var cat = row.querySelector('[data-catvideo-cat]').value.trim(); if (!cat) return;
      var vidInput = row.querySelector('input[id$="_video"]'); var vidPrev = row.querySelector('video[data-vidpreview]');
      var video = vidInput && vidInput.value.trim() ? vidInput.value.trim() : (vidPrev && vidPrev.src && vidPrev.style.display !== 'none' ? vidPrev.src : '');
      if (video) catVideos[cat] = video;
    });
    settings.category_videos = JSON.stringify(catVideos);
    var err = document.getElementById('fullSettingsError'), ok = document.getElementById('fullSettingsOk');
    err.classList.add('hidden'); ok.classList.add('hidden');
    fetch('/api/admin/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settings: settings }) })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Save failed'); return d; }); })
      .then(function () {
        ok.textContent = 'Settings saved. Refresh the store to see the changes.';
        ok.classList.remove('hidden');
        populateCategorySelect(settings.categories);
      })
      .catch(function (e2) { err.textContent = e2.message; err.classList.remove('hidden'); });
  }
  function load() {
    fetch('/api/admin/settings').then(function (r) { return r.json(); })
      .then(function (d) { if (d.settings) render(d.settings); })
      .catch(function () {});
  }
  // Load when dashboard becomes visible / settings tab opened.
  document.querySelectorAll('.tab').forEach(function (t) {
    t.addEventListener('click', function () { if (t.dataset.tab === 'settings') load(); });
  });
  var tries = 0;
  var timer = setInterval(function () {
    tries++;
    var dash = document.getElementById('dashboard');
    if (dash && !dash.classList.contains('hidden')) { load(); clearInterval(timer); }
    if (tries > 40) clearInterval(timer);
  }, 1000);
})();
