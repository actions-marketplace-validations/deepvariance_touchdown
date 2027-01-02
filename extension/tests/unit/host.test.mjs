// The line to Touchdown, against the examples that both sides share, and what is kept in the profile.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Host, PROTOCOL } from "../../chrome/src/host.js";
import { read } from "../../chrome/src/store.js";
import { CONSENT_TEXT, FULL_TEXT, PROVIDER_TEXT, asksFirst, whereTo, goesTo } from "../../chrome/src/words.js";
import * as words from "../../chrome/src/words.js";

const examples = JSON.parse(fs.readFileSync(new URL("../../chrome/protocol/examples.json", import.meta.url)));
const all = Array.isArray(examples) ? examples : Object.values(examples).find(Array.isArray);
const tick = () => new Promise((d) => setTimeout(d, 5));

function line(answers = {}, info = { protocol: 1, touchdown: "0.16.0" }) {
  const l = { sent: [], closed: false };
  const port = {
    onMessage: { addListener: (f) => (l.say = f) }, onDisconnect: { addListener: (f) => (l.drop = f) }, disconnect: () => (l.closed = true),
    postMessage: (m) => {
      l.sent.push(m);
      if (m.method === "hello" && info) setTimeout(() => l.say({ jsonrpc: "2.0", id: m.id, ...(info.error ? { error: info.error } : { result: info }) }));
    },
  };
  l.host = new Host({ hello: async () => ({}), answers, changed: () => {}, connect: () => port });
  return l;
}

test("the worker knows every message of the shared examples", () => {
  const src = (f) => fs.readFileSync(new URL(`../../chrome/${f}`, import.meta.url), "utf8");
  const worker = src("worker.js");
  const sends = worker + src("src/gate.js") + src("src/host.js");
  const missing = new Set();
  for (const e of all) {
    const m = e.request || e.notice;
    if (m?.method && !(e.from === "host" ? worker.includes(`"${m.method}":`) : sends.includes(`"${m.method}"`))) missing.add(`${e.from} ${m.method}`);
  }
  assert.deepEqual([...missing], []);
  assert.ok(all.length > 20);
});

test("nothing is taken from Touchdown before both have said hello, and nothing unknown ever", async () => {
  const seen = [];
  const l = line({ known: () => seen.push(1) }, null);
  l.host.open();
  await tick();
  l.say({ jsonrpc: "2.0", id: 9, method: "known" });
  await tick();
  assert.deepEqual(seen, []);
  assert.equal(l.sent.at(-1).error.code, -32601);
  l.host.close();
  const ok = line({ known: () => { seen.push(1); return { fine: true }; } });
  await ok.host.open();
  ok.say({ jsonrpc: "2.0", id: 9, method: "known" });
  for (const [i, method] of ["constructor", "__proto__", "toString", "other"].entries()) ok.say({ jsonrpc: "2.0", id: 10 + i, method });
  for (const odd of [null, 5, "x", [], {}, { jsonrpc: "1.0", method: "known" }]) ok.say(odd);
  await tick();
  assert.deepEqual(seen, [1]);
  assert.equal(ok.sent.filter((m) => m.error?.code === -32601).length, 4);
  ok.host.close();
});

test("a message in parts is put together, and a broken one ends the line", async () => {
  const l = line({ big: ({ text }) => ({ size: text.length }) });
  await l.host.open();
  const whole = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "big", params: { text: "ä".repeat(5000) } });
  for (let i = 0; i < 3; i++) l.say({ part: { id: 1, at: i, of: 3, text: whole.slice(i * 2000, i === 2 ? undefined : (i + 1) * 2000) } });
  await tick();
  assert.equal(l.sent.at(-1).result.size, 5000);
  l.host.close();
  for (const bad of [{ id: 2, at: 1, of: 2, text: "x" }, { id: 2, at: 0, of: 1, text: "{" }, { id: 2, at: 0, of: 1, text: 5 }]) {
    const b = line();
    await b.host.open();
    b.say({ part: bad });
    assert.equal(b.host.state, "lost", JSON.stringify(bad));
    b.host.close();
  }
});

test("another version, a missing program and a lost line are told apart", async () => {
  const newer = line({}, { protocol: PROTOCOL.max + 1 });
  await newer.host.open();
  assert.deepEqual([newer.host.state, newer.host.problem, newer.closed], ["version", "extension", true]);
  const older = line({}, { error: { code: -32000, message: "", data: { code: "version", min: 0, max: 0 } } });
  await older.host.open();
  assert.deepEqual([older.host.state, older.host.problem], ["version", "touchdown"]);
  const none = new Host({ hello: async () => ({}), answers: {}, changed: () => {}, connect: () => { throw new Error("no"); } });
  await none.open();
  assert.equal(none.state, "missing");
  const l = line();
  await l.host.open();
  const waiting = l.host.request("session/list");
  l.drop();
  await assert.rejects(waiting, /lost/);
  assert.equal(l.host.state, "lost");
  l.host.close();
  assert.equal(l.host.state, "off");
});

