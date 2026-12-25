import { normalizeAllergens, type Diet } from "./guard.js";

/** Limits the user states in chat. Read by code and attached to tool calls by code, so the LLM cannot forget them. */
export interface Limits { allergens: string[]; diet: Diet | null; maxTotal: number | null; maxEta: number | null }
export const noLimits = (): Limits => ({ allergens: [], diet: null, maxTotal: null, maxEta: null });

const ALLERGEN = "(?:peanuts?|groundnuts?|moongfali|mungfali|tree nuts?|nuts?|cashews?|kaju|almonds?|badam|dairy|milk|doodh|lactose|gluten|wheat|soya?|eggs?|anda|shellfish|prawns?|shrimps?|crabs?)";
const LIST = `${ALLERGEN}(?:\\s*(?:,|or|and|&|aur|ya)\\s*(?:no\\s+)?${ALLERGEN})*`;
const each = (s: string) => s.match(new RegExp(`\\b${ALLERGEN}\\b`, "gi")) ?? [];

const PRICE = [
  /(?:under|below|within|less than|max(?:imum)?|up ?to|budget(?: of| is)?)\s*(?:₹|rs\.?|inr)?\s*(\d[\d,]*)(?![\d,]*\s*(?:min|km))/i,
  /(?:₹|rs\.?)?\s*(\d[\d,]*)\s*(?:rs|rupees|rupaye)?\s*(?:ke andar|se kam|tak|or less)/i,
];
const ETA = /(?:(?:that )?(?:arrives?|delivered|reach(?:es)?)\s+)?(?:in|within|under)?\s*(\d+)\s*(?:minutes?|mins?)\b/i;

