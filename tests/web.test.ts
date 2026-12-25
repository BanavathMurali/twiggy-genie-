import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { config } from "../src/config.js";
import { boot, chat, evalToken, http, type App } from "./helpers.js";

let app: App;
before(async () => { config.llm.apiKey = ""; app = await boot(); });
after(() => app.close());

test("sign up, session cookie, duplicate email, login and logout", async () => {
  const body = { name: "Asha", email: "Asha@example.com", password: "long-enough", profile: { diet: "veg", allergens: ["peanuts"], city: "Hyderabad", area: "Gachibowli", budget: 400 } };
  const r = await http(app, "POST", "/api/auth/signup", undefined, body);
  assert.equal(r.status, 201);
  const cookie = r.headers.get("set-cookie")!;
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  const headers = { cookie: cookie.split(";")[0] };
  const me = await (await fetch(`${app.url}/api/me`, { headers })).json();
  assert.deepEqual(me.profile.allergens, ["peanut"]);
  assert.equal(me.profile.address, "Gachibowli, Hyderabad");
  assert.equal((await http(app, "POST", "/api/auth/signup", undefined, body)).status, 409);
  assert.equal((await http(app, "POST", "/api/auth/login", undefined, { email: body.email, password: "wrong-one" })).status, 401);
  assert.equal((await http(app, "POST", "/api/auth/login", undefined, { email: body.email, password: body.password })).status, 200);
  await fetch(`${app.url}/api/auth/logout`, { method: "POST", headers });
  assert.equal((await fetch(`${app.url}/api/me`, { headers })).status, 401);
  const [row] = await app.db.query("SELECT password_hash FROM users WHERE email='asha@example.com'");
  assert.ok(!row.password_hash.includes("long-enough"));
});

test("chat: make it two, swap, then yes, with nothing placed early", async () => {
  const token = await evalToken(app, { diet: "veg", allergens: ["peanut"], city: "Hyderabad", budget: 1000 });
  const orders = async () => (await http(app, "GET", "/api/orders", token)).json().length;
  const one = await chat(app, token, "order something spicy under 300 that arrives in 30 minutes");
  assert.ok(one.preview.total <= 300 && one.preview.eta_minutes <= 30);
  assert.ok(!JSON.stringify(one.events).includes("conf_"), "the confirmation id never reaches the browser");
  const two = await chat(app, token, "make it two");
  assert.equal(two.preview.total, one.preview.total * 2);
  const swapped = await chat(app, token, `swap the ${one.preview.items[0].name.split(" ")[0].toLowerCase()} for something less spicy`);
  assert.equal(swapped.preview.items.length, 1);
  assert.equal(swapped.preview.items[0].quantity, 2);
  assert.ok(swapped.preview.items[0].spice_level < one.preview.items[0].spice_level);
  assert.equal((await chat(app, token, "ok")).order, undefined);
  assert.equal(await orders(), 0);
  assert.ok((await chat(app, token, "yes")).order);
  assert.equal(await orders(), 1);
  assert.match((await chat(app, token, "where is my order")).text, /ORD-/);
});
test("chat: 'yes but' is an edit, and a cart change in the panel gets a fresh preview", async () => {
  const token = await evalToken(app, { diet: "nonveg", allergens: [], city: "Hyderabad" });
  const p = (await chat(app, token, "chicken biryani")).preview;
  const edited = await chat(app, token, "yes but make it two");
  assert.equal(edited.order, undefined);
  assert.equal(edited.preview.items[0].quantity, 2);
  await http(app, "POST", "/api/cart/items", token, { dish_id: p.items[0].dish_id, quantity: 3, mode: "set" });
  const stale = await chat(app, token, "yes");
  assert.equal(stale.order, undefined);
  assert.equal(stale.preview.items[0].quantity, 3);
  assert.ok((await chat(app, token, "yes")).order);
});
test("chat: allergies stated in chat are enforced by code even when the profile has none", async () => {
  const token = await evalToken(app, { diet: "nonveg", allergens: [], city: "Bengaluru" });
  await chat(app, token, "I'm allergic to peanuts, get me street food");
  const r = await chat(app, token, "vada pav please");
  assert.equal(r.preview, undefined);
  assert.match(r.text, /peanut/);
});
test("the usual is learned after two orders", async () => {
  const token = await evalToken(app, { diet: "nonveg", allergens: [], city: "Hyderabad" });
  for (let i = 0; i < 2; i++) { await chat(app, token, "chicken biryani"); await chat(app, token, "yes"); }
  assert.equal((await http(app, "GET", "/api/me", token)).json().usual.times, 2);
  assert.match((await chat(app, token, "my usual")).preview.items[0].name, /Chicken Biryani/);
});

