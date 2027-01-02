// What the user sees of the agent in a page: the cursor, the edge and the bar with Stop. It must show the truth,
// change nothing for the agent or the page, and be gone afterwards.
import { test, assert, chrome, opened, pause, until } from "./harness.mjs";
import { pageOf } from "./overlay.mjs";
const at = chrome();
const T = { timeout: 120_000 };
const code = (promise) => promise.then((r) => `it worked: ${r.text}`, (e) => e.data?.code || e.message);
const click = async (c, words) => c.td.act({ kind: "click", ref: await c.td.ref(words) });
const host = (url) => new URL(url).host + "/";
const near = (p, x, y, by = 2) => p && Math.abs(p.x - x) <= by && Math.abs(p.y - y) <= by;
const LOG = `<script>window.presses=[];addEventListener("click",(e)=>presses.push([e.clientX,e.clientY,e.target.id]),true)</script>`;
/** A page in front, with our drawing in it. */
async function shown(c, html, options) {
  const url = await opened(c, html, "do it", options);
  const page = await pageOf(c, host(url));
  return Object.assign(page, { url });
}
const again = async (c) => {
  const view = await c.panel();
  await until(() => view.run("return document.readyState === 'complete'"));
  await view.wait("You stopped this session");
  await view.answer("Let it go on");
  await c.send("Target.closeTarget", { targetId: view.targetId });
};

for (const [name, html, zoom] of [
  ["an ordinary one", `<button id=b style="margin:120px 200px;width:90px">Go</button>`],
  ["far down the page", `<div style="height:3000px"></div><button id=b style="width:90px">Go</button><div style="height:2000px"></div>`],
  ["at 200 %", `<div style="height:900px"></div><button id=b style="margin-left:150px;width:90px">Go</button><div style="height:900px"></div>`, 2],
]) {
  test(`the cursor stands on what is pressed: ${name}`, T, async () => {
    const c = at();
    const page = await shown(c, LOG + html);
    if (zoom) await c.worker(`const [t]=(await chrome.tabs.query({})).filter((t)=>t.url?.startsWith(${JSON.stringify(page.url)}));await chrome.tabs.setZoom(t.id,${zoom})`);
    await click(c, "button Go");
    const [[x, y, id]] = await page.run("presses");
    const o = await page.overlay();
    assert.equal(id, "b");
    // The press is in the middle. The cursor stands beside it, still on the button, so that its name can be read.
    const box = await page.run(`(({x,y,width,height})=>({x,y,width,height}))(document.getElementById("b").getBoundingClientRect())`);
    assert.ok(near({ x, y }, box.x + box.width / 2, box.y + box.height / 2), JSON.stringify([x, y, box]));
    assert.ok(near(o.cursor, box.x + box.width * 0.75, box.y + box.height * 0.75), JSON.stringify([o.cursor, box]));
    const [w, h] = await page.run("[document.documentElement.clientWidth, innerHeight]");
    assert.ok(Math.abs(o.edge.width - w) <= 1 && Math.abs(o.edge.height - h) <= 1, `the edge is around the window: ${JSON.stringify([o.edge, w, h])}`);
    if (zoom) await c.worker(`for(const t of await chrome.tabs.query({})) await chrome.tabs.setZoom(t.id,0).catch(()=>{})`);
    await page.close();
  });
}

test("the cursor stands on what is pressed in a frame of another site, inside another one", T, async () => {
  const c = at();
  c.web.page("deep.example/d", `<body style="margin:0"><button id=b style="position:absolute;left:40px;top:30px;width:60px;height:20px" onclick="this.textContent='done'">Deep</button>`);
  c.web.page("inner.example/f", `<body style="margin:0"><iframe src="http://deep.example/d" style="position:absolute;left:50px;top:20px;border:0" width=200 height=100></iframe>`);
  const page = await shown(c, `<body style="margin:0"><iframe src="http://inner.example/f" style="position:absolute;left:300px;top:200px;border:0" width=400 height=200></iframe>`);
  await click(c, "button Deep");
  await c.td.ref("button done");
  const o = await page.overlay();
  assert.ok(near(o.cursor, 300 + 50 + 40 + 45, 200 + 20 + 30 + 15), JSON.stringify(o.cursor));
  await page.close();
});

