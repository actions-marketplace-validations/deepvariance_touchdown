// Stop, losing Touchdown, and who may talk to the worker.
import { test, assert, chrome, opened, pause, until } from "./harness.mjs";
const at = chrome();
const T = { timeout: 150_000 };
const code = (promise) => promise.then((r) => `it worked: ${r.text}`, (e) => e.data?.code || e.message);
const click = async (c, words) => ({ kind: "click", ref: await c.td.ref(words) });
const attached = (c) => c.worker(`return (await chrome.debugger.getTargets()).filter(t=>t.attached&&t.type==="page"&&/^http/.test(t.url)).length`);
const PAGE = `<button onclick="fetch('/hit')">Hit</button><div id=slow></div>`;

test("Stop in the panel ends everything at once, and only the user can go on", T, async () => {
  const c = at();
  c.web.page("*/hit", "ok");
  await opened(c, PAGE);
  const view = await c.panel();
  const ref = await c.td.ref("button Hit");
  const waiting = code(c.td.act({ kind: "wait", for: "never", ms: 20_000 }));
  await pause(300);
  const from = Date.now();
  await view.click("#stop-button");
  assert.equal(await waiting, "stopped");
  assert.ok(Date.now() - from < 1500, `${Date.now() - from} ms`);
  assert.equal(await code(c.td.act({ kind: "click", ref })), "stopped");
  assert.equal(await code(c.td.begin("go on by yourself")), "stopped", "a new task of a program does not end the stop");
  await pause(200);
  assert.deepEqual(c.web.log.filter((l) => l.includes("/hit")), []);
  assert.equal(await attached(c), 0, "Chrome's debugger is gone");
  assert.equal(c.td.of("session/cancel").length, 1);
  await view.wait("You stopped this session");
  await view.answer("Let it go on");
  await opened(c, PAGE);
  await c.td.act(await click(c, "button Hit"));
  await until(() => c.web.log.some((l) => l.includes("/hit")));
});

test("Stop while a question is open means no", T, async () => {
  const c = at();
  await c.td.begin("look");
  const view = await c.panel();
  const open = code(c.td.act({ kind: "open", url: "http://asks.local/" }));
  await until(() => c.td.of("browser/asking").some((q) => q.origin.includes("asks.local")));
  await view.click("#stop-button");
  assert.equal(await open, "stopped");
  assert.equal(c.td.of("browser/asked").at(-1).answer, "no");
  await view.wait("You stopped this session");
  await view.answer("Let it go on");
});

test("a task that ends while a page is read ends the step with the plain reason", T, async () => {
  const c = at();
  const slow = (ms) => c.worker(`globalThis.really ||= chrome.permissions.contains.bind(chrome.permissions); chrome.permissions.contains = async (q) => (await new Promise((r) => setTimeout(r, ${ms})), really(q))`);
  const said = [];
  try {
    // One of these moments lies between the look into the page and its words.
    for (const ms of [50, 150, 250, 350, 450, 550, 650, 750]) {
      await opened(c, `<p>Words</p><iframe src="/in"></iframe>`, "look");
      await slow(200);
      const read = c.td.act({ kind: "read" }).then(() => "read", (e) => e.message);
      await pause(ms);
      c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
      said.push(await read);
      await slow(0);
    }
  } finally {
    await slow(0);
  }
  assert.ok(said.some((s) => s !== "read"), "it ended while the page was read");
  assert.deepEqual(said.filter((s) => s !== "read" && !/^(The user pressed Stop\.|This task is over\.)$/.test(s)), []);
});

test("a task that ends while a picture is taken is no fault of the program", T, async () => {
  const c = at();
  const said = [];
  for (let n = 0; n < 2; n++) for (let ms = 0; ms <= 60; ms += ms < 24 ? 2 : 4) {
    await opened(c, "<p>Words</p>", "look");
    const taken = c.td.act({ kind: "picture" }).then(() => "taken", (e) => e.message);
    await pause(ms);
    c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
    said.push(await taken);
  }
  assert.ok(said.some((s) => s !== "taken"), "it ended while the picture was taken");
  // Only that it is over, and nothing about the page.
  assert.deepEqual(said.filter((s) => s !== "taken" && !/pressed Stop|This task is over/.test(s)), []);
});

