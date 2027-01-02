// From nothing to the first task without a terminal, and what happens to a key on the way. All keys are made up.
import { test, assert, start, pause, until } from "./harness.mjs";
const T = { timeout: 150_000 };
const KEY = "made-up-key-4711-abcdef"; // The stand-in accepts only this one.
const FIRST = { terminal: false, consent: null, askedAll: false };
const NOBODY = { signed_in: false, model: null, reviewer: null };
const run = (name, options, f) =>
  test(name, T, async () => {
    const c = await start(options);
    try {
      await f(c, options.noPanel ? null : await c.panel(options.view));
      assert.deepEqual(c.errors, []);
    } finally {
      await c.stop();
    }
  });
const type = async (c, p, id, words) => {
  await p.run(`const e=document.getElementById("${id}");e.focus();e.select()`);
  await c.send("Input.insertText", { text: words }, p.session);
};
const field = (p) => p.run(`return document.getElementById("key")?.value`);

/** Everything that the extension keeps, says or shows. Only the one message to Touchdown may hold the key. */
async function traces(c, p, said) {
  const view = await p.run(`const m=await import(chrome.runtime.getURL("panel/panel.js"));return JSON.stringify([m.ui.view,m.ui.settings,document.documentElement.outerHTML,[...document.querySelectorAll("input")].map((i)=>i.value)])`);
  const kept = await c.worker(`return JSON.stringify([await chrome.storage.local.get(null),await chrome.storage.session.get(null)])`);
  const sent = JSON.stringify(c.td.sent.filter((m) => m.method !== "provider/add"));
  return { view, kept, sent, said: said.join("\n") };
}

run("the first start goes step by step to the first task, and the key leaves no trace", { storage: FIRST, host: { info: NOBODY } }, async (c, p) => {
  const said = [];
  c.listeners.push((m) => (m.method === "Runtime.consoleAPICalled" || m.method === "Log.entryAdded") && said.push(JSON.stringify(m.params)));
  await p.wait("Before you start");
  assert.match(await p.text(), /from there to the model you choose\./);
  await p.answer("Agree and go on");
  await p.wait("Choose your model provider");
  const list = await p.text();
  for (const w of ["Example AI", "TensorFactory", "Ollama", "On this computer, not started", "Another server"]) assert.ok(list.includes(w), w);
  await p.click("Example AI");
  await p.wait("Pages go to Example AI.");
  const k = await p.run(`const k=document.getElementById("key");return [k.type,k.autocomplete,k.name,k.closest("form")===null,document.querySelector(".field a").href]`);
  assert.deepEqual(k, ["password", "off", "", true, "https://example.example/keys"]);

  // Nothing typed, then a wrong one.
  await p.answer("Save and test");
  await p.wait("Paste your key first.");
  await type(c, p, "key", "wrong-made-up-key-0815");
  await p.answer("Save and test");
  assert.ok(!(await field(p)), "empty at once");
  await p.wait("did not accept this key. Copy the whole key and paste it again");
  assert.ok(!Object.values(await traces(c, p, said)).join().includes("wrong-made-up-key-0815"));
  // Going back clears the field too.
  await type(c, p, "key", KEY);
  await p.click("All providers");
  assert.ok(!(await p.run(`return document.documentElement.outerHTML`)).includes(KEY));
  await p.click("Example AI");
  assert.equal(await field(p), "");

  await type(c, p, "key", KEY);
  await p.key("Enter", 13);
  await p.wait("Who checks risky steps?");
  assert.deepEqual(c.td.of("provider/add").at(-1), { provider: "example", key: KEY });
  assert.equal(c.td.of("provider/add").length, 2, "each key went out once");
  await p.answer("Model Two");
  await p.wait("What should we do?");
  assert.equal(c.td.of("reviewer/set").at(-1).model, "m2");

  // The same list in the settings: set up, tested again, removed.
  await p.click("#settings-button");
  await p.click("Models");
  await p.wait("Set up");
  await p.click("Example AI");
  await p.answer("Test again");
  await p.wait("It works. 2 models.");
  const all = await traces(c, p, said);
  for (const [where, text] of Object.entries(all)) for (const part of [KEY, KEY.slice(0, 11), KEY.slice(-6)]) assert.ok(!text.includes(part), `${part} in ${where}`);
  await p.answer("Remove");
  await until(() => c.td.of("provider/remove").length === 1);
  await until(async () => !/Set up/.test(await p.text()));
});

