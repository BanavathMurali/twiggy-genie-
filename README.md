# Twiggy Genie: BiteBuddy

Order food by chatting, in the BiteBuddy web app or from any MCP client. Every order is checked in code against the user's diet, allergens, budget and the restaurant's opening status, and nothing is placed without a confirmed preview.

- **Live app:** _add your URL_
- **MCP endpoint:** _add your URL_`/mcp`
- **Design notes:** [ARCHITECTURE.md](ARCHITECTURE.md)

## Run it

Needs Node 20 or newer. No database or API key is required to start.

```bash
npm ci
npm run dev        # http://localhost:3000
npm test           # 31 tests, including a real MCP client
npm run eval       # the 40 sample intents, end to end
```

Without `DATABASE_URL` the app uses embedded Postgres in `.data/`. Without an LLM key the chat runs in **basic mode**, a small rule-based planner. Copy `.env.example` to `.env` to change either.

### Connect an LLM

Any OpenAI-compatible endpoint with tool calling works:

| Provider | `LLM_BASE_URL` |
|---|---|
| Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` |
| Groq | `https://api.groq.com/openai/v1` |
| OpenRouter | `https://openrouter.ai/api/v1` |

Set `LLM_API_KEY` and `LLM_MODEL` too, using a model name from the provider's current list.

## Get a test token

```bash
curl -X POST https://YOUR_APP/api/eval/token \
  -H 'content-type: application/json' \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Hyderabad","budget":500}'
# {"token":"bb_eval_..."}
```

This creates a fresh user. `diet` is `veg`, `jain`, `eggetarian` or `nonveg`. The token works as the MCP bearer token and for the REST API for 7 days. Signed-in users get a personal token from **Connect AI** in the app.

## Connect an MCP client

**MCP Inspector**

```bash
npx @modelcontextprotocol/inspector --cli https://YOUR_APP/mcp --transport http \
  --header "Authorization: Bearer YOUR_TOKEN" --method tools/list
```

**Cursor** (`.cursor/mcp.json`)

```json
{ "mcpServers": { "twiggy": { "url": "https://YOUR_APP/mcp", "headers": { "Authorization": "Bearer YOUR_TOKEN" } } } }
```

**Claude Desktop** (`claude_desktop_config.json`), through the `mcp-remote` bridge

```json
{ "mcpServers": { "twiggy": {
  "command": "npx",
  "args": ["-y", "mcp-remote", "https://YOUR_APP/mcp", "--header", "Authorization:${AUTH}"],
  "env": { "AUTH": "Bearer YOUR_TOKEN" }
} } }
```

| Tool | What it does |
|---|---|
| `search_restaurants` | Filters: dish, cuisine, veg, price, rating, spice, delivery time |
| `get_menu` | A menu with allowed and blocked dishes for this user |
| `add_to_cart` | Add, set a quantity or remove (`mode: "set"`, `quantity: 0`) |
| `view_cart` | The cart and its total |
| `preview_order` | Safety receipt and a `confirmation_id` (5 minutes, one use) |
| `place_order` | Needs that `confirmation_id` |
| `track_order` | Status and history |
| `cancel_order` | Works until the restaurant starts preparing |

## Eval results

`npm run eval` creates a fresh user per intent, chats through the web agent, says yes, and checks the outcome against the raw dataset. Full transcripts are in `evals/`.

| Metric | Basic mode (no LLM) | LLM |
|---|---|---|
| Task success | 40/40 | _not run yet_ |
| Constraint violations | 0 | _not run yet_ |
| Average tool calls per task | 5.5 | _not run yet_ |
| Average latency per turn | 36 ms, local | _not run yet_ |
| Cost | $0 | _not run yet_ |

**Read these honestly.** Basic mode was written with these 40 intents in view, and they contain only 13 different texts, so 40/40 is a regression check and not a measure of general language understanding. The LLM column has to come from a run with a key:

```bash
EVAL_DELAY_MS=4000 npm run eval                 # local server, slowed down for free-tier limits
BASE_URL=https://YOUR_APP npm run eval          # a deployed app
```

Set `LLM_PRICE_IN` and `LLM_PRICE_OUT` to get a cost. If the provider fails, a turn falls back to basic mode. The report counts these turns, so a run with any fallback is not a clean LLM result.

**What the first run taught us.** It scored 39/40.
- *#34, a dessert under ₹150 in Hyderabad, failed.* No dish in Hyderabad costs ₹150 or less, so no order was possible. The bot gave a dead-end reply. It now names the cheapest safe dish and asks about raising the limit, and the eval marks such requests as impossible and checks for that answer.
- *Four passes were poor.* #7, #23, #35 and #37 asked for dinner or food and got a dessert, because sweets are cheap and well rated. The eval did not notice. We added a check for it, which would have made the first run 35/40, and then fixed the planner.

## Deploy

The repo has a `Dockerfile` and a Render blueprint (`render.yaml`). Create a Postgres database (Neon or Supabase), set `DATABASE_URL`, `LLM_API_KEY` and `LLM_MODEL`, and deploy. Tables and data load on first start. Use an instance that does not sleep, or the first request may time out.

## Known limits

- An outside assistant could call `preview_order` and `place_order` without asking its user. The server cannot see that conversation. It limits the damage with one-use ids, the second confirmation, and tool annotations that let clients ask for approval.
- MCP auth uses bearer tokens. Clients that only support OAuth cannot connect directly.
- Distances are straight lines at 3 minutes per km, from approximate area coordinates. There are no delivery fees or taxes.
- Allergen checks are only as good as the restaurant data. For allergens outside the dataset's seven, the receipt says that Twiggy has no data.
- `is_open` decides whether a restaurant takes orders, as the dataset README says. `open_hours` is shown but not enforced.
- Voice depends on the browser's speech support.