test("odd, old and missing values in the profile mean no", () => {
  for (const odd of [undefined, null, true, "yes", 1, [], { agreed: 0 }, { agreed: "1" }, { agreed: true }, { on: "1" }, { on: CONSENT_TEXT + 1, agreed: CONSENT_TEXT + 1 }]) {
    const s = read({ consent: odd, full: odd, providers: odd, terminal: odd === true ? "true" : odd, askedAll: odd === true ? 1 : odd, openTabs: { a: 1 }, sites: odd === true ? odd : { "https://a.example": odd }, networks: { "10.0.0.1": odd === true ? "true" : odd } });
    const sites = odd === true ? [] : Object.keys(s.sites);
    assert.deepEqual([s.consent, s.full, s.providers.length, sites.length, Object.keys(s.networks).length, s.terminal, s.askedAll, s.openTabs], [false, false, 0, 0, 0, false, false, false], JSON.stringify(odd));
  }
  const s = read({ consent: { agreed: CONSENT_TEXT }, full: { on: FULL_TEXT }, providers: { TensorFactory: PROVIDER_TEXT, Other: true }, sites: { "https://a.example": true, "https://b.example": "true" } });
  assert.deepEqual([s.consent, s.full, s.providers, Object.keys(s.sites), s.mode], [true, true, ["TensorFactory"], ["https://a.example"], "auto"]);
  assert.equal(read({ mode: "full" }).mode, "auto");
});

test("pages are said to stay here only if both models run here", () => {
  const here = { name: "Model L", provider: "Ollama", id: "ollama:l", local: true };
  const main = { name: "Model A", provider: "Example AI", id: "a", local: false };
  const second = { name: "Checker", provider: "Other AI", id: "b", local: false };
  const part = "Before risky steps, part of the page goes to Other AI, which runs Checker.";
  const all = [
    ["both here", here, { ...here, name: "Small" }, "To Touchdown on this computer. Model L runs here too, so pages stay on this computer.", "Pages stay on this computer."],
    ["only the second one elsewhere", here, second, `To Touchdown on this computer. Model L runs here too. ${part}`, `Pages go to a model on this computer. ${part}`],
    ["only the main one elsewhere", main, here, "To Touchdown on this computer, and from there to Example AI, which runs Model A.", "Pages go to Example AI."],
    ["both elsewhere", main, second, `To Touchdown on this computer, and from there to Example AI, which runs Model A. ${part}`, `Pages go to Example AI. ${part}`],
  ];
  for (const [name, one, two, first, line] of all) {
    assert.equal(whereTo(one, two).text, first, name);
    assert.equal(goesTo(one, two).text, line, name);
  }
  assert.equal(whereTo(here, null).text, all[0][3], "nobody checks, so nobody else gets anything");
  assert.equal(goesTo(main, { ...second, provider: "Example AI" }).text, "Pages go to Example AI.", "one company is named once");
  assert.equal(goesTo({ name: "Another server", provider: "Another server", id: "other", local: false }, second).text, `Pages go to the server at this address. ${part}`);
  const tf = goesTo(here, { name: "Model Y", provider: "TensorFactory", id: "y", local: false });
  assert.match(tf.text, /part of the page goes to TensorFactory, which runs Model Y, if you agreed to that\. TensorFactory keeps chats for 30 days\. Some of its models are run by other companies/);
  assert.deepEqual([tf.at, tf.link], ["TensorFactory", "https://tensorfactory.ai/privacy"]);
});

test("a model on Ollama's servers is never said to run here, and Ollama is named", () => {
  const here = { name: "qwen3:8b", provider: "Ollama", id: "ollama:qwen3:8b", local: true };
  const cloud = { name: "big:cloud", provider: "Ollama", id: "ollama:big:cloud", local: false, runs: "cloud" };
  const open = { ...here, local: false, runs: "unknown" };
  const main = { name: "Model A", provider: "Example AI", id: "a", local: false };
  const start = "To Touchdown on this computer";
  const part = "Before risky steps, part of the page goes to Ollama’s servers, which run big:cloud.";
  const maybe = "Touchdown cannot tell whether qwen3:8b runs here or on other servers.";
  const all = [
    ["cloud, and the second one here", cloud, here, `${start}, and from there to Ollama’s servers, which run big:cloud.`, "Pages go to Ollama’s servers."],
    ["cloud, and nobody checks", cloud, null, `${start}, and from there to Ollama’s servers, which run big:cloud.`, "Pages go to Ollama’s servers."],
    ["cloud twice", cloud, { ...cloud, name: "small:cloud" }, `${start}, and from there to Ollama’s servers, which run big:cloud.`, "Pages go to Ollama’s servers."],
    ["here, and the second one cloud", here, cloud, `${start}. qwen3:8b runs here too. ${part}`, `Pages go to a model on this computer. ${part}`],
    ["another company, and the second one cloud", main, cloud, `${start}, and from there to Example AI, which runs Model A. ${part}`, `Pages go to Example AI. ${part}`],
    ["cloud, and the second one of another company", cloud, { ...main, name: "Checker" }, `${start}, and from there to Ollama’s servers, which run big:cloud. Before risky steps, part of the page goes to Example AI, which runs Checker.`, "Pages go to Ollama’s servers. Before risky steps, part of the page goes to Example AI, which runs Checker."],
    ["nobody knows", open, here, `${start}, and from there to Ollama on this computer. ${maybe}`, `Pages go to Ollama on this computer. ${maybe}`],
    ["nobody knows, and the second one cloud", open, cloud, `${start}, and from there to Ollama on this computer. ${maybe} ${part}`, `Pages go to Ollama on this computer. ${maybe} ${part}`],
    ["here, and nobody knows about the second one", here, { ...open, name: "x:1" }, `${start}. qwen3:8b runs here too. Before risky steps, part of the page goes to Ollama on this computer. ${maybe.replace("qwen3:8b", "x:1")}`, `Pages go to a model on this computer. Before risky steps, part of the page goes to Ollama on this computer. ${maybe.replace("qwen3:8b", "x:1")}`],
  ];
  for (const [name, one, two, first, line] of all) {
    assert.equal(whereTo(one, two).text, first, name);
    assert.equal(goesTo(one, two).text, line, name);
  }
  assert.deepEqual([here, cloud, open, main].map(words.placeOf), ["on this computer", "Ollama’s servers", "Ollama", "Example AI"]);
  // The line comes again when the next model, or the one that checks, runs on Ollama's servers.
  const keys = [[here, here], [cloud, here], [here, cloud], [open, here], [open, cloud]].map(([a, b]) => words.toldOf(a, b));
  assert.equal(new Set(keys).size, 5, keys.join(" | "));
});