run("why it did not work is said in plain words, with what to do", { storage: { terminal: false }, host: { info: { ...NOBODY } } }, async (c, p) => {
  await p.wait("Choose your model provider");
  await p.click("Example AI");
  for (const [trouble, words] of [["offline", "Example AI cannot be reached. Check your internet connection"], ["no_models", "The key works, but Example AI offers no model for it."], ["failed", "This did not work with Example AI. Try again in a moment."]]) {
    c.td.trouble = trouble;
    await type(c, p, "key", KEY);
    await p.answer("Save and test");
    await p.wait(words);
    assert.equal(await field(p), "");
  }
  await p.click("All providers");
  await p.click("Ollama");
  assert.equal(await p.run(`return document.getElementById("address").value`), "http://localhost:11434/v1", "the address is filled in");
  await p.wait("Pages go to Ollama on this computer, and on to Ollama’s servers if you choose one of its cloud models.");
  assert.ok(!(await p.text()).includes("stay on this computer"), "nobody knows yet which model it will be");
  for (const [trouble, words] of [["not_running", "Nothing answers at this address. Start Ollama on this computer"], ["no_models", "Ollama runs, but it has no model yet."], ["bad_address", "This address does not work here."]]) {
    c.td.trouble = trouble;
    await p.answer("Save and test");
    await p.wait(words);
  }
  c.td.trouble = "";
  await p.answer("Save and test");
  await p.wait("Who checks risky steps?");
  assert.deepEqual(c.td.of("provider/add").at(-1), { provider: "ollama", address: "http://localhost:11434/v1" });
  await p.answer("Ask me instead");
  await p.wait("What should we do?");
  assert.equal(c.td.of("reviewer/set").length, 0, "nobody was chosen for the user");
});

run("signing in on the website opens one page, shows its code, and can be left", { storage: { terminal: false }, host: { info: { ...NOBODY } } }, async (c, p) => {
  let end;
  c.td.on["provider/sign_in"] = () => new Promise((yes, no) => (end = { yes, no }));
  const pages = () => c.worker(`return (await chrome.tabs.query({})).length`);
  await p.wait("Choose your model provider");
  const before = await pages();
  // Nobody is signing in, so no page opens.
  c.td.notice("provider/open", { provider: "tensorfactory", url: "https://sign.example/" });
  await pause(300);
  assert.equal(await pages(), before);
  await p.click("TensorFactory");
  await p.answer("Sign in on its website");
  await p.wait("Sign in on the page that has opened.");
  for (const url of ["http://sign.example/", "javascript:alert(1)", "file:///etc/hosts"]) c.td.notice("provider/open", { provider: "tensorfactory", url });
  await pause(300);
  assert.equal(await pages(), before, "only https");
  c.td.notice("provider/open", { provider: "tensorfactory", url: "https://sign.example/device", code: "WDJB-MJHT" });
  c.td.notice("provider/open", { provider: "tensorfactory", url: "https://sign.example/again" });
  await p.wait("WDJB-MJHT");
  await until(async () => (await pages()) === before + 1);
  await p.answer("Cancel");
  await until(() => c.td.of("provider/cancel").length === 1);
  end.no(Object.assign(new Error("Cancelled."), { data: { code: "cancelled" } }));
  await p.wait("Choose your model provider");
  assert.equal(await p.run(`return document.querySelector("[role=alert]")===null`), true, "leaving is no error");
  await p.click("TensorFactory");
  await p.answer("Sign in on its website");
  await until(() => c.td.of("provider/sign_in").length === 2);
  const tf = c.td.providers.find((x) => x.id === "tensorfactory");
  Object.assign(tf, { state: "ready", from: "saved", removable: true });
  end.yes(c.td.ready(tf));
  await p.wait("Who checks risky steps?");
});

run("a press counts although the sign-in that was left ends late, and its end changes nothing for the next one", { storage: { terminal: false }, host: { info: { ...NOBODY } } }, async (c, p) => {
  const ends = [];
  c.td.on["provider/sign_in"] = () => new Promise((_, no) => ends.push(no));
  const TF = c.td.providers.find((x) => x.id === "tensorfactory");
  /** Presses the button, lets `meanwhile` happen, and only then lets go. */
  const hold = async (words, meanwhile) => {
    const at = await until(() => p.run(`const b=[...document.querySelectorAll("button")].find((b)=>b.checkVisibility()&&b.textContent.startsWith(${JSON.stringify(words)}));if(!b)return null;const r=b.getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}`), 4000, words);
    await pause(600); // Right after it is drawn, a button takes no press.
    const mouse = (type) => c.send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, p.session);
    await mouse("mousePressed");
    meanwhile();
    await pause(300);
    await mouse("mouseReleased");
  };
  const asked = (method) => c.td.of(method).length;
  const wrong = [];
  const check = async (what, is) => { if (!(await until(is, 1500).catch(() => false))) wrong.push(what); };
  const late = () => ends.shift()(Object.assign(new Error("Cancelled."), { data: { code: "cancelled" } }));
  const same = () => c.td.notice("host/changed", { ...NOBODY });
  await p.wait("Choose your model provider");
  for (const [name, meanwhile] of [["nothing", () => {}], ["the same news from Touchdown", same], ["the late end", late]]) {
    /** A sign-in that was left, and whose end is still to come. */
    const left = async () => {
      if (meanwhile !== late) return;
      const before = asked("provider/sign_in");
      await p.click("TensorFactory");
      await p.answer("Sign in on its website");
      await until(() => asked("provider/sign_in") === before + 1);
      c.td.notice("provider/open", { provider: "tensorfactory", url: "https://sign.example/device", code: "WDJB-MJHT" });
      await p.wait("WDJB-MJHT");
      await p.answer("Cancel");
      await p.wait("Choose your model provider");
    };
    await left();
    await hold("TensorFactory", meanwhile);
    await check(`${name}: a provider of the list`, () => p.run(`return [...document.querySelectorAll("h2")].some((e)=>e.checkVisibility()&&e.textContent==="TensorFactory")`));
    await p.click("All providers").catch(() => {});

    await left();
    await p.click("TensorFactory");
    await type(c, p, "key", "wrong-made-up-key-0815");
    let before = asked("provider/add");
    await hold("Save and test", meanwhile);
    await check(`${name}: the key`, () => asked("provider/add") === before + 1 && c.td.of("provider/add").at(-1).key === "wrong-made-up-key-0815");
    await p.click("All providers");

    await left();
    await p.click("TensorFactory");
    before = asked("provider/sign_in");
    await hold("Sign in on its website", meanwhile);
    await check(`${name}: signing in`, () => asked("provider/sign_in") === before + 1);
    await pause(300);
    await check(`${name}: it still waits for the new sign-in`, () => p.run(`return document.body.innerText.includes("Sign in on the page that has opened")`));
    await p.click("All providers").catch(() => {});
    while (ends.length) late();
    await pause(300);
  }

  // The old end can also come after the new start.
  await p.click("TensorFactory");
  await p.answer("Sign in on its website");
  await until(() => ends.length === 1);
  await p.answer("Cancel");
  await p.click("TensorFactory");
  await p.answer("Sign in on its website");
  await until(() => ends.length === 2);
  late();
  await pause(300);
  await check("an old end after the new start", () => p.run(`return document.body.innerText.includes("Sign in on the page that has opened")`));
  assert.deepEqual(wrong, []);
  assert.equal(TF.state, "none");
});

