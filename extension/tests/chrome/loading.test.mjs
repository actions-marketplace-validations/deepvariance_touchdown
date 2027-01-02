// The bar with Stop while a page still loads: there from the start where the agent works, and nowhere else.
import { test, assert, chrome, put, opened, pause, until } from "./harness.mjs";
import { pageOf } from "./overlay.mjs";
const at = chrome();
const T = { timeout: 120_000 };
const SOON_MS = 300;
const code = (promise) => promise.then((r) => `it worked: ${r.text}`, (e) => e.data?.code || e.message);
// Writes down when the page began, when it was first seen, and when our bar came. The server sends the text twice.
const NOTES = `<script>if(!window.began){window.began=Date.now();window.bar=0;window.seen=0;
  new MutationObserver((l)=>{if(!bar&&l.some((m)=>[...m.addedNodes].some((n)=>n.ariaHidden==="true")))bar=Date.now()}).observe(document.documentElement,{childList:true});
  new PerformanceObserver((l)=>{for(const e of l.getEntries())seen||=Math.round(performance.timeOrigin+e.startTime)}).observe({type:"paint",buffered:true})}</script>`;
let n = 0;
/** A page that needs so long until its end, after its first part. */
function slow(c, ms, html = "<p>The first part</p>") {
  const host = `slow${++n}.example`;
  c.web.page(`${host}/`, [200, {}, `<!doctype html><title>${host}</title>${NOTES}${html}`, ms]);
  return { host: `${host}/`, url: `http://${host}/` };
}
const notes = (c, { host }) => c.look(host, "({ began, bar, seen, state: document.readyState })").catch(() => ({}));
const again = async (c) => {
  const view = await c.panel();
  await until(() => view.run("return document.readyState === 'complete'"));
  await view.wait("You stopped this session");
  await view.answer("Let it go on");
  await c.send("Target.closeTarget", { targetId: view.targetId });
};

const WAYS = {
  "an address": (c, url) => [null, { kind: "open", url }],
  "a link": (c, url) => [`<a href="${url}">Go</a>`, "link Go"],
  "a link that is passed on": (c, url) => (c.web.page(`on${n}.example/`, [302, { location: url }, ""]), [`<a href="http://on${n}.example/">Go</a>`, "link Go"]),
  "a form": (c, url) => [`<form action="${url}"><input name=q value=shoes><button>Search</button></form>`, "button Search"],
  "a form that sends": (c, url) => [`<form method=post action="${url}"><input name=q value=shoes><button>Search</button></form>`, "button Search"],
  "a script of the page": (c, url) => [`<button onclick="location.href='${url}'">Go</button>`, "button Go"],
  "a link for a new tab": (c, url) => [`<a target=_blank href="${url}">Go</a>`, "link Go"],
  "a window of the page": (c, url) => [`<button onclick="window.open('${url}')">Go</button>`, "button Go"],
  "a window that comes a moment later": (c, url) => [`<button onclick="setTimeout(()=>window.open('${url}'),250)">Go</button>`, "button Go"],
};
for (const [way, how] of Object.entries(WAYS)) {
  test(`the bar stands as soon as the page begins: ${way}`, T, async () => {
    const c = at();
    const to = slow(c, 5000);
    const [html, what] = how(c, to.url);
    const from = await opened(c, html || "<p>Start</p>");
    const page = await pageOf(c, new URL(from).host + "/");
    const step = c.td.act(html ? { kind: "click", ref: await c.td.ref(what) } : what);
    const t = await until(async () => { const t = await notes(c, to); return t.bar ? t : null; }, 20_000, "the bar");
    console.log(`${way}: ${t.bar - t.began} ms after the page began${t.seen ? `, ${t.bar - t.seen} ms after its first picture` : ""}, ${t.state}`);
    assert.ok(t.bar - t.began <= SOON_MS, JSON.stringify(t));
    await step;
    await page.close();
  });
}

