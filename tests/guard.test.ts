import assert from "node:assert/strict";
import { test } from "node:test";
import { matches } from "../src/catalog.js";
import { statusAt } from "../src/commerce.js";
import { config } from "../src/config.js";
import { blockReasons, normalizeAllergens } from "../src/guard.js";
import { isYes, quantityEdit, readLimits, readRequest } from "../src/intent.js";

const dish = (over = {}) => ({ name: "Test", veg_type: "veg" as const, jain_friendly: true, allergens: [] as string[] | null, ...over });

test("diet rules", () => {
  const blocked = (d: object, diet: any) => blockReasons(dish(d), { diets: [diet], allergens: [] }).length > 0;
  assert.equal(blocked({ veg_type: "egg" }, "veg"), true);
  assert.equal(blocked({ veg_type: "egg" }, "eggetarian"), false);
  assert.equal(blocked({ veg_type: "nonveg" }, "eggetarian"), true);
  assert.equal(blocked({ jain_friendly: false }, "jain"), true);
  assert.equal(blocked({ veg_type: "nonveg" }, "nonveg"), false);
});
test("allergen rules: an empty list is fine, a missing list is blocked", () => {
  const rules = { diets: ["nonveg" as const], allergens: ["peanut"] };
  assert.deepEqual(blockReasons(dish(), rules), []);
  assert.deepEqual(blockReasons(dish({ allergens: null }), rules), ["allergen information is missing"]);
  assert.deepEqual(blockReasons(dish({ allergens: ["peanut"] }), rules), ["contains peanut"]);
  assert.deepEqual(blockReasons(dish({ name: "Fish Fry" }), { diets: ["nonveg"], allergens: ["fish"] }), ["contains fish"]);
});
test("allergen names are normalised", () => {
  assert.deepEqual(normalizeAllergens(["Peanuts", "tree nuts", "Milk", "prawns"]), ["peanut", "tree_nut", "dairy", "shellfish"]);
  assert.deepEqual(normalizeAllergens(["nuts"]), ["peanut", "tree_nut"]);
});
test("limits are read from chat text", () => {
  const a = readLimits("order something spicy under ₹1,300 that arrives in 30 minutes, no peanuts, I am vegetarian");
  assert.deepEqual(a, { allergens: ["peanut"], diet: "veg", maxTotal: 1300, maxEta: 30 });
  assert.deepEqual(readLimits("I'm allergic to nuts and dairy").allergens.sort(), ["dairy", "peanut", "tree_nut"]);
  assert.deepEqual(readLimits("I'm not allergic to peanuts").allergens, []);
  assert.equal(readLimits("non-vegetarian please").diet, null);
  assert.equal(readLimits("deliver within 30 minutes").maxTotal, null);
  const hinglish = readLimits("bhai kuch teekha mangwa do 300 ke andar, bina moongfali");
  assert.equal(hinglish.maxTotal, 300);
  assert.deepEqual(hinglish.allergens, ["peanut"]);
});
test("only a whole-message yes confirms", () => {
  for (const s of ["yes", "Yes!", "haan", "yes, place the order", "go ahead"]) assert.equal(isYes(s), true, s);
  for (const s of ["yes but make it two", "ok", "yes?? how spicy is it", "no", "yesterday", "not yes"]) assert.equal(isYes(s), false, s);
});
test("requests are read", () => {
  assert.equal(quantityEdit("make it two"), 2);
  assert.equal(readRequest("something nice").vague, true);
  const r = readRequest("order 10 paneer biryanis for the office");
  assert.equal(r.quantity, 10);
  assert.equal(r.query, "paneer biryanis");
  assert.equal(readRequest("chicken biryani for two").quantity, 2);
});
test("numbers in names match exactly", () => {
  assert.equal(matches("Spice House 7", "Spice House 74"), false);
  assert.equal(matches("chicken biryanis", "Hyderabadi Chicken Biryani (Large)"), true);
});
test("the simulator walks the lifecycle in order", () => {
  const t0 = new Date();
  const at = (share: number) => statusAt(t0, null, new Date(t0.getTime() + share * config.simTotalSeconds * 1000)).status;
  assert.deepEqual([0, 0.2, 0.4, 0.7, 1].map(at), ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"]);
  assert.equal(statusAt(t0, new Date(t0.getTime() + 1000), new Date(t0.getTime() + 1e9)).status, "CANCELLED");
});
