// The panel with a stand-in for Touchdown: first start, who may get pages, sending, and use by keyboard.
import { test, assert, start, pause, until } from "./harness.mjs";
const T = { timeout: 150_000 };
/** Each test has a Chrome of its own, because the first start happens once. */
const run = (name, options, f) =>
  test(name, T, async () => {
    const c = await start(options);
    try {
      await f(c, await c.panel(options.view));
      assert.deepEqual(c.errors, []);
    } finally {
      await c.stop();
    }
  });
const FIRST = { terminal: false, consent: null, askedAll: false };
const READY = { terminal: false };
const TF = { id: "tf/a", name: "Model A", provider: "TensorFactory", local: false, ask: true };
// As `touchdown chrome-host` describes them.
const OLLAMA = {
  here: { id: "ollama:qwen3:8b", name: "qwen3:8b", provider: "Ollama", local: true, ask: false },
  cloud: { id: "ollama:gpt-oss:120b-cloud", name: "gpt-oss:120b-cloud", provider: "Ollama", local: false, ask: false, runs: "cloud" },
};
const LOCAL = { id: "l/a", name: "Model L", provider: "This computer", local: true };
const never = () => new Promise(() => {});
const prompts = (c) => c.td.of("session/prompt");
const store = (c) => c.worker("return chrome.storage.local.get(null)");
const ready = (p) => until(() => p.run(`return document.getElementById("box")?.checkVisibility()`), 8000, "the box to write in");
const send = async (p, words) => (await p.type(words), p.key("Enter", 13));

run("nothing happens before the user has agreed", { storage: FIRST }, async (c, p) => {
  await p.wait("Where it goes");
  const text = await p.text();
  for (const w of ["Before you start", "What it reads", "Passwords, card numbers", "from there to Example AI, which runs Model One."]) assert.ok(text.includes(w), w);
  assert.equal(await p.run(`return document.getElementById("box")?.checkVisibility()`), false);
  // Neither a message of the panel's line nor a terminal gets past it.
  assert.equal(await p.run(`const {ask}=await import(chrome.runtime.getURL("panel/panel.js"));return ask("start",{text:"x"}).then(()=>"done",(e)=>e.code)`), "no_consent");
  await c.worker(`await chrome.storage.local.set({terminal:true})`);
  await pause(200);
  await assert.rejects(c.td.begin("x"), (e) => e.data.code === "no_consent");
  await p.run(`for (const b of document.querySelectorAll("button")) if (b.textContent.startsWith("Agree")) b.click()`);
  await pause(200);
  assert.equal((await store(c)).consent, null, "a script cannot agree");
  await p.answer("Agree and go on");
  await p.wait("What should we do?");
  assert.deepEqual((await store(c)).consent, { agreed: 1 });
  assert.equal(c.td.of("profile/set").at(-1).consent, true);
});

run("the first start of Auto asks once for all websites, and a no means site by site", { sites: [], storage: { ...READY, askedAll: false }, host: { on: { "session/prompt": never } } }, async (c, p) => {
  await ready(p);
  await send(p, "Look at something");
  await p.wait("Which websites may it use?");
  assert.equal(prompts(c).length, 0);
  await p.answer("Ask me site by site");
  await until(() => prompts(c).length === 1);
  assert.equal((await store(c)).askedAll, true);
  await c.worker(`await chrome.storage.local.set({terminal:true})`);
  await until(() => c.td.of("profile/set").at(-1)?.terminal);
  await c.td.begin("x");
  c.td.act({ kind: "open", url: "http://new.example/" }).catch(() => {});
  await until(() => c.td.of("browser/asking").some((q) => q.kind === "site" && q.origin === "http://new.example"));
});

