// What happens on ordinary bad days: Chrome ends, the computer sleeps, the network is gone, the user closes things.
// Nothing may hang without a word, and nothing may be done twice.
import { execFileSync } from "node:child_process";
import { test, assert, start, pause, until } from "./harness.mjs";
const T = { timeout: 150_000 };
const never = () => new Promise(() => {});
const run = (name, options, f) =>
  test(name, T, async () => {
    const c = await start({ permissions: ["tabs"], ...options, storage: { terminal: false, ...options.storage }, host: { ...options.host, on: { "session/prompt": never, "session/load": ({ session }) => (c.td.update(session, { kind: "user", text: "Send it once" }), { session, mode: "auto", model: c.td.info.model, folder: null }), ...options.host?.on } } });
    try {
      await f(c, await c.panel(options.view));
      assert.deepEqual(c.errors.filter((e) => !options.known?.test(e)), []);
    } finally {
      await c.stop();
    }
  });
const ready = (p) => until(() => p.run(`return document.getElementById("box")?.checkVisibility()`), 8000, "the box to write in");
/** Whether the sign can be seen, in a tab that somebody looks at. */
async function signSeen(c, part) {
  const { targetId } = await c.target((t) => t.type === "page" && t.url.includes(part));
  await c.send("Target.activateTarget", { targetId });
  const s = await c.attach(targetId);
  try {
    const { root } = await c.send("DOM.getDocument", { depth: -1, pierce: true }, s);
    const find = (n, up) => (n.nodeValue === "Stop" ? up : [...(n.children || []), ...(n.shadowRoots || [])].reduce((f, x) => f || find(x, n), null));
    const box = find(root, null);
    if (!box) return false;
    const { object } = await c.send("DOM.resolveNode", { nodeId: box.nodeId }, s);
    return Number((await c.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function(){return getComputedStyle(this).opacity}", returnByValue: true }, s)).result.value) > 0;
  } finally {
    await c.send("Target.detachFromTarget", { sessionId: s });
  }
}
const prompts = (c) => c.td.of("session/prompt");

/** A task in the panel that has opened a page with a button, which sends something. */
async function task(c, p, words = "Send it once") {
  await ready(p);
  await p.type(words);
  await p.key("Enter", 13);
  const n = prompts(c).length;
  await until(() => prompts(c).length > n || prompts(c).length === 1, 5000, "the task");
  const s = prompts(c).at(-1).session;
  c.web.page("*/sent", "ok");
  c.web.page("work.example/", `<title>Work</title><button onclick="fetch('/sent',{method:'POST'});this.textContent='gone'">Next</button><p>words</p>`);
  await c.td.request("browser/begin", { session: s, task: 1, terminal: false, project: "", mode: "auto", model: c.td.info.model, request: [words] });
  Object.assign(c.td, { session: s, task: 1 });
  await c.td.act({ kind: "open", url: "http://work.example/" });
  c.td.update(s, { kind: "step", step: 1, title: "Opened work.example" });
  c.td.update(s, { kind: "step_end", step: 1, title: "Opened work.example", ok: true });
  return s;
}
const sent = (c) => c.web.log.filter((l) => l.includes("/sent")).length;
const groups = (c) => c.worker("return (await chrome.tabGroups.query({})).map((g)=>g.title)");
const goesOn = async (c, p, n) => {
  await p.answer("Go on");
  await until(() => prompts(c).length === n + 1, 8000, "the next task");
  assert.equal(prompts(c).at(-1).text, "Go on.");
};

run("Chrome ends in the middle of a task and is opened again", {}, async (c, p) => {
  const s = await task(c, p);
  await c.td.act({ kind: "click", ref: await c.td.ref("button Next") });
  assert.equal(sent(c), 1);
  await c.restart();
  const again = await c.panel();
  await again.wait("Touchdown was interrupted", 12_000);
  await again.wait("Send it once");
  assert.equal(c.td.of("session/load").at(-1).session, s);
  await pause(1500);
  assert.equal(prompts(c).length, 1, "nothing goes on by itself");
  assert.equal(sent(c), 1, "nothing is sent twice");
  await goesOn(c, again, 1);
});

run("the computer sleeps and wakes up, and the work goes on", {}, async (c, p) => {
  await task(c, p);
  // Everything stands still, Touchdown and all processes of this Chrome.
  const all = execFileSync("ps", ["-axo", "pid=,ppid="]).toString().trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const mine = [c.pid];
  for (let i = 0; i < mine.length; i++) mine.push(...all.filter(([, up]) => up === mine[i]).map(([pid]) => pid));
  c.td.alive = false;
  const signalAll = (signal) => mine.forEach((pid) => {
    try {
      process.kill(pid, signal);
    } catch (e) {
      if (e.code !== "ESRCH") throw e; // One of Chrome's helpers has just ended by itself.
    }
  });
  signalAll("SIGSTOP");
  await pause(9000);
  signalAll("SIGCONT");
  await pause(700);
  c.td.alive = true;
  assert.ok((await c.td.read()).includes("words"), "the same task still works");
  assert.ok(!(await p.text()).includes("stopped answering"));
});

run("the network is gone", {}, async (c, p) => {
  await task(c, p);
  c.web.page("off.example/", () => [200, {}, ""]);
  const s = c.td.session;
  // The page cannot be reached: the step says so, and the task may go on.
  const e = await c.td.act({ kind: "open", url: "https://off.example/" }).then((r) => r.text, (x) => `${x.data.code}: ${x.message}`);
  assert.match(e, /^failed: off\.example could not be reached/);
  // The model cannot be reached: one cause, one button.
  c.td.fail("no", "offline");
  await p.wait("No connection to the model");
  await p.wait("Example AI cannot be reached. Check your internet connection, then go on.");
  assert.equal(await p.run(`return document.querySelectorAll("[role=alert]").length`), 1);
  assert.ok(s);
  await goesOn(c, p, 1);
});

run("Chrome stops the worker in the middle of a task", {}, async (c, p) => {
  await task(c, p);
  await c.td.act({ kind: "click", ref: await c.td.ref("button Next") });
  const { targetInfos } = await c.send("Target.getTargets");
  await c.send("Target.closeTarget", { targetId: targetInfos.find((t) => t.type === "service_worker" && t.url.includes(c.id)).targetId });
  await p.wait("Touchdown was interrupted", 12_000);
  await c.findWorker();
  await until(async () => (await groups(c)).every((g) => g === "Touchdown"), 4000, "the name of the group");
  await pause(1200);
  assert.deepEqual([prompts(c).length, sent(c)], [1, 1]);
  assert.equal(await c.worker("return chrome.action.getBadgeText({})"), "");
  await goesOn(c, p, 1);
});

run("the user closes the tab of the agent, before a step and during one", {}, async (c, p) => {
  await task(c, p);
  const close = () => c.worker(`for (const t of await chrome.tabs.query({url:"http://work.example/*"})) await chrome.tabs.remove(t.id)`);
  const ref = await c.td.ref("button Next");
  await close();
  assert.match(await c.td.refused({ kind: "click", ref }), /gone|stale/);
  await c.td.act({ kind: "open", url: "http://work.example/" });
  const waits = c.td.refused({ kind: "wait", for: "never there", ms: 20_000 });
  await pause(500);
  await close();
  assert.match(await Promise.race([waits, pause(5000).then(() => "it hangs")]), /gone/);
  assert.equal(sent(c), 0);
  // The task itself is not over, and a new tab is no problem.
  assert.ok((await c.td.act({ kind: "open", url: "http://work.example/" })).page.length);
  assert.ok((await p.text()).includes("Opened work.example"));
});

run("two windows have their own conversations, and the tab opens in the window of its task", {}, async (c, p) => {
  const s = await task(c, p);
  const two = await c.panel();
  await two.wait("Opened work.example"); // It shows what is going on.
  await two.click("#new-button");
  await two.wait("What should we do?");
  await two.type("Another task");
  await two.key("Enter", 13);
  await until(() => prompts(c).length === 2);
  const other = prompts(c)[1].session;
  assert.notEqual(other, s);
  c.td.update(other, { kind: "text", text: "Only over there" });
  await two.wait("Only over there");
  assert.ok(!(await p.text()).includes("Only over there"));
  await p.wait("Another task"); // A bar tells of the other one.
  // The tab opens in the window of the task, also when another one is in front.
  const win = await c.worker("return (await chrome.windows.create({url:'about:blank',focused:false})).id");
  const r = await c.td.act({ kind: "open", url: "http://work.example/" });
  assert.ok(r.tab);
  assert.equal(await c.worker(`return (await chrome.tabs.query({windowId:${win}})).length`), 1);
});

run("the panel is closed while a task runs, and opened again", {}, async (c, p) => {
  const s = await task(c, p);
  await c.send("Target.closeTarget", { targetId: p.targetId });
  await pause(300);
  assert.ok((await c.td.read()).includes("words"), "the work goes on");
  assert.equal(await c.worker("return chrome.action.getBadgeText({})"), "…");
  c.td.update(s, { kind: "text", text: "All of it is done." });
  c.td.finish({ outcome: "finished" });
  await until(async () => (await c.worker("return chrome.action.getBadgeText({})")) === "✓", 3000, "the sign that it is done");
  assert.match(await c.worker("return chrome.action.getTitle({})"), /done/);
  const again = await c.panel();
  await again.wait("All of it is done.");
  await until(async () => (await c.worker("return chrome.action.getBadgeText({})")) === "", 3000, "seen");
});

run("a conversation of 300 messages stays quick", {}, async (c, p) => {
  const s = await task(c, p);
  for (let i = 0; i < 300; i++) {
    c.td.update(s, i % 2 ? { kind: "text", text: `Answer ${i}\n\n- one\n- **two** with \`code\`\n\n${"Some more words here. ".repeat(12)}` } : { kind: "user", text: `Message ${i}` });
    if (i % 2) c.td.update(s, { kind: "text_end" });
  }
  await p.wait("Answer 299", 15_000);
  const cost = await p.run(`const m=await import(chrome.runtime.getURL("panel/panel.js"));m.draw();const n=performance.now();for(let i=0;i<20;i++)m.draw();return (performance.now()-n)/20`);
  // Typing while an answer comes in.
  let on = true;
  const stream = (async () => { while (on) c.td.update(s, { kind: "text", text: "word " }), await pause(20); })();
  await pause(300);
  const late = [];
  for (const l of "typing goes on") {
    const n = Date.now();
    await p.run(`document.getElementById("text").focus()`);
    await c.send("Input.insertText", { text: l }, p.session);
    late.push(Date.now() - n);
  }
  on = false;
  await stream;
  assert.equal(await p.run(`return document.getElementById("text").value`), "typing goes on");
  late.sort((a, b) => a - b);
  console.log(`one drawing ${cost.toFixed(1)} ms, a letter ${late[7]} ms, the slowest ${late.at(-1)} ms`);
  assert.ok(cost < 25, `one drawing takes ${cost} ms`);
  assert.ok(late[7] < 100, `a letter takes ${late[7]} ms`);
});

run("a page and a conversation in another language, from right to left", {}, async (c, p) => {
  const s = await task(c, p, "لخص هذه الصفحة");
  c.web.page("arabic.example/", `<html lang=ar dir=rtl><title>متجر</title><h1>أهلا بكم</h1><p>السعر 45 درهم</p><button onclick="document.title='pressed'">التالي</button><input aria-label="الاسم"><a href="/x">اقرأ المزيد</a>`);
  const r = await c.td.act({ kind: "open", url: "http://arabic.example/" });
  assert.ok(JSON.stringify(r).includes("أهلا بكم"));
  await c.td.act({ kind: "click", ref: await c.td.ref("التالي") });
  assert.equal(await c.look("arabic.example", "document.title"), "pressed");
  await c.td.act({ kind: "type", ref: await c.td.ref("الاسم"), text: "مرحبا" });
  assert.equal(await c.look("arabic.example", "document.querySelector('input').value"), "مرحبا");
  c.td.update(s, { kind: "text", text: "- السعر **45** درهم\n- أهلا" });
  await p.wait("أهلا");
  const dir = await p.run(`return [".me",".say ul",".step"].map((q)=>getComputedStyle(document.querySelector(q)).direction)`);
  assert.deepEqual(dir, ["rtl", "rtl", "ltr"]);
});

run("zoom of 200 percent, in the page and in the panel", { view: { width: 200, height: 350 } }, async (c, p) => {
  await task(c, p);
  await c.worker(`const [t]=await chrome.tabs.query({url:"http://work.example/*"});await chrome.tabs.setZoom(t.id,2)`);
  await c.td.act({ kind: "click", ref: await c.td.ref("button Next") });
  assert.equal(await c.look("work.example", "document.querySelector('button').textContent"), "gone");
  const fits = () => p.run(`return [document.documentElement.scrollWidth<=innerWidth,[...document.querySelectorAll("button,textarea,input")].filter((e)=>e.checkVisibility()).every((e)=>{const r=e.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1})]`);
  assert.deepEqual(await fits(), [true, true], "working");
  c.td.finish({ outcome: "finished" });
  await p.wait("Done");
  await p.click("#settings-button");
  await p.wait("Full access");
  assert.deepEqual(await fits(), [true, true], "settings");
});

run("every control has a name for screen readers", { host: { on: {} } }, async (c, p) => {
  const nameless = async (where) => {
    const { nodes } = await c.send("Accessibility.getFullAXTree", {}, p.session);
    const bad = nodes.filter((n) => !n.ignored && /^(button|link|textbox|searchbox|checkbox|switch|menuitem|menuitemradio|combobox|image|alertdialog)$/.test(n.role?.value) && !n.name?.value?.trim());
    assert.deepEqual(bad.map((n) => n.role.value), [], where);
    return nodes.filter((n) => !n.ignored).map((n) => `${n.role?.value} ${n.name?.value || ""}`);
  };
  await task(c, p);
  const all = await nameless("working");
  for (const w of ["button Stop", "button Settings", "button New conversation", "log Conversation"]) assert.ok(all.includes(w), w);
  await p.click("#model-button");
  await p.wait("Model Two");
  await nameless("menu");
  await p.key("Escape", 27);
  await p.click("#settings-button");
  assert.ok((await nameless("settings")).includes("switch Full access"));
  await p.click("Advanced");
  await nameless("advanced");
  await p.click("#back-button");
  await p.click("Models");
  await p.wait("Ollama");
  await nameless("models");
  await p.click("Ollama");
  assert.ok((await nameless("provider")).some((x) => x.startsWith("textbox Address")));
});

run("the extension is updated while a task runs", { known: /Extension context invalidated/ }, async (c, p) => {
  await task(c, p);
  // Chrome tells of the new version. In the middle of a task nothing happens.
  await c.worker("chrome.runtime.onUpdateAvailable.dispatch?.({version:'9'})");
  await pause(500);
  assert.ok((await c.td.read()).includes("words"));
  // Somebody loads it anew all the same. Chrome switches unpacked extensions off then, unless this is on.
  const s = await c.attach((await c.send("Target.createTarget", { url: "chrome://extensions/", background: true })).targetId);
  await until(() => c.evaluate(s, "return !!chrome.developerPrivate"), 4000, "Chrome's page for extensions");
  await c.evaluate(s, "await chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true})");
  await c.worker("setTimeout(()=>chrome.runtime.reload(),50)");
  await pause(2500);
  await c.findWorker();
  const again = await c.panel();
  await again.wait("Touchdown was interrupted", 12_000);
  assert.equal(prompts(c).length, 1);
  await until(async () => (await groups(c)).every((g) => g === "Touchdown"), 4000, "the name of the group");
  await until(async () => !(await signSeen(c, "work.example")), 12_000, "the sign to go");
  await goesOn(c, again, 1);
});

run("Touchdown is updated while Chrome is open", {}, async (c, p) => {
  await ready(p);
  const seen = [];
  await p.run(`globalThis.seen=[];new MutationObserver(()=>seen.push(document.body.innerText)).observe(document.body,{subtree:true,childList:true,attributes:true})`);
  c.td.info = { ...c.td.info, touchdown: "0.17.0" };
  c.td.cut();
  // Somebody types and sends in this very moment.
  await p.type("Look at something");
  await p.key("Enter", 13);
  await until(() => prompts(c).length === 1, 10_000, "the task, once Touchdown is back");
  seen.push(...(await p.run("return seen")));
  assert.ok(!seen.some((t) => /not running|interrupted|lost|One moment/.test(t)), "no word of an error");
  await p.click("#settings-button");
  await p.wait("Connected to Touchdown 0.17.0");
});

run("Touchdown stays away: it says so, and comes back by itself", {}, async (c, p) => {
  await task(c, p);
  c.td.away = true;
  c.td.cut();
  await p.wait("Touchdown was interrupted");
  await p.wait("Touchdown is not running", 14_000);
  assert.equal(await p.run(`return document.querySelectorAll("[role=alert]").length`), 1, "one cause, one card");
  c.td.away = false;
  await p.answer("Check again");
  await p.wait("Touchdown was interrupted", 12_000);
  await goesOn(c, p, 1);
});

run("the extension is removed", {}, async (c, p) => {
  await task(c, p);
  assert.ok(await signSeen(c, "work.example"));
  await pause(10_000);
  assert.ok(await signSeen(c, "work.example"), "it stays while the task runs");
  let ended = false;
  c.td.ended = () => (ended = true);
  await c.send("Extensions.uninstall", { id: c.id });
  await until(() => ended, 5000, "the end of Touchdown's line");
  await until(async () => !(await signSeen(c, "work.example")), 12_000, "the sign to go");
  assert.equal(await c.look("work.example", "document.querySelector('p').textContent"), "words", "the page stays usable");
  assert.ok(p);
});

for (const consent of [null, { agreed: 1 }]) {
  run(`nothing is put into the page in front without a task, ${consent ? "after" : "before"} the consent`, { storage: { consent } }, async (c, p) => {
    c.web.page("front.example/", "<title>Front</title><p>words</p>");
    await c.send("Target.createTarget", { url: "http://front.example/" });
    await c.look("front.example", "1");
    await pause(1500);
    if (consent) await p.wait("Summarise this page");
    const [r] = await c.worker(`const [t]=await chrome.tabs.query({url:"http://front.example/*"});return chrome.scripting.executeScript({target:{tabId:t.id},func:()=>[typeof globalThis.touchdownPage,document.documentElement.children.length]})`);
    assert.deepEqual(r.result, ["undefined", 2]);
  });
}

run("by keyboard only: a task, a question, a setting", { host: { on: {} } }, async (c, p) => {
  await ready(p);
  const here = () => p.run(`const e=document.activeElement;return e.getAttribute("aria-label")||(e.labels?.[0]||e).innerText||e.id`);
  const go = async (to, max = 30) => {
    for (let i = 0; i < max; i++) {
      if ((await here()).trim().startsWith(to)) return;
      await p.key("Tab", 9);
    }
    assert.fail(`${to} is not reached by Tab`);
  };
  const space = async () => {
    for (const type of ["keyDown", "keyUp"]) await c.send("Input.dispatchKeyEvent", { type, key: " ", code: "Space", windowsVirtualKeyCode: 32, ...(type === "keyDown" ? { text: " " } : {}) }, p.session);
  };
  assert.equal(await p.run("return document.activeElement.id"), "text", "one can write at once");
  const s = await task(c, p);
  c.web.page("work.example/", `<title>Work</title><form method=post action="/sent"><input name=to aria-label=To value="a@b.example"><textarea name=message aria-label=Message>Hello there</textarea><button>Send message</button></form>`);
  await c.td.act({ kind: "open", url: "http://work.example/" });
  const done = c.td.act({ kind: "click", ref: await c.td.ref("button Send message") });
  await p.wait("Send this message?");
  await pause(600);
  await go("Send");
  await p.key("Enter", 13);
  await done;
  await until(() => c.web.log.includes("POST work.example/sent to=a%40b.example&message=Hello+there"), 3000, "the message");
  c.td.update(s, { kind: "text", text: "Sent." });
  c.td.finish({ outcome: "finished" });
  await p.wait("Done");
  await go("Settings");
  await p.key("Enter", 13);
  await p.wait("Full access");
  await go("Use tabs I already have open");
  await space();
  await until(async () => (await c.worker("return (await chrome.storage.local.get('openTabs')).openTabs")) === true, 2000, "the switch");
  await go("Full access");
  await space();
  await p.wait("Turn on full access?");
  await p.key("Enter", 13);
  await pause(300);
  assert.ok(!(await c.worker("return (await chrome.storage.local.get('full')).full")), "Enter on a card that has just come leaves it off");
  await go("Back");
  await p.key("Enter", 13);
  assert.equal(await p.run("return document.activeElement.id"), "text");
});
