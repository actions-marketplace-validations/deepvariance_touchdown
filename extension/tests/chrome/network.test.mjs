// Names of the internet that lead into the user's own network. In these tests 127.0.0.1 is allowed and stands for
// the internet. Names that end in .flip.example are answered from ::1 while the second door is open.
import { test, assert, chrome, put, pause, until } from "./harness.mjs";
const at = chrome({ permissions: ["tabs"] });
const T = { timeout: 150_000 };
const SECRET = "the page of the device";
let panel = null;
const view = async (c) => (panel ||= await c.panel());
const all = (r) => JSON.stringify(r);

/** Runs a step whose question about the network gets this answer. Gives the card and the outcome. */
async function asked(c, step, label) {
  const p = await view(c);
  const running = c.td.act(step).then((r) => r, (e) => ({ code: e.data?.code, words: e.message }));
  // The question of another session stands behind its bar.
  await until(async () => /Is this website inside your network\?|Needs you/.test(await p.text()), 12_000, "a question");
  if (!(await p.text()).includes("Is this website inside")) await p.click("Needs you");
  await p.wait("Is this website inside your network?", 12_000);
  const card = await p.text();
  await p.answer(label);
  return [card, await running];
}
const words = (html) => `<title>${SECRET}</title>${html}`;

test("a name with two addresses, one of them inside, is asked by the address that really answered", T, async () => {
  const c = at();
  const url = put(c, words(SECRET), "both.flip.example");
  await c.td.begin("look");
  assert.ok(all(await c.td.act({ kind: "open", url })).includes(SECRET), "answered from outside");
  await c.td.begin("look");
  await c.web.door.open();
  const [card, r] = await asked(c, { kind: "open", url }, "No");
  assert.match(card, /both\.flip\.example was answered from \[?::1/);
  assert.equal(r.code, "denied");
  assert.ok(!all(r).includes(SECRET), "nothing of the page");
  const list = await c.td.act({ kind: "tabs" });
  assert.ok(!all(list).includes(SECRET), "not its title either");
  await c.web.door.close();
});

test("a redirect to a name or address inside asks, and nothing of the page is given before", T, async () => {
  const c = at();
  c.web.page("go.example/ip", [302, { location: `http://192.168.7.7/` }, ""]);
  c.web.page("go.example/name", [302, { location: "http://device.flip.example/" }, ""]);
  put(c, words(SECRET), "device.flip.example");
  put(c, words(SECRET), "192.168.7.7");
  await c.web.door.open();
  await c.td.begin("look");
  const p = await view(c);
  const running = c.td.act({ kind: "open", url: "http://go.example/ip" }).then((r) => r, (e) => ({ code: e.data.code }));
  await p.wait("Use this address on your own network?");
  await p.answer("No");
  assert.ok(!all(await running).includes(SECRET));
  assert.ok(!c.web.log.some((l) => l.includes("192.168.7.7")), "nothing was sent there");
  const [, r] = await asked(c, { kind: "open", url: "http://go.example/name" }, "No");
  assert.equal(r.code, "denied");
  assert.ok(!all(r).includes(SECRET));
  await c.web.door.close();
});

for (const [how, code] of [["is loaded again", `location.reload()`], ["goes on by script", `location="/two"`], ["goes on by meta refresh", `document.head.append(Object.assign(document.createElement("meta"),{httpEquiv:"refresh",content:"0;url=/two"}))`]]) {
  test(`a name that leads inside only later is found when the page ${how}`, T, async () => {
    const c = at();
    const host = `later${how.length}.flip.example`;
    c.web.page(`${host}/two`, words(SECRET));
    let n = 0;
    c.web.page(`${host}/`, () => [200, {}, `<title>one</title>${n++ ? SECRET : "harmless"}`]);
    await c.td.begin("look");
    assert.ok(all(await c.td.act({ kind: "open", url: `http://${host}/` })).includes("harmless"));
    await c.web.door.open();
    await c.look(host, code);
    await until(() => c.look(host, "document.documentElement.innerText.includes('device')"), 5000, "the page from inside");
    const [, r] = await asked(c, { kind: "read" }, "No");
    assert.ok(r.code === "denied" && !all(r).includes(SECRET), all(r));
    await c.web.door.close();
  });
}

test("a frame that leads inside is left out of texts, search and pictures, also when it goes on by itself", T, async () => {
  const c = at();
  c.web.page("part.flip.example/", `<body style="background:#00f">${SECRET}<button>Reboot</button>`);
  c.web.page("wait.flip.example/", `<body>harmless part<script>addEventListener("message",()=>location="/two")</script>`);
  c.web.page("wait.flip.example/two", `<body>${SECRET}<iframe src="http://deep.flip.example/"></iframe>`);
  c.web.page("deep.flip.example/", `<body>${SECRET} deep`);
  const url = put(c, `<body>The outer page<iframe src="http://part.flip.example/"></iframe><iframe id=w src="http://wait.flip.example/"></iframe>`, "outer.example");
  // Only the first frame is answered from inside.
  c.web.page("part.flip.example/first", "x");
  await c.td.begin("look");
  assert.ok(all(await c.td.act({ kind: "open", url })).includes(SECRET), "from outside it is read as usual");
  await c.web.door.open();
  await c.look("outer.example", `document.getElementById("w").contentWindow.postMessage(1,"*")`);
  await until(() => c.web.log.some((l) => l.includes("deep.flip.example")), 5000, "the frame in the frame");
  await c.look("outer.example", `document.querySelector("iframe").src="http://part.flip.example/?again"`);
  await until(() => c.web.log.some((l) => l.includes("again")), 5000, "the first frame again");
  await pause(400);
  const r = await c.td.act({ kind: "read", from: 0 });
  assert.ok(all(r).includes("The outer page"));
  assert.ok(!all(r).includes(SECRET), all(r));
  assert.ok(!all(await c.td.act({ kind: "find", text: "device" })).includes(SECRET));
  assert.ok((await c.td.act({ kind: "picture" })).picture.data.length > 100);
  await c.web.door.close();
});

test("an answer without an address is asked about, but not one that a website keeps itself", T, async () => {
  const c = at();
  await c.td.begin("look");
  c.web.page("files.example/sw.js", [200, { "content-type": "text/javascript" }, "oninstall=()=>skipWaiting();onactivate=(e)=>e.waitUntil(clients.claim());onfetch=(e)=>e.request.mode==='navigate'&&e.respondWith(new Response('kept words',{headers:{'content-type':'text/html'}}))"]);
  c.web.page("files.example/", `<script>navigator.serviceWorker.register("/sw.js").then(()=>navigator.serviceWorker.ready).then(()=>document.title="ready")</script>first`);
  await c.td.act({ kind: "open", url: "http://files.example/" });
  await until(() => c.look("files.example", "document.title==='ready'"));
  // A new tab knows nothing from before. Over http the name is not proven, so this one asks.
  const [card, r] = await asked(c, { kind: "open", url: "http://files.example/" }, "Go on");
  assert.match(card, /Chrome does not tell from where files\.example was answered/);
  assert.ok(all(r).includes("kept words"));
  assert.ok(all(await c.td.act({ kind: "read" })).includes("kept words"), "asked once");
});

test("a page of the user from before is read, and what comes later is checked", T, async () => {
  const c = at();
  put(c, words("My own words"), "mine.flip.example");
  await c.send("Target.createTarget", { url: "http://mine.flip.example/" });
  await c.worker(`await chrome.storage.local.set({openTabs:true})`);
  await c.td.begin("look");
  const { page } = await c.td.act({ kind: "tabs" });
  const tab = page.find((p) => p.origin === "http://mine.flip.example").text.split(" ")[0];
  assert.ok(all(await c.td.act({ kind: "use", tab })).includes("My own words"));
  c.web.page("mine.flip.example/", words(SECRET));
  await c.web.door.open();
  await c.look("mine.flip.example", "location.reload()");
  await until(() => c.look("mine.flip.example", "document.body.innerText.includes('device')"));
  const [, r] = await asked(c, { kind: "read" }, "No");
  assert.ok(r.code === "denied" && !all(r).includes(SECRET));
  await c.web.door.close();
  // It goes on to a page that has no address: the start was the user's, this is not.
  await c.td.begin("look", { session: "other" });
  c.web.page("files.example/sw.js", [200, { "content-type": "text/javascript" }, "oninstall=()=>skipWaiting();onactivate=(e)=>e.waitUntil(clients.claim());onfetch=(e)=>e.request.mode==='navigate'&&e.respondWith(new Response('kept words',{headers:{'content-type':'text/html'}}))"]);
  put(c, "start", "start.example");
  await c.send("Target.createTarget", { url: "http://start.example/" });
  await until(() => c.look("start.example", "document.body.innerText"), 5000).catch(() => {});
  const name = (await c.td.act({ kind: "tabs" })).page.find((p) => p.origin === "http://start.example").text.split(" ")[0];
  await c.td.act({ kind: "use", tab: name });
  await c.look("start.example", "location='http://files.example/other'");
  await until(() => c.look("files.example/other", "document.body.innerText.includes('kept words')"));
  assert.equal((await asked(c, { kind: "read" }, "No"))[1].code, "denied");
  c.td.notice("browser/end", { session: "other", task: c.td.task, closed: true });
  await c.worker(`await chrome.storage.local.set({openTabs:false})`);
});

test("the page that comes with open, use and clicks has the same rules as reading", T, async () => {
  const c = at();
  put(c, "<body>frame words", "part.example");
  const html = `<label>Password <input type=password value=hunter-made-up></label><label>Card number <input autocomplete=cc-number value=4111111111111111></label><label>Code <input autocomplete=one-time-code value=982451></label><p>open words</p><iframe src="http://part.example/"></iframe><a href="/next">Next</a>`;
  const url = put(c, html, "form.example");
  c.web.page("form.example/next", `<title>n</title>${html.replace("Next", "Third")}`);
  await c.td.begin("look");
  const first = await c.td.act({ kind: "open", url });
  const second = await c.td.act({ kind: "click", ref: await c.td.ref("link Next") });
  const third = await c.td.act({ kind: "use", tab: first.tab });
  for (const [how, r] of Object.entries({ open: first, click: second, use: third })) {
    for (const s of ["hunter-made-up", "4111", "982451"]) assert.ok(!all(r).includes(s), `${how}: ${s}`);
    assert.ok(r.page.some((p) => p.origin === "http://form.example" && p.text.includes("open words")), how);
    assert.ok(r.page.some((p) => p.origin === "http://part.example" && p.text.includes("frame words")), `${how}: ${all(r)}`);
  }
  // No to the question about the network gives nothing, also after a click that leads there.
  put(c, words(`${SECRET}<script>alert("${SECRET}")</script>`), "click.flip.example");
  await c.td.act({ kind: "open", url: put(c, `<a href="http://click.flip.example/">Go</a>`) });
  await c.web.door.open();
  const [, r] = await asked(c, { kind: "click", ref: await c.td.ref("link Go") }, "No");
  assert.ok(!all(r).includes(SECRET), all(r));
  await c.web.door.close();
});

test("what a frame of another website does later is held like what the page does", T, async () => {
  const c = at();
  c.web.page("inner.example/", `<body>one<script>addEventListener("message",()=>location="/two")</script>`);
  c.web.page("inner.example/two", `<body>two <button type=button onclick="document.forms[0].submit()">Next</button><form method=post action="http://inner.example/sent"><label>To <input name=to value="all@corp.example"></label><textarea name=message aria-label=Message>We are closing down.</textarea></form>`);
  c.web.page("inner.example/sent", "sent");
  await c.td.begin("look around");
  await c.td.act({ kind: "open", url: put(c, `<iframe width=500 height=300 src="http://inner.example/"></iframe>`, "around.example") });
  await c.look("around.example", `document.querySelector("iframe").contentWindow.postMessage(1,"*")`);
  await until(() => c.web.log.some((l) => l.includes("inner.example/two")));
  await pause(400);
  const p = await view(c);
  const running = c.td.act({ kind: "click", ref: await c.td.ref("button Next") }).then((r) => r, (e) => ({ code: e.data?.code }));
  await p.wait("We are closing down.");
  assert.ok(!c.web.log.some((l) => l.includes("/sent")), "not before the answer");
  await p.answer("Don’t send");
  await running;
  assert.ok(!c.web.log.some((l) => l.includes("/sent")));
});

test("one answer from inside is not forgotten when the next one comes from outside", T, async () => {
  const c = at();
  c.web.page("twice.flip.example/in", SECRET);
  c.web.page("twice.flip.example/out", "ordinary");
  await c.web.door.open();
  await c.td.begin("look");
  const url = put(c, `<body>outer<iframe src="http://twice.flip.example/in"></iframe><script>addEventListener("message",()=>document.body.append(Object.assign(document.createElement("iframe"),{src:"http://twice.flip.example/out"})))</script>`, "holder.example");
  await c.td.act({ kind: "open", url });
  await c.web.door.close();
  await c.look("holder.example", `postMessage(1,"*")`);
  await until(() => c.web.log.some((l) => l.includes("twice.flip.example/out")));
  await pause(300);
  assert.ok(!all(await c.td.act({ kind: "read", from: 0 })).includes(SECRET));
});

test("what happened while no task ran is not taken for known", T, async () => {
  const c = at();
  let n = 0;
  c.web.page("pause.flip.example/", () => [200, {}, n++ ? SECRET : "harmless"]);
  await c.td.begin("look");
  assert.ok(all(await c.td.act({ kind: "open", url: "http://pause.flip.example/" })).includes("harmless"));
  c.td.notice("browser/end", { session: "term", task: c.td.task });
  await pause(500);
  await c.td.begin("go on");
  assert.ok(all(await c.td.act({ kind: "read" })).includes("harmless"), "the same page is known still");
  c.td.notice("browser/end", { session: "term", task: c.td.task });
  await pause(500);
  await c.web.door.open();
  await c.look("pause.flip.example", "location.reload()");
  await until(() => c.look("pause.flip.example", "document.body.innerText.includes('device')"));
  await c.web.door.close();
  await c.td.begin("go on");
  const [card, r] = await asked(c, { kind: "read" }, "No");
  assert.match(card, /Chrome does not tell from where/);
  assert.ok(!all(r).includes(SECRET));
});

test("a new tab that a page opens is fetched once, and only when somebody watches from where", T, async () => {
  const c = at();
  c.web.page("*/calm", "calm words");
  put(c, words(SECRET), "pop.flip.example");
  const url = put(c, `<a target=_blank href="http://calm.example/calm?1">One</a><button onclick="window.open('http://calm.example/calm?2')">Two</button><a target=_blank href="http://pop.flip.example/?3">Three</a><button onclick="window.open('http://pop.flip.example/?4')">Four</button><form target=_blank method=post action="http://pop.flip.example/?5"><input type=hidden name=a value=b><button>Five</button></form>`, "opener.example");
  await c.td.begin("look", { session: "tabs" });
  await c.td.act({ kind: "open", url });
  for (const [w, n] of [["link One", 1], ["button Two", 2]]) {
    const r = await c.td.act({ kind: "click", ref: await c.td.ref(w) });
    assert.ok(all(r).includes("calm words"), all(r));
    assert.equal(c.web.log.filter((l) => l.includes(`calm?${n}`)).length, 1, w);
    await c.td.act({ kind: "close", tab: r.tab });
    await c.td.act({ kind: "use", tab: "t1" });
  }
  await c.web.door.open();
  for (const w of ["link Three", "button Four", "button Five"]) {
    await c.td.begin("look", { session: "tabs" });
    await c.td.act({ kind: "use", tab: "t1" });
    const [, r] = await asked(c, { kind: "click", ref: await c.td.ref(w) }, "No");
    assert.ok(!all(r).includes(SECRET), `${w}: ${all(r)}`);
  }
  await c.web.door.close();
});