test("the bar stands as soon as the page begins: a link in a tab that Chrome does not let us watch", T, async () => {
  const c = at();
  await c.worker(`globalThis.realAttach = chrome.debugger.attach; chrome.debugger.attach = () => Promise.reject(new Error("Another debugger is already attached"))`);
  try {
    const to = slow(c, 5000);
    // Without the debugger nobody knows from where a page came, so the user is asked about that.
    const first = opened(c, `<a href="${to.url}">Go</a>`);
    const view = await c.panel();
    await view.wait("inside your network");
    await view.answer("Go on");
    await first;
    await c.send("Target.closeTarget", { targetId: view.targetId });
    const step = code(c.td.act({ kind: "click", ref: await c.td.ref("link Go") }));
    const t = await until(async () => { const t = await notes(c, to); return t.bar ? t : null; }, 20_000, "the bar");
    console.log(`not watched: ${t.bar - t.began} ms after the page began, ${t.state}`);
    assert.ok(t.bar - t.began <= SOON_MS, JSON.stringify(t));
    c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
    await step;
  } finally {
    await c.worker("chrome.debugger.attach = realAttach");
  }
});

test("where the first picture itself comes late, the bar comes with it and not at the end", T, async () => {
  const c = at();
  await opened(c, "<p>Start</p>");
  const host = `head${++n}.example`;
  c.web.page(`${host}/late.js`, [200, { "content-type": "text/javascript" }, " ", 2000]);
  c.web.page(`${host}/late.png`, [200, { "content-type": "image/png" }, " ", 6000]);
  c.web.page(`${host}/`, `<!doctype html><title>${host}</title>${NOTES}<script src=/late.js></script><body><script>window.first=Date.now()</script><p>words</p><img src=/late.png>`);
  const step = c.td.act({ kind: "open", url: `http://${host}/` });
  const t = await until(() => c.look(`${host}/`, "window.bar && { first, bar, began, state: document.readyState }").catch(() => null), 20_000, "the bar");
  console.log(`first picture after 2 seconds: ${t.bar - t.first} ms after it`);
  assert.ok(t.first - t.began > 1500 && t.bar - t.first <= SOON_MS && t.state !== "complete", JSON.stringify(t));
  await step;
});

test("a page that never gets ready in time has the bar from its start, and the model sees neither", T, async () => {
  const c = at();
  await opened(c, "<p>Start</p>");
  const to = slow(c, 27_000, `<body style="background:#dde"><h1>Shop</h1>`);
  const step = c.td.act({ kind: "open", url: to.url });
  const t = await until(async () => { const t = await notes(c, to); return t.bar ? t : null; }, 20_000, "the bar");
  console.log(`20 seconds: ${t.bar - t.began} ms`);
  assert.ok(t.bar - t.began <= SOON_MS, JSON.stringify(t));
  const text = JSON.stringify((await step).page);
  const page = await pageOf(c, to.host, { front: false });
  assert.ok(await page.overlay());
  const shot = async () => (await c.td.act({ kind: "picture" })).picture.data;
  try {
    const withIt = await shot();
    await c.worker("await chrome.storage.local.set({showWork:false})");
    await until(async () => !(await page.overlay()), 3000, "it to go");
    const without = await shot();
    assert.equal(await page.run("document.readyState"), "loading", "all of this was while it loads");
    assert.ok(withIt === without, "the picture is the same");
    assert.match(text, /Shop/);
    assert.doesNotMatch(text, /Stop|Touchdown|Thinking/);
  } finally {
    await c.worker("await chrome.storage.local.set({showWork:true})");
  }
  await page.close();
});

test("Stop in the early bar works while the page loads, and nothing is drawn after it", T, async () => {
  const c = at();
  await opened(c, "<p>Start</p>");
  const to = slow(c, 5000);
  const step = code(c.td.act({ kind: "open", url: to.url }));
  await until(async () => (await notes(c, to)).began, 5000, "the page");
  const page = await pageOf(c, to.host);
  const { stop } = await page.shows((o) => o.text, 1500);
  assert.equal(await page.run("document.readyState"), "loading");
  const from = Date.now();
  await page.press(stop.x + 10, stop.y + 10);
  assert.equal(await step, "stopped");
  assert.ok(Date.now() - from < 800, `${Date.now() - from} ms`);
  await until(async () => !(await page.overlay()), 1000, "it to go");
  // The user goes on in this tab, once the debugger has left it.
  await pause(1000);
  const own = slow(c, 1000);
  await page.run(`void (location.href = ${JSON.stringify(own.url)})`);
  await pause(2500);
  const t = await notes(c, own);
  assert.ok(t.began && !t.bar, JSON.stringify(t));
  await page.close();
  await again(c);
});

