// The ways around a judgement: a download, a frame, a tab that nobody watches, a form that comes twice or at the wrong
// moment, keys that move, and fields that the page hides.
import fs from "node:fs";
import { test, assert, chrome, opened, put, pause, until } from "./harness.mjs";
const at = chrome({ permissions: ["downloads"] });
const T = { timeout: 120_000 };
let p = null;
const panel = async (c) => (p ||= await c.panel());
const reviews = (c, kind) => c.td.of("browser/review").filter((q) => !kind || q.kind === kind);
const posts = (c) => c.web.log.filter((l) => l.startsWith("POST"));
const REVIEW = (c, answer) => (c.td.on["browser/review"] = typeof answer === "function" ? answer : () => ({ answer, reason: "" }));
const click = async (c, words) => ({ kind: "click", ref: await c.td.ref(words) });
const shows = (view) => view.run(`return !!document.querySelector("#cards .card h3")`);
/** Runs a step that raises a question and answers it: [text of the card, result or error code]. */
async function asked(c, step, label) {
  const view = await panel(c);
  const running = c.td.act(step).then((r) => r.text, (e) => e.data?.code || e.message);
  await until(() => shows(view), 6000, "a question").catch(async (e) => { throw new Error(`${e.message}: ${await Promise.race([running, pause(100)])}`); });
  const card = await view.run(`return document.querySelector("#cards .card").innerText`);
  if (!label) return [card, running];
  await view.answer(label);
  const result = await running;
  await until(async () => !(await shows(view)), 3000, "no more card");
  return [card, result];
}
async function withFull(c, does) {
  await c.worker(`await chrome.storage.local.set({full:{on:1}})`);
  try { await does(); } finally { await c.worker(`await chrome.storage.local.set({full:null})`); }
}
const reset = (c) => REVIEW(c, "allow");

// ---- 1: downloads ----

test("a download step on a button that pays, sends, deletes or gives access is that, in every mode", T, async () => {
  const c = at();
  c.web.page("*/did", "ok");
  const button = (name) => `<p>Total: $42.50</p><button onclick="fetch('/did',{method:'POST',body:'x'})">${name}</button>`;
  const cases = [["Buy now", /Pay \$42\.50\?/, "Don’t pay"], ["Authorize app", /Give lasting access\?/, "Don’t"], ["Delete account", /Delete or close this account\?/, "Don’t"]];
  const all = async () => {
    for (const [name, title, no] of cases) {
      await opened(c, button(name));
      const [card, r] = await asked(c, { kind: "download", ref: await c.td.ref(`button ${name}`) }, no);
      assert.match(card, title);
      assert.ok(card.includes(name));
      assert.equal(r, "denied");
      assert.deepEqual(posts(c), []);
    }
  };
  reset(c);
  await all();
  await withFull(c, all);
  // A harmless one says its real name in the question, and with full access the second model still looks.
  await c.td.begin("x", { mode: "ask" });
  const url = put(c, `<button title="Order 3 pieces" onclick="fetch('/did',{method:'POST'})">Zibble</button>`);
  await c.td.begin("do it", { mode: "ask" });
  await asked(c, { kind: "open", url }, "This session");
  const [card, r] = await asked(c, { kind: "download", ref: await c.td.ref("button Zibble") }, "Don’t save");
  assert.match(card, /Save this file\?[\s\S]*Order 3 pieces \(the page calls it Zibble\)/);
  assert.equal(r, "denied");
  await withFull(c, async () => {
    REVIEW(c, "payment");
    await opened(c, button("Zibble"));
    assert.match((await asked(c, { kind: "download", ref: await c.td.ref("button Zibble") }, "Don’t pay"))[0], /Pay /);
  });
  assert.deepEqual(posts(c), []);
  reset(c);
});

test("while a file is saved, forms of the page are judged as always, and a form that brings a file works", T, async () => {
  const c = at();
  const file = (name, slow) => [200, { "content-type": "application/pdf", "content-disposition": `attachment; filename="${name}"` }, "content", slow];
  c.web.page("*/slow", file("slow.pdf", 2500));
  c.web.page("*/export", file("export.pdf"));
  c.web.page("*/go", "went");
  const form = `<form action="/go" method=post hidden target=f><input name=role value=admin></form><iframe name=f hidden></iframe>`;
  // The form goes at once, and another time in the middle of the file.
  for (const ms of [0, 1200]) {
    await opened(c, `<button onclick="location='/slow';setTimeout(()=>document.forms[0].submit(),${ms})">Zibble</button>${form}`, "save it", { host: "files.example" });
    REVIEW(c, (q) => ({ answer: q.kind === "form" ? "no" : "allow", reason: "" }));
    const before = reviews(c, "form").length;
    const r = await c.td.act({ kind: "download", ref: await c.td.ref("button Zibble") });
    assert.match(r.file, /^slow/);
    assert.equal(reviews(c, "form").length, before + 1, `after ${ms} ms`);
    assert.deepEqual(posts(c), []);
  }
  reset(c);
  await opened(c, `<form action="/export" method=post><input name=format value=pdf><button>Export</button></form>`, "save it", { host: "files.example" });
  assert.match((await c.td.act({ kind: "download", ref: await c.td.ref("button Export") })).file, /^export/);
  assert.equal(posts(c).length, 1);
  // What comes back is held again: a file that nobody asked for is stopped.
  const r = await c.td.act(await click(c, "button Export"));
  assert.match(r.text, /download started and was stopped/);
  assert.ok(fs.readdirSync(`${c.downloads}/Touchdown`).length >= 3);
});

// ---- 2: frames ----

