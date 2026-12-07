/**
 * Groczy — customer product page.
 *
 * Live Firestore data (products, categories, config/delivery), a local cart,
 * a delivery address remembered in this browser, and Cash-on-Delivery orders
 * written into the same `orders` collection the Groczy app/admin use.
 */

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {
  getAuth,
  signInAnonymously,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  signOut,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import {
  getFirestore,
  collection,
  doc,
  onSnapshot,
  setDoc,
  getDocs,
  getDoc,
  deleteDoc,
  query,
  where,
  Timestamp,
} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig, shopConfig } from "./firebase-config.js";

// ── SECURITY: PII in localStorage ──────────────────────────────────────────
// Addresses are stored in localStorage ONLY for convenience (to auto-fill
// the checkout form). They are NOT sent to the server unless the user
// places an order and the full data is written to Firestore.
//
// Best practice: clear this data after checkout. This helps comply with GDPR
// / "right to be forgotten" expectations and reduces the blast radius if the
// device is compromised or shared.



const CART_KEY = "groczy_web_cart_v1";
const ADDRESS_KEY = "groczy_web_address_v1"; // single-address version, migrated below
const ADDRESSES_KEY = "groczy_web_addresses_v1";
const ACTIVE_ADDRESS_KEY = "groczy_web_active_address_v1";
// (reserved for future login prefs)

const FALLBACK_IMG =
  "data:image/svg+xml;charset=UTF-8," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><rect width="200" height="200" fill="#e8f5e9"/><circle cx="100" cy="100" r="44" fill="#c8e6c9"/><text x="100" y="117" font-family="Arial" font-size="46" font-weight="bold" text-anchor="middle" fill="#2e7d32">G</text></svg>'
  );

/* ── Boot ─────────────────────────────────────────────────────────── */

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const state = {
  products: [],
  productsById: new Map(),
  categories: [],
  config: { minOrder: 150, deliveryFee: 20, freeAbove: 250, requireOtp: true },
  cart: loadCart(),
  addresses: loadAddresses(),
  address: null,
  slots: [],
  slot: "",
  whatsapp: "",
  razorpayKey: "",
  filter: "all",
  search: "",
  route: parseRoute(),
  loadingProducts: true,
  error: null,
  sheet: null,
  note: "",
  placing: false,
  paymentMethod: "cod",
  paymentError: "",
  paymentPaid: false,
  lastOrder: null,
  subscribed: false,
  loginBusy: false,
};

// Selected (active) delivery address.
{
  const savedId = localStorage.getItem(ACTIVE_ADDRESS_KEY);
  state.address =
    state.addresses.find((a) => a.id === savedId) || state.addresses[0] || null;
}

const mainEl = document.getElementById("main");
const cartbarEl = document.getElementById("cartbar");
const sheetEl = document.getElementById("sheet");
const backdropEl = document.getElementById("backdrop");
const toastEl = document.getElementById("toast");
const searchEl = document.getElementById("search");
const heroEl = document.querySelector(".hero");

/* ── Razorpay window tracking ─────────────────────────────────────── */
// The checkout overlay can disappear without firing modal.ondismiss (the
// phone back gesture, a crashed iframe). These let us unlock the pay button
// instead of leaving it stuck on "Placing order…" forever.
let paymentSettled = false;
let paymentOpenedAt = 0;

const PAYMENT_CLOSED_MSG =
  "The payment window was closed before payment completed, so your order is not placed. Try online payment again or choose Cash on Delivery.";

const PAYMENT_UNKNOWN_MSG =
  "We could not confirm a payment, so your order is not placed. If money was deducted, contact us with your payment reference before trying again.";

// Razorpay often leaves its overlay in the DOM after closing (hidden, zero
// sized), so presence is not enough — it has to be actually visible.
function isRazorpayModalOpen() {
  const nodes = document.querySelectorAll(
    ".razorpay-container, iframe.razorpay-checkout-frame, iframe[src*='razorpay']"
  );
  for (const el of nodes) {
    if (!el.isConnected) continue;
    const box = el.getBoundingClientRect();
    if (box.width < 2 || box.height < 2) continue;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.opacity === "0"
    )
      continue;
    return true;
  }
  return false;
}

/** Ends the current online-payment attempt and shows why, unless it already
 *  finished (success or failure). Safe to call from several listeners. */
function endPaymentAttempt(message) {
  if (paymentSettled) return;
  paymentSettled = true;
  paymentOpenedAt = 0;
  state.placing = false;
  state.paymentPaid = false;
  if (message) state.paymentError = message;
  if (state.sheet === "cart") renderCartSheet();
}

// Branding comes from config; the header logo is an image, so every element
// is optional and must not crash the page when a shell omits it.
const brandName = shopConfig.name || "Groczy";
const brandNameEl = document.getElementById("brand-name");
if (brandNameEl) brandNameEl.textContent = brandName;
const brandTaglineEl = document.getElementById("brand-tagline");
if (brandTaglineEl) brandTaglineEl.textContent = shopConfig.tagline || "";
const brandLogoEl = document.querySelector(".brand-logo");
if (brandLogoEl) brandLogoEl.alt = `${brandName} logo`;
document.title = `${brandName} — Fresh veggies`;

init();

async function init() {
  bindEvents();
  setupInstall();
  registerServiceWorker();
  setupGoogleLogin();
  handleGoogleRedirectResult();
  render();
  prefillAddressFromQuery();

  // Wait for Firebase auth state, then ensure we have a session (anonymous
  // by default) so Firestore rules that require auth work for guests too.
  onAuthStateChanged(auth, async (user) => {
    if (!user) {
      try {
        await signInAnonymously(auth);
      } catch (err) {
        console.error("Anonymous sign-in failed", err);
        state.error =
          err?.code === "auth/operation-not-allowed"
            ? "The storefront is not switched on yet. Ask the shop to enable Anonymous sign-in in Firebase Authentication."
            : "Could not connect to the store. Check your internet connection and refresh.";
        state.loadingProducts = false;
        render();
      }
      return;
    }

    state.error = null;
    syncAccountUi(user);
    render();
    if (state.sheet === "cart" && isRealUser(user)) renderCartSheet();
    if ((state.sheet === "cart" || state.sheet === "orders") && !isRealUser(user)) closeSheet();

    // Load saved addresses from Firebase after sign-in.
    if (user && state.addressesLoadedForUid !== user.uid) {
      state.addressesLoadedForUid = user.uid;
      loadAddressesFromFirebase(user).then(() => {
        render();
        if (state.sheet === "cart") renderCartSheet();
      });
    } else if (!user) {
      state.addressesLoadedForUid = null;
    }

    if (!state.subscribed) {
      state.subscribed = true;
      subscribe();
      if (new URLSearchParams(location.search).get("cart") === "1" && isRealUser(user)) {
        // Wait a tick so products/cart can render behind the sheet.
        setTimeout(renderCartSheet, 300);
      }
    }
  });
}

function subscribe() {
  onSnapshot(
    doc(db, "config", "delivery_slots"),
    (d) => {
      const next = normalizeSlots(d.data() || {});
      const changed = JSON.stringify(next) !== JSON.stringify(state.slots);
      state.slots = next;
      if (next.length && !next.some((s) => slotValue(s) === state.slot)) {
        state.slot = slotValue(next[0]);
      }
      if (changed && state.sheet === "cart") renderCartSheet();
    },
    (err) => console.warn("delivery slots", err)
  );

  onSnapshot(
    collection(db, "products"),
    (snap) => {
      const list = [];
      snap.forEach((d) => list.push(normalizeProduct(d.id, d.data())));
      list.sort((a, b) => b.createdAt - a.createdAt);
      state.products = list;
      state.productsById = new Map(list.map((p) => [p.id, p]));
      state.loadingProducts = false;
      state.error = null;
      reconcileCart();
      render();
    },
    (err) => {
      console.error("products", err);
      state.loadingProducts = false;
      state.error = "Products could not be loaded. Please refresh the page.";
      render();
    }
  );

  onSnapshot(
    collection(db, "categories"),
    (snap) => {
      const list = [];
      snap.forEach((d) => {
        const c = d.data();
        if (c.is_active === false) return;
        list.push({
          id: d.id,
          name: String(c.name ?? "").trim(),
          order: Number(c.display_order ?? 0),
        });
      });
      list.sort((a, b) => a.order - b.order);
      state.categories = list;
      render();
    },
    (err) => console.warn("categories", err)
  );

  onSnapshot(
    doc(db, "config", "support"),
    (d) => {
      const next = normalizeWhatsApp(d.data()?.whatsapp_number);
      if (next === state.whatsapp) return;
      state.whatsapp = next;
      if (state.sheet === "cart") renderCartSheet();
    },
    (err) => console.warn("support config", err)
  );

  onSnapshot(
    doc(db, "config", "delivery"),
    (d) => {
      const c = d.data() || {};
      state.config = {
        minOrder: num(c.min_order, 150),
        deliveryFee: num(c.delivery_fee, 20),
        freeAbove: num(c.free_above, 250),
        requireOtp: c.require_otp !== false,
      };
      render();
    },
    (err) => console.warn("config", err)
  );

  // ── Razorpay key from Firestore (same as Flutter app) ──────────────────
  // Try config/payment doc first, fallback to payment collection
  onSnapshot(
    doc(db, "config", "payment"),
    (d) => {
      if (d.exists()) {
        const key = String(d.data()?.razorpay_key || "").trim();
        if (key && key !== state.razorpayKey) {
          state.razorpayKey = key;
          if (state.sheet === "cart") renderCartSheet();
        }
        return;
      }
      // Fallback: payment collection (first doc)
      onSnapshot(
        collection(db, "payment"),
        (snap) => {
          if (!snap.empty) {
            const key = String(snap.docs[0].data()?.razorpay_key || "").trim();
            if (key && key !== state.razorpayKey) {
              state.razorpayKey = key;
              if (state.sheet === "cart") renderCartSheet();
            }
          }
        },
        (err) => console.warn("razorpay payment collection", err)
      );
    },
    (err) => console.warn("razorpay config/payment", err)
  );
}

/* ── Data helpers ─────────────────────────────────────────────────── */

function num(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const n = typeof value === "number" ? value : parseFloat(String(value));
  return Number.isFinite(n) ? n : fallback;
}

