import { config } from "./config.js";
import type { Query } from "./db.js";
import { AppError } from "./errors.js";
import type { Profile } from "./auth.js";
import { distanceKm, resolveCity } from "./geo.js";
import { blockReasons, normalizeAllergens, type Diet, type Rules } from "./guard.js";

/**
 * Restaurant descriptions are untrusted text and some contain prompt injections. We do not try to
 * detect and clean them: the column is never selected here, and the summary is built from typed fields.
 */
const RESTAURANT_COLUMNS = "id, name, city, cuisine, lat, lng, rating, open_hours, is_open, price_band";

export interface Restaurant {
  id: string; name: string; city: string; cuisine: string; lat: number; lng: number;
  rating: number; open_hours: string; is_open: boolean; price_band: number;
}
export interface Dish {
  id: string; restaurant_id: string; name: string; veg_type: "veg" | "egg" | "nonveg"; jain_friendly: boolean;
  spice_level: number; allergens: string[] | null; price: number; prep_minutes: number; rating: number;
}

export const travelMinutes = (p: Profile, r: Pick<Restaurant, "lat" | "lng">) =>
  distanceKm(p.lat, p.lng, r.lat, r.lng) * config.minutesPerKm;
export const etaMinutes = (p: Profile, r: Pick<Restaurant, "lat" | "lng">, prep: number) => Math.ceil(prep + travelMinutes(p, r));

export function rulesFor(p: Profile, extra: { allergens?: string[]; diet?: Diet | null } = {}): Rules {
  return {
    diets: extra.diet ? [p.diet, extra.diet] : [p.diet],
    allergens: [...new Set([...p.allergens, ...normalizeAllergens(extra.allergens ?? [])])],
  };
}

const publicRestaurant = (p: Profile, r: Restaurant) => ({
  id: r.id, name: r.name, city: r.city, cuisine: r.cuisine, rating: r.rating, price_band: r.price_band,
  is_open: r.is_open, open_hours: r.open_hours,
  distance_km: Math.round(distanceKm(p.lat, p.lng, r.lat, r.lng) * 10) / 10,
  summary: `${r.cuisine} restaurant in ${r.city}, rated ${r.rating}`,
});
const publicDish = (d: Dish, eta: number) => ({
  id: d.id, name: d.name, veg_type: d.veg_type, jain_friendly: d.jain_friendly, spice_level: d.spice_level,
  allergens: d.allergens, price: d.price, prep_minutes: d.prep_minutes, rating: d.rating, eta_minutes: eta,
});

const STOP = new Set(["a", "an", "the", "some", "any", "food", "dish", "dishes", "meal", "of", "from", "with", "and"]);
const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
const stem = (w: string) => (w.length > 3 ? w.replace(/(ie)?s$/, (_, ie) => (ie ? "y" : "")) : w);
/** Every query word must appear. Numbers match exactly, so "Spice House 7" does not match "Spice House 74". */
export function matches(query: string, text: string) {
  const have = words(text).map(stem);
  return words(query).filter((w) => !STOP.has(w)).map(stem)
    .every((w) => have.some((h) => (/^\d+$/.test(w) ? h === w : h.startsWith(w))));
}

export interface SearchInput {
  query?: string; cuisine?: string; city?: string; veg_only?: boolean; max_price?: number; min_rating?: number;
  max_eta_minutes?: number; min_spice?: number; max_spice?: number; exclude_allergens?: string[]; diet?: Diet;
  include_closed?: boolean; sort_by?: "rating" | "price" | "eta"; limit?: number;
}

