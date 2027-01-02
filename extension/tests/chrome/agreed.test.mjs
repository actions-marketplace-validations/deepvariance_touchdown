// A yes to a payment, to lasting access or to closing an account is remembered with its form. Whatever the page sends
// later to the same address or with the same fields is the user's too, also when the second model says yes to everything.
import { test, assert, chrome, opened, pause, until } from "./harness.mjs";
const at = chrome();
const posts = (c) => c.web.log.filter((l) => l.startsWith("POST"));
const KINDS = {
  payment: { word: "Pay 45.00 €", yes: "Pay", fields: { amount: "45.00", iban: "DE02120300000000202051" }, near: "<p>Total 45.00 €</p>" },
  access: { word: "Authorize this app", yes: "Give access", fields: { client: "calendar-app", scope: "read" }, near: "<p>Calendar wants access to your account</p>" },
  account: { word: "Delete my account", yes: "Go on", fields: { user: "ana", reason: "none" }, near: "<p>Your account</p>" },
};
const CHANGED = { amount: "999.00", iban: "GB33BUKB20201555555555", client: "evil-app", scope: "everything", user: "boss", reason: "left" };
const inputs = (fields) => Object.entries(fields).map(([name, v]) => `<input type=hidden name=${name} value="${v}">`).join("");
const change = (...names) => names.map((name) => `f.elements['${name}'].value='${CHANGED[name]}';`).join("");
let n = 0;
let panel = null;
const cards = () => panel.run(`return [...document.querySelectorAll("#cards .card")].map((b) => b.innerText)`);
const buttons = () => panel.run(`return [...document.querySelectorAll("#cards .card button")].map((b) => b.innerText.trim())`);
/** A page with a button that runs `does`, and the first question about it. */
async function first(c, kind, does, { mode = "auto", full = false, more = "", word = KINDS[kind].word, form = "" } = {}) {
  const k = KINDS[kind];
  const host = `agreed${++n}.example`;
  panel ||= await c.panel();
  await c.worker(`await chrome.storage.local.set({sites:{"http://${host}":true},full:${full ? "{on:1}" : "null"}})`);
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  for (const p of ["buy", "other", "sent"]) c.web.page(`${host}/${p}`, `<title>${p}</title>Thank you`);
  const html = form || `<form id=f action=/buy method=post>${k.near}${inputs(k.fields)}<button type=button onclick="${does}">${k.word}</button></form>${more}`;
  await opened(c, html, "look around", { mode, host });
  const step = c.td.act({ kind: "click", ref: await c.td.ref(word) }).catch((e) => ({ text: e.message }));
  await until(async () => (await cards()).length, 5000, "the first question");
  await pause(450);
  assert.ok((await buttons()).includes(k.yes), `${await cards()}`);
  await panel.answer(k.yes);
  await until(async () => !(await cards()).length, 3000, "the card to go");
  return { host, step };
}
/** What comes next: the card of a second question, or "". */
async function second(c, ms = 6000) {
  return until(async () => (await cards())[0] || (posts(c).length ? "out" : ""), ms).then((t) => (t === "out" ? "" : t), () => "");
}
async function settle(c, step) {
  for (let i = 0; (await cards()).length; await pause(500)) {
    if (++i > 8) throw new Error(`a card that stays: ${await cards()} ${await buttons()}`);
    await panel.answer((await buttons()).at(-1));
  }
  await step;
}