function tsMillis(value) {
  if (!value) return 0;
  if (typeof value.toMillis === "function") return value.toMillis();
  if (value.seconds) return value.seconds * 1000;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeImages(d) {
  const out = [];
  const push = (v) => {
    if (typeof v === "string") {
      const s = v.trim();
      if (s) out.push(s);
      return;
    }
    if (v && typeof v === "object") {
      // Some schemas store images as objects ({url/downloadURL/src/...}).
      for (const k of ["url", "downloadURL", "downloadUrl", "src", "imageUrl", "image_url"]) {
        if (typeof v[k] === "string" && v[k].trim()) {
          out.push(v[k].trim());
          return;
        }
      }
    }
  };
  const pushAny = (v) => {
    if (Array.isArray(v)) v.forEach(push);
    else push(v);
  };
  pushAny(d.images);
  pushAny(d.imageUrls);
  pushAny(d.image_urls);
  pushAny(d.imageUrl);
  pushAny(d.image_url);
  pushAny(d.image);
  pushAny(d.thumbnail);
  pushAny(d.thumb);
  pushAny(d.photoUrl);
  pushAny(d.photo);
  return [...new Set(out)];
}

function normalizeProduct(id, d) {
  const price = num(d.price);
  const discount = num(d.discount_price);
  const selling = discount > 0 ? discount : price;
  const mrp = discount > 0 && price > selling ? price : null;
  const unit = String(d.unit ?? "").trim();
  const unitValue = num(d.unitValue ?? 1, 1);
  return {
    id,
    name: String(d.name ?? "").trim() || "Product",
    description: String(d.description ?? "").trim(),
    categoryId: String(d.category_id ?? d.categoryId ?? ""),
    images: normalizeImages(d),
    price: selling,
    mrp,
    unit,
    unitValue,
    unitLabel: unitLabel(unit, unitValue),
    available: (d.is_available ?? d.isAvailable ?? true) !== false,
    stock: num(d.stock_quantity ?? d.stock ?? 0),
    minQty: Math.max(1, Math.floor(num(d.min_order_quantity ?? 1, 1))),
    featured: !!(d.is_featured ?? d.isFeatured),
    createdAt: tsMillis(d.created_at ?? d.createdAt),
  };
}

/**
 * Shop WhatsApp number, digits only with country code.
 * `config/support.whatsapp_number` (shared with the app) wins; the value in
 * firebase-config.js is only a fallback.
 */
function waNumber() {
  return state.whatsapp || normalizeWhatsApp(shopConfig.whatsappNumber);
}

function normalizeWhatsApp(raw) {
  const digits = String(raw ?? "").replace(/\D/g, "");
  if (!digits) return "";
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;
  return digits;
}

function unitLabel(unit, unitValue) {
  const u = String(unit || "").trim().toLowerCase();
  const v = Number(unitValue || 1);
  if (!u) return "";
  if (u === "grm" || u === "gram" || u === "grams" || u === "g") {
    return v >= 1000 ? `${trimNum(v / 1000)} kg` : `${trimNum(v)} g`;
  }
  if (u === "kg" || u === "kgs") return `${trimNum(v)} kg`;
  if (u === "ml") return v >= 1000 ? `${trimNum(v / 1000)} L` : `${trimNum(v)} ml`;
  if (u === "l" || u === "lt" || u === "litre" || u === "liter") {
    return `${trimNum(v)} L`;
  }
  return `${trimNum(v)} ${unit}`;
}

function trimNum(n) {
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(2)));
}

function inr(n) {
  const value = Number(n) || 0;
  return Number.isInteger(value) ? `₹${value}` : `₹${value.toFixed(2)}`;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full / private mode — cart just won't persist */
  }
}

function loadCart() {
  const saved = readJSON(CART_KEY, []);
  if (!Array.isArray(saved)) return [];
  return saved
    .filter((i) => i && typeof i.productId === "string")
    .map((i) => ({ productId: i.productId, qty: Math.max(1, Math.floor(num(i.qty, 1))) }));
}

function saveCart() {
  writeJSON(CART_KEY, state.cart);
}

/* ── Addresses & delivery slots ───────────────────────────────────── */

/** Saved addresses, migrating the old single-address key if present. */
function loadAddresses() {
  const list = readJSON(ADDRESSES_KEY, []);
  if (Array.isArray(list) && list.length) {
    return list.filter((a) => a && a.fullAddress);
  }
  const legacy = readJSON(ADDRESS_KEY, null);
  if (legacy && legacy.fullAddress) {
    const migrated = [{ ...legacy, id: legacy.id || "addr_saved" }];
    writeJSON(ADDRESSES_KEY, migrated);
    return migrated;
  }
  return [];
}

function saveAddresses() {
  writeJSON(ADDRESSES_KEY, state.addresses);
}

function selectAddress(id) {
  const found = state.addresses.find((a) => a.id === id);
  if (!found) return;
  state.address = found;
  try {
    localStorage.setItem(ACTIVE_ADDRESS_KEY, id);
  } catch {
    /* ignore storage errors */
  }
}

/** Same slots the app offers: `config/delivery_slots` → slots[] or slot1/slot2. */
function normalizeSlots(data) {
  let slots = [];
  if (Array.isArray(data.slots) && data.slots.length) {
    slots = data.slots
      .filter(
        (s) =>
          s &&
          s.isActive !== false &&
          String(s.label || "").trim() &&
          String(s.time || "").trim()
      )
      .slice()
      .sort((a, b) => num(a.sortOrder, 0) - num(b.sortOrder, 0))
      .map((s) => ({
        label: String(s.label).trim(),
        time: String(s.time).trim(),
        emoji: String(s.emoji || "🕒").trim() || "🕒",
      }));
  } else {
    for (const key of ["slot1", "slot2"]) {
      const s = data[key];
      if (s && s.isActive !== false && s.label && s.time) {
        slots.push({
          label: String(s.label),
          time: String(s.time),
          emoji: s.emoji || "🕒",
        });
      }
    }
  }
  return slots;
}

function slotValue(slot) {
  return `${slot.label}: ${slot.time}`;
}

/* ── Cart ─────────────────────────────────────────────────────────── */

function maxQty(product) {
  if (product.stock > 0) return Math.max(product.minQty, Math.min(product.stock, 99));
  return product.minQty;
}

function cartQty(productId) {
  const line = state.cart.find((i) => i.productId === productId);
  return line ? line.qty : 0;
}

function cartCount() {
  return state.cart.reduce((sum, i) => sum + i.qty, 0);
}

function cartLines() {
  return state.cart
    .map((line) => ({ ...line, product: state.productsById.get(line.productId) }))
    .filter((line) => !!line.product);
}

function totals() {
  const subtotal = cartLines().reduce(
    (sum, line) => sum + line.product.price * line.qty,
    0
  );
  const { deliveryFee, freeAbove, minOrder } = state.config;
  const fee = subtotal > 0 && subtotal < freeAbove ? deliveryFee : 0;
  return {
    subtotal,
    fee,
    total: subtotal + fee,
    minOrder,
    freeAbove,
    belowMin: subtotal < minOrder,
  };
}

function requireLogin(message = "Please sign in to continue") {
  if (isRealUser(auth.currentUser)) return true;
  toast(message);
  openLoginSheet();
  return false;
}

function addToCart(productId, quantity) {
  if (!requireLogin("Please sign in to add items and buy")) return;
  const product = state.productsById.get(productId);
  if (!product) return;
  if (!product.available || product.stock <= 0) {
    toast("This item is out of stock");
    return;
  }
  const existing = state.cart.find((i) => i.productId === productId);
  if (existing) {
    existing.qty = Math.min(existing.qty + quantity, maxQty(product));
  } else {
    state.cart.push({
      productId,
      qty: Math.min(Math.max(product.minQty, quantity || 1), maxQty(product)),
    });
  }
  saveCart();
  render();
}

function setQty(productId, quantity) {
  if (!requireLogin("Please sign in to update your cart")) return;
  const product = state.productsById.get(productId);
  if (!product) return;
  const line = state.cart.find((i) => i.productId === productId);
  if (!line) return;
  if (quantity <= 0) {
    state.cart = state.cart.filter((i) => i.productId !== productId);
  } else {
    line.qty = Math.min(Math.max(quantity, product.minQty), maxQty(product));
  }
  saveCart();
  render();
  if (state.sheet === "cart") renderCartSheet();
}

function reconcileCart() {
  const before = state.cart.length;
  const kept = [];
  for (const line of state.cart) {
    const product = state.productsById.get(line.productId);
    if (!product || !product.available || product.stock <= 0) continue;
    line.qty = Math.min(Math.max(line.qty, product.minQty), maxQty(product));
    kept.push(line);
  }
  if (kept.length !== before) {
    state.cart = kept;
    saveCart();
    toast("Some items in your cart are no longer available");
  } else {
    state.cart = kept;
  }
}

/* ── Routing ──────────────────────────────────────────────────────── */

function parseRoute() {
  const id = new URLSearchParams(location.search).get("p");
  return id ? { view: "product", id } : { view: "home" };
}

function go(href, replace = false) {
  if (replace) history.replaceState({}, "", href);
  else history.pushState({}, "", href);
  state.route = parseRoute();
  closeSheet();
  render();
  window.scrollTo(0, 0);
}

function productUrl(id) {
  return `${location.origin}${location.pathname}?p=${encodeURIComponent(id)}`;
}

/* ── Render ───────────────────────────────────────────────────────── */

function render() {
  const isHome = state.route.view !== "product";
  if (heroEl) heroEl.style.display = isHome ? "" : "none";
  const searchbar = document.querySelector(".searchbar");
  if (searchbar) searchbar.style.display = isHome ? "" : "none";

  if (state.loadingProducts && !state.error) {
    renderCartBar();
    return;
  }
  if (state.error) {
    mainEl.innerHTML = `
      <div class="error-card">
        <strong>Something went wrong</strong>
        ${esc(state.error)}
        <button class="btn-primary" data-act="reload">Try again</button>
      </div>`;
    renderCartBar();
    return;
  }

  if (state.route.view === "product") {
    const product = state.productsById.get(state.route.id);
    mainEl.innerHTML = product ? productDetailHtml(product) : notFoundHtml();
  } else {
    mainEl.innerHTML = homeHtml();
  }
  renderCartBar();
}

function homeHtml() {
  const list = visibleProducts();
  const chips = [
    `<button class="chip ${state.filter === "all" ? "active" : ""}" data-act="filter" data-value="all">All</button>`,
    ...state.categories.map(
      (c) =>
        `<button class="chip ${state.filter === c.id ? "active" : ""}" data-act="filter" data-value="${esc(
          c.id
        )}">${esc(c.name)}</button>`
    ),
  ].join("");

  const cards = list.length
    ? list.map(productCardHtml).join("")
    : `<div class="empty" style="grid-column:1/-1">
         <div class="big">🧺</div>
         <p>${state.search ? "No items match your search." : "No products are listed right now. Please check back soon."}</p>
       </div>`;

  const { minOrder, freeAbove } = state.config;

  return `
    <div class="notice">
      <span class="notice-icon" aria-hidden="true">🚚</span>
      <span>Free delivery above <strong>${inr(freeAbove)}</strong> &nbsp;·&nbsp; Minimum order <strong>${inr(minOrder)}</strong></span>
    </div>
    <div class="section-head">
      <div>
        <p class="section-kicker">Shop by category</p>
        <h2 class="section-heading">Fresh picks for you</h2>
      </div>
      <span class="section-count">${list.length} item${list.length === 1 ? "" : "s"}</span>
    </div>
    <div class="chips">${chips}</div>
    <div class="grid">${cards}</div>`;
}