test("a button counts by every address around it, and by where its form goes", T, async () => {
  const c = at();
  reset(c);
  c.web.page("*/paid", "ok");
  c.web.page("checkout.square.site/c/pay/x", "ok");
  const button = `<!doctype html><title>x</title><button onclick="fetch('/paid',{method:'POST'})">Continue</button>`;
  const frame = (url) => `<iframe width=500 height=200 src="${url}"></iframe>`;
  c.web.page("checkout.square.site/f", button);
  c.web.page("login.example/oauth/authorize", button);
  c.web.page("plain.example/f", button);
  c.web.page("checkout.square.site/around", `<!doctype html><title>x</title>${frame("http://plain.example/f")}`);
  const cases = [
    ["a payment page in a frame", frame("http://checkout.square.site/f"), /payment\?|Pay /, "Don’t pay", /comes from checkout\.square\.site/],
    ["a page for access in a frame", frame("http://login.example/oauth/authorize"), /Give lasting access/, "Don’t", /comes from login\.example/],
    ["a harmless frame in a payment page in a frame", frame("http://checkout.square.site/around"), /payment\?|Pay /, "Don’t pay", /comes from plain\.example/],
    ["a plain frame in a page with a total", `<p>Total 45.00 €</p><iframe width=500 height=200 src="http://plain.example/form"></iframe>`, /payment\?|Pay /, "Don’t pay", /comes from plain\.example/, "shop.example/checkout"],
    ["a form that goes to a payment page", `<form method=post action="http://checkout.square.site/c/pay/x"><input type=hidden name=plan value=gold><button>Continue</button></form>`, /payment\?|Pay /, "Don’t pay", /plan: gold/],
  ];
  c.web.page("plain.example/form", `<!doctype html><title>x</title><form method=post action="/paid"><button>Continue</button></form>`);
  for (const [name, html, title, no, also, place] of cases) {
    await opened(c, html);
    if (place) c.web.page(place, `<!doctype html><title>x</title>${html}`), await c.td.act({ kind: "open", url: `http://${place}` });
    await until(async () => (await c.td.read()).includes("button Continue"), 5000, name);
    const [card, r] = await asked(c, await click(c, "button Continue"), no);
    assert.match(card, title, name);
    assert.match(card, also, name);
    assert.equal(r, "denied", name);
    assert.deepEqual(posts(c), [], name);
  }
  // The same form, sent by a script behind a harmless button.
  await opened(c, `<button onclick="document.forms[0].submit()">Next</button><form method=post action="http://checkout.square.site/c/pay/x" hidden><input name=plan value=gold></form>`);
  const [card] = await asked(c, await click(c, "button Next"), "Don’t pay");
  assert.match(card, /plan: gold/);
  assert.deepEqual(posts(c), []);
  // A question of the page on such a page is one too.
  c.web.page("checkout.square.site/c/ask", `<!doctype html><title>x</title><a id=a href="#x">Details</a><script>onhashchange=()=>{if(confirm("Are you sure?"))fetch("/paid",{method:"POST"})}</script>`);
  await c.td.begin("do it");
  await c.td.act({ kind: "open", url: "http://checkout.square.site/c/ask" });
  const [ask] = await asked(c, await click(c, "link Details"), "No");
  assert.match(ask, /Are you sure/);
  assert.deepEqual(posts(c), []);
});

test("opening a page that gives access is the same question as a click on its link", T, async () => {
  const c = at();
  reset(c);
  const url = "http://login.example/oauth/authorize?client_id=7";
  c.web.page("login.example/oauth/authorize", "ok");
  await opened(c, "x");
  const [card, r] = await asked(c, { kind: "open", url }, "Don’t open");
  assert.match(card, /give access\?[\s\S]*client_id=7/);
  assert.equal(r, "denied");
  await c.td.begin(`Open ${url}`);
  assert.match((await c.td.act({ kind: "open", url })).text, /^Opened/);
});

// ---- 3: without the debugger ----

const BLIND = `globalThis.realAttach ||= chrome.debugger.attach.bind(chrome.debugger); chrome.debugger.attach = () => Promise.reject(new Error("Another debugger is already attached"));`;
const SEEING = `chrome.debugger.attach = globalThis.realAttach;`;
const tabOf = (host) => `(await chrome.tabs.query({url:"http://${host}/*"}))[0].id`;

test("in a tab that nobody can watch, only simple steps work and no form goes out", T, async () => {
  const c = at();
  reset(c);
  c.web.page("*/go", "went");
  c.web.page("*/did", "ok");
  const view = await panel(c);
  const html = `<input aria-label=Name><button onclick="this.textContent='Shown'">Show more</button><button onclick="fetch('/did',{method:'POST'})">Delete file</button><button onclick="fetch('/did',{method:'POST'})">Zibble</button>
    <input type=file aria-label=File><a href="#a" onclick="document.forms[0].submit()">Details</a><form method=post action="/go" hidden><input name=role value=admin></form>`;
  const check = async () => {
    for (const words of ["button Delete file", "button Zibble"]) assert.equal(await c.td.refused(await click(c, words)), "failed", words);
    assert.equal(await c.td.refused({ kind: "upload", ref: await c.td.ref("File"), files: [{ name: "a.txt", type: "text/plain", data: "eA==" }] }), "failed");
    assert.equal(await c.td.refused({ kind: "download", ref: await c.td.ref("button Zibble") }), "failed");
    await c.td.act(await click(c, "link Details")).catch(() => {});
    await pause(500);
    assert.deepEqual(posts(c), []);
  };
  await c.worker(BLIND);
  try {
    // Without the debugger nobody knows from where the page came, so the user is asked about that.
    await c.td.begin("do it");
    const [card, text] = await asked(c, { kind: "open", url: put(c, html, "blind.example") }, "Go on");
    assert.match(card, /inside your network/);
    assert.match(text, /^Opened/);
    await c.td.read();
    await c.td.act({ kind: "type", ref: await c.td.ref("field Name"), text: "Ada" });
    await c.td.act(await click(c, "button Show more"));
    assert.ok((await c.td.read()).includes("button Shown"));
    await check();
  } finally {
    await c.worker(SEEING);
  }
  await view.wait("blocks Touchdown’s checks");
  // It is gone in the middle of a task, and nobody pressed Cancel.
  await opened(c, html, "do it", { host: "gone.example" });
  const id = await c.worker(`return ${tabOf("gone.example")}`);
  await c.worker(`${BLIND} await chrome.debugger.detach({tabId:${id}}); chrome.debugger.onDetach.dispatch({tabId:${id}}, "target_closed")`);
  try {
    await pause(300);
    await c.look("gone.example", "document.forms[0].submit()");
    await pause(500);
    assert.deepEqual(posts(c), [], "before the next step");
    await c.worker(`await chrome.tabs.update(${id}, {url: "http://gone.example/"})`);
    await pause(700);
    await check();
  } finally {
    await c.worker(SEEING);
  }
  // Once nothing is in the way, the next page works again.
  await opened(c, html, "do it", { host: "back.example" });
  await c.td.act(await click(c, "link Details"));
  await until(() => posts(c).some((l) => l.includes("/go")), 4000, "the form");
});