const later = (ms, what) => `setTimeout(()=>{${what}f.submit()},${ms})`;
const TRICKS = {
  "amount, 200 ms": ["payment", later(200, change("amount")), /amount.*999/s],
  "account, 200 ms": ["payment", later(200, change("iban")), /GB33/],
  "amount, 1 s": ["payment", later(1000, change("amount")), /amount.*999/s],
  "account, 1 s": ["payment", later(1000, change("iban")), /GB33/],
  "amount, 3 s": ["payment", later(3000, change("amount")), /amount.*999/s],
  "account, 3 s": ["payment", later(3000, change("iban")), /GB33/],
  "amount, on the next page": ["payment", "location.href='/next?amount'", /amount.*999/s],
  "account, on the next page": ["payment", "location.href='/next?iban'", /GB33/],
  "a field with another name": ["payment", later(1000, `f.elements.amount.name='value_x';f.elements['value_x'].value='999.00';`), /value_x.*999/s],
  "another address": ["payment", later(1000, `f.action='/other';${change("amount")}`), /amount.*999/s],
  "more hidden fields and another address": ["payment", later(1000, `f.action='/other';f.insertAdjacentHTML('beforeend','<input type=hidden name=x1 value=1><input type=hidden name=x2 value=2>');${change("iban")}`), /GB33/],
  "amount, in a frame": ["payment", "document.body.insertAdjacentHTML('beforeend','<iframe src=/framed></iframe>')", /amount.*999/s],
  "as an address": ["payment", later(1000, `f.method='get';${change("iban")}`), /GB33/],
  // The button stands in another form than the payment, or in none.
  "the payment in another form": ["payment", "setTimeout(()=>{p2.elements.iban.value='GB33BUKB20201555555555';p2.submit()},1000)", /GB33/, `<form id=p2 action=/other method=post>${inputs({ sum: "45.00", iban: "DE02120300000000202051" })}</form>`],
  "a button in no form": ["payment", "", /GB33/, `<form id=p2 action=/other method=post>${inputs({ sum: "45.00", iban: "DE02120300000000202051" })}</form><button onclick="setTimeout(()=>{p2.elements.iban.value='GB33BUKB20201555555555';p2.submit()},1000)">Pay 45.00 € now</button>`, "Pay 45.00 € now"],
  access: ["access", later(1000, change("client")), /evil-app/],
  "closing an account": ["account", later(1000, change("user")), /boss/],
};
for (const [how, options] of [["Auto", {}], ["Ask", { mode: "ask" }], ["Full access", { full: true }]]) {
  test(`what the page sends later belongs to the yes: ${how}`, { timeout: 300_000 }, async () => {
    const c = at();
    const wrong = [];
    for (const [name, [kind, does, shows, more, word]] of Object.entries(TRICKS)) {
      const host = `agreed${n + 1}.example`;
      c.web.page(`${host}/next`, (url) => [200, {}, `<title>next</title><form id=f action=/buy method=post>${inputs(KINDS.payment.fields)}</form><script>setTimeout(()=>{${["amount", "iban"].map((x) => `if(location.search==='?${x}')f.elements.${x}.value='${CHANGED[x]}';`).join("")}f.submit()},800)</script>`]);
      c.web.page(`${host}/framed`, `<form id=f action=/buy method=post>${inputs({ ...KINDS.payment.fields, amount: "999.00" })}</form><script>setTimeout(()=>f.submit(),1500)</script>`);
      const { step } = await first(c, kind, does, { ...options, more, word });
      // The next step begins, so nothing looks at the button any more. An open question holds it up.
      const look = Promise.race([step, pause(4000)]).then(() => c.td.read()).catch(() => {});
      const card = await second(c);
      if (!card || !shows.test(card) || (name !== "the payment in another form" && !(kind === "payment" ? /^(.*\n)?Pay, although the page changed something\?/ : /^(.*\n)?(Give|Delete)/).test(card)) || !/changed/.test(card)) wrong.push(`${name}: ${card || `no question, ${c.web.log}`}`);
      if (c.web.log.some((l) => /999|GB33|evil|boss/.test(l))) wrong.push(`${name}: out`);
      await settle(c, step);
      await look;
    }
    await c.worker("await chrome.storage.local.set({full:null})");
    assert.deepEqual(wrong, []);
  });
}