run("a page or a session in a terminal cannot set up providers", { storage: { terminal: true } }, async (c, p) => {
  for (const [method, params] of [["provider/add", { provider: "example", key: "x" }], ["providers/list", {}], ["provider/remove", { provider: "example" }]]) await assert.rejects(c.td.request(method, params), undefined, method);
  c.web.page("nosy.example/", "x");
  await c.td.begin("look");
  await c.td.act({ kind: "open", url: "http://nosy.example/" });
  assert.equal(await c.look("nosy.example", "typeof chrome.runtime?.connect"), "undefined");
  assert.equal(c.td.sent.filter((m) => /^provider/.test(m.method)).length, 0);
  assert.ok(p);
});

run("Touchdown is missing: one line to copy, and it goes on by itself", { storage: FIRST, hostIsThere: false }, async (c, p) => {
  await p.wait("Connect Touchdown");
  const code = () => p.run(`return [...document.querySelectorAll(".command code")].map((e)=>e.textContent)`);
  assert.deepEqual(await code(), ["npm install -g @deepvariance/touchdown && touchdown chrome", "touchdown chrome"]);
  await p.click("Homebrew");
  assert.equal((await code())[0], "brew install deepvariance/tap/touchdown && touchdown chrome");
  // The user runs the command.
  c.connectHost();
  await p.wait("Before you start", 12_000);
});

for (const platform of ["Windows", "Chrome OS"]) {
  run(`on ${platform} it says that it does not run there yet`, { storage: FIRST, hostIsThere: false }, async (c, p) => {
    const userAgent = await p.run("return navigator.userAgent");
    await c.send("Emulation.setUserAgentOverride", { userAgent, platform, userAgentMetadata: { platform, platformVersion: "", architecture: "", model: "", mobile: false } }, p.session);
    await c.send("Page.reload", {}, p.session);
    await p.wait("Not on this computer yet");
    assert.ok(!(await p.text()).includes("npm install"));
  });
}

const TF = { id: "tf/x", name: "Model X", provider: "TensorFactory", local: false, ask: true };
run("TensorFactory gets its own yes on a screen of its own, and nobody chooses from an empty list", { storage: { ...FIRST, consent: { agreed: 1 } }, host: { info: { model: TF, reviewer: null } } }, async (c, p) => {
  c.td.on["models/list"] = () => ({ models: [TF], reviewers: [{ ...TF, id: "tf/y", name: "Model Y" }] });
  await p.wait("Use TensorFactory for this?");
  assert.ok((await p.text()).includes("keeps chats for 30 days"));
  assert.ok(!(await p.text()).includes("Who checks risky steps?"));
  await p.answer("Use TensorFactory");
  await p.wait("Who checks risky steps?");
  await p.wait("Model Y");
  await p.answer("Ask me instead");
  await p.wait("What should we do?");
});

run("without that yes the start screen comes, and the question about the second model waits", { storage: { ...FIRST, consent: { agreed: 1 } }, host: { info: { model: TF, reviewer: null } } }, async (c, p) => {
  c.td.on["models/list"] = () => ({ models: [TF], reviewers: [] });
  await p.wait("Use TensorFactory for this?");
  await p.answer("Choose another model");
  await p.wait("What should we do?");
  assert.ok(!(await p.text()).includes("Who checks risky steps?"));
  assert.equal((await c.worker("return await chrome.storage.local.get('reviewerAsked')")).reviewerAsked, undefined);
});