export function readLimits(text: string): Limits {
  const found: string[] = [];
  const allergyText = text.replace(/\b(?:not|n't) allergic to[^.;!?]*/gi, "");
  for (const m of allergyText.matchAll(/allerg(?:ic|y) to ([^.;!?]*)/gi)) {
    const known = each(m[1]);
    const other = m[1].match(/^(?:any |all )?([a-z]+)/i)?.[1];
    found.push(...(known.length ? known : other ? [other] : []));
  }
  for (const re of [
    new RegExp(`\\b(?:no|without|avoid|bina|not any|zero)\\s+(?:any\\s+)?(${LIST})\\b`, "gi"),
    new RegExp(`\\b(${LIST})[- ](?:free|allergy|allergies|nahi|mat|ke bina)\\b`, "gi"),
  ]) for (const m of allergyText.matchAll(re)) found.push(...each(m[1]));

  let diet: Diet | null = null;
  const plain = text.replace(/\b(?:not|non)[- ]?(?:a )?(?:pure )?(?:veg(?:etarian)?|jain)\b/gi, "");
  if (/\bjain\b/i.test(plain)) diet = "jain";
  else if (/\beggetarian\b/i.test(plain)) diet = "eggetarian";
  else if (/\b(?:vegetarian|veggie|pure veg|shakahari)\b|\b(?:i am|i'm|main) veg\b/i.test(plain)) diet = "veg";

  const price = PRICE.map((re) => text.match(re)).find(Boolean);
  const eta = text.match(ETA);
  return {
    allergens: normalizeAllergens(found), diet,
    maxTotal: price ? Number(price[1].replace(/,/g, "")) || null : null,
    maxEta: eta ? Number(eta[1]) : /half an hour/i.test(text) ? 30 : null,
  };
}

export function mergeLimits(old: Limits, now: Limits): Limits {
  return {
    allergens: [...new Set([...old.allergens, ...now.allergens])],
    diet: now.diet ?? old.diet, maxTotal: now.maxTotal ?? old.maxTotal, maxEta: now.maxEta ?? old.maxEta,
  };
}

const flat = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
/** The whole message must be a yes. "Yes but make it two" is an edit, not a confirmation. */
export const isYes = (s: string) =>
  /^(?:yes|yeah|yep|yup|haan|han|haan ji|ji haan|confirm|confirmed|place it|place the order|place order|go ahead|kar do|order kar do)(?: (?:yes|please|confirm|it|place it|place the order|go ahead|order it|do it|kar do|bhai|ji))*$/.test(flat(s));
export const isMaybe = (s: string) => /^(?:ok|okay|sure|fine|theek hai|thik hai|cool|k)$/.test(flat(s));
export const isNo = (s: string) => /^(?:no|nope|nahi|cancel|cancel it|don t|do not|stop|wait|not now|no thanks)(?: (?:thanks|please|bhai))*$/.test(flat(s));

const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const NUM = `(\\d{1,2}|${Object.keys(NUMBERS).join("|")})`;
const toNumber = (s: string) => NUMBERS[s.toLowerCase()] ?? Number(s);

export function quantityEdit(text: string): number | null {
  const m = flat(text).match(new RegExp(`^(?:yes |ok |but |and |actually |please )*(?:make (?:it|that)|change (?:it )?to|i want|give me) ${NUM}(?: (?:please|of them|of those|plates?))*$`))
    ?? flat(text).match(new RegExp(`^${NUM} (?:kar do|of them|of those|plates?)$`));
  return m ? toNumber(m[1]) : null;
}
export function optionPick(text: string): number | null {
  const m = flat(text).match(/^(?:the |option |number |i want |i ll take |go with |add )*(first|second|third|1|2|3)(?: one| option)?(?: please)?$/);
  return m ? ({ first: 1, second: 2, third: 3 } as Record<string, number>)[m[1]] ?? Number(m[1]) : null;
}

const CUISINES: [RegExp, string][] = [
  [/\bchinese\b/i, "Chinese"], [/\b(?:desserts?|sweets?|mithai|something sweet)\b/i, "Desserts"], [/\bsouth indian\b/i, "South Indian"],
  [/\bnorth indian\b/i, "North Indian"], [/\bsea ?food\b/i, "Seafood"], [/\bstreet food\b/i, "Street Food"], [/\bhealthy\b/i, "Healthy"],
];
const FILLER = /\b(?:order(?: me)?|get|me|i|im|i'm|am|want|would|like|love|please|something|anything|some|that|arrives?|in|for|the|my|office|a|an|can|could|you|to|eat|need|have|give|food|foods|meal|lunch|dinner|breakfast|snack|today|tonight|now|nice|good|tasty|best|vegetarian|veggie|eggetarian|jain|veg|non|nonveg|under|below|and|but|with|from|whatever|they|recommend|friends|family|team|people|it|is|find|show|kuch|mujhe|chahiye|mangwa|mangao|do|bhai|ek|plates?|of|hungry|hello|hi|hey|very|really|chahta|hoon)\b/gi;

export interface Request {
  query: string; cuisine?: string; restaurant?: string; quantity: number; minSpice?: number; maxSpice?: number;
  vegOnly: boolean; vague: boolean;
}

/** Reads one order request for basic mode. The LLM does this job when a key is configured. */
export function readRequest(text: string): Request {
  const limits = readLimits(text);
  let rest = text;
  for (const re of PRICE) rest = rest.replace(re, " ");
  rest = rest.replace(ETA, " ").replace(/\b(?:i am |i'm )?allerg(?:ic|y) to [^.;!?]*/gi, " ")
    .replace(new RegExp(`\\b(?:no|without|avoid|bina)\\s+(?:any\\s+)?${LIST}\\b`, "gi"), " ")
    .replace(new RegExp(`\\b${LIST}[- ](?:free|allergy|nahi|mat|ke bina)\\b`, "gi"), " ");
  let restaurant = rest.match(/\bfrom ([^,.;!?]+)/i)?.[1]?.trim();
  if (restaurant && /^(?:a|any|anywhere|somewhere|the|my)\b/i.test(restaurant)) restaurant = undefined;
  if (restaurant) rest = rest.replace(/\bfrom [^,.;!?]+/i, " ");
  let quantity = 1;
  const q = rest.match(new RegExp(`\\bfor ${NUM}\\b`, "i")) ?? rest.match(new RegExp(`\\b${NUM}\\b`, "i"));
  if (q) {
    quantity = Math.max(1, toNumber(q[1]));
    rest = rest.replace(q[0], " ");
  }
  const light = /\b(?:light|mild|not spicy|less spicy|kam teekha)\b/i.test(rest);
  const spicy = !light && /\b(?:spicy|hot|teekha|teekhi|fiery)\b/i.test(rest);
  rest = rest.replace(/\b(?:light|mild|not spicy|less spicy|kam teekha|spicy|hot|teekha|teekhi|fiery)\b/gi, " ");
  const cuisine = CUISINES.find(([re]) => re.test(rest));
  if (cuisine) rest = rest.replace(cuisine[0], " ");
  const vegOnly = /\bveg\b/i.test(rest.replace(/non[- ]?veg/gi, "")) || limits.diet === "veg";
  const query = rest.replace(/[^a-z0-9\s'-]/gi, " ").replace(FILLER, " ").replace(/['-]/g, " ").replace(/\s+/g, " ").trim();
  return {
    query, cuisine: cuisine?.[1], restaurant, quantity, vegOnly,
    minSpice: spicy ? 4 : undefined, maxSpice: light ? 1 : undefined,
    vague: !query && !cuisine && !restaurant && !light && !spicy && !vegOnly && !limits.maxTotal && !limits.maxEta && !limits.allergens.length && !limits.diet,
  };
}