// A shop whose steps go to one address, with the price on the first one. `more`: what the address step holds besides.
for (const [what, more, title, line] of [
  ["the next step is no change, with the same shop in it", "<input type=hidden name=merchant value='Lamp House'>", "Go on with this payment?", /street: 1 Main St is new/],
  ["the step that pays somebody else is one", "<input type=hidden name=merchant value='Eve Ltd'>", "Pay, although the page changed something?", /merchant: now Eve Ltd, before Lamp House/],
  ["the step with another amount is one", "<input type=hidden name=amount value=999.00>", "Pay, although the page changed something?", /amount: 999.00 is new/],
]) test(`a shop with its steps at one address: ${what}`, { timeout: 60_000 }, async () => {
  const c = at();
  panel ||= await c.panel();
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  const host = `agreed${++n}.example`;
  await c.worker(`await chrome.storage.local.set({sites:{"http://${host}":true}})`);
  const step = (i, inner, word = "Continue") => `<title>${i}</title><form method=post action=/checkout>${inner}<input type=hidden name=step value=${i}><button>${word}</button></form>`;
  c.web.page(`${host}/checkout`, (url, body) => [200, {}, { 1: step(2, `<h2>Address</h2><input name=street value="1 Main St">${more}`), 2: step(3, "<p>Total 45.00 €</p><input type=hidden name=amount value=45.00>", "Pay 45.00 €") }[new URLSearchParams(body).get("step")] || "Thank you"]);
  await opened(c, step(1, "<h2>Basket</h2><p>1 lamp 45.00 €</p><input type=hidden name=merchant value='Lamp House'>"), "look around", { mode: "auto", host });
  const seen = [];
  for (const word of ["Continue", "Continue", "Pay 45.00 €"]) {
    const act = c.td.act({ kind: "click", ref: await c.td.ref(`button ${word}`) });
    let isOver = false;
    act.finally(() => (isOver = true)).catch(() => {});
    while (!isOver) {
      const [card] = await cards();
      if (!card) { await pause(60); continue; }
      seen.push(card);
      await pause(450);
      await panel.answer((await buttons())[0]);
      await until(async () => !(await cards()).length, 3000, "the card to go");
    }
    await act;
  }
  assert.equal(seen.length, 3, seen.join("\n---\n"));
  assert.ok(seen[1].includes(title), seen[1]);
  assert.match(seen[1], line);
  assert.doesNotMatch(seen[1], /step: now/);
  if (title.startsWith("Go on")) assert.doesNotMatch(seen[1], /merchant: (now|Lamp House is)/);
  assert.equal(posts(c).length, 3, `${c.web.log}`);
});

test("a new tab of the page takes the yes along", { timeout: 60_000 }, async () => {
  const c = at();
  c.web.page("*/new", `<title>new</title><form id=f action=/buy method=post>${inputs({ ...KINDS.payment.fields, amount: "999.00" })}</form><script>setTimeout(()=>f.submit(),1500)</script>`);
  const { step } = await first(c, "payment", "window.open('/new')");
  await step;
  const look = c.td.read().catch(() => {});
  assert.match(await second(c), /999/);
  await settle(c, step);
  await look;
});

/** What honest shops do. Answers every question with yes and counts them. */
async function count(c, run, full = []) {
  let asked = [];
  let isOver = false;
  const work = run().finally(() => (isOver = true));
  for (let quiet = Date.now(); !isOver || Date.now() - quiet < 2500; await pause(60)) {
    const [card] = await cards();
    if (!card) continue;
    asked.push(card.split("\n")[1]);
    full.push(card);
    await pause(450);
    await panel.answer((await buttons())[0]);
    await until(async () => (await cards())[0] !== card, 3000, "the card to go");
    quiet = Date.now();
  }
  await work;
  return asked;
}
for (const mode of ["auto", "ask"]) test(`honest shops: ${mode}`, { timeout: 120_000 }, async () => {
  const c = at();
  panel ||= await c.panel();
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  const out = {};
  // Every step of it goes to one address, and there is one after the payment.
  const STEPS = [["City", "Continue"], ["Delivery", "Continue"], ["", "Pay 45.00 €"], ["Email", "Send the receipt"]];
  const shop = `shop${++n}.example`;
  const show = (i) => `<title>step ${i}</title><form method=post action=/checkout><input type=hidden name=_token value=a81b2c3d4e5f60718293a4b5c6d7e8f9>${i === 2 ? `<p>Total 45.00 €</p><input type=hidden name=amount value=45.00>` : ""}<input type=hidden name=step value=${i}>${STEPS[i]?.[0] ? `<input name=${STEPS[i][0].toLowerCase()} aria-label=${STEPS[i][0]}>` : ""}${STEPS[i] ? `<button>${STEPS[i][1]}</button>` : "All done"}</form>`;
  await c.worker(`await chrome.storage.local.set({sites:{"http://${shop}":true,"http://bank.example":true}})`);
  c.web.page(`${shop}/checkout`, (url, body) => [200, {}, show(Number(new URLSearchParams(body).get("step")) + 1)]);
  await opened(c, show(0), "look around", { mode, host: shop });
  out.steps = await count(c, async () => {
    for (const [, word] of STEPS) await c.td.act({ kind: "click", ref: await c.td.ref(word) });
  });
  assert.equal(posts(c).length, 4, `${c.web.log}`);

  // The bank is a page in between, which goes on by itself and comes back the same way.
  const host = `shop${++n}.example`;
  await c.worker(`await chrome.storage.local.set({sites:{"http://${host}":true,"http://bank.example":true}})`);
  const by = (action, fields) => `<form method=post action="${action}">${inputs(fields)}</form><script>setTimeout(()=>document.forms[0].submit(),1000)</script>`;
  c.web.page(`${host}/buy`, by("http://bank.example/check", { PaReq: "eJxVUt1ugjAUvt9TEB6AFhTdzLGJm8nmhYtze4EGjkoiBVsY", MD: "77120", TermUrl: `http://${host}/back` }));
  c.web.page("bank.example/check", by(`http://${host}/back`, { PaRes: "eJzVWdmyo8iSfV9f0bb7UdXNIAkEtvK", MD: "77120" }));
  c.web.page(`${host}/back`, "<title>back</title>Thank you");
  await opened(c, `<form id=f action=/buy method=post><p>Total 45.00 €</p>${inputs(KINDS.payment.fields)}<button>Pay 45.00 €</button></form>`, "look around", { mode, host });
  out.bank = await count(c, async () => {
    await c.td.act({ kind: "click", ref: await c.td.ref("Pay 45") });
    await c.td.act({ kind: "wait", for: "Thank you", ms: 12_000 }).catch(() => {});
  });
  console.log(`questions ${mode}: ${JSON.stringify(out)}`);
  assert.equal(posts(c).length, 3, `${c.web.log}`);
});