test("the cursor gets there before the press, and the bar says what happens", T, async () => {
  const c = at();
  const page = await shown(c, `<button id=b style="position:absolute;left:600px;top:80px">Order the big one with everything on it</button>${LOG}`);
  const ref = await c.td.ref("button Order");
  const seen = [];
  const act = c.td.act({ kind: "click", ref }).then(() => (seen.done = true));
  // Both in one look, or a press that comes between two looks would count for the first.
  while (!seen.done) seen.push(await page.overlay().then((o) => [o, o.presses]));
  await act;
  const moving = seen.filter(([o]) => o.moves);
  assert.ok(moving.length, "it moves");
  assert.ok(moving.every(([, n]) => n === 0), "nothing is pressed while it moves");
  assert.equal(moving.at(-1)[0].text, "Clicking “Order the big one with…”");
  assert.ok(seen.some(([o, n]) => n && o.rings), "a ring at the press");
  await page.shows((o) => o.text === "Thinking" && !o.moves);
  await page.close();
});

test("a field that is written into has an outline, and the cursor stands in it", T, async () => {
  const c = at();
  const page = await shown(c, `<div style="height:200px"></div><label>City <input id=i style="margin-left:100px"></label><button>Next</button>`);
  await c.td.act({ kind: "type", ref: await c.td.ref("field City"), text: "Oslo" });
  const o = await page.overlay();
  const box = await page.run(`(({x,y,width,height})=>({x,y,width,height}))(document.getElementById("i").getBoundingClientRect())`);
  assert.ok(o.field && Math.abs(o.field.x - box.x + 3) < 1 && Math.abs(o.field.width - box.width - 6) < 1, JSON.stringify([o.field, box]));
  assert.ok(o.cursor.x > box.x && o.cursor.x < box.x + box.width);
  assert.equal(await page.run(`document.getElementById("i").value`), "Oslo");
  await click(c, "button Next");
  assert.equal((await page.overlay()).field, null);
  await page.close();
});

test("nothing of it is in what the model reads, finds or hears of as new", T, async () => {
  const c = at();
  const page = await shown(c, `<h1>Shop</h1><button onclick="document.getElementById('o').textContent='Shown now'">More</button><p id=o></p>`);
  await page.shows((o) => o.text === "Thinking");
  const clicked = await click(c, "button More");
  const all = [await c.td.read(), JSON.stringify(clicked)].join("\n");
  assert.match(all, /Shown now/);
  assert.doesNotMatch(all, /Stop|Thinking|Clicking|Reading|Touchdown/);
  const found = await c.td.act({ kind: "find", text: "Stop" }).then((r) => JSON.stringify(r), (e) => e.data.code);
  assert.doesNotMatch(found, /button Stop/);
  await page.close();
});

test("the picture for the model is the same as without it", T, async () => {
  const c = at();
  const page = await shown(c, `<body style="background:#dde"><h1>Shop</h1>`);
  await page.shows((o) => o.text === "Thinking");
  const shot = async () => (await c.td.act({ kind: "picture" })).picture.data;
  const withIt = [await shot(), (await c.td.act({ kind: "picture", whole: true })).picture.data];
  assert.equal((await page.overlay()).hidden, false, "it is there again afterwards");
  await c.worker("await chrome.storage.local.set({showWork:false})");
  await until(async () => !(await page.overlay()), 3000, "it to go");
  const without = [await shot(), (await c.td.act({ kind: "picture", whole: true })).picture.data];
  await c.worker("await chrome.storage.local.set({showWork:true})");
  assert.ok(withIt[0] === without[0], "the visible part");
  assert.ok(withIt[1] === without[1], "the whole page");
  await page.shows((o) => o.text);
  await page.close();
});

