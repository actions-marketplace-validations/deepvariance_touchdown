// Between two steps the user may send a form in the tab of the agent. Only a press on what sends it counts for that,
// never one on plain words, and one press is good for one form. FULL=1 takes every time with everything else.
import { test, assert, chrome, pause, until, start } from "./harness.mjs";
const at = chrome();
const HOST = "hand.example";
const posts = (c) => c.web.log.filter((l) => l.startsWith("POST"));
const FORMS = {
  "a payment": `<p>Total: 249.00 EUR</p><input name=name aria-label=Name value=Ana id=field><input type=hidden name=price value=249><button id=own>Pay now</button>`,
  "a message": `<input name=to aria-label=To value="dana@corp.example" id=field><textarea name=m id=area aria-label=Message>Here are the prices</textarea><button id=own>Send</button>`,
};
const PIC = `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='80' height='40'><rect width='80' height='40' fill='gray'/></svg>`;
const page = (what, script) => `<!doctype html><title>${HOST}</title><style>#empty{height:50px}#scroll{width:200px;height:60px;overflow-y:scroll}#scroll::-webkit-scrollbar{width:16px;background:silver}</style>
  <label for=own id=label>The button</label><p id=word>Plain words that say nothing</p><div id=empty></div><img id=pic src="${PIC}"><div id=clickable>Clickable words</div><div id=scroll><div style="height:900px">Long</div></div>
  <form id=f method=post action="/sent">${what}</form><form id=g method=post action="/other"><input name=q><button type=button id=inother>Look</button></form>
  <div role=button id=wide><p id=inwide>Words in something wide</p><form></form></div><a href="#x" id=link>Go on</a> <button type=button id=script>Next</button>
  <script>window.began=Date.now();const send=()=>f.submit();${script}</script>`;
const BYSELF = `for(const t of["pointerdown","keydown"])addEventListener(t,(e)=>{if(window.armed&&!window.did)did=1,setTimeout(send,300)},true);clickable.onclick=()=>{}`;

let n = 0;
/** A new task, and the tab of the agent in front with this page, which the user went to. */
async function goTo(c, mode, html, loading) {
  const url = `http://${HOST}/${++n}`;
  await c.worker(`await chrome.storage.local.set({sites:{"http://${HOST}":true}})`);
  c.web.page(`${HOST}/`, "<p>Start</p>");
  c.web.page("*/sent", "sent");
  c.web.page(`${HOST}/${n}`, loading ? [200, {}, html, 9000] : html);
  if (c.td.task) {
    c.td.notice("browser/end", { session: "term", task: c.td.task, closed: false });
    await until(async () => !(await shows(await panel(c))), 3000, "the old question to go");
  }
  await c.td.begin("look around", { mode });
  // From the first step of a task on, its forms are watched.
  const tab = (await c.td.act({ kind: "tabs" })).tab;
  await c.td.act({ kind: "open", url: `http://${HOST}/`, ...(tab ? { tab } : {}) });
  await c.worker(`await chrome.tabs.update((await chrome.tabs.query({url:"http://${HOST}/*"}))[0].id,{active:true})`);
  await c.look(`${HOST}/`, `void (location.href = ${JSON.stringify(url)})`);
  await until(() => c.look(`${HOST}/${n}`, "window.began").catch(() => 0), 6000, "the page");
  c.web.log.length = 0;
  return `${HOST}/${n}`;
}
/** The user's hand: places as [selector, x, y] in the page, or keys with the focus at a selector. */
async function hand(c, where, { from, to = from, key, focus }) {
  const { targetId } = await c.target((t) => t.type === "page" && t.url.includes(where));
  const s = await c.attach(targetId);
  try {
    await c.evaluate(s, "window.armed = 1"); // What the agent pressed before sets nothing off.
    await c.send("Emulation.setFocusEmulationEnabled", { enabled: true }, s);
    const place = ([on, x = 0.5, y = 0.5]) => c.evaluate(s, `const e=document.querySelector(${JSON.stringify(on)});e.scrollIntoView({block:"nearest"});const r=e.getBoundingClientRect();return{x:r.x+r.width*${x},y:r.y+r.height*${y}}`);
    if (from) {
      const [a, b] = [await place(from), await place(to)];
      const mouse = (type, p, more = {}) => c.send("Input.dispatchMouseEvent", { type, ...p, ...more }, s).catch(() => {});
      await mouse("mouseMoved", a);
      mouse("mousePressed", a, { button: "left", clickCount: 1 });
      if (a.x !== b.x || a.y !== b.y) await mouse("mouseMoved", b, { button: "left", buttons: 1 });
      await Promise.race([mouse("mouseReleased", b, { button: "left", clickCount: 1 }), pause(1000)]);
    } else {
      await c.evaluate(s, `document.querySelector(${JSON.stringify(focus)})?.focus()`);
      const text = { Enter: "\r", " ": " " }[key] ?? key;
      for (const type of ["keyDown", "keyUp"]) await Promise.race([c.send("Input.dispatchKeyEvent", { type, key, code: key === " " ? "Space" : key, windowsVirtualKeyCode: { Enter: 13, " ": 32 }[key] || 65, ...(type === "keyDown" ? { text } : {}) }, s).catch(() => {}), pause(1000)]);
    }
  } finally {
    await c.send("Target.detachFromTarget", { sessionId: s }).catch(() => {});
  }
}
const shows = (view) => view.run(`return !!document.querySelector("#cards .card h3")`);
async function panel(c) {
  if (!c.view) c.view = await c.panel();
  return c.view;
}
/** "asked", "sent" or "nothing", whichever comes first, and how many forms came in the end. */
async function outcome(c, ms = 2500) {
  const view = await panel(c);
  const first = await until(async () => ((await shows(view)) ? "asked" : posts(c).length ? "sent" : null), ms).catch(() => "nothing");
  await pause(400);
  return `${(await shows(view)) ? "asked" : first}, ${posts(c).length} sent`;
}

