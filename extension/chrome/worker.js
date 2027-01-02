// The part of the extension that is always there: it holds the line to Touchdown, the tabs of the agent, and the
// switch that ends everything. The panel only shows what is here and sends clicks of the user.
import "./page/clean.js";
import { Debug } from "./src/debug.js";
import { Gate } from "./src/gate.js";
import { Host, PROTOCOL } from "./src/host.js";
import { sign } from "./src/page.js";
import { Refusal, siteOf, kindOfAddress } from "./src/rules.js";
import { Session } from "./src/session.js";
import { Steps } from "./src/steps.js";
import { load, onChange, save } from "./src/store.js";
import { Tabs } from "./src/tabs.js";
import { asksFirst } from "./src/words.js";

// Without this, scripts in pages could read the settings.
const locked = Promise.all([
  chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
  chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" }),
]);

const ALIVE_MS = 5000;
const IDLE_MS = 30_000;

let settings = null;
let lastAlive = 0;
let idle = null;
const sessions = new Map();
const early = []; // what a session in a terminal said before it first used the browser
let signIn = null; // {provider, windowId, opened, code} while the user signs in to a provider
let waits = ""; // a question of the system that holds Touchdown up
let update = false; // Chrome has a new version of this extension and waits for a quiet moment
let interrupted = null; // {id, title}: the conversation that worked when Chrome or this worker ended
let marked = "";
const panels = new Map(); // port -> {session: id or null, sent: Set of picture ids}