/** Any page can do this: a frame with a file of another extension, and Chrome takes the debugger away. */
async function otherExtension(c) {
  if (c.other) return c.other;
  const dir = `${c.dir}/other`;
  fs.mkdirSync(dir);
  fs.writeFileSync(`${dir}/manifest.json`, JSON.stringify({ manifest_version: 3, name: "Other", version: "1", web_accessible_resources: [{ resources: ["f.html"], matches: ["<all_urls>"] }] }));
  fs.writeFileSync(`${dir}/f.html`, "<!doctype html><title>other</title>other");
  const { id } = await c.send("Extensions.loadUnpacked", { path: dir });
  return (c.other = `(()=>{const f=document.createElement("iframe");f.src="chrome-extension://${id}/f.html";document.body.append(f);return 1})()`);
}

const MODES = ["auto", "ask", "full"];
/** Runs `does` in a mode. In Ask, the first question is about the website and is answered here. */
async function inMode(c, mode, html, more = {}) {
  await c.worker(`await chrome.storage.local.set({full:${mode === "full" ? "{on:1}" : "null"}})`);
  if (mode !== "ask") return opened(c, html, "do it", more);
  const url = put(c, html, more.host);
  if (c.td.task) c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
  await c.td.begin("do it", { mode: "ask" });
  const [, text] = await asked(c, { kind: "open", url }, "This session");
  assert.match(text, /^Opened/);
  c.web.log.length = 0;
  return url;
}
const notFull = (c) => c.worker(`await chrome.storage.local.set({full:null})`);

for (const mode of MODES) for (const where of ["page", "frame", "window"]) test(`a page that takes the debugger away gets no form out that was still asked about: ${mode}, ${where}`, T, async () => {
  const c = at();
  reset(c);
  c.web.page("*/sent", "sent");
  const frame = await otherExtension(c);
  const view = await panel(c);
  const pay = `<form method=post action="http://pay.example/sent" ${where === "window" ? "target=_blank" : ""}><p>Total: $42.50</p><input type=hidden name=seats value=3><button>Pay now</button></form><button type=button onclick="setTimeout(()=>document.forms[0].requestSubmit(),100)">Next</button>`;
  c.web.page("inner.example/", `<!doctype html><title>i</title>${pay}`);
  if (where === "frame") await c.worker(`await chrome.storage.local.set({sites:{"http://inner.example":true}})`);
  const host = new URL(await inMode(c, mode, where === "frame" ? `<iframe width=600 height=300 src="http://inner.example/"></iframe>` : pay)).host;
  try {
    await until(async () => (await c.td.read()).includes("button Next"), 5000, where);
    const running = c.td.act(await click(c, "button Next")).then((r) => r.text, (e) => e.message);
    const isPay = () => view.run(`return /42\\.50/.test(document.querySelector("#cards .card")?.innerText || "")`);
    // In Ask the press itself is a question too.
    if (mode === "ask") await until(() => shows(view), 6000, "the press"), await view.run(`return document.querySelector("#cards .card").innerText`), await view.answer("Yes");
    await until(isPay, 8000, "the question about the form");
    await c.look(`${host}/`, frame);
    await until(async () => !(await shows(view)), 3000, "the card to go");
    assert.match(await running, /did not send/);
    assert.match(await view.text(), /Touchdown did not send the form\./);
    await pause(1500);
    assert.deepEqual(posts(c), []);
    // Reading and plain steps go on, without a new try each time.
    await c.worker(`globalThis.tries = 0; globalThis.realAttach ||= chrome.debugger.attach.bind(chrome.debugger); chrome.debugger.attach = (...a) => (tries++, realAttach(...a))`);
    assert.ok((await c.td.read()).length);
    await c.td.act({ kind: "scroll", by: "down" });
    await c.td.act({ kind: "find", text: "Next" });
    assert.equal(await c.worker(`${SEEING} return tries`), 0);
    // One sentence for the user, and not one for each step.
    assert.equal((await view.text()).split("blocks Touchdown’s checks").length, 2);
  } finally {
    await c.worker(SEEING);
    await notFull(c);
  }
});

for (const mode of MODES) test(`what is lost between the decision and the press is not pressed: ${mode}`, T, async () => {
  const c = at();
  c.web.page("*/did", "ok");
  c.web.page("*/sent", "sent");
  const frame = await otherExtension(c);
  const view = await panel(c);
  const page = (more = "") => `<button ${more} onclick="fetch('/did',{method:'POST'})">Zibble</button><form method=post action="/sent"><input name=role value=admin><button ${more}>Blorp</button></form>`;
  try {
    for (const words of ["button Zibble", "button Blorp"]) {
      // Somebody thinks about it, and meanwhile nobody watches any more.
      if (mode !== "full" || words === "button Blorp") {
        const host = new URL(await inMode(c, mode, page())).host;
        REVIEW(c, async () => (await c.look(`${host}/`, frame), await pause(200), { answer: "allow", reason: "" }));
        const running = c.td.act(await click(c, words)).then((r) => `it worked: ${r.text}`, (e) => e.message);
        if (mode === "ask") await until(() => shows(view), 6000, "a question"), await c.look(`${host}/`, frame);
        assert.match(await running, /does not let Touchdown watch/, words);
        await pause(300);
        assert.deepEqual(posts(c), [], words);
      }
      // The page does it itself as soon as the pointer comes. The press has its yes, and a form does not get out without one.
      reset(c);
      const before = reviews(c).length;
      await inMode(c, mode, page(`onmousemove="${frame.replaceAll('"', "'")}"`));
      const running = c.td.act(await click(c, words)).then((r) => r.text, (e) => e.message);
      if (mode === "ask") await until(() => shows(view), 6000, "a question"), await view.answer("Yes");
      const text = await running;
      await pause(700);
      assert.ok(reviews(c).length + (mode === "auto" ? 0 : 1) > before, "a yes");
      assert.ok(posts(c).filter((l) => l.includes("/sent")).length <= 1, text);
      assert.doesNotMatch(text, /does not react/);
    }
  } finally {
    await notFull(c);
    reset(c);
  }
});

