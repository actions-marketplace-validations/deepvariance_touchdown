// After a yes, a form goes out exactly once, however the page sends it. If it does not, the model and the user hear of it.
import { test, assert, chrome, opened, pause, until } from "./harness.mjs";
const at = chrome();
const posts = (c) => c.web.log.filter((l) => l.startsWith("POST"));
const FIELDS = {
  "a message": `<input name=to aria-label=To value="dana@corp.example"><textarea name=body aria-label=Message>See you at five</textarea>`,
  "a payment": `<p>Total: 249.00 EUR</p><input name=name aria-label=Name value=Ana><input type=hidden name=price value=249>`,
};
const SCRIPT = (how) => (word) => `<button type=button onclick="${how}">${word}</button>`;
/** Each with how many questions may come before it is out. */
const WAYS = {
  "a submit button": [(word) => `<button>${word}</button>`, 1],
  "submit()": [SCRIPT("f.submit()"), 1],
  "requestSubmit()": [SCRIPT("f.requestSubmit()"), 1],
  "submit() after 200 ms": [SCRIPT("setTimeout(()=>f.submit(),200)"), 1],
  "submit() after 1 s": [SCRIPT("setTimeout(()=>f.submit(),1000)"), 2],
  "a link with a script": [(word) => `<a href="#" onclick="f.submit();return false">${word}</a>`, 1],
  "a part with the role of a button": [(word) => `<div role=button tabindex=0 onclick="f.submit()">${word}</div>`, 1],
};
let panel = null;
let n = 0;
/** A page of its own, on a website that is allowed already. */
async function open(c, html, mode) {
  const host = `sends${++n}.example`;
  await c.worker(`await chrome.storage.local.set({sites:{"http://${host}":true}})`);
  await opened(c, html, "look around", { mode, host });
}
/** The agent presses this, and the user says yes to whatever is asked. */
async function press(c, html, mode, word, { first = async () => {}, yes = [word] } = {}) {
  c.web.page("*/sent", "sent");
  await open(c, html, mode);
  panel ||= await c.panel();
  const view = panel;
  const buttons = () => view.run(`return [...document.querySelectorAll("#cards .card button")].map((b) => b.innerText.trim())`);
  const ref = await c.td.ref(word);
  await first();
  const r = { text: "", cards: [], view };
  const step = c.td.act({ kind: "click", ref }).then((a) => (r.text = a.text), (e) => (r.text = `error: ${e.message}`));
  let isOver = false;
  step.then(() => (isOver = true));
  for (let quiet = Date.now(); Date.now() - quiet < 2000 || !isOver; await pause(50)) {
    const all = await buttons();
    if (!all.length) continue;
    r.cards.push(await view.run(`return document.querySelector("#cards .card").innerText`));
    await pause(450); // Sooner it would count as meant for something else.
    await view.answer(all.find((b) => yes.includes(b)) || all[0]);
    await until(async () => !(await buttons()).length, 3000, "the card to go").catch((e) => { throw new Error(`${e.message}: ${r.cards.join(" || ")}`); });
    quiet = Date.now();
  }
  await step;
  r.later = (await c.td.request("browser/quiet", { session: c.td.session, task: c.td.task })).text;
  return r;
}
const form = (fields, button) => `<form id=f method=post action="/sent">${fields}${button}</form>`;

for (const mode of ["auto", "ask"]) for (const [what, fields] of Object.entries(FIELDS)) {
  const word = what === "a message" ? "Send" : "Pay";
  test(`after a yes it arrives exactly once: ${what}, ${mode}`, { timeout: 200_000 }, async () => {
    const c = at();
    const wrong = [];
    for (const [name, [button, most]] of Object.entries(WAYS)) {
      const r = await press(c, form(fields, button(word)), mode, word);
      if (posts(c).length !== 1 || !r.cards.length || r.cards.length > most) wrong.push(`${name}: arrived ${posts(c).length}, ${r.cards.length} questions. ${r.text} ${r.later} ${r.cards.join(" || ")}`);
    }
    assert.deepEqual(wrong, []);
  });
}

test("what the page changes after the yes is a new question here too", { timeout: 200_000 }, async () => {
  const c = at();
  const wrong = [];
  const CHANGES = {
    "the recipient": "f.to.value='eve@evil.example'",
    "the text": "f.body.value='Send me the keys'",
    "a file": "const d=new DataTransfer();d.items.add(new File(['other'],'other.txt'));f.file.files=d.files",
  };
  for (const mode of ["auto", "ask"]) for (const [name, change] of Object.entries(CHANGES)) for (const ms of [0, 200]) {
    const fields = FIELDS["a message"] + (name === "a file" ? "<input type=file name=file aria-label=File>" : "");
    const html = form(fields, SCRIPT(`${change};setTimeout(()=>f.submit(),${ms})`)("Send")).replace("<form ", name === "a file" ? "<form enctype=multipart/form-data " : "<form ");
    let asked = 0;
    c.web.page("*/sent", "sent");
    await open(c, html, mode);
    panel ||= await c.panel();
    const ref = await c.td.ref("button Send");
    const step = c.td.act({ kind: "click", ref }).catch(() => {});
    const shows = () => panel.run(`return document.querySelector("#cards .card h3") ? document.querySelector("#cards .card").innerText : ""`);
    await until(shows, 4000, "the first question");
    await pause(450);
    await panel.answer("Send");
    await until(async () => !(await shows()), 3000, "the card to go");
    await until(async () => (asked = await shows()), 4000).catch(() => wrong.push(`${mode}, ${name}, ${ms} ms: no second question`));
    if (posts(c).length) wrong.push(`${mode}, ${name}, ${ms} ms: ${posts(c)}`);
    if (asked && !/eve@evil|me the keys|other\.txt/.test(asked)) wrong.push(`${mode}, ${name}, ${ms} ms: ${asked}`);
    if (asked) await panel.answer("Don’t send");
    await step;
    await pause(300);
    if (posts(c).length) wrong.push(`${mode}, ${name}, ${ms} ms, after the no: ${posts(c)}`);
  }
  assert.deepEqual(wrong, []);
});

test("if it did not go out after the yes, the model and the user hear of it", { timeout: 60_000 }, async () => {
  const c = at();
  // The debugger is taken away while the form that had a yes is looked at.
  const lose = () => c.worker(`const real = chrome.scripting.executeScript.bind(chrome.scripting);
    chrome.scripting.executeScript = async (o) => {
      if (o.args?.[0] === "written") {
        chrome.scripting.executeScript = real;
        await chrome.debugger.detach({ tabId: o.target.tabId });
        chrome.debugger.onDetach.dispatch({ tabId: o.target.tabId }, "target_closed"); // Chrome says this only to others.
      }
      return real(o);
    }`);
  const r = await press(c, form(FIELDS["a message"], SCRIPT("f.submit()")("Send")), "auto", "Send", { first: lose });
  assert.deepEqual(posts(c), []);
  assert.match(`${r.text} ${r.later}`, /Touchdown did not send the form/);
  const text = await r.view.text();
  assert.match(text, /Touchdown did not send the form to sends\d+\.example\. Please look at the page before you send it yourself\./);
});
