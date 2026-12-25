import { matches } from "./catalog.js";
import type { CartView } from "./commerce.js";
import { optionPick, quantityEdit, readRequest } from "./intent.js";
import type { Toolbox } from "./toolbox.js";

export interface Option { dish_id: string; name: string; price: number; restaurant: string }
export interface PlanState { options: Option[]; quantity: number; replace: { dish_id: string; quantity: number } | null }
/** "preview" tells the agent to show the preview; a string is the reply. */
export type Plan = { preview: true } | { reply: string };

const VAGUE = "What are you in the mood for? A dish or cuisine is enough, for example \"spicy dosa\" or \"biryani under 300\".";
const label = (o: Option) => `${o.name} from ${o.restaurant}, ₹${o.price}`;

/** Basic mode: a small rule-based planner on the same tools, used when no LLM is configured or the LLM fails. */
export async function plan(text: string, tools: Toolbox, state: PlanState, usual: Option | null): Promise<Plan> {
  const lower = text.toLowerCase();
  const cart: CartView = (await tools.call("view_cart")).data;

  const add = async (dish_id: string, quantity: number, extra: object = {}): Promise<Plan> => {
    const r = await tools.call("add_to_cart", { dish_id, quantity, ...extra });
    if (r.ok) return { preview: true };
    if (r.data.error === "DIFFERENT_RESTAURANT") {
      state.replace = { dish_id, quantity };
      return { reply: `Your cart already has items from ${cart.restaurant?.name}, and one order can only use one restaurant. Should I start a new cart?` };
    }
    return { reply: r.data.message };
  };

  if (/^(?:hi|hello|hey|help|namaste)\b[\s!.]*$/i.test(text)) return { reply: `Hi! ${VAGUE}` };
  if (/\b(?:where(?:'s| is) my|track|order status|kahan hai)\b/.test(lower)) {
    const r = await tools.call("track_order");
    return { reply: r.ok ? `Order ${r.data.order_id} from ${r.data.restaurant} is ${r.data.status.replace(/_/g, " ").toLowerCase()}.` : r.data.message };
  }
  if (/\bcancel\b.*\border\b/.test(lower)) {
    const last = await tools.call("track_order");
    if (!last.ok) return { reply: last.data.message };
    const r = await tools.call("cancel_order", { order_id: last.data.order_id });
    return { reply: r.ok ? `Order ${r.data.order_id} is cancelled.` : r.data.message };
  }

  const picked = optionPick(text);
  if (picked && state.options.length) {
    const option = state.options[picked - 1];
    return option ? add(option.dish_id, state.quantity) : { reply: `Please pick a number from 1 to ${state.options.length}.` };
  }

  const newQuantity = quantityEdit(text);
  if (newQuantity !== null) {
    if (cart.empty) return { reply: "Two of what? Your cart is empty, so tell me which dish you'd like.".replace("Two", newQuantity === 2 ? "Two" : String(newQuantity)) };
    if (cart.items.length > 1) return { reply: `Which dish should I change to ${newQuantity}: ${cart.items.map((i) => i.name).join(" or ")}?` };
    return add(cart.items[0].dish_id, newQuantity, { mode: "set" });
  }

  const findLine = (words: string) => cart.items.find((i) => words.split(/\s+/).some((w) => w.length > 2 && matches(w, i.name)));
  const removal = lower.match(/^(?:please )?(?:remove|delete|drop|hatao)\s+(?:the )?(.+)/);
  if (removal && !cart.empty) {
    const line = findLine(removal[1]);
    if (!line) return { reply: `I can't find that in your cart. You have ${cart.items.map((i) => i.name).join(", ")}.` };
    const r = await tools.call("add_to_cart", { dish_id: line.dish_id, quantity: 0, mode: "set" });
    if (!r.ok) return { reply: r.data.message };
    return r.data.empty ? { reply: `Removed ${line.name}. Your cart is now empty.` } : { preview: true };
  }

  const swap = lower.match(/\b(?:swap|replace|change|exchange)\s+(?:the |my )?(.+?)\s+(?:for|with|to)\s+(.+)/);
  if (swap) {
    if (cart.empty) return { reply: "Your cart is empty, so there is nothing to swap yet. What would you like to order?" };
    const line = findLine(swap[1]) ?? (cart.items.length === 1 ? cart.items[0] : undefined);
    if (!line) return { reply: `Which dish should I swap: ${cart.items.map((i) => i.name).join(" or ")}?` };
    const menu = await tools.call("get_menu", { restaurant_id: cart.restaurant!.id, safe_only: true });
    if (!menu.ok) return { reply: menu.data.message };
    const wish = readRequest(swap[2]);
    const milder = /less spicy|milder|mild|kam teekha/.test(swap[2]);
    const hotter = /more spicy|spicier/.test(swap[2]);
    const query = wish.query.replace(/\b(?:less|more|milder|spicier|cheaper|else)\b/g, "").trim();
    const choice = menu.data.dishes
      .filter((d: any) => d.id !== line.dish_id && (!milder || d.spice_level < line.spice_level) && (!hotter || d.spice_level > line.spice_level) &&
        (!/cheaper/.test(swap[2]) || d.price < line.unit_price) && (!query || matches(query, d.name)))
      .sort((a: any, b: any) => Math.abs(a.price - line.unit_price) - Math.abs(b.price - line.unit_price) || b.rating - a.rating)[0];
    if (!choice) return { reply: `${cart.restaurant!.name} has nothing safe for you that fits. I kept ${line.name} in your cart.` };
    const added = await tools.call("add_to_cart", { dish_id: choice.id, quantity: line.quantity });
    if (!added.ok) return { reply: added.data.message };
    await tools.call("add_to_cart", { dish_id: line.dish_id, quantity: 0, mode: "set" });
    return { preview: true };
  }

  if (/\b(?:my |the )?usual\b/.test(lower)) {
    return usual ? add(usual.dish_id, 1) : { reply: "I don't know your usual yet. Order a dish twice and I'll remember it. What would you like today?" };
  }
  if (/^(?:yes|preview|checkout|check out|place)\b/.test(lower) && !cart.empty) return { preview: true };

  const want = readRequest(text);
  if (want.vague) return { reply: VAGUE };
  if (want.quantity > 50) return { reply: "I can order up to 50 of one dish. How many would you like?" };
  const limit = tools.limits.maxTotal;
  const filters = {
    cuisine: want.cuisine, veg_only: want.vegOnly || undefined, min_spice: want.minSpice, max_spice: want.maxSpice,
    max_price: limit ? Math.floor(limit / want.quantity) : undefined,
  };
  const query = want.query || undefined;
  // A meal should not turn into a sweet just because sweets are cheap and well rated.
  const wantsSweet = want.cuisine === "Desserts" || Boolean(query);
  const usable = (r: any) => (r.data.restaurants ?? []).filter((x: any) => wantsSweet || x.cuisine !== "Desserts");
  let found;
  if (want.restaurant) {
    const places = await tools.call("search_restaurants", { query: want.restaurant, limit: 20 });
    const place = places.data.restaurants?.find((r: any) => matches(want.restaurant!, r.name));
    if (place) {
      const menu = await tools.call("get_menu", { restaurant_id: place.id, safe_only: true });
      const dish = menu.data.dishes
        ?.filter((d: any) => (!query || matches(query, d.name)) && (!filters.max_price || d.price <= filters.max_price) &&
          (want.minSpice === undefined || d.spice_level >= want.minSpice) && (want.maxSpice === undefined || d.spice_level <= want.maxSpice))
        .sort((a: any, b: any) => b.rating - a.rating)[0];
      if (dish) return add(dish.id, want.quantity);
    }
  } else {
    found = await tools.call("search_restaurants", { query, ...filters, limit: 20 });
    const dish = usable(found)[0]?.matching_dishes[0];
    if (dish) return add(dish.id, want.quantity);
  }

  // Never substitute silently: explain what is missing and let the user choose.
  const wanted = want.query || (want.cuisine === "Desserts" ? "a dessert" : want.cuisine ? `${want.cuisine} food` : "that");
  const blocked = found?.data.blocked_matches?.[0];
  const why = want.restaurant ? `I couldn't find an open "${want.restaurant}" with a dish that fits in your city.`
    : blocked ? `I can't order ${wanted} for you: ${blocked.dish} is blocked (${blocked.reasons.join(", ")}).`
      : `Nothing open near you matches ${wanted} within your limits.`;
  const options: Option[] = [];
  const looser = [
    ...(want.query.includes(" ") ? want.query.split(" ").reverse().map((w) => ({ query: w, max_price: filters.max_price })) : []),
    { cuisine: want.cuisine === "Desserts" ? undefined : want.cuisine, max_price: filters.max_price, max_spice: want.cuisine === "Desserts" ? 1 : want.maxSpice, min_spice: want.minSpice },
    { max_price: filters.max_price }, {},
  ];
  for (const attempt of looser) {
    const r = await tools.call("search_restaurants", { ...attempt, limit: 20 });
    for (const place of usable(r).slice(0, 3)) {
      const d = place.matching_dishes[0];
      options.push({ dish_id: d.id, name: d.name, price: d.price, restaurant: place.name });
    }
    if (options.length) break;
  }
  if (!options.length) {
    const cheapest = limit ? await tools.cheapest() : null;
    return { reply: cheapest
      ? `${why} The cheapest dish that is safe for you is ${cheapest.name} from ${cheapest.restaurant} at ₹${cheapest.price}. Would you like to raise your ₹${limit} limit?`
      : `${why} I also found no safe alternative. Could you allow a longer delivery time or a different dish?` };
  }
  state.options = options;
  state.quantity = want.quantity;
  return { reply: `${why} These are safe for you:\n${options.map((o, i) => `${i + 1}. ${label(o)}`).join("\n")}\nWhich one would you like?` };
}
