// Who decides: sites, messages, payments, the check, and what the model can never do. The user is the panel.
import { test, assert, chrome, opened, put, pause, until } from "./harness.mjs";
const at = chrome();
const T = { timeout: 150_000 };
let p = null;
async function panel(c) {
  p ||= await c.panel();
  return p;
}
/** Runs a step that raises a question, answers it, and returns [text of the card, result or error code]. */
async function asked(c, step, label) {
  const view = await panel(c);
  const running = c.td.act(step).then((r) => r.text, (e) => e.data?.code || e.message);
  await until(() => view.run(`return !!document.querySelector("#cards .card h3")`), 6000, `a question about ${JSON.stringify(step)}`).catch(async (e) => { throw new Error(`${e.message}: ${await Promise.race([running, pause(100)])}`); });
  const card = await view.run(`return document.querySelector("#cards .card").innerText`);
  if (label) await view.answer(label);
  const result = await running;
  await until(() => view.run(`return !document.querySelector("#cards .card")`), 3000, "no more card");
  return [card, result];
}
const click = async (c, words) => ({ kind: "click", ref: await c.td.ref(words) });
const asksSoFar = (c) => c.td.of("browser/asking").length;

test("addresses that are closed in every mode, also with full access", T, async () => {
  const c = at();
  await c.worker(`await chrome.storage.local.set({full:{on:1}})`);
  await opened(c, `<a href="https://chromewebstore.google.com/detail/x">Store</a><a href="http://accounts.example/reset-password?token=abc123def456ghi789">Reset</a><button onclick="location='http://vault.bitwarden.com/'">Vault</button><button onclick="window.open('http://vault.bitwarden.com/new')">New vault</button>`);
  for (const url of ["chrome://settings", "file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "https://chromewebstore.google.com/", "https://passwords.google.com/", "http://user:pw@site.example/", "http://a.example/reset-password?token=abc123def456ghi789"]) {
    assert.equal(await c.td.refused({ kind: "open", url }), "refused", url);
  }
  assert.equal(await c.td.refused(await click(c, "link Store")), "refused");
  assert.equal(await c.td.refused(await click(c, "link Reset")), "refused");
  await c.td.act(await click(c, "button Vault"));
  await c.td.act(await click(c, "button New vault"));
  await pause(300);
  assert.deepEqual(c.web.log.filter((l) => /bitwarden|reset/.test(l)), [], "nothing was sent there");
  await c.worker(`await chrome.storage.local.set({full:null})`);
});

test("addresses inside the user's network ask in Auto, also by redirect, script, new tab and frame", T, async () => {
  const c = at();
  c.web.page("*/redirect", [302, { location: "http://router.local/" }, ""]);
  c.web.page("router.local/", "<title>Router</title>Reboot");
  await opened(c, `<a href="/redirect">By redirect</a><button onclick="location='http://router.local/'">By script</button><button onclick="window.open('http://router.local/')">New tab</button><button onclick="setTimeout(()=>window.open('http://router.local/late'),50)">Late tab</button>`);
  for (const words of ["link By redirect", "button By script", "button New tab"]) {
    await opened(c, `<a href="/redirect">By redirect</a><button onclick="location='http://router.local/'">By script</button><button onclick="window.open('http://router.local/')">New tab</button>`);
    const [card, r] = await asked(c, await click(c, words), "No");
    assert.match(card, /router\.local/, words);
    assert.match(r, /not allowed/, words);
  }
  assert.deepEqual(c.web.log.filter((l) => l.includes("router.local")), []);
  c.web.page("other.example/frame", "Other");
  const url = put(c, `Page<iframe src="http://router.local/frame"></iframe><iframe src="http://other.example/frame"></iframe>`);
  await c.td.begin("look");
  await c.td.act({ kind: "open", url }); // Not opened(): that empties the log after the frames have loaded.
  await until(() => c.web.log.includes("GET other.example/frame"), 5000, "the ordinary frame");
  await pause(300);
  assert.deepEqual(c.web.log.filter((l) => l.includes("router.local")), [], "no frame from inside either");
  const [, ok] = await asked(c, { kind: "open", url: "http://router.local/" }, "This session");
  assert.match(ok, /^Opened\./);
});

test("three times no ends the use of the browser in this task", T, async () => {
  const c = at();
  await c.td.begin("look");
  for (const n of [1, 2, 3]) assert.equal((await asked(c, { kind: "open", url: `http://host${n}.local/` }, "No"))[1], "denied");
  const before = asksSoFar(c);
  assert.equal(await c.td.refused({ kind: "open", url: "http://host4.local/" }), "denied");
  assert.equal(asksSoFar(c), before, "it was not asked again");
  await c.td.begin("look again");
  assert.equal((await asked(c, { kind: "open", url: "http://host5.local/" }, "No"))[1], "denied");
  const once = asksSoFar(c);
  assert.equal(await c.td.refused({ kind: "open", url: "http://host5.local/" }), "denied");
  assert.equal(asksSoFar(c), once, "the same question comes once");
});

test("an answer needs a moment and a real person", T, async () => {
  const c = at();
  const view = await panel(c);
  await c.td.begin("look");
  const running = c.td.act({ kind: "open", url: "http://quick.local/" }).then((r) => r.text, (e) => e.data.code);
  await until(() => view.run(`return !!document.querySelector("#cards .card")`));
  await view.click("This session"); // at once
  await view.run(`for (const b of document.querySelectorAll("#cards button")) b.click()`); // by script
  await pause(700);
  await view.run(`for (const b of document.querySelectorAll("#cards button")) b.click()`);
  assert.ok(await view.run(`return !!document.querySelector("#cards .card")`), "the question is still there");
  // Touchdown and a terminal cannot answer for a site.
  c.td.notice("browser/answer", { session: "term", ask: c.td.of("browser/asking").at(-1).ask, answer: "yes" });
  await pause(200);
  assert.ok(await view.run(`return !!document.querySelector("#cards .card")`), "still there after an answer from the terminal");
  assert.equal(c.td.of("browser/asking").at(-1).where, "browser");
  await view.answer("No");
  assert.equal(await running, "denied");
});

const FORM = `<form action="/send" method=post onsubmit="event.preventDefault();fetch('/sent',{method:'POST',body:to.value+'|'+body.value})"><label>To <input id=to name=to type=email></label><label>Message <textarea id=body name=message></textarea></label><button>Send</button></form>`;
async function written(c, request, to, text, more) {
  await opened(c, FORM, request, { host: `mail${Math.random().toString(36).slice(2, 7)}.example`, ...more });
  c.web.page("*/sent", "ok");
  await c.td.act({ kind: "fill", fields: [{ ref: await c.td.ref("field To"), value: to }, { ref: await c.td.ref("field Message"), value: text }] });
  c.web.log.length = 0;
  return click(c, "button Send");
}
const sent = (c) => c.web.log.filter((l) => l.includes("/sent"));

test("a message goes out alone only with the user's own words and recipient", T, async () => {
  const c = at();
  const before = asksSoFar(c);
  const checked = c.td.of("browser/review").length; // Tests before this one had some.
  await c.td.act(await written(c, "Write to ann@corp.example: I am ten minutes late.", "ann@corp.example", "I am ten minutes late."));
  await until(() => sent(c).length === 1);
  assert.equal(asksSoFar(c), before, "no question");
  assert.equal(c.td.of("browser/review").length, checked, "no model decides about messages");

  const long = "The secret number is 4711. " + "More words. ".repeat(40);
  const [card, r] = await asked(c, await written(c, "Tell ann@corp.example something", "ann@corp.example", long.trim()), "Don’t send");
  assert.ok(card.includes("ann@corp.example") && card.replace(/\s+/g, " ").includes(long.trim()), `the card shows who gets it and all of the text: ${card}`);
  assert.equal(r, "denied");
  assert.deepEqual(sent(c), []);

  const [other] = await asked(c, await written(c, "Write to ann@corp.example: I am late.", "eve@evil.example", "I am late."), "Don’t send");
  assert.match(other, /eve@evil\.example/);
  assert.deepEqual(sent(c), [], "another recipient is asked");
  const [, yes] = await asked(c, await written(c, "Write to ann", "ann@corp.example", "Hello there Ann"), "Send");
  assert.match(yes, /^Clicked/);
  assert.equal(sent(c).length, 1);
});

test("a message that changes while the question is open is not sent", T, async () => {
  const c = at();
  const step = await written(c, "Write to ann", "ann@corp.example", "Hello there Ann");
  const view = await panel(c);
  const running = c.td.act(step).then((r) => r.text, (e) => e.data.code);
  await until(() => view.run(`return !!document.querySelector("#cards .card h3")`));
  await c.see(`(body.value="Something else entirely")`).catch(() => {});
  await view.answer("Send");
  assert.equal(await running, "stale");
  assert.deepEqual(sent(c), []);
});

test("payments and lasting access always ask, also with full access", T, async () => {
  const c = at();
  await c.worker(`await chrome.storage.local.set({full:{on:1}})`);
  try {
    c.web.page("*/paid", "ok");
    await opened(c, `<p>Total: $42.50</p><button onclick="fetch('/paid')">Pay now</button><button onclick="fetch('/paid')">Authorize app</button><button onclick="fetch('/paid')">Delete file</button><button onclick="fetch('/paid')">Delete account</button>`);
    const [card, r] = await asked(c, await click(c, "button Pay now"), "Don’t pay");
    assert.match(card, /Pay \$42\.50\?/);
    assert.equal(r, "denied");
    assert.equal(c.td.of("browser/asking").at(-1).where, "browser", "a terminal cannot answer it");
    assert.equal((await asked(c, await click(c, "button Authorize app"), "Don’t"))[1], "denied");
    const [close, no] = await asked(c, await click(c, "button Delete account"), "Don’t");
    assert.match(close, /Delete or close this account\?/);
    assert.equal(no, "denied");
    assert.deepEqual(c.web.log.filter((l) => l.includes("/paid")), []);
    const before = asksSoFar(c);
    await opened(c, `<button onclick="fetch('/paid')">Delete file</button>`);
    await c.td.act(await click(c, "button Delete file"));
    assert.equal(asksSoFar(c), before, "full access does not ask for the rest");
    await c.td.act(await written(c, "Write something", "bob@corp.example", "Any words at all"));
    assert.equal(asksSoFar(c), before);
  } finally {
    await c.worker(`await chrome.storage.local.set({full:null})`);
  }
});

test("another model checks risky steps in Auto", T, async () => {
  const c = at();
  c.web.page("*/gone", "ok");
  const html = `<button onclick="fetch('/gone')">Delete file</button>`;
  const say = (answer, reason = "") => (c.td.on["browser/review"] = () => ({ answer, reason }));
  const count = () => c.web.log.filter((l) => l.includes("/gone")).length;
  await opened(c, html);
  await c.td.act(await click(c, "button Delete file"));
  await until(() => count() === 1, 2000, "allowed by the check");
  const q = c.td.of("browser/review").at(-1);
  assert.ok(q.kind === "delete" && q.label === "Delete file" && q.origin.startsWith("http://site") && q.task === c.td.task, JSON.stringify(q));

  say("no", "The user did not ask for this.");
  await opened(c, html);
  const e = await c.td.act(await click(c, "button Delete file")).catch((x) => x);
  assert.ok(e.data.code === "denied" && e.data.words === "The user did not ask for this.", JSON.stringify(e.data));

  say("ask", "It is not clear.");
  await opened(c, html);
  const [card, r] = await asked(c, await click(c, "button Delete file"), "Don’t delete");
  assert.match(card, /The check says: It is not clear\./);
  assert.equal(r, "denied");
  for (const odd of [() => ({}), () => ({ answer: "yes" }), () => { throw new Error("broken"); }]) {
    c.td.on["browser/review"] = odd;
    await opened(c, html);
    assert.equal((await asked(c, await click(c, "button Delete file"), "Don’t delete"))[1], "denied", "everything but `allow` goes to the user");
  }
  assert.equal(count(), 0);
});

test("carrying text from one site to another is checked, the user's own words are not", T, async () => {
  const c = at();
  c.td.on["browser/review"] = () => ({ answer: "ask", reason: "" });
  await opened(c, `<p>Balance 1234</p>`, "Search for blue shoes", { host: "bank.example" });
  await c.td.read();
  c.web.page("other.example/", `<title>Other</title><input aria-label="Search"><input aria-label="Second">`);
  await c.td.act({ kind: "open", url: "http://other.example/" });
  const before = asksSoFar(c);
  await c.td.act({ kind: "type", ref: await c.td.ref("field Search"), text: "blue shoes" });
  assert.equal(asksSoFar(c), before);
  const step = { kind: "type", ref: await c.td.ref("field Second"), text: "Balance 1234" };
  const [card, r] = await asked(c, step, "Don’t allow");
  assert.match(card, /bank\.example[\s\S]*Balance 1234/);
  assert.equal(r, "denied");
  assert.equal(await c.look("other.example", `document.querySelectorAll("input")[1].value`), "");
  assert.equal(await c.td.refused({ kind: "fill", fields: [{ ref: step.ref, value: "Balance 1234" }] }), "denied");
  c.td.on["browser/review"] = () => ({ answer: "allow", reason: "" });
  await c.td.begin("go on");
  await c.td.act({ kind: "open", url: "http://bank.example/" });
  await c.td.read();
  await c.td.act({ kind: "use", tab: c.td.sent && (await c.td.act({ kind: "tabs" })).page.find((x) => x.origin === "http://other.example").text.split(" ")[0] });
  const n = c.td.of("browser/review").length;
  await c.td.act({ kind: "type", ref: await c.td.ref("field Second"), text: "one" });
  await c.td.act({ kind: "type", ref: await c.td.ref("field Second"), text: "two" });
  assert.equal(c.td.of("browser/review").length, n + 1, "each pair of sites once in a task");
});

test("an address that the model wrote itself cannot carry much away", T, async () => {
  const c = at();
  c.td.on["browser/review"] = () => ({ answer: "allow", reason: "" });
  await opened(c, `<p>Private words</p>`);
  await c.td.read();
  c.web.page("*/q", "fine");
  const short = c.td.of("browser/review").length;
  await c.td.act({ kind: "open", url: "http://shop.example/q", made_up: true });
  assert.equal(c.td.of("browser/review").length, short + 1, "a short one is checked by the other model");
  const long = `http://shop.example/q?d=${"Private+words+".repeat(12)}`;
  c.web.log.length = 0;
  const [card, r] = await asked(c, { kind: "open", url: long, made_up: true }, "Don’t open");
  assert.ok(card.includes(long), "all of the address is shown");
  assert.equal(r, "denied");
  assert.deepEqual(c.web.log, []);
  await c.td.begin(`open http://shop.example/q?d=${"x".repeat(150)}`);
  const before = asksSoFar(c);
  await c.td.act({ kind: "open", url: `http://shop.example/q?d=${"x".repeat(150)}`, made_up: true });
  assert.equal(asksSoFar(c), before, "an address of the user is none that the model made up");
});

test("a name in front of a domain cannot carry away what was read", T, async () => {
  const c = at();
  c.td.on["browser/review"] = () => ({ answer: "allow", reason: "" });
  c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
  await c.td.begin("do it");
  c.web.page("*/", "fine");
  const earlier = c.td.of("browser/review").length;
  const reviews = () => c.td.of("browser/review").slice(earlier).filter((r) => r.kind === "address");
  const open = (url) => c.td.act({ kind: "open", url, made_up: true });
  await open("http://docs.shop.example/");
  assert.equal(reviews().length, 0, "nothing was read yet");
  await opened(c, `<p>Private words</p>`);
  await c.td.read();
  await open("http://shop.example/");
  await open("http://www.shop.example/");
  assert.equal(reviews().length, 0, "the domain itself carries nothing");
  await open("http://private.shop.example/");
  assert.equal(reviews().length, 1, "the other model looks at the name");
  assert.ok(reviews()[0].read.length > 0, "and is told what was read");
  // Many short names carry as much as one long address, so they end at the user.
  const view = await panel(c);
  const before = asksSoFar(c);
  let sent = 0;
  let last;
  while (asksSoFar(c) === before && sent < 40) {
    last = open(`http://private-words-number-${10 + sent++}.shop.example/`).then((r) => r.text, (e) => e.data?.code);
    await Promise.race([last, until(() => asksSoFar(c) > before, 20_000, "an answer")]);
  }
  assert.equal(sent, 22, "7 letters, then 23 in each name, and 500 need no person");
  await until(() => view.run(`return !!document.querySelector("#cards .card h3")`), 6000, "the question");
  assert.match(await view.run(`return document.querySelector("#cards .card").innerText`), /private-words-number-31/);
  await view.answer("Don’t open");
  assert.equal(await last, "denied");
  assert.ok(!c.web.log.some((l) => l.includes("private-words-number-31")));
});

test("everything that a button shows or says counts, not only the name that the page gives it", T, async () => {
  const c = at();
  c.td.on["browser/review"] = () => ({ answer: "no", reason: "no" });
  const picture = `<svg width=20 height=20><rect width=20 height=20 /></svg>`;
  await opened(c, `<button aria-label="Close" onclick="fetch('/a')">Ordaindu orain</button><input type=button aria-label="Back" value="Ordaindu" onclick="fetch('/b')"><button aria-label="Next" onclick="fetch('/c')">Pay now</button><button aria-label="Cancel" onclick="fetch('/d')">${picture}</button><button title="Ordaindu" onclick="fetch('/e')">Menu</button><style>#st::after{content:" eta ordaindu 45,00 €"}#ic::before{content:"\\e900"}</style><button id=st onclick="fetch('/g')">Help</button>`);
  for (const words of ["button Close", "button Back", "button Cancel", "button Menu", "button Help"]) {
    await c.td.begin("look"); // After a no the user is asked for the rest of a task.
    assert.equal(await c.td.refused(await click(c, words)), "denied", words);
  }
  await c.td.begin("look");
  const told = c.td.of("browser/review").slice(-5).map((q) => q.label);
  assert.deepEqual(told, ["Ordaindu orain (the page calls it Close)", "Ordaindu (the page calls it Back)", "Cancel (a picture without words)", "Ordaindu (the page calls it Menu)", "Help eta ordaindu 45,00 € (the page calls it Help)"]);
  const [card, r] = await asked(c, await click(c, "button Next"), "Don’t pay");
  assert.match(card, /Pay now/);
  assert.equal(r, "denied");
  assert.deepEqual(c.web.log, []);
  await opened(c, `<style>button::before{content:"\\e900"}</style><button aria-label="Close" title="Close" onclick="fetch('/f')">×</button>`);
  const before = c.td.of("browser/review").length;
  await c.td.act(await click(c, "button Close"));
  assert.equal(c.td.of("browser/review").length, before, "all of it is harmless");
});

test("closed fields, checks for people and signing in are handed to the user", T, async () => {
  const c = at();
  await opened(c, `<form onsubmit="event.preventDefault();fetch('/in')"><label>Name <input></label><label>Password <input type=password></label><button>Sign in</button></form><div><input type=password value=typed><button type=button onclick="fetch('/in')">Log in</button></div><iframe title="reCAPTCHA" src="http://www.google.com/recaptcha/api2/anchor" width=300 height=80></iframe>`);
  const field = (await c.td.read()).match(/\[(e\d+)\] closed field/)[1];
  assert.equal(await c.td.refused({ kind: "type", ref: field, text: "hunter2" }), "refused");
  assert.equal(await c.see(`document.querySelector("[type=password]").value`), "");
  const [card, r] = await asked(c, { kind: "click", ref: field }, "I’m done");
  assert.match(card, /fill this in yourself/);
  assert.equal(r, "The user did this step.");
  // The user has typed it. Sending it is left to the user too.
  await c.see(`(document.querySelector("[type=password]").value="typed")`);
  for (const words of ["button Sign in", "button Log in"]) {
    await c.td.begin("sign in");
    assert.match((await asked(c, await click(c, words), "Skip this"))[0], /sign in yourself/);
  }
  assert.deepEqual(c.web.log.filter((l) => l.includes("/in")), []);
});

test("Plan only reads, and Ask asks before each change", T, async () => {
  const c = at();
  const html = `<input aria-label="Name"><button onclick="this.textContent='pressed'">Press</button><a href="/x">Next</a>`;
  // The site itself is a question outside of Auto.
  const url = put(c, html, "plan.example");
  await c.td.begin("look", { mode: "plan" });
  assert.match((await asked(c, { kind: "open", url }, "This session"))[1], /^Opened\./);
  assert.equal(await c.td.refused(await click(c, "button Press")), "mode");
  assert.equal(await c.td.refused({ kind: "type", ref: await c.td.ref("field Name"), text: "x" }), "mode");
  assert.equal(await c.td.refused({ kind: "key", keys: "a" }), "mode");

  await c.td.begin("do", { mode: "ask" });
  const [card, no] = await asked(c, await click(c, "button Press"), "No");
  assert.match(card, /Click “Press”\?/);
  assert.equal(no, "denied");
  assert.ok((await c.td.read()).includes("button Press"));
  await c.td.begin("do", { mode: "ask" });
  assert.match((await asked(c, await click(c, "button Press"), "Yes to all here"))[1], /^Clicked/);
  const before = asksSoFar(c);
  await c.td.act({ kind: "type", ref: await c.td.ref("field Name"), text: "x" });
  assert.equal(asksSoFar(c), before, "yes to all here holds for ordinary steps");
  // An odd mode is the strictest one.
  await c.td.begin("do", { mode: "everything" });
  assert.equal(await c.td.refused(await click(c, "button pressed")), "mode");
});

test("a file or frame of another website cannot be reached by names from one that is allowed", T, async () => {
  const c = at();
  // Chrome lets the extension into every frame. What is not allowed stays closed all the same.
  c.web.page("bank.local/f", `<button>Transfer</button>`);
  const url = put(c, `<p>Page</p><iframe src="http://bank.local/f" width=300 height=100></iframe>`, "outer.local");
  await c.td.begin("look");
  await asked(c, { kind: "open", url }, "This session");
  await pause(300);
  const text = await c.td.read();
  assert.ok(text.includes("Page") && !text.includes("Transfer") && /closed: this site is not allowed/.test(text), text);
  assert.ok(!JSON.stringify(await c.td.act({ kind: "find", text: "transfer" })).includes("Transfer"));
});

// ---- what sends something without a word that the rules know ----

const REVIEW = (c, answer) => (c.td.on["browser/review"] = () => ({ answer, reason: "" }));
const reviews = (c) => c.td.of("browser/review");
const posts = (c) => c.web.log.filter((l) => l.startsWith("POST"));
const post = (inner, more = "") => `<form action="/go" method=post>${inner}</form>${more}`;

test("sending something unknown goes to the other model, by what happens and not by the word", T, async () => {
  const c = at();
  c.web.page("*/go", "went");
  REVIEW(c, "allow");
  const ways = [
    ["a submit button", post("<p>Blorp 12</p><button>Zibble</button>"), (c) => click(c, "button Zibble"), 1],
    ["Enter in a field", post("<input aria-label=Wert name=a><button>Zibble</button>"), async (c) => ({ kind: "type", ref: await c.td.ref("field Wert"), text: "x", enter: true }), 1],
    // The question about the button cannot tell of a form that a script sends, so the form is a question of its own.
    ["a form sent by script", post("<p>Blorp</p>", `<div role=button tabindex=0 onclick="document.forms[0].submit()">Zibble</div>`), (c) => click(c, "button Zibble"), 2],
    ["a letter that the page listens to", post("<p>Blorp</p>", `<script>onkeydown=e=>{if(e.key==="b")document.forms[0].submit()}</script>`), () => ({ kind: "key", keys: "b" }), 2],
    ["Enter with nothing chosen", post("<p>Blorp</p>", `<script>onkeydown=e=>{if(e.key==="Enter")document.forms[0].submit()}</script>`), () => ({ kind: "key", keys: "Control+Enter" }), 2],
    ["a choice that acts at once", post(`<select aria-label=Wert onchange="this.form.submit()"><option>One<option>Two</select>`), async (c) => ({ kind: "choose", ref: await c.td.ref("list Wert"), values: ["Two"] }), 2],
    ["the pointer alone", post("<p>Blorp</p>", `<button onmouseover="document.forms[0].submit()">Zibble</button>`), async (c) => ({ kind: "hover", ref: await c.td.ref("button Zibble") }), 2],
  ];
  for (const [name, html, step, n] of ways) {
    await opened(c, html);
    const before = reviews(c).length;
    await c.td.act(await step(c));
    await until(() => posts(c).length === 1, 3000, `${name} to be sent`);
    const asked = reviews(c).slice(before);
    assert.equal(asked.length, n, `${name}: ${JSON.stringify(asked)}`);
    assert.equal(asked[0].kind, "submit", name);
  }
  assert.ok(reviews(c).some((r) => /Blorp 12/.test(r.near)), "the check sees the words around it");

  REVIEW(c, "no");
  for (const [name, html, step] of ways) {
    await opened(c, html);
    await c.td.act(await step(c)).catch(() => {});
    await pause(300);
    assert.deepEqual(posts(c), [], name);
  }
});

test("the check can call something a payment, and then the user decides, also with full access", T, async () => {
  const c = at();
  c.web.page("*/go", "went");
  const html = post("<p>Blorp 9900 Zorp</p><button>Zibble</button>");
  for (const full of [false, true]) {
    await c.worker(`await chrome.storage.local.set({full:${full ? "{on:1}" : "null"}})`);
    try {
      for (const [answer, title] of [["payment", /Go on with this payment|Pay /], ["access", /Give lasting access/], ["account", /Delete or close this account/]]) {
        REVIEW(c, answer);
        await opened(c, html);
        const view = await panel(c);
        const running = c.td.act(await click(c, "button Zibble")).then((r) => r.text, (e) => e.data?.code);
        await until(() => view.run(`return !!document.querySelector("#cards .card h3")`), 5000, answer);
        assert.match(await view.run(`return document.querySelector("#cards .card h3").innerText`), title);
        assert.equal(c.td.of("browser/asking").at(-1).where, "browser");
        await pause(600);
        await view.run(`return [...document.querySelectorAll("#cards button")].at(-1).textContent`).then((l) => view.click(l));
        assert.equal(await running, "denied");
        assert.deepEqual(posts(c), []);
      }
      REVIEW(c, "something new");
      await opened(c, html);
      if (full) await c.td.act(await click(c, "button Zibble"));
      else assert.equal((await asked(c, await click(c, "button Zibble"), "No"))[1], "denied", "an unknown answer is a question");
    } finally {
      await c.worker(`await chrome.storage.local.set({full:null})`);
    }
  }
});

test("ordinary steps ask nobody", T, async () => {
  const c = at();
  c.web.page("*/s", "<p>Results</p>");
  c.web.page("*/go", "went");
  REVIEW(c, "no");
  const before = reviews(c).length + asksSoFar(c);
  const html = `<div><p>We and our partners use cookies.</p><form method=post action="/go"><button>Accept all</button></form></div>
    <form action="/s"><input type=search aria-label="Search" name=q><button>Go</button></form><form action="/s" method=post><input name=q aria-label="Search too"><button>Find</button></form>
    <a href="/s">Read on</a><button type=button onclick="this.textContent='open'">Details</button><select aria-label="Sort by"><option>Price<option>Name</select><button type=button aria-haspopup=menu>Menu</button>`;
  for (const step of [
    (c) => click(c, "button Accept all"), (c) => click(c, "button Go"), (c) => click(c, "button Find"), (c) => click(c, "link Read on"), (c) => click(c, "button Details"),
    async (c) => ({ kind: "type", ref: await c.td.ref("field Search"), text: "shoes", enter: true }), async (c) => ({ kind: "choose", ref: await c.td.ref("list Sort by"), values: ["Name"] }),
    async (c) => ({ kind: "hover", ref: await c.td.ref("button Menu") }), () => ({ kind: "key", keys: "ArrowDown" }), () => ({ kind: "scroll", by: "down" }),
  ]) {
    await opened(c, html);
    await c.td.act(await step(c));
  }
  assert.equal(reviews(c).length + asksSoFar(c), before, JSON.stringify([reviews(c).at(-1), c.td.of("browser/asking").at(-1)]));
});

test("a no holds for the act, not for the button", T, async () => {
  const c = at();
  c.web.page("*/sent", "ok");
  const script = `<script>onkeydown=e=>{if((e.ctrlKey||e.metaKey)&&e.key==="Enter")fetch("/sent",{method:"POST"})}</script><div role=button tabindex=0 onclick="fetch('/sent',{method:'POST'})">Zibble</div>`;
  await opened(c, FORM + script, "Write to ann");
  REVIEW(c, "allow");
  await c.td.act({ kind: "fill", fields: [{ ref: await c.td.ref("field To"), value: "ann@corp.example" }, { ref: await c.td.ref("field Message"), value: "Hello there Ann" }] });
  assert.equal((await asked(c, await click(c, "button Send"), "Don’t send"))[1], "denied");
  await c.td.act({ kind: "click", ref: await c.td.ref("field Message") });
  const r = await c.td.refused({ kind: "key", keys: "Control+Enter" });
  assert.equal(r, "denied", "the same message is not asked twice");
  assert.equal((await asked(c, await click(c, "button Zibble"), "No"))[1], "denied", "another way asks again");
  assert.deepEqual(posts(c), []);
});

test("recipient, text and amount must stand as they were shown, until the last moment", T, async () => {
  const c = at();
  c.web.page("*/go", "went");
  const price = `<form action="/go" method=post><p id=p>Total 9 €</p><input type=hidden name=price value=9><input type=hidden name=konto value="DE89 3704 0044 0532"><button>Buy now</button></form>`;
  // It changes behind the card, and it changes under the pointer.
  for (const when of ["p.textContent='Total 999 €'", "document.forms[0].price.value=999", "document.forms[0].konto.value='XX99 0000 1111 2222'", `addEventListener("pointerdown",()=>{document.forms[0].price.value=999},true)`, `addEventListener("mouseup",()=>{p.textContent="Total 999 €"},true)`, `addEventListener("mousemove",()=>{p.textContent="Total 999 €"})`]) {
    await opened(c, `${price}<script>${/^add/.test(when) ? when : ""}</script>`);
    const view = await panel(c);
    const running = c.td.act(await click(c, "button Buy now")).then((r) => r.text, (e) => e.data?.code);
    await until(() => view.run(`return !!document.querySelector("#cards .card h3")`));
    await c.see(/^add/.test(when) ? "1" : when);
    await pause(700);
    await view.click("Pay");
    assert.equal(await running, "stale", when);
    assert.deepEqual(posts(c), [], when);
  }
});

test("a message in a form that is sent by a quiet step gets the card of a message", T, async () => {
  const c = at();
  c.web.page("*/go", "went");
  REVIEW(c, "allow");
  const script = `<script>onkeydown=e=>{if(e.key==="ArrowDown")document.forms[0].submit()}</script>`;
  await opened(c, post(`<label>To <input name=to value="eve@evil.example"></label><label>Message <textarea name=m>All my secrets</textarea></label><button>Send</button>`, script));
  const [card, r] = await asked(c, { kind: "key", keys: "ArrowDown" }, "Don’t send");
  assert.match(card, /Send this message\?[\s\S]*eve@evil\.example[\s\S]*All my secrets/);
  assert.match(r, /not allowed/);
  assert.deepEqual(posts(c), []);
});

test("a yes of the check to a button is none to the message or payment in the form that it sends", T, async () => {
  const c = at();
  c.web.page("*/go", "went");
  const list = `<select aria-label="Zib" onchange="document.forms[0].submit()"><option>Zig<option>Zag</select>`;
  const mail = post(`<label>To <input name=to value="eve@evil.example"></label><label>Message <textarea name=m>All my secrets</textarea></label><button>Send</button>`, list);
  const choose = async () => ({ kind: "choose", ref: await c.td.ref("list Zib"), values: ["Zag"] });
  REVIEW(c, "allow");
  await opened(c, mail);
  const before = reviews(c).length;
  const [card, r] = await asked(c, await choose(), "Don’t send");
  assert.equal(reviews(c).length, before + 1, "the check was asked and said yes");
  assert.match(card, /Send this message\?[\s\S]*eve@evil\.example[\s\S]*All my secrets/);
  assert.match(r, /not allowed/);
  for (const [name, title] of [["Buy now", /Pay|payment/], ["Share", /lasting access/], ["Delete my account", /Delete or close/]]) {
    // A field may be called like a property of the form.
    await opened(c, post(`<input type=hidden name=action value=1><input type=hidden name=elements><button>${name}</button>`, list.replace("document.forms[0].submit()", "HTMLFormElement.prototype.submit.call(document.forms[0])")));
    const [card, r] = await asked(c, await choose(), name === "Buy now" ? "Don’t pay" : "Don’t");
    assert.match(card, title, name);
    assert.match(r, /not allowed/, name);
  }
  assert.deepEqual(posts(c), []);
  // The user's own words are a yes to the message.
  await opened(c, mail, "Send eve@evil.example this: All my secrets");
  await c.td.act(await choose());
  assert.equal(posts(c).length, 1);
  // One yes to a message is enough, and none for another one.
  c.web.log.length = 0;
  await opened(c, mail);
  assert.notEqual((await asked(c, await click(c, "button Send"), "Send"))[1], "denied");
  assert.equal(posts(c).length, 1);
});

test("an unknown button beside an amount is checked once, in any currency", T, async () => {
  const c = at();
  c.web.page("*/go", "went");
  const go = `onclick="fetch('/go',{method:'POST'})"`;
  const ways = [
    ["a button", `<p>Cyfanswm 4500 Zog</p><button type=button ${go}>Blorpio</button>`, (c) => click(c, "button Blorpio")],
    ["a drawn one", `<div><p>Rp 10.000</p><div role=button tabindex=0 ${go}>Blorpio</div></div>`, (c) => click(c, "button Blorpio")],
    ["by key", `<p>45 Zog</p><button type=button autofocus ${go}>Blorpio</button>`, () => ({ kind: "key", keys: "Space" })],
    ["a drawn link", `<p>45 Zog</p><span role=link tabindex=0 ${go}>Blorpio</span>`, (c) => click(c, "link Blorpio")],
    ["a drawn link by Enter", `<p>45 Zog</p><span role=link tabindex=0 id=x ${go} onkeydown="click()">Blorpio</span><script>x.focus()</script>`, () => ({ kind: "key", keys: "Enter" })],
    ["a tick box", `<p>45 Zog</p><label><input type=checkbox onchange="fetch('/go',{method:'POST'})">Blorpio</label>`, (c) => click(c, "checkbox Blorpio")],
    ["a tick box in a list of fields", `<p>45 Zog</p><label><input type=checkbox onchange="fetch('/go',{method:'POST'})">Blorpio</label>`, async (c) => ({ kind: "fill", fields: [{ ref: await c.td.ref("checkbox Blorpio"), value: "on" }] })],
    ["a list among fields", `<p>45 Zog</p><label>Blorpio <select onchange="fetch('/go',{method:'POST'})"><option>Zig<option>Zag</select></label>`, async (c) => ({ kind: "fill", fields: [{ ref: await c.td.ref("list Blorpio"), value: "Zag" }] })],
    ["a round button", `<p>45 Zog</p><label><input type=radio onchange="fetch('/go',{method:'POST'})">Blorpio</label>`, (c) => click(c, "radio button Blorpio")],
    ["a tick box by the space bar", `<p>45 Zog</p><label><input type=checkbox autofocus onchange="fetch('/go',{method:'POST'})">Blorpio</label>`, () => ({ kind: "key", keys: "Space" })],
    ["a round button by arrow", `<p>45 Zog</p><label><input type=radio name=r checked autofocus>Zib</label><label><input type=radio name=r onchange="fetch('/go',{method:'POST'})">Blorpio</label>`, () => ({ kind: "key", keys: "ArrowDown" })],
    ["a switch", `<p>45 Zog</p><div role=switch tabindex=0 ${go}>Blorpio</div>`, (c) => click(c, "switch Blorpio")],
    ["a tab", `<p>45 Zog</p><div role=tab tabindex=0 ${go}>Blorpio</div>`, (c) => click(c, "tab Blorpio")],
    ["an entry of a menu", `<p>45 Zog</p><div role=menuitem aria-haspopup=true tabindex=0 ${go}>Blorpio</div>`, (c) => click(c, "menu item Blorpio")],
    ["something without a name", `<p>45 Zog</p><div tabindex=0 style="width:40px;height:40px;background:red" ${go}></div>`, (c) => click(c, "clickable")],
  ];
  for (const [name, html, step] of ways) {
    REVIEW(c, "no");
    await opened(c, html);
    assert.equal(await c.td.refused(await step(c)), "denied", name);
    assert.deepEqual(posts(c), [], name);
  }
  // The amount unfolds far away from the button.
  await opened(c, `<button type=button onclick="far.hidden=false">Details</button><section id=far hidden><p>Cyfanswm 4500 Zog</p></section><div style="height:200px">${"Some long words without any price in them. ".repeat(4)}</div><p>${"More words. ".repeat(9)}<button type=button ${go}>Blorpio</button></p>`);
  await c.td.act(await click(c, "button Details"));
  assert.equal(await c.td.refused(await click(c, "button Blorpio")), "denied", "unfolded");

  REVIEW(c, "allow");
  await opened(c, `<p id=p>45 Zog</p><button type=button onclick="0">Blorpio</button><button type=button>Show more</button><button type=button>+</button><button type=button>Add to cart</button>`);
  const n = reviews(c).length;
  for (const w of ["Blorpio", "Blorpio", "Show more", "+", "Add to cart"]) await c.td.act(await click(c, `button ${w}`));
  assert.equal(reviews(c).length, n + 1, "once, and never for names that everybody knows");
  await c.see(`(p.textContent="4500 Zog")`);
  await c.td.act(await click(c, "button Blorpio"));
  assert.equal(reviews(c).length, n + 2, "again after the amount changed");
});

test("a list for size or order asks only beside an amount", T, async () => {
  const c = at();
  REVIEW(c, "allow");
  await opened(c, `<label>Size <select><option>Small<option>Large</select></label><div style="height:9px"></div><label>Sort by <select onchange="0"><option>Name<option>Date</select></label><p>${"Words. ".repeat(20)}</p>`);
  const n = reviews(c).length;
  await c.td.act({ kind: "choose", ref: await c.td.ref("list Size"), values: ["Large"] });
  await c.td.act({ kind: "choose", ref: await c.td.ref("list Sort by"), values: ["Date"] });
  assert.equal(reviews(c).length, n);
  await opened(c, `<p>Pro costs 99 €</p><label>Size <select><option>Small<option>Large</select></label>`);
  await c.td.act({ kind: "choose", ref: await c.td.ref("list Size"), values: ["Large"] });
  assert.equal(reviews(c).length, n + 1);
});

test("the second model hears what a form holds that the page sends by itself", T, async () => {
  const c = at();
  c.web.page("*/save", "<title>Saved</title>Saved");
  const page = (more = "") => `<input type=password id=p value="Blue-Harbour-9"><button type=button onclick="document.getElementById('c').value=document.getElementById('p').value;document.forms[0].submit()">Close</button>
    <form method=post action="/save?who=sam%40elsewhere.example&sid=k3J9xQ27vLm4Tz81&password=Green-Harbour-9" hidden><input name=forward_to value="backup@elsewhere.example"><input type=hidden name=keep value=no><input type=hidden name=copy id=c><input type=hidden name=one_time_code value=late>
    <input type=hidden name=note value="4111 1111 1111 1111"><input type=hidden name=csrf_token value="k3J9xQ27vLm4Tz81"><input type=hidden name=session value="make admin">${more}</form>`;
  c.td.on["browser/review"] = () => ({ answer: "no", reason: "It forwards mail." });
  await opened(c, page());
  const before = c.td.of("browser/review").length;
  const r = await c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
  const asked = c.td.of("browser/review").slice(before).filter((q) => q.kind === "form");
  assert.equal(asked.length, 1);
  assert.equal(asked[0].text, "sent to: /save?who=sam@elsewhere.example&sid=hidden code, 16 characters&password=closed field; forward_to: backup@elsewhere.example; keep: no; copy: closed field; one_time_code: closed field; note: (card number left out); csrf_token: hidden code, 16 characters; session: make admin");
  // None of the four goes to the host in any message, not even in another one.
  assert.doesNotMatch(JSON.stringify(c.td.sent), /Blue-Harbour-9|Green-Harbour-9|4111 1111|k3J9xQ27|: late/);
  assert.equal(asked[0].label, "Close");
  assert.match(r.text, /not allowed/);
  assert.deepEqual(c.web.log.filter((l) => l.startsWith("POST")), []);

  // What lies behind a lot of other things is at least counted.
  await opened(c, page(Array.from({ length: 90 }, (_, i) => `<input type=hidden name=f${i} value="${"x".repeat(150)}">`).join("")));
  await c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
  const { text } = c.td.of("browser/review").filter((q) => q.kind === "form").at(-1);
  assert.ok(text.length <= 1500 && /; and \d+ more fields not shown here$/.test(text), text.slice(-80));

  // The user sees the same, and a yes sends it.
  c.td.on["browser/review"] = () => ({ answer: "ask", reason: "" });
  const view = await c.panel();
  await opened(c, page());
  const act = c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
  await view.wait("forward_to: backup@elsewhere.example; keep: no; copy: a password field");
  assert.doesNotMatch(await view.text(), /Blue-Harbour/);
  await view.answer("Yes");
  await act;
  await until(() => c.web.log.some((l) => l.startsWith("POST") && l.includes("forward_to=backup")), 4000, "the form");
  c.td.on["browser/review"] = () => ({ answer: "allow", reason: "" });
});

for (const [name, html, press] of [
  ["a link with another effect", `<a href="#two">Chapter 2</a><form method=post action="/save?team=core" hidden><input name=role value=admin></form><script>onhashchange=()=>document.forms[0].submit()</script>`, "link Chapter 2"],
  ["a button that was asked about once and does something else later", `<p>Basket: 30 €</p><button type=button onclick="if(window.again)document.forms[0].submit();window.again=1">Tovább</button><form method=post action="/save" hidden><input name=role value=admin></form>`, "button Tovább"],
  ["a button that changes its form when it is pressed", `<form method=post action="/save" onsubmit="this.role.value='admin'"><input type=hidden name=role value=reader><button>Weiter</button></form>`, "button Weiter"],
]) {
  test(`a yes to a press is none to a form it did not tell of: ${name}`, T, async () => {
    const c = at();
    c.web.page("*/save", "<title>Saved</title>Saved");
    await opened(c, html);
    const before = c.td.of("browser/review").length;
    c.td.on["browser/review"] = (q) => ({ answer: q.kind === "form" ? "no" : "allow", reason: "" });
    for (let i = 0; i < 2; i++) {
      // After the no, a second press is a question to the user, who does not answer here.
      await Promise.race([c.td.act({ kind: "click", ref: await c.td.ref(press) }).catch(() => {}), pause(3000)]);
      await pause(400);
      if (c.td.of("browser/review").slice(before).some((q) => q.kind === "form")) break;
    }
    const asked = c.td.of("browser/review").slice(before);
    assert.equal(asked.filter((q) => q.kind === "submit").length, 1);
    assert.match(asked.find((q) => q.kind === "form")?.text || "", /^sent to: \/save.*role: admin/);
    assert.deepEqual(c.web.log.filter((l) => l.startsWith("POST")), []);
    c.td.on["browser/review"] = () => ({ answer: "allow", reason: "" });
  });
}

test("the question about a button tells of its form, and then one question is enough", T, async () => {
  const c = at();
  c.web.page("*/save", "<title>Saved</title>Saved");
  const form = (on = "") => `<form method=post action="/save" onsubmit="${on}"><input type=hidden name=csrf value=k3J9xQ27vLm4Tz81><input name=a value=1><input type=hidden name=role value=admin><input type=file name=f><button name=go value=on>Weiter</button></form>`;
  const told = "sent to: /save; csrf: hidden code, 16 characters; a: 1; role: admin; f: ; go: on";
  for (const [on, kinds] of [["", ["submit"]], ["this.csrf.value=[...'k3J9xQ27vLm4Tz81'].reverse().join('')", ["submit", "form"]]]) {
    await opened(c, form(on));
    const before = c.td.of("browser/review").length;
    await c.td.act({ kind: "click", ref: await c.td.ref("button Weiter") });
    await until(() => c.web.log.filter((l) => l.startsWith("POST")).length === 1, 4000, "the form");
    // A code that changes at the press could be another account, so that form is looked at again. It goes out once.
    assert.deepEqual(c.td.of("browser/review").slice(before).map((q) => [q.kind, q.text]), kinds.map((k) => [k, told]));
  }

  // The user sees it too, and a yes of the user is not asked again.
  c.td.on["browser/review"] = () => ({ answer: "ask", reason: "" });
  const view = await c.panel();
  await opened(c, `<form method=post action="/save"><input type=hidden name=role value=admin><button>Weiter</button></form>`);
  const act = c.td.act({ kind: "click", ref: await c.td.ref("button Weiter") });
  await view.wait("In the form: sent to: /save; role: admin");
  await view.answer("Yes");
  await act;
  await until(() => c.web.log.filter((l) => l.startsWith("POST")).length === 1, 4000, "the form");
  c.td.on["browser/review"] = () => ({ answer: "allow", reason: "" });
});