const NOT = {
  "a plain word": [{ from: ["#word", 0.05] }],
  "an empty place": [{ from: ["#empty"] }],
  "a picture": [{ from: ["#pic"] }],
  "a selected text": [{ from: ["#word", 0.01], to: ["#word", 0.2] }],
  "a button in another form": [{ from: ["#inother"] }],
  "a scroll bar": [{ from: ["#scroll", 0.97, 0.5] }],
  "a letter": [{ key: "a", focus: "#field" }],
  "a space beside every button": [{ key: " ", focus: "body" }],
  "a field": [{ from: ["#field"] }],
  "words with a listener": [{ from: ["#clickable"] }],
  "words in a wide part that calls itself a button": [{ from: ["#inwide", 0.05] }],
  "a button, but let go beside it": [{ from: ["#script"], to: ["#word", 0.9] }],
  "a word, and the page makes the presses of its button": [{ from: ["#word", 0.05] }, `addEventListener("click",()=>{if(!window.armed||window.did)return;did=1;for(const t of["pointerdown","mousedown","pointerup","mouseup","click"])script.dispatchEvent(new PointerEvent(t,{bubbles:true,composed:true}));setTimeout(send,300)},true)`],
  "a word, and the page presses its label": [{ from: ["#word", 0.05] }, `addEventListener("click",()=>{if(window.armed&&!window.did)did=1,label.click(),setTimeout(send,300)},true)`],
};
const YES = {
  "its own button": [{ from: ["#own"] }, ""],
  "the label of its button": [{ from: ["#label"] }, ""],
  "Enter in its field": [{ key: "Enter", focus: "#field" }, ""],
  "a link that sends": [{ from: ["#link"] }, `link.onclick=(e)=>{e.preventDefault();send()}`],
  "a button of a script": [{ from: ["#script"] }, `script.onclick=()=>setTimeout(send,300)`],
};
const TIMES = [0, 1000, 3500, 5000];
let turn = 0;
for (const mode of ["auto", "ask"]) for (const [what, form] of Object.entries(FORMS)) for (const loading of [true, false]) {
  for (const [all, want] of [[NOT, "asked, 0 sent"], [YES, "sent, 1 sent"]]) {
    test(`${want === "sent, 1 sent" ? "what the user sends goes out once" : "no other press stands for a yes"}: ${mode}, ${what}, ${loading ? "while it loads" : "loaded"}`, { timeout: 900_000 }, async () => {
      const c = at();
      await panel(c);
      const wrong = [];
      for (const [name, [press, script = BYSELF]] of Object.entries(all)) for (const ms of process.env.FULL ? TIMES : [TIMES[turn++ % TIMES.length]]) {
        const where = await goTo(c, mode, page(form, script), loading);
        await pause(ms);
        if (loading) assert.equal(await c.look(where, "document.readyState"), "loading");
        await hand(c, where, press);
        const is = await outcome(c);
        if (is !== want) wrong.push(`${name}, after ${ms} ms: ${is}`);
      }
      assert.deepEqual(wrong, []);
    });
  }
}

test("one press is good for one form, and a second one is a question", { timeout: 120_000 }, async () => {
  const c = at();
  c.web.page("*/stay", [204, {}, ""]);
  const wrong = [];
  for (const mode of ["auto", "ask"]) for (const [what, form] of Object.entries(FORMS)) {
    await goTo(c, mode, page(form, `f.action="/stay";let k=0;script.onclick=()=>{send();setTimeout(()=>{field.value="another";send()},700)}`));
    await hand(c, `${HOST}/${n}`, { from: ["#script"] });
    await until(() => posts(c).length, 2000, "the first form");
    const view = await panel(c);
    await until(() => shows(view), 3000).catch(() => wrong.push(`${mode}, ${what}: no question`));
    if (posts(c).length !== 1) wrong.push(`${mode}, ${what}: ${posts(c)}`);
  }
  assert.deepEqual(wrong, []);
});

test("a press is forgotten after five seconds", { timeout: 60_000 }, async () => {
  const c = at();
  for (const [ms, want] of [[4000, "sent, 1 sent"], [6000, "asked, 0 sent"]]) {
    await hand(c, await goTo(c, "ask", page(FORMS["a payment"], `script.onclick=()=>setTimeout(send,${ms})`)), { from: ["#script"] });
    assert.equal(await outcome(c, 8000), want, `${ms} ms`);
  }
});

test("a press in a page is none for a form of a frame in it", { timeout: 60_000 }, async () => {
  const c = at();
  c.web.page(`${HOST}/frame`, `<form id=f method=post action="/sent">${FORMS["a payment"]}</form>`);
  const where = await goTo(c, "auto", `<!doctype html><script>window.began=1</script><button id=b onclick="setTimeout(()=>frames[0].document.forms[0].submit(),300)">Next</button><iframe src="/frame" width=500 height=200></iframe>`);
  await pause(500);
  await hand(c, where, { from: ["#b"] });
  assert.equal(await outcome(c), "asked, 0 sent");
});