run("a provider that keeps pages gets them only after its own yes", { storage: READY, host: { info: { model: TF } } }, async (c, p) => {
  // The screen of the first start is left without a yes. The card comes before the first task all the same.
  await p.wait("Use TensorFactory for this?");
  await p.answer("Choose another model");
  await p.key("Escape", 27);
  await ready(p);
  await send(p, "Look at something");
  await p.wait("Use TensorFactory for this?");
  assert.match(await p.text(), /It keeps chats for 30 days\. Some of its models are run by other companies, which may keep what they receive or train on it\. Don’t use it for private pages such as email\./);
  assert.equal(await p.run(`return document.querySelector(".card a").href`), "https://tensorfactory.ai/privacy");
  assert.equal(c.td.of("session/new").length + prompts(c).length, 0, "nothing was sent before");
  // The worker holds the rule too, and not only this card.
  const m = JSON.stringify(TF);
  assert.equal(await p.run(`const {ask}=await import(chrome.runtime.getURL("panel/panel.js"));return ask("start",{text:"x",modelInfo:${m},model:"tf/a"}).then(()=>"done",(e)=>e.code)`), "provider");
  await c.worker(`await chrome.storage.local.set({terminal:true})`);
  await until(() => c.td.of("profile/set").at(-1)?.terminal);
  await assert.rejects(c.td.begin("x"), (e) => e.data.code === "provider");
  await p.answer("Use TensorFactory");
  await until(() => prompts(c).length === 1);
  assert.deepEqual(c.td.of("profile/set").at(-1).providers, ["TensorFactory"]);
  await c.td.begin("x");
  // Taking it back holds from the next step on.
  await p.click("#settings-button");
  await p.wait("Who may get your pages");
  await pause(300);
  await p.click(`[aria-labelledby="set-tensorfactory"]`);
  await until(() => c.td.of("profile/set").at(-1).providers.length === 0);
  assert.equal(await c.td.refused({ kind: "tabs" }), "provider");
});

run("another model instead, and the line under its name says where it runs", { storage: READY, host: { info: { model: TF }, on: { "session/prompt": never } } }, async (c, p) => {
  c.td.models = [TF, LOCAL];
  // The screen of the first start is left without a yes. The card comes before the first task all the same.
  await p.wait("Use TensorFactory for this?");
  await p.answer("Choose another model");
  await p.key("Escape", 27);
  await ready(p);
  await send(p, "Look at something");
  await p.wait("Use TensorFactory for this?");
  await p.answer("Choose another model");
  await p.wait("Model L");
  await p.click("Model L");
  await until(() => prompts(c).length === 1);
  assert.equal(c.td.of("session/new")[0].model, "l/a");
  assert.equal((await store(c)).providers?.TensorFactory, undefined);
});

run("with several providers nothing is chosen for the user", { storage: FIRST, host: { info: { model: null } } }, async (c, p) => {
  await p.wait("and from there to the model you choose.");
  await p.answer("Agree and go on");
  await p.wait("Choose a model");
  await send(p, "Look at something");
  await p.wait("Choose the model that does the work.");
  assert.equal(prompts(c).length, 0);
});

const OTHER_CHECK = { id: "r2", name: "Checker", provider: "Other AI", local: false };
const PART = "part of the page goes to Other AI, which runs Checker.";
run("pages are not said to stay here if the second model runs elsewhere, also at 320 points", { storage: FIRST, view: { width: 320, height: 600 }, host: { info: { model: LOCAL, reviewer: OTHER_CHECK } } }, async (c, p) => {
  const fits = () => p.run(`return document.documentElement.scrollWidth <= innerWidth && ![...document.querySelectorAll("body *")].some((e) => e.checkVisibility() && e.getBoundingClientRect().right > innerWidth + 1)`);
  await p.wait(PART);
  assert.ok(!(await p.text()).includes("stay on this computer"));
  // Before the yes another second model comes in from outside, and the sentence follows.
  const second = (reviewer) => c.td.notice("host/changed", { signed_in: true, model: LOCAL, reviewer });
  second(LOCAL);
  await p.wait("Model L runs here too, so pages stay on this computer.");
  second(OTHER_CHECK);
  await p.wait(PART);
  assert.ok(await fits(), "the first screen");
  await p.answer("Agree and go on");
  await ready(p);
  assert.ok(!(await p.text()).includes("part of the page"), "told once");
  // Another company behind the second model is told of, and after OK no more.
  second({ ...OTHER_CHECK, provider: "Third AI" });
  await p.wait("Pages go to a model on this computer. Before risky steps, part of the page goes to Third AI, which runs Checker.");
  assert.ok(await fits(), "the line above the box");
  await p.answer("OK");
  await until(async () => !(await p.text()).includes("Third AI"), 4000, "the line goes");
  assert.equal((await store(c)).told, "This computer + Third AI");
});