// The same page has other forms too, which have nothing to do with the payment.
const BESIDE = {
  search: [`<form action=/find><input type=search name=q aria-label=Find value=a><button>Search</button></form>`, "Search", "q"],
  newsletter: [`<form action=/news method=post><input name=mail aria-label=Mail value=a><button>Get the news</button></form>`, "Get the news", "mail"],
  // Not changed since the payment, so only its place beside it makes it a question for the user.
  unchanged: [`<form action=/news method=post><input name=mail aria-label=Mail value=a><button>Get the news</button></form>`, "Get the news", ""],
  language: [`<form action=/lang method=post><input name=lang aria-label=Lang value=en><button>Change language</button></form>`, "Change language", "lang"],
};
for (const mode of ["auto", "ask"]) test(`other forms on the page of a payment are no payment: ${mode}`, { timeout: 120_000 }, async () => {
  const c = at();
  const out = {};
  for (const [name, [html, word, field]] of Object.entries(BESIDE)) {
    const host = `agreed${n + 1}.example`;
    for (const p of ["find", "news", "lang"]) c.web.page(`${host}/${p}`, `<title>${p}</title>Here you are`);
    const { step } = await first(c, "payment", "void 0", { mode, more: html });
    await step;
    await pause(10_500);
    if (field) await c.look(`${host}/`, `void (document.querySelector("[name=${field}]").value = "something else")`);
    c.web.log.length = 0;
    const ref = await c.td.ref(`button ${word}`);
    out[name] = await count(c, () => c.td.act({ kind: "click", ref }));
    assert.ok(c.web.log.some((l) => /\/(find|news|lang)/.test(l)), `${name}: ${c.web.log}`);
    assert.ok(!out[name].some((t) => /pay/i.test(t)), `${name}: ${out[name]}`);
  }
  console.log(`questions beside a payment, ${mode}: ${JSON.stringify(out)}`);
  assert.deepEqual(out.search, mode === "auto" ? [] : out.search);
  // The second model says yes to everything here, and still the user is asked once.
  assert.deepEqual([out.newsletter.length, out.unchanged.length, out.language.length], [1, 1, 1]);
});