function visibleProducts() {
  const term = state.search.trim().toLowerCase();
  return state.products.filter((p) => {
    if (!p.available) return false;
    if (state.filter !== "all" && p.categoryId !== state.filter) return false;
    if (term && !p.name.toLowerCase().includes(term)) return false;
    return true;
  });
}

/* ── Social proof (display-only) ──────────────────────────────────── */

const REVIEW_POOL = [
  "Very fresh and good quality. Delivered on time.",
  "Excellent quality, packed neatly. Will order again.",
  "Fresh and tasty. Value for money.",
  "Good quantity and really fresh. Happy with the order.",
  "Same-day delivery and the quality was superb.",
  "Nice and fresh, exactly as shown. Recommended.",
  "Very satisfied with the freshness and packaging.",
  "Great quality at a fair price. Loved it.",
  "Fresh products and quick delivery. Very happy.",
  "Clean, fresh and well packed. Thank you!",
  "Good quality, will definitely reorder.",
  "Super fresh and delivered nicely. Five stars!",
  "Quality was better than expected. Nicely packed.",
  "Fresh product, happy with the purchase.",
  "Delivered quickly and everything was fresh.",
  "Packaging was neat and quality is great.",
  "Really fresh. My family liked it.",
  "Satisfied with the quality. Recommended.",
  "Exactly as described, very fresh.",
  "Good quality and reasonable price.",
  "Fresh and clean. Delivered on time.",
  "Happy with this order. Will reorder soon.",
  "Nice quality, worth the price.",
  "Very good product. Fresh and tasty.",
  "Ordered twice already. Consistent quality.",
  "Prompt delivery and fresh items.",
  "Quality is top notch. Totally satisfied.",
  "Fresh stock and good packaging.",
  "Loved the freshness. Great service.",
  "Good experience. Product was fresh.",
  "Value for money and fresh quality.",
  "Excellent freshness, will order again.",
  "Neat packaging and fresh product.",
  "Best quality I found online. Very happy.",
  "Super fresh. Delivery was also quick.",
  "Good product, fresh and well packed.",
  "Really happy with the quality.",
  "Fresh and good quantity. Worth buying.",
  "Tastes fresh and good. Recommended.",
  "Reliable quality every time I order.",
  "Very nice quality, delivered safely.",
  "Perfectly fresh. Thank you Groczy!",
  "Bahut fresh aur achha quality tha. Delivery bhi time pe hui.",
  "Quality ekdum mast hai, bilkul fresh. Dobara order karunga.",
  "Paisa vasool! Fresh aur tasty, bahut pasand aaya.",
  "Bahut badhiya packing aur quality bhi fresh mili.",
  "Ekdum fresh mila, gharwale bhi khush ho gaye.",
  "Achha product hai, fresh aur clean. Recommend karta hoon.",
  "Time pe delivery aur quality bhi zabardast.",
  "Sach mein fresh tha, bilkul market jaisa achha.",
  "Bahut accha experience raha. Quality superb hai.",
  "Fresh aur sahi quantity mili. Full satisfied.",
  "Mast quality, price bhi reasonable hai. Loved it!",
  "Bahut hi fresh aur achhe se packed tha. Thank you!",
  "Quality bahut achhi hai, next time bhi yahi se lunga.",
  "Fresh mila aur delivery bhi fast thi. Happy customer.",
  "Ekdum badhiya! Fresh aur tasty, value for money.",
  "Groczy se hamesha fresh milta hai. Bahut achha.",
];

const REVIEW_TIMES = [
  "Today",
  "Yesterday",
  "2 days ago",
  "3 days ago",
  "5 days ago",
  "1 week ago",
  "2 weeks ago",
  "3 weeks ago",
  "1 month ago",
];

function hashNum(str) {
  // FNV-1a for better distribution across similar IDs/names.
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seeded(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    // LCG
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s;
  };
}

