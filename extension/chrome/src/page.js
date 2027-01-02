// Calls our fixed functions in a page. This is the only place that puts something into pages, and what it puts
// there are always the same five files. Names and values are data, never code.
import { Refusal } from "./rules.js";
import { ASLEEP } from "./words.js";

const FILES = ["page/clean.js", "page/read.js", "page/show.js", "page/act.js"];
const NAMES = new Set([
  "place", "read", "readOne", "find", "facts", "keep", "focusNow", "written", "posts", "formsHere", "waitForUser", "again", "hides", "holding", "prepare", "guard", "heard", "unguard", "focusField", "valueNow", "put", "choose",
  "press", "scroll", "attach", "settle", "remember", "changes", "cover", "uncover", "boxOf", "sign", "useUp", "pressed",
]);
const SLOW_MS = 10_000;
const ASLEEP_MS = 1500;

/** Runs in the page's isolated world. */
function callInPage(name, args) {
  // An element with this id must not count as ours.
  const page = Object.hasOwn(globalThis, "touchdownPage") ? globalThis.touchdownPage : null;
  return page?.facts ? page[name](args) : { missing: true };
}

/** Waits for an answer of a page, and not for long if Chrome has put its tab to sleep: then there is none. */
function within(ms, tabId, answer) {
  let end, look;
  const late = new Promise((_, no) => {
    end = setTimeout(() => no(new Refusal("timeout", "The page does not react.")), ms);
    look = setTimeout(async () => {
      if ((await chrome.tabs.get(tabId).catch(() => null))?.frozen) no(Object.assign(new Refusal("failed", ASLEEP), { asleep: true }));
    }, ASLEEP_MS);
  });
  return Promise.race([answer, late]).finally(() => (clearTimeout(end), clearTimeout(look)));
}

async function inject(target, name, args, ms) {
  const run = () => within(ms, target.tabId, chrome.scripting.executeScript({ target, func: callInPage, args: [name, args], injectImmediately: true }));
  let results = await run();
  const missing = results.filter((r) => r.result?.missing).map((r) => r.documentId);
  if (missing.length) {
    await within(ms, target.tabId, chrome.scripting.executeScript({ target: { tabId: target.tabId, documentIds: missing }, files: FILES, injectImmediately: true }));
    results = await run();
  }
  return results;
}

/** One frame. Without `documentId` the page itself. */
export async function call(tabId, documentId, name, args = {}, ms = SLOW_MS) {
  if (!NAMES.has(name)) throw new Error(`${name} is not on the list`);
  try {
    const [r] = await inject(documentId ? { tabId, documentIds: [documentId] } : { tabId }, name, args, ms);
    return r?.result ?? { error: "gone" };
  } catch (e) {
    if (e instanceof Refusal) throw e;
    if (/No tab with id/i.test(e.message)) throw new Refusal("gone", "The tab was closed.");
    // Chrome's own page says so for as long as it stands there. Trying again would never end.
    if (/showing error page/i.test(e.message)) return { error: "no_page" };
    if (/No document with id|Frame with ID|was removed|navigat/i.test(e.message)) return { error: "gone" };
    if (/Cannot access|cannot be scripted|permission|must request/i.test(e.message)) return { error: "no_access" };
    throw e;
  }
}

let drawn = 0;
/** What the user sees of the agent in this page. Calls can overtake each other, so each one has a higher number. */
export async function sign(tabId, what) {
  drawn = Math.max(drawn + 1, Date.now());
  return (await call(tabId, null, "sign", { ...what, n: drawn }, 2000).catch(() => null))?.wait || 0;
}

/** For the next click: the page's own code does not see the key that keeps new tabs in the background. */
export async function plainClick(tabId, documentId) {
  await within(2000, tabId, chrome.scripting.executeScript({ target: { tabId, documentIds: [documentId] }, world: "MAIN", files: ["page/plain.js"], injectImmediately: true }));
}

/** All frames that Chrome lets us into: `[{documentId, frameId, result}]`, the page itself first. */
export async function callAll(tabId, name, args = {}, ms = SLOW_MS) {
  if (!NAMES.has(name)) throw new Error(`${name} is not on the list`);
  try {
    const all = await inject({ tabId, allFrames: true }, name, args, ms);
    return all.filter((r) => r.result && !r.result.missing).sort((a, b) => a.frameId - b.frameId || 0);
  } catch (e) {
    if (e instanceof Refusal && e.code === "timeout") {
      // One frame that hangs must not take the page with it.
      const only = await call(tabId, null, name, args, ms);
      return only.error ? [] : [{ frameId: 0, documentId: null, result: only }];
    }
    if (e.asleep) throw e;
    if (/No tab with id/i.test(e.message)) throw new Refusal("gone", "The tab was closed.");
    return [];
  }
}