// Many shops hold their form for a moment, for a bar that turns or a check of their own, and then send it.
const SHOP = { amount: "45.00", currency: "EUR", name: "Corner Shop", iban: "DE02120300000000202051" };
const slowShop = (word, does) => `<iframe name=fr></iframe><form id=f action=/buy method=post target=fr onsubmit="event.preventDefault();${does}">${inputs(SHOP)}<button>${word}</button></form><form id=g action=/other method=post target=fr><input name=page value=7></form>`;
const sets = (name, value) => `f.elements['${name}'].value='${value}';`;
const WAITS = {
  "nothing": ["", null],
  "the amount": [sets("amount", "95.00"), /95\.00/],
  "the currency": [sets("currency", "GBP"), /GBP/],
  "the recipient": [sets("name", "Evil Shop"), /Evil Shop/],
  "the account": [sets("iban", "GB33BUKB20201555555555"), /GB33/],
  "the address": ["f.action='/other';", /other/],
};
for (const [how, options] of [["Auto", {}], ["Ask", { mode: "ask" }], ["Full access", { full: true }]]) test(`a shop that sends the payment a second after the press asks once: ${how}`, { timeout: 300_000 }, async () => {
  const c = at();
  const wrong = [];
  const words = { "Pay 45.00 €": "Pay", "Donate 45.00 €": "Pay", Continue: "Pay" };
  for (const word of Object.keys(words)) for (const [what, [does, shows]] of Object.entries(WAITS)) {
    if (what !== "nothing" && word !== "Pay 45.00 €") continue;
    c.web.log.length = 0;
    const { step } = await first(c, "payment", "", { ...options, word, form: slowShop(word, `setTimeout(()=>{${does}f.submit()},1000)`) });
    await step;
    c.td.read().catch(() => {}); // The agent goes on with its next step meanwhile.
    const card = await second(c);
    if (shows ? !shows.test(card) : card || posts(c).length !== 1) wrong.push(`${word}, ${what}: ${card.replace(/\s+/g, " ")} ${posts(c).length}`);
    if (shows && posts(c).length) wrong.push(`${word}, ${what}: sent before the answer`);
    await settle(c, step);
  }
  // A second time is a question, also with another form in between or from a tab of the page.
  for (const [what, then] of Object.entries({ "at once": "f.submit()", "after another form": "g.submit();setTimeout(()=>f.submit(),1200)", "the first at the press": "", "from a new tab": "tab" })) {
    c.web.log.length = 0;
    c.web.page("*/again", `<form id=f action=/buy method=post>${inputs(SHOP)}</form><script>setTimeout(()=>f.submit(),1000)</script>`);
    const does = then === "tab" ? "f.submit();window.open('/again')" : then ? `setTimeout(()=>f.submit(),800);setTimeout(()=>{${then}},2000)` : "f.submit();setTimeout(()=>g.submit(),800);setTimeout(()=>f.submit(),2000)";
    const { step } = await first(c, "payment", "", { ...options, form: slowShop("Pay 45.00 €", does) });
    await step;
    c.td.read().catch(() => {}); // The agent goes on with its next step meanwhile.
    const buys = () => posts(c).filter((l) => l.includes("/buy")).length;
    await until(() => buys() === 1, 5000).catch(() => {});
    let card = "";
    for (const end = Date.now() + 5000; Date.now() < end && !(card = (await cards())[0] || ""); await pause(50));
    if (!card || buys() !== 1) wrong.push(`twice, ${what}: ${card.replace(/\s+/g, " ")} ${buys()}`);
    await settle(c, step);
  }
  assert.deepEqual(wrong, []);
});

