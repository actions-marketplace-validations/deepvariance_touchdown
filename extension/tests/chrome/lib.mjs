// Starts a real Chrome with an empty profile, the extension, a local web server and a stand-in for Touchdown.
// Every host name leads to the local server, so nothing leaves this computer.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const EXTENSION = path.resolve(HERE, "../../chrome");
const CHROME =
  process.env.CHROME ||
  ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => fs.existsSync(p));
export const pause = (ms) => new Promise((done) => setTimeout(done, ms));

export async function until(what, ms = 5000, say = "") {
  const end = Date.now() + ms;
  for (;;) {
    const v = await what();
    if (v) return v;
    if (Date.now() > end) throw new Error(`waited in vain: ${say || what}`);
    await pause(30);
  }
}

/** A server for all sites. `log` is what was really sent: ["GET mail.example/inbox", ...]. */
export async function serve() {
  const log = [];
  const routes = new Map();
  const server = http.createServer(async (q, r) => {
    const host = q.headers.host.replace(/:\d+$/, "");
    const url = new URL(q.url, "http://x");
    let body = "";
    for await (const c of q) body += c;
    const key = `${host}${url.pathname}`;
    if (url.pathname !== "/favicon.ico") log.push(`${q.method} ${host}${q.url}${body ? " " + body : ""}`);
    const page = routes.has(key) ? routes.get(key) : routes.get(`*${url.pathname}`);
    if (page === undefined) return r.writeHead(404, { "content-type": "text/html" }).end("<title>Nothing</title>Not here");
    if (page === null) return; // It takes the request and never answers.
    if (page === false) return setTimeout(() => r.destroy(), 1500); // It breaks the line.
    const [status, headers, text, slow = 0, first = 0] = typeof page === "function" ? page(url, body, q) : typeof page === "string" ? [200, {}, page] : page;
    if (first) await pause(first);
    r.writeHead(status, { "content-type": "text/html; charset=utf-8", connection: "close", ...headers });
    if (slow) {
      r.write(text);
      await pause(slow);
    }
    r.end(text);
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  // Chrome tries `localhost` first at ::1 and then at 127.0.0.1. So the names that lead there change their address
  // with this second door, like a name whose owner gives another answer the next time.
  const second = http.createServer((q, r) => server.emit("request", q, r));
  const door = {
    // Chrome keeps a spare line to the first address, which goes here.
    open: () => new Promise((done) => (second.listening ? done() : second.listen(port, "::1", () => (server.closeAllConnections(), setTimeout(done, 100))))),
    close: () => new Promise((done) => (second.listening ? (second.close(done), second.closeAllConnections()) : done())),
  };
  return { log, port, door, page: (at, what) => routes.set(at, what), close: () => (door.close(), server.close()) };
}

/** Without a window on the screen, so that nobody's work is disturbed. `VISIBLE=1` shows one, which takes the screen. */
export const VISIBLE = process.env.VISIBLE === "1";

/** Closes this Chrome and deletes its folder when the program `parent` is gone, however that ended. Nothing else can after a kill. */
export function watchOver(parent, chrome, dir) {
  spawn("/bin/sh", ["-c", `
    while kill -0 "$1" 2>/dev/null; do
      kill -0 "$2" 2>/dev/null || exit 0
      sleep 1
    done
    case "$(ps -ww -o command= -p "$2")" in *"$3"*) kill -9 "$2"; sleep 1;; esac
    case "$3" in */tdchrome-*) rm -rf "$3";; esac`, "sh", String(parent), String(chrome), dir], { stdio: "ignore", detached: true }).unref();
}

/** `sites`: which sites Chrome has allowed: "all", or patterns. `storage`: what the user has set. `manyFiles`: Chrome lets each website save several files without asking the user. `popups`: the user allows new windows at any time. */
export async function start({ sites = "all", storage = {}, permissions = [], host = {}, hostIsThere = true, size = "1100,800", dark = false, real = null, manyFiles = false, popups = false } = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "tdchrome-"));
  const web = await serve();
  const copy = path.join(dir, "ext");
  fs.cpSync(EXTENSION, copy, { recursive: true });
  // Chrome's own question for a site cannot be answered by a script. The copy for tests has the answer already.
  const file = path.join(copy, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
  manifest.host_permissions = sites === "all" ? ["https://*/*", "http://*/*"] : sites;
  manifest.permissions.push(...permissions);
  if (permissions.length) delete manifest.optional_permissions;
  fs.writeFileSync(file, JSON.stringify(manifest));

  const td = await touchdown(path.join(dir, "s"), host);
  const profile = path.join(dir, "p");
  fs.mkdirSync(path.join(profile, "NativeMessagingHosts"), { recursive: true });
  fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
  const downloads = path.join(dir, "downloads");
  fs.writeFileSync(path.join(profile, "Default", "Preferences"), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false }, savefile: { default_directory: downloads }, ...(manyFiles || popups ? { profile: { default_content_setting_values: { ...(manyFiles ? { automatic_downloads: 1 } : {}), ...(popups ? { popups: 1 } : {}) } } } : {}) }));
  const run = path.join(dir, "host.sh");
  // Some folders, such as the desktop on a Mac, are closed to programs that Chrome starts.
  fs.copyFileSync(path.join(HERE, "bridge.mjs"), path.join(dir, "bridge.mjs"));
  fs.writeFileSync(run, `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, "bridge.mjs")}" "${path.join(dir, "s")}" "$@" 2>"${path.join(dir, "host.log")}"\n`, { mode: 0o755 });
  // The real program instead, with settings of its own.
  if (real) {
    fs.mkdirSync(path.join(dir, "own/chrome"), { recursive: true, mode: 0o700 });
    if (real.config) fs.writeFileSync(path.join(dir, "own/config.toml"), real.config);
    fs.copyFileSync(real.program, path.join(dir, "own/chrome/touchdown"));
  }
  if (real) fs.writeFileSync(run, `#!/bin/sh\n${Object.entries({ HOME: dir, TOUCHDOWN_HOME: path.join(dir, "own"), ...real.env }).map(([k, v]) => `export ${k}="${v}"\n`).join("")}exec "${path.join(dir, "own/chrome/touchdown")}" "$1" 2>"${path.join(dir, "host.log")}"\n`, { mode: 0o755 });
  const id = "olcmeoanlibmjnilpdomjecancdohnkj";
  const connectHost = () => {
    fs.writeFileSync(path.join(profile, "NativeMessagingHosts", "com.deepvariance.touchdown.json"), JSON.stringify({ name: "com.deepvariance.touchdown", description: "Test", path: run, type: "stdio", allowed_origins: [`chrome-extension://${id}/`] }));
  };
  if (hostIsThere) connectHost();

  // Without https, Chrome holds back files such as PDFs until the user presses Keep. files.example counts as safe.
  let chrome = null;
  let worker = "";
  const launch = () => {
    chrome = spawn(CHROME, [
      `--user-data-dir=${profile}`, ...(VISIBLE ? [] : ["--headless=new"]), "--remote-debugging-pipe", "--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--password-store=basic",
      "--disable-sync", "--disable-background-networking", "--disable-component-update", "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,OptimizationHints,LocalNetworkAccessChecks",
      `--host-resolver-rules=MAP *.google.com ~NOTFOUND, MAP *.googleapis.com ~NOTFOUND, MAP *.nowhere.example ~NOTFOUND, MAP *.refuses.example 127.0.0.1:1, MAP *.flip.example localhost:${web.port}, MAP * 127.0.0.1:${web.port}`, `--window-size=${size}`, "--lang=en-US", "--unsafely-treat-insecure-origin-as-secure=http://files.example", ...(dark ? ["--force-dark-mode"] : []), "about:blank",
    ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    if (chrome.pid) watchOver(process.pid, chrome.pid, dir);
  };

  let last = 0;
  let text = "";
  const waiting = new Map();
  const listeners = [];
  const listen = () => chrome.stdio[4].on("data", (d) => {
    text += d;
    for (let i; (i = text.indexOf("\0")) >= 0; ) {
      const m = JSON.parse(text.slice(0, i));
      text = text.slice(i + 1);
      if (!m.id) for (const l of listeners) l(m);
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w) m.error ? w[1](new Error(JSON.stringify(m.error))) : w[0](m.result);
    }
  });
  launch();
  listen();
  const send = (method, params = {}, sessionId) => new Promise((yes, no) => {
    waiting.set(++last, [yes, no]);
    chrome.stdio[3].write(JSON.stringify({ id: last, method, params, sessionId }) + "\0");
  });
  const evaluate = async (sessionId, code, gesture = false) => {
    const r = await send("Runtime.evaluate", { expression: `(async()=>{${code}})()`, awaitPromise: true, returnByValue: true, userGesture: gesture }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const attach = async (targetId) => (await send("Target.attachToTarget", { targetId, flatten: true })).sessionId;
  const target = (find) => until(async () => (await send("Target.getTargets")).targetInfos.find(find), 8000, "a target");

  await send("Extensions.loadUnpacked", { path: copy });
  const errors = [];
  listeners.push((m) => {
    if (m.method === "Runtime.exceptionThrown") errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === "Runtime.consoleAPICalled" && m.params.type === "error") errors.push(m.params.args.map((a) => a.description || a.value).join(" "));
  });
  const findWorker = async () => {
    worker = await attach((await target((t) => t.type === "service_worker" && t.url.includes(id))).targetId);
    await send("Runtime.enable", {}, worker);
  };
  await findWorker();
  await pause(1200);
  await evaluate(worker, `await chrome.storage.local.set(${JSON.stringify({ consent: { agreed: 1 }, terminal: true, askedAll: true, networks: { "127.0.0.1": true }, ...storage })})`);

  const c = {
    id, dir, downloads, web, connectHost, send, evaluate, attach, target, errors, listeners,
    get pid() { return chrome.pid; },
    findWorker,
    /** Chrome ends at once, as in a crash or when the computer is switched off, and is opened again. */
    async restart() {
      const over = new Promise((done) => chrome.once("exit", done));
      chrome.kill("SIGKILL");
      await over;
      await pause(500);
      text = "";
      td.hello = null;
      launch();
      listen();
      await send("Target.getTargets");
      await pause(1500);
      if (!(await send("Target.getTargets")).targetInfos.some((t) => t.url.includes(id))) await send("Extensions.loadUnpacked", { path: copy });
      await findWorker();
    },
    worker: (code) => evaluate(worker, code),
    td,
    /** What page `address` holds, for looking at the outcome. It uses Chrome's own test door and not the extension. */
    async look(part, code) {
      const s = await attach((await target((t) => /page|iframe/.test(t.type) && t.url.includes(part))).targetId);
      try {
        return await evaluate(s, `return ${code}`, true);
      } finally {
        await send("Target.detachFromTarget", { sessionId: s });
      }
    },
    /** The user's own press in a page: on the middle of an element, or a key. Nothing lies between down and up. */
    async press(part, { on, key, move = 0 }) {
      const { targetId } = await target((t) => t.type === "page" && t.url.includes(part));
      const s = await attach(targetId);
      try {
        await send("Target.activateTarget", { targetId });
        await send("Emulation.setFocusEmulationEnabled", { enabled: true }, s);
        const at = on && (await evaluate(s, `const r = document.querySelector(${JSON.stringify(on)}).getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}`));
        const all = at ? ["mouseMoved", "mousePressed", "mouseReleased"].map((type) => ["Input.dispatchMouseEvent", { type, ...at, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) }]) : ["keyDown", "keyUp"].map((type) => ["Input.dispatchKeyEvent", { type, key, code: key, windowsVirtualKeyCode: key === "Enter" ? 13 : key.toUpperCase().charCodeAt(0), ...(type === "keyDown" ? { text: key === "Enter" ? "\r" : key } : {}) }]);
        // A hand moves there first. Between down and up there is nothing.
        if (at) await send(...all.shift(), s), await pause(move);
        await Promise.race([Promise.all(all.map(([m, p]) => send(m, p, s))), pause(3000)]);
      } finally {
        await send("Target.detachFromTarget", { sessionId: s }).catch(() => {});
      }
    },
    /** The panel as a page of its own, with the size of the real one. */
    async panel({ width = 400, height = 700, dark: isDark = false, scale = 2 } = {}) {
      const { targetId } = await send("Target.createTarget", { url: `chrome-extension://${id}/panel/panel.html`, background: true });
      const s = await attach(targetId);
      await send("Runtime.enable", {}, s);
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: scale, mobile: false }, s);
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: isDark ? "dark" : "light" }] }, s);
      await send("Emulation.setFocusEmulationEnabled", { enabled: true }, s);
      const p = {
        session: s, targetId,
        run: (code) => evaluate(s, code),
        text: () => evaluate(s, "return document.body?.innerText ?? ''"),
        /** A real click on the element with this text or selector. */
        async click(what) {
          const at = await until(() => evaluate(s, `
            const what = ${JSON.stringify(what)};
            const seen = (e) => e.checkVisibility() && e.getBoundingClientRect().width;
            const all = [...document.querySelectorAll("button, a, input, select, label")].filter(seen);
            const el = /^[#.\\[]/.test(what) ? [...document.querySelectorAll(what)].find(seen) : all.find((e) => e.innerText?.trim() === what) || all.find((e) => e.innerText?.includes(what)) || all.find((e) => e.getAttribute("aria-label") === what);
            if (!el) return null;
            el.scrollIntoView({block: "nearest"});
            const r = el.getBoundingClientRect();
            return {x: r.x + r.width / 2, y: r.y + r.height / 2};`), 4000, `“${what}” in the panel`);
          for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...at, button: "left", clickCount: 1 }, s);
        },
        async type(words) {
          await evaluate(s, `document.getElementById("text").focus()`);
          await send("Input.insertText", { text: words }, s);
        },
        async key(key, code, modifiers = 0) {
          const base = { key, code: key, windowsVirtualKeyCode: code, modifiers };
          await send("Input.dispatchKeyEvent", { type: key === "Enter" ? "keyDown" : "rawKeyDown", ...base, ...(key === "Enter" ? { text: "\r" } : {}) }, s);
          await send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, s);
        },
        wait: (words, ms) => until(async () => (await p.text()).includes(words), ms, `“${words}” in the panel`).catch(async (e) => { throw new Error(`${e.message}\nIt shows:\n${await p.text()}`); }),
        async shot(name) {
          const { data } = await send("Page.captureScreenshot", { format: "png" }, s);
          fs.writeFileSync(name, Buffer.from(data, "base64"));
        },
        answer: async (label) => {
          await pause(600);
          await p.click(label);
        },
      };
      return p;
    },
    async stop() {
      await Promise.race([send("Browser.close").catch(() => {}), pause(3000)]);
      await pause(300);
      if (chrome.exitCode === null) chrome.kill("SIGKILL");
      td.close();
      web.close();
      await pause(200);
      // Helpers of Chrome may still write for a moment.
      for (let i = 0; fs.existsSync(dir); i++) {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch (e) {
          if (i > 40) throw e;
          await pause(250);
        }
      }
    },
  };
  try {
    if (hostIsThere && !real && storage.terminal !== false) await until(() => td.hello, 8000, "hello from the extension");
  } catch (e) {
    const state = await evaluate(worker, "return JSON.stringify([await chrome.storage.local.get(null), await chrome.action.getTitle({})])").catch((x) => x.message);
    const log = fs.existsSync(path.join(dir, "host.log")) ? fs.readFileSync(path.join(dir, "host.log"), "utf8") : "the host was not started";
    await c.stop();
    throw new Error(`${e.message}\n${log}\n${errors.join("\n")}\n${state}`);
  }
  return c;
}