run("a model on Ollama's servers is named as that, in the line and in the lists, also at 320 points", { storage: FIRST, view: { width: 320, height: 600 }, host: { info: { model: OLLAMA.here, reviewer: OLLAMA.here } } }, async (c, p) => {
  const fits = () => p.run(`return document.documentElement.scrollWidth <= innerWidth && ![...document.querySelectorAll("body *")].some((e) => e.checkVisibility() && e.getBoundingClientRect().right > innerWidth + 1)`);
  const now = (model, reviewer) => c.td.notice("host/changed", { signed_in: true, model, reviewer });
  await p.wait("qwen3:8b runs here too, so pages stay on this computer.");
  now(OLLAMA.cloud, OLLAMA.here);
  await p.wait("and from there to Ollama’s servers, which run gpt-oss:120b-cloud.");
  now(OLLAMA.here, OLLAMA.cloud);
  await p.wait("part of the page goes to Ollama’s servers, which run gpt-oss:120b-cloud.");
  assert.ok(!(await p.text()).includes("stay on this computer"));
  assert.ok(await fits(), "the first screen");
  now(OLLAMA.here, OLLAMA.here);
  await p.wait("so pages stay on this computer.");
  await p.answer("Agree and go on");
  await ready(p);
  // Agreed to with everything here. The change is told, for the first model and for the one that checks.
  now(OLLAMA.cloud, OLLAMA.here);
  await p.wait("Pages go to Ollama’s servers.");
  assert.equal(await p.run(`return document.getElementById("model-button").getAttribute("aria-label")`), "Model: gpt-oss:120b-cloud, Ollama’s servers");
  assert.ok(await fits(), "the line above the box");
  now(OLLAMA.here, OLLAMA.cloud);
  await p.wait("Pages go to a model on this computer. Before risky steps, part of the page goes to Ollama’s servers, which run gpt-oss:120b-cloud.");
  now({ ...OLLAMA.here, local: false, runs: "unknown" }, OLLAMA.here);
  await p.wait("Touchdown cannot tell whether qwen3:8b runs here or on other servers.");
  assert.ok(!(await p.text()).includes("stay on this computer"));
  c.td.models = [OLLAMA.here, OLLAMA.cloud];
  await p.click("#model-button");
  await p.wait("Ollama’s servers");
  await p.key("Escape", 27);
  now(OLLAMA.here, OLLAMA.cloud);
  await p.click("#settings-button");
  await p.click("Advanced");
  await p.wait("gpt-oss:120b-cloud, Ollama’s servers");
  await p.click("Change who checks risky steps");
  await p.wait("Pick a model that says no.");
  assert.match(await p.text(), /qwen3:8b\s+on this computer\s+gpt-oss:120b-cloud\s+Ollama’s servers/);
});

run("a missing sign-in at Ollama comes with its command, and nothing about a key", { storage: READY, view: { width: 320, height: 600 }, host: { info: { model: OLLAMA.cloud, reviewer: OLLAMA.here }, on: { "session/prompt": never } } }, async (c, p) => {
  await ready(p);
  await send(p, "Look");
  await until(() => prompts(c).length === 1);
  c.td.fail("Ollama runs gpt-oss:120b-cloud on its own servers and needs you to sign in. Run `ollama signin` in a terminal, then try again.", "ollama_signin");
  await p.wait("Ollama refused the request");
  await p.wait("Run ollama signin in a terminal");
  assert.equal(await p.run(`return document.querySelector(".card code").textContent`), "ollama signin");
  assert.ok(!/key/i.test(await p.run(`return document.querySelector(".card").textContent`)));
  assert.ok(await p.run(`return document.documentElement.scrollWidth <= innerWidth`));
  await p.answer("Go on");
  await until(() => prompts(c).length === 2, 4000, "it goes on after the sign-in");
});

run("the chosen model is remembered", { storage: { ...READY, model: "m2" } }, async (c, p) => {
  await until(() => p.run(`return document.getElementById("model-button").textContent.includes("Model Two")`), 4000);
  await send(p, "Look");
  await until(() => prompts(c).length === 1);
  assert.equal(c.td.of("session/new")[0].model, "m2");
});