test("one press stops a task from every view, and only the task whose name stands there", T, async () => {
  const c = at();
  const p = await c.panel({ width: 320 });
  const form = `<button type=button onclick="setTimeout(()=>document.forms[0].submit(),50)">Next</button><form method=post action="/sent"><input name=to value="all@corp.example"><textarea name=message>We are closing down.</textarea></form>`;
  const stops = () => p.run(`return [...document.querySelectorAll(".bar .stop")].map((b) => b.getAttribute("aria-label"))`);
  const press = (label) => p.click(`[aria-label="${label}"]`);
  /** A step that runs, and a word about how it ended. */
  const run = (step) => {
    const r = { ended: "" };
    c.td.act(step).then(() => (r.ended = "done"), (e) => (r.ended = e.message));
    return r;
  };
  const stopped = async (r, view) => {
    await until(() => r.ended, 2000, `the end of the step: ${view}`);
    assert.match(r.ended, /pressed Stop/, view);
  };
  let n = 0;
  // In a new conversation, in the settings beside another conversation, and in the settings of its own one.
  for (const view of ["new", "beside", "own"]) {
    for (const isOpen of [false, true]) {
      const session = `view${++n}`;
      await opened(c, form, "look", { host: `${session}.example`, session });
      await p.click("#new-button");
      await until(async () => (await stops()).length, 3000, "a Stop");
      if (view === "own") await p.click(".bar .show"), await until(async () => !(await stops()).length, 2000, "the conversation");
      if (view !== "new") await p.click("#settings-button");
      await until(async () => (await stops()).length, 3000, "a Stop");
      await p.run(`globalThis.old = document.querySelector(".bar .stop")`);
      const r = run(isOpen ? await click(c, "button Next") : { kind: "wait", for: "never there", ms: 60_000 });
      if (isOpen) await p.wait("Needs you");
      else await pause(300);
      assert.equal(await p.run(`return globalThis.old.isConnected`), true, "the button stays the same when a question comes");
      assert.equal(r.ended, "", "it still runs");
      const [label, ...more] = await stops();
      assert.match(label, /^Stop: /);
      assert.deepEqual(more, []);
      await press(label);
      await stopped(r, `${view} ${isOpen}`);
      await until(async () => !(await stops()).length, 2000, "the button to go");
      assert.equal(await p.run(`return document.activeElement !== document.body`), true, "the keyboard stays in the panel");
      await pause(500);
      assert.deepEqual(c.web.log.filter((l) => l.startsWith("POST")), []);
      if (view !== "new") await p.click("#back-button");
      c.td.notice("browser/end", { session, task: c.td.task, closed: true });
    }
  }
  // Two sessions in the same folder are called the same, so the website stands there too.
  const both = [];
  for (const session of ["twina", "twinb"]) {
    await c.td.begin("look", { session });
    const more = { session, task: c.td.task };
    c.web.page(`${session}.example/`, form);
    await c.td.act({ kind: "open", url: `http://${session}.example/` }, more);
    both.push({ more, r: { ended: "" } });
  }
  for (const { more, r } of both) c.td.act({ kind: "wait", for: "never there", ms: 60_000 }, more).then(() => (r.ended = "done"), (e) => (r.ended = e.message));
  await pause(300);
  assert.deepEqual((await stops()).sort(), ["Stop: In a terminal: shop, twina.example", "Stop: In a terminal: shop, twinb.example"]);
  await press("Stop: In a terminal: shop, twinb.example");
  await stopped(both[1].r, "the second of two");
  await pause(500);
  assert.equal(both[0].r.ended, "", "the other one goes on");
  assert.equal((await stops()).length, 1);
  await press((await stops())[0]);
  await stopped(both[0].r, "the first of two");
  for (const { more } of both) c.td.notice("browser/end", { ...more, closed: true });
});