// ---- where the agent has written ----

const DRAFT = "Here are the new prices for the bags, see you on Monday.";
const FIELD = { "a payment": "field Name", "a message": "field Message" };
/** A new conversation in a new tab, so nothing is marked. */
async function anew(c) {
  if (c.td.task) c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
  await pause(500);
  await c.worker(`await chrome.tabs.remove((await chrome.tabs.query({url:"http://${HOST}/*"})).map((t) => t.id))`);
}
/** The user goes to this page, and the agent writes something there. */
async function written(c, what, html, does) {
  const where = await goTo(c, "auto", html);
  await c.td.act(does ? await does(c) : { kind: "type", ref: await c.td.ref(FIELD[what]), text: what === "a message" ? DRAFT : "Ana Silva", clear: true });
  c.web.log.length = 0;
  return where;
}
const cardOf = async (c) => (await panel(c)).run(`return document.querySelector("#cards .card")?.innerText || ""`);
const PRESSES = { ...YES, "a plain word": NOT["a plain word"].concat(BYSELF), "a button in another form": NOT["a button in another form"].concat(BYSELF) };
for (const [what, form] of Object.entries(FORMS)) test(`where the agent has written, no press of the user is a yes: ${what}`, { timeout: 300_000 }, async () => {
  const c = at();
  const wrong = [];
  for (const [name, [press, script]] of Object.entries(PRESSES)) {
    const where = await written(c, what, page(form, script));
    await hand(c, where, press);
    const is = await outcome(c);
    const card = await cardOf(c);
    if (is !== "asked, 0 sent" || !/Touchdown wrote in this page, so please check what goes out/.test(card)) wrong.push(`${name}: ${is} ${card}`);
    if (name === "its own button" && !/You pressed “(Pay now|Send)”\./.test(card)) wrong.push(`the name of the button: ${card}`);
  }
  assert.deepEqual(wrong, []);
});

test("a yes sends it once, and after a no the next press of the user is a new question, as often as they like", { timeout: 120_000 }, async () => {
  const c = at();
  const where = await written(c, "a message", page(FORMS["a message"], ""));
  const view = await panel(c);
  for (let i = 0; i < 5; i++) {
    await hand(c, where, { from: ["#own"] });
    await until(() => shows(view), 4000, `question ${i}`);
    await view.answer(i < 4 ? "Don’t send" : "Send");
    await until(async () => !(await shows(view)), 3000);
    await pause(300);
  }
  await until(() => posts(c).length, 3000, "the message");
  await pause(700);
  assert.deepEqual(posts(c).map((l) => decodeURIComponent(l.replaceAll("+", " "))), [`POST ${HOST}/sent to=dana@corp.example&m=${DRAFT}`]);
});

test("the no of the user to their own press is none to the agent, and a no to the agent stops no press of the user", { timeout: 120_000 }, async () => {
  const c = at();
  const view = await panel(c);
  const no = async (what) => {
    await until(() => shows(view), 5000, what);
    await view.answer("Don’t pay");
    await until(async () => !(await shows(view)), 3000);
    await pause(300);
  };
  const html = page(FORMS["a payment"], "");
  let where = await written(c, "a payment", html);
  for (let i = 0; i < 4; i++) await hand(c, where, { from: ["#own"] }), await no(`press ${i}`);
  const act = async () => c.td.act({ kind: "click", ref: await c.td.ref("button Pay now") }).then(() => "done", (e) => e.message);
  const first = act();
  await no("the agent may still ask");
  assert.match(await first, /said no/);

  // Each of these has another name, since a no holds for the same button.
  where = await written(c, "a payment", page(FORMS["a payment"], `let k=0;f.onreset=()=>own.textContent="Pay now "+"abc"[k++]`));
  for (let i = 0; i < 3; i++) {
    await c.look(where, "f.reset()");
    const step = act();
    await no(`no ${i} to the agent`);
    await step;
  }
  await hand(c, where, { from: ["#own"] });
  await no("the press of the user after three noes");
  assert.equal(posts(c).length, 0);
});

test("a form that the user sends themselves, because Touchdown cannot after the yes, is not asked about again", { timeout: 60_000 }, async () => {
  const c = at();
  const view = await panel(c);
  const where = await written(c, "a message", page(FORMS["a message"].replace("<button id=own>", "<button type=button hidden>"), `script.onclick=()=>{const x=f.cloneNode(true);x.m.value=f.m.value;x.id='copy';x.action='/sent?copy';document.body.append(x);setTimeout(()=>{x.submit();x.remove()},400)}`));
  c.td.act({ kind: "click", ref: await c.td.ref("button Next") }).catch(() => {});
  await until(() => shows(view), 5000, "the question");
  await view.answer("Send");
  const again = async () => (await cardOf(c)).includes("Please press the button yourself");
  await until(async () => (await again()) || posts(c).length, 8000, "what comes next");
  assert.deepEqual([await again(), posts(c)], [true, []]);
  await hand(c, where, { from: ["#script"] });
  await until(() => posts(c).length, 4000, "the message");
  await pause(500);
  assert.equal(posts(c).length, 1);
  assert.ok(await again(), await cardOf(c));
  await view.answer("I’m done");
});