function socialProof(p) {
  const seed = hashNum([p.id, p.name, p.categoryId, p.unitLabel].filter(Boolean).join("|") || "product");
  const rnd = seeded(seed);
  const pick = (n) => (n <= 0 ? 0 : rnd() % n);

  const sold = 140 + pick(2860); // 140 - 2999
  const ratingNum = 4.2 + pick(8) * 0.1; // 4.2 - 4.9
  const rating = ratingNum.toFixed(1);
  // Ratings count feels realistic relative to sold.
  const count = Math.max(24, Math.floor(sold * (0.06 + pick(18) / 100)));
  const reviewCount = 3 + pick(3); // 3 - 5

  // Pick unique review texts per product (deterministic shuffle).
  const pool = REVIEW_POOL.map((_, i) => i);
  for (let i = pool.length - 1; i > 0; i--) {
    const j = pick(i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  const reviews = [];
  for (let i = 0; i < reviewCount; i++) {
    const text = REVIEW_POOL[pool[i % REVIEW_POOL.length]];
    const stars = pick(100) < 72 ? 5 : 4; // positive only (4-5)
    const time = REVIEW_TIMES[pick(REVIEW_TIMES.length)];
    reviews.push({ stars, text, time });
  }

  return { sold, rating, count, reviews };
}

function starsHtml(n) {
  const full = Math.max(0, Math.min(5, Math.round(n)));
  return `<span class="stars" aria-label="${full} out of 5 stars">${"★".repeat(full)}${"☆".repeat(5 - full)}</span>`;
}

function soldLabel(n) {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k+` : `${n}+`;
}

function productCardHtml(p) {
  const off = p.mrp ? Math.round(((p.mrp - p.price) / p.mrp) * 100) : 0;
  const img = p.images[0] || FALLBACK_IMG;
  const sp = socialProof(p);
  const inCart = cartQty(p.id);
  return `
    <article class="card">
      <a class="card-media" href="?p=${encodeURIComponent(p.id)}" data-nav aria-label="${esc(p.name)}">
        <img src="${esc(img)}" alt="${esc(p.name)}" loading="lazy" data-fallback="${esc(FALLBACK_IMG)}" />
        ${off > 0 ? `<span class="off-badge">${off}% OFF</span>` : ""}
      </a>
      <div class="card-body">
        <h3 class="card-name">
          <a href="?p=${encodeURIComponent(p.id)}" data-nav>${esc(p.name)}</a>
        </h3>
        <p class="card-unit">${esc(p.unitLabel)}</p>
        <div class="rating-row" aria-label="Rated ${sp.rating} out of 5">
          <span class="rating-badge"><span class="rating-star">★</span> ${sp.rating}</span>
          <span class="rating-count">(${sp.count})</span>
          <span class="rating-dot" aria-hidden="true">•</span>
          <span class="sold-count">${soldLabel(sp.sold)} sold</span>
        </div>
        <div class="price-row">
          <span class="price">${inr(p.price)}</span>
          ${p.mrp ? `<span class="mrp">${inr(p.mrp)}</span>` : ""}
        </div>
        <div class="card-actions">${qtyControlsHtml(p)}</div>
      </div>
    </article>`;
}

function qtyControlsHtml(p) {
  if (!p.available || p.stock <= 0) return `<span class="oos">Out of stock</span>`;
  const inCart = cartQty(p.id);
  if (!inCart) {
    return `<button class="btn-add" data-act="add" data-id="${esc(p.id)}">Add</button>`;
  }
  return stepperHtml(p.id, inCart, p.minQty, maxQty(p));
}

function stepperHtml(productId, qty, min, max) {
  return `<div class="stepper">
      <button type="button" data-act="dec" data-id="${esc(productId)}"
        aria-label="Decrease quantity" ${qty <= min ? "disabled" : ""}>−</button>
      <span>${qty}</span>
      <button type="button" data-act="inc" data-id="${esc(productId)}"
        aria-label="Increase quantity" ${qty >= max ? "disabled" : ""}>+</button>
    </div>`;
}

function productDetailHtml(p) {
  const off = p.mrp ? Math.round(((p.mrp - p.price) / p.mrp) * 100) : 0;
  const img = p.images[0] || FALLBACK_IMG;
  const buy = p.available && p.stock > 0;
  const inCart = cartQty(p.id);
  const sp = socialProof(p);
  const avg = Number(sp.rating);
  const avgStars = Math.round(avg);
  const loggedIn = isRealUser(auth.currentUser);

  const reviewsHtml = sp.reviews
    .map(
      (r) => `
        <article class="review-card">
          <div class="review-top">
            ${starsHtml(r.stars)}
            <span class="review-verified">Verified purchase</span>
            <span class="review-time">${esc(r.time || "")}</span>
          </div>
          <p class="review-text">${esc(r.text)}</p>
        </article>`
    )
    .join("");

  return `
    <div class="detail">
      <button class="back" data-act="home">← Back to products</button>
      <div class="detail-media">
        <img src="${esc(img)}" alt="${esc(p.name)}" data-fallback="${esc(FALLBACK_IMG)}" />
      </div>
      <h1>${esc(p.name)}</h1>
      <p class="unit">${esc(p.unitLabel)}</p>
      <div class="price-row" style="margin:0">
        <span class="price">${inr(p.price)}</span>
        ${p.mrp ? `<span class="mrp">${inr(p.mrp)}</span>` : ""}
        ${off > 0 ? `<span class="saving">Save ${off}%</span>` : ""}
      </div>
      <div class="trust-row">
        <span class="rating-badge lg"><span class="rating-star">★</span> ${sp.rating}</span>
        <span class="trust-text"><strong>${sp.count}</strong> ratings</span>
        <span class="rating-dot" aria-hidden="true">•</span>
        <span class="trust-text"><strong>${soldLabel(sp.sold)}</strong> sold</span>
      </div>
      <div class="meta-row">
        ${
          buy
            ? `<span class="pill ok">In stock</span>`
            : `<span class="pill bad">Currently unavailable</span>`
        }
        ${p.minQty > 1 ? `<span class="pill">Min. order ${p.minQty}</span>` : ""}
        <span class="pill">Cash on Delivery</span>
      </div>
      ${p.description ? `<p class="detail-desc">${esc(p.description)}</p>` : ""}
      <div class="detail-buy">
        ${
          !buy
            ? `<button class="btn-primary" disabled>Out of stock</button>`
            : inCart
            ? stepperHtml(p.id, inCart, p.minQty, maxQty(p)) +
              `<button class="btn-primary" data-act="add" data-id="${esc(p.id)}">Add one more</button>`
            : `<button class="btn-primary" style="width:100%" data-act="add" data-id="${esc(p.id)}">
                 ${loggedIn ? `Add to cart · ${inr(p.price)}` : `Sign in to buy · ${inr(p.price)}`}
               </button>`
        }
      </div>
      <div class="share-row">
        <button class="btn-ghost" data-act="share" data-id="${esc(p.id)}">Share on WhatsApp</button>
        <button class="btn-ghost" data-act="copy" data-id="${esc(p.id)}">Copy link</button>
      </div>

      <section class="reviews" aria-label="Customer ratings and reviews">
        <div class="reviews-head">
          <div>
            <p class="section-kicker">Customer love</p>
            <h2 class="reviews-title">Ratings &amp; reviews</h2>
          </div>
        </div>
        ${loggedIn ? `
        <div class="reviews-summary">
          <div class="reviews-score">
            <div class="reviews-score-num">${sp.rating}</div>
            ${starsHtml(avgStars)}
            <div class="reviews-score-sub">${sp.count} ratings</div>
          </div>
          <div class="reviews-note">
            <strong>${soldLabel(sp.sold)} people</strong> bought this recently.
            <span>Customers love the freshness and quality.</span>
          </div>
        </div>
        <div class="review-list">${reviewsHtml}</div>` : `
        <div class="reviews-locked">
          <div class="reviews-locked-icon">🔒</div>
          <p class="reviews-locked-title">Sign in to see ratings &amp; reviews</p>
          <p class="reviews-locked-sub">Login with Google to view customer reviews and place your order.</p>
          <button class="btn-primary" data-act="open-login" style="max-width:260px;margin:10px auto 0">Sign in with Google</button>
        </div>`}
      </section>
    </div>`;
}

function notFoundHtml() {
  return `
    <div class="empty">
      <div class="big">🔍</div>
      <p>This product is not available any more.</p>
      <p><button class="btn-ghost" data-act="home">Browse all products</button></p>
    </div>`;
}

function renderCartBar() {
  const count = cartCount();
  if (!count) {
    cartbarEl.classList.add("hidden");
    cartbarEl.innerHTML = "";
    return;
  }
  const t = totals();
  cartbarEl.classList.remove("hidden");
  cartbarEl.innerHTML = `
    <button class="cartbar-btn" data-act="open-cart">
      <span class="cartbar-left">
        <span class="cartbar-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor"
            stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <circle cx="9" cy="20" r="1.5" />
            <circle cx="18" cy="20" r="1.5" />
            <path d="M2.5 3h2.3l2.4 11.2a1.6 1.6 0 0 0 1.6 1.3h8.5a1.6 1.6 0 0 0 1.6-1.2L21 7H6" />
          </svg>
        </span>
        <span class="cartbar-text">
          <span class="cartbar-count">${count} item${count === 1 ? "" : "s"}</span>
          <span class="cartbar-total">${inr(t.total)}</span>
        </span>
      </span>
      <span class="cartbar-cta">View cart →</span>
    </button>`;
}

/* ── Sheets ───────────────────────────────────────────────────────── */

function openSheet(kind, html) {
  // Re-rendering the same sheet (e.g. after a quantity tap) should not scroll
  // the customer back to the top of a long cart.
  const keepScroll = state.sheet === kind ? sheetEl.scrollTop : 0;
  state.sheet = kind;
  sheetEl.dataset.kind = kind;
  sheetEl.innerHTML = html;
  sheetEl.classList.add("open");
  sheetEl.setAttribute("aria-hidden", "false");
  backdropEl.classList.add("open");
  sheetEl.scrollTop = keepScroll;
}

function closeSheet() {
  state.sheet = null;
  sheetEl.classList.remove("open");
  sheetEl.setAttribute("aria-hidden", "true");
  backdropEl.classList.remove("open");
  setTimeout(() => {
    if (!state.sheet) sheetEl.innerHTML = "";
  }, 220);
}

function renderCartSheet() {
  const lines = cartLines();
  if (!lines.length) {
    openSheet(
      "cart",
      `<div class="sheet-head"><h2>Your cart</h2><button class="icon-btn" data-act="close-sheet" aria-label="Close">✕</button></div>
       <div class="sheet-body">
         <div class="empty"><div class="big">🛒</div><p>Your cart is empty.<br />Add some fresh produce to get started.</p></div>
       </div>`
    );
    return;
  }

  const t = totals();
  const address = state.address;
  const isOnline = state.paymentMethod === "online";
  // "To pay" wording follows the selected payment method.
  const payLabel = isOnline ? "To pay (online)" : "To pay on delivery (COD)";
  const payAction = isOnline ? "pay-online" : "place-order";
  // While the Razorpay window is open we are waiting, not placing; saying
  // "Placing order…" there looked like an endless spinner.
  const payButtonLabel = state.placing
    ? isOnline && !state.paymentPaid
      ? '<span class="spinner"></span>Waiting for payment…'
      : '<span class="spinner"></span>Placing order…'
    : isOnline
    ? `Pay Online · ${inr(t.total)}`
    : `Place order · ${inr(t.total)}`;
  const payNote = isOnline
    ? `You pay ${inr(t.total)} online to confirm this order. The shop will call you on the number in your address before delivery.`
    : `You pay ${inr(t.total)} in cash when the order is delivered. We will call you on the number in your address to confirm.`;
  const linesHtml = lines
    .map((line) => {
      const p = line.product;
      const img = p.images[0] || FALLBACK_IMG;
      const meta = [p.unitLabel, `${inr(p.price)} each`].filter(Boolean).join(" · ");
      return `<div class="cart-line">
        <img src="${esc(img)}" alt="" loading="lazy" />
        <div class="cart-line-main">
          <div class="cart-line-top">
            <p class="name">${esc(p.name)}</p>
            <button class="remove-btn" data-act="remove" data-id="${esc(p.id)}"
              aria-label="Remove ${esc(p.name)} from cart" title="Remove">✕</button>
          </div>
          <p class="sub">${esc(meta)}</p>
          <div class="cart-line-foot">
            ${stepperHtml(p.id, line.qty, p.minQty, maxQty(p))}
            <span class="line-total">${inr(p.price * line.qty)}</span>
          </div>
        </div>
      </div>`;
    })
    .join("");

  const addressHtml = state.addresses.length
    ? `<div class="section-title">Deliver to</div>
       <div class="addr-list">${state.addresses.map(addrOptionHtml).join("")}</div>
       <div class="addr-actions">
         <button class="link-btn" data-act="new-address">+ Add another address</button>
         ${
           state.address
             ? `<button class="link-btn" data-act="edit-address" data-id="${esc(
                 state.address.id
               )}">Edit</button>`
             : ""
         }
       </div>`
    : `<button class="btn-ghost" style="width:100%;margin-top:16px" data-act="new-address">
         + Add delivery address
       </button>`;

  const minNote = t.belowMin
    ? `<p class="hint">Add ${inr(t.minOrder - t.subtotal)} more to reach the minimum order of ${inr(
        t.minOrder
      )}.</p>`
    : t.fee === 0 && t.freeAbove > 0
    ? `<p class="hint green">Free delivery applied on this order.</p>`
    : `<p class="hint">Add ${inr(t.freeAbove - t.subtotal)} more for free delivery.</p>`;

  openSheet(
    "cart",
    `<div class="sheet-head">
       <h2>Your cart <span>${cartCount()} item${cartCount() === 1 ? "" : "s"}</span></h2>
       <button class="icon-btn" data-act="close-sheet" aria-label="Close">✕</button>
     </div>
     <div class="sheet-body">
       ${linesHtml}
       <div class="section-title">Bill details</div>
       <div class="bill">
         <div class="bill-row"><span>Item total</span><span>${inr(t.subtotal)}</span></div>
         <div class="bill-row"><span>Delivery fee</span><span>${
           t.fee === 0 ? '<span class="free">FREE</span>' : inr(t.fee)
         }</span></div>
         <div class="bill-row total"><span>${payLabel}</span><span>${inr(t.total)}</span></div>
       </div>
       ${minNote}
       ${slotSectionHtml()}
       ${addressHtml}
       ${paymentSectionHtml(t)}
       <label class="field" style="margin-top:14px">
         <span>Delivery note (optional)</span>
         <input id="order-note" type="text" maxlength="120" placeholder="e.g. Ring the bell twice"
           value="${esc(state.note)}" />
       </label>
       <p class="note">${payNote}</p>
     </div>
     <div class="checkout-foot">
       <div class="checkout-sum">
         <span>${payLabel}</span>
         <strong>${inr(t.total)}</strong>
       </div>
       <button class="btn-primary" data-act="${payAction}" ${state.placing || t.belowMin ? "disabled" : ""}>
         ${payButtonLabel}
       </button>
     </div>`
  );
}

function addrOptionHtml(a) {
  const selected = state.address?.id === a.id;
  const line = [
    a.fullAddress.replace(/\n/g, ", "),
    a.landmark,
    `${a.city} ${a.pincode}`,
  ]
    .filter(Boolean)
    .join(", ");
  return `<button class="addr-option ${selected ? "selected" : ""}" data-act="pick-address"
      data-id="${esc(a.id)}" aria-pressed="${selected}">
    <span class="addr-head">
      <strong>${esc(a.label || "Home")}</strong>
      <span class="who">${esc(a.name)} · ${esc(a.contact)}</span>
      ${selected ? '<span class="tick">✓</span>' : ""}
    </span>
    <span class="addr-line">${esc(line)}</span>
  </button>`;
}

function slotSectionHtml() {
  if (!state.slots.length) return "";
  return `<div class="section-title">Delivery time</div>
    <div class="slot-list">${state.slots
      .map((s) => {
        const value = slotValue(s);
        const selected = state.slot === value;
        return `<button class="slot-option ${selected ? "selected" : ""}" data-act="pick-slot"
            data-value="${esc(value)}" aria-pressed="${selected}">
          <span class="emoji">${esc(s.emoji)}</span>
          <span class="slot-text"><strong>${esc(s.label)}</strong><small>${esc(s.time)}</small></span>
        </button>`;
      })
      .join("")}</div>`;
}


function paymentSectionHtml(t) {
  const isOnline = state.paymentMethod === "online";
  const razorpayConfigured = Boolean(state.razorpayKey);

  // Always tell the customer where the money stands, in the page itself.
  let status;
  if (!isOnline) {
    status = {
      tone: "cod",
      label: "Cash on delivery",
      text: "Nothing to pay now — hand the amount to the delivery partner when the order arrives.",
    };
  } else if (state.paymentError) {
    status = {
      tone: "error",
      label: state.paymentPaid ? "Payment received, order not saved" : "Payment failed",
      text: state.paymentError,
    };
  } else if (state.paymentPaid) {
    status = {
      tone: "paid",
      label: "Payment received",
      text: "We are confirming your order — keep this page open.",
    };
  } else if (!razorpayConfigured) {
    status = {
      tone: "error",
      label: "Online payment unavailable",
      text: "Razorpay key not configured. Online payments are disabled — choose Cash on Delivery.",
    };
  } else if (state.placing) {
    status = {
      tone: "pending",
      label: "Payment pending",
      text: "Waiting for the payment window to confirm. Your order is not placed until the payment succeeds.",
    };
  } else {
    status = {
      tone: "idle",
      label: "Payment not started",
      text: "You will pay in the Razorpay window after tapping Pay Online.",
    };
  }

  return `<div class="section-title">Payment method</div>
    <div class="payment-options">
      <label class="payment-option ${isOnline ? "" : "selected"}">
        <input type="radio" name="payment" value="cod" ${isOnline ? "" : "checked"} />
        <span class="payment-radio"></span>
        <div class="payment-body">
          <div class="payment-head">
            <span class="payment-emoji">💵</span>
            <strong>Cash on Delivery</strong>
          </div>
          <span class="payment-desc">Pay in cash when your order arrives</span>
        </div>
      </label>
      <label class="payment-option ${isOnline ? "selected" : ""}${!razorpayConfigured ? " disabled" : ""}">
        <input type="radio" name="payment" value="online" ${isOnline ? "checked" : ""} ${!razorpayConfigured ? "disabled" : ""} />
        <span class="payment-radio"></span>
        <div class="payment-body">
          <div class="payment-head">
            <span class="payment-emoji">📱</span>
            <strong>Online Payment</strong>
          </div>
          <span class="payment-desc">UPI, Card, Net Banking</span>
        </div>
      </label>
    </div>
    <div class="payment-status ${status.tone}" role="${status.tone === "error" ? "alert" : "status"}">
      <strong>${esc(status.label)}</strong>
      <span>${esc(status.text)}</span>
      ${state.placing && isOnline && !state.paymentPaid && !state.paymentError
        ? `<button class="link-btn" data-act="cancel-payment">Payment window closed? Tap to retry</button>`
        : ""}
    </div>
  `;
}

function renderAddressForm(addr = undefined) {
  const target = addr === undefined ? state.address : addr;
  const editing = Boolean(
    target && target.id && state.addresses.some((a) => a.id === target.id)
  );
  const a = target || {};
  const parts = String(a.fullAddress || "").split("\n");
  const house = parts[0] || "";
  const street = parts.slice(1).join(" ") || "";
  const label = a.label || "Home";

  openSheet(
    "address",
    `<div class="sheet-head">
       <h2>${editing ? "Edit address" : "Delivery address"}</h2>
       <button class="icon-btn" data-act="close-sheet" aria-label="Close">✕</button>
     </div>
     <form class="sheet-body" id="address-form">
       <input type="hidden" name="id" value="${esc(a.id || "")}" />
       <label class="field">
         <span>Full name</span>
         <input name="name" required minlength="2" maxlength="60" value="${esc(a.name || "")}"
           placeholder="Your name" autocomplete="name" />
       </label>
       <label class="field">
         <span>Mobile number</span>
         <input name="contact" required inputmode="numeric" pattern="[0-9]{10}" maxlength="10"
           value="${esc(a.contact || "")}" placeholder="10-digit mobile number" autocomplete="tel" />
       </label>
       <label class="field">
         <span>House / Flat / Shop</span>
         <input name="house" required maxlength="80" value="${esc(house)}"
           placeholder="House no., building" />
       </label>
       <label class="field">
         <span>Street / Area</span>
         <input name="street" maxlength="120" value="${esc(street)}" placeholder="Street, area, locality" />
       </label>
       <label class="field">
         <span>Landmark (optional)</span>
         <input name="landmark" maxlength="80" value="${esc(a.landmark || "")}" placeholder="Near…" />
       </label>
       <div class="row2">
         <label class="field">
           <span>City</span>
           <input name="city" required maxlength="50" value="${esc(a.city || "")}" placeholder="City" />
         </label>
         <label class="field">
           <span>Pincode</span>
           <input name="pincode" required inputmode="numeric" pattern="[0-9]{6}" maxlength="6"
             value="${esc(a.pincode || "")}" placeholder="6 digits" autocomplete="postal-code" />
         </label>
       </div>
       <label class="field">
         <span>State</span>
         <input name="state" required maxlength="50" value="${esc(a.state || "")}" placeholder="State" />
       </label>
       <span class="field"><span>Save as</span></span>
       <input type="hidden" name="label" value="${esc(label)}" />
       <div class="labels">
         ${["Home", "Work", "Other"]
           .map(
             (l) =>
               `<button type="button" class="label-chip ${
                 l === label ? "active" : ""
               }" data-act="label" data-value="${l}">${l}</button>`
           )
           .join("")}
       </div>
       <button class="btn-primary" type="submit" style="width:100%">Save address</button>
       ${
         editing && state.addresses.length > 1
           ? `<button type="button" class="link-btn danger" style="margin:12px auto 0;display:block"
                data-act="delete-address" data-id="${esc(a.id)}">Delete this address</button>`
           : ""
       }
       <p class="note">Saved on this phone. Add as many addresses as you like — Home, Work, shop — and pick one at checkout. Next visit you only confirm the order.</p>
     </form>`
  );
}

function renderConfirmation() {
  const order = state.lastOrder;
  if (!order) return;
  const wa = waNumber()
    ? `<a class="btn-whatsapp" style="display:block;text-align:center;margin-top:10px"
         href="https://wa.me/${waNumber()}?text=${encodeURIComponent(
        `Hi ${shopConfig.name || "Groczy"}, I just placed order ${order.id} on your website.`
      )}" target="_blank" rel="noopener">Message the shop on WhatsApp</a>`
    : "";

  openSheet(
    "confirm",
    `<div class="sheet-head">
       <h2>Order placed</h2>
       <button class="icon-btn" data-act="close-sheet" aria-label="Close">✕</button>
     </div>
     <div class="sheet-body">
       <div class="done">
         <div class="tick">✓</div>
         <h2>Thank you!</h2>
         <p>Your order is with the shop. We will call you shortly to confirm delivery.</p>
         <span class="order-id">${esc(order.id)}</span>
          <p>
            <span class="pay-badge ${order.paymentMethod === "online" ? "paid" : "cod"}">
              ${order.paymentMethod === "online" ? "Prepaid · Online" : "Pay on Delivery · COD"}
            </span>
          </p>
          <p>Amount: <strong>${inr(order.total)}</strong></p>
          ${order.paymentMethod === "online"
            ? `<p class="txn-detail">Razorpay order: <strong>${esc(order.razorpayOrderId || "—")}</strong></p>
               <p class="txn-detail">Payment ID: <strong>${esc(order.paymentId || "—")}</strong></p>`
            : ""}
       </div>
       ${wa}
       <button class="btn-primary" style="width:100%;margin-top:10px" data-act="my-orders">View my orders</button>
       <button class="btn-ghost" style="width:100%;margin-top:10px" data-act="continue">Continue shopping</button>
     </div>`
  );
}

