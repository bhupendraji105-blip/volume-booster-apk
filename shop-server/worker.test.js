// node --test    (no network: Razorpay is played by the object below)
import test from "node:test";
import assert from "node:assert/strict";
import shop from "./worker.js";

const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const base64 = (b) => Buffer.from(b).toString("base64");
const PRIVATE = base64(await crypto.subtle.exportKey("pkcs8", keys.privateKey));
const PUBLIC = base64(await crypto.subtle.exportKey("spki", keys.publicKey));
const env = { RAZORPAY_KEY_ID: "rzp_test_abc", RAZORPAY_KEY_SECRET: "topsecret", LICENCE_KEY: PRIVATE, PRICE_MONTHLY: "49", PRICE_YEARLY: "299", PRICE_LIFETIME: "499" };
const phone = (n) => String(n).repeat(32);
const now = Math.floor(Date.now() / 1000);

/** A tiny Razorpay: payment links, payments, notes. Answers like the real one, empty notes as []. */
const razorpay = {
  links: {},
  payments: {},
  calls: [],
  pay(linkId, more = {}) {
    const id = "pay_" + linkId.slice(6);
    this.payments[id] = { id, status: "captured", amount_refunded: 0, created_at: now, notes: [], ...more };
    Object.assign(this.links[linkId], { status: "paid", payments: [{ payment_id: id, status: "captured" }] });
    return id;
  },
  answer(method, path, data) {
    const [, kind, id] = path.split("?")[0].split("/");
    if (method === "POST" && kind === "payment_links") {
      if (Object.values(this.links).some((l) => l.reference_id === data.reference_id)) return; // each only once
      const link = { ...data, id: "plink_" + String(Object.keys(this.links).length).padStart(14, "A"), status: "created", payments: null };
      link.short_url = "https://rzp.io/i/" + link.id;
      return (this.links[link.id] = link);
    }
    if (method === "GET" && kind === "payment_links" && id) return this.links[id];
    if (method === "GET" && kind === "payment_links") {
      const ask = new URLSearchParams(path.split("?")[1]), pay = ask.get("payment_id"), ref = ask.get("reference_id");
      return { payment_links: Object.values(this.links).filter((l) => (!pay || l.payments?.some((p) => p.payment_id === pay)) && (!ref || l.reference_id === ref)) };
    }
    if (kind === "payments" && method === "PATCH") return Object.assign(this.payments[id], data);
    if (kind === "payments") return this.payments[id];
  },
};
let silent = false;
globalThis.fetch = async (url, { method, headers, body, signal }) => {
  if (silent) return new Promise((_, no) => signal.addEventListener("abort", () => no(signal.reason)));
  assert.ok(url.startsWith("https://api.razorpay.com/v1/"), url);
  const path = url.slice("https://api.razorpay.com/v1".length);
  razorpay.calls.push(method + " " + path);
  if (headers.Authorization !== "Basic " + btoa("rzp_test_abc:topsecret")) return Response.json({ error: {} }, { status: 401 });
  const a = razorpay.answer(method, path, body && JSON.parse(body));
  return a ? Response.json(a) : Response.json({ error: { description: "The id provided does not exist" } }, { status: 400 });
};

const get = (path, e = env) => shop.fetch(new Request("https://shop.example" + path), e);
const post = async (path, data, e = env) => {
  const r = await shop.fetch(new Request("https://shop.example" + path, { method: "POST", body: typeof data === "string" ? data : JSON.stringify(data) }), e);
  return { status: r.status, ...(await r.json()) };
};

/** What the app does with a licence: check the signature, read the fields. */
async function open(licence) {
  const [v, data, sig] = licence.split(".");
  assert.equal(v, "v1");
  const signature = Buffer.from(sig, "base64url");
  assert.equal(signature.length, 64);
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, keys.publicKey, signature, Buffer.from(v + "." + data)), "signature");
  const [device, plan, until, payment] = Buffer.from(data, "base64url").toString().split("|");
  return { device, plan, until: Number(until), payment };
}
const order = async (plan, device) => (await post("/buy", { plan, device })).order;

test("prices", async () => {
  const p = await (await get("/prices")).json();
  assert.deepEqual(p.plans, [{ id: "monthly", price: "₹49" }, { id: "yearly", price: "₹299" }, { id: "lifetime", price: "₹499" }]);
  const few = await (await get("/prices", { ...env, PRICE_MONTHLY: "", PRICE_YEARLY: "0" })).json();
  assert.deepEqual(few.plans.map((x) => x.id), ["lifetime"]);
});