test("the bar makes room for what the agent presses, and a covered element is still covered", T, async () => {
  const c = at();
  const page = await shown(c, `${LOG}<button id=low style="position:fixed;bottom:18px;left:50%;transform:translateX(-50%);width:160px;height:30px">Next step</button>
    <button id=under style="position:absolute;left:200px;top:200px">Under</button><div style="position:absolute;left:150px;top:150px;width:300px;height:200px;background:#ccc">Cookies?</div>`);
  assert.equal((await page.shows((o) => o.text === "Thinking")).top, true, "a button lay under it");
  await click(c, "button Next step");
  assert.deepEqual((await page.run("presses")).map((p) => p[2]), ["low"]);
  const r = await code(click(c, "button Under"));
  assert.equal(r, "covered");
  await page.close();
});

test("with something below at both sides, a press still arrives", T, async () => {
  const c = at();
  const all = ["top", "bottom"].map((side) => `<button id=${side} style="position:fixed;${side}:18px;left:10%;width:80%;height:30px">At the ${side}</button>`).join("");
  const page = await shown(c, LOG + all);
  for (const side of ["top", "bottom", "top"]) await click(c, `button At the ${side}`);
  assert.deepEqual((await page.run("presses")).map((p) => p[2]), ["top", "bottom", "top"]);
  await page.close();
});

test("Stop in the page stops at once, but only if a hand presses it", T, async () => {
  const c = at();
  const page = await shown(c, `<input id=i autofocus><button onclick="fetch('/hit')">Hit</button>`);
  const waiting = code(c.td.act({ kind: "wait", for: "never", ms: 20_000 }));
  const { stop } = await page.shows((o) => o.text === "Waiting for the page");
  const [x, y] = [stop.x + stop.width / 2, stop.y + stop.height / 2];
  const notices = c.td.of("session/cancel").length;
  // Everything a page can make up.
  await page.run(`(() => {
    const el = document.elementFromPoint(${x}, ${y});
    for (const t of [el, document.documentElement.lastElementChild, document]) for (const type of ["pointerdown","mousedown","pointerup","mouseup","click"]) t.dispatchEvent(new MouseEvent(type, {bubbles:true,composed:true,clientX:${x},clientY:${y}}));
    el.click();
    return el.shadowRoot === null && el.textContent === "" && el.innerHTML === "";
  })()`).then((closed) => assert.equal(closed, true, "the page cannot look into it"));
  await page.madeUp();
  await pause(400);
  assert.equal(c.td.of("session/cancel").length, notices, "a made-up press does nothing");
  await page.run(`document.getElementById("i").focus()`);
  const from = Date.now();
  await page.press(x, y);
  assert.equal(await waiting, "stopped");
  assert.ok(Date.now() - from < 800, `${Date.now() - from} ms`);
  assert.equal(c.td.of("session/cancel").length, notices + 1);
  await until(async () => !(await page.overlay()), 1000, "it to go");
  assert.equal(await page.run("document.activeElement.id"), "i", "the caret stays where it was");
  await page.close();
  await again(c);
});

test("Stop works while the agent is about to press, and then nothing is pressed", T, async () => {
  const c = at();
  const page = await shown(c, `${LOG}<button id=b style="position:absolute;left:30px;top:30px">Hit</button>`);
  const act = code(click(c, "button Hit"));
  const { stop } = await page.shows((o) => o.moves);
  await page.press(stop.x + 10, stop.y + 10);
  assert.equal(await act, "stopped");
  await pause(500);
  assert.deepEqual((await page.run("presses")).filter((p) => p[2] === "b"), []);
  await page.close();
  await again(c);
});

test("Stop is heard also while only the agent's own press counts in the page", T, async () => {
  const c = at();
  const page = await shown(c, `<button>Hit</button>`);
  const { stop } = await page.shows((o) => o.text === "Thinking");
  await c.worker(`const [t]=(await chrome.tabs.query({})).filter((t)=>t.url?.startsWith(${JSON.stringify(page.url)}));
    await chrome.scripting.executeScript({target:{tabId:t.id},func:()=>{const p=globalThis.touchdownPage;p.guard({n:p.numberOf(document.querySelector("button"))})}})`);
  await page.press(stop.x + 10, stop.y + 10);
  await until(async () => !(await page.overlay()), 2000, "it to go");
  await page.close();
  await again(c);
});