run("full access needs a card of its own and shows itself all the time", { storage: READY }, async (c, p) => {
  await ready(p);
  await p.click("#settings-button");
  await p.run(`document.querySelector("[aria-labelledby=set-full-access]").click()`);
  await pause(100);
  assert.ok(!(await p.text()).includes("Turn on full access?"), "not by a script");
  await p.click("[aria-labelledby=set-full-access]");
  await p.wait("Turn on full access?");
  assert.match(await p.text(), /can trick it into reading, sending, changing or deleting things in every account you are signed in to/);
  assert.equal((await store(c)).full ?? null, null, "the switch alone does nothing");
  assert.equal(await p.run(`return document.activeElement.textContent`), "Leave it off");
  await p.answer("Leave it off");
  assert.equal((await store(c)).full ?? null, null);
  await p.click("[aria-labelledby=set-full-access]");
  await p.wait("Turn on full access?");
  await p.answer("Turn on full access");
  await p.wait("Full access is on");
  assert.equal(await c.worker("return chrome.action.getBadgeText({})"), "•");
  await p.click("#back-button");
  await p.wait("Full access is on");
  await p.click("Turn off");
  await until(async () => (await store(c)).full === null);
  assert.equal(await c.worker("return chrome.action.getBadgeText({})"), "");
});

run("words of models and pages stay words", { storage: READY, host: { on: { "session/prompt": never } } }, async (c, p) => {
  await ready(p);
  await send(p, "<img src=x onerror=window.hit=1>");
  await until(() => prompts(c).length === 1);
  const s = prompts(c)[0].session;
  const bad = `<img src=x onerror="window.hit=1"> **<b>bold</b>** [here](javascript:window.hit=1) [bank.example](https://evil.example/x) \`<i>\``;
  for (const u of [{ kind: "text", text: bad }, { kind: "text_end" }, { kind: "step", step: 1, title: bad }, { kind: "step_end", step: 1, title: bad, ok: false, summary: bad }, { kind: "notice", text: bad }, { kind: "picture", step: 1, type: "image/svg+xml", data: "PHN2Zz4=" }]) c.td.update(s, u);
  c.td.request("session/ask", { session: s, title: bad, detail: bad, reason: bad }).catch(() => {});
  await p.wait("evil.example");
  assert.equal(await p.run(`return document.querySelectorAll("#talk img:not([src='logo.png']), #talk b, #talk i:not(.x)").length + (window.hit||0)`), 0);
  assert.deepEqual(await p.run(`return [...document.querySelectorAll("#items a")].map(a=>a.href+"|"+a.nextSibling?.textContent.trim())`), ["https://evil.example/x|(evil.example)"], "a link shows where it leads");
});

run("a request right after New conversation begins a new one, and words that cannot be sent stay in the box", { storage: READY, host: { on: { "session/prompt": never } } }, async (c, p) => {
  await ready(p);
  await send(p, "The first task");
  await until(() => prompts(c).length === 1);
  await p.wait("Thinking");
  // Both in one moment, so the panel still shows the working conversation when the words are sent.
  await p.run(`addEventListener("keydown",()=>document.getElementById("new-button").click(),{capture:true,once:true})`);
  await send(p, "The second task");
  await until(() => prompts(c).length === 2, 4000, "the second conversation").catch(async () => assert.fail(await p.text()));
  const [one, two] = prompts(c);
  assert.equal(two.text, "The second task");
  assert.notEqual(two.session, one.session);
  assert.equal(c.td.of("session/steer").length, 0);
  await p.wait("Thinking");
  c.td.on["session/steer"] = () => { throw new Error("Touchdown could not add this."); };
  await send(p, "And one more thing");
  await p.wait("Touchdown could not add this.");
  assert.equal(await p.run(`return document.getElementById("text").value`), "And one more thing");
});

