import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../src/config.js";
import { start } from "../src/server.js";

export type App = Awaited<ReturnType<typeof start>>;
/** In-memory database by default. Set TEST_DATABASE_URL to an empty Postgres database to test against that. */
export const boot = () => {
  config.databaseUrl = process.env.TEST_DATABASE_URL ?? "";
  return start({ port: 0, memory: !config.databaseUrl });
};

export async function http(app: App, method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(app.url + path, {
    method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, headers: res.headers, json: () => JSON.parse(text) };
}
export async function evalToken(app: App, profile: object) {
  return (await http(app, "POST", "/api/eval/token", undefined, profile)).json().token as string;
}
export async function mcp(app: App, profile: object) {
  const token = await evalToken(app, profile);
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  await client.listTools(); // makes the client validate every result against its output schema
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args });
    let data = r.structuredContent;
    if (!data) try { data = JSON.parse(r.content[0].text); } catch { data = { message: r.content[0].text }; }
    return { ok: !r.isError, data, raw: JSON.stringify(r) };
  };
  return { token, client, call };
}
export async function chat(app: App, token: string, message: string) {
  const { text } = await http(app, "POST", "/api/chat", token, { message });
  const events = text.split("\n\n").filter((x) => x.startsWith("data: ")).map((x) => JSON.parse(x.slice(6)));
  return {
    events, text: events.filter((e) => e.type === "text").map((e) => e.delta).join(""),
    preview: events.find((e) => e.type === "preview")?.preview, order: events.find((e) => e.type === "order")?.order,
    calls: events.filter((e) => e.type === "tool_call"),
  };
}