test("Stop does not slip away from under the pointer when the words change", T, async () => {
  const c = at();
  const page = await shown(c, `<p>words</p>`);
  const first = await page.shows((o) => o.text === "Thinking");
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: first.stop.x + 5, y: first.stop.y + 10 });
  const open = code(c.td.act({ kind: "open", url: "http://asks.local/" }));
  const then = await page.shows((o) => o.text === "Waiting for your answer in the panel");
  assert.deepEqual(then.stop, first.stop);
  await page.press(first.stop.x + 5, first.stop.y + 10);
  assert.equal(await open, "stopped");
  await page.close();
  await again(c);
});

test("an open question is shown but can only be answered in the panel", T, async () => {
  const c = at();
  const page = await shown(c, `<p>words</p>`);
  const open = code(c.td.act({ kind: "open", url: "http://asks.local/" }));
  const { stop, bar } = await page.shows((o) => o.text === "Waiting for your answer in the panel");
  await page.press(bar.x + 40, bar.y + bar.height / 2);
  await pause(300);
  assert.equal((await page.overlay()).text, "Waiting for your answer in the panel");
  await page.press(stop.x + 10, stop.y + 10);
  assert.equal(await open, "stopped");
  assert.equal(c.td.of("browser/asked").at(-1).answer, "no");
  await page.close();
  await again(c);
});

test("it lies above a dialog of the page, and Stop works there too", T, async () => {
  const c = at();
  const page = await shown(c, `<style>::backdrop{background:#000}</style><dialog id=d style="width:300px;height:200px">Hello <button>Close</button></dialog><button onclick="d.showModal()">Show</button>`);
  await click(c, "button Show");
  const o = await page.shows((x) => x.text === "Thinking" && x.parent === "DIALOG");
  assert.equal(o.backdrop, "none", "the page gives our layer no colour");
  const text = await c.td.read();
  assert.match(text, /Hello/);
  assert.doesNotMatch(text, /Stop|Thinking|Touchdown/, "also there it is not read");
  await page.press(o.stop.x + 10, o.stop.y + 10);
  await until(async () => !(await page.overlay()), 2000, "it to go");
  assert.equal(await page.run("d.open"), true);
  await page.close();
  await again(c);
});

test("strict rules of a page and a right-to-left page change nothing", T, async () => {
  const c = at();
  c.web.page("strict.example/", () => [200, { "content-security-policy": "default-src 'none'; require-trusted-types-for 'script'" }, `<!doctype html><html dir=rtl><title>s</title><button>Go</button>`]);
  await c.td.begin("do it");
  await c.td.act({ kind: "open", url: "http://strict.example/" });
  const page = await pageOf(c, "strict.example/");
  const o = await page.shows((x) => x.text === "Thinking");
  const [w] = await page.run("[innerWidth]");
  assert.ok(Math.abs(o.bar.x + o.bar.width / 2 - w / 2) < 2 && o.bar.height === 36, JSON.stringify(o.bar));
  assert.equal(await page.run("document.documentElement.scrollWidth > innerWidth"), false, "no layout shift");
  await page.close();
});