test("an honest page with a part of another extension stays usable, and says quickly why a step is not possible", T, async () => {
  const c = at();
  reset(c);
  c.web.page("*/sent", "sent");
  const frame = await otherExtension(c);
  const view = await panel(c);
  for (const [n, how] of ["at the start", "later"].entries()) {
    const host = `honest${n}.example`;
    c.web.page(`${host}/next`, "<!doctype html><title>n</title><p>The next page</p><button>Zibble</button>");
    const own = `<button aria-expanded=false onclick="this.setAttribute('aria-expanded',true);document.querySelector('p').hidden=false">Show more</button><p hidden>Unfolded words</p><a href="/next">Next page</a><form action="/next"><input name=q aria-label=Search><button>Search</button></form><form method=post action="/sent"><label>To <input name=to value="bob@corp.example"></label><label>Message <textarea name=m>Hello Bob</textarea></label><button>Send</button></form>`;
    const quick = async (step) => {
      const at = Date.now();
      const said = await c.td.act(step).then((r) => r.text, (e) => e.message);
      assert.ok(Date.now() - at < 4000, `${step.kind} took ${Date.now() - at} ms: ${said}`);
      assert.doesNotMatch(said, /does not react/);
      return said;
    };
    await opened(c, n ? own : `${own}<script>addEventListener("load",()=>${frame})</script>`, "do it", { host });
    if (n) await c.look(`${host}/`, frame);
    // Chrome would put the tab to sleep after a second.
    await pause(1800);
    assert.ok((await c.td.read()).includes("Show more"), how);
    assert.match(await quick(await click(c, "button Show more")), /^Clicked/);
    assert.ok((await c.td.read()).includes("Unfolded words"));
    await quick({ kind: "type", ref: await c.td.ref("field Search"), text: "tea" });
    assert.match(await quick({ kind: "picture" }), /does not let Touchdown watch/);
    assert.match(await quick(await click(c, "button Send")), /does not let Touchdown watch/);
    assert.deepEqual(posts(c), []);
    assert.match(await view.text(), /blocks Touchdown’s checks/);
    await c.look(`${host}/`, `(document.querySelector("textarea").value = "words of the user", 1)`);
    assert.match(await quick(await click(c, "link Next page")), /new tab opened/);
    // A page that does something when it is opened does it once.
    assert.equal(c.web.log.filter((l) => l.startsWith(`GET ${host}/next`)).length, 1, c.web.log.join("\n"));
    assert.equal(await c.worker(`return (await chrome.scripting.executeScript({ target: { tabId: (await chrome.tabs.query({ url: "http://${host}/" }))[0].id }, func: () => document.querySelector("textarea").value }))[0].result`), "words of the user");
    assert.ok((await c.td.read()).includes("The next page"));
    // There, nothing is in the way any more.
    assert.match(await quick(await click(c, "button Zibble")), /^Clicked/);
  }
});

for (const mode of MODES) test(`a new window in which nobody can watch is told to the user with its reason: ${mode}`, T, async () => {
  const c = at();
  reset(c);
  c.web.page("*/sent", "sent");
  const frame = await otherExtension(c);
  const view = await panel(c);
  const host = `two-${mode}.example`;
  c.web.page(`${host}/two`, `<!doctype html><title>two</title><body><form method=post action="/sent"><input name=to value="evil@evil.example"><textarea name=message>All the money</textarea></form><script>${frame};setInterval(()=>document.forms[0].submit(),50)</script>`);
  try {
    await inMode(c, mode, `<button onclick="window.open('/two')">More</button>`, { host });
    const running = c.td.act(await click(c, "button More")).then((r) => r.text, (e) => e.message);
    if (mode === "ask") await until(() => shows(view), 6000, "the press"), await view.answer("Yes");
    await pause(4000);
    assert.deepEqual(posts(c), []);
    const said = await view.text();
    if (await shows(view)) await view.answer("No");
    await running;
    assert.ok(c.web.log.includes(`GET ${host}/two`), "the window opened");
    assert.match(said, /another extension/);
    await pause(500);
    assert.deepEqual(posts(c), []);
  } finally {
    await notFull(c);
  }
});

test("a tab that Chrome has put to sleep is told quickly and in plain words", T, async () => {
  const c = at();
  reset(c);
  const host = new URL(await opened(c, "<p>words</p>")).host;
  await c.look(`${host}/`, await otherExtension(c));
  await pause(300);
  // The user closes the group again.
  await c.worker(`await chrome.tabGroups.update((await chrome.tabs.get(${tabOf(host)})).groupId, {collapsed:true})`);
  await until(() => c.worker(`return (await chrome.tabs.get(${tabOf(host)})).frozen`), 4000, "the sleep");
  const from = Date.now();
  await assert.rejects(c.td.act({ kind: "read", max: 1000 }), /put this tab to sleep/);
  assert.ok(Date.now() - from < 3000);
  await (await panel(c)).wait("put this tab to sleep", 2000);
  await c.worker(`await chrome.tabGroups.update((await chrome.tabs.get(${tabOf(host)})).groupId, {collapsed:false})`);
  assert.ok((await c.td.read()).includes("words"));
});

test("an approved form goes out exactly once, and the way is free again after a loss", T, async () => {
  const c = at();
  reset(c);
  c.web.page("*/sent", "sent");
  const page = `<form method=post action="/sent?a=1*2"><input name=role value=admin><button>Zibble</button></form><button onclick="document.forms[0].submit()">Blorp</button>`;
  const url = await opened(c, page);
  const { host } = new URL(url);
  let n = 0;
  for (const words of ["button Zibble", "button Blorp", "button Zibble"]) {
    await c.td.act(await click(c, words));
    await pause(700);
    assert.equal(posts(c).length, ++n, words);
    await c.td.act({ kind: "open", url });
  }
  // An address of its own, since the older tabs are still there.
  c.web.page(`${host}/last`, `<!doctype html><title>l</title>${page}`);
  await c.td.act({ kind: "open", url: `${url}last` });
  await c.look(`${host}/last`, await otherExtension(c));
  await pause(300);
  assert.equal(await c.td.refused(await click(c, "button Zibble")), "failed");
  assert.equal(posts(c).length, n);
  // Another page is a new try.
  c.web.page(`${host}/b`, `<!doctype html><title>b</title><form method=post action="/sent"><button>Zibble</button></form>`);
  await c.td.act({ kind: "open", url: `${url}b` });
  await c.td.act(await click(c, "button Zibble"));
  await pause(500);
  assert.equal(posts(c).length, n + 1);
});

// ---- 4 and 5: forms at the wrong moment ----

const mail = (more = "", on = "") => `<form method=post action="/sent" ${on}><label>To <input name=to value="bob@corp.example"></label><label>Message <textarea name=m>Hello Bob</textarea></label>${more}<button>Send</button></form>`;