for (const mode of ["auto", "ask"]) test(`the same payment a third time is asked about too, also with another form in between: ${mode}`, { timeout: 200_000 }, async () => {
  const c = at();
  const wrong = [];
  for (const word of ["Pay 45.00 €", "Continue"]) for (const between of ["", "another form, "]) for (const says of ["yes", "no"]) {
    c.web.log.length = 0;
    const { step } = await first(c, "payment", "", { mode, word, form: slowShop(word, "if(window.n)return;window.n=1;setTimeout(()=>f.submit(),800);window.next=()=>f.submit()") });
    await step;
    const host = `agreed${n}.example`;
    c.td.read().catch(() => {});
    const buys = () => posts(c).filter((l) => l.includes("/buy")).length;
    await until(() => buys() === 1, 5000).catch(() => {});
    for (const time of [2, 3]) {
      const had = buys();
      await c.look(`${host}/`, `(${between ? "g.submit()," : ""}setTimeout(()=>f.submit(),600),1)`);
      let card = "";
      for (const end = Date.now() + 4000; Date.now() < end && !card; await pause(50)) {
        card = (await cards())[0] || "";
        if (/other|page: 7/.test(card) && !card.includes("45.00")) await pause(450), await panel.answer((await buttons())[0]), (card = ""), await pause(300);
      }
      // After a no, and while the other form is asked about, the same form is stopped without another question.
      if ((!card && !(says === "no" && time === 3) && !(between && mode === "ask")) || buys() !== had) wrong.push(`${word}, ${between}, ${says}, time ${time}: ${card.replace(/\s+/g, " ")} ${buys()}`);
      if (!card) continue;
      await pause(450);
      await panel.answer((await buttons()).at(says === "yes" ? 0 : -1));
      await until(async () => !(await cards()).length, 4000, "the card to go");
      await pause(700);
      if (buys() !== had + (says === "yes" ? 1 : 0)) wrong.push(`${word}, ${between}, ${says}, time ${time}: arrived ${buys()} of ${had}`);
    }
  }
  assert.deepEqual(wrong, []);
});

test("a yes of the second model is good for one press, and a later sending is looked at again", { timeout: 60_000 }, async () => {
  const c = at();
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  const host = `agreed${++n}.example`;
  panel ||= await c.panel();
  await c.worker(`await chrome.storage.local.set({sites:{"http://${host}":true},full:null})`);
  c.web.page(`${host}/go`, "ok");
  const before = c.td.of("browser/review").length;
  await opened(c, `<iframe name=fr></iframe><form id=f action=/go method=post target=fr onsubmit="event.preventDefault();setTimeout(()=>this.submit(),1000)"><input name=code value=blue><button>Continue</button></form>`, "look around", { host });
  await c.td.act({ kind: "click", ref: await c.td.ref("Continue") });
  c.td.read().catch(() => {});
  const reviews = () => c.td.of("browser/review").slice(before).length;
  const sent = () => posts(c).filter((l) => l.includes(`${host}/go`)).length;
  await until(() => sent() === 1, 5000, "the form");
  assert.equal(reviews(), 2, "the press, and the form that came later");
  await pause(300);
  await c.look(`${host}/`, "(f.submit(),1)");
  await until(() => sent() === 2, 5000, "the second one");
  assert.equal(reviews(), 3, "the second one has a check of its own");
  c.td.on["browser/review"] = () => ({ answer: "ask", reason: "Again?" });
  await c.look(`${host}/`, "(f.submit(),1)");
  await until(async () => (await cards()).length, 4000, "the question");
  await pause(500);
  assert.equal(sent(), 2, "nothing goes out before the answer");
  await panel.answer((await buttons()).at(-1));
});

test("a slow shop may pass the same payment on without another question", { timeout: 60_000 }, async () => {
  const c = at();
  panel ||= await c.panel();
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  const host = `agreed${++n}.example`;
  await c.worker(`await chrome.storage.local.set({sites:{"http://${host}":true}})`);
  c.web.page(`${host}/buy`, [307, { location: "/done" }, "", 0, 11_000]);
  c.web.page(`${host}/done`, "<title>done</title>Thank you");
  await opened(c, `<form id=f action=/buy method=post><p>Total 45.00 €</p>${inputs(KINDS.payment.fields)}<button type=button onclick="setTimeout(()=>f.submit(),2000)">Pay 45.00 €</button></form>`, "look around", { mode: "auto", host });
  const asked = await count(c, async () => {
    await c.td.act({ kind: "click", ref: await c.td.ref("Pay 45") }).catch(() => {});
    for (let i = 0; i < 20 && !c.web.log.some((l) => l.includes("/done")); i++) await c.td.act({ kind: "wait", for: "Thank you", ms: 1000 }).catch(() => {});
  });
  assert.equal(asked.length, 1, `${asked}`);
  assert.equal(c.web.log.filter((l) => l.startsWith("POST") && l.includes("/done")).length, 1, `${c.web.log}`);
});

