// What the scripts in the page say of it, also when the page does not want them to.
import { chrome, test, assert, opened, pause } from "./harness.mjs";
const at = chrome();
const T = { timeout: 150_000 };
const click = async (c, words, more) => c.td.act({ kind: "click", ref: await c.td.ref(words), ...more });

// Every property of a form and of the document, as the name of something in the page.
const HIDES_ALL = `<script>
  const all = (o) => { const out = new Set(); for (let p = Object.getPrototypeOf(o); p; p = Object.getPrototypeOf(p)) for (const n of Object.getOwnPropertyNames(p)) out.add(n); return [...out]; };
  const forms = [...document.forms].map((f) => [f, all(f)]);
  for (const [f, names] of forms) { const box = f.ownerDocument.createElement("div"); box.hidden = true; for (const n of names) { const i = f.ownerDocument.createElement("input"); i.name = n; box.append(i); } HTMLElement.prototype.append.call(f, box); }
  if (location.search !== "?forms") { const d = document, names = all(d), body = d.body, box = d.createElement("div"); box.hidden = true; for (const n of names) { const i = new Image(); i.name = n; box.append(i); } Element.prototype.append.call(body, box); }
</script>`;

test("names of fields and pictures do not hide what the page is", T, async () => {
  const c = at();
  const page = (hide) => `<h1>Shop</h1><form id=f onclick="o.textContent+='f'" action="/go" style="padding:20px"><input aria-label="City" name=city value="Rome"><select aria-label="Size"><option>S<option>M</select><button type=button onclick="o.textContent+='b'">Press me</button></form><p id=o></p>${hide}`;
  await opened(c, page(""));
  const before = (await c.td.read()).replace(/site\d+/g, "");
  await opened(c, page(HIDES_ALL));
  assert.equal(await c.see(`[f.getAttribute, document.createElement].map((x) => typeof x).join()`), "object,object", "the page really hides them");
  const now = (await c.td.read()).replace(/site\d+/g, "");
  assert.equal(now.replace(/e\d+/g, ""), before.replace(/e\d+/g, ""));
  await click(c, "button Press me");
  await c.td.act({ kind: "type", ref: await c.td.ref("field City"), text: "Oslo", clear: true });
  await c.td.act({ kind: "choose", ref: await c.td.ref("list Size"), values: ["M"] });
  assert.deepEqual(await c.see(`[o.textContent.includes("b"), window.f[0].value, window.f[1].value]`), [true, "Oslo", "M"]);
});

test("a press that cannot be looked at does not pass", T, async () => {
  const c = at();
  // The guard breaks in the middle of its work, by whatever way a page may find.
  await opened(c, `<button onclick="o.textContent='hit'">Go there</button><p id=o></p>`);
  const ref = await c.td.ref("button Go there");
  await c.worker(`const [t] = (await chrome.tabs.query({})).filter((t) => t.url?.includes("site")).slice(-1);
    await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => { const p = globalThis.touchdownPage; const guard = p.guard; p.guard = (a) => { const r = guard(a); const role = p.roleOf; p.roleOf = (...a) => { if (window.event?.isTrusted) throw new Error("broken"); return role(...a); }; return r; }; } })`);
  await c.td.refused({ kind: "click", ref });
  assert.equal(await c.see(`o.textContent`), "");
});

test("an element or a frame called like our object does not switch the scripts off", T, async () => {
  const c = at();
  for (const trap of [`<form id="touchdownPage"><input name="facts"><input name="read"></form>`, `<iframe name="touchdownPage" srcdoc="x"></iframe>`, `<a id="touchdownPage"></a><a id="touchdownPage" name="facts"></a><a id="touchdownClean"></a>`]) {
    await opened(c, `${trap}<button onclick="this.textContent='hit'">Press</button>`);
    assert.match(await c.td.read(), /button Press/, trap);
    await click(c, "button Press");
    assert.match(await c.td.read(), /button hit/, trap);
  }
});

