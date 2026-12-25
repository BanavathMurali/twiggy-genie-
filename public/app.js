const $ = (s, root = document) => root.querySelector(s);
/** Builds elements with textContent only, so names from the server can never run as HTML. */
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids.filter((k) => k !== null && k !== undefined));
  return n;
};
/** Replaces the content of a node, skipping empty parts. */
const fill = (node, ...kids) => node.replaceChildren(...kids.filter((k) => k !== null));
const rupees = (n) => `₹${n.toLocaleString("en-IN")}`;
const words = (s) => s.replace(/_/g, " ").toLowerCase().replace(/^./, (c) => c.toUpperCase());

async function api(path, options = {}) {
  const res = await fetch(`/api${path}`, {
    ...options, headers: { "content-type": "application/json" }, body: options.body && JSON.stringify(options.body),
  });
  if (!res.ok) throw Object.assign(new Error((await res.json().catch(() => ({}))).message || "Something went wrong. Please try again."), { status: res.status });
  return res;
}
const get = async (path) => (await api(path)).json();
const post = async (path, body) => (await api(path, { method: "POST", body: body ?? {} })).json();

let me = null, areas = {}, livePreview = null, sending = false;
const streams = new Map();

// ---- Profile forms ----
for (const slot of document.querySelectorAll("[data-profile]")) slot.append($("#profile-fields").content.cloneNode(true));
function fillAreas(form, area) {
  form.elements.area.replaceChildren(...areas[form.elements.city.value].map((a) => new Option(a, a, false, a === area)));
}
function setupProfileForm(form, profile) {
  form.elements.city.replaceChildren(...Object.keys(areas).map((c) => new Option(c, c)));
  form.elements.city.value = profile?.city ?? Object.keys(areas)[0];
  fillAreas(form, profile?.address.split(", ")[0]);
  form.elements.city.onchange = () => fillAreas(form);
  if (!profile) return;
  form.elements.diet.value = profile.diet;
  for (const box of form.querySelectorAll("[name=allergens]")) box.checked = profile.allergens.includes(box.value);
  const isDefault = Object.entries(areas).some(([c, list]) => list.some((a) => profile.address === `${a}, ${c}`));
  form.elements.address.value = isDefault ? "" : profile.address;
  form.elements.budget.value = profile.budget ?? "";
}
function readProfile(form, extra = []) {
  const f = new FormData(form);
  return {
    diet: f.get("diet"), allergens: [...f.getAll("allergens"), ...extra], city: f.get("city"), area: f.get("area"),
    address: f.get("address") || undefined, budget: f.get("budget") ? Number(f.get("budget")) : null,
  };
}
async function submitting(form, work) {
  const error = $(".error", form), button = $("[type=submit]", form);
  error.hidden = true;
  button.disabled = true;
  try { await work(); } catch (e) { error.textContent = e.message; error.hidden = false; } finally { button.disabled = false; }
}

// ---- Account ----
const auth = $("#auth");
let mode = "signup";
for (const tab of auth.querySelectorAll("[data-mode]")) tab.onclick = () => {
  mode = tab.dataset.mode;
  for (const t of auth.querySelectorAll("[data-mode]")) t.setAttribute("aria-pressed", t === tab);
  for (const n of auth.querySelectorAll(".signup-only")) n.hidden = mode === "login";
  auth.elements.password.autocomplete = mode === "login" ? "current-password" : "new-password";
  $("[type=submit]", auth).textContent = mode === "login" ? "Log in" : "Create account";
};
auth.onsubmit = (e) => {
  e.preventDefault();
  submitting(auth, async () => {
    const { email, password, name } = auth.elements;
    const login = { email: email.value, password: password.value };
    if (mode === "login") await post("/auth/login", login);
    else {
      if (!name.value.trim()) throw new Error("Please enter your name");
      await post("/auth/signup", { ...login, name: name.value, profile: readProfile(auth) });
    }
    await enter();
  });
};
$("#logout").onclick = async () => { await post("/auth/logout").catch(() => {}); location.reload(); };

