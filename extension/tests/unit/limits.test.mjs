// No step may stand still for ever, whatever Chrome or a page does not answer.
import test, { beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";

const never = new Promise(() => {});
const event = { addListener: () => {} };
let heard = () => {};
const sent = [];
globalThis.chrome = {
  debugger: {
    onEvent: { addListener: (f) => (heard = f) }, onDetach: event,
    attach: async () => {}, detach: async () => {},
    sendCommand: async (_, method) => (sent.push(method), answers[method] ? answers[method]() : never),
  },
  permissions: { onAdded: event },
};
let answers = {};
const ready = { "Page.enable": () => ({}), "Page.getFrameTree": () => ({ frameTree: { frame: { id: "f", loaderId: "l" } } }), "Fetch.enable": () => ({}), "Network.enable": () => ({}), "Log.enable": () => ({}), "Target.setAutoAttach": () => ({}), "Emulation.setFocusEmulationEnabled": () => ({}), "Page.setInterceptFileChooserDialog": () => ({}), "Page.stopLoading": () => ({}) };
const { Debug } = await import("../../chrome/src/debug.js");
const { Steps } = await import("../../chrome/src/steps.js");
const { Tabs } = await import("../../chrome/src/tabs.js");
const { unreached } = await import("../../chrome/src/words.js");
const { Session } = await import("../../chrome/src/session.js");

const turn = () => new Promise((done) => setImmediate(done));
/** Time goes on, with a chance for everything that waits. */
async function go(ms) {
  for (let t = 0; t < ms; t += 500) mock.timers.tick(500), await turn();
}
/** What became of it so far. */
function watch(promise) {
  const w = { is: "waiting" };
  promise.then((v) => Object.assign(w, { is: "done", v }), (e) => Object.assign(w, { is: "refused", e }));
  return w;
}
beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] }));
afterEach(() => mock.timers.reset());

const debug = async () => {
  answers = { ...ready };
  const d = new Debug({ attached: () => {}, detached: () => {}, dialog: () => {}, leaving: async () => () => {}, request: async () => true, answeredFrom: () => {}, windowOpen: () => {}, stuck: async () => {} });
  assert.equal(await d.attach(1), true);
  return d;
};

test("a command that Chrome never answers ends with an error", async () => {
  const d = await debug();
  const w = watch(d.send(1, "Input.insertText", { text: "x" }));
  await go(9_000);
  assert.equal(w.is, "waiting");
  await go(2_000);
  assert.deepEqual([w.is, w.e.code], ["refused", "timeout"]);
  assert.match(w.e.message, /may have worked/);
});

test("the address that a form sends into a frame counts once, for a moment, and goes with the frame", async () => {
  const d = await debug();
  const url = "https://evil.example/?";
  const sends = (frameId, from = {}) => heard({ tabId: 1, ...from }, "Page.frameRequestedNavigation", { frameId, url, reason: "formSubmissionGet" });
  const is = async (frameId, other = url) => {
    const w = watch(d.isForm(1, frameId, other));
    await go(400);
    return w.v;
  };
  sends("a");
  assert.equal(await is("b"), false, "another frame");
  assert.equal(await is("a", "https://pay.example/"), false, "another address");
  assert.equal(await is("a"), true);
  assert.equal(await is("a"), false, "a second time");
  const late = watch(d.isForm(1, "a", url));
  mock.timers.tick(20);
  await turn();
  sends("a");
  mock.timers.tick(20);
  await turn();
  assert.equal(late.v, true, "the word of Chrome comes a moment after the request");
  sends("a", { sessionId: "inner" });
  assert.equal(await is("a"), true, "from a frame of another website");
  sends("a");
  await go(3_000);
  assert.equal(await is("a"), false, "much later");
  sends("a");
  sends("b");
  heard({ tabId: 1 }, "Page.frameDetached", { frameId: "a" });
  heard({ tabId: 1 }, "Page.frameNavigated", { frame: { id: "b", parentId: "a" } });
  assert.equal(d.tabs.get(1).addresses.size, 0, "gone, or another page");
  heard({ tabId: 1 }, "Page.frameRequestedNavigation", { frameId: "a", url, reason: "scriptInitiated" });
  assert.equal(await is("a"), false, "no form");
});

test("the time does not count while a message of the page is open", async () => {
  const d = await debug();
  heard({ tabId: 1 }, "Page.javascriptDialogOpening", { type: "confirm", message: "?" });
  const w = watch(d.send(1, "Input.insertText", { text: "x" }));
  await go(60_000);
  assert.equal(w.is, "waiting", "the user may think about it");
  heard({ tabId: 1 }, "Page.javascriptDialogClosed", {});
  await go(11_000);
  assert.equal(w.is, "refused");
});

