import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Limits } from "./intent.js";

export type Emit = (event: { type: string; [k: string]: unknown }) => void;
export interface ToolResult { ok: boolean; data: any }

function summarize(name: string, r: ToolResult): string {
  if (!r.ok) return r.data.message ?? "Failed";
  const d = r.data;
  switch (name) {
    case "search_restaurants": return d.total_found ? `${d.total_found} restaurants match` : d.message;
    case "get_menu": return `${d.dishes.filter((x: any) => x.allowed).length} of ${d.dishes.length} dishes are safe at ${d.restaurant.name}`;
    case "add_to_cart":
    case "view_cart": return d.empty ? "Cart is empty" : `${d.items.reduce((n: number, i: any) => n + i.quantity, 0)} item(s), ₹${d.total}`;
    case "preview_order": return `₹${d.total}, about ${d.eta_minutes} min`;
    default: return `${d.order_id}: ${d.status}`;
  }
}

/** The agent's only route to Twiggy: the public MCP endpoint, with the user's own token. */
export class Toolbox {
  calls = 0;
  mutated = false;
  private constructor(private client: Client, private emit: Emit, public limits: Limits) {}

  static async open(url: string, token: string, emit: Emit, limits: Limits) {
    const client = new Client({ name: "bitebuddy-web", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return new Toolbox(client, emit, limits);
  }
  close() { return this.client.close(); }

  /** Tools the LLM may see. place_order is left out: only code calls it, after the user's own yes. */
  async forModel() {
    const { tools } = await this.client.listTools();
    return tools.filter((t) => t.name !== "place_order").map((t) => {
      const { $schema: _s, ...parameters } = t.inputSchema as Record<string, unknown>;
      return { type: "function", function: { name: t.name, description: t.description, parameters } };
    });
  }

  private withLimits(name: string, args: Record<string, any>) {
    const { allergens, diet, maxTotal, maxEta } = this.limits;
    const out = { ...args };
    if (["search_restaurants", "get_menu", "add_to_cart"].includes(name)) {
      if (allergens.length) out.exclude_allergens = [...new Set([...(args.exclude_allergens ?? []), ...allergens])];
      if (diet) out.diet = diet;
    }
    const cap = (key: string, limit: number | null) => { if (limit) out[key] = Math.min(out[key] ?? limit, limit); };
    if (name === "search_restaurants") { cap("max_price", maxTotal); cap("max_eta_minutes", maxEta); }
    if (name === "preview_order") { cap("max_total", maxTotal); cap("max_eta_minutes", maxEta); }
    return out;
  }

  /** The cheapest safe dish when the stated price limit rules out everything. The limit itself stays in force. */
  async cheapest(): Promise<{ name: string; price: number; restaurant: string } | null> {
    const { maxTotal } = this.limits;
    this.limits.maxTotal = null;
    const r = await this.call("search_restaurants", { sort_by: "price", limit: 1 });
    this.limits.maxTotal = maxTotal;
    const place = r.data.restaurants?.[0];
    return place ? { name: place.matching_dishes[0].name, price: place.matching_dishes[0].price, restaurant: place.name } : null;
  }

  async call(name: string, rawArgs: Record<string, any> = {}): Promise<ToolResult> {
    const args = this.withLimits(name, rawArgs);
    const id = ++this.calls;
    if (name === "add_to_cart" || name.endsWith("_order") && name !== "track_order") this.mutated = true;
    this.emit({ type: "tool_call", id, name, args: name === "place_order" ? { confirmation_id: "(held by code)" } : args });
    const started = Date.now();
    let result: ToolResult;
    try {
      const res: any = await this.client.callTool({ name, arguments: args });
      const text = res.content?.[0]?.text ?? "";
      let data = res.structuredContent;
      if (!data) try { data = JSON.parse(text); } catch { data = { error: "TOOL_ERROR", message: text }; }
      result = { ok: !res.isError, data };
    } catch (e) {
      result = { ok: false, data: { error: "TOOL_ERROR", message: e instanceof Error ? e.message : String(e) } };
    }
    this.emit({ type: "tool_result", id, name, ok: result.ok, summary: summarize(name, result), ms: Date.now() - started });
    if (name === "add_to_cart" && result.ok) this.emit({ type: "cart", cart: result.data });
    return result;
  }
}
