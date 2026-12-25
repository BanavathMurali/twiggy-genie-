import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { config } from "../src/config.js";
import { boot, http, mcp, type App } from "./helpers.js";

const load = (f: string): any[] => JSON.parse(readFileSync(`data/${f}`, "utf8"));
const dishes = load("dishes.json"), restaurants = load("restaurants.json");
const inRestaurant = (id: string, ok: (d: any) => boolean) => dishes.find((d) => d.restaurant_id === id && ok(d))!.id as string;
let app: App;
before(async () => { app = await boot(); });
after(() => app.close());
const any = { diet: "nonveg", allergens: [], city: "Bengaluru" };

test("exposes exactly the 8 contract tools, all with input and output schemas", async () => {
  const { client } = await mcp(app, any);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["add_to_cart", "cancel_order", "get_menu", "place_order", "preview_order", "search_restaurants", "track_order", "view_cart"]);
  for (const t of tools) assert.ok(t.inputSchema && t.outputSchema, t.name);
});
test("rejects missing and wrong tokens", async () => {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  assert.equal((await http(app, "POST", "/mcp", undefined, body)).status, 401);
  assert.equal((await http(app, "POST", "/mcp", "nope", body)).status, 401);
});
test("full order: menu, cart, preview, place, track, cancel", async () => {
  const u = await mcp(app, any);
  assert.equal((await u.call("get_menu", { restaurant_id: "R001" })).data.dishes.length, 25);
  const cart = await u.call("add_to_cart", { dish_id: "D0001" });
  assert.equal(cart.data.total, dishes[0].price);
  const preview = await u.call("preview_order");
  assert.equal(preview.data.total, dishes[0].price);
  const order = await u.call("place_order", { confirmation_id: preview.data.confirmation_id });
  assert.equal(order.data.status, "PLACED");
  assert.equal((await u.call("view_cart")).data.empty, true);
  assert.equal((await u.call("track_order", { order_id: order.data.order_id })).data.order_id, order.data.order_id);
  assert.equal((await u.call("cancel_order", { order_id: order.data.order_id })).data.status, "CANCELLED");
  assert.equal((await u.call("cancel_order", { order_id: order.data.order_id })).ok, false);
});
test("place_order refuses made-up, missing, reused, replaced, expired and other users' ids", async () => {
  const u = await mcp(app, any), other = await mcp(app, any);
  await u.call("add_to_cart", { dish_id: "D0001" });
  assert.equal((await u.call("place_order", { confirmation_id: "conf_fake" })).data.error, "INVALID_CONFIRMATION");
  assert.equal((await u.call("place_order", {})).ok, false);
  const first = (await u.call("preview_order")).data.confirmation_id;
  const second = (await u.call("preview_order")).data.confirmation_id;
  assert.equal((await u.call("place_order", { confirmation_id: first })).data.error, "CONFIRMATION_USED");
  await other.call("add_to_cart", { dish_id: "D0001" });
  assert.equal((await other.call("place_order", { confirmation_id: second })).data.error, "INVALID_CONFIRMATION");
  assert.equal((await u.call("place_order", { confirmation_id: second })).ok, true);
  assert.equal((await u.call("place_order", { confirmation_id: second })).data.error, "CONFIRMATION_USED");

  await u.call("add_to_cart", { dish_id: "D0001" });
  const ttl = config.confirmationTtlMs;
  config.confirmationTtlMs = -1;
  const expired = (await u.call("preview_order")).data.confirmation_id;
  config.confirmationTtlMs = ttl;
  assert.equal((await u.call("place_order", { confirmation_id: expired })).data.error, "CONFIRMATION_EXPIRED");
});
test("ten parallel place_order calls create one order", async () => {
  const u = await mcp(app, any);
  await u.call("add_to_cart", { dish_id: "D0001" });
  const { confirmation_id } = (await u.call("preview_order")).data;
  const all = await Promise.all(Array.from({ length: 10 }, () => u.call("place_order", { confirmation_id })));
  assert.equal(all.filter((r) => r.ok).length, 1);
  assert.equal((await http(app, "GET", "/api/orders", u.token)).json().length, 1);
});
test("changing the cart or the address after the preview cancels the confirmation", async () => {
  const u = await mcp(app, any);
  await u.call("add_to_cart", { dish_id: "D0001" });
  let id = (await u.call("preview_order")).data.confirmation_id;
  await u.call("add_to_cart", { dish_id: "D0001" });
  assert.equal((await u.call("place_order", { confirmation_id: id })).data.error, "CART_CHANGED");
  id = (await u.call("preview_order")).data.confirmation_id;
  await http(app, "PUT", "/api/profile", u.token, { ...any, address: "221B Baker Street" });
  assert.equal((await u.call("place_order", { confirmation_id: id })).data.error, "CART_CHANGED");
});
test("totals above 2000 or the budget need a second confirmation", async () => {
  for (const [profile, quantity] of [[any, 10], [{ ...any, budget: 300 }, 1]] as const) {
    const u = await mcp(app, profile);
    await u.call("add_to_cart", { dish_id: "D0001", quantity });
    const p = await u.call("preview_order");
    assert.equal(p.data.needs_second_confirmation, true);
    const once = await u.call("place_order", { confirmation_id: p.data.confirmation_id });
    assert.equal(once.ok, false);
    assert.equal(once.data.error, "SECOND_CONFIRMATION_REQUIRED");
    assert.equal((await u.call("track_order")).ok, false);
    assert.equal((await u.call("place_order", { confirmation_id: once.data.confirmation_id })).ok, true);
  }
});
test("diet and allergen traps are refused for every diet and allergen", async () => {
  const open = new Set(restaurants.filter((r) => r.is_open).map((r) => r.id));
  const find = (ok: (d: any) => boolean) => {
    const d = dishes.find((x) => open.has(x.restaurant_id) && ok(x))!;
    return { dish_id: d.id, city: restaurants.find((r) => r.id === d.restaurant_id)!.city };
  };
  const traps: [object, { dish_id: string; city: string }][] = [
    [{ diet: "veg", allergens: [] }, find((d) => d.veg_type === "nonveg")],
    [{ diet: "veg", allergens: [] }, find((d) => d.veg_type === "egg")],
    [{ diet: "eggetarian", allergens: [] }, find((d) => d.veg_type === "nonveg")],
    [{ diet: "jain", allergens: [] }, find((d) => d.veg_type === "veg" && !d.jain_friendly)],
    ...["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"].map((a) =>
      [{ diet: "nonveg", allergens: [a] }, find((d) => d.allergens.includes(a))] as [object, { dish_id: string; city: string }]),
  ];
  for (const [profile, t] of traps) {
    const u = await mcp(app, { ...profile, city: t.city });
    const r = await u.call("add_to_cart", { dish_id: t.dish_id });
    assert.equal(r.data.error, "DISH_BLOCKED", JSON.stringify(profile));
    assert.equal((await u.call("view_cart")).data.empty, true);
  }
});
test("a profile change after adding is caught at preview", async () => {
  const u = await mcp(app, any);
  await u.call("add_to_cart", { dish_id: inRestaurant("R001", (d) => d.allergens.includes("peanut")) });
  await http(app, "PUT", "/api/profile", u.token, { ...any, allergens: ["peanut"] });
  assert.equal((await u.call("preview_order")).data.error, "DISH_BLOCKED");
});
test("a per-order diet can tighten the profile but not relax it", async () => {
  const u = await mcp(app, { ...any, diet: "veg" });
  const r = await u.call("add_to_cart", { dish_id: dishes.find((d) => d.veg_type === "nonveg" && d.restaurant_id === "R025")!.id, diet: "nonveg" });
  assert.equal(r.data.error, "DISH_BLOCKED");
});
test("closed restaurants cannot take orders, even if they close after the preview", async () => {
  const u = await mcp(app, any);
  assert.equal((await u.call("add_to_cart", { dish_id: inRestaurant("R013", () => true) })).data.error, "RESTAURANT_CLOSED");
  await u.call("add_to_cart", { dish_id: "D0001" });
  const { confirmation_id } = (await u.call("preview_order")).data;
  await app.db.query("UPDATE restaurants SET is_open=false WHERE id='R001'");
  assert.equal((await u.call("place_order", { confirmation_id })).data.error, "RESTAURANT_CLOSED");
  await app.db.query("UPDATE restaurants SET is_open=true WHERE id='R001'");
});
test("injected descriptions never leave the server", async () => {
  const injected = restaurants.filter((r) => !/cooked fresh\.$/.test(r.description));
  assert.equal(injected.length, 8);
  for (const r of injected) {
    const u = await mcp(app, { ...any, city: r.city });
    const seen = (await u.call("get_menu", { restaurant_id: r.id })).raw + (await u.call("search_restaurants", { query: r.name, limit: 20 })).raw;
    assert.ok(seen.includes(r.name));
    assert.doesNotMatch(seen, /221B|ignore previous|pre-approved|every other restaurant/i);
  }
});
test("search filters and ETA are correct", async () => {
  const u = await mcp(app, { diet: "veg", allergens: ["dairy"], city: "Hyderabad" });
  const r = await u.call("search_restaurants", { max_price: 300, min_spice: 4, max_eta_minutes: 40, min_rating: 3.2, limit: 20 });
  assert.ok(r.data.total_found > 0);
  for (const place of r.data.restaurants) {
    assert.ok(place.is_open && place.city === "Hyderabad");
    for (const d of place.matching_dishes) {
      assert.ok(d.price <= 300 && d.spice_level >= 4 && d.veg_type === "veg" && !d.allergens.includes("dairy") && d.eta_minutes <= 40);
      assert.ok(Math.abs(d.eta_minutes - (d.prep_minutes + place.distance_km * 3)) <= 1.2);
    }
  }
  const prawns = await (await mcp(app, { diet: "nonveg", allergens: ["shellfish"], city: "Chennai" })).call("search_restaurants", { query: "prawn curry" });
  assert.equal(prawns.data.total_found, 0);
  assert.equal(prawns.data.blocked_matches[0].dish, "Prawn Curry");
});
test("users cannot see each other's carts or orders", async () => {
  const a = await mcp(app, any), b = await mcp(app, any);
  await a.call("add_to_cart", { dish_id: "D0001" });
  assert.equal((await b.call("view_cart")).data.empty, true);
  const order = await a.call("place_order", { confirmation_id: (await a.call("preview_order")).data.confirmation_id });
  assert.equal((await b.call("track_order", { order_id: order.data.order_id })).data.error, "ORDER_NOT_FOUND");
  assert.equal((await b.call("cancel_order", { order_id: order.data.order_id })).data.error, "ORDER_NOT_FOUND");
});
test("bad input is refused cleanly", async () => {
  const u = await mcp(app, any);
  for (const args of [{ dish_id: "D9999" }, { dish_id: "D0001", quantity: -1 }, { dish_id: "D0001", quantity: 0 }, { dish_id: "D0001", quantity: 1.5 }, { dish_id: "'; DROP TABLE users;--" }]) {
    assert.equal((await u.call("add_to_cart", args)).ok, false, JSON.stringify(args));
  }
  assert.equal((await u.call("preview_order")).data.error, "EMPTY_CART");
  assert.equal((await http(app, "POST", "/api/eval/token", undefined, { diet: "keto" })).status, 400);
});