test("what was on its way to the page when Stop came leaves nothing in the next page", T, async () => {
  const c = at();
  await opened(c, "<p>Start</p>");
  await c.worker(`globalThis.real = chrome.scripting.executeScript;
    chrome.scripting.executeScript = async (o) => { if (o.args?.[0] === "sign" && o.args[1].on) { globalThis.late = (globalThis.late || 0) + 1; await new Promise((d) => setTimeout(d, 1500)); } return real.call(chrome.scripting, o); }`);
  const to = slow(c, 5000);
  const step = code(c.td.act({ kind: "open", url: to.url }));
  await until(async () => (await notes(c, to)).began, 5000, "the page");
  await pause(300);
  await c.worker(`chrome.commands.onCommand.dispatch("stop")`);
  assert.equal(await step, "stopped");
  const own = put(c, `${NOTES}<p>The user's next page</p>`);
  const page = await pageOf(c, to.host);
  await page.run(`void (location.href = ${JSON.stringify(own)})`);
  await pause(2500);
  assert.ok((await c.worker("return late")) > 0);
  assert.equal(await page.run("location.href"), own);
  assert.equal(await page.overlay(), null);
  await c.worker("chrome.scripting.executeScript = real");
  await page.close();
  await again(c);
});

test("a tab that the agent has left gets no bar, also if its page comes late", T, async () => {
  const c = at();
  await opened(c, "<p>Start</p>");
  // Nothing to be seen for a long time: the page has only its head.
  const late = slow(c, 19_000, "<style>p{color:red}");
  await c.td.act({ kind: "open", url: late.url });
  assert.equal((await notes(c, late)).bar, 0, "nothing to draw on yet");
  const other = slow(c, 7000);
  const step = c.td.act({ kind: "open", url: other.url });
  await until(async () => (await notes(c, other)).began, 5000, "the other page");
  await until(async () => (await notes(c, late)).state === "complete", 8000, "the late page");
  await pause(300);
  assert.equal((await notes(c, late)).bar, 0);
  assert.equal((await notes(c, other)).state, "loading", "the agent still waits in the other tab");
  // And it goes somewhere else by itself.
  const next = slow(c, 500);
  await c.look(late.host, `void (location.href = ${JSON.stringify(next.url)})`);
  await until(async () => (await notes(c, next)).state === "complete", 5000, "the next page");
  await pause(300);
  assert.equal((await notes(c, next)).bar, 0);
  const t = await notes(c, other);
  assert.ok(t.bar - t.began <= SOON_MS && t.bar, JSON.stringify(t));
  await step;
});

test("a tab loses the bar as soon as the agent opens an address in another one", T, async () => {
  const c = at();
  const url = await opened(c, "<p>Start</p>");
  const old = await pageOf(c, new URL(url).host + "/", { front: false });
  assert.ok(await old.overlay());
  const host = `silent${++n}.example`;
  c.web.page(`${host}/`, null);
  const step = code(c.td.act({ kind: "open", url: `http://${host}/` }));
  const tabs = await c.worker("return (await chrome.tabs.query({})).length");
  await until(async () => !(await old.overlay()), 2000, `it to go, with ${tabs} tabs`);
  await c.worker(`chrome.commands.onCommand.dispatch("stop")`);
  assert.equal(await step, "stopped");
  await old.close();
  await again(c);
});

test("switched off means off, also in a page that begins", T, async () => {
  const c = at();
  await c.worker("await chrome.storage.local.set({showWork:false})");
  await opened(c, "<p>Start</p>");
  const to = slow(c, 1500);
  await c.td.act({ kind: "open", url: to.url });
  const t = await notes(c, to);
  await c.worker("await chrome.storage.local.set({showWork:true})");
  assert.ok(t.began && !t.bar, JSON.stringify(t));
});

test("a line that breaks after a form says that it may have arrived, and one for a page does not", { timeout: 60_000 }, async () => {
  const c = at();
  c.web.page("*/broken", false);
  const go = async (html, words) => (await opened(c, html), c.td.act({ kind: "click", ref: await c.td.ref(words) }).then((r) => r.text, (e) => e.message));
  assert.match(await go("<form method=post action=/broken><input name=a value=b><button>Next</button></form>", "button Next"), /broke before the answer came\. What was sent may have arrived, so do not send it again/);
  assert.doesNotMatch(await go("<a href=/broken>Next</a>", "link Next"), /may have arrived/);
  // Nothing has arrived where no connection came about.
  assert.doesNotMatch(await go('<form method=post action="http://x.refuses.example/"><input name=a value=b><button>Next</button></form>', "button Next"), /may have arrived/);
});