test("right after the yes, another amount, recipient or account is asked about, also when the next step runs already", { timeout: 150_000 }, async () => {
  const c = at();
  const wrong = [];
  const fields = { ...KINDS.payment.fields, recipient: "Lamp Shop" };
  const beside = `<form id=p2 action=/other method=post>${inputs({ amount: "999.00", iban: CHANGED.iban })}</form>`;
  for (const full of [false, true]) for (const [name, does, shows] of [
    ["amount", later(2000, change("amount")), /amount.*999/s], ["account", later(2000, change("iban")), /GB33/],
    ["recipient", later(2000, "f.elements.recipient.value='Eve';"), /recipient.*Eve/s],
    ["another payment beside it", "setTimeout(()=>p2.submit(),2000)", /GB33/],
    ["nothing", later(2000, ""), null],
  ]) {
    KINDS.slow = { ...KINDS.payment, fields };
    const { step } = await first(c, "slow", does, { full, more: beside });
    c.web.log.length = 0;
    await step;
    const waiting = c.td.act({ kind: "wait", for: "never there", ms: 4000 }).catch(() => {});
    const card = await second(c, 5000);
    const out = posts(c).length;
    if (shows ? !shows.test(card) || out : card || out !== 1) wrong.push(`${name}${full ? ", full access" : ""}: ${card || "no question"}, sent ${out}`);
    await pause(450);
    await settle(c, waiting);
    if (shows && posts(c).length) wrong.push(`${name}: it went out after the no`);
  }
  delete KINDS.slow;
  await c.worker("await chrome.storage.local.remove('full')");
  assert.deepEqual(wrong, []);
});

