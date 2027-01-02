// Every step of the tool has a judgement before it reaches a page. Whoever adds a step has to say here which one.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const read = (f) => fs.readFileSync(new URL(`../../chrome/${f}`, import.meta.url), "utf8");
const source = read("src/steps.js");

/** `looks`: reads only. `sites`: goes to an address, after the question about its website. `judged`: changes something. */
const STEPS = {
  open: "sites", tabs: "looks", use: "looks", close: "looks", read: "looks", find: "looks", click: "judged", type: "judged", key: "judged", scroll: "looks", hover: "judged",
  choose: "judged", fill: "judged", picture: "looks", console: "looks", network: "looks", upload: "judged", download: "judged", wait: "looks",
};
/** The functions of a class as [name, text]. */
const methods = [...source.matchAll(/^  (?:async )?(\w+)\([^\n]*\) \{\n([\s\S]*?)^  \}$/gm)].map(([, name, body]) => [name, body]);
const bodyOf = (name) => methods.find(([n]) => n === (name === "tabs" ? "list" : name))[1];
// What changes a page: real keys and clicks, and the functions of page/act.js that do something there.
const TOUCHES = /Input\.dispatch(Mouse|Key)Event|Input\.insertText|this\.(strike|mouse)\(|"(put|choose|press|attach)", \{/;

test("the protocol, the worker and this list know the same steps", () => {
  const table = read("protocol.md").split("| `step.kind` |")[1].split("\n\n")[0];
  const told = [...table.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]);
  const does = [...source.match(/const does = \{([^}]*)\}/)[1].matchAll(/(\w+): 1/g)].map((m) => m[1]);
  assert.deepEqual(told.sort(), Object.keys(STEPS).sort());
  assert.deepEqual(does.sort(), Object.keys(STEPS).sort());
});