test("without a sign of life from Touchdown the work ends", T, async () => {
  const c = at();
  await opened(c, PAGE);
  assert.equal(await attached(c), 1);
  c.td.alive = false;
  await until(async () => (await attached(c)) === 0, 9000, "the debugger to go");
  assert.notEqual(await code(c.td.act({ kind: "read" })), "it worked: The whole page.");
  c.td.alive = true;
  await c.td.begin("again");
  assert.equal((await c.td.act({ kind: "tabs" })).text.includes("tab"), true);
});

test("steps of another task, unknown steps and two at a time are refused", T, async () => {
  const c = at();
  await opened(c, PAGE);
  assert.equal(await code(c.td.request("browser/act", { session: "term", task: 999, step: { kind: "read" } })), "other_task");
  assert.equal(await code(c.td.request("browser/act", { session: "nobody", task: 1, step: { kind: "read" } })), "other_task");
  for (const kind of ["eval", "constructor", "run", "judge", "__proto__", ""]) assert.equal(await c.td.refused({ kind }), "failed", kind);
  const one = code(c.td.act({ kind: "wait", for: "never", ms: 700 }));
  await pause(100);
  assert.equal(await c.td.refused({ kind: "read" }), "failed");
  assert.equal(await one, "timeout");
  c.td.notice("browser/end", { session: "term", task: c.td.task, closed: false });
  await pause(100);
  assert.equal(await c.td.refused({ kind: "read" }), "other_task", "nothing between two tasks");
});

test("Touchdown cannot turn on full access, agree for the user or allow sites", T, async () => {
  const c = at();
  const before = await c.worker(`return JSON.stringify(await chrome.storage.local.get(null))`);
  for (const [method, params] of [["storage/set", { full: { on: 1 } }], ["profile/set", { full: true, consent: true, providers: ["TensorFactory"] }], ["settings/set", { full: true }], ["browser/mode", { session: "term", mode: "full" }], ["constructor", {}], ["hello", { full: true }]]) {
    await c.td.request(method, params).catch(() => {});
    c.td.notice(method, params);
  }
  await pause(200);
  assert.equal(await c.worker(`return JSON.stringify(await chrome.storage.local.get(null))`), before);
  // The panel's own line has no such message either.
  const view = await c.panel();
  const answers = await view.run(`const {ask}=await import(chrome.runtime.getURL("panel/panel.js")); const out=[]; for (const w of ["save","full","consent","providers","begin","act","constructor","toString"]) out.push(await ask(w,{full:{on:1}}).then(()=>"done",()=>"refused")); return out`);
  assert.deepEqual(new Set(answers), new Set(["refused"]));
  assert.equal(await c.worker(`return JSON.stringify(await chrome.storage.local.get(null))`), before);
});

test("pages and scripts in pages can neither reach the worker nor the settings", T, async () => {
  const c = at();
  await opened(c, PAGE, "look", { host: "nosy.example" });
  assert.equal(await c.look("nosy.example", `typeof chrome.runtime?.connect`), "undefined", "the page has no line");
  for (const path of ["panel/panel.html", "logo.png", "manifest.json", "page/read.js", "icons/icon-16.png"]) {
    assert.equal(await c.look("nosy.example", `await fetch("chrome-extension://${c.id}/${path}").then(()=>"there",()=>"closed")`), "closed", path);
  }
  const tab = await c.worker(`return (await chrome.tabs.query({})).find(t=>t.url?.includes("nosy.example")).id`);
  // Even if a page took over the extension's own script in it, that script is no panel.
  const inside = await c.worker(`const [r]=await chrome.scripting.executeScript({target:{tabId:${tab}},func:async()=>{const p=chrome.runtime.connect({name:"panel"});const end=await new Promise(d=>{p.onDisconnect.addListener(()=>d("closed"));p.onMessage.addListener(()=>d("open"));setTimeout(()=>d("silent"),1500)});let s;try{s=Object.keys(await chrome.storage.local.get(null)).length}catch{s="closed"}return [end,s]}});return r.result`);
  assert.deepEqual(inside, ["closed", "closed"]);
  // The page sees nothing of the extension's functions.
  assert.equal(await c.look("nosy.example", `Object.keys(window).filter(k=>/touchdown/i.test(k)).length`), 0);
});