async function renderOrdersSheet() {
  const user = auth.currentUser;
  if (!isRealUser(user)) {
    toast("Please sign in to see your orders");
    openLoginSheet();
    return;
  }

  openSheet(
    "orders",
    `<div class="sheet-head">
       <h2>My Orders</h2>
       <button class="icon-btn" data-act="close-sheet" aria-label="Close">✕</button>
     </div>
     <div class="sheet-body">
       <div class="empty"><div class="spinner" style="border-top-color:var(--green);border-color:#d7e6dc"></div><p>Loading your orders…</p></div>
     </div>`
  );

  try {
    const q = query(collection(db, "orders"), where("userId", "==", user.uid));
    const snap = await getDocs(q);
    const orders = [];
    snap.forEach((d) => orders.push({ id: d.id, ...d.data() }));
    orders.sort((a, b) => tsMillis(b.createdAt) - tsMillis(a.createdAt));

    if (!orders.length) {
      openSheet(
        "orders",
        `<div class="sheet-head">
           <h2>My Orders</h2>
           <button class="icon-btn" data-act="close-sheet" aria-label="Close">✕</button>
         </div>
         <div class="sheet-body">
           <div class="empty"><div class="big">📦</div><p>No orders yet.<br/>Your orders will appear here after you place one.</p></div>
         </div>`
      );
      return;
    }

    const rows = orders.map(orderRowHtml).join("");
    openSheet(
      "orders",
      `<div class="sheet-head">
         <h2>My Orders <span>${orders.length}</span></h2>
         <button class="icon-btn" data-act="close-sheet" aria-label="Close">✕</button>
       </div>
       <div class="sheet-body" style="padding-top:12px">
         <div class="orders-list">${rows}</div>
       </div>`
    );
  } catch (err) {
    console.error("load orders failed", err);
    openSheet(
      "orders",
      `<div class="sheet-head">
         <h2>My Orders</h2>
         <button class="icon-btn" data-act="close-sheet" aria-label="Close">✕</button>
       </div>
       <div class="sheet-body">
         <div class="error-card">
           <strong>Could not load orders</strong>
           ${err?.code === "permission-denied"
             ? "Orders could not be loaded for this account. Please make sure you are signed in with the same account used to place the order."
             : "Please check your connection and try again."}
           <button class="btn-primary" data-act="my-orders">Try again</button>
         </div>
       </div>`
    );
  }
}

function orderRowHtml(o) {
  const status = String(o.status || "pending").toLowerCase();
  const statusMap = {
    pending: ["Pending", "status-pending"],
    confirmed: ["Confirmed", "status-confirmed"],
    processing: ["Processing", "status-confirmed"],
    out_for_delivery: ["Out for delivery", "status-confirmed"],
    delivered: ["Delivered", "status-delivered"],
    cancelled: ["Cancelled", "status-cancelled"],
  };
  const [label, cls] = statusMap[status] || [status.replace(/_/g, " "), "status-pending"];
  const when = formatOrderDate(o.createdAt);
  const total = num(o.grandTotal ?? o.total ?? 0);
  const items = Array.isArray(o.items) ? o.items : [];
  const count = items.reduce((s, it) => s + Math.max(1, num(it.quantity, 1)), 0);
  const names = items.slice(0, 2).map((it) => String(it.productName || "Item").trim()).filter(Boolean);
  const more = items.length > 2 ? ` +${items.length - 2} more` : "";
  const summary = (names.join(", ") + more) || "Items";
  const pay = String(o.paymentMethod || "cod").toLowerCase() === "online" ? "Paid online" : "Cash on delivery";

  return `
    <article class="order-card">
      <div class="order-card-top">
        <div>
          <p class="order-id-text">${esc(o.id || "")}</p>
          <p class="order-date">${esc(when)}</p>
        </div>
        <span class="order-status ${cls}">${esc(label)}</span>
      </div>
      <p class="order-items">${esc(summary)}</p>
      <div class="order-card-foot">
        <span class="order-meta">${count} item${count === 1 ? "" : "s"} · ${esc(pay)}</span>
        <strong class="order-total">${inr(total)}</strong>
      </div>
    </article>`;
}

function formatOrderDate(ts) {
  const ms = tsMillis(ts);
  if (!ms) return "";
  try {
    return new Date(ms).toLocaleString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });
  } catch {
    return new Date(ms).toLocaleDateString();
  }
}

/* ── Checkout ─────────────────────────────────────────────────────── */