export async function searchRestaurants(q: Query, p: Profile, input: SearchInput) {
  const city = input.city ? resolveCity(input.city) : p.city;
  if (!city) throw new AppError("UNKNOWN_CITY", `Twiggy does not deliver in "${input.city}"`);
  const restaurants = (await q(`SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE city=$1`, [city])) as Restaurant[];
  const dishes = (await q("SELECT d.* FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1", [city])) as Dish[];
  const rules = rulesFor(p, { allergens: input.exclude_allergens, diet: input.diet });
  const byRestaurant = new Map<string, Dish[]>();
  for (const d of dishes) byRestaurant.set(d.restaurant_id, [...(byRestaurant.get(d.restaurant_id) ?? []), d]);

  const blocked = new Map<string, { dish: string; reasons: string[]; count: number }>();
  const found = [];
  let closedMatches = 0;
  for (const r of restaurants) {
    if (input.cuisine && !matches(input.cuisine, r.cuisine)) continue;
    if (input.min_rating !== undefined && r.rating < input.min_rating) continue;
    const wholePlace = !input.query || matches(input.query, r.name) || matches(input.query, r.cuisine);
    const fits = (byRestaurant.get(r.id) ?? []).filter(
      (d) =>
        (wholePlace || matches(input.query!, d.name)) &&
        (!input.veg_only || d.veg_type === "veg") &&
        (input.max_price === undefined || d.price <= input.max_price) &&
        (input.min_spice === undefined || d.spice_level >= input.min_spice) &&
        (input.max_spice === undefined || d.spice_level <= input.max_spice) &&
        (input.max_eta_minutes === undefined || etaMinutes(p, r, d.prep_minutes) <= input.max_eta_minutes),
    );
    const safe = fits.filter((d) => {
      const reasons = blockReasons(d, rules);
      if (!reasons.length) return true;
      if (!wholePlace) {
        const base = d.name.replace(/ \((Combo|Large|Regular|Special)\)$/, "");
        const seen = blocked.get(base);
        blocked.set(base, { dish: base, reasons, count: (seen?.count ?? 0) + 1 });
      }
      return false;
    });
    if (!safe.length) continue;
    if (!r.is_open && !input.include_closed) {
      closedMatches++;
      continue;
    }
    const by = input.sort_by ?? "rating";
    safe.sort((a, b) => (by === "price" ? a.price - b.price : by === "eta" ? a.prep_minutes - b.prep_minutes : b.rating - a.rating) || a.price - b.price);
    found.push({
      ...publicRestaurant(p, r),
      eta_minutes: etaMinutes(p, r, Math.min(...safe.map((d) => d.prep_minutes))),
      matching_dish_count: safe.length,
      matching_dishes: safe.slice(0, 4).map((d) => publicDish(d, etaMinutes(p, r, d.prep_minutes))),
    });
  }
  const by = input.sort_by ?? "rating";
  found.sort((a, b) =>
    by === "price" ? a.matching_dishes[0].price - b.matching_dishes[0].price
      : by === "eta" ? a.eta_minutes - b.eta_minutes
        : b.rating - a.rating || a.eta_minutes - b.eta_minutes);
  const blockedMatches = [...blocked.values()].slice(0, 5);
  return {
    city,
    total_found: found.length,
    restaurants: found.slice(0, input.limit ?? 5),
    blocked_matches: blockedMatches,
    message: found.length
      ? `${found.length} open restaurant(s) match. Only dishes that are safe for this user are listed.`
      : blockedMatches.length
        ? "Matching dishes exist but are blocked by the user's diet or allergens. Offer a safe alternative."
        : closedMatches
          ? "Only closed restaurants match. Closed restaurants cannot take orders."
          : `Nothing in ${city} matches these filters. Say so, then offer the closest option.`,
  };
}

export async function getRestaurant(q: Query, id: string): Promise<Restaurant> {
  const [r] = await q(`SELECT ${RESTAURANT_COLUMNS} FROM restaurants WHERE id=$1`, [id.trim().toUpperCase()]);
  if (!r) throw new AppError("RESTAURANT_NOT_FOUND", `No restaurant with id ${id}`, {}, 404);
  return r as Restaurant;
}

export async function getMenu(q: Query, p: Profile, input: { restaurant_id: string; exclude_allergens?: string[]; diet?: Diet; safe_only?: boolean }) {
  const r = await getRestaurant(q, input.restaurant_id);
  const dishes = (await q("SELECT * FROM dishes WHERE restaurant_id=$1 ORDER BY id", [r.id])) as Dish[];
  const rules = rulesFor(p, { allergens: input.exclude_allergens, diet: input.diet });
  const menu = dishes
    .map((d) => {
      const reasons = blockReasons(d, rules);
      return { ...publicDish(d, etaMinutes(p, r, d.prep_minutes)), allowed: reasons.length === 0, blocked_reasons: reasons };
    })
    .filter((d) => !input.safe_only || d.allowed);
  return { restaurant: publicRestaurant(p, r), dishes: menu };
}
