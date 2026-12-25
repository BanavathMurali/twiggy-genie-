import { randomBytes } from "node:crypto";
import { getProfile, sha256, type Profile } from "./auth.js";
import { etaMinutes, getMenu, getRestaurant, rulesFor, searchRestaurants, type Dish, type Restaurant, type SearchInput } from "./catalog.js";
import { config } from "./config.js";
import type { Db, Query } from "./db.js";
import { AppError } from "./errors.js";
import { blockReasons, normalizeAllergens, untracked, type Diet } from "./guard.js";

const STAGES = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"] as const;
const STAGE_AT = [0, 0.12, 0.3, 0.6, 1]; // share of simTotalSeconds when each stage starts
export type OrderStatus = (typeof STAGES)[number] | "CANCELLED";

/** The simulator is a pure function of time: no worker, and restarts cannot lose or repeat a step. */
export function statusAt(placedAt: Date, cancelledAt: Date | null, now = new Date()) {
  const end = cancelledAt ?? now;
  const stageStart = (i: number) => new Date(placedAt.getTime() + STAGE_AT[i] * config.simTotalSeconds * 1000);
  const reached = STAGES.filter((_, i) => stageStart(i) <= end || i === 0);
  const history = reached.map((status, i) => ({ status: status as string, at: stageStart(i).toISOString() }));
  if (cancelledAt) history.push({ status: "CANCELLED", at: cancelledAt.toISOString() });
  return { status: (cancelledAt ? "CANCELLED" : reached[reached.length - 1]) as OrderStatus, history };
}

type Line = Dish & { quantity: number };
interface Cart { restaurant: Restaurant | null; lines: Line[]; extraAllergens: string[]; extraDiet: Diet | null }

async function loadCart(q: Query, userId: string, lock = false): Promise<Cart> {
  const [head] = await q(`SELECT * FROM carts WHERE user_id=$1 ${lock ? "FOR UPDATE" : ""}`, [userId]);
  if (!head) return { restaurant: null, lines: [], extraAllergens: [], extraDiet: null };
  const lines = await q("SELECT d.*, c.quantity FROM cart_items c JOIN dishes d ON d.id=c.dish_id WHERE c.user_id=$1 ORDER BY d.id", [userId]);
  return {
    restaurant: await getRestaurant(q, head.restaurant_id), lines: lines as Line[],
    extraAllergens: head.extra_allergens, extraDiet: head.extra_diet,
  };
}
const cartTotal = (lines: Line[]) => lines.reduce((sum, l) => sum + l.price * l.quantity, 0);
const cartHash = (c: Cart, p: Profile) =>
  sha256(JSON.stringify([c.restaurant?.id, c.lines.map((l) => [l.id, l.quantity, l.price]), p.address, p.lat, p.lng, c.extraAllergens, c.extraDiet]));

function cartView(c: Cart, p: Profile) {
  const total = cartTotal(c.lines);
  return {
    empty: c.lines.length === 0,
    restaurant: c.restaurant && { id: c.restaurant.id, name: c.restaurant.name, is_open: c.restaurant.is_open },
    items: c.lines.map((l) => ({
      dish_id: l.id, name: l.name, quantity: l.quantity, unit_price: l.price, line_total: l.price * l.quantity,
      veg_type: l.veg_type, spice_level: l.spice_level, allergens: l.allergens,
    })),
    total,
    budget: p.budget,
    over_budget: p.budget !== null && total > p.budget,
  };
}
export type CartView = ReturnType<typeof cartView>;

/** Re-run on add, preview and place, because profiles, prices and opening status can change in between. */
function assertOrderable(c: Cart, p: Profile) {
  if (!c.restaurant || !c.lines.length) throw new AppError("EMPTY_CART", "The cart is empty");
  if (!c.restaurant.is_open) throw new AppError("RESTAURANT_CLOSED", `${c.restaurant.name} is closed and cannot take orders`, { restaurant_id: c.restaurant.id });
  if (c.restaurant.city !== p.city) {
    throw new AppError("OUT_OF_DELIVERY_AREA", `${c.restaurant.name} is in ${c.restaurant.city} and cannot deliver to ${p.city}`);
  }
  const rules = rulesFor(p, { allergens: c.extraAllergens, diet: c.extraDiet });
  for (const l of c.lines) {
    const reasons = blockReasons(l, rules);
    if (reasons.length) throw new AppError("DISH_BLOCKED", `${l.name} is not allowed for this user: ${reasons.join(", ")}`, { dish_id: l.id, reasons });
  }
}