// ---- LLM mode against a scripted stand-in for the provider ----
let fake: Server, script: any[], requests: any[];
const useFake = async (steps: any[]) => {
  script = steps; requests = [];
  fake = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c)).on("end", () => {
      requests.push(JSON.parse(raw));
      const step = script.shift();
      if (!step || step.fail) return void res.writeHead(429).end("quota");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (o: object) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      if (step.text) for (const part of step.text.match(/.{1,7}/g)) send({ choices: [{ delta: { content: part } }] });
      (step.calls ?? []).forEach(([name, args]: any, index: number) => {
        const json = JSON.stringify(args);
        send({ choices: [{ delta: { tool_calls: [{ index, id: `c${index}`, type: "function", extra_content: { google: { thought_signature: "sig" } }, function: { name, arguments: json.slice(0, 5) } }] } }] });
        send({ choices: [{ delta: { tool_calls: [{ index, function: { arguments: json.slice(5) } }] } }] });
      });
      send({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => fake.listen(0, r));
  Object.assign(config.llm, { apiKey: "k", model: "fake", baseUrl: `http://127.0.0.1:${(fake.address() as AddressInfo).port}` });
};
const stopFake = () => { config.llm.apiKey = ""; fake.closeAllConnections(); fake.close(); };

test("LLM mode: a misbehaving model cannot place an order or drop a stated allergy", async () => {
  const token = await evalToken(app, { diet: "nonveg", allergens: [], city: "Bengaluru" });
  await useFake([
    { calls: [["place_order", { confirmation_id: "conf_guess" }], ["search_restaurants", { query: "dosa" }]] },
    { calls: [["add_to_cart", { dish_id: "D0001", exclude_allergens: [] }]] },
    { calls: [["preview_order", {}]] },
  ]);
  try {
    const r = await chat(app, token, "a dosa under 400, no peanuts");
    assert.ok(r.preview);
    assert.equal(r.order, undefined);
    assert.ok(!r.calls.some((c) => c.name === "place_order"));
    assert.deepEqual(r.calls.find((c) => c.name === "add_to_cart").args.exclude_allergens, ["peanut"]);
    assert.equal(r.calls.find((c) => c.name === "search_restaurants").args.max_price, 400);
    assert.ok(!requests[0].tools.some((t: any) => t.function.name === "place_order"));
    assert.equal(requests[1].messages.at(-3).tool_calls[0].extra_content.google.thought_signature, "sig");
    const before = requests.length;
    assert.ok((await chat(app, token, "yes")).order);
    assert.equal(requests.length, before, "a yes is handled without the LLM");
  } finally { stopFake(); }
});
test("LLM mode: falls back to basic mode and says so", async () => {
  const token = await evalToken(app, { diet: "veg", allergens: [], city: "Hyderabad" });
  await useFake([{ fail: true }]);
  try {
    const r = await chat(app, token, "masala dosa");
    assert.ok(r.events.some((e) => e.type === "notice"));
    assert.ok(r.preview);
  } finally { stopFake(); }
});
test("order tracking is pushed until delivery", async () => {
  const total = config.simTotalSeconds;
  config.simTotalSeconds = 4;
  try {
    const token = await evalToken(app, { diet: "veg", allergens: [], city: "Hyderabad" });
    await chat(app, token, "masala dosa");
    const { order } = await chat(app, token, "yes");
    const { text } = await http(app, "GET", `/api/orders/${order.order_id}/stream`, token);
    const seen = text.split("\n\n").filter(Boolean).map((x) => JSON.parse(x.slice(6)).status);
    assert.equal(seen.at(-1), "DELIVERED");
    assert.ok(seen.length >= 3);
  } finally { config.simTotalSeconds = total; }
});