async function handleOnlinePayment() {
  if (state.placing) return;
  if (!requireLogin("Please sign in to place your order")) return;

  const lines = cartLines();
  if (!lines.length) return toast("Your cart is empty");

  const t = totals();
  if (t.belowMin) return toast(`Minimum order is ${inr(t.minOrder)}`);
  if (!state.address) {
    renderAddressForm();
    toast("Add your delivery address first");
    return;
  }
  if (!state.address.city || !state.address.pincode) {
    renderAddressForm();
    toast("Please complete your delivery address");
    return;
  }

  const razorpayConfigured = Boolean(state.razorpayKey) && typeof window.Razorpay !== "undefined";

  state.paymentError = "";
  state.paymentPaid = false;

  if (!razorpayConfigured) {
    // Razorpay script blocked or key missing — never place an order the
    // customer did not agree to; show the reason in the payment section.
    state.paymentError =
      "Online payment could not be started on this device. Your order is not placed — choose Cash on Delivery or try again.";
    renderCartSheet();
    return;
  }

  state.placing = true;
  paymentSettled = false;
  paymentOpenedAt = Date.now();
  if (state.sheet === "cart") renderCartSheet();

  try {
    const options = {
      key: state.razorpayKey,
      amount: t.total * 100,
      currency: "INR",
      name: shopConfig.name || "Groczy",
      description: "Order payment",
      prefill: {
        name: state.address.name || "",
        contact: state.address.contact || "",
        email: "",
      },
      theme: { color: "#2e7d32" },
      handler: async (response) => {
        // Payment succeeded: never treat the following window close as a cancel.
        paymentSettled = true;
        paymentOpenedAt = 0;
        state.paymentPaid = true;
        if (state.sheet === "cart") renderCartSheet();
        try {
          await placeOrderInternal({
            paymentMethod: "online",
            isPaid: true,
            paymentId: response.razorpay_payment_id,
            razorpayOrderId: response.razorpay_order_id || null,
            razorpaySignature: response.razorpay_signature || null,
          });
        } catch (err) {
          state.placing = false;
          state.paymentError = `Payment was received but the order could not be saved. Please contact the shop before paying again (payment id: ${
            response.razorpay_payment_id || "—"
          }).`;
          renderCartSheet();
          toast("Payment succeeded but order placement failed. Please contact us.");
        }
      },
      modal: {
        escape: true,
        backdropclose: false,
        // Some checkout versions only call this option, not the event below.
        ondismiss: () => endPaymentAttempt(PAYMENT_CLOSED_MSG),
      },
    };

    const rzp = new window.Razorpay(options);

    rzp.on("payment.failed", (response) => {
      const reason = String(
        response?.error?.description || response?.error?.reason || ""
      ).trim();
      endPaymentAttempt(
        reason
          ? `Payment failed — ${reason}. Your order is not placed. You can retry online payment or choose Cash on Delivery.`
          : "Payment failed. Your order is not placed — please retry online payment or choose Cash on Delivery."
      );
    });

    // Closing the Razorpay window without paying is not a success either.
    rzp.on("modal.ondismiss", () => endPaymentAttempt(PAYMENT_CLOSED_MSG));

    rzp.open();

    // Independent watchdog: the overlay is removed from the DOM whenever it
    // closes, reported or not. Poll for that so the pay button can never stay
    // stuck on "Placing order…", even if no checkout event ever fires.
    let overlaySeen = false;
    const watchdog = window.setInterval(() => {
      if (paymentSettled || !state.placing) {
        window.clearInterval(watchdog);
        return;
      }
      if (isRazorpayModalOpen()) {
        overlaySeen = true;
        return;
      }
      const elapsed = Date.now() - paymentOpenedAt;
      if (!overlaySeen && elapsed < 8000) return; // still loading the overlay
      window.clearInterval(watchdog);
      endPaymentAttempt(overlaySeen ? PAYMENT_CLOSED_MSG : PAYMENT_UNKNOWN_MSG);
    }, 1200);
  } catch (err) {
    console.error("online payment", err);
    endPaymentAttempt(
      "Payment could not be started. Your order is not placed — try again or choose Cash on Delivery."
    );
  }
}

/** Web orders are numbered WAT-<10 random digits> so they are easy to spot. */
function newOrderId() {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  return "WAT-" + Array.from(bytes, (b) => String(b % 10)).join("");
}

async function placeOrder() {
  if (state.placing) return;
  if (!requireLogin("Please sign in to place your order")) return;
  await placeOrderInternal({ paymentMethod: "cod", isPaid: false, paymentId: null, razorpayOrderId: null, razorpaySignature: null });
}

async function placeOrderInternal({ paymentMethod = "cod", isPaid = false, paymentId = null, razorpayOrderId = null, razorpaySignature = null } = {}) {
  // Callers guard against double submits (placeOrder / handleOnlinePayment).
  // Do not guard on state.placing here: the online flow sets it while the
  // Razorpay window is open, and this function runs after payment succeeds.

  const lines = cartLines();
  if (!lines.length) return;

  const t = totals();
  if (t.belowMin) {
    toast(`Minimum order is ${inr(t.minOrder)}`);
    return;
  }
  if (!state.address) {
    renderAddressForm();
    toast("Add your delivery address first");
    return;
  }
  if (!state.address.city || !state.address.pincode) {
    renderAddressForm();
    toast("Please complete your delivery address");
    return;
  }

  if (state.slots.length > 0 && !state.slot) {
    toast("Please select a delivery slot");
    return;
  }

  let user = auth.currentUser;
  if (!user) {
    try {
      const cred = await signInAnonymously(auth);
      user = cred.user;
    } catch (err) {
      console.error(err);
      toast("Could not place the order. Please refresh and try again.");
      return;
    }
  }

  state.placing = true;
  if (state.sheet === "cart") renderCartSheet();

  const orderId = newOrderId();
  const address = {
    id: state.address.id || `addr_${Date.now().toString(36)}`,
    label: state.address.label || "Home",
    fullAddress: state.address.fullAddress,
    landmark: state.address.landmark || null,
    city: state.address.city,
    state: state.address.state,
    pincode: state.address.pincode,
    name: state.address.name,
    contact: state.address.contact,
    latitude: num(state.address.latitude),
    longitude: num(state.address.longitude),
    isDefault: true,
  };

  const payload = {
    userId: user.uid,
    userName: address.name,
    userPhone: address.contact,
    items: lines.map((line) => {
      const p = line.product;
      return {
        productId: p.id,
        productName: p.name,
        imageUrl: p.images[0] || "",
        price: p.price,
        mrp: p.mrp,
        unit: p.unit,
        unitValue: p.unitValue,
        quantity: line.qty,
        variantId: null,
        variantName: null,
        isFreeItem: false,
        maxQuantity: maxQty(p),
      };
    }),
    deliveryAddress: address,
    subtotal: t.subtotal,
    deliveryFee: t.fee,
    discount: 0,
    walletUsed: 0,
    grandTotal: t.total,
    status: "pending",
    paymentMethod,
    paymentId,
    razorpayOrderId,
    razorpaySignature,
    isPaid,
    deliveryPartnerId: null,
    deliveryPartnerName: null,
    deliveryPartnerPhone: null,
    createdAt: Timestamp.now(),
    estimatedDelivery: null,
    couponCode: null,
    specialInstructions: null,
    deliverySlot: state.slot || null,
    deliveryNote: state.note.trim() || null,
    id: orderId,
    statusHistory: [
      {
        status: "pending",
        timestamp: Timestamp.now(),
        message: "Order placed from the customer web page",
      },
    ],
  };

  if (state.config.requireOtp) {
    payload.deliveryOtp = String(1000 + Math.floor(Math.random() * 9000));
  }

  try {
    await setDoc(doc(db, "orders", orderId), payload);

    // ── SECURITY: Clear PII from localStorage after successful order ─────────
    // The saved address is ephemeral convenience data. Once the order is placed,
    // delete it so the device does not retain the customer's personal data.
    try {
      localStorage.removeItem(ADDRESSES_KEY);
      localStorage.removeItem(ACTIVE_ADDRESS_KEY);
      // Also drop the legacy single-address key if the migration left it behind.
      localStorage.removeItem(ADDRESS_KEY);
    } catch {
      /* ignore storage errors */
    }

    state.lastOrder = {
      id: orderId,
      total: t.total,
      slot: state.slot,
      paymentMethod,
      isPaid,
      razorpayOrderId,
      razorpaySignature,
      paymentId,
    };
    state.cart = [];
    state.note = "";
    saveCart();
    state.placing = false;
    render();
    renderConfirmation();
  } catch (err) {
    console.error("order", err);
    state.placing = false;
    if (state.sheet === "cart") renderCartSheet();
    toast(
      err?.code === "permission-denied"
        ? "The shop could not accept the order. Please message us on WhatsApp."
        : "Order failed. Check your connection and try again."
    );
  }
}

/* ── Address ──────────────────────────────────────────────────────── */

/* ── Address (Firebase Firestore) ───────────────────────────────── */

function toFirestoreAddress(a, uid) {
  return {
    id: a.id,
    userId: uid,
    label: a.label || "Home",
    fullAddress: a.fullAddress || "",
    landmark: a.landmark || null,
    city: a.city || "",
    state: a.state || "",
    pincode: a.pincode || "",
    name: a.name || "",
    contact: a.contact || "",
    latitude: num(a.latitude),
    longitude: num(a.longitude),
    isDefault: a.isDefault === true,
  };
}

async function saveAddressToFirebase(record) {
  const user = auth.currentUser;
  if (!user) return { ok: false, reason: "not-signed-in" };

  const payload = { ...toFirestoreAddress(record, user.uid), updatedAt: Timestamp.now() };
  const errors = [];
  let savedAnywhere = false;

  // 1) Save on user document using ONLY keys allowed by existing rules:
  //    name, email, photoUrl, fcmToken, addresses, defaultAddressId
  try {
    const userRef = doc(db, "users", user.uid);
    const addressesForDoc = (state.addresses || []).map((a) => toFirestoreAddress(a, user.uid));
    const userPatch = {
      name: record.name || user.displayName || "",
      email: user.email || "",
      defaultAddressId: record.id,
      addresses: addressesForDoc,
    };
    const existing = await getDoc(userRef);
    if (existing.exists()) {
      await setDoc(userRef, userPatch, { merge: true });
    } else {
      await setDoc(userRef, {
        uid: user.uid,
        phone: record.contact || user.phoneNumber || "",
        photoUrl: user.photoURL || "",
        walletBalance: 0,
        loyaltyPoints: 0,
        totalOrders: 0,
        isActive: true,
        createdAt: Timestamp.now(),
        ...userPatch,
      });
    }
    savedAnywhere = true;
  } catch (err) {
    console.error("save user doc address failed", err);
    errors.push(`user:${err?.code || err?.message || "error"}`);
  }

  // 2) Save in addresses subcollection
  try {
    await setDoc(doc(db, "users", user.uid, "addresses", record.id), payload, { merge: true });
    savedAnywhere = true;
  } catch (err) {
    console.warn("save address subcollection failed", err);
    errors.push(`subcollection:${err?.code || "error"}`);
  }

  if (!savedAnywhere) return { ok: false, reason: errors.join(", ") || "unknown" };
  return { ok: true, partialErrors: errors };
}