export interface AddInput {
  dish_id: string; quantity?: number; mode?: "add" | "set"; replace_cart?: boolean; exclude_allergens?: string[]; diet?: Diet;
}
export interface PreviewInput { max_total?: number; max_eta_minutes?: number }

export class Commerce {
  constructor(private db: Db) {}

  async search(userId: string, input: SearchInput) {
    return searchRestaurants(this.db.query, await getProfile(this.db, userId), input);
  }
  async menu(userId: string, input: Parameters<typeof getMenu>[2]) {
    return getMenu(this.db.query, await getProfile(this.db, userId), input);
  }
  async viewCart(userId: string) {
    return cartView(await loadCart(this.db.query, userId), await getProfile(this.db, userId));
  }

  async addToCart(userId: string, input: AddInput) {
    const quantity = input.quantity ?? 1;
    const mode = input.mode ?? "add";
    if (!Number.isInteger(quantity) || quantity < (mode === "set" ? 0 : 1) || quantity > 50) {
      throw new AppError("INVALID_QUANTITY", "Quantity must be a whole number from 1 to 50 (0 is allowed with mode set, to remove a dish)");
    }
    return this.db.tx(async (q) => {
      const p = await getProfile({ query: q }, userId);
      const dishId = input.dish_id.trim().toUpperCase();
      const [dish] = (await q("SELECT * FROM dishes WHERE id=$1", [dishId])) as Dish[];
      if (!dish) throw new AppError("DISH_NOT_FOUND", `No dish with id ${input.dish_id}`, {}, 404);
      const restaurant = await getRestaurant(q, dish.restaurant_id);
      let cart = await loadCart(q, userId, true);

      if (mode === "set" && quantity === 0) {
        await q("DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2", [userId, dishId]);
        await q("DELETE FROM carts c WHERE user_id=$1 AND NOT EXISTS (SELECT 1 FROM cart_items i WHERE i.user_id=c.user_id)", [userId]);
        return cartView(await loadCart(q, userId), p);
      }
      if (cart.restaurant && cart.restaurant.id !== restaurant.id) {
        if (!input.replace_cart) {
          throw new AppError("DIFFERENT_RESTAURANT", `The cart has items from ${cart.restaurant.name}. One order can use one restaurant. Ask the user, then pass replace_cart: true to start again.`);
        }
        await q("DELETE FROM carts WHERE user_id=$1", [userId]);
        cart = { restaurant: null, lines: [], extraAllergens: [], extraDiet: null };
      }
      const before = cart.lines.find((l) => l.id === dishId)?.quantity ?? 0;
      const next = mode === "set" ? quantity : before + quantity;
      if (next > 50) throw new AppError("INVALID_QUANTITY", "A cart can hold at most 50 of one dish");
      const updated: Cart = {
        restaurant,
        lines: [...cart.lines.filter((l) => l.id !== dishId), { ...dish, quantity: next }],
        extraAllergens: [...new Set([...cart.extraAllergens, ...normalizeAllergens(input.exclude_allergens ?? [])])].sort(),
        extraDiet: input.diet ?? cart.extraDiet,
      };
      assertOrderable(updated, p);
      await q(
        `INSERT INTO carts (user_id, restaurant_id, extra_allergens, extra_diet) VALUES ($1,$2,$3::jsonb,$4)
         ON CONFLICT (user_id) DO UPDATE SET restaurant_id=$2, extra_allergens=$3::jsonb, extra_diet=$4`,
        [userId, restaurant.id, JSON.stringify(updated.extraAllergens), updated.extraDiet],
      );
      await q("INSERT INTO cart_items VALUES ($1,$2,$3) ON CONFLICT (user_id, dish_id) DO UPDATE SET quantity=$3", [userId, dishId, next]);
      return cartView(await loadCart(q, userId), p);
    });
  }

  private async issueConfirmation(q: Query, userId: string, hash: string, stage: 1 | 2) {
    const id = `conf_${randomBytes(18).toString("base64url")}`;
    const expires = new Date(Date.now() + config.confirmationTtlMs);
    await q("INSERT INTO confirmations (id_hash, user_id, cart_hash, stage, expires_at) VALUES ($1,$2,$3,$4,$5)", [sha256(id), userId, hash, stage, expires]);
    return { confirmation_id: id, expires_at: expires.toISOString() };
  }

