// Ronaq Assistant — on-store auto-helper for customers.
//
// Gives complete answers instantly (products/services, prices, categories,
// cheapest/best picks, price range, stock, offers + coupon codes, delivery,
// payment, how to order, order tracking, contact admin) from the store's
// REAL data — the same public APIs the storefront uses. It never invents a
// price, a delivery day, or a policy: anything it does not know goes to the
// admin (WhatsApp or leave-a-message).
//
// Understands English, Roman Urdu and Urdu script; replies in English
// (the store language). Same file on both stores; window.RONAQ_ASSISTANT.kind
// picks 'deals' (products with prices, COD) or 'digital' (services, prices
// confirmed on WhatsApp, advance payment).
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
  function waLink(number) {
    // Plain link only — never a prefilled message.
    var n = String(number || WA_FALLBACK).replace(/[^0-9]/g, '');
    if (n.charAt(0) === '0') n = '92' + n.slice(1);
    if (n.length === 10 && n.charAt(0) === '3') n = '92' + n;
    return 'https://wa.me/' + (n || WA_FALLBACK);
  }
  function fmtPrice(n) {
    return 'Rs ' + Number(n).toLocaleString('en-US');
  }
  function fmtPhone(number) {
    var n = String(number || WA_FALLBACK).replace(/[^0-9]/g, '');
    if (n.charAt(0) === '0') n = '92' + n.slice(1);
    if (n.length === 12) return '+' + n.slice(0, 2) + ' ' + n.slice(2, 5) + ' ' + n.slice(5);
    return '+' + n;
  }

  // --- product / service search -------------------------------------------
  var STOP = ['price', 'qeemat', 'kimat', 'keemat', 'rate', 'kitne', 'kitni', 'kitna', 'ka', 'ki', 'ke', 'kya', 'hai', 'he', 'hain', 'mujhe', 'batao', 'bataein', 'bataen', 'chahiye', 'poochni', 'poochna', 'is', 'the', 'a', 'an', 'kia', 'kyaa', 'service', 'product', 'wala', 'wali', 'walay', 'show', 'dikhao', 'list', 'available', 'stock', 'mein', 'me', 'par', 'per', 'aur', 'and', 'please', 'plz', 'قیمت', 'کیا', 'ہے', 'مجھے', 'بتاؤ', 'چاہیے'];
  function findItems(text, items) {
    var words = norm(text).split(' ').filter(function (w) { return w && STOP.indexOf(w) === -1 && !/^\d+$/.test(w); });
    if (!words.length) return [];
    var scored = [];
    items.forEach(function (it) {
      var name = norm(it.name) + ' ' + norm(it.category || '');
      var score = 0;
      words.forEach(function (w) {
        if (name.indexOf(w) !== -1) score += w.length > 3 ? 2 : 1;
      });
      if (score > 0) scored.push({ item: it, score: score });
    });
    scored.sort(function (a, b) { return b.score - a.score; });
    return scored.map(function (s) { return s.item; });
  }
  function itemLine(it, isDeals) {
    if (isDeals) {
      var s = '• ' + it.name + ' — ' + fmtPrice(it.price);
      if (it.old_price && Number(it.old_price) > Number(it.price)) s += ' (was ' + fmtPrice(it.old_price) + ')';
      if (it.stock != null) s += Number(it.stock) > 0 ? ' • In stock: ' + it.stock : ' • Out of stock';
      return s;
    }
    var t = '• ' + it.name;
    if (it.category) t += ' (' + it.category + ')';
    if (it.stock != null && Number(it.stock) <= 0) t += ' • Fully booked right now';
    return t;
  }
  function itemDetail(it, isDeals) {
    if (isDeals) {
      var s = it.name + '\nPrice: ' + fmtPrice(it.price);
      if (it.old_price && Number(it.old_price) > Number(it.price)) s += ' (was ' + fmtPrice(it.old_price) + ')';
      if (it.category) s += '\nCategory: ' + it.category;
      if (it.stock != null) s += '\nStock: ' + (Number(it.stock) > 0 ? it.stock + ' available' : 'out of stock right now');
      s += '\nTo order: tap the 📝 Order button on this product, add it to cart, or message us on WhatsApp.';
      return s;
    }
    var t = it.name;
    if (it.category) t += '\nCategory: ' + it.category;
    if (it.includes) t += '\nIncludes: ' + it.includes;
    if (it.stock != null) t += '\nAvailability: ' + (Number(it.stock) > 0 ? 'available (' + it.stock + ' slots)' : 'fully booked right now');
    t += '\nThe price of this service is confirmed on WhatsApp before the work starts. Payment is in advance (JazzCash/Easypaisa).';
    return t;
  }

  function offerLine(o) {
    var s = '🎉 ' + (o.title || 'Offer');
    if (o.discount_type === 'percent' && o.value) s += ' — ' + o.value + '% OFF';
    else if (o.discount_type === 'fixed' && o.value) s += ' — ' + fmtPrice(o.value) + ' OFF';
    else if (o.discount_type === 'free_delivery') s += ' — FREE delivery';
    if (o.description) s += '\n' + o.description;
    if (o.category && o.category !== 'all') s += '\nOnly for: ' + o.category;
    if (o.status === 'not_started') s += '\nStarts: ' + String(o.start_date || '').slice(0, 10) + ' at 3:00 AM';
    else if (o.code) s += '\nCoupon code: ' + o.code + ' (type it at checkout / in the order form)';
    if (o.end_date) s += '\nValid until: ' + o.end_date;
    return s;
  }

  function helpMenu(isDeals) {
    return 'I can help you with:\n' +
      (isDeals
        ? '• Products, prices and categories\n• Cheapest / best products and price range (like "under Rs 1000")\n• Stock, offers and coupon codes\n• Delivery charges and free delivery\n• Payment (COD, JazzCash, Easypaisa)\n• How to order and track your order\n• Contact the admin'
        : '• Services and categories\n• Best / popular services\n• Offers and coupon codes\n• Payment (advance JazzCash/Easypaisa)\n• How to order and track your order\n• Contact the admin') +
      '\nJust type your question, or tap a button below.';
  }

  // --- the brain: text + context -> reply ----------------------------------
  // ctx: { kind, items, categories, offers, settings, wa }
  // reply: { text, wa: bool, action: 'track-start'|'contact-start'|'contact-options'|null }
  function answerFor(rawText, ctx) {
    var text = norm(rawText);
    var isDeals = ctx.kind ? ctx.kind === 'deals' : IS_DEALS;
    var items = ctx.items || [];
    var categories = ctx.categories || [];
    var offers = ctx.offers || [];
    var settings = ctx.settings || {};
    var storeName = settings.store_name || (isDeals ? 'Ronaq Deals' : 'Ronaq Digital');
    var noun = isDeals ? 'products' : 'services';

    if (!text) return { text: 'Please type something.\n' + helpMenu(isDeals), wa: false };

    if (has(text, ['salam', 'assalam', 'aoa', 'hello', 'hi', 'hey', 'salaam', 'السلام', 'سلام'])) {
      return { text: 'Hello! Welcome to ' + storeName + '. I am Ronaq Assistant — instant answers, any time. 😊\n' + helpMenu(isDeals), wa: false };
    }
    if (has(text, ['aap kon', 'tum kon', 'kon ho', 'assistant', 'robot', 'bot', 'تم کون'])) {
      return { text: 'I am Ronaq Assistant — the store auto-helper. Whether the admin is here or not, I answer instantly from the store\'s real list. For anything I cannot answer, I will connect you to the admin.', wa: false };
    }
    if (has(text, ['shukriya', 'thank', 'thanks', 'shukran', 'jazak', 'شکریہ'])) {
      return { text: 'You are welcome! 😊 Ask if you need anything else, or tap Contact Admin to talk to the admin.', wa: false };
    }
    if (has(text, ['bye', 'allah hafiz', 'khuda hafiz', 'اللہ حافظ'])) {
      return { text: 'Allah Hafiz! Thank you for visiting ' + storeName + '. 😊', wa: false };
    }
    if (has(text, ['help', 'madad', 'menu', 'options', 'kya kar sakte', 'مدد'])) {
      return { text: helpMenu(isDeals), wa: false };
    }

    // Contact admin / leave a message
    if (has(text, ['leave a message', 'message chorna', 'message chhorna', 'msg chorna', 'پیغام چھوڑنا'])) {
      return { text: 'Okay — first, please type your name.', wa: false, action: 'contact-start' };
    }
    if (has(text, ['contact admin', 'admin', 'rabta', 'baat karni', 'baat karna', 'insan', 'human', 'owner', 'malik', 'call', 'phone number', 'whatsapp number', 'number do', 'imran se', 'contact', 'رابطہ', 'ایڈمن', 'نمبر'])) {
      return {
        text: 'You can contact the admin in two ways:\n1. WhatsApp: ' + fmtPhone(settings.store_whatsapp) + ' (fastest reply)\n2. Leave a message here — the admin reads it in the store panel and replies on your phone/WhatsApp.\nTap a button below.',
        wa: false, action: 'contact-options'
      };
    }

    // Order tracking (both stores)
    if (has(text, ['track', 'tracking', 'parcel', 'order kahan', 'order status', 'status', 'pohncha', 'pohanch', 'kab aye', 'kab aaye', 'میرا آرڈر'])) {
      return { text: 'Please type your order number (like ' + (isDeals ? 'SDP-12345678' : 'RDO-12345678') + ').', wa: false, action: 'track-start' };
    }

    // Offers / coupons
    if (has(text, ['offer', 'offers', 'coupon', 'discount', 'sale', 'promo', 'code', 'riayat', 'آفر', 'رعایت', 'کوپن'])) {
      if (!offers.length) {
        return { text: 'There is no active offer on ' + storeName + ' right now. New offers appear on the home screen and I will tell you here. You can also ask the admin on WhatsApp.', wa: true };
      }
      return { text: 'Offers on ' + storeName + ':\n' + offers.map(offerLine).join('\n\n'), wa: false };
    }

    // Categories
    if (has(text, ['categories', 'category', 'types', 'qisam', 'kya kya hai', 'کیٹیگری'])) {
      var cats = categories.slice();
      if (!cats.length) {
        items.forEach(function (it) { if (it.category && cats.indexOf(it.category) === -1) cats.push(it.category); });
      }
      if (!cats.length) return { text: 'The list is not loading right now — please ask the admin on WhatsApp.', wa: true };
      var lines = cats.map(function (c) {
        var n = items.filter(function (it) { return it.category === c; }).length;
        return '• ' + c + (n ? ' (' + n + ' ' + noun + ')' : '');
      });
      return { text: storeName + ' categories:\n' + lines.join('\n') + '\nType a category name and I will show its ' + noun + '.', wa: false };
    }

    // Cheapest / most expensive / best
    if (has(text, ['cheapest', 'sasta', 'sasti', 'sab se sasta', 'sab se sasti', 'low price', 'kam qeemat', 'سستا', 'سب سے سستا'])) {
      if (!isDeals) return { text: 'Service prices depend on the work and are confirmed on WhatsApp, so there is no fixed cheapest list. Tell me the service you need, or ask the admin for the best price.', wa: true };
      if (!items.length) return { text: 'The product list is not loading right now — please ask the admin on WhatsApp.', wa: true };
      var cheap = items.slice().sort(function (a, b) { return Number(a.price) - Number(b.price); }).slice(0, 5);
      return { text: 'Cheapest products on ' + storeName + ':\n' + cheap.map(function (it) { return itemLine(it, true); }).join('\n'), wa: false };
    }
    if (has(text, ['expensive', 'mehnga', 'mehngi', 'sab se mehnga', 'premium', 'مہنگا'])) {
      if (!isDeals) return { text: 'Service prices depend on the work and are confirmed on WhatsApp. Tell me the service you need and the admin will give the full price before starting.', wa: true };
      if (!items.length) return { text: 'The product list is not loading right now — please ask the admin on WhatsApp.', wa: true };
      var exp = items.slice().sort(function (a, b) { return Number(b.price) - Number(a.price); }).slice(0, 5);
      return { text: 'Premium products on ' + storeName + ':\n' + exp.map(function (it) { return itemLine(it, true); }).join('\n'), wa: false };
    }
    if (has(text, ['best', 'top', 'popular', 'recommend', 'suggest', 'acha', 'achi', 'behtreen', 'بہترین'])) {
      if (!items.length) return { text: 'The list is not loading right now — please ask the admin on WhatsApp.', wa: true };
      var best = items.filter(function (it) { return it.best || /best|popular|hot|sale/i.test(String(it.tag || '')); });
      if (!best.length && isDeals) {
        best = items.filter(function (it) { return it.old_price && Number(it.old_price) > Number(it.price); })
          .sort(function (a, b) { return (Number(b.old_price) - Number(b.price)) - (Number(a.old_price) - Number(a.price)); });
      }
      if (!best.length) best = items.slice(0, 5);
      return { text: 'Best picks on ' + storeName + ':\n' + best.slice(0, 5).map(function (it) { return itemLine(it, isDeals); }).join('\n') +
        (isDeals ? '' : '\nPrices are confirmed on WhatsApp.'), wa: false };
    }

    // Price range (deals): "under 1000", "1000 se kam", "500 to 2000", "2000 se zyada"
    var nums = (text.match(/\d[\d,]*/g) || []).map(function (n) { return parseInt(n.replace(/,/g, ''), 10); }).filter(function (n) { return n >= 50; });
    var rangeWords = has(text, ['under', 'below', 'less', 'kam', 'tak', 'budget', 'range', 'between', 'above', 'over', 'zyada', 'se kam', 'se zyada', 'کم', 'زیادہ']);
    if (nums.length && rangeWords) {
      if (!isDeals) return { text: 'Service prices are confirmed on WhatsApp, so I cannot filter by budget here. Tell the admin your budget on WhatsApp and he will suggest the best option.', wa: true };
      if (!items.length) return { text: 'The product list is not loading right now — please ask the admin on WhatsApp.', wa: true };
      var lo = 0, hi = Infinity, label = '';
      if (nums.length >= 2) { lo = Math.min(nums[0], nums[1]); hi = Math.max(nums[0], nums[1]); label = 'between ' + fmtPrice(lo) + ' and ' + fmtPrice(hi); }
      else if (has(text, ['above', 'over', 'zyada', 'se zyada', 'زیادہ'])) { lo = nums[0]; label = 'above ' + fmtPrice(lo); }
      else { hi = nums[0]; label = 'under ' + fmtPrice(hi); }
      var inRange = items.filter(function (it) { return Number(it.price) >= lo && Number(it.price) <= hi; })
        .sort(function (a, b) { return Number(a.price) - Number(b.price); });
      if (!inRange.length) return { text: 'No product is ' + label + ' right now. Type "cheapest" to see the lowest prices, or ask the admin on WhatsApp.', wa: true };
      return { text: inRange.length + (inRange.length === 1 ? ' product ' : ' products ') + label + ':\n' + inRange.slice(0, 8).map(function (it) { return itemLine(it, true); }).join('\n') +
        (inRange.length > 8 ? '\n…and ' + (inRange.length - 8) + ' more on the store page.' : ''), wa: false };
    }

    // Delivery charges
    if (has(text, ['delivery', 'dc', 'charges', 'charge', 'fee', 'deliver', 'free delivery', 'ڈیلیوری'])) {
      if (!isDeals) return { text: 'These are digital services — there is no delivery charge. The service is provided online/on WhatsApp after advance payment.', wa: false };
      var min = parseInt(settings.free_delivery_min, 10) || 5000;
      var fees = settings.delivery_fees || {};
      var cities = Object.keys(fees).filter(function (c) { return c !== 'default'; });
      for (var i = 0; i < cities.length; i++) {
        if (text.indexOf(norm(cities[i])) !== -1) {
          return { text: 'Delivery charges in ' + cities[i] + ' are ' + fmtPrice(fees[cities[i]]) + '.\nDelivery is FREE on orders of ' + fmtPrice(min) + ' or more, anywhere in Pakistan.', wa: false };
        }
      }
      var flat = parseInt(settings.delivery_charge, 10) || parseInt(fees.default, 10) || 200;
      var t = 'Delivery charges: ' + fmtPrice(flat) + ' flat' + (cities.length ? ' (some cities differ — type your city name)' : '') +
        '.\nDelivery is FREE on orders of ' + fmtPrice(min) + ' or more.\nWe deliver all across Pakistan from ' + (settings.store_city || 'Mailsi, Punjab') + '.';
      return { text: t, wa: false };
    }
    if (has(text, ['kitne din', 'din mein', 'kab milega', 'delivery time', 'der', 'late'])) {
      return { text: isDeals
        ? 'Delivery time depends on your city. The admin confirms the exact time on WhatsApp after you order.'
        : 'Work time depends on the job. The admin confirms the time on WhatsApp before starting.', wa: true };
    }

    // Payment
    if (has(text, ['payment', 'pay', 'paisa', 'paise', 'cod', 'cash', 'jazzcash', 'easypaisa', 'advance', 'online pay', 'ادائیگی'])) {
      if (isDeals) {
        var ways = [];
        if (settings.pay_cod !== 'no') ways.push('Cash on Delivery (COD) — pay when your parcel arrives');
        if (settings.pay_jazzcash !== 'no') ways.push('JazzCash');
        if (settings.pay_easypaisa !== 'no') ways.push('Easypaisa');
        return { text: 'Payment methods on ' + storeName + ':\n• ' + ways.join('\n• ') +
          '\nFor JazzCash/Easypaisa you will get the payment number on WhatsApp after ordering. There is no online card payment.', wa: false };
      }
      return { text: 'Digital services are paid in advance:\n• 50% advance to start the work\n• 50% when the work is delivered\nPayment by JazzCash or Easypaisa — you will get the number on WhatsApp. There is no Cash on Delivery for digital services.', wa: false };
    }

    // How to order
    if (has(text, ['order', 'kharid', 'buy', 'lena', 'mangwana', 'kaise order', 'order kaise', 'آرڈر'])) {
      if (isDeals) {
        return { text: 'How to order on ' + storeName + ':\n1. Tap the 📝 Order button on any product (or Add to Cart).\n2. Fill your name, phone, city and address, and choose COD / JazzCash / Easypaisa.\n3. You get an order number (like SDP-12345678) — the admin confirms your order on WhatsApp.\n4. Pay cash when the parcel arrives (COD), or by JazzCash/Easypaisa.\nYou can also order directly on WhatsApp: ' + fmtPhone(settings.store_whatsapp) + '.', wa: false };
      }
      return { text: 'How to order on ' + storeName + ':\n1. Tap the 📝 Order button on any service (or Add to List).\n2. Fill your name and phone number.\n3. You get an order number (like RDO-12345678) — the admin confirms details and price on WhatsApp.\n4. Pay 50% advance (JazzCash/Easypaisa), work starts, pay the rest on delivery.\nYou can also order directly on WhatsApp: ' + fmtPhone(settings.store_whatsapp) + '.', wa: false };
    }

    // Returns
    if (has(text, ['return', 'wapas', 'exchange', 'badal', 'refund', 'damaged', 'wrong', 'واپسی'])) {
      if (isDeals) return { text: 'If a product arrives damaged or wrong, contact the admin on WhatsApp within 7 days of delivery with a photo and your order number — it will be sorted out.', wa: true };
      return { text: 'For any problem with a service, contact the admin on WhatsApp with your order number — he will help you.', wa: true };
    }

    // Timings / location
    if (has(text, ['timing', 'timings', 'khula', 'open', 'band', 'kitne baje', 'location', 'address', 'kahan hai', 'shop kahan', 'پتہ'])) {
      return { text: storeName + ' is an online store based in ' + (settings.store_city || 'Mailsi, District Vehari, Punjab') + '.\nYou can order 24 hours a day on this website.' +
        (isDeals ? ' Delivery is all across Pakistan.' : ' Support: Mon–Sat, 9am–9pm (PKT).') +
        '\nWhatsApp: ' + fmtPhone(settings.store_whatsapp) + '.', wa: false };
    }

    // Show all / category items
    var catMatch = null;
    var queryWords = text.split(' ').filter(function (w) { return w && STOP.indexOf(w) === -1 && w !== 'products' && w !== 'services'; });
    categories.concat(items.map(function (it) { return it.category; })).forEach(function (c) {
      if (!c || catMatch) return;
      var catWords = norm(c).split(' ');
      if (queryWords.length && queryWords.every(function (w) { return catWords.indexOf(w) !== -1; })) catMatch = c;
    });
    if (catMatch) {
      var inCat = items.filter(function (it) { return it.category === catMatch; });
      if (inCat.length) {
        return { text: catMatch + ' — ' + inCat.length + ' ' + (inCat.length === 1 ? noun.slice(0, -1) : noun) + ':\n' + inCat.slice(0, 8).map(function (it) { return itemLine(it, isDeals); }).join('\n') +
          (inCat.length > 8 ? '\n…and ' + (inCat.length - 8) + ' more in the ' + catMatch + ' section on the store page.' : '') +
          (isDeals ? '' : '\nPrices are confirmed on WhatsApp.'), wa: false };
      }
    }
    if (has(text, ['products', 'services', 'show products', 'show services', 'sab dikhao', 'all', 'list dikhao'])) {
      if (!items.length) return { text: 'The list is not loading right now — please ask the admin on WhatsApp.', wa: true };
      var cats2 = [];
      items.forEach(function (it) { if (it.category && cats2.indexOf(it.category) === -1) cats2.push(it.category); });
      return { text: storeName + ' has ' + items.length + ' ' + noun + ' in ' + cats2.length + ' categories:\n' +
        cats2.map(function (c) { return '• ' + c + ' (' + items.filter(function (it) { return it.category === c; }).length + ')'; }).join('\n') +
        '\nType a category or a ' + (isDeals ? 'product' : 'service') + ' name and I will show full details.', wa: false };
    }

    // Stock (general or specific)
    if (has(text, ['stock', 'available hai', 'mil jayega', 'اسٹاک'])) {
      var foundStock = findItems(text, items);
      if (foundStock.length) return { text: itemDetail(foundStock[0], isDeals), wa: false };
      if (items.length) {
        var inStock = items.filter(function (it) { return it.stock == null || Number(it.stock) > 0; }).length;
        return { text: inStock + ' of ' + items.length + ' ' + noun + ' are available right now. Type a name and I will check its exact stock.', wa: false };
      }
    }

    // Price / item search
    var wantsPrice = has(text, ['price', 'qeemat', 'kimat', 'keemat', 'rate', 'kitne ka', 'kitni ki', 'kitna ka', 'قیمت']);
    var found = findItems(text, items);
    if (found.length) {
      if (found.length === 1 || (found.length > 1 && norm(found[0].name).indexOf(norm(text).split(' ')[0]) !== -1 && wantsPrice)) {
        return { text: itemDetail(found[0], isDeals), wa: !isDeals };
      }
      return { text: 'Here is what I found:\n' + found.slice(0, 5).map(function (it) { return itemLine(it, isDeals); }).join('\n') +
        '\nType the full name for complete details.' + (isDeals ? '' : '\nPrices are confirmed on WhatsApp.'), wa: false };
    }
    if (wantsPrice) {
      if (!items.length) return { text: 'The list is not loading right now — please ask the price from the admin on WhatsApp.', wa: true };
      return { text: isDeals
        ? 'Which product price do you need? Type the product name, like "earbuds" or "watch". You can also type "cheapest" or "under Rs 1000".'
        : 'Which service do you need? Type the service name, like "video editing" or "logo". The exact price is confirmed on WhatsApp before work starts.', wa: false };
    }

    // Fallback — complete help + admin options, never a dead end
    return {
      text: 'I could not understand that fully. ' + helpMenu(isDeals) + '\nOr contact the admin directly:',
      wa: false, action: 'contact-options'
    };
  }

  function trackStatusText(status) {
    var s = String(status || '').toLowerCase();
    if (s === 'delivered') return 'Your order has been delivered. ✅';
    if (s === 'shipped' || s === 'dispatched') return 'Your order has been dispatched — it is on its way. 🚚';
    if (s === 'confirmed') return 'Your order is confirmed. 👍';
    if (s === 'in progress') return 'Your work is in progress. 🎬';
    if (s === 'cancelled') return 'Your order has been cancelled.';
    return 'Your order has been received and is being prepared. ⏳';
  }

  // --- widget (browser only) -------------------------------------------------
  function initWidget() {
    var css = [
      '.ra-btn{position:fixed;right:16px;bottom:84px;z-index:65;width:56px;height:56px;border-radius:50%;background:var(--navy,#0a1f44);border:2px solid var(--gold,#d4af37);color:#fff;font-size:26px;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 4px 14px rgba(0,0,0,.3)}',
      '.ra-panel{position:fixed;right:16px;bottom:152px;z-index:80;width:min(360px,calc(100vw - 32px));height:min(520px,calc(100vh - 240px));background:#fff;border-radius:14px;box-shadow:0 8px 30px rgba(0,0,0,.3);display:none;flex-direction:column;overflow:hidden;border:1px solid #e5e7eb}',
      '.ra-panel.open{display:flex}',
      '.ra-head{background:var(--navy,#0a1f44);color:#fff;padding:12px 14px;display:flex;justify-content:space-between;align-items:center}',
      '.ra-head b{font-size:15px}.ra-head span{display:block;font-size:12px;color:var(--gold,#d4af37)}',
      '.ra-close{background:none;border:none;color:#fff;font-size:18px;cursor:pointer}',
      '.ra-body{flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:8px;background:#f8fafc}',
      '.ra-msg{max-width:88%;padding:8px 11px;border-radius:12px;font-size:14px;line-height:1.5;white-space:pre-line}',
      '.ra-bot{background:#fff;border:1px solid #e5e7eb;align-self:flex-start}',
      '.ra-user{background:var(--navy,#0a1f44);color:#fff;align-self:flex-end}',
      '.ra-wa{display:inline-block;margin-top:6px;background:#25d366;color:#fff;text-decoration:none;font-size:13px;padding:6px 10px;border-radius:999px}',
      '.ra-act{display:inline-block;margin-top:6px;margin-left:6px;background:#fff;color:var(--navy,#0a1f44);border:1px solid var(--gold,#d4af37);font-size:13px;padding:6px 10px;border-radius:999px;cursor:pointer}',
      '.ra-chips{display:flex;flex-wrap:wrap;gap:6px;padding:8px;border-top:1px solid #e5e7eb;background:#fff}',
      '.ra-chips button{border:1px solid var(--gold,#d4af37);background:#fff;color:var(--navy,#0a1f44);border-radius:999px;padding:5px 10px;font-size:12px;cursor:pointer}',
      '.ra-input{display:flex;gap:6px;padding:8px;border-top:1px solid #e5e7eb;background:#fff}',
      '.ra-input input{flex:1;border:1px solid #d1d5db;border-radius:999px;padding:8px 12px;font-size:16px;outline:none}',
      '.ra-input button{border:none;background:var(--gold,#d4af37);color:var(--navy,#0a1f44);border-radius:999px;padding:8px 14px;font-size:14px;font-weight:700;cursor:pointer}',
      '@media (max-width: 768px){.ra-btn{bottom:144px}.ra-panel{left:0;right:0;bottom:0;width:auto;height:min(72vh,540px);height:min(72dvh,540px);border-radius:14px 14px 0 0}}'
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
      '<div class="ra-head"><div><b>Ronaq Assistant</b><span>Online — instant complete answers</span></div>' +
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

    var ctx = { kind: KIND, items: [], categories: [], offers: [], settings: {}, wa: waLink() };
    var dataPromise = null;
    var pending = null; // 'track-number'|'track-phone'|'contact-name'|'contact-phone'|'contact-msg'
    var pendingData = {};
    var greeted = false;

    function loadData() {
      if (dataPromise) return dataPromise;
      var itemUrl = IS_DEALS ? '/api/products' : '/api/services';
      var itemKey = IS_DEALS ? 'products' : 'services';
      dataPromise = Promise.all([
        fetch(itemUrl).then(function (r) { return r.json(); }).catch(function () { return {}; }),
        fetch('/api/public-settings').then(function (r) { return r.json(); }).catch(function () { return {}; }),
        fetch('/api/offers').then(function (r) { return r.json(); }).catch(function () { return {}; })
      ]).then(function (res) {
        ctx.items = res[0][itemKey] || [];
        ctx.categories = res[0].categories || [];
        ctx.settings = res[1] || {};
        ctx.offers = (res[2] && res[2].offers) || [];
        ctx.wa = waLink(ctx.settings.store_whatsapp);
        return ctx;
      });
      return dataPromise;
    }

    function addMsg(text, who, opts) {
      opts = opts || {};
      var div = document.createElement('div');
      div.className = 'ra-msg ra-' + who;
      div.textContent = text;
      if (opts.wa || opts.contactOptions) {
        var a = document.createElement('a');
        a.className = 'ra-wa';
        a.href = ctx.wa;
        a.target = '_blank';
        a.rel = 'noopener';
        a.textContent = '💬 WhatsApp Admin';
        div.appendChild(document.createElement('br'));
        div.appendChild(a);
      }
      if (opts.contactOptions) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'ra-act';
        b.textContent = '✉️ Leave a Message';
        b.addEventListener('click', function () {
          pending = 'contact-name';
          addMsg('Leave a message', 'user', {});
          reply('Okay — first, please type your name.', {});
        });
        div.appendChild(b);
      }
      body.appendChild(div);
      body.scrollTop = body.scrollHeight;
    }

    function chips() {
      var list = IS_DEALS
        ? ['🛍️ Products', '🎉 Offers', '🚚 Delivery', '💳 Payment', '📦 Track order', '👤 Contact Admin']
        : ['✦ Services', '🎉 Offers', '💳 Payment', '📦 Track order', '👤 Contact Admin'];
      chipsRow.innerHTML = '';
      list.forEach(function (c) {
        var b = document.createElement('button');
        b.type = 'button';
        b.textContent = c;
        b.addEventListener('click', function () { send(c.replace(/^[^\w]+/, '').trim()); });
        chipsRow.appendChild(b);
      });
    }

    function greet() {
      if (greeted) return;
      greeted = true;
      loadData();
      addMsg('Hello! I am Ronaq Assistant — instant complete answers from the real store list: ' +
        (IS_DEALS ? 'products, prices, stock, offers, delivery, payment, order tracking' : 'services, offers, payment, order tracking') +
        '. You can write in English, Roman Urdu or Urdu. For anything else, tap Contact Admin.', 'bot', {});
      chips();
    }

    function reply(text, opts) {
      setTimeout(function () { addMsg(text, 'bot', opts || {}); }, 250);
    }

    function send(raw) {
      var text = String(raw || '').trim();
      if (!text) return;
      addMsg(text, 'user', {});
      input.value = '';

      if (pending === 'track-number') {
        var m = text.toUpperCase().match(/[A-Z]{3}-[0-9]+/);
        pendingData.number = m ? m[0] : text.toUpperCase().replace(/\s+/g, '');
        pending = 'track-phone';
        reply('Now type your phone number (the number you ordered with).', {});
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
              reply('No order was found for this number and phone — please check the order number and type it again, or contact the admin.', { contactOptions: true });
              return;
            }
            var o = res.j.order;
            if (IS_DEALS) {
              var items = (o.items || []).map(function (it) { return '• ' + it.name + ' x' + it.quantity; }).join('\n');
              reply('Order ' + o.order_number + ':\n' + trackStatusText(o.status) + '\nTotal: ' + fmtPrice(o.total) + (items ? '\n' + items : ''), {});
            } else {
              reply('Order ' + o.order_number + ':\n' + trackStatusText(o.status) + '\nService: ' + (o.service_name || '') +
                '\nPayment: ' + (o.payment_status || '') + ' (' + (o.payment_method || '') + ')', {});
            }
          })
          .catch(function () { reply('Tracking is not working right now — please contact the admin.', { contactOptions: true }); });
        return;
      }
      if (pending === 'contact-name') {
        pendingData.name = text.slice(0, 80);
        pending = 'contact-phone';
        reply('Thank you ' + pendingData.name + '! Now type your phone / WhatsApp number (or type "skip").', {});
        return;
      }
      if (pending === 'contact-phone') {
        pendingData.phone = /skip/i.test(text) ? '' : text.replace(/[^0-9+]/g, '').slice(0, 20);
        pending = 'contact-msg';
        reply('Now type your message for the admin.', {});
        return;
      }
      if (pending === 'contact-msg') {
        pending = null;
        fetch('/api/contact', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: pendingData.name, phone: pendingData.phone || '', message: text.slice(0, 1000) })
        }).then(function (r) {
          reply(r.ok
            ? 'Thank you! Your message has reached the admin — he will reply on your phone/WhatsApp.'
            : 'Your message could not be saved — please contact the admin on WhatsApp.', r.ok ? {} : { wa: true });
        }).catch(function () { reply('Your message could not be saved — please contact the admin on WhatsApp.', { wa: true }); });
        return;
      }

      loadData().then(function () {
        var r = answerFor(text, ctx);
        if (r.action === 'track-start') pending = 'track-number';
        if (r.action === 'contact-start') pending = 'contact-name';
        reply(r.text, { wa: r.wa, contactOptions: r.action === 'contact-options' });
      });
    }

    // Keep the chat above the phone keyboard (see store pages' viewport meta).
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

    // "Contact Admin" buttons anywhere on the page open the assistant
    // straight at the contact options.
    document.addEventListener('click', function (e) {
      var t = e.target && e.target.closest ? e.target.closest('[data-contact-admin]') : null;
      if (!t) return;
      e.preventDefault();
      if (!panel.classList.contains('open')) { panel.classList.add('open'); greet(); fitPanel(); }
      loadData().then(function () {
        var r = answerFor('contact admin', ctx);
        reply(r.text, { contactOptions: true });
      });
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { answerFor: answerFor, waLink: waLink, findItems: findItems, trackStatusText: trackStatusText };
  }
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initWidget);
    } else {
      initWidget();
    }
  }
})();