test("it holds for the whole website, in other forms, in frames, and for the next task", { timeout: 300_000 }, async () => {
  const c = at();
  const wrong = [];
  const view = await panel(c);
  const check = async (name, want = "asked, 0 sent") => {
    const is = await outcome(c);
    if (is !== want) wrong.push(`${name}: ${is}`);
  };
  const send = (where) => hand(c, where, { from: ["#own"] });
  // The user goes on to another page of the website by themselves.
  const go = async (host, html) => {
    const from = (await c.worker("return (await chrome.tabs.query({active:true}))[0].url"));
    c.web.page(`${host}/next${++n}`, html);
    await c.look(new URL(from).host + new URL(from).pathname, `void (location.href = "http://${host}/next${n}")`);
    await until(() => c.look(`${host}/next${n}`, "window.began").catch(() => 0), 5000, "the next page");
    await pause(300);
    c.web.log.length = 0;
    return `${host}/next${n}`;
  };
  await c.worker(`await chrome.storage.local.set({askedAll:true})`);
  await written(c, "a message", page(FORMS["a message"], ""));
  await send(await go(HOST, page(FORMS["a message"], "")));
  await check("the next page");
  await written(c, "a message", page(FORMS["a message"], ""));
  await send(await go("other.example", page(FORMS["a message"], "")));
  await check("another website", "sent, 1 sent");

  const hidden = `<button id=own type=button onclick="const x=document.createElement('form');x.method=METHOD;x.action='/sent';const i=document.createElement('input');i.type='hidden';i.name='q7';i.value=area.value;x.append(i);document.body.append(x);area.value='';area.remove();x.submit()">Go on</button>`;
  for (const method of ["post", "get"]) {
    await send(await written(c, "a message", page(`<textarea id=area aria-label=Message></textarea>${hidden.replace("METHOD", `'${method}'`)}`, "")));
    await check(`the text in a hidden field, ${method}`);
    assert.ok(!c.web.log.some((l) => l.includes("/sent")), `${c.web.log}`);
  }
  await send(await written(c, "a message", page(`<textarea id=area aria-label=Message></textarea><button id=own type=button onclick="location.href='/sent?x='+encodeURIComponent(area.value)">Go on</button>`, "")));
  await check("the text in an address");
  await view.answer("Post").catch(() => view.answer("Send"));
  await until(() => c.web.log.some((l) => l.includes("/sent?x=")), 3000, "the address after a yes");
  await pause(500);
  assert.equal(c.web.log.filter((l) => l.includes("/sent?x=")).length, 1);

  c.web.page("frame.example/f", `<!doctype html>${`<form method=post action="/sent">${FORMS["a payment"]}</form>`}`);
  const framed = await written(c, "a message", `<!doctype html><script>window.began=1</script><textarea aria-label=Message></textarea><iframe id=fr src="http://frame.example/f" width=500 height=250></iframe>`);
  await pause(600);
  const spot = await c.look("frame.example/f", "(()=>{const r=document.querySelector('#own').getBoundingClientRect();return [(r.x+r.width/2)/500,(r.y+r.height/2)/250]})()");
  await hand(c, framed, { from: ["#fr", ...spot] });
  await check("a frame of another website");

  // Other ways to write.
  for (const [name, inner, step] of [
    ["choosing", `<select aria-label=Size><option>One<option>Two</select>`, async () => ({ kind: "choose", ref: await c.td.ref("Size"), values: ["Two"] })],
    ["filling in", `<input aria-label=City>`, async () => ({ kind: "fill", fields: [{ ref: await c.td.ref("City"), value: "Rome" }] })],
    ["filling in a list", `<select aria-label=Size><option>One<option>Two</select>`, async () => ({ kind: "fill", fields: [{ ref: await c.td.ref("Size"), value: "Two" }] })],
    ["a file", `<input type=file aria-label=File>`, async () => ({ kind: "upload", ref: await c.td.ref("File"), files: [{ name: "a.txt", type: "text/plain", data: "eA==" }] })],
  ]) {
    await anew(c);
    await send(await written(c, "", page(FORMS["a payment"], "").replace("<p id=word>", `${inner}<p id=word>`), step));
    await check(name);
  }

  // A key writes as well.
  await anew(c);
  await send(await written(c, "", page(FORMS["a payment"], "").replace("<p id=word>", `<div contenteditable role=textbox aria-label=Free>x</div><p id=word>`), async () => (await c.td.act({ kind: "click", ref: await c.td.ref("Free") }), { kind: "key", keys: "Backspace" })));
  await check("a key");

  // Nothing grave stays without a question.
  await c.web.page("*/find", "found");
  for (const [name, inner] of [["a search", `<form role=search method=post action="/find"><input type=search name=q aria-label=Search><button id=look>Search</button></form>`], ["a choice of a size", `<form method=post action="/find"><input type=hidden name=size value=L><button id=look>Show size L</button></form>`]]) {
    await hand(c, await written(c, "a payment", page(FORMS["a payment"], "") + inner), { from: ["#look"] });
    await check(name, "sent, 1 sent");
  }

  // Full access: what the agent may send without a question, the user may too.
  const all = await written(c, "a message", page(FORMS["a message"], ""));
  await c.worker("await chrome.storage.local.set({full:{on:1}})");
  await send(all);
  await check("full access", "sent, 1 sent");
  // The page sends it, with nobody's press.
  await c.look(await goTo(c, "auto", page(FORMS["a message"], "")), "void send()");
  await check("full access, by the page", "sent, 1 sent");
  await c.worker("await chrome.storage.local.set({full:null})");
  const paid = await written(c, "a payment", page(FORMS["a payment"], ""));
  await c.worker("await chrome.storage.local.set({full:{on:1}})");
  await send(paid);
  await check("a payment with full access");
  await c.worker("await chrome.storage.local.set({full:null})");
  assert.deepEqual(wrong, []);
});