test("whatever touches a page goes through the one door that wants a judgement", () => {
  const behind = methods.filter(([, body]) => TOUCHES.test(body)).map(([name]) => name);
  // These two are the hands of the others and are called by nobody else.
  assert.deepEqual(behind.filter((n) => !/this\.reach\(session, (?:f\.)?at\)/.test(bodyOf(n))).sort(), ["mouse", "pointAt", "strike"].filter((n) => behind.includes(n)).sort());
  for (const [name, body] of methods) if (/this\.(pointAt|strike)\(/.test(body) && !["pointAt"].includes(name)) assert.match(body, /this\.reach\(session, (?:f\.)?at\)/, name);
  for (const [name, how] of Object.entries(STEPS)) {
    const body = bodyOf(name);
    if (how === "judged") assert.match(body, /this\.(judge|weigh|mayWrite|gate\.step|enter)\(session/, name);
    if (how === "sites") assert.match(body, /this\.gate\.site\(session/, name);
    if (how === "looks") assert.doesNotMatch(body, TOUCHES, name);
  }
});

test("a step that nobody judged does nothing", async () => {
  globalThis.chrome = { permissions: { onAdded: { addListener() {} } }, tabs: { get: async () => null } };
  await import("../../chrome/page/clean.js");
  const { Steps } = await import("../../chrome/src/steps.js");
  const { Session } = await import("../../chrome/src/session.js");
  const { Gate } = await import("../../chrome/src/gate.js");
  const session = new Session({ id: "s" });
  session.begin({ task: 1, request: "x", mode: "auto" });
  const gate = new Gate({ settings: () => ({ full: null, providers: [], sites: {} }), host: {}, changed() {} });
  // Somebody writes a new step and forgets the judgement.
  class More extends Steps {
    click(s, { ref }) { return this.press(s, { ref, attached: false, tab: {} }); }
    async scroll(s) { await this.gate.step(s, { kind: "step" }); return this.reach(s, {}); }
  }
  const steps = new More({ gate, tabs: {}, debug: {}, settings: () => ({}) });
  await assert.rejects(steps.run(session, { kind: "click", ref: "e1" }), /without a judgement/);
  await steps.run(session, { kind: "scroll" });
  // The judgement of one step is none for the next.
  await assert.rejects(steps.run(session, { kind: "click", ref: "e1" }), /without a judgement/);
  delete globalThis.chrome;
});

test("a step belongs to its task, whatever begins after it", async () => {
  const { Session } = await import("../../chrome/src/session.js");
  const session = new Session({ id: "s" });
  session.begin({ task: 1, request: "one", mode: "auto" });
  const turn = session.turn();
  turn.doing = "first";
  assert.equal(session.doing, "first");
  turn.check();
  session.stop(false);
  session.task = null;
  session.begin({ task: 2, request: "two", mode: "auto" });
  session.check();
  assert.throws(() => turn.check(), /over/);
  assert.equal(turn.task, null);
  assert.equal(turn.stopped, true);
  turn.doing = "late";
  assert.equal(session.doing, "first");
  await assert.rejects(turn.race(new Promise(() => {})));
  // The end without Stop is no Stop, but nothing goes on either.
  const second = session.turn();
  session.task = null;
  assert.equal(second.stopped, false);
  assert.throws(() => second.check());
});

test("what the agent wrote and what the user agreed to belongs to the tab, outlives the worker, and goes with the tab", async () => {
  const kept = new Map();
  let isFull = false;
  const session = {
    get: async () => structuredClone(Object.fromEntries(kept)),
    set: async (all) => { if (isFull && JSON.stringify(all).includes("a long text")) throw new Error("QUOTA"); for (const [k, v] of Object.entries(JSON.parse(JSON.stringify(all)))) kept.set(k, v); },
    remove: async (key) => void kept.delete(key),
  };
  globalThis.chrome = { storage: { session } };
  const { Tabs } = await import("../../chrome/src/tabs.js");
  const make = () => Object.assign(new Tabs({ debug: {}, settings: {}, sessions: new Map() }), { unguard: async () => {} });
  const tabs = make();
  const closed = new Set(["pin"]);
  tabs.marksOf(1).wrote = { owners: new Set(["a.example"]), texts: ["a long text"] };
  tabs.marksOf(1).agreed = [{ owner: "a.example", at: 5, decided: "payment", words: "", facts: {}, forms: [{ url: "https://a.example/", closed, sent: [["pin", "secret"], ["amount", "5"]] }] }];
  assert.equal(tabs.marksOf(2).wrote, null);
  await tabs.saveMarks(1);
  await tabs.saveMarks(2);
  assert.ok(!JSON.stringify([...kept]).includes("secret"));
  // A new worker. The second tab was closed meanwhile.
  const again = make();
  await again.readMarks(new Set([1]));
  assert.deepEqual(again.marksOf(1).wrote, tabs.marksOf(1).wrote);
  assert.deepEqual(again.marksOf(1).agreed[0].forms[0].closed, closed);
  assert.deepEqual(again.marksOf(1).agreed[0].forms[0].sent, [["pin", "•"], ["amount", "5"]]);
  assert.deepEqual([...kept.keys()], ["marks 1"]);
  // Without room the website stays known.
  isFull = true;
  kept.clear();
  await again.saveMarks(1);
  assert.deepEqual(kept.get("marks 1").wrote, { owners: ["a.example"], texts: [] });
  again.closed(1);
  await new Promise((done) => setTimeout(done));
  assert.deepEqual([again.marksOf(1), kept.size], [{ wrote: null, agreed: [] }, 0]);
  delete globalThis.chrome;
});

test("a step that fails because its task is over says that, and nothing about the page", async () => {
  globalThis.chrome = { permissions: { onAdded: { addListener() {} } } };
  const { Steps } = await import("../../chrome/src/steps.js");
  const { Session } = await import("../../chrome/src/session.js");
  const { Refusal } = await import("../../chrome/src/rules.js");
  const session = new Session({ id: "s" });
  class Late extends Steps {
    async picture() {
      if (this.ends) session.task = null;
      throw new Refusal("failed", "Chrome does not let Touchdown watch this tab.");
    }
  }
  const steps = new Late({ gate: { host: { waiting: new Set() } }, tabs: {}, debug: {}, settings: () => ({}) });
  session.begin({ task: 1, request: "x", mode: "auto" });
  await assert.rejects(steps.run(session, { kind: "picture" }), /does not let/);
  steps.ends = true;
  await assert.rejects(steps.run(session, { kind: "picture" }), /This task is over/);
  delete globalThis.chrome;
});
