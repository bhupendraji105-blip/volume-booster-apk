/**
 * Loud Boost 800 shop: sells Premium by UPI, card or wallet for the PhonePe Appstore (Indus) and website version.
 * Runs as a Cloudflare Worker (the free plan is enough). One file, no other software, no database.
 *
 *   GET  /          a page for the owner: is everything set up?
 *   GET  /prices    {plans: [{id, price}]}                       what the app shows
 *   POST /buy       {plan, device}  -> {order, url}              makes a Razorpay payment page
 *   GET  /paid      where Razorpay sends people after paying     "thank you, back to the app"
 *   POST /licence   {order, device} -> {licence}                 asks Razorpay if it was paid, signs a licence
 *
 * Settings (Cloudflare > the Worker > Settings > Variables and secrets):
 *   RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET   from the Razorpay dashboard (Settings > API keys)
 *   LICENCE_KEY                            private key that signs licences; its public half is in the app
 *   PRICE_MONTHLY, PRICE_YEARLY, PRICE_LIFETIME   rupees; empty or 0 = not for sale
 *
 * Nothing about people is stored here. Razorpay keeps the payment; which phones use it is noted there.
 */

const APP = "Loud Boost 800";
const RAZORPAY = "https://api.razorpay.com/v1";
const PLANS = {
  monthly: { name: "30 days", days: 30 },
  yearly: { name: "1 year", days: 365 },
  lifetime: { name: "forever", days: 0 },
};
/** One payment opens Premium on this many phones (new phone, reset, family). */
const PHONES = 3;
/** Milliseconds for one answer of Razorpay. The app waits 20 seconds, and a licence can take three questions. */
const PATIENCE = 6_000;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const what = `${request.method} ${url.pathname}`;
    try {
      if (what === "GET /prices") return json({ plans: plans(env) });
      if (what === "GET /paid") return paid(url);
      await notTooFast(request, env); // everything below asks Razorpay
      if (what === "GET /") return await home(env);
      if (what === "POST /buy") return await buy(await body(request), url.origin, env);
      if (what === "POST /licence") return await licence(await body(request), env);
      return json({ error: "not found" }, 404);
    } catch (e) {
      if (e instanceof Problem) return json({ error: e.message }, e.status);
      log({ what, error: String(e?.stack || e) });
      return json({ error: "something went wrong" }, 500);
    }
  },
};

class Problem extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** One line with named fields: Cloudflare can search and count them. Nothing about people. */
const log = (fields) => console.error(JSON.stringify(fields));

/**
 * Against robots: only so many questions a minute from one address (wrangler.jsonc). Many phones of one mobile
 * network share an address, so it is far more than one buyer needs. 503 and not 429: then the app tries again.
 */
async function notTooFast(request, env) {
  const key = request.headers.get("CF-Connecting-IP") || "";
  const counted = await env.LIMIT?.limit({ key }).catch(() => null); // no counter: nobody is stopped
  if (counted?.success === false) throw new Problem(503, "too many requests, try again in a minute");
}

// --- selling ------------------------------------------------------------------------------------

function price(env, id) {
  const p = Number(env[`PRICE_${id.toUpperCase()}`]);
  return Number.isFinite(p) && p > 0 ? Math.round(p * 100) / 100 : 0;
}

function plans(env) {
  return Object.keys(PLANS)
    .filter((id) => price(env, id) > 0)
    .map((id) => ({ id, price: "₹" + price(env, id) }));
}

/**
 * Nobody pays twice by mistake: there is one payment page per phone, plan and day, because Razorpay takes a
 * reference only once. Tapping twice, or buying again after a payment the app didn't hear of, leads back to it.
 */