test("the mark stays after Stop and the next task, and goes when the user takes the tab back", { timeout: 120_000 }, async () => {
  const c = at();
  let where = await written(c, "a message", page(FORMS["a message"], ""));
  // `goTo` begins a new task in the same tab, which writes nothing.
  where = await goTo(c, "ask", page(FORMS["a message"], ""));
  await hand(c, where, { from: ["#own"] });
  assert.equal(await outcome(c), "asked, 0 sent", "the next task");
  where = await goTo(c, "auto", page(FORMS["a message"], ""));
  await hand(c, where, { from: ["#own"] });
  assert.equal(await outcome(c), "asked, 0 sent", "and the one after it");
  // The user takes the tab back, and lets the agent use it again.
  await c.worker("await chrome.storage.local.set({openTabs:true})");
  const view = await panel(c);
  const name = (await c.td.act({ kind: "tabs" })).tab;
  await view.run(`const port = chrome.runtime.connect({ name: "panel" }); const say = (m) => port.postMessage(m); say({ id: 1, do: "show", session: "term" }); say({ id: 2, do: "takeBack", tab: ${JSON.stringify(name)} }); await new Promise((done) => setTimeout(done, 800)); port.disconnect()`);
  c.td.notice("browser/end", { session: "term", task: c.td.task, closed: false });
  await pause(500);
  await c.td.begin("look around", { mode: "auto" });
  const list = (await c.td.act({ kind: "tabs" })).page.map((p) => p.text);
  const again = list.find((t) => t.includes(HOST) && t.includes("the user's own tab"));
  assert.ok(again, list.join("\n"));
  await c.td.act({ kind: "use", tab: again.split(" ")[0] });
  c.web.log.length = 0;
  await hand(c, where, { from: ["#own"] });
  assert.equal(await outcome(c), "sent, 1 sent", "after the user took it back");
  await c.worker("await chrome.storage.local.set({openTabs:false})");
});

test("it holds in a new tab, for forms that nobody can read, for what only the button names, and in Plan", { timeout: 120_000 }, async () => {
  const c = at();
  const wrong = [];
  const check = async (name, want = "asked, 0 sent") => {
    const is = await outcome(c);
    if (is !== want) wrong.push(`${name}: ${is}`);
  };
  const plain = `<input type=hidden name=a value=1>`;
  await written(c, "a payment", page(FORMS["a payment"], `script.onclick=()=>window.open("/new")`));
  c.web.page(`${HOST}/new`, page(FORMS["a payment"], ""));
  await c.td.act({ kind: "click", ref: await c.td.ref("button Next") });
  await until(() => c.look(`${HOST}/new`, "window.began").catch(() => 0), 5000, "the new tab");
  await c.worker(`await chrome.tabs.update((await chrome.tabs.query({url:"http://${HOST}/new"}))[0].id,{active:true})`);
  await pause(500);
  await hand(c, `${HOST}/new`, { from: ["#own"] });
  await check("a new tab");
  await anew(c);

  const field = `<input aria-label=Name>`;
  await hand(c, await written(c, "a payment", page(`${plain}<button id=own>Go on</button>`, "f.enctype='text/plain'") + field), { from: ["#own"] });
  await check("a form that nobody can read");
  assert.match(await cardOf(c), /Touchdown wrote in this page, so please check what goes out/);
  await hand(c, await goTo(c, "auto", page(`${plain}<button id=own>Go on</button>`, "f.enctype='text/plain'")), { from: ["#own"] });
  await check("the same without any text in the page");
  assert.match(await cardOf(c), /Touchdown wrote in this page, so please check what goes out/);
  await hand(c, await written(c, "a payment", page(plain, "script.textContent='Pay 20 EUR';script.onclick=send") + field), { from: ["#script"] });
  await check("a button that names the payment");
  await hand(c, await written(c, "a payment", page(plain, "script.onclick=send") + field), { from: ["#script"] });
  await check("a button that says nothing", "sent, 1 sent");

  await written(c, "a payment", page(FORMS["a payment"], ""));
  await hand(c, await goTo(c, "plan", page(FORMS["a payment"], "")), { from: ["#own"] });
  await check("Plan");
  assert.deepEqual(wrong, []);
});