test("buying makes a Razorpay page for the right amount", async () => {
  const r = await post("/buy", { plan: "yearly", device: phone(1) });
  assert.equal(r.status, 200);
  assert.match(r.url, /^https:\/\/rzp\.io\//);
  const link = razorpay.links[r.order];
  assert.equal(link.amount, 29900);
  assert.equal(link.currency, "INR");
  assert.equal(link.callback_url, "https://shop.example/paid");
  assert.deepEqual(link.notes, { app: "Loud Boost 800", plan: "yearly", device: phone(1) });
  assert.ok(link.reference_id.length <= 40);
});

test("the app can't choose the price or a plan that isn't sold", async () => {
  const cheap = await post("/buy", { plan: "lifetime", device: phone(1), amount: 1, price: "₹1" });
  assert.equal(razorpay.links[cheap.order].amount, 49900);
  assert.equal((await post("/buy", { plan: "free", device: phone(1) })).status, 400);
  assert.equal((await post("/buy", { plan: "monthly", device: phone(1) }, { ...env, PRICE_MONTHLY: "0" })).status, 400);
  assert.equal((await post("/buy", { plan: "constructor", device: phone(1) })).status, 400);
  assert.equal((await post("/buy", { plan: "yearly", device: "x" })).status, 400);
});

test("nobody pays twice: one page per phone, plan and day", async () => {
  const me = "e".repeat(32), before = Object.keys(razorpay.links).length;
  const [first, second] = [await post("/buy", { plan: "yearly", device: me }), await post("/buy", { plan: "yearly", device: me })];
  assert.deepEqual(second, first);
  assert.equal(Object.keys(razorpay.links).length, before + 1);
  assert.notEqual(await order("monthly", me), first.order);
  assert.notEqual(await order("yearly", "f".repeat(32)), first.order);

  // Paid, but the app didn't hear of it: buying again leads to the same payment, and that opens Premium.
  const id = razorpay.pay(first.order);
  assert.equal(await order("yearly", me), first.order);
  assert.ok((await post("/licence", { order: first.order, device: me })).licence);

  // The money was given back, or the page was cancelled: now a new page is right.
  razorpay.payments[id].amount_refunded = 29900;
  assert.notEqual(await order("yearly", me), first.order);
  const cancelled = await order("lifetime", me);
  razorpay.links[cancelled].status = "cancelled";
  assert.notEqual(await order("lifetime", me), cancelled);
});

test("Razorpay is silent: the shop says so in time", async () => {
  const real = AbortSignal.timeout, asked = [];
  AbortSignal.timeout = (ms) => { // the same, but it doesn't really take that long
    const c = new AbortController();
    setTimeout(() => c.abort(new DOMException("too slow", "TimeoutError")), 5);
    asked.push(ms);
    return c.signal;
  };
  silent = true;
  try {
    assert.equal((await post("/buy", { plan: "yearly", device: phone(5) })).status, 502);
    assert.equal((await post("/licence", { order: "plink_AAAAAAAAAAAAAA", device: phone(5) })).status, 502);
    assert.match(await (await get("/")).text(), /missing or wrong/);
  } finally {
    silent = false;
    AbortSignal.timeout = real;
  }
  assert.ok(asked.length === 4 && asked.every((ms) => ms * 3 < 20_000), "the app waits 20 seconds");
});

test("a robot is slowed down, other people aren't", async () => {
  const seen = {}, e = { ...env, LIMIT: { limit: async ({ key }) => ({ success: (seen[key] = (seen[key] || 0) + 1) <= 60 }) } };
  const ask = (path, ip, body) => shop.fetch(new Request("https://shop.example" + path, { method: body ? "POST" : "GET", body, headers: { "CF-Connecting-IP": ip } }), e);
  const buy = JSON.stringify({ plan: "yearly", device: phone(6) });
  for (let n = 0; n < 60; n++) assert.equal((await ask("/buy", "192.0.2.1", buy)).status, 200);
  const calls = razorpay.calls.length;
  for (const path of ["/buy", "/licence"]) assert.equal((await ask(path, "192.0.2.1", buy)).status, 503); // 503: the app tries again
  assert.equal((await ask("/", "192.0.2.1")).status, 503);
  assert.equal(razorpay.calls.length, calls, "Razorpay isn't asked");
  assert.equal((await ask("/prices", "192.0.2.1")).status, 200);
  assert.equal((await ask("/buy", "192.0.2.2", buy)).status, 200);
  e.LIMIT.limit = async () => { throw new Error("no counter today"); };
  assert.equal((await ask("/buy", "192.0.2.1", buy)).status, 200, "a broken counter stops nobody");
});

test("problems are logged as fields, without secrets", async () => {
  const lines = [], real = console.error;
  console.error = (x) => lines.push(x);
  try {
    await post("/licence", { order: "pay_doesNotExist2", device: phone(7) });
    await post("/buy", { plan: "yearly", device: phone(7) }, { ...env, RAZORPAY_KEY_SECRET: "typo" });
    await post("/licence", { order: razorpay.pay(await order("yearly", phone(7))), device: phone(7) }, { ...env, LICENCE_KEY: "broken" });
  } finally {
    console.error = real;
  }
  const all = lines.map((x) => JSON.parse(x));
  assert.ok(all.some((x) => x.razorpay === 401 && x.method === "POST" && x.path === "/payment_links"));
  assert.ok(all.some((x) => x.what === "POST /licence" && x.error));
  for (const secret of ["topsecret", "typo", PRIVATE, phone(7)]) assert.ok(!lines.join().includes(secret), secret);
});

test("no licence before the money arrived", async () => {
  const o = await order("yearly", phone(2));
  assert.deepEqual(await post("/licence", { order: o, device: phone(2) }), { status: "created" });
  const id = razorpay.pay(o, { status: "authorized" });
  assert.deepEqual(await post("/licence", { order: o, device: phone(2) }), { status: "authorized" });
  razorpay.payments[id].status = "captured";
  assert.ok((await post("/licence", { order: o, device: phone(2) })).licence);
});

test("licences: one year, 30 days, forever", async () => {
  for (const [plan, days] of [["yearly", 365], ["monthly", 30], ["lifetime", 0]]) {
    const o = await order(plan, phone(3));
    const id = razorpay.pay(o);
    const l = await open((await post("/licence", { order: o, device: phone(3) })).licence);
    assert.deepEqual(l, { device: phone(3), plan, until: days ? now + days * 86400 : 0, payment: id });
  }
});

test("a payment works on three phones, not on a fourth", async () => {
  const o = await order("lifetime", "a".repeat(32));
  const id = razorpay.pay(o);
  for (const d of ["a", "b", "c", "a", "b"]) {
    const r = await post("/licence", { order: id, device: d.repeat(32) });
    assert.equal((await open(r.licence)).device, d.repeat(32));
  }
  assert.equal(razorpay.payments[id].notes.phones.split(" ").length, 3);
  const no = await post("/licence", { order: id, device: "d".repeat(32) });
  assert.equal(no.status, 403);
  assert.equal(no.licence, undefined);
});

test("no licence for refunded, over, foreign or invented payments", async () => {
  const back = await order("lifetime", phone(4));
  const id = razorpay.pay(back, { amount_refunded: 49900 });
  assert.equal((await post("/licence", { order: id, device: phone(4) })).status, 403);

  // The money goes back after the licence was given: the app asks again every few days and hears 403.
  const later = await order("lifetime", phone(4));
  const number = razorpay.pay(later);
  assert.ok((await post("/licence", { order: later, device: phone(4) })).licence);
  Object.assign(razorpay.payments[number], { status: "refunded", amount_refunded: 49900 });
  assert.equal((await post("/licence", { order: number, device: phone(4) })).status, 403);

  const old = await order("monthly", phone(4));
  razorpay.pay(old, { created_at: now - 31 * 86400 });
  assert.equal((await post("/licence", { order: old, device: phone(4) })).status, 410);

  razorpay.links.plink_otherBusiness1 = { id: "plink_otherBusiness1", status: "created", notes: [] };
  razorpay.pay("plink_otherBusiness1");
  assert.equal((await post("/licence", { order: "plink_otherBusiness1", device: phone(4) })).status, 404);

  assert.equal((await post("/licence", { order: "pay_doesNotExist1", device: phone(4) })).status, 404);
  for (const bad of ["", "pay_", "x", "plink_../payments", "pay_1234567?x=1", null, 5, ["pay_12345678"]]) {
    assert.equal((await post("/licence", { order: bad, device: phone(4) })).status, 400, String(bad));
  }
});

test("page after paying shows only a real payment number", async () => {
  const good = await (await get("/paid?razorpay_payment_id=pay_AbC123456789xY&razorpay_payment_link_status=paid")).text();
  assert.match(good, /pay_AbC123456789xY/);
  assert.match(good, /loudboost:\/\/paid/);
  const evil = await (await get("/paid?razorpay_payment_link_status=paid&razorpay_payment_id=" + encodeURIComponent("<script>alert(1)</script>"))).text();
  assert.ok(!evil.includes("<script"));
  assert.match(await (await get("/paid?razorpay_payment_link_status=expired")).text(), /Not paid yet/);
});

test("owner's page tells what is missing and shows no secrets", async () => {
  const all = await (await get("/")).text();
  assert.ok(all.includes(PUBLIC), "public key");
  assert.match(all, /Everything is ready/);
  assert.match(all, /Test mode/);
  for (const secret of ["topsecret", PRIVATE, "rzp_test_abc"]) assert.ok(!all.includes(secret));
  const none = await (await get("/", {})).text();
  assert.equal(none.match(/❌/g).length, 4); // three lines and the hint
  const wrong = await (await get("/", { ...env, RAZORPAY_KEY_SECRET: "typo" })).text();
  assert.match(wrong, /missing or wrong/);
});

test("strange requests", async () => {
  assert.equal((await get("/admin")).status, 404);
  assert.equal((await post("/buy", "not json")).status, 400);
  assert.equal((await post("/buy", "null")).status, 400);
  assert.equal((await post("/buy", "x".repeat(3000))).status, 413);
  assert.equal((await post("/buy", { plan: "yearly", device: phone(1) }, {})).status, 400); // no prices set
  assert.equal((await post("/buy", { plan: "yearly", device: phone(1) }, { PRICE_YEARLY: "299" })).status, 503);
});