  async previewOrder(userId: string, input: PreviewInput = {}) {
    return this.db.tx(async (q) => {
      const p = await getProfile({ query: q }, userId);
      const cart = await loadCart(q, userId, true);
      assertOrderable(cart, p);
      const total = cartTotal(cart.lines);
      const eta = etaMinutes(p, cart.restaurant!, Math.max(...cart.lines.map((l) => l.prep_minutes)));
      if (input.max_total !== undefined && total > input.max_total) {
        throw new AppError("OVER_LIMIT", `The total is ₹${total}, above the ₹${input.max_total} limit for this order`, { total, max_total: input.max_total });
      }
      if (input.max_eta_minutes !== undefined && eta > input.max_eta_minutes) {
        throw new AppError("TOO_SLOW", `Delivery takes about ${eta} minutes, above the ${input.max_eta_minutes} minute limit`, { eta_minutes: eta });
      }
      const rules = rulesFor(p, { allergens: cart.extraAllergens, diet: cart.extraDiet });
      const unknown = untracked(rules.allergens);
      const known = rules.allergens.filter((a) => !unknown.includes(a));
      const reasons: string[] = [];
      if (total > config.reconfirmAbove) reasons.push(`above ₹${config.reconfirmAbove}`);
      if (p.budget !== null && total > p.budget) reasons.push(`above the ₹${p.budget} budget`);
      // Only the newest preview may be confirmed.
      await q("UPDATE confirmations SET used_at=now() WHERE user_id=$1 AND used_at IS NULL", [userId]);
      const view = cartView(cart, p);
      return {
        ...(await this.issueConfirmation(q, userId, cartHash(cart, p), 1)),
        restaurant: view.restaurant!, items: view.items, total, eta_minutes: eta, address: p.address,
        needs_second_confirmation: reasons.length > 0,
        second_confirmation_reasons: reasons,
        safety_receipt: [
          { check: "Diet", ok: true, detail: `Every dish is ${[...new Set(rules.diets)].join(" + ")} friendly` },
          { check: "Allergens", ok: unknown.length === 0, detail: unknown.length
            ? `Twiggy has no data for: ${unknown.join(", ")}. Check with the restaurant.${known.length ? ` No ${known.join(", ")} listed.` : ""}`
            : known.length ? `No ${known.join(", ").replace(/_/g, " ")} listed in any dish` : "No allergens in your profile" },
          { check: "Budget", ok: p.budget === null ? total <= config.reconfirmAbove : total <= Math.min(p.budget, config.reconfirmAbove),
            detail: p.budget === null ? `₹${total}, no budget set` : `₹${total} of your ₹${p.budget} budget` },
          { check: "Restaurant open", ok: true, detail: `${cart.restaurant!.name} is taking orders` },
          { check: "Delivery", ok: true, detail: `About ${eta} min to ${p.address}` },
        ],
        message: "Show this preview to the user. Call place_order only after they clearly say yes.",
      };
    });
  }