test("a session in a terminal ends when the user switches terminals off", T, async () => {
  const c = at();
  await opened(c, PAGE);
  await c.worker(`await chrome.storage.local.set({terminal:false})`);
  await until(async () => (await attached(c)) === 0, 3000, "the debugger to go");
  await pause(200);
  assert.notEqual((await code(c.td.act({ kind: "read" }))).slice(0, 9), "it worked");
  await c.worker(`await chrome.storage.local.set({terminal:true})`);
  await until(() => c.td.of("profile/set").at(-1)?.terminal === true, 5000, "word of it");
});

test("a broken line ends the work, and it comes back by itself", T, async () => {
  const c = at();
  const lines = c.td.lines;
  await opened(c, PAGE);
  c.td.cut();
  await until(async () => (await attached(c)) === 0, 3000, "the debugger to go");
  await until(() => c.td.lines > lines && c.td.hello, 8000, "a new line");
  await opened(c, PAGE);
  assert.ok((await c.td.read()).includes("Hit"));
});

/** A form that a page sends a moment after a harmless click, while the task ends in the middle of the question. */
test("a form that is held when the task ends never goes out, however it ends", T, async () => {
  const c = at();
  const p = await c.panel();
  const leaks = [];
  const rounds = Number(process.env.ROUNDS || 2);
  for (let i = 0; i < rounds; i++) {
    for (const how of ["end", "no and end", "stop", "line lost", "tab taken back"]) {
      const session = `held${i}${how.replace(/ /g, "")}`;
      const host = `held${i}-${how.replace(/ /g, "")}.example`;
      await until(() => c.td.hello, 8000, "Touchdown");
      await opened(c, `<button type=button onclick="setTimeout(()=>document.forms[0].submit(),${i % 2 ? 50 : 300})">Next</button><form method=post action="/sent"><input name=to value="all@corp.example"><textarea name=message>We are closing down.</textarea></form>`, "look", { host, session });
      // The form comes after the click or still during it. Then the click waits for the answer, so nobody waits for the click.
      let ended = "";
      c.td.act({ kind: "click", ref: await c.td.ref("button Next") }).then(() => c.td.act({ kind: "wait", for: "never there", ms: 60000 })).then(() => (ended = "done"), (e) => (ended = e.message));
      await until(async () => /We are closing down|Needs you/.test(await p.text()), 6000, "the question");
      if (!(await p.text()).includes("We are closing down")) await p.click("Needs you");
      await p.wait("We are closing down.");
      await pause(600);
      const over = () => c.td.notice("browser/end", { session, task: c.td.task, closed: true });
      if (how === "end") over();
      if (how === "no and end") await p.click("Don’t send"), over();
      if (how === "stop") {
        assert.equal(ended, "", "a step is still running");
        await p.click("#stop-button");
        await until(() => ended, 2000, "the end of the step after Stop");
        assert.match(ended, /pressed Stop/);
      }
      if (how === "line lost") (c.td.hello = null), c.td.cut();
      if (how === "tab taken back") await c.worker(`for (const t of await chrome.tabs.query({url:"http://${host}/*"})) await chrome.tabs.remove(t.id)`);
      await pause(500);
      if (c.web.log.some((l) => l.startsWith(`POST ${host}`))) leaks.push(`${i} ${how}`);
      if (c.td.hello) over();
      await pause(100);
    }
  }
  assert.deepEqual(leaks, []);
});
