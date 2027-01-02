// What must never be in the extension, whatever it does: other people's code, wide doors, and ways around the rules.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../chrome");
const files = fs.readdirSync(root, { recursive: true }).map(String).filter((f) => /\.(js|html|css|json)$/.test(f) && !f.startsWith("protocol"));
const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
const manifest = JSON.parse(read("manifest.json"));

test("no code from texts, from the internet or in the world of the page", () => {
  const never = [
    /\beval\s*\(/, /new Function/, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, /Runtime\.(evaluate|callFunctionOn|addBinding)/, /Page\.addScriptToEvaluate/,
    /importScripts/, /import\(/, /storage\.sync/, /onMessageExternal|onConnectExternal/, /window\.postMessage|parent\.postMessage/, /\bXMLHttpRequest\b|\bfetch\(|new WebSocket|sendBeacon/,
    /chrome\.(cookies|history|webRequest|proxy|privacy|management|browsingData)\b/, /setTimeout\(\s*["'`]/,
  ];
  // One small file runs in the world of the page, for a click. It gets nothing from us and hands nothing out.
  const main = files.filter((x) => /\.js$/.test(x)).flatMap((f) => [...read(f).matchAll(/\bMAIN\b[^}]*/g)].map((m) => [f, m[0]]));
  assert.deepEqual(main.map(([f]) => f), ["src/page.js"]);
  assert.match(main[0][1], /^MAIN", files: \["page\/plain\.js"\], injectImmediately: true $/);
  assert.ok(!/chrome\.|touchdown|dispatchEvent|globalThis/.test(read("page/plain.js").replace(/^\s*\/\/.*$/gm, "")));
  for (const f of files.filter((x) => /\.(js|html)$/.test(x))) for (const n of never) assert.ok(!n.test(read(f).replace(/^\s*(\/\/|\*).*$/gm, "")), `${n} in ${f}`);
});

test("pages in the extension load only their own files", () => {
  const html = read("panel/panel.html");
  assert.ok(!/<script(?![^>]*src="panel\.js")/.test(html) && !/\son\w+=/.test(html) && !/(src|href)="https?:/.test(html));
  for (const f of files.filter((x) => x.endsWith(".css"))) assert.ok(!/url\(|@import/.test(read(f)), f);
  assert.match(manifest.content_security_policy.extension_pages, /default-src 'none'|default-src 'self'/);
  assert.ok(!/unsafe|https?:|\*/.test(manifest.content_security_policy.extension_pages));
});

test("the manifest asks for no more than is needed and opens no door", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, "Touchdown");
  for (const k of ["web_accessible_resources", "content_scripts", "host_permissions", "sandbox", "chrome_url_overrides"]) assert.ok(!(k in manifest), k);
  // Without this line any other extension could connect.
  assert.deepEqual(manifest.externally_connectable, { ids: [], matches: [] });
  assert.deepEqual([...manifest.permissions].sort(), ["activeTab", "debugger", "declarativeNetRequest", "nativeMessaging", "scripting", "sidePanel", "storage", "tabGroups"]);
  assert.deepEqual(manifest.optional_permissions, ["downloads", "notifications"]);
  assert.deepEqual([...manifest.optional_host_permissions].sort(), ["http://*/*", "https://*/*"]);
});

test("the symbol is the football in every size", () => {
  for (const icons of [manifest.icons, manifest.action.default_icon]) {
    assert.deepEqual(Object.keys(icons), ["16", "32", "48", "128"]);
    for (const [size, f] of Object.entries(icons)) {
      const png = fs.readFileSync(path.join(root, f));
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [Number(size), Number(size)], f);
    }
  }
});

test("the texts have no long dashes, and nothing is minified", () => {
  for (const f of files) {
    assert.ok(!/\u2014|\u2013/.test(read(f)), f);
    if (f.endsWith(".js")) assert.ok(read(f).split("\n").length > 10 && read(f).length / read(f).split("\n").length < 130, `${f} is readable`);
  }
});

test("the debugger knows only the methods on its list", async () => {
  const heard = [];
  const listen = () => ({ addListener: (l) => heard.push(l) });
  globalThis.chrome = { debugger: { onEvent: listen(), onDetach: listen(), attach: async () => {}, detach: async () => {}, sendCommand: async (_, m) => (m === "Page.getFrameTree" ? { frameTree: { frame: { id: "f" } } } : {}) } };
  const { Debug } = await import("../../chrome/src/debug.js");
  const gone = [];
  const d = new Debug({ attached: () => {}, leaving: async () => () => {}, detached: (tab, reason) => gone.push([tab, reason]) });
  assert.equal(await d.attach(7), true);
  for (const m of ["Runtime.evaluate", "Page.addScriptToEvaluateOnNewDocument", "Network.getCookies", "Storage.getCookies", "Target.attachToTarget", "Target.sendMessageToTarget", "Target.getTargets", "Page.setBypassCSP"]) await assert.rejects(d.send(7, m), /not on the list/, m);
  // The user pressed Cancel in Chrome's own bar.
  heard[1]({ tabId: 7 }, "canceled_by_user");
  assert.deepEqual(gone, [[7, "canceled_by_user"]]);
  assert.equal(d.has(7), false);
  await assert.rejects(d.send(7, "Page.reload"), /not attached/);
  delete globalThis.chrome;
});

test("what is held is stopped before the debugger leaves, since Chrome would let it go", async () => {
  const heard = [];
  const sent = [];
  const listen = () => ({ addListener: (l) => heard.push(l) });
  globalThis.chrome = { debugger: { onEvent: listen(), onDetach: listen(), attach: async () => {}, detach: async () => sent.push("detach"), sendCommand: async (at, m, p) => {
    if (/Request$/.test(m)) sent.push([m, p.requestId, at.sessionId || ""]);
    return m === "Page.getFrameTree" ? { frameTree: { frame: { id: "f", loaderId: "l" } } } : {};
  } } };
  const { Debug } = await import("../../chrome/src/debug.js");
  let answer;
  const d = new Debug({ attached: () => {}, detached: () => {}, leaving: async () => (sent.push("forms closed"), () => sent.push("open again")), request: () => new Promise((yes) => (answer = yes)) });
  await d.attach(7);
  const pausedNow = (id, sessionId) => heard[0]({ tabId: 7, sessionId }, "Fetch.requestPaused", { requestId: id, frameId: "f", request: { url: "https://a.example/", method: "POST" } });
  pausedNow("one");
  pausedNow("two", "frame");
  const left = d.detach(7);
  pausedNow("late");
  await left;
  answer(true); // Too late.
  await new Promise((done) => setTimeout(done, 5));
  assert.deepEqual(sent, ["forms closed", ["Fetch.failRequest", "one", ""], ["Fetch.failRequest", "two", "frame"], ["Fetch.failRequest", "late", ""], "detach", "open again"]);
  delete globalThis.chrome;
});

test("a request that cannot be stopped takes the page with it, nothing is let go for a file, and a new worker stops what the old one held", async () => {
  const heard = [];
  const did = [];
  const listen = () => ({ addListener: (l) => heard.push(l) });
  let broken = false;
  globalThis.chrome = { debugger: {
    onEvent: listen(), onDetach: listen(), attach: async () => {}, detach: async ({ tabId }) => did.push(`detach ${tabId}`),
    getTargets: async () => [{ attached: true, tabId: 7 }, { attached: true, tabId: 8 }, { attached: false, tabId: 9 }, { attached: true }],
    sendCommand: async ({ tabId }, m) => {
      if (/failRequest|stopLoading|Fetch.disable/.test(m)) did.push(`${m} ${tabId}`);
      if (broken && /failRequest|stopLoading/.test(m)) throw new Error("no");
      return m === "Page.getFrameTree" ? { frameTree: { frame: { id: "f", loaderId: "l" } } } : {};
    },
  } };
  const { Debug } = await import("../../chrome/src/debug.js");
  const d = new Debug({ attached: () => {}, detached: () => {}, leaving: async (tab) => (did.push(`close ${tab}`), () => did.push(`open ${tab}`)), stuck: async (tab) => did.push(`page gone ${tab}`), request: () => new Promise(() => {}) });
  await d.attach(7);
  await d.leftovers();
  assert.deepEqual(did.splice(0), ["close 8", "Page.stopLoading 8", "detach 8", "open 8"]);
  assert.equal(await d.letFilesIn(7), true);
  did.length = 0;
  heard[0]({ tabId: 7 }, "Fetch.requestPaused", { requestId: "one", frameId: "f", request: { url: "https://a.example/", method: "POST" } });
  assert.equal(await d.letFilesIn(7), false);
  assert.deepEqual(did, [], "it stays held");
  broken = true;
  await d.detach(7);
  assert.deepEqual(did, ["close 7", "Fetch.failRequest 7", "Page.stopLoading 7", "page gone 7", "detach 7", "open 7"]);
  delete globalThis.chrome;
});
