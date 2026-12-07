/**
 * Firebase config for the customer web page (SECURITY HARDENED).
 *
 * 🔑 API KEYS / WEB APP IDs:
 *   Firebase API keys are NOT secrets — they are safe to ship in any public
 *   web page. Firebase's real security boundaries are:
 *     1. Firebase Authentication (who can sign in)
 *     2. Firestore Security Rules (what they can read/write)
 *   Both are configured separately in the Firebase Console.
 *
 * 💳 Razorpay key:
 *   The page reads `razorpay_key` from Firestore (`config/payment.razorpay_key`
 *   or `payment` collection). Razorpay's JavaScript SDK uses the `key_id`
 *   (the public half of the public / private key pair) — this is NOT a secret
 *   and is safe to expose to the browser. If you ever set this field to the
 *   `key_secret` (private key), remove it immediately and store it only on a
 *   backend, never in the browser or Firestore.
 *
 *   IMPORTANT: Verify in Firebase Console that only a `key_id` (not a secret)
 *   is stored here. The value shown below is a placeholder.
 *
 * 🛡️ Firestore Rules:
 *   See `firestore.rules` in this repo — orders contain customer PII and are
 *   protected so only the placing user (or a server-side admin) can read/write.
 */


/**
 * Firebase config for the customer web page.
 *
 * These values identify your Firebase project (groczy-9474a). Firestore
 * security rules — not this file — decide what the page is allowed to read or
 * write, so the API key is safe to ship in a public web page.
 *
 * The page signs in anonymously (Firebase Authentication → Anonymous) so that
 * it can read `products` / `categories` under your existing rules.
 *
 * If you register a Web app in Firebase Console → Project settings → Your apps,
 * paste its `appId` below. Everything this page uses works without it.
 */
export const firebaseConfig = {
  apiKey: "AIzaSyAErCYbzrgXJbhtquwZ86KEF_jg9pagXvA",
  authDomain: "groczy-9474a.firebaseapp.com",
  projectId: "groczy-9474a",
  storageBucket: "groczy-9474a.firebasestorage.app",
  messagingSenderId: "473000346453",
  // appId: "1:473000346453:web:xxxxxxxxxxxxxxxx",
};

/**
 * Store details shown on the page.
 *
 * whatsappNumber — fallback only. The page prefers the number the app already
 * uses: `config/support` → `whatsapp_number` in Firestore. Set this only if you
 * want to override that for the website.
 */
export const shopConfig = {
  name: "Groczy",
  tagline: "Fresh veggies delivered to your door",
  whatsappNumber: "", // e.g. "919876543210"; empty = use Firestore config/support
};
