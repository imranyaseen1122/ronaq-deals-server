// Ronaq Assistant — on-store auto-helper for customers.
//
// Answers the common questions instantly (price, delivery, payment, how to
// order, order tracking, leave a message) from the store's REAL data — the
// same public APIs the storefront uses. It never invents a price, a delivery
// day, or a return policy: anything it does not know goes to WhatsApp.
//
// - kind 'deals': products with prices, COD, order tracking, contact messages.
// - kind 'digital': services (no prices on the page), advance payment only.
// Loads data lazily (first time the chat opens) so the store stays fast.
// The brain (answerFor) is pure and testable: in Node it is exported instead
// of building the widget.
(function () {
  'use strict';

  var KIND = (typeof window !== 'undefined' && window.RONAQ_ASSISTANT && window.RONAQ_ASSISTANT.kind) || 'deals';
  var IS_DEALS = KIND === 'deals';
  var WA_FALLBACK = '923372856143'; // same number as the store's WhatsApp buttons

  function norm(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9\u0600-\u06FF\s]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  // Whole-word (or whole-phrase) match only — plain substring matching would
  // misfire, e.g. 'der' inside 'order' or 'pay' inside 'payment'.
  function has(text, words) {
    var padded = ' ' + text + ' ';
    for (var i = 0; i < words.length; i++) {
      if (padded.indexOf(' ' + words[i] + ' ') !== -1) return true;
    }
    return false;
  }
  function waLink(number, text) {
    var n = String(number || WA_FALLBACK).replace(/[^0-9]/g, '');
    if (n.charAt(0) === '0') n = '92' + n.slice(1);
    if (n.length === 10 && n.charAt(0) === '3') n = '92' + n;
    return 'https://wa.me/' + (n || WA_FALLBACK) + (text ? '?text=' + encodeURIComponent(text) : '');
  }

  // --- product / service search -------------------------------------------
  var STOP = ['price', 'qeemat', 'kimat', 'keemat', 'rate', 'kitne', 'kitni', 'kitna', 'ka', 'ki', 'kya', 'hai', 'he', 'mujhe', 'batao', 'bataein', 'bataen', 'chahiye', 'poochni', 'poochna', 'is', 'the', 'kia', 'kyaa', 'service', 'product', 'wala', 'wali', 'walay'];
  function findItems(text, items) {
    var words = norm(text).split(' ').filter(function (w) { return w && STOP.indexOf(w) === -1; });
    if (!words.length) return [];
    var scored = [];
    items.forEach(function (it) {
      var name = norm(it.name);
      var score = 0;
      words.forEach(function (w) {
        if (name.indexOf(w) !== -1) score += w.length > 3 ? 2 : 1;
      });
      if (score > 0) scored.push({ item: it, score: score });
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.map(function (s) { return s.item; });
  }
  function fmtPrice(n) {
    return 'Rs ' + Number(n).toLocaleString('en-US');
  }

  // --- the brain: text + context -> reply ----------------------------------
  // ctx: { kind: 'deals'|'digital', items: [], settings: { free_delivery_min, delivery_fees, store_whatsapp }, wa: 'https://wa.me/...' }
  // reply: { text: string, wa: bool, action: 'track-start'|'contact-start'|null }
  function answerFor(rawText, ctx) {
    var text = norm(rawText);
    var isDeals = ctx.kind ? ctx.kind === 'deals' : IS_DEALS;
    var items = ctx.items || [];
    var settings = ctx.settings || {};
    var wa = ctx.wa || waLink(settings.store_whatsapp);

    if (!text) return { text: 'Please type something — you can ask about price, delivery, payment or your order.', wa: false };

    if (has(text, ['salam', 'assalam', 'aoa', 'hello', 'hi', 'hey', 'salaam'])) {
      return { text: 'Hello! I am Ronaq Assistant. You can ask about price, delivery, payment or your order. 😊', wa: false };
    }
    if (has(text, ['aap kon', 'tum kon', 'kon ho', 'assistant', 'robot', 'bot'])) {
      return { text: 'I am Ronaq Assistant — the store auto-helper. Whether Imran is here or not, I can help you. Ask about price, delivery, payment or your order.', wa: false };
    }
    if (has(text, ['shukriya', 'thank', 'shukran', 'jazak'])) {
      return { text: 'You are welcome! 😊 Ask if you need anything else.', wa: false };
    }
    if (has(text, ['track', 'parcel', 'order kahan', 'status', 'pohncha', 'pohanch', 'kab aye', 'kab aaye'])) {
      if (!isDeals) return { text: 'Please ask for your service order status on WhatsApp — Imran will tell you.', wa: true };
      return { text: 'Please type your order number (like SDP-12345678).', wa: false, action: 'track-start' };
    }
    if (has(text, ['delivery', 'dc', 'charges', 'charge', 'fee', 'deliver'])) {
      if (!isDeals) return { text: 'These are digital services — there is no delivery; the service is provided on WhatsApp.', wa: false };
      var min = parseInt(settings.free_delivery_min, 10) || 5000;
      var fees = settings.delivery_fees || {};
      var cities = Object.keys(fees);
      for (var i = 0; i < cities.length; i++) {
        if (text.indexOf(norm(cities[i])) !== -1) {
          return { text: 'Delivery charges in ' + cities[i] + ' are ' + fmtPrice(fees[cities[i]]) + '. Delivery is FREE on orders of ' + fmtPrice(min) + ' or more.', wa: false };
        }
      }
      return { text: 'Delivery is FREE on orders of ' + fmtPrice(min) + ' or more. Below that, charges depend on your city — type your city and I will tell you the charges.', wa: false };
    }
    if (has(text, ['kab', 'kitne din', 'din mein', 'time', 'der', 'late'])) {
      return { text: 'Delivery time depends on your city — Imran will tell you the time after you order.', wa: true };
    }
    if (has(text, ['payment', 'pay', 'paisa', 'paise', 'cod', 'cash', 'jazzcash', 'easypaisa', 'advance', 'online pay'])) {
      if (isDeals) return { text: 'Cash on Delivery (COD) is available. You can also pay by JazzCash / Easypaisa — you will get the number on WhatsApp.', wa: false };
      return { text: 'Digital services are paid in advance — by JazzCash / Easypaisa. You will get the number on WhatsApp.', wa: false };
    }
    if (has(text, ['price', 'qeemat', 'kimat', 'keemat', 'rate', 'kitne ka', 'kitni ki', 'kitna ka'])) {
      if (!items.length) return { text: 'The list is not loading right now — please ask the price on WhatsApp.', wa: true };
      var found = findItems(text, items);
      if (!found.length) {
        return { text: isDeals ? 'Which product price do you need? Type the product name, like "earbuds".' : 'Which service do you need? Type the service name — the price is confirmed on WhatsApp.', wa: false };
      }
      if (isDeals) {
        if (found.length === 1) {
          var p = found[0];
          var t = 'The price of ' + p.name + ' is ' + fmtPrice(p.price) + '.';
          if (p.old_price) t += ' (It was ' + fmtPrice(p.old_price) + ' before.)';
          return { text: t + ' Message us on WhatsApp to order.', wa: true };
        }
        var list = found.slice(0, 3).map(function (p) { return '• ' + p.name + ' — ' + fmtPrice(p.price); }).join('\n');
        return { text: 'Here is what I found:\n' + list + '\nMessage us on WhatsApp to order.', wa: true };
      }
      return { text: found[0].name + ' — the price of this service is confirmed on WhatsApp. Please message us on WhatsApp.', wa: true };
    }
    if (has(text, ['order', 'kharid', 'buy', 'lena', 'mangwana', 'mangwana hai', 'kitna order'])) {
      if (isDeals) return { text: 'Ordering is easy: tap "Add to Cart" on a product, then send your order from the cart on WhatsApp. Or order directly by typing the product name on WhatsApp.', wa: false };
      return { text: 'To get a service, tap "Add to List", then send your list on WhatsApp — or type the service name directly on WhatsApp. Payment is in advance (JazzCash/Easypaisa).', wa: false };
    }
    if (has(text, ['return', 'wapas', 'exchange', 'badal', 'refund'])) {
      return { text: 'For a return or exchange, please contact us on WhatsApp — Imran will help you.', wa: true };
    }
    if (has(text, ['message', 'msg', 'chor', 'chhor', 'note'])) {
      if (!isDeals) return { text: 'To talk to Imran, please message on WhatsApp — he replies quickly.', wa: true };
      return { text: 'Okay — first, please type your name.', wa: false, action: 'contact-start' };
    }
    if (has(text, ['insan', 'human', 'imran', 'banda', 'call', 'number', 'rabta', 'baat karni', 'owner', 'malik'])) {
      return { text: 'To talk to Imran, please message on WhatsApp — he replies quickly.', wa: true };
    }
    if (has(text, ['timing', 'khula', 'open', 'band', 'kitne baje'])) {
      return { text: 'This is an online store — you can order 24 hours a day. Imran replies on WhatsApp.', wa: false };
    }
    return { text: 'I cannot answer that. Please ask Imran on WhatsApp — he replies quickly.', wa: true };
  }

  // --- track / contact helpers (deals only) ---------------------------------
  function trackStatusUrdu(status) {
    var s = String(status || '').toLowerCase();
    if (s === 'delivered') return 'Your order has been delivered. ✅';
    if (s === 'shipped' || s === 'dispatched') return 'Your order has been dispatched — it is on its way. 🚚';
    if (s === 'confirmed') return 'Your order is confirmed. 👍';
    if (s === 'cancelled') return 'Your order has been cancelled.';
    return 'Your order has been received and is being prepared. ⏳';
  }

  // --- widget (browser only) -------------------------------------------------
  function initWidget() {
    var css = [
      '.ra-btn{position:fixed;right:16px;bottom:84px;z-index:65;width:56px;height:56px;border-radius:50%;background:var(--navy,#0a1f44);border:2px solid var(--gold,#d4af37);color:#fff;font-size:26px;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 4px 14px rgba(0,0,0,.3)}',
      '.ra-panel{position:fixed;right:16px;bottom:152px;z-index:80;width:min(360px,calc(100vw - 32px));height:min(480px,calc(100vh - 240px));background:#fff;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.3);display:none;flex-direction:column;overflow:hidden;border:1px solid #e5e7eb}',
      '.ra-panel.open{display:flex}',
      '.ra-head{background:var(--navy,#0a1f44);color:#fff;padding:12px 14px;display:flex;justify-content:space-between;align-items:center}',
      '.ra-head b{font-size:15px}.ra-head span{display:block;font-size:12px;color:var(--gold,#d4af37)}',
      '.ra-close{background:none;border:none;color:#fff;font-size:18px;cursor:pointer}',
      '.ra-body{flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:8px;background:#f8fafc}',
      '.ra-msg{max-width:88%;padding:8px 11px;border-radius:12px;font-size:14px;line-height:1.5;white-space:pre-line}',
      '.ra-bot{background:#fff;border:1px solid #e5e7eb;align-self:flex-start}',
      '.ra-user{background:var(--navy,#0a1f44);color:#fff;align-self:flex-end}',
      '.ra-wa{display:inline-block;margin-top:6px;background:#25d366;color:#fff;text-decoration:none;font-size:13px;padding:6px 10px;border-radius:999px}',
      '.ra-chips{display:flex;flex-wrap:wrap;gap:6px;padding:8px;border-top:1px solid #e5e7eb;background:#fff}',
      '.ra-chips button{border:1px solid var(--gold,#d4af37);background:#fff;color:var(--navy,#0a1f44);border-radius:999px;padding:5px 10px;font-size:12px;cursor:pointer}',
      '.ra-input{display:flex;gap:6px;padding:8px;border-top:1px solid #e5e7eb;background:#fff}',
      '.ra-input input{flex:1;border:1px solid #d1d5db;border-radius:999px;padding:8px 12px;font-size:16px;outline:none}',
      '.ra-input button{border:none;background:var(--gold,#d4af37);color:var(--navy,#0a1f44);border-radius:999px;padding:8px 14px;font-size:14px;font-weight:700;cursor:pointer}',
      '@media (max-width: 768px){.ra-btn{bottom:144px}.ra-panel{left:0;right:0;bottom:0;width:auto;height:min(70vh,520px);height:min(70dvh,520px);border-radius:14px 14px 0 0}}'
    ].join('\n');
    var style = document.createElement('style');
    style.textContent = css;
    document.head.appendChild(style);

    var btn = document.createElement('button');
    btn.className = 'ra-btn';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Chat with Ronaq Assistant');
    btn.textContent = '🤖';
    document.body.appendChild(btn);

    var panel = document.createElement('div');
    panel.className = 'ra-panel';
    panel.innerHTML =
      '<div class="ra-head"><div><b>Ronaq Assistant</b><span>Online — instant replies</span></div>' +
      '<button class="ra-close" type="button" aria-label="Close">✕</button></div>' +
      '<div class="ra-body"></div>' +
      '<div class="ra-chips"></div>' +
      '<div class="ra-input"><input type="text" placeholder="Type your question..." aria-label="Type your question"><button type="button">Send</button></div>';
    document.body.appendChild(panel);

    var body = panel.querySelector('.ra-body');
    var chipsRow = panel.querySelector('.ra-chips');
    var input = panel.querySelector('.ra-input input');
    var sendBtn = panel.querySelector('.ra-input button');
    var closeBtn = panel.querySelector('.ra-close');

    var ctx = { kind: KIND, items: [], settings: {}, wa: waLink() };
    var dataPromise = null;
    var pending = null; // 'track-number' | 'track-phone' | 'contact-name' | 'contact-msg'
    var pendingData = {};
    var greeted = false;

    function loadData() {
      if (dataPromise) return dataPromise;
      var itemUrl = IS_DEALS ? '/api/products' : '/api/services';
      var itemKey = IS_DEALS ? 'products' : 'services';
      dataPromise = Promise.all([
        fetch(itemUrl).then(function (r) { return r.json(); }).catch(function () { return {}; }),
        fetch('/api/public-settings').then(function (r) { return r.json(); }).catch(function () { return {}; })
      ]).then(function (res) {
        ctx.items = res[0][itemKey] || [];
        ctx.settings = res[1] || {};
        ctx.wa = waLink(ctx.settings.store_whatsapp);
        return ctx;
      });
      return dataPromise;
    }

    function addMsg(text, who, showWa) {
      var div = document.createElement('div');
      div.className = 'ra-msg ra-' + who;
      div.textContent = text;
      if (showWa) {
        var a = document.createElement('a');
        a.className = 'ra-wa';
        a.href = ctx.wa;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = '💬 Chat on WhatsApp';
        div.appendChild(document.createElement('br'));
        div.appendChild(a);
      }
      body.appendChild(div);
      body.scrollTop = body.scrollHeight;
    }

    function chips() {
      var list = IS_DEALS
        ? ['Delivery charges?', 'How to pay?', 'How to order?', 'Track my order']
        : ['Service price?', 'How to pay?', 'How to order?', 'Talk to Imran'];
      chipsRow.innerHTML = '';
      list.forEach(function (c) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = c;
        b.addEventListener('click', function () { send(c); });
        chipsRow.appendChild(b);
      });
    }

    function greet() {
      if (greeted) return;
      greeted = true;
      loadData();
      addMsg('Hello! I am Ronaq Assistant — the store auto-helper. You can ask about price, delivery, payment or your order. For anything else, you can also talk to Imran on WhatsApp.', 'bot', false);
      chips();
    }

    function reply(text, showWa) {
      setTimeout(function () { addMsg(text, 'bot', showWa); }, 250);
    }

    function send(raw) {
      var text = String(raw || '').trim();
      if (!text) return;
      addMsg(text, 'user', false);
      input.value = '';

      // multi-turn flows first
      if (pending === 'track-number') {
        var m = text.toUpperCase().match(/SDP-[0-9]+/);
        pendingData.number = m ? m[0] : text.toUpperCase().replace(/\s+/g, '');
        pending = 'track-phone';
        reply('Now type your phone number (the number you ordered with).', false);
        return;
      }
      if (pending === 'track-phone') {
        var phone = text.replace(/[^0-9]/g, '');
        pending = null;
        var num = pendingData.number;
        fetch('/api/orders/track?number=' + encodeURIComponent(num) + '&phone=' + encodeURIComponent(phone))
          .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
          .then(function (res) {
            if (!res.ok || !res.j.order) {
              reply('No order was found for this number and phone — please check the order number and type it again.', false);
              return;
            }
            var o = res.j.order;
            var items = (o.items || []).map(function (it) { return '• ' + it.name + ' x' + it.quantity; }).join('\n');
            reply('Order ' + o.order_number + ':\n' + trackStatusUrdu(o.status) + '\nTotal: ' + fmtPrice(o.total) + (items ? '\n' + items : ''), false);
          })
          .catch(function () { reply('Tracking is not working right now — please ask Imran on WhatsApp.', true); });
        return;
      }
      if (pending === 'contact-name') {
        pendingData.name = text.slice(0, 80);
        pending = 'contact-msg';
        reply('Thank you ' + pendingData.name + '! Now type your message.', false);
        return;
      }
      if (pending === 'contact-msg') {
        pending = null;
        fetch('/api/contact', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: pendingData.name, phone: '', message: text.slice(0, 1000) })
        }).then(function (r) {
          reply(r.ok ? 'Thank you! Your message has reached Imran — he will reply on WhatsApp.' : 'Your message could not be saved — please message us on WhatsApp.', !r.ok);
        }).catch(function () { reply('Your message could not be saved — please message us on WhatsApp.', true); });
        return;
      }

      loadData().then(function () {
        var r = answerFor(text, ctx);
        if (r.action === 'track-start') pending = 'track-number';
        if (r.action === 'contact-start') pending = 'contact-name';
        reply(r.text, r.wa);
      });
    }

    // When the phone keyboard opens, keep the chat above it. Chrome (with
    // interactive-widget=resizes-content in the page meta) shrinks the
    // viewport so the docked panel stays put; other browsers only shrink
    // the visual viewport, so lift the panel by the keyboard height here.
    function fitPanel() {
      if (!panel.classList.contains('open')) return;
      if (!window.visualViewport) return;
      var vv = window.visualViewport;
      var kb = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      panel.style.bottom = kb > 0 ? kb + 'px' : '';
    }
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', fitPanel);
      window.visualViewport.addEventListener('scroll', fitPanel);
    }

    btn.addEventListener('click', function () {
      var open = panel.classList.toggle('open');
      if (open) { greet(); input.focus(); fitPanel(); }
      else { panel.style.bottom = ''; }
    });
    closeBtn.addEventListener('click', function () { panel.classList.remove('open'); panel.style.bottom = ''; });
    sendBtn.addEventListener('click', function () { send(input.value); });
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') send(input.value); });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { answerFor: answerFor, waLink: waLink, findItems: findItems, trackStatusUrdu: trackStatusUrdu };
  }
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initWidget);
    } else {
      initWidget();
    }
  }
})();