function showWho() {
  const { diet, allergens, address, budget } = me.profile;
  $("#who").textContent = [`${me.name}: ${{ veg: "veg", jain: "Jain", eggetarian: "eggetarian", nonveg: "non-veg" }[diet]}`,
    allergens.length ? `no ${allergens.join(", ").replace(/_/g, " ")}` : null, budget ? `budget ${rupees(budget)}` : null, address].filter(Boolean).join(" · ");
}
const profileDialog = $("#profile"), profileForm = $("form", profileDialog);
$("#open-profile").onclick = () => { setupProfileForm(profileForm, me.profile); profileDialog.showModal(); };
profileForm.onsubmit = (e) => {
  e.preventDefault();
  submitting(profileForm, async () => {
    const known = [...profileForm.querySelectorAll("[name=allergens]")].map((b) => b.value);
    const unlisted = me.profile.allergens.filter((a) => !known.includes(a)); // set through the API, keep them
    await api("/profile", { method: "PUT", body: readProfile(profileForm, unlisted) });
    me = await get("/me");
    showWho();
    retirePreview();
    renderCart(await get("/cart"));
    profileDialog.close();
  });
};
for (const b of document.querySelectorAll("[data-close]")) b.onclick = () => b.closest("dialog").close();
$("#open-connect").onclick = () => $("#connect").showModal();
$("#make-token").onclick = async () => {
  const { token } = await post("/mcp-token");
  const pre = $("#connect-config");
  pre.textContent = JSON.stringify({ mcpServers: { twiggy: { url: `${location.origin}/mcp`, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
  pre.hidden = $("#token-warning").hidden = $("#copy-config").hidden = false;
};
$("#copy-config").onclick = async (e) => {
  await navigator.clipboard.writeText($("#connect-config").textContent);
  e.target.textContent = "Copied";
};

// ---- Bills ----
function itemLines(items, controls) {
  return el("ul", {}, ...items.map((i) => {
    const line = el("li", { className: "line" }, el("span", { textContent: controls ? i.name : `${i.quantity} × ${i.name}` }), el("span", { className: "num", textContent: rupees(i.line_total ?? i.unit_price * i.quantity) }));
    if (controls) {
      const step = (d, label) => el("button", { textContent: d > 0 ? "+" : "−", ariaLabel: `${label} ${i.name}`, onclick: () => changeQuantity(i.dish_id, i.quantity + d) });
      line.append(el("span", { className: "stepper" }, step(-1, "One less"), el("span", { className: "num", textContent: i.quantity }), step(1, "One more")));
    }
    return line;
  }));
}
const totalLine = (total) => el("p", { className: "total" }, el("span", { textContent: "Total" }), el("span", { className: "num", textContent: rupees(total) }));

function renderCart(cart) {
  $("#cart-count").textContent = cart.items.reduce((n, i) => n + i.quantity, 0);
  const box = $("#cart");
  if (cart.empty) return box.replaceChildren(el("h2", { textContent: "Your cart" }), el("p", { className: "sub", textContent: "Nothing here yet. Tell BiteBuddy what you'd like." }));
  fill(box,
    el("h2", { textContent: "Your cart" }), el("p", { className: "sub", textContent: cart.restaurant.name }), itemLines(cart.items, true), totalLine(cart.total),
    cart.over_budget ? el("p", { className: "over", textContent: `${rupees(cart.total - cart.budget)} over your ${rupees(cart.budget)} budget` }) : null,
    el("div", { className: "actions" }, el("button", { className: "primary", textContent: "Preview order", onclick: () => { showCart(false); send("preview my order"); } })),
  );
}
async function changeQuantity(dish_id, quantity) {
  retirePreview();
  try { renderCart(await post("/cart/items", { dish_id, quantity, mode: "set" })); } catch (e) { note(e.message); }
}
function retirePreview() {
  if (livePreview?.classList.contains("bill")) livePreview.querySelector(".actions")?.remove();
  else livePreview?.remove();
  livePreview = null;
}
function previewBill(p) {
  retirePreview();
  livePreview = el("section", { className: "bill msg-bill" },
    el("h3", { textContent: p.restaurant.name }), el("p", { className: "sub", textContent: `About ${p.eta_minutes} min to ${p.address}` }),
    itemLines(p.items), totalLine(p.total),
    el("ul", { className: "checks" }, ...p.safety_receipt.map((c) => el("li", {},
      el("span", { className: c.ok ? "ok" : "warn", textContent: c.ok ? "✓" : "!" }), el("span", { textContent: `${c.check}: ${c.detail}` })))),
    actions("Yes, place it"));
  return livePreview;
}
const actions = (label) => el("div", { className: "actions" },
  el("button", { className: "primary", textContent: label, onclick: () => send("yes") }),
  el("button", { className: "quiet", textContent: "Not yet", onclick: () => send("no") }));

const STEPS = ["PLACED", "ACCEPTED", "PREPARING", "OUT_FOR_DELIVERY", "DELIVERED"];
function orderBill(order) {
  const box = el("section", { className: "bill" });
  const draw = (o) => {
    box.classList.toggle("cancelled", o.status === "CANCELLED");
    fill(box,
      el("h3", { textContent: words(o.status) }), el("p", { className: "sub", textContent: `${o.restaurant} · ${o.order_id}` }),
      el("div", { className: "steps", ariaHidden: "true" }, ...STEPS.map((_, i) => el("i", { className: i <= STEPS.indexOf(o.status) ? "done" : "" }))),
      itemLines(o.items), totalLine(o.total),
      o.can_cancel ? el("div", { className: "actions" }, el("button", { className: "quiet", textContent: "Cancel order", onclick: async () => {
        try { draw(await post(`/orders/${o.order_id}/cancel`)); note(`Order ${o.order_id} is cancelled.`); } catch (e) { note(e.message); }
      } })) : null);
  };
  draw(order);
  return { box, draw };
}
function follow(order, announce) {
  if (streams.has(order.order_id)) return;
  const bill = orderBill(order);
  $("#orders").prepend(bill.box);
  if (["DELIVERED", "CANCELLED"].includes(order.status)) return;
  let last = order.status;
  const source = new EventSource(`/api/orders/${order.order_id}/stream`);
  streams.set(order.order_id, source);
  source.onmessage = (e) => {
    const o = JSON.parse(e.data);
    bill.draw(o);
    if (o.status !== last && announce && o.status !== "CANCELLED") note(`${o.restaurant}: ${{ ACCEPTED: "your order is accepted", PREPARING: "your food is being prepared", OUT_FOR_DELIVERY: "your order is on its way", DELIVERED: "delivered. Enjoy your meal!" }[o.status]}`);
    last = o.status;
    if (["DELIVERED", "CANCELLED"].includes(o.status)) source.close();
  };
}

// ---- Chat ----
const log = $("#log");
function add(node) {
  const near = log.scrollHeight - log.scrollTop - log.clientHeight < 160;
  log.append(node);
  if (near || node.classList.contains("user")) log.scrollTop = log.scrollHeight;
  return node;
}
const bubble = (who, text = "") => add(el("div", { className: `msg ${who}`, textContent: text }));
const note = (text) => add(el("p", { className: "notice", textContent: text }));

const TOOL_LABELS = { search_restaurants: "Searched restaurants", get_menu: "Read a menu", add_to_cart: "Changed the cart", view_cart: "Checked the cart", preview_order: "Previewed the order", place_order: "Placed the order", track_order: "Checked the order", cancel_order: "Cancelled an order" };
function makeTrace() {
  const list = el("ol"), summary = el("summary", { textContent: "Working on it…" });
  const box = add(el("details", { className: "trace" }, summary, list));
  const rows = new Map();
  return {
    call(e) {
      const args = Object.entries(e.args).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ");
      const result = el("div", { textContent: "…" });
      rows.set(e.id, { result, e });
      list.append(el("li", {}, el("code", { textContent: e.name }), args ? el("div", { className: "args", textContent: args }) : null, result));
      summary.textContent = `${TOOL_LABELS[e.name] ?? e.name}…`;
    },
    result(e) {
      const { result } = rows.get(e.id);
      result.textContent = `${e.summary} (${e.ms} ms)`;
      result.className = e.ok ? "" : "bad";
    },
    finish() { summary.textContent = `${rows.size} tool call${rows.size === 1 ? "" : "s"}`; },
  };
}

async function send(text) {
  text = text.trim();
  if (!text || sending) return;
  sending = true;
  $("#composer .primary").disabled = true;
  $("#chips").replaceChildren();
  bubble("user", text);
  if (livePreview) retirePreview();
  let trace = null, current = null, spoken = "";
  try {
    const res = await api("/chat", { method: "POST", body: { message: text } });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      const parts = buffer.split("\n\n");
      buffer = parts.pop();
      for (const part of parts) {
        const e = JSON.parse(part.slice(6));
        if (e.type === "text") {
          current ??= bubble("bot");
          current.textContent += e.delta;
          spoken += e.delta;
          log.scrollTop = log.scrollHeight;
        } else if (e.type === "tool_call") { trace ??= makeTrace(); trace.call(e); current = null; }
        else if (e.type === "tool_result") trace.result(e);
        else if (e.type === "preview") { add(previewBill(e.preview)); current = null; }
        else if (e.type === "second_confirmation") { livePreview = add(el("section", { className: "msg-bill" }, actions(`Yes, spend ${rupees(e.total)}`))); }
        else if (e.type === "order") follow(e.order, true);
        else if (e.type === "cart") renderCart(e.cart);
        else if (e.type === "notice") note(e.text);
        else if (e.type === "error") note(e.message);
      }
    }
  } catch (e) {
    if (e.status === 401) return location.reload();
    note(e.message === "Failed to fetch" ? "You seem to be offline. Please try again." : e.message);
  } finally {
    trace?.finish();
    sending = false;
    $("#composer .primary").disabled = false;
    log.scrollTop = log.scrollHeight;
  }
  if ($("#speak").checked && spoken) {
    const u = new SpeechSynthesisUtterance(spoken.replace(/₹(\d+)/g, "$1 rupees"));
    u.lang = "en-IN";
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  }
}
$("#composer").onsubmit = (e) => {
  e.preventDefault();
  if (sending) return;
  const input = $("#message");
  send(input.value);
  input.value = "";
};
function greet() {
  const hour = new Date().getHours();
  bubble("bot", `Hi ${me.name}! What would you like to eat?`);
  const ideas = hour < 11 ? ["Idli sambar", "Something light", "Masala dosa under 300"]
    : hour < 16 ? ["Something spicy under 300", "A light lunch", "Biryani for two"]
      : hour < 19 ? ["Something light", "Dosa in 30 minutes", "Kuch teekha 300 ke andar"]
        : ["Biryani for two", "Something spicy under 300", "A light dinner"];
  if (me.usual) ideas.unshift(`My usual: ${me.usual.dish}`);
  $("#chips").replaceChildren(...ideas.map((t) => el("button", { textContent: t, onclick: () => send(t.startsWith("My usual") ? "my usual" : t) })));
}
$("#new-chat").onclick = async () => {
  if (sending) return;
  await api("/chat", { method: "DELETE" });
  retirePreview();
  log.replaceChildren();
  me = await get("/me");
  greet();
};
function showCart(open) { $("#app").classList.toggle("show-cart", open); }
$("#open-cart").onclick = () => showCart(true);
$("#close-cart").onclick = () => showCart(false);

// ---- Voice, where the browser supports it ----
const Recognition = window.SpeechRecognition ?? window.webkitSpeechRecognition;
if (Recognition) {
  const mic = $("#mic"), rec = new Recognition();
  rec.lang = "en-IN";
  mic.hidden = false;
  mic.onclick = () => (mic.getAttribute("aria-pressed") === "true" ? rec.stop() : rec.start());
  rec.onstart = () => { mic.setAttribute("aria-pressed", "true"); mic.textContent = "Listening"; };
  rec.onend = () => { mic.setAttribute("aria-pressed", "false"); mic.textContent = "Speak"; };
  rec.onerror = (e) => { if (e.error !== "aborted" && e.error !== "no-speech") note(e.error === "not-allowed" ? "Allow microphone access to speak your order." : "I couldn't hear that. Please try again or type it."); };
  rec.onresult = (e) => send(e.results[0][0].transcript);
}
if ("speechSynthesis" in window) $("#speak-label").hidden = false;

async function enter() {
  me = await get("/me");
  $("#welcome").hidden = true;
  $("#app").hidden = false;
  $("#mode").textContent = me.agent === "llm" ? "" : "Basic mode: no AI model is connected";
  showWho();
  const [cart, orders, history] = await Promise.all([get("/cart"), get("/orders"), get("/chat")]);
  renderCart(cart);
  for (const o of orders.reverse()) follow(o, false);
  if (history.length) for (const m of history) bubble(m.role === "user" ? "user" : "bot", m.text);
  else greet();
  $("#message").focus();
}
areas = await get("/areas");
setupProfileForm(auth);
try { await enter(); } catch { $("#welcome").hidden = false; }
