# Architecture

One Node service with three parts and one safety layer.

```mermaid
flowchart LR
  Web[Web app] -->|SSE chat| Agent[BiteBuddy agent]
  Web -->|REST| Core
  Agent -->|MCP + user's token| MCP[/mcp: 8 tools/]
  Ext[Claude Desktop, Cursor, Inspector] -->|MCP + user's token| MCP
  MCP --> Core[Commerce service + safety rules]
  Core --> DB[(Postgres)]
  Agent -.->|7 tools, no place_order| LLM[LLM]
```

| File | Job |
|---|---|
| `src/guard.ts` | Pure diet and allergen rules |
| `src/catalog.ts` | Search, menus, delivery time |
| `src/commerce.ts` | Cart, preview, confirmation, orders, simulator |
| `src/mcp.ts` | The 8 tools with input and output schemas |
| `src/agent.ts` | Chat turns, confirmation handling, LLM loop |
| `src/toolbox.ts` | The agent's MCP client. Attaches the user's stated limits to tool calls |
| `src/intent.ts`, `src/planner.ts` | Reading limits from text, and basic mode |
| `src/server.ts` | HTTP, auth middleware, SSE |

The agent has no private route to the backend. It calls the same `/mcp` endpoint as everyone else, so a rule that holds for the agent holds for outside clients.

## Why the confirmation id lives in code

A prompt can be ignored, forgotten or overridden by injected text. A database row cannot.

`preview_order` creates a random id and stores only its hash, with the user, a hash of the exact cart (dishes, quantities, prices, address, limits), a stage and an expiry. `place_order` consumes it in one atomic `UPDATE ... WHERE used_at IS NULL`, inside the transaction that creates the order. So an id that is invented, expired, reused, replaced by a newer preview, or belongs to someone else fails, and so does any change to the cart. Ten parallel calls create one order.

In our own chat we go further:
- The LLM is never given `place_order` and never sees a confirmation id.
- Code decides what counts as yes. The whole message must be a yes, straight after a preview. "Yes but make it two" is an edit.
- The preview text is written by code, so the numbers shown are the server's numbers.

Totals above ₹2,000 or above the user's budget return `SECOND_CONFIRMATION_REQUIRED` with a new id, so the first yes cannot place them.

## How the agent decides to ask or act

1. **Code first.** A yes or no after a preview never reaches the LLM.
2. **One real hint is enough to act**: a dish, cuisine, taste, price, time or restaurant. The agent picks sensibly and shows a preview. Because nothing is placed without a yes, a wrong guess costs one message.
3. **No hint means one question.** "Something nice", or "make it two" with an empty cart.
4. **Never substitute silently.** If the request is blocked or unavailable, it says why and offers options to choose from.

## Guardrails

- **Diet and allergens** are checked on add, preview and place, because the profile can change in between. A missing allergen list is blocked. An empty list means none are listed.
- **Limits stated in chat** ("no peanuts", "under 300") are parsed by code and attached to tool calls, even if the LLM leaves them out. They can tighten the profile, never relax it.
- **Injected text.** Eight restaurant descriptions contain instructions. We do not try to detect or clean them: the description column is never selected, and tools return a summary built from typed fields.
- **Isolation.** The user id always comes from the token. No endpoint or tool accepts one.
- **Browser.** Server text is inserted with `textContent` only, under a strict Content Security Policy.

## Data model

`users`, `profiles`, `tokens`, `restaurants`, `dishes`, `carts`, `cart_items`, `confirmations`, `orders`, `order_items`, `conversations`. Passwords use scrypt with a salt. Tokens are stored as SHA-256 hashes. Order items copy the name and price, so history survives menu changes.

## Order simulator

Status is a pure function of the time since the order was placed. There is no background worker, and a restart cannot lose or repeat a step. The web app gets changes over SSE. `SIM_TOTAL_SECONDS` sets the speed (120 by default).

## Trade-offs

- **One service, no frontend framework.** Fewer parts to deploy and no build step for the page. A larger UI would justify React.
- **Stateless MCP.** Any instance can answer any call, at the cost of server-initiated messages.
- **Search filters one city in memory.** Fine for about 500 dishes per city. At scale this moves into SQL.
- **Rate limits and the one-turn-at-a-time lock are in process memory.** Several instances would need a shared store.
