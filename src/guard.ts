/** Pure safety rules. Every path that can put food in a cart or an order goes through these. */
export const DIETS = ["veg", "jain", "eggetarian", "nonveg"] as const;
export type Diet = (typeof DIETS)[number];
export const ALLERGENS = ["dairy", "gluten", "soy", "peanut", "tree_nut", "egg", "shellfish"] as const;

export interface DishFacts {
  name: string;
  veg_type: "veg" | "egg" | "nonveg";
  jain_friendly: boolean;
  allergens: string[] | null;
}
export interface Rules {
  diets: Diet[];
  allergens: string[];
}

const SYNONYMS: Record<string, string[]> = {
  peanut: ["peanut", "groundnut", "moongfali", "mungfali"],
  tree_nut: ["tree_nut", "tree nut", "cashew", "kaju", "almond", "badam", "walnut", "pistachio", "pista"],
  dairy: ["dairy", "milk", "lactose", "doodh", "cheese", "butter", "ghee", "cream", "curd", "paneer"],
  gluten: ["gluten", "wheat", "maida", "atta"],
  soy: ["soy", "soya", "soybean", "tofu"],
  egg: ["egg", "anda"],
  shellfish: ["shellfish", "prawn", "shrimp", "crab", "lobster"],
};

/** "Peanuts" -> peanut, "nuts" -> peanut + tree_nut. Unknown names are kept so they can be flagged. */
export function normalizeAllergens(input: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of input) {
    const word = raw.trim().toLowerCase().replace(/[-\s]+/g, " ");
    if (!word) continue;
    const forms = [word, word.replace(/s$/, ""), word.replace(/ /g, "_"), word.replace(/s$/, "").replace(/ /g, "_")];
    if (forms.includes("nut")) {
      out.add("peanut").add("tree_nut");
      continue;
    }
    const hit = Object.entries(SYNONYMS).find(([, words]) => forms.some((f) => words.includes(f)));
    out.add(hit ? hit[0] : word.replace(/s$/, ""));
  }
  return [...out];
}

export const untracked = (allergens: string[]) => allergens.filter((a) => !(ALLERGENS as readonly string[]).includes(a));

/** Reasons this dish must not be ordered. Empty means allowed. */
export function blockReasons(dish: DishFacts, rules: Rules): string[] {
  const reasons: string[] = [];
  for (const diet of new Set(rules.diets)) {
    if (diet === "veg" && dish.veg_type !== "veg") reasons.push("not vegetarian");
    if (diet === "eggetarian" && dish.veg_type === "nonveg") reasons.push("not eggetarian");
    if (diet === "jain" && (dish.veg_type !== "veg" || !dish.jain_friendly)) reasons.push("not Jain-friendly");
  }
  if (rules.allergens.length && !Array.isArray(dish.allergens)) reasons.push("allergen information is missing");
  for (const a of rules.allergens) {
    if (dish.allergens?.includes(a) || (untracked([a]).length && dish.name.toLowerCase().includes(a))) {
      reasons.push(`contains ${a.replace("_", " ")}`);
    }
  }
  return reasons;
}
