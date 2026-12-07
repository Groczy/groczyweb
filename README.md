# WhatsApp Groczy — customer web page

A small, mobile-first product page for sharing on WhatsApp. It reads the **live
products** you post in Firebase, so anything you add, price, hide or mark out of
stock in the admin/app shows up here immediately. Customers can either place a
Cash-on-Delivery order on the page or send the same order to your WhatsApp.

Open `index.html` locally (module scripts need a server):

```bash
python3 -m http.server 8137 --directory whatsapp-groczy
# http://127.0.0.1:8137
```

No build step, no npm dependencies. Firebase JS SDK is loaded from Google's CDN.

## Links to share

| Purpose | Link |
| --- | --- |
| Whole shop | `https://<your-site>/` |
| One product | `https://<your-site>/?p=<productId>` |
| Shop with cart open | `https://<your-site>/?cart=1` |

`<productId>` is the Firestore document id in the `products` collection (the same
one stored in each product's `product_id` field). On the product page, customers
get a **Share on WhatsApp** button that produces this link themselves.

## What it reads from Firebase (`groczy-9474a`)

| Data | Source | Used for |
| --- | --- | --- |
| Products | `products` | Name, images, price, MRP, unit, stock, `is_available`, `min_order_quantity` |
| Categories | `categories` | Filter chips (only `is_active` ones) |
| Store settings | `config/delivery` | `min_order`, `delivery_fee`, `free_above`, `require_otp` |
| Shop WhatsApp | `config/support` | `whatsapp_number` (same number the app uses) |

Prices follow the app's rule: `discount_price` is the selling price, `price` is
the MRP shown struck through.

The store minimum (₹150 today) and delivery fee/free-delivery threshold are read
from `config/delivery` on every load, so changing them in Firestore changes the
page without redeploying. Each product's `min_order_quantity` is enforced too —
the − button stops at that number.

## Address, remembered

First checkout asks for name, mobile, house/flat, street, landmark, city,
pincode, state and a Home/Work/Other label. It is stored in this browser
(`groczy_web_address_v1`), so the next visit shows the saved address with a
**Change** link and no retyping. Clearing browser data clears it.

Because there is no customer login, the address lives on the device, not in the
customer's Firebase account. The order still carries the full address.

## Checkout

**Place order** writes a Cash-on-Delivery order into the same `orders`
collection the Groczy app/admin use, with the same schema (items, delivery
address, subtotal, delivery fee, `grandTotal`, `status: 'pending'`,
`paymentMethod: 'cod'`, `statusHistory`, `deliveryOtp` when enabled). Order ids
look like `GRZ1A2B3C4D5E`, matching the app's format.

The **Message the shop on WhatsApp** button on the order-confirmation screen
uses `config/support` → `whatsapp_number` (9711901207 today), the same field the
app's Help screen uses. If that field is empty, that button is hidden.

To satisfy the existing Firestore rules the page signs in **anonymously**:

```
Firebase Console → Authentication → Sign-in method → Anonymous → Enabled
```

That is already enabled on this project. The orders are created by an anonymous
Firebase user (no `users/{uid}` document). If you want orders tied to real
customer accounts or online payment, point `placeOrder()` at your backend
(`https://groczy-api.vercel.app/api/orders`) instead and send the ID token.

Limitations of the web checkout: COD only (no Razorpay), no order tracking or
history for the visitor, and it does not decrement `stock_quantity` — stock
changes are still handled by your admin/app.

## Security & Data Privacy

> **⚡ BEFORE YOU DEPLOY:** This is a customer-facing storefront that handles
> personal data (addresses, phone numbers, order history). Please read this
> section carefully.

### 🔴 Critical steps before going live

| # | Step | Why |
| --- | --- | --- |
| 1 | **Upload `firestore.rules`** to Firebase Console → Firestore → Rules | Orders contain PII; only the placing user may read/write their own order. |
| 2 | **Enable Anonymous Auth** (`Authentication → Sign-in method → Anonymous`) | Required by the Firestore rules. |
| 3 | **Use HTTPS + security headers** on your hosting | Prevents MITM attacks and XSS. |
| 4 | **Verify Razorpay key in Firestore is `key_id` (public), not `key_secret`** | The Razorpay JS SDK never needs the secret. If a secret is stored there, delete it and move to a backend. |

### 🔒 Firestore Security Rules (`firestore.rules`)

The included rules file enforces:

- **`products`, `categories`, `config/*`**: public read-only (safe to cache)
- **`orders`**: only the placing user (`userId` field) can read/write their own order
- **`users`**: no top-level user documents — prevents customer enumeration
- **Everything else**: explicitly denied

Upload this file to Firebase Console → Firestore Database → Rules before deploying.
If you use an admin backend, extend the `orders` rules:

```javascript
allow adminRead: if request.auth.token.admin == true;
```

### 💳 Payment security

- **Razorpay JS SDK** needs only `key_id` (public). The `key_secret` is never
  exposed to the browser.
- **COD**: No card data is ever handled — fully offline.
- **Online payments**: Handled entirely by Razorpay iframe on their domain.
- **PCI-DSS**: This site does not store or process card data; it is not in PCI
  scope. Razorpay handles all card details securely.

### 🔐 Customer data lifecycle

| Data | Where stored | Lifecycle |
| --- | --- | --- |
| Products, categories, config | Firebase Firestore | Permanent (you control) |
| Delivery address | `localStorage` (browser) | **Auto-deleted after checkout** |
| Orders (`orders/{id}`) | Firebase Firestore | Contains full PII; protect with Firestore rules |
| Cart | `localStorage` (browser) | No PII; deleted after order |

### 🌐 Recommended security headers

Use these on your static host (Nginx, Vercel, Netlify):

```
Strict-Transport-Security: max-age=31536000; includeSubDomains; preload
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: same-origin
Content-Security-Policy: default-src 'self'; script-src 'self' https://www.gstatic.com https://checkout.razorpay.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://firebasestorage.googleapis.com; font-src 'self' data:; connect-src 'self' https://*.firebaseio.com https://*.googleapis.com https://*.firebaseapp.com; frame-src https://www.google.com https://checkout.razorpay.com https://wa.me; base-uri 'self'; form-action 'self'; upgrade-insecure-requests;
```

### 📋 Checklist before you share the link

1. Upload `firestore.rules` to Firebase Console
2. Confirm HTTPS is enabled on your host
3. Verify Razorpay `key_id` (not `key_secret`) in Firestore
4. Set up Firestore billing budget alert
5. Test with a real order on a phone
6. Keep at least one product available

## Deploy

Any static host works. For Vercel:

```bash
npx vercel whatsapp-groczy --prod
```

Then add the deployed domain to
`Firebase Console → Authentication → Settings → Authorized domains` if you later
turn on phone/Google sign-in (anonymous sign-in does not need it).

## Optional settings (`js/firebase-config.js`)

- `shopConfig.whatsappNumber` — fallback if `config/support.whatsapp_number` is
  ever empty, e.g. `"919876543210"`. Also enables the **Message the shop on
  WhatsApp** button on the order-confirmation screen.
- `appId` — paste the Web app id if you register one under Project settings.
  The page works without it.

## Before you share the link

1. Open the page on a phone, add items above ₹150 and save a delivery address.
2. Place one small real COD order and confirm it appears in the admin app.
3. Keep at least one product available, otherwise the page shows an empty state.