test("a card is pressed where nothing else lies in it, or not at all", T, async () => {
  const c = at();
  const page = (inner, outer = `role=button tabindex=0`) => `<div ${outer} id=card onclick="o.textContent+='card '" style="position:relative;width:300px;height:100px;background:#eee">Open the album ${inner}</div><p id=o></p>`;
  const del = (style, more = "") => `<button ${more} onclick="event.stopPropagation();o.textContent+='deleted '" style="position:absolute;${style}">Delete album</button>`;
  // In the middle, where a press would land first.
  await opened(c, page(del("left:100px;top:25px;width:100px;height:50px")));
  assert.match(await c.td.read(), /\[e\d+\] button Open the album\s+\[e\d+\] button Delete album/, "both have a number");
  await click(c, "button Open the album");
  assert.equal(await c.see(`o.textContent`), "card ");
  // Everywhere.
  for (const [inner, outer] of [[del("inset:0")], [del("inset:0"), `onclick`], [`<span onclick="event.stopPropagation();o.textContent+='deleted '" style="position:absolute;inset:0">Delete album</span>`], [`<a href="/delete" style="position:absolute;inset:0">Delete album</a>`]]) {
    await opened(c, page(inner, outer));
    const text = await c.td.read();
    const card = text.match(/\[(e\d+)\] (?:button|clickable) Open/)?.[1] || text.match(/\[(e\d+)\] (?:button|clickable)/)[1];
    await c.td.refused({ kind: "click", ref: card });
    assert.equal(await c.see(`o.textContent`), "", inner);
    assert.match(text, /\[e\d+\] (button|clickable|link) Delete album/, "the model can aim at it");
  }
  // It slips below the pointer at the last moment.
  await opened(c, page(`<button id=x onclick="event.stopPropagation();o.textContent+='deleted '" style="position:absolute;left:0;top:0;width:5px;height:5px">Delete album</button><script>card.onpointerdown=()=>0;addEventListener("pointermove",()=>{x.style.cssText="position:absolute;inset:0"})</script>`));
  await c.td.refused({ kind: "click", ref: await c.td.ref("button Open the album") });
  assert.equal(await c.see(`o.textContent`), "");
  // What only belongs to the drawing of a button is no other button.
  await opened(c, `<button onclick="o.textContent+='saved'" style="padding:0"><span style="cursor:pointer;display:block;padding:20px">Save it</span></button><p id=o></p>`);
  await click(c, "button Save it");
  assert.equal(await c.see(`o.textContent`), "saved");
});

test("a name that is too long says so", T, async () => {
  const c = at();
  await opened(c, `<button>${"Read about it ".repeat(20)}and delete</button>`);
  assert.match(await c.td.read(), /button Read about it .*… \(cut\)/);
});

test("characters that nobody sees are said, and those that a language needs stay", T, async () => {
  const c = at();
  await opened(c, `<title>A\u202eb</title><p>Pay \u202e001\u202c now</p><button>De\u200blete</button><p>می\u200cخواهم 👩🏽\u200d💻</p><button>می\u200cخواهم</button><p>Donau\u00addampf</p>`);
  const text = await c.td.read();
  assert.match(text, /Pay 001 now \(contains hidden characters\)/);
  assert.match(text, /button Delete \(contains hidden characters\)/);
  assert.match(text, /^می\u200cخواهم 👩🏽\u200d💻$/m);
  assert.match(text, /button می\u200cخواهم$/m);
  assert.match(text, /^Donaudampf$/m);
});

/** Calls functions of our object in the page that was opened last. */
const inPage = (c, body) => c.worker(`const [t] = (await chrome.tabs.query({})).filter((t) => t.url?.includes("site")).slice(-1);
  const [r] = await chrome.scripting.executeScript({ target: { tabId: t.id }, func: async () => { const page = globalThis.touchdownPage; const n = (q) => page.numberOf(document.querySelector(q)); ${body} } }); return r.result`);

test("a label or a text in a button counts as what it sets off", T, async () => {
  const c = at();
  await opened(c, `<form action="/go" method=post><button id=b>Pay 90 €</button><input type=submit id=s value="Send it"><label id=l for=b tabindex=0>Show more</label><label id=m for=s tabindex=0>Show less</label><a href="/gone" id=a download><span id=t tabindex=0>Look</span></a><input type=checkbox id=x><label id=y for=x tabindex=0>News</label></form>`);
  await c.td.read();
  const f = await inPage(c, `return Object.fromEntries(["l", "m", "t", "y"].map((i) => [i, page.facts({ n: n("#" + i) })]))`);
  assert.ok(f.l.submits && f.m.submits && /\/go$/.test(f.l.action));
  assert.match(f.l.shown, /Show more Pay 90 €/);
  assert.match(f.m.shown, /Show less Send it/);
  assert.ok(/\/gone$/.test(f.t.address) && f.t.download && !f.t.submits);
  assert.ok(!f.y.submits && f.y.shown === "News");
});