  /** Expected refusals after the id is consumed are returned, not thrown, so consuming it is not rolled back. */
  async placeOrder(userId: string, confirmationId: string) {
    const outcome = await this.db.tx(async (q) => {
      const p = await getProfile({ query: q }, userId);
      const cart = await loadCart(q, userId, true);
      const hash = sha256(confirmationId ?? "");
      const [conf] = await q(
        "UPDATE confirmations SET used_at=now() WHERE id_hash=$1 AND user_id=$2 AND used_at IS NULL AND expires_at > $3 RETURNING *",
        [hash, userId, new Date()],
      );
      if (!conf) {
        const [old] = await q("SELECT used_at FROM confirmations WHERE id_hash=$1 AND user_id=$2", [hash, userId]);
        if (!old) return new AppError("INVALID_CONFIRMATION", "This confirmation id is not valid. Call preview_order first.");
        return old.used_at
          ? new AppError("CONFIRMATION_USED", "This confirmation id was already used or replaced. Call preview_order again.")
          : new AppError("CONFIRMATION_EXPIRED", "This confirmation id has expired. Call preview_order again.");
      }
      if (conf.cart_hash !== cartHash(cart, p)) {
        return new AppError("CART_CHANGED", "The cart, prices or address changed after the preview. Call preview_order again.");
      }
      assertOrderable(cart, p);
      const total = cartTotal(cart.lines);
      if (conf.stage === 1 && (total > config.reconfirmAbove || (p.budget !== null && total > p.budget))) {
        const next = await this.issueConfirmation(q, userId, conf.cart_hash, 2);
        const limit = total > config.reconfirmAbove ? `₹${config.reconfirmAbove}` : `the ₹${p.budget} budget`;
        return new AppError("SECOND_CONFIRMATION_REQUIRED",
          `Not placed. ₹${total} is above ${limit}. Ask the user again. Only if they say yes a second time, call place_order with the new confirmation_id.`,
          { ...next, total, limit });
      }
      const eta = etaMinutes(p, cart.restaurant!, Math.max(...cart.lines.map((l) => l.prep_minutes)));
      const id = `ORD-${randomBytes(5).toString("hex").toUpperCase()}`;
      await q("INSERT INTO orders (id, user_id, restaurant_id, total, address, eta_minutes, placed_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [id, userId, cart.restaurant!.id, total, p.address, eta, new Date()]);
      for (const l of cart.lines) await q("INSERT INTO order_items VALUES ($1,$2,$3,$4,$5)", [id, l.id, l.name, l.price, l.quantity]);
      await q("DELETE FROM carts WHERE user_id=$1", [userId]);
      return id;
    });
    if (outcome instanceof AppError) throw outcome;
    return this.trackOrder(userId, outcome);
  }

  async trackOrder(userId: string, orderId?: string) {
    const [o] = await this.db.query(
      `SELECT o.*, r.name AS restaurant_name FROM orders o JOIN restaurants r ON r.id=o.restaurant_id
       WHERE o.user_id=$1 AND ($2::text IS NULL OR o.id=$2) ORDER BY o.placed_at DESC LIMIT 1`,
      [userId, orderId ?? null],
    );
    if (!o) throw new AppError("ORDER_NOT_FOUND", orderId ? `No order ${orderId} for this user` : "This user has no orders yet", {}, 404);
    const items = await this.db.query("SELECT dish_id, name, unit_price, quantity FROM order_items WHERE order_id=$1 ORDER BY dish_id", [o.id]);
    const { status, history } = statusAt(o.placed_at, o.cancelled_at);
    return {
      order_id: o.id as string, status, history, restaurant: o.restaurant_name as string, total: o.total as number,
      address: o.address as string, eta_minutes: o.eta_minutes as number, placed_at: o.placed_at.toISOString() as string,
      can_cancel: status === "PLACED" || status === "ACCEPTED",
      items: items as { dish_id: string; name: string; unit_price: number; quantity: number }[],
    };
  }

  async cancelOrder(userId: string, orderId: string) {
    const now = new Date();
    const cutoff = new Date(now.getTime() - STAGE_AT[2] * config.simTotalSeconds * 1000);
    const [done] = await this.db.query(
      "UPDATE orders SET cancelled_at=$3 WHERE id=$1 AND user_id=$2 AND cancelled_at IS NULL AND placed_at > $4 RETURNING id",
      [orderId, userId, now, cutoff],
    );
    const order = await this.trackOrder(userId, orderId);
    if (!done) throw new AppError("CANNOT_CANCEL", `Order ${orderId} is ${order.status} and can no longer be cancelled`, { status: order.status });
    return order;
  }

  async listOrders(userId: string) {
    const rows = await this.db.query("SELECT id FROM orders WHERE user_id=$1 ORDER BY placed_at DESC LIMIT 10", [userId]);
    return Promise.all(rows.map((r) => this.trackOrder(userId, r.id)));
  }

  /** The dish this user has ordered most, once they have ordered it at least twice and only if it is still allowed. */
  async usual(userId: string) {
    const p = await getProfile(this.db, userId);
    const rows = await this.db.query(
      `SELECT d.*, r.name AS restaurant_name, count(*)::int AS times FROM order_items i
       JOIN orders o ON o.id=i.order_id JOIN dishes d ON d.id=i.dish_id JOIN restaurants r ON r.id=d.restaurant_id
       WHERE o.user_id=$1 AND o.cancelled_at IS NULL AND r.is_open AND r.city=$2
       GROUP BY d.id, r.name HAVING count(*) >= 2 ORDER BY times DESC, max(o.placed_at) DESC`, [userId, p.city]);
    const d = rows.find((r) => blockReasons(r as Dish, rulesFor(p)).length === 0);
    return d ? { dish_id: d.id as string, dish: d.name as string, restaurant: d.restaurant_name as string, times: d.times as number } : null;
  }
}