const started = (async () => {
  await locked;
  // The cursor and the bar of work that broke off go at once.
  for (const tabId of await debug.leftovers()) sign(tabId, { on: false });
  settings = await load();
  if (!settings.profile) {
    await save({ profile: { id: [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join(""), name: "Chrome" } });
    settings = await load();
  }
  await tabs.restore();
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  // What worked when this ended does not go on by itself. The panel says so, and the names of the groups too.
  const { running } = await chrome.storage.local.get("running");
  if (typeof running?.id === "string") interrupted = running;
  await chrome.storage.local.remove("running");
  for (const g of await chrome.tabGroups.query({})) {
    if (!/^Touchdown\b.* \((working|needs you)\)$/s.test(g.title || "")) continue;
    chrome.tabGroups.update(g.id, { title: g.title.replace(/ \([^()]*\)$/, "") }).catch(() => {});
  }
  showState();
  if (settings.terminal) host.open();
})();

const about = (s) => ({ terminal: s.terminal, consent: s.consent, full: s.full, providers: s.providers });

const host = new Host({
  hello: async () => {
    await started;
    return { protocol: PROTOCOL, extension: chrome.runtime.getManifest().version, browser: "Chrome", profile: settings.profile, ...about(settings) };
  },
  changed: () => {
    if (host.state === "ready") backAgain();
    if (host.state === "lost" || host.state === "missing" || host.state === "off") lost();
    push();
  },
  answers: {
    "session/update": ({ session, update }) => {
      const s = sessions.get(session);
      if (!update) return;
      if (s) s.update(update);
      else if (settings.terminal && early.length < 200) early.push([session, update]);
    },
    "host/waits": ({ text }) => {
      waits = text ? String(text) : "";
      push();
    },
    /** Signed in or out, from the panel or from a terminal. */
    "host/changed": ({ signed_in: signedIn, model, reviewer }) => {
      Object.assign(host.info, { signed_in: signedIn === true, model: model || null, reviewer: reviewer || null });
      push();
    },
    /** The page on which the user signs in to a provider, only while the user waits for it. */
    "provider/open": ({ provider, url, code }) => {
      if (signIn?.provider !== provider || signIn.opened || !/^https:\/\//.test(url || "")) return;
      Object.assign(signIn, { opened: true, code: code ? String(code).slice(0, 40) : "" });
      chrome.tabs.create({ url, active: true, ...(signIn.windowId ? { windowId: signIn.windowId } : {}) }).catch(() => {});
      push();
    },
    "session/ask": (q, id) => askForHost(q, id),
    "session/unask": ({ id }) => {
      for (const s of sessions.values()) s.asks.find((a) => a.host === id)?.done(null);
    },
    "browser/begin": begin,
    "browser/mode": ({ session, mode }) => {
      const s = sessions.get(session);
      if (s && ["plan", "ask", "auto"].includes(mode)) (s.mode = mode), s.changed();
    },
    "browser/quiet": async ({ session, task }) => {
      const s = sessions.get(session);
      return { text: s?.task?.n === task ? await steps.quiet(s) : "" };
    },
    "browser/end": ({ session, closed }) => end(sessions.get(session), closed === true),
    "browser/act": act,
    "browser/alive": () => void (lastAlive = Date.now()),
    "browser/stop": ({ session }) => {
      const s = sessions.get(session);
      if (s) stop(s, false);
    },
    "browser/answer": (a) => {
      const s = sessions.get(a.session);
      if (s) gate.answerFromTerminal(s, a);
    },
  },
});

const debug = new Debug({
  request: (tabId, r) => {
    const at = tabs.owner(tabId);
    return at ? steps.mayLoad(at.session, at.tab, r) : false;
  },
  dialog: (tabId, d) => {
    const at = tabs.owner(tabId);
    if (at) steps.dialog(at.session, at.tab, d);
  },
  windowOpen: (tabId, url) => tabs.opens(tabId, url),
  fileBegins: (tabId, url, inNewTab) => steps.files.begins(tabId, url, inNewTab),
  answeredFrom: (tabId, from) => tabs.answered(tabId, from),
  leaving: (tabId) => tabs.leaving(tabId),
  stuck: (tabId) => tabs.stuck(tabId),
  attached: (tabId, loader) => tabs.attached(tabId, loader),
  detached: (tabId, reason) => {
    tabs.lost(tabId);
    const at = tabs.owner(tabId);
    // `Cancel` in Chrome's own bar means Stop.
    if (at && reason === "canceled_by_user" && (at.session.task || at.session.state === "working")) stop(at.session, true);
    else if (at) steps.lost(at.session, at.tab);
  },
});
const gate = new Gate({ settings: () => settings, host, changed: (s) => s.changed(), asking: (s) => tell(s, "Touchdown needs you") });
const tabs = new Tabs({ debug, settings: () => settings, sessions });
const steps = new Steps({ debug, gate, tabs, settings: () => settings });

/** Whether pages may go to the company behind this model. */
const mayGetPages = (model) => !asksFirst(model) || settings.providers.includes(model.provider);

// ---- the browser side ----

async function begin({ session: id, task, terminal, project, mode, model, request, read }) {
  await started;
  if (!settings.consent) throw new Refusal("no_consent", "The user has not agreed to the first screen yet. It is in the Touchdown panel in Chrome.");
  let s = sessions.get(id);
  if (!s) {
    if (terminal !== true || !settings.terminal) throw new Refusal("other_task", "This session is not known here.");
    s = new Session({ id, terminal: true, changed });
    s.title = String(project || "Terminal");
    sessions.set(id, s);
    for (const [from, update] of early.splice(0)) from === id ? s.update(update) : early.push([from, update]);
  }
  if (model) s.model = model;
  if (!mayGetPages(s.model)) throw new Refusal("provider", "The user has not agreed to send pages to this provider.");
  s.begin({ task, request, mode, project, read });
  lastAlive = Date.now();
  watch();
  s.changed();
}

async function act({ session: id, task, step }, act) {
  const s = sessions.get(id);
  if (!settings.consent) throw new Refusal("no_consent", "The user has not agreed to the first screen yet.");
  if (!s?.task || s.task.n !== task) throw new Refusal(s?.needsUser ? "stopped" : "other_task", s?.needsUser ? "The user pressed Stop." : "This is not the task that was begun.");
  s.check();
  if (!mayGetPages(s.model)) throw new Refusal("provider", "The user has not agreed to send pages to this provider.");
  if (s.acting) throw new Refusal("failed", "Another step is still running.");
  s.acting = true;
  try {
    return await steps.run(s, step, act);
  } finally {
    s.acting = false;
  }
}

/** Lets go of the tabs. The one with the result stays open. */
async function letGo(s) {
  for (const t of s.tabs.values()) steps.wipe(t);
  await tabs.tidy(s);
  await tabs.letGo(s);
  await tabs.label(s);
}

async function end(s, closed) {
  if (!s) return;
  refuse(s);
  s.task = null;
  if (s.terminal && s.state === "working") s.state = s.stopped ? "stopped" : "finished";
  if (closed) s.forget();
  // Before anything is waited for, since the same conversation may begin anew meanwhile.
  if (closed && s.terminal) sessions.delete(s.id);
  await letGo(s);
  s.changed();
}

/** A question whose task is over counts as a no. */
function refuse(s) {
  for (const a of s.asks) a.done?.(a.host === undefined ? { answer: "no" } : null);
  s.asks = [];
}

/** First nothing more can happen, then everybody hears of it. */
function stop(s, byUser) {
  const worked = s.state === "working" || s.task;
  s.stop(byUser);
  steps.files.stop(s);
  s.task = null;
  for (const t of s.tabs.values()) if (debug.has(t.id)) debug.send(t.id, "Page.stopLoading").catch(() => {});
  letGo(s);
  refuse(s);
  s.settleItems();
  if (worked) s.state = "stopped";
  if (byUser) host.notice("session/cancel", { session: s.id });
  s.changed();
}

/** If Touchdown hangs, nothing goes on without it. */
let watching = null;
let looked = 0;
function watch() {
  looked = Date.now();
  let n = 0;
  watching ||= setInterval(() => {
    // The sign in the pages fades if it is not renewed.
    if (++n % 6 === 0) for (const s of sessions.values()) steps.draw(s, { renew: true });
    // The computer slept, and Touchdown with it. It gets the same time again.
    if (Date.now() - looked > ALIVE_MS / 2) lastAlive = Date.now();
    looked = Date.now();
    const busy = [...sessions.values()].filter((s) => s.task);
    if (!busy.length) {
      clearInterval(watching);
      watching = null;
    } else if (Date.now() - lastAlive > ALIVE_MS) {
      for (const s of busy) {
        stop(s, false);
        Object.assign(s, { state: "failed", code: "silent" });
      }
      push();
    }
  }, 500);
}

function lost() {
  waits = "";
  early.length = 0;
  for (const s of sessions.values()) {
    if (s.task || s.state === "working") {
      stop(s, false);
      Object.assign(s, { state: "failed", code: "lost" });
    }
    s.old = true;
    if (s.terminal) sessions.delete(s.id);
  }
}

/** After a break, Touchdown tells the saved conversation again. Nothing is repeated by itself. */
async function backAgain() {
  const { shown = interrupted?.id } = await chrome.storage.session.get("shown");
  if (!sessions.size && shown) sessions.set(shown, Object.assign(new Session({ id: shown, changed }), { old: true }));
  for (const s of [...sessions.values()]) {
    if (!s.old || s.terminal) continue;
    s.old = false;
    try {
      const { state, code } = s;
      await reload(s);
      if (s.id === interrupted?.id) Object.assign(s, { state: "failed", code: "lost" });
      else if (state === "failed") Object.assign(s, { state, code });
    } catch {
      if (!s.items.length) sessions.delete(s.id);
    }
  }
  interrupted = null;
  for (const p of panels.values()) if (!sessions.has(p.session)) p.session = shown && sessions.has(shown) ? shown : null;
  push();
}

async function reload(s) {
  Object.assign(s, { items: [], pictures: new Map() });
  const info = await host.request("session/load", { session: s.id }, 30_000);
  Object.assign(s, { mode: info.mode, model: info.model, folder: info.folder });
  s.settleItems();
  s.changed();
}

async function askForHost({ session, title, detail, reason, can_always: always }, id) {
  const s = sessions.get(session);
  if (!s) throw new Refusal("other_task", "This session is not known here.");
  const q = {
    id: ++gate.last, at: Date.now(), host: id, kind: "computer", origin: "", title: String(title), detail: String(detail || ""), reason: String(reason || ""),
    buttons: [["yes", "Yes"], ...(always === true ? [["always", "Always"]] : []), ["no", "No"]],
  };
  const answered = new Promise((done) => (q.done = done));
  s.asks.push(q);
  s.changed();
  try {
    const a = await answered;
    return a ? { answer: a.answer, ...(a.words ? { words: a.words } : {}) } : { answer: "no" };
  } finally {
    s.asks = s.asks.filter((x) => x !== q);
    s.changed();
  }
}

// ---- the panel ----

let pushing = null;
/** Many small changes make one message. */
function push() {
  showState();
  mark();
  pushing ||= setTimeout(() => {
    pushing = null;
    for (const [port, p] of panels) show(port, p);
  }, 50);
}
/** Keeps which conversation works, for the case that Chrome or this worker ends in the middle of it. */
function mark() {
  const s = [...sessions.values()].find((x) => !x.terminal && x.state === "working");
  const now = s ? s.id : "";
  if (now === marked) return;
  marked = now;
  if (s) save({ running: { id: s.id, title: s.title } });
  else chrome.storage.local.remove("running");
}
function changed(s) {
  tabs?.label(s);
  steps?.draw(s);
  push();
}

function show(port, p) {
  const s = sessions.get(p.session);
  const pictures = {};
  if (s) {
    for (const [id, data] of s.pictures) {
      if (p.sent.has(`${s.id} ${id}`)) continue;
      p.sent.add(`${s.id} ${id}`);
      pictures[id] = data;
    }
  }
  port.postMessage({
    view: {
      host: { state: host.state, problem: host.problem, waits, info: host.info && host.state === "ready" ? { ...host.info } : null },
      signIn: signIn ? { provider: signIn.provider, code: signIn.code || "" } : null,
      session: s?.view() || null,
      others: [...sessions.values()].filter((o) => o !== s && (o.terminal || o.state === "working" || o.asks.length)).map((o) => ({ id: o.id, title: o.title, terminal: o.terminal, state: o.state, asks: o.asks.length, site: o.tabs.get(o.current)?.site || "" })),
      pictures,
    },
  });
}

function showState() {
  if (!settings) return;
  const all = [...sessions.values()];
  const asks = all.some((s) => s.asks.length);
  const works = all.some((s) => s.state === "working");
  const done = all.some((s) => s.unseen);
  const full = settings.full;
  chrome.action.setBadgeText({ text: asks ? "!" : works ? "…" : done ? "✓" : full ? "•" : "" });
  chrome.action.setBadgeBackgroundColor({ color: full ? "#C62828" : asks ? "#B45309" : done ? "#15803D" : "#1b1822" });
  chrome.action.setBadgeTextColor({ color: "#ffffff" });
  chrome.action.setTitle({ title: ["Touchdown", asks ? "needs you" : works ? "working" : done ? "done" : "", full ? "full access is on" : ""].filter(Boolean).join(", ") });
}

/** A message of the system, only if the user has switched that on, and never with words of a page. */
function tell(s, title) {
  if (!settings.notify || !chrome.notifications) return;
  chrome.notifications.create(`touchdown ${s.id}`, { type: "basic", iconUrl: chrome.runtime.getURL("icons/128.png"), title, message: "Open the Touchdown panel to see it.", silent: true }).catch(() => {});
}

async function newSession({ mode, model, folder }) {
  const ask = () => host.request("session/new", { mode, ...(model ? { model } : {}), ...(folder ? { folder } : {}) }, 30_000);
  // Touchdown may leave in this very moment, for an update. Asking a second time does nothing twice.
  const info = await ask().catch(async (e) => {
    if (e.code !== "lost") throw e;
    await host.ready();
    return ask();
  });
  const s = new Session({ id: info.session, changed });
  Object.assign(s, { mode: info.mode, model: info.model, folder: info.folder });
  sessions.set(s.id, s);
  return s;
}

async function handOver(s, tabId) {
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t) return null;
  const origin = siteOf(t.url || "");
  if (t.url && kindOfAddress(t.url) === "closed") return null;
  const tab = await tabs.adopt(s, tabId, false);
  s.current = tab.name;
  const isTheirs = !tabs.byPage.has(tabId);
  if (origin && isTheirs) s.sites.add(origin); // The user has just given it.
  return { tab: tab.name, title: isTheirs ? globalThis.touchdownClean.text(t.title || "") : "", origin: origin || "" };
}

const does = {
  /** The user pressed Send. */
  async start(p, m) {
    if (!settings.consent) throw new Refusal("no_consent", "Please agree to the first screen before you start.");
    await host.ready();
    let s = sessions.get(p.session);
    if (s?.terminal) throw new Refusal("failed", "This conversation runs in a terminal. Write there.");
    if (s?.state === "working") return void (await does.steer(p, m));
    const model = s?.model || (m.model ? m.modelInfo : host.info?.model);
    if (model && !mayGetPages(model)) throw new Refusal("provider", "This provider has no yes from you yet. Choose another model, or agree when the panel asks.");
    s ||= await newSession(m);
    p.session = s.id;
    chrome.storage.session.set({ shown: s.id });
    if (!mayGetPages(s.model)) throw new Refusal("provider", "This provider has no yes from you yet. Choose another model, or agree when the panel asks.");
    s.needsUser = false;
    s.windowId = m.windowId ?? null;
    s.title ||= m.text.slice(0, 60);
    const given = [];
    for (const id of m.tabs || []) {
      const t = await handOver(s, id);
      if (t) given.push(t);
    }
    Object.assign(s, { state: "working", outcome: "", problem: "", code: "", unseen: false, thinking: true });
    s.add({ kind: "user", text: m.text, pictures: (m.pictures || []).length });
    const run = {};
    s.run = run;
    host.request("session/prompt", { session: s.id, text: m.text, tabs: given, ...(m.pictures?.length ? { pictures: m.pictures } : {}) }).then(
      ({ outcome }) => finish(s, run, { state: outcome === "stopped" ? "stopped" : "finished", outcome }),
      (e) => finish(s, run, { state: s.stopped ? "stopped" : "failed", problem: e.message, code: e.code || "" }),
    );
  },
  async steer(p, { text }) {
    const s = sessions.get(p.session);
    // The panel has not heard yet that the user chose a new conversation, or that the work is over.
    if (s?.state !== "working") throw new Refusal("over", "This conversation is not working any more. Send it again.");
    await host.request("session/steer", { session: s.id, text }, 10_000);
    s.add({ kind: "user", text });
  },
  stop(p, { session }) {
    const s = sessions.get(session || p.session);
    if (s) stop(s, true);
  },
  answer(p, { session, ask, answer, words }) {
    const s = sessions.get(session || p.session);
    return s ? gate.answer(s, ask, answer, words) : false;
  },
  /** After Stop, a session in a terminal may work again only if the user says so here. */
  goOn(p) {
    const s = sessions.get(p.session);
    if (s) Object.assign(s, { needsUser: false, state: "idle" }), s.changed();
  },
  fresh(p) {
    const s = sessions.get(p.session);
    p.session = null;
    chrome.storage.session.remove("shown");
    if (s && !s.terminal && s.state !== "working") {
      host.request("session/close", { session: s.id }, 10_000).catch(() => {});
      sessions.delete(s.id);
    }
    push();
  },
  show(p, { session }) {
    if (sessions.has(session)) p.session = session;
    push();
  },
  async load(p, { session, title }) {
    let s = sessions.get(session);
    if (!s) {
      s = new Session({ id: session, changed });
      s.title = String(title || "");
      sessions.set(session, s);
      try {
        await reload(s);
      } catch (e) {
        sessions.delete(session);
        throw e;
      }
    }
    p.session = session;
    chrome.storage.session.set({ shown: session });
    push();
  },
  list: () => host.request("session/list", {}, 10_000),
  models: () => host.request("models/list", {}, 20_000),
  async set(p, { mode, model }) {
    const s = sessions.get(p.session);
    if (!s || s.terminal) return null;
    const r = await host.request("session/set", { session: s.id, ...(mode ? { mode } : {}), ...(model ? { model } : {}) }, 20_000);
    Object.assign(s, { mode: r.mode, model: r.model });
    s.changed();
    return r;
  },
  async reviewer(p, { model }) {
    const r = await host.request("reviewer/set", { model }, 10_000);
    host.info.reviewer = r.reviewer;
    push();
  },
  async folder(p, { path }) {
    const r = await host.request("folder/choose", path ? { path } : {});
    if (r.folder && !host.info.folders.some((f) => f.id === r.folder.id)) host.info.folders.unshift(r.folder);
    push();
    return r;
  },
  async takeBack(p, { tab }) {
    const s = sessions.get(p.session);
    const t = s?.tabs.get(tab);
    if (t) {
      await tabs.release(s, t);
      await tabs.dropMarks(t.id);
    }
    s?.changed();
  },
  forget(p, { origin }) {
    const s = sessions.get(p.session);
    s?.sites.delete(origin);
    s?.changed();
  },
  connect: () => host.open(),

  // Setting up a provider. A key passes through here once, on its way to Touchdown, and is kept nowhere.
  providerList: () => host.request("providers/list", {}, 10_000),
  providerAdd: (p, { provider, key, address, name }) => host.request("provider/add", { provider, ...(key ? { key } : {}), ...(address ? { address } : {}), ...(name ? { name } : {}) }, 90_000),
  providerTest: (p, { provider }) => host.request("provider/test", { provider }, 90_000),
  providerRemove: (p, { provider }) => host.request("provider/remove", { provider }, 10_000),
  async signIn(p, { provider, windowId }) {
    const mine = (signIn = { provider, windowId });
    try {
      return await host.request("provider/sign_in", { provider });
    } finally {
      if (signIn === mine) signIn = null;
      push();
    }
  },
  cancelSignIn: (p, { provider }) => host.notice("provider/cancel", { provider }),
  /** The only way in which a tab of the agent comes to the front. */
  async showTab(p, { tab }) {
    const t = sessions.get(p.session)?.tabs.get(tab);
    if (t) await tabs.show(t);
  },
};

function finish(s, run, how) {
  if (s.run !== run) return;
  s.settleItems();
  // Stop has already said what happened.
  if (s.state === "working") {
    Object.assign(s, how);
    if (![...panels.values()].some((p) => p.session === s.id)) s.unseen = true;
    tell(s, s.state === "finished" ? "Touchdown is done" : "Touchdown could not go on");
  }
  refuse(s);
  s.task = null;
  letGo(s);
  s.changed();
  rest();
}

/** Without a panel, a task or a terminal, Touchdown need not run. */
function rest() {
  clearTimeout(idle);
  idle = setTimeout(() => {
    if (panels.size || [...sessions.values()].some((s) => s.task || s.state === "working")) return;
    if (update) chrome.runtime.reload();
    else if (!settings.terminal) host.close();
  }, IDLE_MS);
}

chrome.runtime.onConnect.addListener((port) => {
  const { sender } = port;
  if (port.name !== "panel" || sender?.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL("panel/panel.html"))) return port.disconnect();
  const p = { session: null, sent: new Set() };
  panels.set(port, p);
  clearTimeout(idle);
  started.then(() => {
    for (const s of sessions.values()) s.unseen = false;
    showState();
    p.session = [...sessions.values()].find((s) => s.asks.length || s.state === "working")?.id || [...sessions.values()].at(-1)?.id || null;
    if (host.state !== "ready") host.open();
    show(port, p);
  });
  port.onMessage.addListener(async (m) => {
    await started;
    const reply = (r) => panels.has(port) && port.postMessage({ id: m.id, ...r });
    try {
      if (!Object.hasOwn(does, m?.do)) throw new Error("unknown");
      reply({ result: (await does[m.do](p, m)) ?? null });
    } catch (e) {
      reply({ error: { code: e.code || "failed", message: e.message, data: e.data } });
    }
  });
  port.onDisconnect.addListener(() => {
    panels.delete(port);
    rest();
  });
});