/** The stand-in for Touchdown. `on[method]` answers requests, `sent` keeps everything that came. */
async function touchdown(socket, { info = {}, on = {} } = {}) {
  let line = null;
  let last = 0;
  const waiting = new Map();
  const td = {
    hello: null, sent: [], raw: "", lines: 0,
    info: { protocol: 1, touchdown: "0.16.0", signed_in: true, model: { id: "m1", name: "Model One", provider: "Example AI", local: false }, reviewer: { id: "r1", name: "Reviewer", provider: "Example AI", local: false }, mode: "auto", folders: [], ...info },
    on: {
      "browser/review": () => ({ answer: "allow", reason: "" }),
      "session/new": ({ mode, model }) => ({ session: `s${++last}`, mode, model: td.models.find((m) => m.id === model) || td.info.model, folder: null }),
      "session/prompt": () => ({ outcome: "finished" }),
      "session/steer": () => ({}), "session/close": () => ({}), "session/list": () => ({ sessions: [] }),
      "session/set": ({ mode, model }) => ({ mode: mode || "auto", model: td.models.find((m) => m.id === model) || td.info.model }),
      "reviewer/set": ({ model }) => ({ reviewer: (td.info.reviewer = td.models.find((m) => m.id === model)) }),
      "providers/list": () => ({ providers: td.providers }),
      "provider/add": ({ provider, key, address }) => {
        const no = (code) => { throw Object.assign(new Error("It did not work."), { data: { code } }); };
        if (key && key !== td.key) no("key_refused");
        if (td.trouble) no(td.trouble);
        let p = td.providers.find((x) => x.id === provider);
        if (!p) td.providers.push((p = { id: "my-server", name: "my-server", how: ["address", "key"] }));
        Object.assign(p, { state: "ready", from: "saved", removable: true, ...(address ? { address } : {}) });
        return td.ready(p);
      },
      "provider/test": ({ provider }) => {
        if (td.trouble) throw Object.assign(new Error("It did not work."), { data: { code: td.trouble } });
        return { provider: td.providers.find((x) => x.id === provider), models: td.models };
      },
      "provider/remove": ({ provider }) => {
        const p = td.providers.find((x) => x.id === provider);
        Object.assign(p, { state: "none", removable: false });
        delete p.from;
        return {};
      },
      "models/list": () => ({ models: td.models, reviewers: td.models }),
      ...on,
    },
    models: [{ id: "m1", name: "Model One", provider: "Example AI", local: false }, { id: "m2", name: "Model Two", provider: "This computer", local: true }],
    // Made up, and the only one that is accepted here.
    key: "made-up-key-4711-abcdef",
    trouble: "",
    providers: [
      { id: "example", name: "Example AI", how: ["key"], state: "none", removable: false, key_page: "https://example.example/keys" },
      { id: "tensorfactory", name: "TensorFactory", how: ["browser", "key"], state: "none", removable: false, key_page: "https://tensorfactory.ai/keys" },
      { id: "ollama", name: "Ollama", how: ["address"], state: "none", removable: false, address: "http://localhost:11434/v1", running: false },
    ],
    /** What Touchdown says once a provider can be used. */
    ready: (p) => {
      Object.assign(td.info, { signed_in: true, model: td.models[0] });
      td.notice("host/changed", { signed_in: true, model: td.info.model, reviewer: td.info.reviewer });
      return { provider: p, models: td.models };
    },
    alive: true,
    /** Ends the open tasks, for tests whose `session/prompt` never comes back. */
    finish: (result) => { for (const id of td.open.splice(0)) td.write({ jsonrpc: "2.0", id, result }); },
    fail: (message, code = "failed") => { for (const id of td.open.splice(0)) td.write({ jsonrpc: "2.0", id, error: { code: -32000, message, data: { code } } }); },
    open: [],
    write: (m) => line?.write(JSON.stringify(m) + "\n"),
    notice: (method, params = {}) => td.write({ jsonrpc: "2.0", method, params }),
    update: (session, update) => td.notice("session/update", { session, update }),
    request: (method, params = {}) => new Promise((yes, no) => {
      const id = ++last;
      waiting.set(id, [yes, no]);
      td.write({ jsonrpc: "2.0", id, method, params });
    }),
    of: (method) => td.sent.filter((m) => m.method === method).map((m) => m.params),
    /** A task of a session in a terminal, so that no panel is needed. */
    async begin(request = [], { session = "term", mode = "auto", ...more } = {}) {
      td.task = (td.task || 0) + 1;
      td.session = session;
      await td.request("browser/begin", { session, task: td.task, terminal: true, project: "shop", mode, model: td.info.model, request: [request].flat(), ...more });
    },
    act: (step, more = {}) => td.request("browser/act", { session: td.session, task: td.task, step, ...more }),
    /** The error code of a step that must not work. */
    refused: async (step) => {
      try {
        const r = await td.act(step);
        return `it worked: ${r.text}`;
      } catch (e) {
        return e.data?.code;
      }
    },
    /** All text of the page, and the name of the element whose line has these words. */
    read: async (step = {}) => (await td.act({ kind: "read", max: 12000, ...step })).page.map((p) => p.text).join("\n"),
    ref: async (words) => {
      const text = await td.read();
      const l = text.split("\n").find((x) => x.includes(words));
      const at = l?.indexOf(words);
      const ref = l?.slice(0, at + 1).match(/.*\[(e\d+)\]/)?.[1];
      if (!ref) throw new Error(`no element “${words}” in:\n${text}`);
      return ref;
    },
    /** Touchdown goes away in the middle of something. */
    cut: () => ((td.hello = null), line?.destroy()),
    close: () => (clearInterval(beat), server.close(), line?.destroy()),
  };
  const beat = setInterval(() => td.alive && td.notice("browser/alive"), 1000);
  const server = net.createServer((s) => {
    if (td.away) return s.destroy();
    s.on("close", () => td.ended?.());
    line = s;
    td.lines++;
    td.hello = null;
    let text = "";
    s.on("error", () => {});
    s.on("data", (d) => {
      text += d;
      td.raw += d;
      for (let i; (i = text.indexOf("\n")) >= 0; ) {
        const m = JSON.parse(text.slice(0, i));
        text = text.slice(i + 1);
        receive(m);
      }
    });
  });
  async function receive(m) {
    if (!m.method) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w) m.error ? w[1](Object.assign(new Error(m.error.message), { data: m.error.data, code: m.error.code })) : w[0](m.result);
      return;
    }
    td.sent.push(m);
    if (m.method === "hello") {
      const own = td.on.hello?.(m.params);
      if (own?.error) return td.write({ jsonrpc: "2.0", id: m.id, error: own.error });
      td.write({ jsonrpc: "2.0", id: m.id, result: td.info });
      return void setTimeout(() => (td.hello = m.params), 100);
    }
    if (m.id === undefined) return;
    if (m.method === "session/prompt") td.open.push(m.id);
    try {
      const f = td.on[m.method];
      if (!f) throw Object.assign(new Error("Unknown request."), { code: -32601 });
      const result = (await f(m.params)) ?? {};
      td.open = td.open.filter((id) => id !== m.id);
      td.write({ jsonrpc: "2.0", id: m.id, result });
    } catch (e) {
      td.write({ jsonrpc: "2.0", id: m.id, error: { code: e.code || -32000, message: e.message, data: e.data } });
    }
  }
  await new Promise((done) => server.listen(socket, done));
  return td;
}