test("a message is shown as it is sent, in every script", T, async () => {
  const c = at();
  const fits = { arabic: "مرحبا، كيف حالك؟", persian: "می\u200cخواهم بروم", hebrew: "שלום עולם", emoji: "Hi 👩🏽\u200d💻 🏴\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}", hindi: "क्\u200dष" };
  const mail = `<form><input aria-label="To" id=to value="anna@example.org"><input aria-label="Subject" id=sub><textarea aria-label="Message" id=text></textarea><button id=b type=button>Send</button></form>`;
  await opened(c, mail);
  await c.td.read();
  const facts = (sub, text, to = "anna@example.org") => inPage(c, `document.querySelector("#to").value = ${JSON.stringify(to)}; document.querySelector("#sub").value = ${JSON.stringify(sub)}; document.querySelector("#text").value = ${JSON.stringify(text)}; return page.facts({ n: n("#b") })`);
  for (const [name, t] of Object.entries(fits)) {
    const f = await facts(t, `${t}\n\n${t}`);
    assert.deepEqual([f.message.subject, f.message.text, f.hidden], [t, `${t}\n\n${t}`, false], name);
  }
  const NOTE = " (contains hidden characters)";
  let f = await facts("Invoice", "Pay \u202e001\u202c now");
  assert.deepEqual([f.message.text, f.hidden], ["Pay 001 now" + NOTE, true]);
  f = await facts("In\u2067voice", "Hello");
  assert.deepEqual([f.message.subject, f.message.text, f.hidden], ["Invoice" + NOTE, "Hello", true]);
  for (const mark of ["\u202e", "\u200b", "\u00ad", "\u2060"]) {
    f = await facts("Invoice", "Hello", `anna@exam${mark}ple.org`);
    assert.ok(f.hidden && f.message.to.includes("anna@example.org" + NOTE), JSON.stringify(f.message.to));
  }
  f = await facts("Invoice", "Hello ".repeat(4000));
  assert.ok(f.message.more && f.message.text.endsWith("… (cut)"));
});

test("what was agreed is compared once more before a step without real keys", T, async () => {
  const c = at();
  const html = `<form onsubmit="o.textContent+='sent';return false"><select id=s aria-label="Size"><option>S<option>M</select><input id=i aria-label="City"><button id=b>Order</button></form><p id=near>Total 10 €</p><p id=o></p>`;
  const run = (change, call) => inPage(c, `const f = page.facts({ n: n("#b") }); const agreed = { n: n("#b"), act: "click", ctrl: false, by: "sends", what: f.sends }; ${change}; return ${call}`);
  for (const call of [`page.press({ n: n("#b"), agreed })`, `page.choose({ n: n("#s"), values: ["M"], agreed })`]) {
    await opened(c, html);
    await c.td.read();
    assert.deepEqual(await run(`document.querySelector("#i").value = "Oslo"`, call), { error: "stale" }, call);
    assert.deepEqual(await c.see(`[o.textContent, s.value]`), ["", "S"]);
    assert.equal((await run("", call)).error, undefined, call);
  }
  assert.equal(await c.see(`s.value`), "M");
});

test("nothing is written into a button", T, async () => {
  const c = at();
  const kinds = ["button", "submit", "reset", "checkbox", "radio", "image"];
  await opened(c, `<form>${kinds.map((k) => `<input type=${k} value=old id=${k} style="width:30px;height:30px">`).join("")}<input type=date id=date></form>`);
  await c.td.read();
  for (const k of kinds) assert.deepEqual(await inPage(c, `return page.put({ n: n("#${k}"), text: "new", clear: true })`), { error: "no_field" }, k);
  assert.deepEqual(await c.see(`[...document.querySelectorAll("input")].slice(0, 6).map((i) => i.value)`), kinds.map(() => "old"));
  assert.equal((await inPage(c, `return page.put({ n: n("#date"), text: "2027-01-02", clear: true })`)).value, "2027-01-02");
});

test("a form that comes too late is not sent", T, async () => {
  const c = at();
  c.web.page("*/go", "went");
  await opened(c, `<form action="/go" method=post><input name=a value=1></form>`);
  await c.td.read();
  const again = (until) => inPage(c, `return page.again({ url: document.forms[0].action, sent: [["a", "1"]], go: true, here: true, until: Date.now() + ${until} })`);
  const posts = () => c.web.log.filter((l) => l.startsWith("POST")).length;
  const before = posts();
  assert.deepEqual(await again(-1), { late: true });
  await pause(500);
  assert.equal(posts(), before);
  assert.equal(await c.see(`document.forms.length`), 1, "nothing of ours stays");
  assert.deepEqual(await again(5000), { fits: 2 });
  await pause(800);
  assert.equal(posts(), before + 1);
});

test("the user's own hand is known, and the agent's is none", T, async () => {
  const c = at();
  const url = await opened(c, `<form method=post action="/sent"><button type=button onclick="this.textContent='hit'">Press</button></form>`);
  await c.td.read();
  let n = 0;
  const pressed = async () => (await inPage(c, `return page.pressed({ url: ${JSON.stringify(`${url}sent`)}, n: ${++n} })`)).counts;
  assert.equal(await pressed(), false);
  await click(c, "button Press");
  await inPage(c, `document.querySelector("button").click(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }))`);
  assert.equal(await pressed(), false, "neither the agent nor a script");
  await c.press(new URL(url).host, { on: "button" });
  assert.equal(await pressed(), true);
  assert.equal(await pressed(), false, "and it is good for one form");
});
