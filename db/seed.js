// Ronaq Deals - seed the 76 live products (prices, images and categories exactly
// as shown on the live store). Run once after creating the tables and running
// migrations/002-whatsapp-and-services.sql:  npm run seed   (or: node db/seed.js)
// Safe to run again: products are matched by name and updated, never duplicated.
// No demo products, no fake reviews and no coupon codes are created here.
//
// Prices: the 57 original products are Markaz price + 20%; the 19 abaya/hijab
// products (IDs 61-79 on the live store) are Markaz price + 10%. The 'old' price
// is the strikethrough price shown on the live store (the 19 new products have none).
// Stock is the live store's stock. whatsapp_enabled defaults to TRUE for every
// product - the admin can switch any product's WhatsApp button off in the panel.

require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
});

const PRODUCTS = [
  {
    "name": "Pro Wireless Earbuds with Charging Case",
    "description": "Bluetooth 5.3 earbuds with clear sound, ENC mic for calls and up to 24 hours total playtime with the charging case.",
    "price": 923,
    "old_price": 3999,
    "tag": "best",
    "category": "Electronics",
    "image": "/images/p-fb162b5973dd.jpg",
    "stock": 24,
    "whatsapp_enabled": true
  },
  {
    "name": "Smart Watch — Fitness & Call Edition",
    "description": "AMOLED-style display, heart-rate and step tracking, Bluetooth calling and 7-day battery. Strap and charger included.",
    "price": 2100,
    "old_price": 5999,
    "tag": "best",
    "category": "Electronics",
    "image": "/images/p-f59e1f568bd9.jpg",
    "stock": 15,
    "whatsapp_enabled": true
  },
  {
    "name": "Men's Casual Sneakers — Lightweight",
    "description": "Comfortable everyday sneakers with soft sole and breathable upper. Sizes UK 6–11 available — mention your size in the order notes.",
    "price": 1919,
    "old_price": 4200,
    "tag": "deal",
    "category": "Fashion",
    "image": "/images/p-3eb01290cf0e.jpg",
    "stock": 30,
    "whatsapp_enabled": true
  },
  {
    "name": "Fast-Charge Power Bank 20000mAh",
    "description": "20000mAh power bank with fast charging, dual USB + Type-C output and LED battery indicator. Charges most phones 3–4 times.",
    "price": 2424,
    "old_price": 4800,
    "tag": "best",
    "category": "Mobile Accessories",
    "image": "/images/p-d940269acec1.jpg",
    "stock": 40,
    "whatsapp_enabled": true
  },
  {
    "name": "Complete Skincare Gift Set",
    "description": "Cleanser, serum, moisturiser and more in one gift-ready set. Suitable for daily routine for all skin types.",
    "price": 2238,
    "old_price": 2999,
    "tag": "new",
    "category": "Beauty & Personal Care",
    "image": "/images/p-375c4416d30d.jpg",
    "stock": 20,
    "whatsapp_enabled": true
  },
  {
    "name": "Soft Teddy Bear — Gift Edition",
    "description": "Soft, huggable teddy bear with satin bow — a favourite gift for kids and special occasions.",
    "price": 1283,
    "old_price": 2200,
    "tag": "featured",
    "category": "Toys & Gifts",
    "image": "/images/p-6e20a5d52f9e.jpg",
    "stock": 25,
    "whatsapp_enabled": true
  },
  {
    "name": "Laptop Backpack with USB Port",
    "description": "Padded 15.6-inch laptop backpack with USB charging port, multiple pockets and water-resistant fabric.",
    "price": 1454,
    "old_price": 4500,
    "tag": "new",
    "category": "Other Products",
    "image": "/images/p-6d53c477c305.webp",
    "stock": 12,
    "whatsapp_enabled": true
  },
  {
    "name": "Professional High-Speed Blender",
    "description": "Professional high-speed blender with a sound-reducing cover and large jar — smoothies, shakes and crushing in seconds. Exactly as shown in the photo.",
    "price": 8820,
    "old_price": 8999,
    "tag": "best",
    "category": "Home & Kitchen",
    "image": "/images/p-2687908e928b.jpg",
    "stock": 10,
    "whatsapp_enabled": true
  },
  {
    "name": "Professional Hair Dryer 2200W",
    "description": "2200W dryer with 2 speed and 3 heat settings plus cool-shot button. Concentrator nozzle included.",
    "price": 2496,
    "old_price": 3600,
    "tag": "deal",
    "category": "Beauty & Personal Care",
    "image": "/images/p-9c35582d62d9.webp",
    "stock": 16,
    "whatsapp_enabled": true
  },
  {
    "name": "Women's Embroidered 3-Piece Suit — Sage & Black",
    "description": "Embroidered 3-piece suit exactly as shown: sage-green kurta with gold embroidery, black embroidered trouser and black dupatta with gold border. Size confirmed from your order notes before dispatch.",
    "price": 4560,
    "old_price": 5500,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-80a1d0052f0f.jpg",
    "stock": 14,
    "whatsapp_enabled": true
  },
  {
    "name": "Bluetooth Speaker — Bass Edition",
    "description": "Portable Bluetooth speaker with deep bass, FM radio and memory-card support.",
    "price": 1464,
    "old_price": 4100,
    "tag": "featured",
    "category": "Electronics",
    "image": "/images/p-b26f3167d4c4.webp",
    "stock": 22,
    "whatsapp_enabled": true
  },
  {
    "name": "Non-Stick Cookware Set — Pots & Pans with Lids",
    "description": "Black non-stick cookware set exactly as shown — cooking pots with glass lids and frying pans for everyday Pakistani cooking.",
    "price": 3540,
    "old_price": 11500,
    "tag": "deal",
    "category": "Home & Kitchen",
    "image": "/images/p-6a78784ba75c.jpg",
    "stock": 6,
    "whatsapp_enabled": true
  },
  {
    "name": "Kids Remote-Control Car",
    "description": "Remote-control sports car with hand controller, exactly as shown in the photo.",
    "price": 5603,
    "old_price": 3000,
    "tag": "new",
    "category": "Toys & Gifts",
    "image": "/images/p-63b729b79c5f.webp",
    "stock": 20,
    "whatsapp_enabled": true
  },
  {
    "name": "Yoga & Exercise Mat — 6mm",
    "description": "Anti-slip 6mm exercise mat, exactly as shown in the photo. Easy to roll and store.",
    "price": 2483,
    "old_price": 2000,
    "tag": "featured",
    "category": "Sports & Fitness",
    "image": "/images/p-c6d9d977ced6.webp",
    "stock": 28,
    "whatsapp_enabled": true
  },
  {
    "name": "Wireless Headphones",
    "description": "Comfortable over-ear wireless headphones with Bluetooth, soft cushioned earcups and long battery life for music and calls.",
    "price": 1463,
    "old_price": 5499,
    "tag": "best",
    "category": "Electronics",
    "image": "/images/p-24d923f69ee4.jpg",
    "stock": 26,
    "whatsapp_enabled": true
  },
  {
    "name": "Men's Casual T-Shirt",
    "description": "Soft, breathable everyday t-shirt with a regular fit, exactly as shown in the photo. Size confirmed from your order notes before dispatch.",
    "price": 707,
    "old_price": 1999,
    "tag": "featured",
    "category": "Fashion",
    "image": "/images/p-915cca5efaa9.jpg",
    "stock": 45,
    "whatsapp_enabled": true
  },
  {
    "name": "Men's Stylish Watch",
    "description": "Classic analog men's watch with metal strap, black dial and day-date display, exactly as shown in the photo.",
    "price": 2759,
    "old_price": 3800,
    "tag": "best",
    "category": "Fashion",
    "image": "/images/p-95bee0f20d34.webp",
    "stock": 20,
    "whatsapp_enabled": true
  },
  {
    "name": "Women's Handbag",
    "description": "Elegant women's handbag with sturdy handles and roomy compartments for daily use, exactly as shown in the photo.",
    "price": 2999,
    "old_price": 4200,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-0cdab6090bc7.jpg",
    "stock": 18,
    "whatsapp_enabled": true
  },
  {
    "name": "Premium Sunglasses",
    "description": "Stylish sunglasses with UV-protection lenses and a premium metal frame, exactly as shown in the photo.",
    "price": 1104,
    "old_price": 2600,
    "tag": "deal",
    "category": "Fashion",
    "image": "/images/p-5cdf31bd42fc.webp",
    "stock": 30,
    "whatsapp_enabled": true
  },
  {
    "name": "Men's Sports Shoes",
    "description": "Cushioned running and training shoes with breathable mesh upper. Size confirmed from your order notes before dispatch.",
    "price": 1283,
    "old_price": 5200,
    "tag": "deal",
    "category": "Fashion",
    "image": "/images/p-edb41a6d0e0f.webp",
    "stock": 25,
    "whatsapp_enabled": true
  },
  {
    "name": "Women's Fashion Sandals",
    "description": "Elegant women's sandals with decorative straps and a comfortable low heel, exactly as shown in the photo. Size confirmed from your order notes.",
    "price": 1224,
    "old_price": 2999,
    "tag": "featured",
    "category": "Fashion",
    "image": "/images/p-1da7d23b3468.jpg",
    "stock": 22,
    "whatsapp_enabled": true
  },
  {
    "name": "Facial Cleansing Brush",
    "description": "Rechargeable electric facial cleansing brush with soft bristles for deep, gentle daily cleansing. Charging stand included.",
    "price": 3683,
    "old_price": 2200,
    "tag": "new",
    "category": "Beauty & Personal Care",
    "image": "/images/p-289cecb809cc.webp",
    "stock": 28,
    "whatsapp_enabled": true
  },
  {
    "name": "Hair Straightener",
    "description": "Fast-heating hair straightener with smooth ceramic plates for silky, frizz-free styling at home, exactly as shown in the photo.",
    "price": 3318,
    "old_price": 3500,
    "tag": "deal",
    "category": "Beauty & Personal Care",
    "image": "/images/p-ab9073d9eaed.webp",
    "stock": 16,
    "whatsapp_enabled": true
  },
  {
    "name": "Makeup Brush Set",
    "description": "Complete makeup brush set with soft synthetic bristles for powder, foundation, blush and eye makeup.",
    "price": 864,
    "old_price": 1800,
    "tag": "featured",
    "category": "Beauty & Personal Care",
    "image": "/images/p-112d1adcafd4.jpg",
    "stock": 35,
    "whatsapp_enabled": true
  },
  {
    "name": "Electric Hair Trimmer",
    "description": "Cordless rechargeable hair trimmer and clipper for home haircuts and beard trimming, exactly as shown in the photo.",
    "price": 1344,
    "old_price": 3200,
    "tag": "best",
    "category": "Beauty & Personal Care",
    "image": "/images/p-cb9a0983a47a.jpg",
    "stock": 24,
    "whatsapp_enabled": true
  },
  {
    "name": "Skincare Organizer",
    "description": "Clear dust-proof skincare and cosmetics organizer with drawers — keeps bottles, jars and brushes neat on your dressing table.",
    "price": 1896,
    "old_price": 2700,
    "tag": "new",
    "category": "Beauty & Personal Care",
    "image": "/images/p-c5894301c339.jpg",
    "stock": 19,
    "whatsapp_enabled": true
  },
  {
    "name": "Electric Vegetable Chopper",
    "description": "Electric food chopper with sharp stainless blades — chops vegetables, onions and garlic in seconds, exactly as shown in the photo.",
    "price": 5052,
    "old_price": 3999,
    "tag": "deal",
    "category": "Home & Kitchen",
    "image": "/images/p-517423267a55.jpg",
    "stock": 21,
    "whatsapp_enabled": true
  },
  {
    "name": "Stainless Steel Water Bottle",
    "description": "1 litre stainless steel bottle that keeps water cold or hot for hours. Leak-proof cap, ideal for office, gym and travel.",
    "price": 1919,
    "old_price": 1800,
    "tag": "featured",
    "category": "Home & Kitchen",
    "image": "/images/p-b6eb93308c29.webp",
    "stock": 40,
    "whatsapp_enabled": true
  },
  {
    "name": "Digital Kitchen Scale",
    "description": "Accurate digital kitchen scale with LCD display for weighing flour, spices and ingredients while cooking and baking.",
    "price": 2724,
    "old_price": 2300,
    "tag": "new",
    "category": "Home & Kitchen",
    "image": "/images/p-c95d01f55ef2.jpg",
    "stock": 32,
    "whatsapp_enabled": true
  },
  {
    "name": "Non-Stick Frying Pan",
    "description": "Non-stick frying pan with an easy-clean coating and comfortable handle — perfect for eggs, parathas and everyday frying.",
    "price": 792,
    "old_price": 2800,
    "tag": "deal",
    "category": "Home & Kitchen",
    "image": "/images/p-528f9d86e763.jpg",
    "stock": 15,
    "whatsapp_enabled": true
  },
  {
    "name": "LED Table Lamp",
    "description": "Modern LED table lamp with bright, eye-friendly light for study, office desk and bedside use, exactly as shown in the photo.",
    "price": 1283,
    "old_price": 3400,
    "tag": "featured",
    "category": "Home & Kitchen",
    "image": "/images/p-4b38971d342c.webp",
    "stock": 17,
    "whatsapp_enabled": true
  },
  {
    "name": "Mini Portable Fan",
    "description": "Rechargeable mini handheld fan with multiple speed settings — handy for home, office, travel and load-shedding hours.",
    "price": 1016,
    "old_price": 2500,
    "tag": "new",
    "category": "Home & Kitchen",
    "image": "/images/p-3d521c2ba225.webp",
    "stock": 29,
    "whatsapp_enabled": true
  },
  {
    "name": "Mobile Phone Holder",
    "description": "Adjustable foldable desk phone stand for video calls, online classes and watching videos hands-free, exactly as shown in the photo.",
    "price": 623,
    "old_price": 1400,
    "tag": "featured",
    "category": "Mobile Accessories",
    "image": "/images/p-c0131a218436.jpg",
    "stock": 50,
    "whatsapp_enabled": true
  },
  {
    "name": "Fast Charging USB Cable",
    "description": "Durable fast-charging USB Type-C cable for quick charging and data transfer. Length and connector: mention in the order notes.",
    "price": 743,
    "old_price": 1100,
    "tag": "deal",
    "category": "Mobile Accessories",
    "image": "/images/p-3f2fba939b25.webp",
    "stock": 60,
    "whatsapp_enabled": true
  },
  {
    "name": "Car Phone Holder",
    "description": "Car air-vent phone holder with a strong grip — keeps your phone secure for navigation while driving, exactly as shown in the photo.",
    "price": 780,
    "old_price": 2200,
    "tag": "best",
    "category": "Mobile Accessories",
    "image": "/images/p-c046a1764456.jpg",
    "stock": 23,
    "whatsapp_enabled": true
  },
  {
    "name": "LED Ring Light",
    "description": "LED ring light with adjustable brightness and colour modes — great for TikTok, YouTube videos, makeup and live streaming. Currently out of stock at the supplier.",
    "price": 2160,
    "old_price": 3900,
    "tag": "new",
    "category": "Electronics",
    "image": "/images/p-430fa1d9fe27.jpg",
    "stock": 0,
    "whatsapp_enabled": true
  },
  {
    "name": "Mini Tripod Stand",
    "description": "Compact mini tripod stand with phone holder for stable photos, videos and video calls anywhere.",
    "price": 1968,
    "old_price": 2000,
    "tag": "featured",
    "category": "Mobile Accessories",
    "image": "/images/p-e1cd7016cd37.webp",
    "stock": 27,
    "whatsapp_enabled": true
  },
  {
    "name": "Whitening Face Mask",
    "description": "Brightening sheet face mask that hydrates and leaves skin looking fresh and glowing. Easy at-home facial care for all skin types.",
    "price": 240,
    "old_price": 700,
    "tag": "special",
    "category": "Beauty & Personal Care",
    "image": "/images/p-34a8940e1859.jpg",
    "stock": 40,
    "whatsapp_enabled": true
  },
  {
    "name": "Tinkle Face Razor — All Skin Types",
    "description": "Gentle Tinkle facial razors with stainless safety cover — shapes eyebrows and removes fine facial hair smoothly. Suitable for all skin types.",
    "price": 359,
    "old_price": 550,
    "tag": "special",
    "category": "Beauty & Personal Care",
    "image": "/images/p-254954a964bc.jpg",
    "stock": 50,
    "whatsapp_enabled": true
  },
  {
    "name": "Bioaqua Rose Essence Brighten Skin Mask 50g",
    "description": "Rose essence mask by Bioaqua (50g) that helps brighten and moisturise skin, leaving it soft, fresh and radiant.",
    "price": 330,
    "old_price": 800,
    "tag": "special",
    "category": "Beauty & Personal Care",
    "image": "/images/p-43b7284b2a89.jpg",
    "stock": 35,
    "whatsapp_enabled": true
  },
  {
    "name": "Uni Whitening Face Wash",
    "description": "Daily whitening face wash that gently cleans away dirt and oil for a brighter, fresher-looking face.",
    "price": 348,
    "old_price": 750,
    "tag": "special",
    "category": "Beauty & Personal Care",
    "image": "/images/p-68ca0ff1102b.jpg",
    "stock": 45,
    "whatsapp_enabled": true
  },
  {
    "name": "Mortar & Pestle Set (Food-Grade)",
    "description": "Food-grade mortar and pestle set for grinding spices, herbs, garlic and chutneys the traditional way. Sturdy and easy to clean. Only 1 left in stock — order soon.",
    "price": 420,
    "old_price": 850,
    "tag": "special",
    "category": "Home & Kitchen",
    "image": "/images/p-2b0923f4f315.jpg",
    "stock": 1,
    "whatsapp_enabled": true
  },
  {
    "name": "Hair Pins — Medium Length, 5 Packs of 10",
    "description": "Medium-length hair pins in 5 handy packs of 10 — everyday styling essential for buns, braids and updos.",
    "price": 420,
    "old_price": 500,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-b8784d3a9050.jpg",
    "stock": 60,
    "whatsapp_enabled": true
  },
  {
    "name": "Funky Silver Plated Pearl Jhumka",
    "description": "Funky silver-plated jhumka earrings with pearl drops — a traditional touch that completes any festive or everyday outfit.",
    "price": 312,
    "old_price": 900,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-98201f3709c6.jpg",
    "stock": 30,
    "whatsapp_enabled": true
  },
  {
    "name": "Extra Strong Black Hair Pins — 24 Pcs",
    "description": "Extra strong black hair pins, pack of 24 — firm grip that holds hairstyles in place all day.",
    "price": 264,
    "old_price": 450,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-5ed82e7a9da0.jpg",
    "stock": 55,
    "whatsapp_enabled": true
  },
  {
    "name": "USB-C Female to Lightning Male Adapter",
    "description": "Compact adapter that connects a USB-C cable to a Lightning device — handy for charging and data with the cables you already own.",
    "price": 372,
    "old_price": 800,
    "tag": "special",
    "category": "Mobile Accessories",
    "image": "/images/p-9f1e555701af.jpg",
    "stock": 40,
    "whatsapp_enabled": true
  },
  {
    "name": "Universal Waterproof Mobile Cover IPX8 (Black Silicone)",
    "description": "IPX8 waterproof mobile pouch in black silicone with lanyard — keeps your phone dry and usable at the beach, pool or in the rain. Fits most phones.",
    "price": 414,
    "old_price": 900,
    "tag": "special",
    "category": "Mobile Accessories",
    "image": "/images/p-7f8c5f0ab344.jpg",
    "stock": 35,
    "whatsapp_enabled": true
  },
  {
    "name": "Black Saudi Niqab — Elastic",
    "description": "Classic black Saudi-style niqab with comfortable elastic fitting — soft, breathable fabric for everyday wear.",
    "price": 251,
    "old_price": 850,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-984fe07472a0.jpg",
    "stock": 30,
    "whatsapp_enabled": true
  },
  {
    "name": "LED USB Light",
    "description": "Flexible LED USB light — plugs into any laptop, power bank or USB port for instant reading and keyboard light, even in load-shedding.",
    "price": 384,
    "old_price": 600,
    "tag": "special",
    "category": "Electronics",
    "image": "/images/p-854b324131d2.jpg",
    "stock": 50,
    "whatsapp_enabled": true
  },
  {
    "name": "Winter Neck Warmer — Soft Fleece Thermal",
    "description": "Soft fleece thermal neck warmer that keeps neck and ears warm on cold mornings, bike rides and outdoor work.",
    "price": 390,
    "old_price": 1100,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-16bff6fdf76d.jpg",
    "stock": 35,
    "whatsapp_enabled": true
  },
  {
    "name": "Premium Unisex Hoodie — Winter Wear",
    "description": "Premium warm unisex hoodie with kangaroo pocket and soft fleece feel — a winter wardrobe essential. Size confirmed from your order notes before dispatch.",
    "price": 2220,
    "old_price": 3200,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-25d39312c23b.jpg",
    "stock": 20,
    "whatsapp_enabled": true
  },
  {
    "name": "Black Leather Winter Gloves with Adjustable Strap",
    "description": "Black leather winter gloves with adjustable wrist strap and warm lining — smart protection against cold wind, ideal for biking and driving.",
    "price": 1884,
    "old_price": 2400,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-26bfb6caf264.jpg",
    "stock": 22,
    "whatsapp_enabled": true
  },
  {
    "name": "Women's Black Faux Fur Winter Gloves",
    "description": "Elegant black winter gloves with soft faux fur cuffs — warm, cosy and stylish for the cold season. Only 2 left in stock — order soon.",
    "price": 660,
    "old_price": 2100,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-926efae443b4.jpg",
    "stock": 2,
    "whatsapp_enabled": true
  },
  {
    "name": "Beige Wool Thermal Socks",
    "description": "Thick beige wool thermal socks that keep feet warm and comfortable through the coldest winter days and nights.",
    "price": 684,
    "old_price": 900,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-8d30615cc8ee.jpg",
    "stock": 45,
    "whatsapp_enabled": true
  },
  {
    "name": "Thermal Fleece Leg Warmer",
    "description": "Thermal fleece leg warmers that add an extra cosy layer over leggings and tights in winter.",
    "price": 756,
    "old_price": 1500,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-e03f1cdd33b5.jpg",
    "stock": 28,
    "whatsapp_enabled": true
  },
  {
    "name": "Winter Wool Shawl — Cashmere Blend",
    "description": "Soft winter wool shawl in a warm cashmere blend — drapes beautifully and keeps you cosy at home or outdoors.",
    "price": 960,
    "old_price": 3000,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-17460fc85282.jpg",
    "stock": 18,
    "whatsapp_enabled": true
  },
  {
    "name": "Winter Boy's Printed Hoodie Tracksuit (5 to 10 Years)",
    "description": "Warm printed hoodie tracksuit set for boys aged 5 to 10 years — cosy top and matching trousers for winter play and outings. Size confirmed from your order notes before dispatch.",
    "price": 1584,
    "old_price": 2800,
    "tag": "special",
    "category": "Fashion",
    "image": "/images/p-7df8164342db.jpg",
    "stock": 20,
    "whatsapp_enabled": true
  },
  {
    "name": "Georgette Plain Classic Abaya",
    "description": "Georgette Plain Classic Abaya — exactly as shown in the photo.",
    "price": 2739,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-a651b43cbccd.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Black V-Neck Abaya for Women — 57-inch Length, Nida Fabric",
    "description": "Black V-Neck Abaya for Women — 57-inch Length, Nida Fabric — exactly as shown in the photo.",
    "price": 3376,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-d1d44cd05335.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Chocolaty Brown Georgette Abaya with Detachable Stoller for Women",
    "description": "Chocolaty Brown Georgette Abaya with Detachable Stoller for Women — exactly as shown in the photo.",
    "price": 3486,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-887f8d5a5bd5.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Georgette Embroidered Full Abaya",
    "description": "Georgette Embroidered Full Abaya — exactly as shown in the photo.",
    "price": 4146,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-5e962012f05c.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Georgette Plain Maxi Abaya",
    "description": "Georgette Plain Maxi Abaya — exactly as shown in the photo.",
    "price": 2716,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-9885e0b21130.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Georgette Plain Full Abaya",
    "description": "Georgette Plain Full Abaya — exactly as shown in the photo.",
    "price": 2716,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-eab64ecdbfca.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Flared Georgette Abaya with Puff Sleeves & Dori Belt",
    "description": "Flared Georgette Abaya with Puff Sleeves & Dori Belt — exactly as shown in the photo.",
    "price": 3761,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-d9ab31bc3bc6.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Nida Plain Classic Abaya",
    "description": "Nida Plain Classic Abaya — exactly as shown in the photo.",
    "price": 2826,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-70b138bb2c90.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "White Long Scarf with Folded Tissue Set",
    "description": "White Long Scarf with Folded Tissue Set — exactly as shown in the photo.",
    "price": 1122,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-b69941902271.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "3 Layer Khimar with Attached Niqab Soft Modest Wear",
    "description": "3 Layer Khimar with Attached Niqab Soft Modest Wear — exactly as shown in the photo.",
    "price": 2497,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-3472123f4c71.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Women's Gradient Cotton Hijab Scarf Breathable Modal",
    "description": "Women's Gradient Cotton Hijab Scarf Breathable Modal — exactly as shown in the photo.",
    "price": 2235,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-eebf05bec37e.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Stylish Chiffon Scarf Set 4 PCS Multicolor",
    "description": "Stylish Chiffon Scarf Set 4 PCS Multicolor — exactly as shown in the photo.",
    "price": 2717,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-7647ea98e8d0.webp",
    "stock": 3,
    "whatsapp_enabled": true
  },
  {
    "name": "Soft Chiffon Scarf Brown Long Size Party Wear",
    "description": "Soft Chiffon Scarf Brown Long Size Party Wear — exactly as shown in the photo.",
    "price": 1012,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-6300b739d45e.webp",
    "stock": 33,
    "whatsapp_enabled": true
  },
  {
    "name": "Turkish Lawn Hijab Set 3pcs Multicolor Daily Wear",
    "description": "Turkish Lawn Hijab Set 3pcs Multicolor Daily Wear — exactly as shown in the photo.",
    "price": 2497,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-b9223e32cb1f.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Women Silver Chiffon Pleated Headscarf Shawl",
    "description": "Women Silver Chiffon Pleated Headscarf Shawl — exactly as shown in the photo.",
    "price": 1565,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-e5767c5890f1.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "1 Pc Georgette Plain Irani Chadar",
    "description": "1 Pc Georgette Plain Irani Chadar — exactly as shown in the photo.",
    "price": 3376,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-e8baf0d675de.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Black Chiffon Hijab with Leather Patch for Women",
    "description": "Black Chiffon Hijab with Leather Patch for Women — exactly as shown in the photo.",
    "price": 715,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-c249b3e93d8e.jpg",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Women Dot Print Silk Scarf 90cm Square Summer",
    "description": "Women Dot Print Silk Scarf 90cm Square Summer — exactly as shown in the photo.",
    "price": 1384,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-92b5a33bf5f3.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
  {
    "name": "Women's Double Layer Silk Tassel Scarf Wine Red Gold",
    "description": "Women's Double Layer Silk Tassel Scarf Wine Red Gold — exactly as shown in the photo.",
    "price": 2499,
    "old_price": null,
    "tag": "new",
    "category": "Fashion",
    "image": "/images/p-4bbc47ca293d.webp",
    "stock": 100,
    "whatsapp_enabled": true
  },
];

const SETTINGS = [
  // Free delivery when the items total reaches this amount (PKR).
  ['free_delivery_min', '5000'],
  // Delivery charges by city (PKR). "default" is used for any city not listed.
  // The admin can edit these in the admin panel > Settings.
  ['delivery_fees', JSON.stringify({ default: 200 })],
  // Manual payment instructions shown at checkout. The JazzCash/Easypaisa
  // numbers are shared on WhatsApp until the admin saves them here.
  ['jazzcash_instructions', 'You will get the JazzCash number on WhatsApp. Please contact us on WhatsApp after placing your order.'],
  ['easypaisa_instructions', 'You will get the Easypaisa number on WhatsApp. Please contact us on WhatsApp after placing your order.'],
  ['store_whatsapp', process.env.STORE_WHATSAPP || '+923372856143'],
  ['store_city', 'Mailsi, District Vehari, Punjab'],
];

// Runs the seed against the given pool (defaults to this file's own pool)
// and returns the counts, e.g. { products: 76 }. Safe to run again:
// products are matched by name and updated, never duplicated. Exported so
// the admin panel (POST /api/admin/seed) can run the same seed without a
// server shell. A pool passed in by the caller (the running server) is left
// open; only this file's own pool is closed, and only on the CLI path.
async function seedDatabase(externalPool) {
  const seedPool = externalPool || pool;
  const client = await seedPool.connect();
  try {
    await client.query('BEGIN');
    for (const p of PRODUCTS) {
      const existing = await client.query('SELECT id FROM products WHERE name = $1', [p.name]);
      if (existing.rows.length === 0) {
        await client.query(
          'INSERT INTO products (name, description, price, old_price, tag, category, image, stock, whatsapp_enabled, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE)',
          [p.name, p.description, p.price, p.old_price, p.tag, p.category, p.image, p.stock, p.whatsapp_enabled]
        );
      } else {
        await client.query(
          'UPDATE products SET description = $2, price = $3, old_price = $4, tag = $5, category = $6, image = $7, stock = $8, whatsapp_enabled = $9, updated_at = NOW() WHERE id = $1',
          [existing.rows[0].id, p.description, p.price, p.old_price, p.tag, p.category, p.image, p.stock, p.whatsapp_enabled]
        );
      }
    }
    for (const [key, value] of SETTINGS) {
      await client.query(
        'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
        [key, value]
      );
    }
    await client.query('COMMIT');
    const count = await seedPool.query('SELECT COUNT(*)::int AS n FROM products');
    return { products: count.rows[0].n };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    if (!externalPool) await pool.end();
  }
}

// CLI entry point: `npm run seed` (or `node db/seed.js`).
async function main() {
  try {
    const counts = await seedDatabase();
    console.log('Seed complete. Products in database:', counts.products);
  } catch (err) {
    console.error('Seed failed:', err.message);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = { seedDatabase };
