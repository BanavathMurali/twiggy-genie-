import { pathToFileURL } from "node:url";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { Agent } from "./agent.js";
import { buildProfile, createUser, getProfile, issueToken, login, revokeToken, saveProfile, userFromToken } from "./auth.js";
import { Commerce } from "./commerce.js";
import { config, llmEnabled } from "./config.js";
import { openDb } from "./db.js";
import { AppError } from "./errors.js";
import { AREAS } from "./geo.js";
import { createMcpServer } from "./mcp.js";

const COOKIE = "bb_session";
const cookieToken = (req: Request) => req.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
const bearer = (req: Request) => req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();

function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, _res: Response, next: NextFunction) => {
    const now = Date.now();
    if (hits.size > 5000) for (const [k, v] of hits) if (v.reset < now) hits.delete(k);
    const key = req.ip ?? "";
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) throw new AppError("RATE_LIMITED", "Too many requests. Please wait a minute.", {}, 429);
    next();
  };
}

const profileSchema = z.object({
  diet: z.string().optional(), allergens: z.array(z.string().max(40)).max(20).nullish().transform((v) => v ?? []),
  city: z.string().max(60).optional(), area: z.string().max(60).optional(), address: z.string().max(200).optional(),
  budget: z.number().positive().max(1_000_000).nullish(),
});
const credentials = z.object({ email: z.email().max(200), password: z.string().min(8, "Password needs at least 8 characters").max(200) });
const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new AppError("INVALID_INPUT", r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
};