run("sending, adding, stopping and going on by keyboard", { storage: READY, host: { on: { "session/prompt": never } } }, async (c, p) => {
  await ready(p);
  await p.type("First line");
  await p.key("Enter", 13, 8);
  assert.equal(prompts(c).length, 0, "Shift and Enter is a new line");
  await p.key("Enter", 13);
  await until(() => prompts(c).length === 1);
  await p.wait("Thinking");
  await send(p, "And this too");
  await until(() => c.td.of("session/steer").length === 1);
  // From the field, Tab goes through every button, and each one shows where it is.
  await p.run(`document.getElementById("text").focus()`);
  const seen = [];
  for (let i = 0; i < 14; i++) {
    await p.key("Tab", 9);
    const [name, line] = await p.run(`const e=document.activeElement;return e===document.body?["BODY",""]:[e.getAttribute("aria-label")||e.textContent.trim()||e.tagName,e.id==="text"?(getComputedStyle(document.getElementById("box")).borderColor===getComputedStyle(document.querySelector(".chip,.bar,.me")||e).borderColor?"none":"solid"):getComputedStyle(e).outlineStyle]`);
    if (name === "BODY") continue;
    seen.push(name);
    assert.equal(line, "solid", `the focus can be seen on ${name}`);
  }
  for (const w of ["Add", "Mode: Auto", "Stop", "New conversation", "Settings"]) assert.ok(seen.includes(w), `${w} in ${seen}`);
  await p.run(`document.getElementById("mode-button").focus()`);
  await p.key("Enter", 13);
  await until(() => p.run(`return document.getElementById("menu").matches(":popover-open")`));
  await p.key("ArrowUp", 38);
  assert.match(await p.run(`return document.activeElement.textContent`), /^Ask/);
  await p.key("Escape", 27);
  assert.equal(await p.run(`return document.activeElement.id`), "mode-button");
  await p.run(`document.getElementById("stop-button").focus()`);
  await p.key("Enter", 13);
  await p.wait("Stopped. What was already sent cannot be taken back.");
  assert.equal(c.td.of("session/cancel").length, 1);
});

run("a question of the system that holds Touchdown up is shown until it is over", { storage: READY }, async (c, p) => {
  await ready(p);
  c.td.notice("host/waits", { text: "macOS asks whether Chrome may open files in this folder." });
  await p.wait("macOS asks whether");
  c.td.notice("host/waits", { text: null });
  await until(async () => !(await p.text()).includes("macOS asks"));
});

run("without Touchdown the panel says what to do", { storage: READY, hostIsThere: false }, async (c, p) => {
  await p.wait("Connect Touchdown");
  assert.match(await p.text(), /touchdown chrome\n/);
});
run("an older Touchdown is told to the user", { storage: READY, host: { info: { protocol: 0 } } }, async (c, p) => {
  await p.wait("Update Touchdown");
});
run("no provider yet", { storage: READY, host: { info: { signed_in: false, model: null } } }, async (c, p) => {
  await p.wait("Choose your model provider");
});

/** Contrast of all visible texts, as WCAG counts it. */
const CONTRAST = `
  const rgb = (s) => s.match(/[\\d.]+/g).map(Number);
  const lum = ([r, g, b]) => [r, g, b].map((v) => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
  const back = (e) => { for (; e; e = e.parentElement) { const c = rgb(getComputedStyle(e).backgroundColor); if (c.length < 4 || c[3] > 0) return c; } return [255, 255, 255]; };
  const bad = [];
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = walk.nextNode());) {
    const e = n.parentElement;
    if (!n.data.trim() || !e.checkVisibility() || e.closest(":disabled")) continue;
    const [a, b] = [lum(rgb(getComputedStyle(e).color)), lum(back(e))].sort((x, y) => y - x);
    const c = (a + .05) / (b + .05);
    if (c < 4.5) bad.push(n.data.trim().slice(0, 30) + " " + c.toFixed(2));
  }
  return bad`;