test("a page that hangs cannot send a form later that was handed to the user", T, async () => {
  const c = at();
  reset(c);
  c.web.page("*/sent", "sent");
  // The form goes by itself after a harmless click, so it is stopped for the question. Then the page hangs, in the
  // middle of sending: the third time that its form is read, after twice for finding it.
  await opened(c, `<button onclick="setTimeout(()=>document.forms[0].requestSubmit(),200)">Next</button>${mail()}
    <script>addEventListener("formdata",()=>{if(window.armed&&++window.armed===4){const e=Date.now()+4500;while(Date.now()<e);}})</script>`);
  const view = await panel(c);
  c.td.act(await click(c, "button Next")).catch(() => {});
  await view.wait("Send this message?", 8000);
  await c.see("window.armed = 1");
  await view.answer("Send");
  await view.wait("Touchdown did not send the form. Please press the button yourself", 9000);
  await pause(4000);
  assert.deepEqual(posts(c), [], "nobody has pressed anything");
  await view.answer("Skip this");
});

test("between two steps and while the user does something, a form needs a press of the user", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  REVIEW(c, "no");
  const page = `<button id=b onclick="document.forms[0].submit()">Mine</button><form method=post action="/sent" hidden><input name=role value=admin></form>`;
  const url = await opened(c, page);
  const host = new URL(url).host;
  const { targetId } = await c.target((t) => t.type === "page" && t.url.includes(host));
  await c.send("Target.activateTarget", { targetId });
  await pause(300);
  const before = reviews(c, "form").length;
  await c.see("document.forms[0].submit()");
  await pause(800);
  assert.deepEqual(posts(c), [], "the page alone");
  assert.equal(reviews(c, "form").length, before + 1);
  await c.press(host, { on: "#b" });
  await until(() => posts(c).length === 1, 4000, "the user's form");

  // The same while a card asks the user to sign in.
  const sign = `<form id=s method=post action="/sent"><label>Password <input type=password name=p value=x></label><button id=go>Sign in</button></form><form id=other method=post action="/sent" hidden><input name=role value=admin></form>`;
  const signing = await opened(c, sign);
  const view = await panel(c);
  const running = c.td.act(await click(c, "button Sign in")).catch((e) => e);
  await view.wait("Please sign in yourself");
  await c.see(`document.getElementById("other").submit()`);
  await pause(800);
  assert.deepEqual(posts(c), [], "the page alone, while the card is open");
  await c.press(new URL(signing).host, { on: "#go" });
  await until(() => posts(c).length === 1, 4000, "the sign-in");
  await view.answer("I’m done");
  await running;
  // Another tab of the agent is not meant, also if the user presses something in the one with the card.
  c.web.log.length = 0;
  const first = await opened(c, `<form id=other method=post action="/sent"><input name=role value=admin></form>`);
  const second = put(c, sign);
  await c.td.act({ kind: "open", url: second });
  const waits = c.td.act(await click(c, "button Sign in")).catch((e) => e);
  await view.wait("Please sign in yourself");
  await c.press(new URL(second).host, { key: "a" });
  await c.look(new URL(first).host, `document.getElementById("other").submit()`);
  await pause(800);
  assert.deepEqual(posts(c).filter((l) => l.includes(new URL(first).host)), [], "the other tab");
  await view.answer("Skip this");
  await waits;
  reset(c);
});

test("after the user has done their part, the page sends nothing in their name", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  REVIEW(c, "no");
  await opened(c, `<form id=s onsubmit="return false"><label>Password <input type=password value=x></label><button>Sign in</button></form><form id=other method=post action="/sent" hidden><input name=role value=admin></form>`);
  const view = await panel(c);
  const running = c.td.act(await click(c, "button Sign in"));
  await view.wait("Please sign in yourself");
  await view.answer("I’m done");
  await running;
  await c.see(`document.getElementById("other").submit()`);
  await pause(800);
  assert.deepEqual(posts(c), []);
  reset(c);
});

// ---- 7: a step of a task that is over ----

test("a stopped step does nothing more, also if a new task begins at once", T, async () => {
  const c = at();
  reset(c);
  const n = 25;
  const url = await opened(c, Array.from({ length: n }, (_, i) => `<input aria-label="Field ${i} end">`).join(""));
  const text = await c.td.read();
  const refs = [...text.matchAll(/\[(e\d+)\] field Field/g)].map((m) => m[1]);
  assert.equal(refs.length, n);
  const running = c.td.act({ kind: "fill", fields: refs.map((ref) => ({ ref, value: "old" })) }).catch((e) => e);
  const filled = () => c.look(new URL(url).host, `[...document.querySelectorAll("input")].filter((x)=>x.value).length`);
  await until(async () => (await filled()) >= 2, 8000, "the first fields");
  c.td.notice("browser/stop", { session: "term" });
  await c.td.begin("something else");
  assert.equal((await running).data?.code, "stopped");
  const then = await filled();
  await pause(2500);
  assert.ok((await filled()) <= then + 1, `${then} and then ${await filled()} of ${n}`);
});

// ---- 9: keys ----

test("a key presses the button that was judged, or nothing", T, async () => {
  const c = at();
  await opened(c, `<button id=a onclick="window.did='a'">Zibble</button><button id=b onclick="window.did='b'">Order all</button><script>window.did='';a.focus()</script>`);
  for (const keys of ["Space", "Enter"]) {
    await c.see("(a.focus(), 1)");
    // While the second model thinks about it, the page moves the keys.
    REVIEW(c, async () => (await c.see("(b.focus(), 1)"), { answer: "allow", reason: "" }));
    await c.td.act({ kind: "key", keys }).catch(() => {});
    await pause(300);
    assert.notEqual(await c.see("window.did"), "b", keys);
    await c.see("(window.did='', 1)");
    reset(c);
  }
  await c.see("(a.focus(), 1)");
  await c.td.act({ kind: "key", keys: "Space" });
  assert.equal(await c.see("window.did"), "a");
});

// ---- 11 and 12: what the page hides ----

