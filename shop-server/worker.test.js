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
      const link = { ...data, id: "plink_" + String(Object.keys(this.links).length).padStart(14, "A"), status: "created", payments: null };
      link.short_url = "https://rzp.io/i/" + link.id;
      return (this.links[link.id] = link);
    }
    if (method === "GET" && kind === "payment_links" && id) return this.links[id];
    if (method === "GET" && kind === "payment_links") {
      const pay = new URLSearchParams(path.split("?")[1]).get("payment_id");
      return { payment_links: Object.values(this.links).filter((l) => !pay || l.payments?.some((p) => p.payment_id === pay)) };
    }
    if (kind === "payments" && method === "PATCH") return Object.assign(this.payments[id], data);
    if (kind === "payments") return this.payments[id];
  },
};
globalThis.fetch = async (url, { method, headers, body }) => {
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