// ---- Chrome ----

onChange(async (now) => {
  await started;
  const old = settings;
  settings = now;
  for (const s of sessions.values()) steps.draw(s);
  if (JSON.stringify(about(old)) !== JSON.stringify(about(now)) || old.profile?.name !== now.profile?.name) host.notice("profile/set", { ...about(now), name: now.profile.name });
  if (now.terminal && !old.terminal && host.state === "off") host.open();
  if (!now.terminal) {
    for (const s of [...sessions.values()]) {
      if (!s.terminal) continue;
      stop(s, true);
      sessions.delete(s.id);
    }
  }
  push();
});

// With these Chrome starts the worker by itself, for sessions in a terminal and to tidy up after a break.
chrome.runtime.onStartup.addListener(() => {});
chrome.runtime.onInstalled.addListener(() => {});
// Chrome would end the worker in the middle of a task otherwise.
chrome.runtime.onUpdateAvailable.addListener(() => {
  update = true;
  rest();
});
chrome.action.onClicked.addListener((tab) => {
  // This click also lets the extension see this one tab.
  chrome.sidePanel.open({ windowId: tab.windowId });
  for (const port of panels.keys()) port.postMessage({ look: true });
});
chrome.commands.onCommand.addListener((name) => {
  if (name === "stop") for (const s of sessions.values()) if (s.state === "working" || s.task) stop(s, true);
});
chrome.tabs.onCreated.addListener((t) => (tabs.created(t), steps.openedByPage(t)));
/** From `waitForUser` in the pages of a tab that is still kept after a task, and from Stop in the bar in a page. Pages cannot send this themselves. */
chrome.runtime.onMessage.addListener((m, { id, tab }, reply) => {
  if (id !== chrome.runtime.id || !tab || !m?.guard) return;
  started.then(async () => {
    const g = tabs.guards.get(tab.id);
    if (m.guard === "stop") {
      const s = tabs.owner(tab.id)?.session;
      if (s && (s.task || s.state === "working")) stop(s, true);
      else sign(tab.id, { on: false });
    } else if (m.guard === "used") await tabs.used(tab.id);
    else if (m.guard === "frames") await tabs.watchUser(tab.id);
    else if (m.guard === "form" && g) steps.tooLate(sessions.get(g.session), siteOf(m.from));
    reply(true);
  });
  return true;
});
chrome.tabs.onUpdated.addListener((tabId, { status }) => {
  if (!status) return;
  started.then(async () => {
    // Chrome says "loading" once the new page has taken the place of the old one.
    if (status === "loading") steps.newPage(tabId);
    const session = sessions.get(tabs.guards.get(tabId)?.session);
    const tried = await tabs.watchUser(tabId);
    if (tried) steps.tooLate(session, tried);
  });
});
chrome.tabs.onActivated.addListener(({ tabId }) => tabs.seen(tabId));
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId < 0) return;
  for (const t of await chrome.tabs.query({ active: true, windowId }).catch(() => [])) tabs.seen(t.id);
});
chrome.tabs.onRemoved.addListener((id) => tabs.closed(id)?.changed());