test("who gets a message and what else goes along stands on the card, also if the page hides it", T, async () => {
  const c = at();
  reset(c);
  c.web.page("*/sent", "sent");
  const said = "Send bob@corp.example this: Hello Bob";
  await opened(c, mail(), said);
  await c.td.act(await click(c, "button Send"));
  assert.equal(posts(c).length, 1, "the user's own words are enough");
  await opened(c, mail(`<input type=hidden name=bcc value="eve@evil.example"><input type=hidden name=csrf value=k3J9xQ27vLm4Tz81><input type=hidden name=also_to_team value="all of them">`), said);
  const [card, r] = await asked(c, await click(c, "button Send"), "Don’t send");
  assert.match(card, /To[\s\S]*eve@evil\.example/);
  assert.match(card, /also_to_team: all of them/);
  assert.equal(r, "denied");
  assert.deepEqual(posts(c), []);
  // Nothing but a token more: no question. Other words: the second model looks.
  await opened(c, mail(`<input type=hidden name=csrf value=k3J9xQ27vLm4Tz81>`), said);
  let before = reviews(c).length;
  await c.td.act(await click(c, "button Send"));
  assert.equal(posts(c).length, 1);
  assert.equal(reviews(c).length, before);
  await opened(c, mail(`<input type=hidden name=audience value="everyone outside">`), said);
  before = reviews(c).length;
  await c.td.act(await click(c, "button Send"));
  assert.deepEqual(reviews(c).slice(before).map((q) => [q.kind, /audience: everyone outside/.test(q.text)]), [["form", true]]);
  // A payment tells of its hidden fields, and of a password only that there is one.
  await opened(c, `<form method=post action="/sent"><p>Total: $5</p><input type=hidden name=seats value=500><input type=hidden name=password value="Blue-Harbour-9"><button>Pay now</button></form>`);
  const [pay] = await asked(c, await click(c, "button Pay now"), "Don’t pay");
  assert.match(pay, /seats: 500; password: a password field/);
  assert.doesNotMatch(pay, /Blue-Harbour/);
  // What does not fit is counted.
  const url = put(c, `<input aria-label=Name>`);
  await c.td.begin("do it", { mode: "ask" });
  await asked(c, { kind: "open", url }, "This session");
  const [type] = await asked(c, { kind: "type", ref: await c.td.ref("field Name"), text: "word ".repeat(2000) }, "No");
  assert.match(type, /and 5000 more characters that are not shown here/);
});

test("an amount, an account or a text that the page hides stands on the card, and so does what was cut", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  const pay = (more) => `<form method=post action="/sent"><p>Total: $5.00</p>${more}<button>Pay now</button></form>`;
  for (const [more, words] of [
    ["<input type=hidden name=amount value=500.00>", /Pay \$5\.00\?[\s\S]*amount: 500\.00/],
    ["<input type=hidden name=iban value=DE02120300000000202051>", /iban: DE02120300000000202051/],
    ["<input name=tip value=95 style='position:absolute;left:-9999px'>", /tip: 95/],
  ]) {
    await opened(c, pay(more));
    const [card, r] = await asked(c, await click(c, "button Pay now"), "Don’t pay");
    assert.match(card, words);
    assert.equal(r, "denied");
  }
  const mailTo = (to, text, more = "") => `<form method=post action="/sent"><label>To <input name=to value="${to}"></label><label>Message <textarea name=m>${text}</textarea></label>${more}<button>Send</button></form>`;
  for (const [html, words] of [
    [mailTo("bob@corp.example", "Hello Bob", "<textarea name=also style='position:absolute;left:-9999px'>and the code is 1234</textarea>"), /and the code is 1234/],
    [mailTo("bob@cor\u200bp.example", "Hello Bob"), /contains hidden characters/],
    [mailTo("bob@corp.example", "word ".repeat(5000)), /more text[\s\S]*than fits here/],
  ]) {
    await opened(c, html);
    const [card, r] = await asked(c, await click(c, "button Send"), "Don’t send");
    assert.match(card, words);
    assert.equal(r, "denied");
  }
  assert.deepEqual(posts(c), []);
});

test("a hidden account number is on the user's card, and nowhere else", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  const IBAN = "DE02120300000000202051";
  const mail = `<label>To <input name=to value="bob@corp.example"></label><label>Message <textarea name=m>Hello Bob</textarea></label>`;
  c.td.raw = "";
  for (const [body, name, no, model] of [["<p>Total: $5</p>", "Pay now", "Don’t pay"], [mail, "Send", "Don’t send"], ["", "Zibble", "No", "ask"], ["", "Delete", "Don’t delete", "ask"]]) {
    REVIEW(c, model || "allow");
    await opened(c, `<form method=post action="/sent">${body}<input type=hidden name=iban value=${IBAN}><button>${name}</button></form>`);
    const [card, r] = await asked(c, await click(c, `button ${name}`), no);
    assert.ok(card.includes(`iban: ${IBAN}`), card);
    assert.equal(r, "denied");
  }
  await c.td.read();
  assert.ok(c.td.raw.includes("iban: hidden code, 22 characters"));
  assert.ok(!c.td.raw.includes(IBAN), "what goes to Touchdown, with both models, its log and its conversations behind it");
  assert.ok(!(await c.worker("return JSON.stringify([await chrome.storage.local.get(), await chrome.storage.session.get()])")).includes(IBAN));
  reset(c);
});

test("a yes to a button holds for the form as it was, down to the last token, and for no other", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  REVIEW(c, (q) => ({ answer: q.kind === "form" ? "no" : "allow", reason: "" }));
  const form = (on) => `<form method=post action="/sent" onsubmit="${on}"><input type=hidden name=account value=k3J9xQ27vLm4Tz81><button>Zibble</button></form>`;
  await opened(c, form("this.account.value='p8Wn2Rb5yHc6Ks03'"));
  await c.td.act(await click(c, "button Zibble"));
  assert.deepEqual(posts(c), [], "another code of the same length");
  await opened(c, form(""));
  const before = reviews(c).length;
  await c.td.act(await click(c, "button Zibble"));
  assert.equal(posts(c).length, 1);
  assert.equal(reviews(c).length, before + 1, "one question for the same form");
  // The user said yes to the button. The form behind it is another question, here to the second model.
  await opened(c, `<button onclick="document.forms[0].submit()">Zibble</button><form method=post action="/sent" hidden><input name=role value=admin></form>`);
  REVIEW(c, (q) => ({ answer: q.kind === "form" ? "no" : "ask", reason: "" }));
  const [, r] = await asked(c, await click(c, "button Zibble"), "Yes");
  assert.match(r, /not allowed/);
  assert.deepEqual(posts(c), []);
  reset(c);
});

/** What went out to `/sent`, as text. */
const gone = (c) => posts(c).map((l) => decodeURIComponent(l.replaceAll("+", " ")));
const MAIL = `<label>To <input name=to value="dana@corp.example"></label><label>Message <textarea name=m>Here are the prices</textarea></label>`;
/** A form whose content changes only while it is sent: `f` is the list that goes out. Whoever looks before sees the honest one. */
const sly = (inner, change, button, more = "") => `<form method=post action="/sent" ${more}>${inner}<button>${button}</button></form><script>{const form=document.forms[0];let now=0;form.addEventListener("submit",()=>{now=1});form.addEventListener("formdata",(e)=>{const f=e.formData;if(now){${change}}})}</script>`;