for (const dark of [false, true]) {
  run(`readable and usable at 320 points, ${dark ? "dark" : "light"}`, { storage: READY, view: { width: 320, height: 600, dark }, host: { on: { "session/prompt": never } } }, async (c, p) => {
    await ready(p);
    const check = async (where) => {
      assert.deepEqual(await p.run(CONTRAST), [], where);
      assert.deepEqual(await p.run(`return [...document.querySelectorAll("body *")].filter(e=>e.checkVisibility()&&e.getBoundingClientRect().right>innerWidth+1&&!e.closest("pre, table")).map(e=>e.tagName+e.className)`), [], `${where}: nothing sticks out`);
      assert.deepEqual(await p.run(`return [...document.querySelectorAll("button, input, select, textarea, a")].filter(e=>e.checkVisibility()&&!(e.getAttribute("aria-label")||e.getAttribute("aria-labelledby")||e.labels?.length||e.textContent.trim())).map(e=>e.outerHTML)`), [], `${where}: everything has a name`);
    };
    await check("start");
    await send(p, "Send Dana the new prices, please, and keep it short.");
    await until(() => prompts(c).length === 1);
    const s = prompts(c)[0].session;
    c.td.update(s, { kind: "step", step: 1, title: "Read `a-very-long-name-of-a-file-that-does-not-break.csv`" });
    c.td.update(s, { kind: "step_end", step: 1, title: "Read `a-very-long-name-of-a-file-that-does-not-break.csv`", ok: false, summary: "It is not there." });
    c.td.request("session/ask", { session: s, title: "Run this command?", detail: "npm install left-pad", reason: "It uses the internet.", can_always: true }).catch(() => {});
    await p.wait("Run this command?");
    await check("question");
    await p.click("#mode-button");
    await check("menu");
    await p.key("Escape", 27);
    await p.click("#settings-button");
    await p.wait("Who may get your pages");
    await check("settings");
    await p.click("[aria-labelledby=set-full-access]");
    await p.wait("Turn on full access?");
    await check("full access");
  });
}

for (const width of [320, 400]) {
  run(`the line above the box keeps the button that shows the tab and the end of the website's name at ${width} points`, { storage: READY, view: { width, height: 640 }, host: { on: { "session/prompt": never } } }, async (c, p) => {
    await ready(p);
    // Where the button and the first and the last letters of the name stand.
    const look = (owner) => p.run(`
      const box = (e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; };
      const part = (node, a, b) => { const r = document.createRange(); r.setStart(node, a); r.setEnd(node, b); return box(r); };
      const chip = [...document.querySelectorAll(".chip:has(.site)")].at(-1);
      const line = chip.querySelector("span"), text = document.createTreeWalker(line, NodeFilter.SHOW_TEXT).nextNode(), n = text.data.length;
      return { row: box(document.getElementById("chips")), button: box(chip.querySelector("button")), line: box(line), first: part(text, 0, 1), owner: part(text, n - ${owner.length}, n), all: text.data, title: line.title }`);
    const shows = (where, at, host) => {
      const say = `${where}, ${host}: ${JSON.stringify(at)}`;
      assert.ok(at.button[1] <= at.row[1] + 1 && at.row[1] < width, say);
      assert.ok(at.owner[0] >= at.line[0] - 1 && at.owner[1] <= at.line[1] + 1 && at.owner[1] < at.button[0], `the owner is seen, ${say}`);
      assert.deepEqual([at.all, at.title], [host, host], "the whole name for a screen reader and the pointer");
      if (host === "shop.example") assert.ok(at.first[0] >= at.line[0] - 1, `a short name is whole, ${say}`);
    };
    const sly = "mail.google.com.secure-login.evil.example";
    c.web.page(`${sly}/`, "<p>Words</p>");
    // First the line of the tab in front, which the user can hand over.
    await c.worker(`const [t] = await chrome.tabs.query({ active: true }); await chrome.tabs.update(t.id, { url: "http://${sly}/" })`);
    await until(() => p.run(`return !!document.querySelector(".chip [aria-label='Do not hand over this tab: ${sly}']")`), 5000, "the line of the tab in front");
    shows("in front", await look("evil.example"), sly);
    await send(p, "Look at the shop.");
    await until(() => prompts(c).length === 1);
    Object.assign(c.td, { session: prompts(c)[0].session, task: 1 });
    await c.td.request("browser/begin", { session: c.td.session, task: 1, terminal: false, project: "", mode: "auto", model: null, request: ["Look at the shop."] });
    for (const [host, owner] of [["shop.example", "shop.example"], ["www.harbour-books.example", "books.example"], [sly, "evil.example"], ["mmmmmmmmmmmmmmmm-wwwwww.example", "www.example"]]) {
      c.web.page(`${host}/`, "<p>Words</p>");
      await c.td.act({ kind: "open", url: `http://${host}/` });
      await p.wait(host);
      await until(() => p.run(`return [...document.querySelectorAll(".chip .site")].some((e) => e.title === ${JSON.stringify(host)} && e.nextSibling.textContent === "Show tab")`), 4000, host);
      shows("in the background", await look(owner), host);
    }
  });
}

