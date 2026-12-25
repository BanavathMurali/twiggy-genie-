import { createHash, randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "./db.js";
import { AppError } from "./errors.js";
import { AREAS, HOME_CITY, resolveCity } from "./geo.js";
import { DIETS, normalizeAllergens, type Diet } from "./guard.js";

const scrypt = promisify(scryptCb) as (p: string, s: Buffer, n: number) => Promise<Buffer>;
export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const DAY = 86_400_000;

export interface Profile {
  user_id: string; diet: Diet; allergens: string[]; city: string;
  address: string; lat: number; lng: number; budget: number | null;
}
export interface ProfileInput {
  diet?: string; allergens?: string[]; city?: string; area?: string; address?: string; budget?: number | null;
}

export function buildProfile(input: ProfileInput): Omit<Profile, "user_id"> {
  const diet = (input.diet ?? "nonveg").toLowerCase().replace(/[-_\s]/g, "").replace(/^vegetarian$/, "veg") as Diet;
  if (!DIETS.includes(diet)) throw new AppError("INVALID_PROFILE", `diet must be one of ${DIETS.join(", ")}`);
  const city = resolveCity(input.city || HOME_CITY);
  if (!city) throw new AppError("INVALID_PROFILE", `Twiggy delivers in ${Object.keys(AREAS).join(", ")}`);
  const area = input.area && AREAS[city][input.area] ? input.area : "City centre";
  const [lat, lng] = AREAS[city][area];
  return {
    diet, city, lat, lng,
    allergens: normalizeAllergens(input.allergens ?? []),
    address: input.address?.trim() || `${area}, ${city}`,
    budget: input.budget ? Math.round(input.budget) : null,
  };
}

export async function saveProfile(db: Pick<Db, "query">, userId: string, p: Omit<Profile, "user_id">) {
  await db.query(
    `INSERT INTO profiles (user_id, diet, allergens, city, address, lat, lng, budget)
     VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8)
     ON CONFLICT (user_id) DO UPDATE SET diet=$2, allergens=$3::jsonb, city=$4, address=$5, lat=$6, lng=$7, budget=$8`,
    [userId, p.diet, JSON.stringify(p.allergens), p.city, p.address, p.lat, p.lng, p.budget],
  );
}

export async function getProfile(db: Pick<Db, "query">, userId: string): Promise<Profile> {
  const [row] = await db.query("SELECT * FROM profiles WHERE user_id=$1", [userId]);
  if (!row) throw new AppError("NO_PROFILE", "Profile not found", {}, 404);
  return row as Profile;
}

export async function createUser(db: Db, user: { name: string; email?: string; password?: string }, profile: ProfileInput) {
  const built = buildProfile(profile);
  let hash: string | null = null;
  if (user.password) {
    const salt = randomBytes(16);
    hash = `${salt.toString("hex")}:${(await scrypt(user.password, salt, 64)).toString("hex")}`;
  }
  const id = randomUUID();
  await db.tx(async (q) => {
    const rows = await q(
      "INSERT INTO users (id, email, password_hash, name) VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO NOTHING RETURNING id",
      [id, user.email?.toLowerCase() ?? null, hash, user.name],
    );
    if (!rows.length) throw new AppError("EMAIL_TAKEN", "An account with this email already exists", {}, 409);
    await saveProfile({ query: q }, id, built);
  });
  return id;
}

const DUMMY = `${"00".repeat(16)}:${"00".repeat(64)}`;
export async function login(db: Db, email: string, password: string): Promise<string> {
  const [row] = await db.query("SELECT id, password_hash FROM users WHERE email=$1", [email.toLowerCase()]);
  const [salt, expected] = String(row?.password_hash ?? DUMMY).split(":"); // same work whether or not the email exists
  const actual = await scrypt(password, Buffer.from(salt, "hex"), 64);
  if (!timingSafeEqual(actual, Buffer.from(expected, "hex")) || !row) {
    throw new AppError("BAD_LOGIN", "Email or password is incorrect", {}, 401);
  }
  return row.id;
}

/** Tokens are random and only their hash is stored, so a database leak does not expose them. */
export async function issueToken(db: Db, userId: string, kind: "session" | "mcp" | "eval") {
  const token = `bb_${kind}_${randomBytes(32).toString("base64url")}`;
  const days = { session: 14, mcp: 90, eval: 7 }[kind];
  if (kind === "mcp") await db.query("DELETE FROM tokens WHERE user_id=$1 AND kind='mcp'", [userId]);
  await db.query("INSERT INTO tokens VALUES ($1,$2,$3,$4)", [sha256(token), userId, kind, new Date(Date.now() + days * DAY)]);
  return token;
}

export async function userFromToken(db: Db, token: string | undefined): Promise<string | null> {
  if (!token) return null;
  const [row] = await db.query("SELECT user_id FROM tokens WHERE token_hash=$1 AND expires_at > now()", [sha256(token)]);
  return row?.user_id ?? null;
}
export const revokeToken = (db: Db, token: string) => db.query("DELETE FROM tokens WHERE token_hash=$1", [sha256(token)]);
