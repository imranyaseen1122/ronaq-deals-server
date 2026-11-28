# Ronaq Deals — Server Version

This is the full products store: the website, the shopping cart, checkout that
**saves every order in a database**, order tracking for customers, and an
admin panel where the store owner sees orders and manages products.

It is free to run: Supabase (database) free plan + Render (website hosting)
free plan. No payment is needed. Nothing here is a payment gateway — payments
are Cash on Delivery, JazzCash and Easypaisa with manual instructions.

> ⚠️ **SAFETY — READ FIRST**
> - NEVER share your database password, your DATABASE_URL, your ADMIN_EMAIL
>   or your ADMIN_PASSWORD with anyone — not in chat, not in screenshots, not
>   even with an AI assistant. Anyone with these can read and change your
>   whole store.
> - NEVER upload the `.env` file to GitHub. This project already ignores it
>   (see `.gitignore`), but always double-check before uploading.
> - The admin email address is the login name and is NEVER shown on any page
>   of the store. Do not put it in any file, screenshot or message that
>   other people can see.

---

## What you need (all free)

1. A **Supabase** account — https://supabase.com (sign up with **email**;
   Supabase does not offer Google sign-in).
2. A **GitHub** account — https://github.com (free).
3. A **Render** account — https://render.com (sign up with GitHub).

You do these steps on your phone or laptop. Take them one at a time.

---

## Step 1 — Create the database (Supabase)

The database is **shared** by both stores (Ronaq Deals + Ronaq Digital).
Create it once — do not create a second project for the second store.

1. Go to https://supabase.com/dashboard and press **New project**.
2. Name it `ronaq-stores`. Choose a **database password** — write it
   down somewhere safe (you need it in Step 3). Keep it secret.
3. Wait for the project to finish (about 1–2 minutes). Status should say
   **Healthy**.
4. On the left menu, open **SQL Editor** → **New query**.
5. Open the file `db/schema.sql` from this project. Select ALL the text and
   copy it. Paste it into the SQL Editor and press **Run**. You should see
   **Success. No rows returned.** That means the tables are created.
6. Still in the SQL Editor, open a second **New query** and run the file
   `migrations/002-whatsapp-and-services.sql` from the repo root the same
   way. It adds the WhatsApp button switch, the old price and the badge on
   products, plus the `services` table for Ronaq Digital.
7. Running either file again is safe — neither will delete anything.

## Step 2 — Put the code on GitHub

1. On https://github.com press **New repository**. Name it
   `ronaq-stores`. Keep it **Public** (free plan needs public repos
   for Render). Press **Create repository**.
2. On the repository page press **uploading an existing file**.
3. Upload ALL files and folders from the `ronaq-server-v2` project — the
   `deals/` folder, the `digital/` folder and the `migrations/` folder —
   EXCEPT any `.env` file (there is no `.env` file in this download; you
   only create one on Render).
4. Press **Commit changes**.

## Step 3 — Put the website online (Render)

1. Go to https://render.com and log in with GitHub.
2. Press **New +** → **Blueprint** → choose the `ronaq-stores`
   repository → **Connect**.
3. Render reads the `render.yaml` files and shows two web services
   (`ronaq-deals` and `ronaq-digital`). Press **Apply**.
4. While it builds, open the `ronaq-deals` service → **Environment** tab
   and add:
   - `DATABASE_URL` — from Supabase: Dashboard → **Project Settings** →
     **Database** → **Connection string** → **URI**. Copy it, and replace
     `[YOUR-PASSWORD]` inside it with the database password from Step 1.
     Paste the full string as the value. Keep it secret.
   - `ADMIN_EMAIL` — the email address used to log in to the admin panel.
   - `ADMIN_PASSWORD` — the admin password (at least 8 characters).
     Keep it secret. It is used once, on first startup, to create the
     admin account. Changing it later does NOT change the admin password
     (see "Forgot the admin password" below).
   - `SESSION_SECRET` — Render already generates one from `render.yaml`.
     Leave it as it is.
5. Add the same four values to the `ronaq-digital` service too (both
   services use the same database and the same admin login).
6. Press **Save Changes**. Render will redeploy automatically.
7. Wait until the status says **Live**. Your store link is shown at the top
   (something like `https://ronaq-deals.onrender.com`).

> Note: on the free plan Render sleeps after 15 minutes without visitors.
> The first visit after sleep takes 30–60 seconds to wake up. This is normal.

## Step 4 — Add the 76 products

The database is empty until you run the seed script once. Two ways:

**A) From your laptop (easiest if you have Node.js):**
1. Install Node.js from https://nodejs.org (LTS version).
2. Download this project, open a terminal in the `deals/` folder and run:
   - `npm install`
   - Create a file named `.env` with one line:
     `DATABASE_URL=...` (the same connection string as Step 3, with your password).
   - `npm run seed`