async function buy({ plan, device }, origin, env) {
  if (!PLANS[plan] || price(env, plan) <= 0) throw new Problem(400, "no such plan");
  checkDevice(device);
  const make = (reference_id) => razorpay(env, "POST", "/payment_links", {
    amount: Math.round(price(env, plan) * 100),
    currency: "INR",
    accept_partial: false,
    description: `${APP} Premium, ${PLANS[plan].name}`,
    reference_id, // at most 40 characters
    expire_by: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
    reminder_enable: false,
    notes: { app: APP, plan, device },
    callback_url: `${origin}/paid`,
    callback_method: "get",
  });
  const today = `${device}-${plan[0]}${Math.floor(Date.now() / 86_400_000)}`;
  let link;
  try {
    link = await make(today);
  } catch (e) {
    link = (await razorpay(env, "GET", `/payment_links?reference_id=${today}`)).payment_links?.[0];
    if (!link) throw e;
    const id = paidBy(link), back = id && (await razorpay(env, "GET", `/payments/${id}`)).amount_refunded > 0;
    if (back || !["created", "paid"].includes(link.status)) link = await make(crypto.randomUUID()); // given back or cancelled
  }
  return json({ order: link.id, url: link.short_url });
}

/** The number of the payment that paid this link. */
const paidBy = (link) => [link.payments].flat().find((p) => p?.payment_id)?.payment_id;

// --- after paying -------------------------------------------------------------------------------

/** [order] is a payment link (made by /buy) or the payment number from Razorpay's message. */
async function licence({ order, device }, env) {
  checkDevice(device);
  if (typeof order !== "string" || !/^(plink|pay)_[A-Za-z0-9]{6,40}$/.test(order)) throw new Problem(400, "not a payment number");
  const link = order.startsWith("plink_")
    ? await razorpay(env, "GET", `/payment_links/${order}`)
    : (await razorpay(env, "GET", `/payment_links?payment_id=${order}`)).payment_links?.[0];
  const notes = noteList(link);
  if (!link || notes.app !== APP || !PLANS[notes.plan]) throw new Problem(404, "unknown payment");
  if (link.status !== "paid") return json({ status: link.status });

  const id = order.startsWith("pay_") ? order : paidBy(link);
  if (!id) return json({ status: "waiting" });
  const payment = await razorpay(env, "GET", `/payments/${id}`);
  if (payment.status === "refunded" || payment.amount_refunded > 0) throw new Problem(403, "refunded");
  if (payment.status !== "captured") return json({ status: payment.status });

  // Which phones use this payment? Razorpay keeps that list in the payment's notes.
  const more = noteList(payment);
  const phones = String(more.phones || "").split(" ").filter(Boolean);
  if (!phones.includes(device)) {
    if (phones.length >= PHONES) throw new Problem(403, "used on too many phones");
    await razorpay(env, "PATCH", `/payments/${id}`, { notes: { ...more, phones: [...phones, device].join(" ") } });
  }
  const { days } = PLANS[notes.plan];
  const until = days === 0 ? 0 : payment.created_at + days * 24 * 60 * 60;
  if (days > 0 && until < Date.now() / 1000) throw new Problem(410, "this plan is over");
  return json({ licence: await sign(`${device}|${notes.plan}|${until}|${id}`, env), until });
}

/** Razorpay sends an empty list instead of an empty object when there are no notes. */
const noteList = (x) => (x?.notes && !Array.isArray(x.notes) ? x.notes : {});

function checkDevice(device) {
  if (typeof device !== "string" || !/^[0-9a-f]{32}$/.test(device)) throw new Problem(400, "bad device code");
}

async function sign(data, env) {
  const text = "v1." + url64(new TextEncoder().encode(data));
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await privateKey(env), new TextEncoder().encode(text));
  return text + "." + url64(new Uint8Array(signature));
}

function privateKey(env, extractable = false) {
  const der = Uint8Array.from(atob((env.LICENCE_KEY || "").replace(/\s|-----[A-Z ]+-----/g, "")), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, extractable, ["sign"]);
}

/** The public half of LICENCE_KEY, the way store.properties wants it (SHOP_PUBLIC_KEY). */
async function publicKey(env) {
  const { x, y } = await crypto.subtle.exportKey("jwk", await privateKey(env, true));
  const head = atob("MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE"); // "a P-256 public key follows"
  return btoa(head + atob(b64(x)) + atob(b64(y)));
}

const b64 = (s) => s.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (s.length % 4)) % 4);
const url64 = (bytes) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

// --- talking to Razorpay ------------------------------------------------------------------------

