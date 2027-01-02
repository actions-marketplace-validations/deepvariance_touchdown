// Chrome's debugger, for the few things that nothing else can do: real clicks and keys, pictures of tabs in the
// background, errors, requests, and holding a page request until it is allowed. No code can be sent through here.

import { Refusal } from "./rules.js";

const METHODS = new Set([
  "Page.enable", "Page.getFrameTree", "Page.navigate", "Page.reload", "Page.stopLoading", "Page.captureScreenshot",
  "Page.handleJavaScriptDialog", "Page.setInterceptFileChooserDialog",
  "Fetch.enable", "Fetch.disable", "Fetch.continueRequest", "Fetch.failRequest",
  "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText",
  "Network.enable", "Log.enable",
  // Only on and off, to hear the console. Nothing of `Runtime` that runs something.
  "Runtime.enable", "Runtime.disable",
  "Emulation.setFocusEmulationEnabled",
  // Frames of other websites run in processes of their own. Without this, nothing is heard or held there.
  "Target.setAutoAttach", "Runtime.runIfWaitingForDebugger",
]);

const KEEP = 200;
/** So long after the word of Chrome that a form sends an address, the request for it counts as that form. */
const SOON_MS = 2000;
/** Chrome answers at once, except when a page or a website keeps it. */
const ANSWER_MS = 10_000;
const LOAD_MS = 30_000;

/** `promise`, but no longer than this. The time does not count while `waits()` says that somebody is asked. */
async function within(promise, ms, text, waits = () => false) {
  let timer;
  const late = new Promise((_, no) => {
    const again = () => (timer = setTimeout(() => (waits() ? again() : no(new Refusal("timeout", text))), ms));
    again();
  });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The fields of a form as `[name, value]`, and of a file `[name, {file}]`. Null for everything that is not a form. */
export function sentBy({ headers = {}, hasPostData, postData, postDataEntries }) {
  const type = Object.entries(headers).find(([k]) => k.toLowerCase() === "content-type")?.[1] || "";
  if (!hasPostData) return /^multipart/i.test(type) ? null : [];
  // Files are left out by Chrome, so what is around them is read from the single pieces.
  const bytes = postDataEntries?.some((e) => e.bytes) ? postDataEntries.map((e) => atob(e.bytes || "")).join("") : null;
  const words = (raw) => new TextDecoder().decode(Uint8Array.from(raw, (c) => c.charCodeAt(0)));
  if (/^application\/x-www-form-urlencoded/i.test(type)) {
    const all = postData ?? (bytes === null ? null : words(bytes));
    return all === null ? null : [...new URLSearchParams(all)];
  }
  const boundary = type.match(/^multipart\/form-data;.*boundary=([^;]+)/i)?.[1];
  if (!boundary || bytes === null) return null;
  const plain = (s) => words(s).replace(/%0D%0A/gi, "\r\n").replace(/%22/g, '"');
  const out = [];
  for (const part of bytes.split(`--${boundary}`).slice(1)) {
    if (part.startsWith("--")) return out;
    const end = part.indexOf("\r\n\r\n");
    const m = part.slice(0, end).match(/name="([^"]*)"(?:; filename="([^"]*)")?/);
    if (end < 0 || !m) return null;
    out.push([plain(m[1]), m[2] === undefined ? words(part.slice(end + 4).replace(/\r\n$/, "")) : { file: plain(m[2]) }]);
  }
  return null; // It was cut off.
}