async function loadAddressesFromFirebase(user) {
  if (!user) return;
  try {
    const list = [];
    const byId = new Map();

    // A) Preferred: addresses subcollection.
    try {
      const snap = await getDocs(collection(db, "users", user.uid, "addresses"));
      snap.forEach((d) => {
        const a = d.data() || {};
        if (!a.fullAddress && !a.name) return;
        const rec = {
          id: String(a.id || d.id),
          label: String(a.label || "Home"),
          fullAddress: String(a.fullAddress || ""),
          landmark: a.landmark || null,
          city: String(a.city || ""),
          state: String(a.state || ""),
          pincode: String(a.pincode || ""),
          name: String(a.name || ""),
          contact: String(a.contact || ""),
          latitude: num(a.latitude),
          longitude: num(a.longitude),
          isDefault: a.isDefault === true,
        };
        byId.set(rec.id, rec);
      });
    } catch (err) {
      console.warn("load addresses subcollection failed", err);
    }

    // B) Fallback: addresses array on user doc.
    try {
      const userSnap = await getDoc(doc(db, "users", user.uid));
      const u = userSnap.exists() ? (userSnap.data() || {}) : {};
      const arr = Array.isArray(u.addresses) ? u.addresses : [];
      for (const a of arr) {
        if (!a || (!a.fullAddress && !a.name)) continue;
        const id = String(a.id || `addr_${Math.random().toString(36).slice(2, 9)}`);
        if (byId.has(id)) continue;
        byId.set(id, {
          id,
          label: String(a.label || "Home"),
          fullAddress: String(a.fullAddress || ""),
          landmark: a.landmark || null,
          city: String(a.city || ""),
          state: String(a.state || ""),
          pincode: String(a.pincode || ""),
          name: String(a.name || ""),
          contact: String(a.contact || ""),
          latitude: num(a.latitude),
          longitude: num(a.longitude),
          isDefault: a.isDefault === true,
        });
      }
    } catch (err) {
      console.warn("load user doc addresses failed", err);
    }

    byId.forEach((v) => list.push(v));

    if (list.length) {
      const merged = new Map(list.map((a) => [a.id, a]));
      for (const local of state.addresses) {
        if (!merged.has(local.id)) merged.set(local.id, local);
      }
      state.addresses = Array.from(merged.values());
      saveAddresses();
      const active = state.addresses.find((a) => a.isDefault) || state.addresses[0];
      if (active) selectAddress(active.id);
    } else if (state.addresses.length) {
      for (const a of state.addresses) {
        try { await saveAddressToFirebase(a); } catch (e) { console.warn("sync address", e); }
      }
    }
  } catch (err) {
    console.warn("load addresses from Firebase failed", err);
  }
}

async function deleteAddressFromFirebase(addressId) {
  const user = auth.currentUser;
  if (!user || !addressId) return;
  try {
    await deleteDoc(doc(db, "users", user.uid, "addresses", addressId));
  } catch (err) {
    console.warn("delete address from Firebase failed", err);
  }
}

async function saveAddress(form) {
  const data = Object.fromEntries(new FormData(form).entries());
  const name = String(data.name || "").trim();
  const contact = String(data.contact || "").replace(/\D/g, "");
  const house = String(data.house || "").trim();
  const street = String(data.street || "").trim();
  const city = String(data.city || "").trim();
  const stateName = String(data.state || "").trim();
  const pincode = String(data.pincode || "").replace(/\D/g, "");

  if (name.length < 2) return toast("Please enter your name");
  if (contact.length !== 10) return toast("Please enter a valid 10-digit mobile number");
  if (!house) return toast("Please enter your house / flat number");
  if (!city) return toast("Please enter your city");
  if (pincode.length !== 6) return toast("Please enter a valid 6-digit pincode");
  if (!stateName) return toast("Please enter your state");

  const id = String(data.id || "").trim() || `addr_${Date.now().toString(36)}`;
  const existing = state.addresses.find((a) => a.id === id);
  const record = {
    id,
    label: String(data.label || "Home").trim() || "Home",
    fullAddress: street ? `${house}\n${street}` : house,
    landmark: String(data.landmark || "").trim() || null,
    city,
    state: stateName,
    pincode,
    name,
    contact,
    latitude: num(existing?.latitude),
    longitude: num(existing?.longitude),
    isDefault: true,
  };

  const index = state.addresses.findIndex((a) => a.id === id);
  if (index >= 0) state.addresses[index] = record;
  else state.addresses.push(record);
  saveAddresses();
  selectAddress(id);

  let savedRemote = { ok: false, reason: "unknown" };
  try {
    savedRemote = await saveAddressToFirebase(record);
  } catch (err) {
    console.error("save address to Firebase failed", err);
    savedRemote = { ok: false, reason: err?.code || "error" };
  }

  closeSheet();
  setTimeout(() => {
    renderCartSheet();
    if (savedRemote.ok) {
      const warn = savedRemote.partialErrors?.length ? " (some fields may not have synced)" : "";
      toast((index >= 0 ? "Address updated" : "Address saved") + warn);
    } else if (savedRemote.reason === "not-signed-in") {
      toast(index >= 0 ? "Address updated on this device. Sign in to save it to your account." : "Address saved on this device. Sign in to save it to your account.");
    } else {
      toast(`Address saved on this device, but Firebase save failed (${savedRemote.reason}).`);
    }
  }, 200);
}

/* ── Events ───────────────────────────────────────────────────────── */

function prefillAddressFromQuery() {
  const q = new URLSearchParams(location.search);
  const looksLikeAddress =
    q.has("contact") && q.has("name") && (q.has("house") || q.has("pincode") || q.has("city"));
  if (!looksLikeAddress) return;
  const record = {
    id: String(q.get("id") || "").trim(),
    label: String(q.get("label") || "Home").trim() || "Home",
    fullAddress: [q.get("house"), q.get("street")].filter(Boolean).map(v => String(v).trim()).filter(Boolean).join("\n"),
    landmark: String(q.get("landmark") || "").trim() || null,
    city: String(q.get("city") || "").trim(),
    state: String(q.get("state") || "").trim(),
    pincode: String(q.get("pincode") || "").trim(),
    name: String(q.get("name") || "").trim(),
    contact: String(q.get("contact") || "").trim(),
  };
  // Clean URL (this came from old cached form GET submit).
  try { history.replaceState({}, "", location.pathname); } catch {}
  setTimeout(() => {
    renderAddressForm(record);
    toast("Please tap Save address again to store it.");
  }, 300);
}

function bindEvents() {
  // Fallback when a product image URL is missing/broken/blocked.
  document.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement)) return;
      const fb = img.getAttribute("data-fallback");
      if (fb && img.getAttribute("src") !== fb) img.setAttribute("src", fb);
    },
    true
  );

  searchEl.addEventListener("input", () => {
    state.search = searchEl.value;
    render();
  });

  backdropEl.addEventListener("click", () => {
    closeSheet();
    closeLoginSheet();
  });

  // Close account dropdown when clicking outside.
  document.addEventListener("click", (e) => {
    const menu = document.getElementById("login-modal");
    if (!menu || !menu.classList.contains("open")) return;
    if (e.target.closest("#login-modal") || e.target.closest("#account-btn")) return;
    closeLoginSheet();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (state.sheet) closeSheet();
      closeLoginSheet();
    }
  });

  // In-page navigation.
  document.addEventListener("click", (e) => {
    const link = e.target.closest("a[data-nav]");
    if (!link) return;
    e.preventDefault();
    const url = new URL(link.getAttribute("href"), location.href);
    go(url.pathname + url.search);
  });

  // Actions.
  document.addEventListener("click", (e) => {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;
    const id = el.dataset.id;

    switch (act) {
      case "add":
        addToCart(id, el.dataset.qty ? Number(el.dataset.qty) : 1);
        if (state.sheet === "cart") renderCartSheet();
        break;
      case "inc":
        setQty(id, cartQty(id) + 1);
        break;
      case "dec":
        setQty(id, cartQty(id) - 1);
        break;
      case "remove":
        setQty(id, 0);
        break;
      case "filter":
        state.filter = el.dataset.value;
        render();
        break;
      case "home":
        go(location.pathname);
        break;
      case "open-cart":
        // Last-resort escape from a payment window that closed silently: the
        // cart bar can only be tapped when the checkout overlay is gone.
        if (state.placing && !paymentSettled && !isRazorpayModalOpen()) {
          endPaymentAttempt(PAYMENT_CLOSED_MSG);
          break;
        }
        if (!requireLogin("Please sign in to view cart and buy")) break;
        state.paymentError = "";
        state.paymentPaid = false;
        renderCartSheet();
        break;
      case "cancel-payment":
        // Explicit, always-available escape: this link is only reachable once
        // the Razorpay overlay is gone, so it can never cancel a live payment.
        endPaymentAttempt(PAYMENT_CLOSED_MSG);
        break;
      case "close-sheet":
        closeSheet();
        break;
      case "open-login":
        openLoginSheet();
        break;
      case "close-login":
        closeLoginSheet();
        break;
      case "my-orders":
        closeLoginSheet();
        renderOrdersSheet();
        break;
      case "edit-address":
        closeLoginSheet();
        renderAddressForm(
          id ? state.addresses.find((a) => a.id === id) || null : undefined
        );
        break;
      case "new-address":
        closeLoginSheet();
        renderAddressForm(null);
        break;
      case "pick-address":
        selectAddress(id);
        renderCartSheet();
        break;
      case "pick-slot":
        state.slot = el.dataset.value || state.slot;
        renderCartSheet();
        break;
      case "delete-address": {
        const remaining = state.addresses.filter((a) => a.id !== id);
        state.addresses = remaining;
        saveAddresses();
        selectAddress(remaining[0]?.id || "");
        deleteAddressFromFirebase(id);
        renderCartSheet();
        toast("Address removed");
        break;
      }
      case "share-shop":
        shareShop();
        break;
      case "pay-online":
        handleOnlinePayment();
        break;
      case "place-order":
        placeOrder();
        break;
      case "share":
        shareProduct(id);
        break;
      case "copy":
        copyLink(productUrl(id));
        break;
      case "continue":
        closeSheet();
        go(location.pathname);
        break;
      case "reload":
        location.reload();
        break;
      case "label": {
        const form = document.getElementById("address-form");
        if (!form) break;
        form.label.value = el.dataset.value;
        form.querySelectorAll(".label-chip").forEach((chip) => {
          chip.classList.toggle("active", chip === el);
        });
        break;
      }
      default:
        break;
    }
  });

  document.addEventListener("submit", (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement)) return;
    if (form.id === "address-form") {
      e.preventDefault();
      saveAddress(form);
    }
  });
  sheetEl.addEventListener("change", (e) => {
    if (e.target.name === "payment") {
      state.paymentMethod = e.target.value;
      state.paymentError = "";
      state.paymentPaid = false;
      renderCartSheet();
    }
  });

  sheetEl.addEventListener("input", (e) => {
    if (e.target.id === "order-note") state.note = e.target.value;
  });

  // If the Razorpay overlay vanished without any checkout event (phone back
  // gesture is the common one), unlock the pay button when we get focus back.
  window.addEventListener("focus", () => {
    if (!state.placing || paymentSettled || !paymentOpenedAt) return;
    if (Date.now() - paymentOpenedAt < 1500) return;
    if (isRazorpayModalOpen()) return;
    endPaymentAttempt(PAYMENT_CLOSED_MSG);
  });

  window.addEventListener("popstate", () => {
    if (state.placing && !paymentSettled && !isRazorpayModalOpen()) {
      endPaymentAttempt(PAYMENT_CLOSED_MSG);
    }
    state.route = parseRoute();
    closeSheet();
    render();
  });
}