3. You should see: `Seed complete. Products in database: 76`.
4. Delete the `.env` file from your laptop copy afterwards, or at least
   never upload it anywhere.

**B) From the Render shell:**
1. In Render, open your `ronaq-deals` service → **Shell** tab.
2. Run: `npm run seed`
3. You should see: `Seed complete. Products in database: 76`.

**C) From the admin panel (the only way on Vercel — it has no shell):**
log in to `/admin` → **Settings** tab → **Seed data** button. It runs
the same seed and shows the count. (You must have an admin account first —
on Vercel, create it with the **Create Admin Account** form on `/admin`.)

(The 14 Ronaq Digital services are seeded the same way from the
`digital/` folder: `npm run seed` there shows
`Seed complete. Services in database: 14`.)

## Step 5 — Log in to the admin panel

1. Open your store link and add `/admin` at the end, for example:
   `https://ronaq-deals.onrender.com/admin`
2. Because `ADMIN_EMAIL` + `ADMIN_PASSWORD` were set in Step 3, the admin
   account was already created when the server first started. Log in with
   that email and password. (If no admin exists, the page instead shows
   **Create Admin Account** — use it once, with your email and a strong
   password.)
3. Optional but recommended: set up two-factor authentication (2FA) — scan
   the QR code with Google Authenticator or Microsoft Authenticator on your
   phone, then enter the 6-digit code. You can also press **Skip for now**
   and set it up later. From then on, logging in needs your password AND
   the code from your phone.
4. In the admin panel you can:
   - See all orders and change their status (Pending → Confirmed →
     Shipped → Delivered, or Cancelled — cancelling puts the items back
     in stock).
   - Add, edit and delete products and change prices and stock.
   - **WhatsApp button (Yes / No)** — every product form has this switch.
     **Yes** (the default) shows a WhatsApp order button on that product
     on the public store; **No** hides it. You never have to add the
     button by hand.
   - Change delivery settings: free-delivery limit, city delivery charges,
     and the JazzCash/Easypaisa payment instructions.
   - Create coupon codes (none exist until you create one).
   - Approve customer reviews and read contact messages.

## Step 6 — Test an order

1. Open the store link, add a product to the cart and place a test order
   with your own name and number.
2. Open `/admin` → Orders. Your test order should be there. You can set it
   to **Cancelled** afterwards (this puts the stock back).

---

## How orders work

- A customer adds products to the cart and checks out with name, phone,
  city and address. The order is **saved in the database** and appears in
  the admin panel immediately.
- The customer gets an order number (starting with `SDP-`) and can track
  the order with the order number + phone number. They can also copy the
  order details and send them to the store on WhatsApp.
- Stock goes down when an order is placed. Cancelling an order in admin
  puts the stock back.
- Delivery is FREE above Rs 5,000 (changeable in Settings). Below that,
  the charge depends on the city (changeable in Settings).
- Payments: Cash on Delivery, JazzCash, Easypaisa. JazzCash/Easypaisa
  numbers are shared on WhatsApp until the admin saves payment instructions
  in Settings. No online card payment is connected, and the store never
  claims otherwise.
- Product prices on the public store come from the database — change a
  price in the admin panel and it changes on the store at once. The same
  goes for the WhatsApp button switch: turn it off and the button
  disappears from that product immediately.

## Files in this project

| File | What it is |
|---|---|
| `package.json` | Project settings + packages (Express, Postgres, sessions, 2FA) |
| `server.js` | Starts the server (creates the first admin from env vars) |
| `app.js` | All website + admin logic (server-side) |
| `index.html` | Storefront (shop, tracking, reviews, about, contact) |
| `cart.html` | Cart + checkout |
| `admin.html` | Admin panel (login, 2FA, orders, products, settings) |
| `public/` | Styles, scripts and product images |
| `db/schema.sql` | Database tables (safe to run again) |
| `db/seed.js` | The 76 live products + default settings |
| `.env.example` | Example settings file (placeholders only) |
| `render.yaml` | Render blueprint (free plan) |

## If something goes wrong

- **"Database is not set up yet"** on the website: the `DATABASE_URL` in
  Render is missing or wrong. Check Step 3 again.
- **"Success" did not appear in Supabase SQL Editor:** copy the whole
  file again and press Run once more — running it twice is safe.
- **Forgot the admin password:** there is no reset button by design. Ask
  for help to reset it directly in Supabase (the password is stored as a
  secure hash and cannot be read back). Changing `ADMIN_PASSWORD` in
  Render does not change it — that value is only used when NO admin
  exists yet.
- **Lost the authenticator app / 2FA codes:** ask for help to turn 2FA off
  in Supabase for your admin account, then set it up again.

---

Ronaq Deals — Mailsi, District Vehari, Punjab. Delivery across Pakistan.