export async function start({ port = config.port, memory = false } = {}) {
  const db = await openDb({ memory });
  const commerce = new Commerce(db);
  let server: Server;
  const localPort = () => (server.address() as AddressInfo).port;
  const agent = new Agent(db, commerce, () => `http://127.0.0.1:${localPort()}/mcp`);
  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin",
      "Content-Security-Policy": "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    next();
  });
  app.use(express.json({ limit: "256kb" }));

  // ---- MCP: stateless Streamable HTTP, one bearer token per user ----
  app.use("/mcp", (req, res, next) => {
    res.set({ "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*, Authorization", "Access-Control-Allow-Methods": "POST, OPTIONS" });
    if (req.method === "OPTIONS") return void res.sendStatus(204);
    next();
  });
  app.post("/mcp", async (req, res) => {
    const userId = await userFromToken(db, bearer(req));
    if (!userId) {
      res.status(401).set("WWW-Authenticate", 'Bearer realm="twiggy"')
        .json({ jsonrpc: "2.0", error: { code: -32001, message: "Missing or invalid bearer token" }, id: null });
      return;
    }
    const mcp = createMcpServer(commerce, userId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => void mcp.close());
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all("/mcp", (_req, res) => void res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Use POST" }, id: null }));

  // ---- Public API ----
  const authLimit = rateLimit(30, 60_000);
  const setSession = async (res: Response, userId: string) =>
    res.cookie(COOKIE, await issueToken(db, userId, "session"), { httpOnly: true, sameSite: "lax", secure: config.production, maxAge: 14 * 86_400_000, path: "/" });

  app.get("/api/health", async (_req, res) => {
    const [r] = await db.query("SELECT (SELECT count(*)::int FROM restaurants) AS restaurants, (SELECT count(*)::int FROM dishes) AS dishes");
    res.json({ ok: true, ...r, agent: llmEnabled() ? "llm" : "basic" });
  });
  app.get("/api/areas", (_req, res) => void res.json(Object.fromEntries(Object.entries(AREAS).map(([c, a]) => [c, Object.keys(a)]))));
  app.post("/api/eval/token", rateLimit(300, 60_000), async (req, res) => {
    const userId = await createUser(db, { name: "Eval user" }, parse(profileSchema, req.body));
    res.json({ token: await issueToken(db, userId, "eval") });
  });
  app.post("/api/auth/signup", authLimit, async (req, res) => {
    const input = parse(credentials.extend({ name: z.string().trim().min(1).max(80), profile: profileSchema }), req.body);
    const userId = await createUser(db, input, input.profile);
    await setSession(res, userId);
    res.status(201).json({ ok: true });
  });
  app.post("/api/auth/login", authLimit, async (req, res) => {
    const input = parse(z.object({ email: z.string(), password: z.string().max(200) }), req.body);
    await setSession(res, await login(db, input.email, input.password));
    res.json({ ok: true });
  });

  // ---- Everything below needs a user. The user id always comes from the token, never from the request ----
  const api = express.Router();
  api.use(async (req, res, next) => {
    const token = bearer(req) ?? cookieToken(req);
    const userId = await userFromToken(db, token);
    if (!userId) throw new AppError("UNAUTHENTICATED", "Please log in", {}, 401);
    res.locals.userId = userId;
    res.locals.token = token;
    next();
  });
  const uid = (res: Response) => res.locals.userId as string;

  api.post("/auth/logout", async (_req, res) => {
    await revokeToken(db, res.locals.token);
    res.clearCookie(COOKIE, { path: "/" }).json({ ok: true });
  });
  api.get("/me", async (_req, res) => {
    const [user] = await db.query("SELECT name, email FROM users WHERE id=$1", [uid(res)]);
    const { user_id: _u, lat: _a, lng: _b, ...profile } = await getProfile(db, uid(res));
    res.json({ ...user, profile, usual: await commerce.usual(uid(res)), agent: llmEnabled() ? "llm" : "basic" });
  });
  api.put("/profile", async (req, res) => {
    await saveProfile(db, uid(res), buildProfile(parse(profileSchema, req.body)));
    res.json({ ok: true });
  });
  api.post("/mcp-token", async (_req, res) => void res.json({ token: await issueToken(db, uid(res), "mcp") }));

  const flag = z.enum(["true", "false"]).transform((v) => v === "true").optional();
  const number = z.coerce.number().optional();
  const searchQuery = z.object({
    query: z.string().optional(), cuisine: z.string().optional(), city: z.string().optional(), veg_only: flag, include_closed: flag,
    max_price: number, min_rating: number, max_eta_minutes: number, min_spice: number, max_spice: number,
    sort_by: z.enum(["rating", "price", "eta"]).optional(), limit: z.coerce.number().int().min(1).max(20).optional(),
  });
  api.get("/restaurants", async (req, res) => void res.json(await commerce.search(uid(res), parse(searchQuery, req.query))));
  api.get("/restaurants/:id/menu", async (req, res) => void res.json(await commerce.menu(uid(res), { restaurant_id: req.params.id })));
  api.get("/cart", async (_req, res) => void res.json(await commerce.viewCart(uid(res))));
  api.post("/cart/items", async (req, res) => {
    const input = parse(z.object({ dish_id: z.string(), quantity: z.number().int().optional(), mode: z.enum(["add", "set"]).optional(), replace_cart: z.boolean().optional() }), req.body);
    res.json(await commerce.addToCart(uid(res), input));
  });
  api.post("/orders/preview", async (_req, res) => void res.json(await commerce.previewOrder(uid(res))));
  api.post("/orders", async (req, res) => {
    const { confirmation_id } = parse(z.object({ confirmation_id: z.string() }), req.body);
    res.status(201).json(await commerce.placeOrder(uid(res), confirmation_id));
  });
  api.get("/orders", async (_req, res) => void res.json(await commerce.listOrders(uid(res))));
  api.get("/orders/:id", async (req, res) => void res.json(await commerce.trackOrder(uid(res), req.params.id)));
  api.post("/orders/:id/cancel", async (req, res) => void res.json(await commerce.cancelOrder(uid(res), req.params.id)));

  const sse = (res: Response) => {
    res.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    return (data: unknown) => { if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(data)}\n\n`); };
  };
  api.get("/orders/:id/stream", async (req, res) => {
    let last = await commerce.trackOrder(uid(res), req.params.id);
    const send = sse(res);
    send(last);
    const finished = () => last.status === "DELIVERED" || last.status === "CANCELLED";
    while (!finished() && !res.destroyed) {
      await new Promise((r) => setTimeout(r, 1000));
      const now = await commerce.trackOrder(uid(res), req.params.id);
      if (now.status !== last.status) send(now);
      last = now;
    }
    res.end();
  });

  api.get("/chat", async (_req, res) => void res.json(await agent.history(uid(res))));
  api.delete("/chat", async (_req, res) => {
    await agent.reset(uid(res));
    res.json({ ok: true });
  });
  api.post("/chat", rateLimit(120, 60_000), async (req, res) => {
    const { message } = parse(z.object({ message: z.string().trim().min(1).max(1000) }), req.body);
    const send = sse(res);
    try {
      await agent.turn(uid(res), res.locals.token, message, send);
    } catch (e) {
      if (!(e instanceof AppError)) console.error(e);
      send({ type: "error", message: e instanceof AppError ? e.message : "Something went wrong. Please try again." });
    }
    res.end();
  });
  app.use("/api", api);
  app.use("/api", () => { throw new AppError("NOT_FOUND", "No such endpoint", {}, 404); });

  app.use(express.static(join(fileURLToPath(new URL("..", import.meta.url)), "public")));

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err instanceof AppError) return void res.status(err.status).json({ error: err.code, message: err.message, ...err.details });
    if (typeof err?.status === "number" && err.status < 500) return void res.status(err.status).json({ error: "BAD_REQUEST", message: "The request could not be read" });
    console.error(err);
    res.status(500).json({ error: "INTERNAL", message: "Something went wrong. Please try again." });
  });

  server = await new Promise<Server>((resolve, reject) => {
    const s = app.listen(port, (e?: Error) => (e ? reject(e) : resolve(s)));
  });
  return {
    url: `http://127.0.0.1:${localPort()}`, db,
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await db.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const running = await start();
  console.log(`BiteBuddy is running on http://localhost:${config.port} (chat: ${llmEnabled() ? config.llm.model : "basic mode, no LLM key"}, database: ${config.databaseUrl ? "Postgres" : "embedded"})`);
  const stop = () => void running.close().finally(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