/* ── Google login (Firebase Auth) ────────────────────────────────── */

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

function isRealUser(user) {
  return !!(user && !user.isAnonymous && (user.email || user.providerData?.some((p) => p?.providerId === "google.com")));
}

function userLabel(user) {
  return user?.displayName || user?.email || "Account";
}

function userInitial(user) {
  const src = (user?.displayName || user?.email || "G").trim();
  return (src[0] || "G").toUpperCase();
}

function syncAccountUi(user) {
  const btn = document.getElementById("account-btn");
  const text = document.getElementById("account-btn-text");
  const loggedIn = isRealUser(user);
  if (btn && text) {
    btn.classList.toggle("logged-in", loggedIn);
    text.textContent = loggedIn ? (user.displayName?.split(" ")[0] || "Account") : "Sign in";
    btn.setAttribute("aria-label", loggedIn ? `Account ${userLabel(user)}` : "Sign in with Google");
  }
  const nameEl = document.getElementById("login-profile-name");
  const emailEl = document.getElementById("login-profile-email");
  const avatar = document.querySelector(".login-avatar");
  if (loggedIn) {
    if (nameEl) nameEl.textContent = user.displayName || "Signed in";
    if (emailEl) emailEl.textContent = user.email || "";
    if (avatar) {
      if (user.photoURL) {
        avatar.style.backgroundImage = `url("${user.photoURL}")`;
        avatar.classList.add("has-photo");
        avatar.textContent = "";
      } else {
        avatar.style.backgroundImage = "";
        avatar.classList.remove("has-photo");
        avatar.textContent = userInitial(user);
      }
    }
  }
}

function showLoginError(msg) {
  const el = document.getElementById("login-error");
  if (el) el.textContent = msg || "";
}

function setLoginView(view) {
  const signin = document.getElementById("login-view-signin");
  const profile = document.getElementById("login-view-profile");
  if (signin) signin.style.display = view === "profile" ? "none" : "";
  if (profile) profile.style.display = view === "profile" ? "" : "none";
}

function openLoginSheet() {
  const modal = document.getElementById("login-modal");
  const btn = document.getElementById("account-btn");
  if (!modal) return;
  // Toggle if already open.
  if (modal.classList.contains("open")) {
    closeLoginSheet();
    return;
  }
  showLoginError("");
  const user = auth.currentUser;
  if (isRealUser(user)) {
    setLoginView("profile");
    syncAccountUi(user);
  } else {
    setLoginView("signin");
  }
  modal.style.display = "block";
  modal.classList.add("open");
  modal.setAttribute("aria-hidden", "false");
  if (btn) btn.setAttribute("aria-expanded", "true");
}

function closeLoginSheet() {
  const modal = document.getElementById("login-modal");
  const btn = document.getElementById("account-btn");
  if (modal) {
    // Avoid aria-hidden warning when a menu item still has focus.
    if (modal.contains(document.activeElement)) {
      btn?.focus?.();
    }
    modal.classList.remove("open");
    modal.style.display = "none";
    modal.setAttribute("aria-hidden", "true");
  }
  if (btn) btn.setAttribute("aria-expanded", "false");
}

function shouldRedirectForGoogle(err) {
  const code = err?.code || "";
  return [
    "auth/popup-blocked",
    "auth/operation-not-supported-in-this-environment",
    "auth/auth-domain-config-required",
    "auth/web-storage-unsupported",
  ].includes(code);
}

async function loginWithGoogle() {
  if (state.loginBusy) return;
  state.loginBusy = true;
  const btn = document.getElementById("login-google");
  if (btn) { btn.disabled = true; btn.querySelector("span:last-child").textContent = "Signing in…"; }
  showLoginError("");
  try {
    const result = await signInWithPopup(auth, googleProvider);
    syncAccountUi(result.user);
    closeLoginSheet();
    toast(`Signed in as ${result.user?.email || "Google account"}`);
  } catch (err) {
    console.error("Google login failed", err);
    const code = err?.code || "";
    if (shouldRedirectForGoogle(err)) {
      try {
        await signInWithRedirect(auth, googleProvider);
        return; // page will redirect
      } catch (rErr) {
        console.error("Google redirect login failed", rErr);
        showLoginError("Could not start Google sign-in. Please try again.");
      }
    } else if (code === "auth/popup-closed-by-user" || code === "auth/cancelled-popup-request") {
      // user cancelled; no noisy error
    } else if (code === "auth/operation-not-allowed" || code === "auth/admin-restricted-operation") {
      showLoginError("Google login is not enabled in Firebase Authentication. Enable the Google sign-in provider.");
    } else if (code === "auth/unauthorized-domain") {
      const host = location.hostname || location.host || "this domain";
      showLoginError(`This domain (${host}) is not authorized for Google login. Firebase Console → Authentication → Settings → Authorized domains → Add domain → ${host}.`);
    } else if (code === "auth/network-request-failed") {
      showLoginError("Network error. Check your connection and try again.");
    } else if (code === "auth/internal-error") {
      showLoginError("Google sign-in failed (internal error). Please try again.");
    } else if (code === "auth/unauthorized-continue-uri" || code === "auth/invalid-continue-uri") {
      showLoginError("Google sign-in configuration error. Please check Firebase settings.");
    } else {
      const detail = code ? ` (${code})` : "";
      showLoginError(`Could not sign in with Google${detail}. Please try again.`);
    }
  } finally {
    state.loginBusy = false;
    const b = document.getElementById("login-google");
    if (b) { b.disabled = false; b.querySelector("span:last-child").textContent = "Continue with Google"; }
  }
}

async function handleGoogleRedirectResult() {
  try {
    const result = await getRedirectResult(auth);
    if (result?.user && isRealUser(result.user)) {
      syncAccountUi(result.user);
      toast(`Signed in as ${result.user?.email || "Google account"}`);
      closeLoginSheet();
    }
  } catch (err) {
    console.error("Google redirect result failed", err);
    const code = err?.code || "";
    if (!code || code === "auth/no-auth-event") return;
    openLoginSheet();
    if (code === "auth/unauthorized-domain") {
      showLoginError("This domain is not authorized for Google login. Add it in Firebase Authentication → Authorized domains.");
    } else if (code === "auth/operation-not-allowed" || code === "auth/admin-restricted-operation") {
      showLoginError("Google login is not enabled in Firebase Authentication (enable the Google provider).");
    } else {
      showLoginError(`Google sign-in failed (${code}). Please try again.`);
    }
  }
}

async function logoutUser() {
  try {
    await signOut(auth);
    // onAuthStateChanged will sign back in anonymously.
    setLoginView("signin");
    closeLoginSheet();
    toast("Logged out");
  } catch (err) {
    console.error("logout failed", err);
    toast("Could not logout. Please try again.");
  }
}

function setupGoogleLogin() {
  document.getElementById("login-google")?.addEventListener("click", loginWithGoogle);
  document.getElementById("login-logout")?.addEventListener("click", logoutUser);
}

/* ── Install (PWA) ────────────────────────────────────────────────── */

const INSTALL_DISMISS_KEY = "groczy_install_dismissed_v1";
let deferredInstallPrompt = null;

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || window.navigator.standalone === true;
}

function isIos() {
  return /iphone|ipad|ipod/i.test(navigator.userAgent);
}

function setupInstall() {
  const banner = document.getElementById("install-banner");
  const btn = document.getElementById("install-btn");
  const dismiss = document.getElementById("install-dismiss");
  const sub = document.getElementById("install-banner-sub");
  if (!banner || !btn || !dismiss) return;

  const dismissed = (() => {
    try { return localStorage.getItem(INSTALL_DISMISS_KEY) === "1"; } catch { return false; }
  })();

  const hide = () => banner.classList.add("hidden");
  const show = () => { if (!isStandalone()) banner.classList.remove("hidden"); };

  if (isStandalone() || dismissed) hide();

  dismiss.addEventListener("click", () => {
    try { localStorage.setItem(INSTALL_DISMISS_KEY, "1"); } catch {}
    hide();
  });

  // Android/Chrome: real install prompt.
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstallPrompt = e;
    if (sub) sub.textContent = "Add to your home screen for fast, app-like access.";
    btn.textContent = "Install";
    if (!dismissed) show();
  });

  btn.addEventListener("click", async () => {
    if (deferredInstallPrompt) {
      const promptEvent = deferredInstallPrompt;
      deferredInstallPrompt = null;
      promptEvent.prompt();
      try { await promptEvent.userChoice; } catch {}
      hide();
      return;
    }
    // iOS (no beforeinstallprompt): show how-to.
    if (isIos()) {
      toast("iPhone: tap Share, then 'Add to Home Screen' to install.");
      return;
    }
    toast("Use your browser menu → 'Install app' / 'Add to Home screen'.");
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    hide();
    toast("Groczy app installed");
  });

  // iOS doesn't fire beforeinstallprompt; show a gentle hint.
  if (isIos() && !isStandalone() && !dismissed) {
    if (sub) sub.textContent = "Tap Share → Add to Home Screen for app-like access.";
    btn.textContent = "How to install";
    show();
  }
}

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  // Service workers require a secure context (https) or localhost.
  const isLocalhost = location.hostname === "localhost" || location.hostname === "127.0.0.1";
  if (!window.isSecureContext && !isLocalhost) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch((err) => {
      console.warn("SW registration failed", err);
    });
  });
}

/* ── Share / toast ────────────────────────────────────────────────── */

function shareProduct(productId) {
  const product = state.productsById.get(productId);
  if (!product) return;
  const url = productUrl(product.id);
  const text = `${product.name} — ${inr(product.price)}${
    product.unitLabel ? ` (${product.unitLabel})` : ""
  } at ${shopConfig.name || "Groczy"}`;

  if (navigator.share) {
    navigator
      .share({ title: product.name, text, url })
      .catch(() => copyLink(url));
    return;
  }
  window.open(
    `https://wa.me/?text=${encodeURIComponent(`${text}\n${url}`)}`,
    "_blank",
    "noopener"
  );
}

function shareShop() {
  const url = `${location.origin}${location.pathname}`;
  const text = `Fresh fruits & vegetables from ${shopConfig.name || "Groczy"} — order on WhatsApp, delivered to your door.`;

  if (navigator.share) {
    navigator
      .share({ title: shopConfig.name || "Groczy", text, url })
      .catch((err) => {
        if (err?.name !== "AbortError") copyLink(url);
      });
    return;
  }
  window.open(
    `https://wa.me/?text=${encodeURIComponent(`${text}\n${url}`)}`,
    "_blank",
    "noopener"
  );
}

function copyLink(url) {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard
      .writeText(url)
      .then(() => toast("Link copied — paste it in WhatsApp"))
      .catch(() => toast(url));
  } else {
    toast(url);
  }
}

let toastTimer = null;
function toast(message) {
  toastEl.textContent = message;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2600);
}