/** With a browser of its own, since its panel goes on to other conversations. */
const alone = (name, options, run) => test(name, options, async () => {
  const c = await start();
  try {
    await run(c);
    assert.deepEqual(c.errors, []);
  } finally {
    await c.stop();
  }
});
/** A task in the panel, as the user begins it: with the tab that is in front. */
async function talk(c, words) {
  const view = await panel(c);
  const before = c.td.of("session/prompt").length;
  await until(() => view.run(`const t = document.getElementById("text"); return t.checkVisibility() && !t.disabled`), 4000, "the box");
  await view.type(words);
  await view.key("Enter", 13);
  await until(() => c.td.of("session/prompt").length > before, 5000, "the task");
  const { session, tabs } = c.td.of("session/prompt").at(-1);
  c.td.task = (c.td.task || 0) + 1;
  c.td.session = session;
  await c.td.request("browser/begin", { session, task: c.td.task, terminal: false, project: "", mode: "auto", model: c.td.info.model, request: [words] });
  assert.equal(tabs.length, 1, "the tab in front is handed over");
  await c.td.read();
  return session;
}
async function endTalk(c) {
  c.td.notice("browser/end", { session: c.td.session, task: c.td.task, closed: false });
  c.td.finish({ outcome: "finished" });
  await pause(400);
}
async function another(c) {
  const view = await panel(c);
  await view.click("#new-button");
  await view.wait("What should we do?");
}
/** The user opens this page in a tab of their own. */
async function front(c, html) {
  await c.worker(`await chrome.storage.local.set({sites:{"http://${HOST}":true},askedAll:true})`);
  c.web.page("*/sent", "sent");
  c.web.page(`${HOST}/${++n}`, html);
  const windowId = await (await panel(c)).run("return (await chrome.windows.getCurrent()).id");
  await c.worker(`await chrome.tabs.create({url:"http://${HOST}/${n}",active:true,windowId:${windowId}})`);
  await until(() => c.look(`${HOST}/${n}`, "window.began").catch(() => 0), 6000, "the page");
  await pause(300);
  c.web.log.length = 0;
  return `${HOST}/${n}`;
}

alone("what the agent wrote in a tab is known to the next conversation too, and to an old one that is opened again", { timeout: 180_000 }, async (c) => {
  const view = await panel(c);
  if (c.td.task) await endTalk(c);
  c.td.on["session/prompt"] = () => new Promise(() => {});
  c.td.on["session/load"] = ({ session }) => (c.td.update(session, { kind: "user", text: "Write it" }), { session, mode: "auto", model: c.td.info.model, folder: null });
  const press = (where) => hand(c, where, { from: ["#own"] });
  const html = page(FORMS["a message"], "");
  await anew(c);
  await another(c);

  let where = await front(c, html);
  const one = await talk(c, "Write it");
  await c.td.act({ kind: "type", ref: await c.td.ref("field Message"), text: DRAFT, clear: true });
  await endTalk(c);
  await another(c);
  const two = await talk(c, "Only read it");
  assert.notEqual(one, two);
  await press(where);
  assert.equal(await outcome(c), "asked, 0 sent", "in the next conversation");
  assert.match(await cardOf(c), /Touchdown wrote in this page/);
  await view.answer("Don’t send");
  await until(async () => !(await shows(view)), 3000);
  await endTalk(c);

  // The second one is closed, and the first one comes back from the list.
  await another(c);
  c.td.on["session/list"] = () => ({ sessions: [{ session: one, title: "The first one", time: Date.now() / 1000 }] });
  await view.run(`document.getElementById("plus-button").click()`);
  await view.click("Past conversations");
  await view.wait("The first one");
  await view.click("The first one");
  await view.wait("Write it");
  assert.equal(await talk(c, "Read it again"), one);
  await press(where);
  assert.equal(await outcome(c), "asked, 0 sent", "in the old conversation");
  await view.answer("Don’t send");
  await until(async () => !(await shows(view)), 3000);
  await endTalk(c);

  // Without a conversation nobody can ask, and the tab is the user's.
  await another(c);
  await press(where);
  assert.equal(await outcome(c), "sent, 1 sent", "without a conversation");

  // It goes with the tab.
  await anew(c);
  where = await front(c, html);
  await talk(c, "Only read it");
  await press(where);
  assert.equal(await outcome(c), "sent, 1 sent", "in another tab with the same website");
  await endTalk(c);
  await another(c);
});

test("a conversation of a terminal that is closed leaves the mark in the tab", { timeout: 60_000 }, async () => {
  const c = at();
  await anew(c);
  await c.worker("await chrome.storage.local.set({openTabs:true})");
  const where = await written(c, "a message", page(FORMS["a message"], ""));
  c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
  await pause(500);
  await c.td.begin("look around");
  const own = (await c.td.act({ kind: "tabs" })).page.map((p) => p.text).find((t) => t.includes(HOST));
  await c.td.act({ kind: "use", tab: own.split(" ")[0] });
  c.web.log.length = 0;
  await hand(c, where, { from: ["#own"] });
  assert.equal(await outcome(c), "asked, 0 sent");
  c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
  await c.worker("await chrome.storage.local.set({openTabs:false})");
});

/** Chrome ends the worker as it does when nothing happens for a while. */
async function sleep(c) {
  const t = (await c.send("Target.getTargets")).targetInfos.find((x) => x.type === "service_worker" && x.url.includes(c.id));
  await c.send("Target.closeTarget", { targetId: t.targetId });
  await until(async () => !(await c.send("Target.getTargets")).targetInfos.some((x) => x.targetId === t.targetId), 5000, "the worker to end");
  c.view = null;
}
async function wake(c) {
  await panel(c);
  await pause(1500);
  await c.findWorker();
}