test("nobody waits where nobody looks, or where movement is not wanted", { timeout: 400_000 }, async () => {
  const c = at();
  const middle = (all) => Math.round(all.sort((a, b) => a - b)[all.length >> 1]);
  // Until the press arrives in the page. Waiting for what it sets off takes longer, and differently long each time.
  const once = async (ref) => {
    const from = Date.now();
    await c.td.act({ kind: "click", ref });
    return (await c.see("window.pressed")) - from;
  };
  /** With and without it by turns, so that a busy computer slows both. The cursor has to travel each time. */
  const costs = async () => {
    const ref = await c.td.ref("button Go");
    const all = { off: [], on: [] };
    for (let i = 0; i < 40; i++) {
      const on = i % 2 === 1;
      await c.worker(`await chrome.storage.local.set({showWork:${on}})`);
      await c.td.act({ kind: "scroll", by: "top" });
      await pause(50);
      all[on ? "on" : "off"].push(await once(ref));
    }
    return { off: middle(all.off), on: middle(all.on), least: Math.min(...all.on) };
  };
  const url = await opened(c, `<button id=b style="position:absolute;left:30px;top:30px" onclick="window.pressed=Date.now();this.style.left=this.style.left==='30px'?'700px':'30px'">Go</button>`);
  const times = { behind: await costs() };
  const page = await pageOf(c, host(url));
  times.front = await costs();
  await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
  times.calm = await costs();
  const o = await page.overlay();
  assert.ok(o.cursor && !o.moves);
  console.log(`until a press, in the middle of twenty: ${JSON.stringify(times)} ms`);
  const more = ({ on, off }) => on - off;
  assert.ok(more(times.behind) < 60 && more(times.calm) < 60, JSON.stringify(times));
  // Measured on 2027-01-01, headless: 270 to 420 ms more in the middle, by how busy the computer is, and 230 to 250 ms
  // for the fastest click. With a second wait of 150 ms it is 365 to 390 ms for the fastest, so that one tells them apart.
  assert.ok(more(times.front) > 150 && more(times.front) < 450, JSON.stringify(times));
  assert.ok(times.front.least - times.front.off < 310, JSON.stringify(times));
  await page.close();
});

test("the label of a button is only text", T, async () => {
  const c = at();
  const page = await shown(c, `${LOG}<button id=b aria-label="<img src=x onerror=alert(1)>">x</button>`);
  const act = click(c, "button <img");
  const o = await page.shows((x) => x.text.startsWith("Clicking “<"));
  await act;
  assert.equal(o.text, "Clicking “<img src=x onerror=aler…”");
  await page.close();
});

async function stopWorker(c) {
  const { targetId } = await c.target((t) => t.type === "service_worker" && t.url.includes(c.id));
  await c.send("Target.closeTarget", { targetId });
}
const ENDS = {
  "the task ends": (c) => c.td.notice("browser/end", { session: "term", task: c.td.task, closed: false }),
  "the user switches it off": (c) => c.worker("await chrome.storage.local.set({showWork:false})"),
  "Touchdown is silent": (c) => void (c.td.alive = false),
  "Touchdown is gone": (c) => c.td.cut(),
  "the worker is stopped by Chrome": stopWorker,
  "the worker is stopped by Chrome and starts again": async (c) => {
    await stopWorker(c);
    await c.panel();
  },
};
const wakes = /^the worker/;
for (const [name, end] of Object.entries(ENDS)) {
  test(`nothing stays in the page: ${name}`, T, async () => {
    const c = at();
    const page = await shown(c, `<p>words</p><button>Go</button>`);
    await click(c, "button Go");
    assert.ok(await page.overlay());
    const before = await page.run("document.documentElement.children.length");
    await end(c);
    await until(async () => !(await page.overlay()), /again$/.test(name) ? 4000 : 12_000, "it to go");
    assert.equal(await page.run("document.documentElement.children.length"), before - 1);
    await pause(500);
    assert.equal(await page.overlay(), null, "and it does not come back");
    if (name === "the task ends") {
      await c.worker(`const [t]=(await chrome.tabs.query({})).filter((t)=>t.url?.startsWith(${JSON.stringify(page.url)}));
        await chrome.scripting.executeScript({target:{tabId:t.id},func:()=>globalThis.touchdownPage.sign({n:1,on:true,text:"late"})})`);
      assert.equal(await page.overlay(), null, "a call that was overtaken draws nothing any more");
    }
    await page.close();
    c.td.alive = true;
    if (wakes.test(name)) {
      await c.panel();
      await pause(1500);
      await c.findWorker();
    }
    await until(() => c.td.hello, 15_000, "the line to Touchdown");
    await c.worker("await chrome.storage.local.set({showWork:true})");
  });
}