test("Ollama without a sign-in is not about a key", () => {
  const says = "Ollama runs big:cloud on its own servers and needs you to sign in. Run `ollama signin` in a terminal, then try again.";
  const cloud = { name: "big:cloud", provider: "Ollama", id: "ollama:big:cloud", local: false, runs: "cloud" };
  assert.deepEqual(words.taskProblem("ollama_signin", says, cloud), ["Ollama refused the request", says, "Go on"]);
});

test("before a model is chosen, the address of a server promises nothing", () => {
  const at = (id, name, address, second) => words.goesToProvider({ id, name, address }, second).text;
  const here = "http://localhost:11434/v1";
  assert.equal(at("ollama", "Ollama", here), "Pages go to Ollama on this computer, and on to Ollama’s servers if you choose one of its cloud models.");
  assert.equal(at("ollama", "Ollama", "http://192.168.1.20:11434/v1"), "Pages go to Ollama, and on to Ollama’s servers if you choose one of its cloud models.");
  for (const a of ["http://localhost:1234/v1", "http://127.0.0.1:1234/v1", "http://[::1]:1234/v1"]) assert.equal(at("lmstudio", "LM Studio", a), "Pages go to LM Studio on this computer. Touchdown cannot tell whether its models run here or on other servers.");
  assert.equal(at("my-server", "my-server", "https://localhost.example/v1"), "Pages go to my-server.");
  assert.equal(at("other", "Another server", ""), "Pages go to the server at this address.");
  assert.equal(at("ollama", "Ollama", here, { name: "Checker", provider: "Other AI", id: "b", local: false }), `${at("ollama", "Ollama", here)} Before risky steps, part of the page goes to Other AI, which runs Checker.`);
});

test("another company behind the second model is told of again", () => {
  const main = { provider: "Example AI" };
  const keys = [null, { provider: "Example AI" }, { provider: "Ollama", local: true }, { provider: "Other AI" }, { provider: "Third AI" }].map((r) => words.toldOf(main, r));
  assert.deepEqual(keys, ["Example AI", "Example AI", "Example AI", "Example AI + Other AI", "Example AI + Third AI"]);
});

test("which company may get pages needs its own yes, and the line says where they go", () => {
  assert.equal(asksFirst({ provider: "TensorFactory", id: "x", local: false }), true, "also if Touchdown forgets to say so");
  assert.equal(asksFirst({ provider: "Example AI", id: "x", local: false, ask: true }), true);
  assert.equal(asksFirst({ provider: "Example AI", id: "x", local: false }), false);
  assert.equal(asksFirst({ provider: "This computer", id: "x", local: true }), false);
  assert.equal(goesTo({ local: true }).text, "Pages stay on this computer.");
  assert.equal(whereTo({ name: "Model L", local: true }).text, "To Touchdown on this computer. Model L runs here too, so pages stay on this computer.");
  assert.ok(!/stay on this computer/.test(whereTo({ name: "A", provider: "Example AI" }).text) && !/stay|Example/.test(whereTo(null).text), "nothing that contradicts it");
  assert.match(goesTo({ provider: "TensorFactory", id: "x" }).text, /keeps chats for 30 days/);
  assert.match(whereTo({ provider: "TensorFactory", id: "x" }).text, /keeps chats for 30 days\. Some of its models are run by other companies, which may keep what they receive or train on it\./);
  assert.equal(whereTo({ provider: "Example AI", id: "x", privacy: "javascript:alert(1)" }).link, "");
});