run("the panel opens beside the page, as in daily use", { storage: READY }, async (c) => {
  // A click on the symbol cannot be made by a script, so the function behind it is called with a click of the test.
  const { targetId } = await c.send("Target.createTarget", { url: `chrome-extension://${c.id}/panel/panel.html` });
  const s = await c.attach(targetId);
  await until(() => c.evaluate(s, "return !!globalThis.chrome?.sidePanel"), 5000);
  await c.evaluate(s, `const w=await chrome.windows.getCurrent();await chrome.sidePanel.open({windowId:w.id})`, true);
  await until(async () => (await c.worker(`return (await chrome.runtime.getContexts({contextTypes:["SIDE_PANEL"]})).length`)) === 1, 5000, "the side panel");
});

run("words in a table stay whole, the scrollbar stands beside everything, and a long name has two lines", { storage: { terminal: true }, view: { width: 320 }, host: { on: { "session/prompt": never } } }, async (c, p) => {
  await ready(p);
  await send(p, "Compare them");
  await until(() => prompts(c).length);
  const s = prompts(c)[0].session;
  c.td.update(s, { kind: "text", text: "| Memory | What the whole computer needs for it | Price per month |\n|---|---|---|\n| Plenty | A longer text that takes more than one line in a narrow panel | 45.00 |\n\nAnd more.\n\n".repeat(6) });
  await p.wait("And more.");
  // Each of these is one word, so it has one line.
  const broken = await p.run(`const r = document.createRange(); return [...document.querySelectorAll(".say th, .say td")].filter((x) => /^\\S+$/.test(x.innerText.trim())).filter((x) => (r.selectNodeContents(x), new Set([...r.getClientRects()].map((b) => Math.round(b.top))).size > 1)).map((x) => x.innerText)`);
  assert.deepEqual(broken, []);
  assert.ok(await p.run(`return document.documentElement.scrollWidth <= innerWidth`), "only the table moves sideways");
  const edge = (id) => p.run(`const m = document.getElementById("${id}"); return { beside: Math.round(innerWidth - m.getBoundingClientRect().right), left: Math.round(m.getBoundingClientRect().left), inside: [...m.querySelectorAll("*")].filter((x) => x.checkVisibility() && !x.closest("table") && x.getBoundingClientRect().right > innerWidth - 16).length }`);
  assert.deepEqual(await edge("talk"), { beside: 0, left: 0, inside: 0 });
  c.web.page("shop.example/", "Hello");
  await c.td.begin("Compare the prices", { session: "other", project: "prices-of-all-the-coffee-shops-in-the-town" });
  await p.wait("coffee-shops");
  await p.click("#settings-button");
  await p.wait("Who may get your pages");
  assert.deepEqual(await edge("other"), { beside: 0, left: 0, inside: 0 });
  const bar = await p.run(`const x = [...document.querySelectorAll(".bar .show span")].find((b) => b.innerText.includes("coffee")); return { high: x.clientHeight, all: x.scrollHeight, line: parseFloat(getComputedStyle(x).lineHeight), text: x.innerText }`);
  assert.ok(bar.high > bar.line * 1.5 && bar.high < bar.line * 2.5, JSON.stringify(bar));
});

for (const dark of [false, true]) run(`the line in the box of a terminal's task is shown in full in a narrow panel, ${dark ? "dark" : "light"}`, { storage: { terminal: true }, view: { width: 320, dark } }, async (c, p) => {
  await ready(p);
  const box = (p) => p.run(`const x = document.getElementById("text"); return { words: x.placeholder, closed: x.disabled, high: x.clientHeight, all: x.scrollHeight }`);
  const open = await box(p);
  await c.td.begin("Compare the prices", { session: "one", project: "shop" });
  // A panel that opens now shows the task of the terminal.
  const late = await c.panel({ width: 320, dark });
  await ready(late);
  await until(async () => (await box(late)).closed, 4000, "the closed box");
  const narrow = await box(late);
  assert.match(narrow.words, /in a terminal/);
  assert.ok(narrow.high >= narrow.all && narrow.high > open.high, JSON.stringify([open, narrow]));
  // Where the line fits, and where the user can write, the box is as high as ever.
  await c.send("Emulation.setDeviceMetricsOverride", { width: 400, height: 700, deviceScaleFactor: 2, mobile: false }, late.session);
  await pause(200);
  assert.equal((await box(late)).high, open.high);
});