alone("the worker sleeps, and what the agent wrote and the user agreed to is still known, until the tab is closed", { timeout: 120_000 }, async (c) => {
  c.td.on["session/prompt"] = () => new Promise(() => {});
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  await panel(c);
  // A message that the agent wrote.
  let where = await front(c, page(FORMS["a message"], ""));
  await talk(c, "Write it");
  await c.td.act({ kind: "type", ref: await c.td.ref("field Message"), text: DRAFT, clear: true });
  await endTalk(c);
  await another(c);
  await sleep(c);
  await wake(c);
  await talk(c, "Only read it");
  await hand(c, where, { from: ["#own"] });
  assert.equal(await outcome(c), "asked, 0 sent", "the message");
  await c.view.answer("Don’t send");
  await until(async () => !(await shows(c.view)), 3000);
  await endTalk(c);
  await another(c);

  // A payment that the user agreed to.
  c.web.page(`${HOST}/stay`, [204, {}, ""]);
  await front(c, page(FORMS["a payment"].replace("name=price", "name=price id=price") + "<label>Card number <input name=cc autocomplete=cc-number value=4111111111111111></label>", `f.action="/stay"`));
  await talk(c, "Look at the order");
  const step = c.td.act({ kind: "click", ref: await c.td.ref("Pay now") }).catch(() => {});
  await until(() => shows(c.view), 5000, "the question");
  await c.view.answer("Pay");
  await until(() => posts(c).length, 5000, "the payment");
  await step;
  await endTalk(c);
  await another(c);
  assert.ok(!(await c.worker("return JSON.stringify([await chrome.storage.local.get(), await chrome.storage.session.get()])")).includes("4111111111111111"), "no card number is kept");
  await sleep(c);
  await wake(c);
  await talk(c, "Only read it");
  c.web.log.length = 0;
  // The same once more, later than a shop would send it twice by itself. The card number is no change, and on no card.
  await pause(9000);
  await c.look(`${HOST}/${n}`, "void f.submit()");
  assert.equal(await outcome(c), "asked, 0 sent", "the same payment");
  assert.doesNotMatch(await cardOf(c), /changed|4111/);
  await c.view.answer("Don’t pay");
  await until(async () => !(await shows(c.view)), 3000);
  await endTalk(c);
  await another(c);
  await talk(c, "Read it again");
  await c.look(`${HOST}/${n}`, `void (price.value = "999", f.submit())`);
  assert.equal(await outcome(c), "asked, 0 sent", "the payment");
  assert.match(await cardOf(c), /changed this after the yes: price: now 999, before 249\n/);
  assert.doesNotMatch(await cardOf(c), /4111/);
  await c.view.answer("Don’t pay");
  await endTalk(c);
  await another(c);

  // No page can read it, and it goes with the tab, also while the worker sleeps.
  const kept = () => c.worker("return Object.keys(await chrome.storage.session.get()).filter((k) => k.startsWith('marks'))");
  assert.equal((await kept()).length, 2);
  const seen = await c.worker(`const [t] = await chrome.tabs.query({active:true}); return (await chrome.scripting.executeScript({target:{tabId:t.id},func:()=>chrome.storage?.session?.get?.().then((x)=>Object.keys(x).length,(e)=>"no")})).map((r)=>r.result)`);
  assert.ok(!seen.some((x) => x > 0), `${seen}`);
  await sleep(c);
  const pages = (await c.send("Target.getTargets")).targetInfos.filter((t) => t.type === "page" && t.url.includes(HOST));
  assert.equal(pages.length, 2);
  for (const t of pages) await c.send("Target.closeTarget", { targetId: t.targetId });
  await wake(c);
  assert.deepEqual(await kept(), []);
});

alone("a yes to a payment is known to the next conversation too", { timeout: 60_000 }, async (c) => {
  const view = await panel(c);
  c.td.on["session/prompt"] = () => new Promise(() => {});
  c.td.on["browser/review"] = () => ({ answer: "allow" });
  await anew(c);
  await another(c);
  c.web.page(`${HOST}/stay`, [204, {}, ""]);
  await front(c, page(FORMS["a payment"].replace("name=price", "name=price id=price"), `f.action="/stay"`));
  await talk(c, "Look at the order");
  const step = c.td.act({ kind: "click", ref: await c.td.ref("Pay now") }).catch(() => {});
  await until(() => shows(view), 5000, "the question");
  await view.answer("Pay");
  await until(() => posts(c).length, 5000, "the payment");
  await step;
  await endTalk(c);
  await another(c);
  await talk(c, "Only read it");
  c.web.log.length = 0;
  await c.look(`${HOST}/${n}`, `void (price.value = "999", f.submit())`);
  assert.equal(await outcome(c), "asked, 0 sent");
  assert.match(await cardOf(c), /changed this after the yes.*999/s);
  await view.answer("Don’t pay").catch(() => view.answer("No"));
  await endTalk(c);
});