export class Debug {
  /** `on.request(tabId, {url, frame, response})` says whether a page may load. The others only report. */
  constructor(on) {
    this.on = on;
    this.tabs = new Map();
    chrome.debugger.onEvent.addListener((from, method, params) => {
      const t = this.tabs.get(from.tabId);
      if (!t) return;
      if (from.sessionId) this.inFrame(from.tabId, t, method, params, from.sessionId);
      else this.event(from.tabId, t, method, params);
    });
    chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
      if (this.tabs.delete(tabId)) this.on.detached(tabId, reason);
    });
  }

  has(tabId) {
    return this.tabs.get(tabId)?.ready === true;
  }

  mainOf(tabId) {
    return this.tabs.get(tabId)?.main || "";
  }

  async send(tabId, method, params = {}, sessionId) {
    if (!METHODS.has(method)) throw new Error(`${method} is not on the list`);
    if (!this.tabs.has(tabId)) throw new Error("not attached");
    const t = this.tabs.get(tabId);
    const answer = chrome.debugger.sendCommand({ tabId, ...(sessionId ? { sessionId } : {}) }, method, params);
    if (method === "Page.navigate") return within(answer, LOAD_MS, "The website did not answer in time.", () => t.held.size > 0 || t.dialog);
    // While a message of the page is open, no key or click is answered.
    return within(answer, ANSWER_MS, "Chrome did not answer in time. This may have worked, so look at the page before doing it again.", () => t.dialog && method.startsWith("Input."));
  }

  /** Whether it worked. It cannot where another debugger is open, or on pages with parts of other extensions. */
  async attach(tabId) {
    const old = this.tabs.get(tabId);
    if (old?.leaving) await old.leaving;
    else if (old) return old.attaching;
    const t = { ready: false, held: new Map(), frames: new Set(), leaving: null, console: [], requests: new Map(), addresses: new Map(), main: null, dialog: null };
    this.tabs.set(tabId, t);
    t.attaching = (async () => {
      try {
        const came = chrome.debugger.attach({ tabId }, "1.3");
        await within(came, ANSWER_MS, "Chrome did not answer in time.").catch((e) => {
          // Nobody would take it away again if it still came.
          if (e instanceof Refusal) came.then(() => chrome.debugger.detach({ tabId })).catch(() => {});
          throw e;
        });
        await this.send(tabId, "Page.enable");
        const { frame } = (await this.send(tabId, "Page.getFrameTree")).frameTree;
        t.main = frame.id;
        this.on.attached(tabId, frame.loaderId);
        await this.hold(tabId);
        await Promise.all([
          this.send(tabId, "Network.enable"),
          this.frames(tabId),
          this.send(tabId, "Log.enable"),
          this.send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }),
          this.send(tabId, "Page.setInterceptFileChooserDialog", { enabled: true }),
        ]);
        t.ready = this.tabs.get(tabId) === t && !t.leaving;
      } catch (e) {
        t.problem = e.message;
        if (this.tabs.get(tabId) === t) await this.detach(tabId);
      }
      return t.ready;
    })();
    return t.attaching;
  }

  /** Holds every page request, and what comes back, to see downloads before they start. */
  hold(tabId, sessionId, stages = ["Request", "Response"]) {
    return this.send(tabId, "Fetch.enable", { patterns: stages.map((requestStage) => ({ urlPattern: "*", resourceType: "Document", requestStage })) }, sessionId);
  }

  /** New frames of other websites wait until they are watched like the page. */
  frames(tabId, sessionId) {
    return this.send(tabId, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true, filter: [{ type: "iframe" }] }, sessionId);
  }

  opens(tabId, url) {
    this.on.fileBegins(tabId, url, true);
    this.on.windowOpen(tabId, url);
  }
  async inFrame(tabId, t, method, p, sessionId) {
    if (method === "Fetch.requestPaused") this.paused(tabId, t, p, sessionId);
    else if (method === "Network.responseReceived") this.answered(tabId, t, p);
    else if (method === "Page.downloadWillBegin") this.on.fileBegins(tabId, p.url, false);
    else if (method === "Page.windowOpen") this.opens(tabId, p.url);
    else if (method === "Target.attachedToTarget") this.watchFrame(tabId, p.sessionId);
    else if (method === "Target.detachedFromTarget") t.frames.delete(p.sessionId);
    else this.formSends(t, method, p);
  }
  /** Keeps the address that a form sends into a frame until it is used, or the frame has another page or is gone. */
  formSends(t, method, p) {
    if (method === "Page.frameRequestedNavigation" && p.reason === "formSubmissionGet") t.addresses.set(p.frameId, { url: p.url, at: Date.now() });
    else if (method === "Page.frameNavigated") t.addresses.delete(p.frame.id);
    else if (method === "Page.frameDetached") t.addresses.delete(p.frameId);
  }

  async watchFrame(tabId, sessionId) {
    this.tabs.get(tabId)?.frames.add(sessionId);
    await Promise.all([this.hold(tabId, sessionId), this.send(tabId, "Page.enable", {}, sessionId), this.send(tabId, "Network.enable", {}, sessionId), this.frames(tabId, sessionId)]).catch(() => {});
    await this.send(tabId, "Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
  }

  /** From which address a page or frame really came. */
  answered(tabId, t, p) {
    if (p.type !== "Document") return;
    this.on.answeredFrom(tabId, { url: p.response.url, ip: p.response.remoteIPAddress || "", stored: p.response.fromServiceWorker === true, loader: p.frameId === t.main ? p.loaderId : null });
  }

  /**
   * Chrome lets go of everything that is still held when the debugger leaves. So all of that is stopped before, and
   * `on.leaving` closes the tab for forms until the debugger is gone.
   */
  async detach(tabId) {
    const t = this.tabs.get(tabId);
    if (!t) return;
    t.ready = false;
    t.leaving ||= (async () => {
      const open = await this.on.leaving(tabId).catch(() => () => {});
      // What came in just before that rule has been told to us once Chrome has answered this.
      await Promise.all([this.send(tabId, "Page.getFrameTree"), ...[...t.frames].map((f) => this.send(tabId, "Runtime.runIfWaitingForDebugger", {}, f))].map((p) => p.catch(() => {})));
      while (t.held.size && this.tabs.get(tabId) === t) {
        const all = [...t.held.keys()];
        const stopped = await Promise.all(all.map((id) => this.stopRequest(tabId, t, id)));
        // This also stops requests that Chrome does not want to know by their number.
        const quiet = await this.send(tabId, "Page.stopLoading").then(() => true, () => false);
        if (!quiet && stopped.includes(false)) await this.on.stuck(tabId).catch(() => {});
        for (const id of all) t.held.delete(id);
      }
      if (this.tabs.get(tabId) === t) this.tabs.delete(tabId);
      await within(chrome.debugger.detach({ tabId }), ANSWER_MS, "Chrome did not answer in time.").catch(() => {});
      open();
    })();
    return t.leaving;
  }

  /** A page that is gone has nothing to stop. Otherwise all of the tab is stopped if this one cannot be. */
  async stopSurely(tabId, t, requestId) {
    if (!t.held.has(requestId) || (await this.stopRequest(tabId, t, requestId))) return;
    await this.send(tabId, "Page.stopLoading").catch(() => {});
    t.held.delete(requestId);
  }

  /** `Aborted` leaves the old page where it is. Whether it worked. */
  async stopRequest(tabId, t, requestId) {
    return this.send(tabId, "Fetch.failRequest", { requestId, errorReason: "Aborted" }, t.held.get(requestId)).then(() => t.held.delete(requestId), () => false);
  }

  /**
   * After Chrome has stopped the worker, the debugger is still there, and so is what it holds. Nobody can answer
   * for that any more, so it is stopped. Other debuggers than our own are not reached by this.
   */
  async leftovers() {
    const all = [];
    for (const { attached, tabId } of await chrome.debugger.getTargets()) {
      if (!attached || tabId === undefined || this.tabs.has(tabId)) continue;
      all.push(tabId);
      const open = await this.on.leaving(tabId).catch(() => () => {});
      await chrome.debugger.sendCommand({ tabId }, "Page.stopLoading").then(() => chrome.debugger.detach({ tabId })).catch(() => {});
      open();
    }
    return all;
  }

  /**
   * For a file that Chrome itself has to fetch: what comes back is not held, or the file would never be finished. What
   * the page sends is held as always. Not while something waits.
   */
  async letFilesIn(tabId) {
    const t = this.tabs.get(tabId);
    if (!t || t.held.size) return false;
    await Promise.all([undefined, ...t.frames].map((sessionId) => this.hold(tabId, sessionId, ["Request"])));
    return (t.letsIn = true);
  }
  /** Whether that is so already. What waits in such a tab is a request, and its answer will be let in. */
  letsFilesIn(tabId) {
    return Boolean(this.tabs.get(tabId)?.letsIn);
  }
  holdAgain(tabId) {
    const t = this.tabs.get(tabId);
    if (t) t.letsIn = false;
    return Promise.all([undefined, ...(t?.frames || [])].map((sessionId) => this.hold(tabId, sessionId).catch(() => {})));
  }

  event(tabId, t, method, p) {
    this.formSends(t, method, p);
    switch (method) {
      case "Fetch.requestPaused":
        return void this.paused(tabId, t, p);
      case "Page.javascriptDialogClosed":
        t.dialog = null;
        return;
      case "Page.javascriptDialogOpening":
        t.dialog = true;
        return this.on.dialog(tabId, p);
      case "Target.attachedToTarget":
        return void this.watchFrame(tabId, p.sessionId);
      case "Target.detachedFromTarget":
        return void t.frames.delete(p.sessionId);
      case "Page.windowOpen":
        return this.opens(tabId, p.url);
      case "Page.downloadWillBegin":
        return this.on.fileBegins(tabId, p.url, false);
      case "Page.frameNavigated":
        if (!p.frame.parentId) t.main = p.frame.id;
        // Chrome's own page that says that nothing was found.
        if (p.frame.unreachableUrl) this.on.answeredFrom(tabId, { url: p.frame.unreachableUrl, ip: "none", loader: p.frame.parentId ? null : p.frame.loaderId });
        return;
      case "Network.requestWillBeSent":
        if (t.requests.size >= KEEP) t.requests.delete(t.requests.keys().next().value);
        t.requests.set(p.requestId, { method: p.request.method, url: p.request.url, type: (p.type || "other").toLowerCase(), start: p.timestamp, isPage: p.type === "Document" && p.frameId === t.main });
        return;
      case "Network.responseReceived": {
        const r = t.requests.get(p.requestId);
        if (r) r.status = p.response.status;
        return this.answered(tabId, t, p);
      }
      case "Network.loadingFinished":
      case "Network.loadingFailed": {
        const r = t.requests.get(p.requestId);
        if (r) r.end = p.timestamp;
        if (r && method === "Network.loadingFailed") r.failed = p.blockedReason || p.errorText || "failed";
        return;
      }
      case "Log.entryAdded":
        return this.note(t, p.entry.level, p.entry.text, p.entry.url, p.entry.lineNumber);
      case "Runtime.consoleAPICalled": {
        if (!t.listening) return;
        const text = p.args.map((a) => (a.value !== undefined ? String(typeof a.value === "object" ? JSON.stringify(a.value) : a.value) : a.description || a.type)).join(" ");
        const at = p.stackTrace?.callFrames?.[0];
        return void t.listening.push([p.type === "warning" ? "warning" : p.type, text, at?.url, at?.lineNumber]);
      }
      case "Runtime.exceptionThrown": {
        if (!t.listening) return;
        const d = p.exceptionDetails;
        return void t.listening.push(["error", d.exception?.description?.split("\n")[0] || d.text, d.url, d.lineNumber]);
      }
    }
  }

  note(t, level, text, url, line) {
    t.console.push([level, text, url, line]);
    if (t.console.length > KEEP) t.console.shift();
  }

  /** What the page wrote to the console. Listening is on only for this moment, since pages can notice it. */
  async console(tabId) {
    const t = this.tabs.get(tabId);
    if (!t) return [];
    t.listening = [];
    try {
      // Chrome says again everything that was written since the page was loaded.
      await this.send(tabId, "Runtime.enable");
      await new Promise((done) => setTimeout(done, 150));
      return [...t.listening, ...t.console].slice(-KEEP);
    } finally {
      t.listening = null;
      await this.send(tabId, "Runtime.disable").catch(() => {});
    }
  }

  /** Whether a form sends this address into this frame, by Chrome and not by the page. The word can come a moment later. */
  async isForm(tabId, frameId, url) {
    for (const end = Date.now() + 200; ; await new Promise((done) => setTimeout(done, 20))) {
      const all = this.tabs.get(tabId)?.addresses;
      const form = all?.get(frameId);
      if (form?.url === url && Date.now() - form.at < SOON_MS) return all.delete(frameId);
      if (Date.now() > end) return false;
    }
  }

  /** The last page that this tab asked for. Without a status or an end it was not answered yet. */
  pageOf(tabId) {
    return this.requests(tabId).filter((r) => r.isPage).at(-1);
  }

  requests(tabId) {
    return [...(this.tabs.get(tabId)?.requests.values() || [])];
  }

  async paused(tabId, t, p, sessionId) {
    const isMain = p.frameId === t.main;
    const response = p.responseStatusCode !== undefined || p.responseErrorReason !== undefined;
    t.held.set(p.requestId, sessionId);
    if (t.leaving) return; // It is stopped with the others.
    let ok = false;
    const r = {
      url: p.request.url, method: p.request.method, frame: !isMain, frameId: p.frameId, apart: Boolean(sessionId), isPassedOn: Boolean(p.redirectedRequestId), stopped: false,
      response: response ? { headers: p.responseHeaders || [], status: p.responseStatusCode } : null,
      /** What the form sends, or null if Chrome does not show it. */
      sent: () => sentBy(p.request),
      /** Nobody can let go of it any more after this. */
      stop: async () => {
        r.stopped = true;
        await this.stopSurely(tabId, t, p.requestId);
      },
    };
    try {
      ok = await this.on.request(tabId, r);
    } catch {
      ok = false;
    }
    if (!t.held.has(p.requestId)) return;
    if (t.leaving) return;
    if (!ok || r.stopped) return this.stopSurely(tabId, t, p.requestId);
    t.held.delete(p.requestId);
    await this.send(tabId, "Fetch.continueRequest", { requestId: p.requestId }, sessionId).catch(() => {});
  }
}