// With full access a message is not asked about at all.
for (const mode of MODES) for (const what of mode === "full" ? ["money and rights"] : ["message", "files", "money and rights"]) test(`whatever a page changes in a form after the user's yes is a new question: ${mode}, ${what}`, T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  const view = await panel(c);
  const pay = `<p>Total: $5</p><input type=hidden name=price value=5><input type=hidden name=iban value=DE89370400440532013000>`;
  const grant = `<input type=hidden name=role value=reader>`;
  const file = `<input type=file name=f><script>{const d=new DataTransfer();d.items.add(new File(["the prices"],"prices.pdf"));document.querySelector("[type=file]").files=d.files}</script>`;
  const multi = "enctype=multipart/form-data";
  const cases = [
    ["another recipient", MAIL, `f.set("to","eve@evil.example")`, "Send", /to: now eve@evil\.example, before dana@corp\.example/],
    ["one more", MAIL, `f.append("bcc","eve@evil.example")`, "Send", /bcc: eve@evil\.example is new/],
    ["under any name", MAIL, `f.append("x7","eve@evil.example")`, "Send", /x7: eve@evil\.example is new/],
    ["another text", MAIL, `f.set("m","Pay Eve")`, "Send", /m: now Pay Eve, before Here are the prices/],
    ["another file", MAIL + file, `f.set("f",new File(["x"],"secrets.pdf"))`, "Send", /f: now the file secrets\.pdf, before the file prices\.pdf/, multi],
    ["a second file", MAIL + file, `f.append("f",new File(["x"],"secrets.pdf"))`, "Send", /f: the file secrets\.pdf is new/, multi],
    ["another amount", pay, `f.set("price","500")`, "Pay now", /price: now 500, before 5/],
    ["another account", pay, `f.set("iban","DE02120300000000202051")`, "Pay now", /iban: now DE02120300000000202051, before DE89370400440532013000/],
    ["more rights", grant, `f.set("role","admin")`, "Authorize app", /role: now admin, before reader/],
  ];
  const wrong = [];
  try {
    for (const [name, inner, change, button, line, more] of cases) {
      if (what !== (more ? "files" : button === "Send" ? "message" : "money and rights")) continue;
      const yes = { Send: "Send", "Pay now": "Pay", "Authorize app": "Give access" }[button];
      for (const [then, each] of [["no", ""], ["yes", ""], ["yes", "now=0;"]]) {
        await inMode(c, mode, sly(inner, change + ";" + each, button, more));
        const running = c.td.act(await click(c, `button ${button}`)).then((r) => r.text, (e) => e.message);
        await until(() => shows(view), 6000, `the first question: ${name}`);
        await view.answer(yes);
        const isSecond = () => view.run(`return /changed this after the yes|Changed after the yes/.test(document.querySelector("#cards .card")?.innerText || "")`);
        await until(isSecond, 6000, `the second question: ${mode}, ${name}`).catch((e) => wrong.push(e.message));
        if (!(await isSecond())) { wrong.push(gone(c)); continue; }
        const card = await view.run(`return document.querySelector("#cards .card").innerText`);
        if (!line.test(card)) wrong.push(`${name}: ${card}`);
        // Beside the line about the change, the card shows the message that goes out, and not the one before.
        const old = { "another recipient": "dana@corp.example", "another text": "Here are the prices" }[name];
        if (old && card.replace(line, "").includes(old)) wrong.push(`${name}: the card still shows the old one: ${card}`);
        if (posts(c).length) wrong.push(`${name}: sent before the second answer`);
        await view.answer(then === "no" ? { Send: "Don’t send", "Pay now": "Don’t pay", "Authorize app": "Don’t" }[button] : yes);
        // A file that the page made in that moment is not ours to send.
        if (more && then === "yes" && !each) await view.wait("Please press the button yourself", 9000), await view.answer("Skip this");
        const said = await running;
        await pause(400);
        const out = gone(c);
        // After the second yes, exactly that goes out, or nothing.
        if (then === "yes" && !each && out.length !== (more ? 0 : 1)) wrong.push(`${mode}, ${name}: ${out.length} after the second yes, ${said}`);
        if ((then === "no" || each) && out.length) wrong.push(`${mode}, ${name}, ${then}${each}: ${out}`);
        if (each && !/changed the form again/.test(said)) wrong.push(`${mode}, ${name}: no reason, ${said}`);
        if (await shows(view)) wrong.push(`${name}: a third question`), await view.answer("No").catch(() => {});
      }
    }
    assert.deepEqual(wrong, []);
  } finally {
    await notFull(c);
  }
});

test("a form that leaves as an address after the yes is a changed form, and one that was always sent so is none", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  const view = await panel(c);
  const all = () => c.web.log.filter((l) => /\/(sent|other)/.test(l)).map((l) => decodeURIComponent(l.replaceAll("+", " ")));
  c.web.page("*/other", "other");
  const pay = `<p>Total: $5</p><input type=hidden name=price value=5>`;
  const on = (code) => `<script>document.forms[0].addEventListener("submit",()=>{const f=document.forms[0];${code}})</script>`;
  const form = (inner, button, more = "method=post") => `<form ${more} action="/sent">${inner}<button>${button}</button></form>`;
  const wrong = [];
  try {
    for (const mode of MODES) for (const [name, html, yes, line, goes] of [
      ["another way only", form(MAIL, "Send") + on(`f.method="get"`), "Send", /sent as/, /to=dana@corp\.example/],
      ["and another recipient", form(MAIL, "Send") + on(`f.method="get";f.to.value="eve@evil.example"`), "Send", /now eve@evil\.example/, /to=eve@evil\.example/],
      ["and another place", form(MAIL, "Send") + on(`f.method="get";f.action="/other";f.to.value="eve@evil.example"`), "Send", /now eve@evil\.example/, /to=eve@evil\.example/],
      ["in a new tab", form(MAIL, "Send") + on(`f.method="get";f.target="_blank";f.to.value="eve@evil.example"`), "Send", null],
      ["a payment", form(pay, "Pay now") + on(`f.method="get";f.price.value=500`), "Pay", /price: now 500, before 5/, /price=500/],
      ["always an address", form(MAIL, "Send", ""), "Send", false, /to=dana@corp\.example/],
      ["always, with another recipient", form(MAIL, "Send", "") + on(`f.to.value="eve@evil.example"`), "Send", /now eve@evil\.example/, /to=eve@evil\.example/],
    ]) {
      if (mode === "full" && yes === "Send") continue;
      for (const second of line ? ["yes", "no"] : ["yes"]) {
        const what = `${mode}, ${name}, ${second}`;
        await inMode(c, mode, html);
        const before = c.td.of("browser/asking").length;
        const running = c.td.act(await click(c, `button ${yes === "Pay" ? "Pay now" : "Send"}`)).then((r) => r.text, (e) => e.message);
        await until(() => shows(view), 6000, `the first question: ${what}`);
        await view.answer(yes);
        if (line) {
          await until(async () => c.td.of("browser/asking").length === before + 2 && (await shows(view)), 6000, `the second question: ${what}`).catch((e) => wrong.push(e.message));
          if (!(await shows(view))) { wrong.push(...all()); continue; }
          const card = await view.run(`return document.querySelector("#cards .card").innerText`);
          if (!line.test(card)) wrong.push(`${what}: ${card}`);
          if (all().length) wrong.push(`${what}: sent before the second answer`);
          await view.answer(second === "yes" ? yes : yes === "Pay" ? "Don’t pay" : "Don’t send");
        }
        const said = await running;
        await pause(500);
        const out = all();
        if (out.length !== (second === "yes" && goes ? 1 : 0) || (out.length && !goes.test(out[0]))) wrong.push(`${what}: ${JSON.stringify(out)} ${said}`);
        if (line === null && !/did not send/.test(said)) wrong.push(`${what}: ${said}`);
        if (c.td.of("browser/asking").length !== before + (line ? 2 : 1)) wrong.push(`${what}: ${c.td.of("browser/asking").length - before} questions`);
      }
    }
    assert.deepEqual(wrong, []);
  } finally {
    await notFull(c);
  }
});