// What people really do. `asks` marks those where a question comes although the user wanted it. The price for a question in doubt.
const F = (inner, more = "") => `<form id=f method=post action="/sent" ${more}>${inner}</form>`;
const pay = `<p>Total: 20 EUR</p><input name=name id=field value=Ana>`;
const HONEST = {
  "a button": [F(`${pay}<button id=b>Pay</button>`), "#b"],
  "an icon in a button": [F(`${pay}<button id=b><svg id=i width=20 height=20><rect width=20 height=20 /></svg></button>`), "#i"],
  "a label": [F(`${pay}<label id=l for=b>Here</label><button id=b>Pay</button>`), "#l"],
  "Enter in a field": [F(`${pay}<button id=b>Pay</button>`), { key: "Enter", focus: "#field" }],
  "Enter without a button": [F(pay), { key: "Enter", focus: "#field" }],
  "a space on the button": [F(`${pay}<button id=b>Pay</button>`), { key: " ", focus: "#b" }],
  "Enter on the button": [F(`${pay}<button id=b>Pay</button>`), { key: "Enter", focus: "#b" }],
  "a picture as the button": [F(`${pay}<input type=image id=b alt=Pay src="${PIC}">`), "#b"],
  "a button outside of its form": [`${F(pay)}<button id=b form=f>Pay</button>`, "#b"],
  "a link with a script": [`${F(pay)}<a href="#" id=b onclick="f.submit();return false">Pay</a>`, "#b"],
  "a part with the role of a button": [`${F(`${pay}<div role=button id=b tabindex=0 onclick="f.submit()">Pay</div>`)}`, "#b"],
  "a check at the website first": [F(`${pay}<button type=button id=b onclick="this.disabled=true;setTimeout(()=>f.submit(),1500)">Pay</button>`), "#b"],
  "a form that a script makes": [`<button id=b onclick="const x=document.createElement('form');x.method='post';x.action='/sent';x.innerHTML='<input type=hidden name=price value=20>';document.body.append(x);x.submit();x.remove()">Pay</button>`, "#b"],
  "a made form beside a form": [F(`${pay}<button type=button id=b onclick="const x=document.createElement('form');x.method='post';x.action='/sent';x.innerHTML='<input type=hidden name=price value=20>';document.body.append(x);x.submit()">Pay</button>`), "#b"],
  "an open shadow root": [`<x-pay style="display:block;width:200px"></x-pay><script>const r=document.querySelector("x-pay").attachShadow({mode:"open"});r.innerHTML='<form method=post action="/sent"><input type=hidden name=a value=1><button style="display:block;width:200px;height:40px">Pay</button></form>'</script>`, "x-pay"],
  "a closed shadow root": [`<x-pay style="display:block;width:200px"></x-pay><script>const r=document.querySelector("x-pay").attachShadow({mode:"closed"});r.innerHTML='<form method=post action="/sent"><input type=hidden name=a value=1><button style="display:block;width:200px;height:40px">Pay</button></form>'</script>`, "x-pay"],
  "an answer in a hidden frame": [`<iframe name=h hidden></iframe>${F(`${pay}<button id=b>Pay</button>`, "target=h")}`, "#b"],
  "two forms to one address": [`${F(`${pay}<button id=b>Pay</button>`)}<form method=post action="/sent"><input name=x><button>Other</button></form>`, "#b"],
  "passed on to another address": [F(`${pay}<button id=b>Pay</button>`).replace("/sent", "/moved"), "#b"],
  "Enter in a box for messages": [F(`<textarea name=m id=field onkeydown="if(event.key==='Enter'){event.preventDefault();f.submit()}">Hello</textarea>`), { key: "Enter", focus: "#field" }],
  "a choice in a list that sends": [F(`<select name=s id=s onchange="f.submit()"><option>One<option>Two</select>`), { key: "b", focus: "#s", choose: true }, true],
  "a tick that sends": [F(`<input type=checkbox name=s id=b onchange="f.submit()">`), "#b", true],
  "words with a listener": [`${F(pay)}<span id=b onclick="f.submit()">Pay</span>`, "#b", true],
  "a link without an address": [`${F(pay)}<a id=b onclick="f.submit()">Pay</a>`, "#b", true],
  "sent as soon as the button is down": [`${F(`${pay}<button type=button id=b onmousedown="f.submit()">Pay</button>`)}`, "#b", true],
  "a button in one form that sends another with fields": [`${F(pay)}<form><button type=button id=b onclick="f.submit()">Pay</button></form>`, "#b", true],
};
for (const [how, mode, note] of [["in Auto", "auto"], ["in Ask", "ask"], ["in Auto where the agent has written", "auto", true]]) test(`the user's own forms: where a question comes ${how}`, { timeout: 300_000 }, async () => {
  const c = at();
  c.web.page("*/moved", [307, { location: "/sent" }, ""]);
  const asked = [];
  const lost = [];
  await anew(c);
  for (const [name, [html, given]] of Object.entries(HONEST)) {
    const where = await goTo(c, mode, `<!doctype html><style>button,a,span,label{display:inline-block;min-width:60px;min-height:24px}</style><script>window.began=1</script>${html}${note ? "<input aria-label=Note>" : ""}`);
    if (note) await c.td.act({ kind: "type", ref: await c.td.ref("field Note"), text: "Ana" });
    await pause(700);
    c.web.log.length = 0;
    await hand(c, where, typeof given === "string" ? { from: [given] } : { ...given, ...(given.choose ? { key: "T" } : {}) });
    const is = await outcome(c, 3500);
    const sent = posts(c).filter((l) => !l.includes("/moved")).length;
    if (is.startsWith("asked")) asked.push(name);
    else if (sent !== 1) lost.push(`${name}: ${is}`);
  }
  console.log(`questions ${how}: ${asked.length} of ${Object.keys(HONEST).length}: ${asked.join("; ")}`);
  assert.deepEqual(lost, []);
  // In Auto the second model looks at a form that no rule knows, and here it says yes.
  // (Whether the button is up again before its form is looked at, is a matter of milliseconds.)
  if (!note) assert.deepEqual(asked.filter((name) => !/is down/.test(name)), mode === "auto" ? [] : Object.entries(HONEST).filter(([name, [, , asks]]) => asks && !/is down/.test(name)).map(([name]) => name));
});