test("a tab that lets files in stays so while a request of its page waits, and until the step is over", async () => {
  const d = await debug();
  const t = d.tabs.get(1);
  t.held.set("r1");
  assert.deepEqual([await d.letFilesIn(1), d.letsFilesIn(1)], [false, false], "its answer would be held, and the file never finished");
  t.held.clear();
  assert.equal(await d.letFilesIn(1), true);
  t.held.set("r2");
  assert.deepEqual([await d.letFilesIn(1), d.letsFilesIn(1)], [false, true], "done before the request came");
  await d.holdAgain(1);
  assert.equal(d.letsFilesIn(1), false);
});

test("a tab into which the debugger never comes is given up", async () => {
  answers = { ...ready, "Page.enable": null };
  const d = new Debug({ attached: () => {}, detached: () => {}, leaving: async () => () => {}, stuck: async () => {} });
  const w = watch(d.attach(1));
  await go(25_000);
  assert.deepEqual([w.is, w.v], ["done", false]);
});

const steps = () => {
  const gate = { host: { waiting: new Map() } };
  const s = new Steps({ debug: {}, gate, tabs: { sessions: new Map() }, settings: () => ({}) });
  return { s, gate, session: new Session({ id: "a" }) };
};

test("a step that stands still is given up, and what is left of it does nothing more", async () => {
  const { s, session } = steps();
  let open;
  const did = [];
  s.scroll = async () => {
    await new Promise((done) => (open = done));
    session.check();
    did.push("more");
  };
  const w = watch(s.run(session, { kind: "scroll" }));
  await go(58_000);
  assert.equal(w.is, "waiting");
  await go(4_000);
  assert.deepEqual([w.is, w.e.code], ["refused", "timeout"]);
  assert.match(w.e.message, /may have been done already/);
  await assert.rejects(s.run(session, { kind: "scroll" }), /has not come to its end/);
  open();
  await turn();
  await turn();
  assert.deepEqual(did, []);
  s.scroll = async () => "fine";
  assert.equal(await s.run(session, { kind: "scroll" }), "fine");
});

test("a step waits for as long as somebody is asked", async () => {
  const { s, gate, session } = steps();
  s.scroll = () => never;
  session.asks.push({});
  const w = watch(s.run(session, { kind: "scroll" }));
  await go(300_000);
  assert.equal(w.is, "waiting");
  session.asks.pop();
  gate.host.waiting.set(1, {});
  await go(100_000);
  assert.equal(w.is, "waiting", "the second model too");
  gate.host.waiting.clear();
  await go(62_000);
  assert.equal(w.is, "refused");
});

test("a new tab is out of the rules only while the debugger holds it, and never out of those for forms", async () => {
  let rules = [];
  chrome.declarativeNetRequest = {
    getSessionRules: async () => rules,
    updateSessionRules: async ({ removeRuleIds = [], addRules = [] }) => (rules = [...rules.filter((r) => !removeRuleIds.includes(r.id)), ...addRules]),
  };
  chrome.tabs = { query: async () => [{ id: 1 }, { id: 2 }] };
  chrome.permissions.contains = async () => true;
  const held = new Set();
  const tabs = new Tabs({ debug: { has: (id) => held.has(id) }, settings: () => ({ sites: {} }), sessions: new Map() });
  const session = new Session({ id: "a" });
  session.tabs.set("t1", { id: 2, site: "http://shop.example", answers: new Map() });
  session.current = "t1";
  await tabs.holdNewTabs(session, null);
  const names = (id) => rules.filter((r) => !r.condition.excludedTabIds.includes(id)).map((r) => r.id).sort((a, b) => a - b);
  const all = names(7);
  assert.ok(all.length > 5);
  await tabs.admit(7);
  assert.deepEqual(names(7), all, "nobody holds its pages");
  held.add(7);
  await tabs.admit(7);
  assert.deepEqual(names(7), [1, 4], "closed addresses and forms");
  assert.deepEqual(names(8), all);
  await tabs.lost(7);
  assert.deepEqual(names(7), all);
});

test("a website that did not come is named in one sentence", () => {
  assert.equal(unreached("shop.example", "net::ERR_NAME_NOT_RESOLVED"), "shop.example could not be reached: its name was not found.");
  assert.equal(unreached("shop.example", "net::ERR_SOMETHING_NEW"), "shop.example could not be reached.");
  assert.equal(unreached(""), "The website could not be reached.");
});