async function razorpay(env, method, path, data) {
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) throw new Problem(503, "the shop isn't set up yet");
  let status = 0, why;
  try {
    const r = await fetch(RAZORPAY + path, {
      method,
      headers: {
        Authorization: "Basic " + btoa(`${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`),
        ...(data && { "Content-Type": "application/json" }),
      },
      body: data && JSON.stringify(data),
      signal: AbortSignal.timeout(PATIENCE),
    });
    status = r.status;
    const answer = await r.json();
    if (r.ok) return answer;
    why = answer?.error?.description;
  } catch (e) {
    why = String(e); // no answer in time, or not JSON
  }
  log({ razorpay: status, method, path: path.split("?")[0], why }); // behind the ? can be a phone's code
  if (status === 400 || status === 404) throw new Problem(404, "unknown payment");
  throw new Problem(502, "Razorpay didn't answer");
}

// --- small things -------------------------------------------------------------------------------

async function body(request) {
  const text = await request.text();
  if (text.length > 2000) throw new Problem(413, "too long");
  try {
    return Object(JSON.parse(text));
  } catch {
    throw new Problem(400, "not JSON");
  }
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

function page(title, inside) {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:17px/1.55 system-ui,sans-serif;background:#0f1015;color:#f3f4f8;margin:0;display:grid;place-items:center;min-height:100vh}
main{max-width:32rem;padding:1.5rem}h1{font-size:1.6rem;margin:0 0 .6rem}p,li{color:#c4c8d4}ul{list-style:none;padding:0}li{margin:.7rem 0}
b{color:#f3f4f8}code{word-break:break-all;color:#ffb02e}a.go{display:block;text-align:center;background:linear-gradient(135deg,#ffb02e,#ff3d57);color:#1a0e08;
font-weight:600;padding:.9rem;border-radius:2rem;text-decoration:none;margin:1.2rem 0}</style><main>${inside}</main></html>`,
    { headers: { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" } },
  );
}

/** Only shows things; the proof is fetched from Razorpay when the app asks for the licence. */
function paid(url) {
  const id = /^pay_[A-Za-z0-9]{6,40}$/.exec(url.searchParams.get("razorpay_payment_id") || "")?.[0];
  const good = url.searchParams.get("razorpay_payment_link_status") === "paid";
  return page(
    APP,
    good
      ? `<h1>Thank you!</h1><p>Your payment arrived. Go back to the app: Premium opens by itself.</p><a class="go" href="loudboost://paid">Open ${APP}</a>
${id ? `<p>Your payment number: <code>${id}</code><br>Keep it. It brings Premium back on a new phone (Premium page, “Restore purchase”).</p>` : ""}`
      : `<h1>Not paid yet</h1><p>Go back to the app and try again. If money left your account, wait a few minutes and open the Premium page again.</p>
<a class="go" href="loudboost://paid">Open ${APP}</a>`,
  );
}

/** For the owner: what works and what is missing. Shows no secrets. */
async function home(env) {
  const line = (good, text) => `<li>${good ? "✅" : "❌"} ${text}</li>`;
  let pays = false;
  try {
    await razorpay(env, "GET", "/payment_links?count=1");
    pays = true;
  } catch {}
  let key = "";
  try {
    key = await publicKey(env);
  } catch {}
  const test = (env.RAZORPAY_KEY_ID || "").startsWith("rzp_test_");
  const list = plans(env);
  return page(
    `${APP} shop`,
    `<h1>${APP} shop</h1><ul>
${line(pays, pays ? "<b>Razorpay</b> answers" : "<b>Razorpay</b>: RAZORPAY_KEY_ID or RAZORPAY_KEY_SECRET is missing or wrong")}
${pays && test ? "<li>⚠️ <b>Test mode</b>: payments are only pretend. Use the live keys (rzp_live_…) before you publish.</li>" : ""}
${line(key, key ? `<b>Licence key</b> works. SHOP_PUBLIC_KEY in the app must be:<br><code>${key}</code>` : "<b>Licence key</b>: LICENCE_KEY is missing or wrong")}
${line(list.length, list.length ? "<b>Prices:</b> " + list.map((p) => `${PLANS[p.id].name} ${p.price}`).join(", ") : "<b>Prices</b>: set PRICE_MONTHLY, PRICE_YEARLY and PRICE_LIFETIME")}
</ul><p>${pays && key && list.length ? "Everything is ready." : "Fix the lines with ❌ in Cloudflare: Settings, Variables and secrets."}</p>`,
  );
}