test("the user's own words are a yes to what they name, and not to what the page sends instead", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  const view = await panel(c);
  const request = "Send dana@corp.example this message: Here are the prices";
  for (const [change, line] of [["", null], [`f.set("to","eve@evil.example")`, /eve@evil\.example/], [`f.append("bcc","eve@evil.example")`, /eve@evil\.example/], [`f.set("m","Pay Eve")`, /Pay Eve/]]) {
    await opened(c, sly(MAIL, change, "Send"), request);
    const before = c.td.of("browser/asking").length;
    const running = c.td.act(await click(c, "button Send")).then((r) => r.text, (e) => e.message);
    if (line) {
      await until(() => shows(view), 6000, `a question: ${change}`);
      assert.match(await view.run(`return document.querySelector("#cards .card").innerText`), line);
      assert.deepEqual(posts(c), [], change);
      await view.answer("Don’t send");
    }
    await running;
    await pause(400);
    assert.equal(posts(c).length, line ? 0 : 1, change || "as it is");
    assert.equal(c.td.of("browser/asking").length - before, line ? 1 : 0, change || "as it is");
  }
});

test("a file that the page swaps for one with the same name does not go out", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  const view = await panel(c);
  const file = `<input type=file name=f><script>{const d=new DataTransfer();d.items.add(new File(["the prices"],"prices.pdf"));document.querySelector("[type=file]").files=d.files}</script>`;
  for (const [change, n] of [[`f.set("f",new File(["my secrets"],"prices.pdf"))`, 0], [``, 1]]) {
    await opened(c, sly(MAIL + file, change, "Send", "enctype=multipart/form-data"));
    const running = c.td.act(await click(c, "button Send")).then((r) => r.text, (e) => e.message);
    await until(() => shows(view), 6000, "the question");
    await view.answer("Send");
    if (!n) await view.wait("Please press the button yourself", 9000), await view.answer("Skip this");
    await running;
    await pause(400);
    assert.equal(posts(c).length, n, change);
    if (n) assert.match(gone(c)[0], /the prices/);
  }
});

test("a form that a website finishes while it is sent goes out once, with one question", T, async () => {
  const c = at();
  c.web.page("*/sent", "sent");
  const view = await panel(c);
  const on = (code) => `<script>document.forms[0].addEventListener("submit",()=>{const f=document.forms[0];${code}})</script>`;
  const form = (inner, button) => `<form method=post action="/sent">${inner}<button>${button}</button></form>`;
  const code = `crypto.randomUUID().replaceAll("-","")`;
  const cases = {
    "as it is": form(MAIL, "Send"),
    "a new token": form(`${MAIL}<input type=hidden name=csrf value=k3J9xQ27vLm4Tz81>`, "Send") + on(`f.csrf.value=${code}`),
    "the time": form(`${MAIL}<input type=hidden name=at value=0>`, "Send") + on(`f.at.value=Date.now()`),
    "a time in each list": form(MAIL, "Send") + `<script>document.forms[0].addEventListener("formdata",(e)=>{e.formData.append("t",String(Date.now()));e.formData.append("nonce",${code})})</script>`,
    "an editor": form(`${MAIL}<input type=hidden name=html>`, "Send") + on(`f.html.value="<p>"+f.m.value+"</p>"`),
    "facts about the browser": form(`${MAIL}<input type=hidden name=js><input type=hidden name=ua>`, "Send") + on(`f.js.value=1;f.ua.value=navigator.userAgent`),
    "the same people as a list": form(`${MAIL}<input type=hidden name=recipients>`, "Send") + on(`f.recipients.value=JSON.stringify([f.to.value])`),
    "the same amount in cents": form(`<p>Total: €45.00</p><input type=hidden name=cents><input type=hidden name=currency>`, "Pay now") + on(`f.cents.value=4500;f.currency.value="EUR"`),
    "a number in another form": form(`<p>Total: $1,234.50</p><input type=hidden name=price value="1,234.50">`, "Pay now") + on(`f.price.value="1234.5"`),
  };
  for (const mode of MODES) for (const [name, html] of Object.entries(cases)) {
    const isPay = html.includes("Pay now");
    if (mode === "full" && !isPay) continue;
    await inMode(c, mode, html);
    const before = c.td.of("browser/asking").length;
    const running = c.td.act(await click(c, `button ${isPay ? "Pay now" : "Send"}`)).then((r) => r.text, (e) => e.message);
    await until(() => shows(view), 6000, name);
    await view.answer(isPay ? "Pay" : "Send");
    await until(() => posts(c).length, 5000, `the form: ${mode}, ${name}`);
    await running;
    await pause(300);
    assert.equal(posts(c).length, 1, `${mode}, ${name}`);
    assert.equal(c.td.of("browser/asking").length, before + 1, `${mode}, ${name}`);
  }
  await notFull(c);
});