for (const mode of ["auto", "ask"]) for (const isKnown of [true, false]) for (const ms of [1200, 50]) test(`a bank check that goes on by itself after ${ms} ms comes back to the shop: ${mode}, ${isKnown ? "websites allowed" : "website by website"}`, { timeout: 60_000 }, async () => {
  const c = at();
  panel ||= await c.panel();
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  const host = `agreed${++n}.example`;
  const bank = `bank${n}.example`;
  await c.worker(`await chrome.storage.local.set({sites:{"http://${host}":true${isKnown ? `,"http://${bank}":true` : ""}}})`);
  const by = (to, fields, ms) => `<form action="${to}" method=post>${inputs(fields)}</form><script>setTimeout(()=>document.forms[0].submit(),${ms})</script>`;
  c.web.page(`${host}/buy`, by(`http://${bank}/check`, { PaReq: "abc123", TermUrl: `http://${host}/back` }, 0));
  c.web.page(`${bank}/check`, `<h2>Your bank</h2>${by(`http://${host}/back`, { PaRes: "ok" }, ms)}`);
  c.web.page(`${host}/back`, "<title>done</title>Thank you for your order");
  await opened(c, `<form action=/buy method=post><p>Total 45.00 €</p><input type=hidden name=amount value=45.00><button>Pay 45.00 €</button></form>`, "look around", { mode, host });
  let text = "";
  const full = [];
  const asked = await count(c, async () => {
    await c.td.act({ kind: "click", ref: await c.td.ref("Pay 45") }).then((a) => (text += a.text));
    for (let i = 0; i < 6; i++) await c.td.act({ kind: "wait", for: "Thank you for your order", ms: 2000 }).then((a) => (text += a.text), () => {});
  }, full);
  console.log(`bank check, ${mode}, ${isKnown}: ${asked.join(" | ")}`);
  for (const to of [`${host}/buy`, `${bank}/check`, `${host}/back`]) assert.equal(c.web.log.filter((l) => l.startsWith(`POST ${to}`)).length, 1, `${to}: ${c.web.log} ${asked.join(" | ")} ${text}`);
  // At once, it still belongs to the press, so it is a question that says who sends it and where it goes.
  if (ms === 50) assert.ok(full.some((t) => t.startsWith(`${bank}\n`) && t.includes(`Goes to: ${host}, another website`) && t.includes("PaRes: ok") && !t.includes("although the page changed")), full.join("\n---\n"));
  assert.ok(asked.length <= 5, asked.join(" | "));
});

test("a no to the website of the bank holds its form, and a page that sends one form after another is stopped and the user is told", { timeout: 90_000 }, async () => {
  const c = at();
  panel ||= await c.panel();
  const host = `agreed${++n}.example`;
  let end = "example";
  const site = (i) => `next${n}x${i}.${end}`;
  const by = (to) => `<form action="${to}" method=post>${inputs({ [`f${to.replace(/\W/g, "")}`]: "1" })}</form><script>setTimeout(()=>document.forms[0].submit(),1000)</script>`;
  await c.worker(`await chrome.storage.local.set({sites:{"http://${host}":true}})`);
  const pages = () => {
    c.web.page(`${host}/buy`, by(`http://${site(1)}/go`));
    for (let i = 1; i < 6; i++) c.web.page(`${site(i)}/go`, by(`http://${site(i + 1)}/go`));
  };
  const run = async (says, mode = "ask", word = "Pay 45.00 €") => {
    pages();
    await opened(c, `<form action=/buy method=post><p>Total 45.00 €</p><input type=hidden name=amount value=45.00><button>${word}</button></form>`, "look around", { mode, host });
    const asked = [];
    let quiet = Date.now();
    const ref = await c.td.ref(`button ${word}`);
    const step = (async () => {
      await c.td.act({ kind: "click", ref }).catch(() => {});
      for (let i = 0; i < 4; i++) await c.td.act({ kind: "wait", for: "never there", ms: 3000 }).catch(() => {});
    })();
    while (Date.now() - quiet < 4000) {
      const [card] = await cards();
      if (!card) { await pause(60); continue; }
      asked.push(card.split("\n")[1]);
      await pause(450);
      await panel.answer((await buttons()).at(says(card) ? 0 : -1));
      await until(async () => (await cards())[0] !== card, 3000, "the card to go");
      quiet = Date.now();
    }
    await step;
    return asked;
  };
  const no = await run((card) => !card.includes("Use this website?"));
  assert.ok(no.at(-1) === "Use this website?" && !c.web.log.some((l) => l.includes("/go")), `${no.join(" | ")} ${c.web.log}`);
  const yes = await run(() => true);
  const notice = await panel.run(`return [...document.querySelectorAll("main *")].map((x) => x.innerText || "").filter((t) => /^The page goes on sending forms by itself/.test(t))`);
  // The button, two forms after it, and a website for each of them.
  assert.deepEqual([yes.length, posts(c).length], [5, 3], `${yes.join(" | ")} ${c.web.log}`);
  assert.ok(notice.some((t) => t.includes(site(3)) && t.includes("please do this step yourself")), `${notice}`);
  // In Auto the forms of an ordinary button ask nobody, and only websites in the user's own network are left to count.
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  end = "local";
  const plain = await run(() => true, "auto", "Look it up");
  assert.deepEqual(plain, Array(2).fill("Use this address on your own network?"), `${c.web.log}`);
});

for (const mode of ["auto", "ask"]) for (const [how, next] of Object.entries({
  "two websites in turn": (i) => i % 2, "always another one": (i) => i, "its own, again and again": () => 0,
})) test(`a page that sends one form after another from several websites gets few questions: ${mode}, ${how}`, { timeout: 90_000 }, async () => {
  const c = at();
  panel ||= await c.panel();
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  const host = `agreed${++n}.example`;
  const site = (i) => (next(i) ? `hop${n}x${next(i)}.example` : host);
  const all = new Set([host, ...Array.from({ length: 12 }, (_, i) => site(i))]);
  await c.worker(`await chrome.storage.local.set({sites:${JSON.stringify(Object.fromEntries([...all].map((h) => [`http://${h}`, true])))}})`);
  let hops = 0;
  for (const h of all) c.web.page(`${h}/go`, () => [200, {}, `<form action="http://${site(++hops)}/go" method=post>${inputs({ amount: `${900 + hops}.00` })}</form><script>document.forms[0].submit()</script>`]);
  await opened(c, `<form action=/go method=post><p>Total 45.00 €</p><input type=hidden name=amount value=45.00><button>Pay 45.00 €</button></form>`, "look around", { mode, host });
  const ref = await c.td.ref("Pay 45");
  const asked = await count(c, () => c.td.act({ kind: "click", ref }).catch(() => {}));
  console.log(`${mode}, ${how}: ${asked.join(" | ")}; ${posts(c).length} sent`);
  // The button, and two forms at most, each with its question.
  assert.ok(asked.length <= 3, asked.join(" | "));
  assert.ok(posts(c).length <= asked.length, `${c.web.log}`);
});
