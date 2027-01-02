// The tabs in which the agent works. They stand in a group of their own. Other tabs stay out of sight until the
// user hands one over.
import { call, callAll, sign } from "./page.js";
import { NOT_KEPT, Refusal, ownerOf, siteOf, kindOfAddress } from "./rules.js";

const RULES = { stores: 1, all: 2, first: 3, inside: 10, forms: 4, allowed: 100, leaving: 1000 };
/** The rules for one step. Those of a tab that is let go stay until their own end. */
const ofStep = async () => (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id).filter((id) => id < RULES.leaving);
const CLOSED_HOSTS = [
  "chromewebstore.google.com", "chrome.google.com", "microsoftedge.microsoft.com", "addons.mozilla.org", "addons.opera.com", "passwords.google.com",
  "vault.bitwarden.com", "vault.bitwarden.eu", "app.dashlane.com", "keepersecurity.com", "keepersecurity.eu", "pass.proton.me", "1password.com", "1password.eu", "1password.ca", "lastpass.com",
];
// This computer and local networks, in the form in which Chrome writes addresses.
const INSIDE = [
  "^https?://[^/.:]+[:/]", "^https?://[^/:]+\\.(localhost|local|lan|home)[:/]", "^https?://[^/:]+\\.(internal|intranet|corp)[:/]", "^https?://[^/:]+\\.(private|test|arpa)[:/]",
  "^https?://(127|10|0)\\.[0-9.]+[:/]", "^https?://(192\\.168|169\\.254)\\.[0-9.]+[:/]", "^https?://172\\.(1[6-9]|2[0-9]|3[01])\\.[0-9.]+[:/]", "^https?://\\[[0-9a-f:]+\\]",
];

/** An address without what a form or the page adds to it. */
const bare = (url) => String(url).replace(/[?#].*$/s, "");

const LEAVING_MS = 300;
/** So many of the messages that stood in a question are still known for a tab. */
const KEEP_SAID = 20;

export class Tabs {
  constructor({ debug, settings, sessions }) {
    Object.assign(this, { debug, settings, sessions, risky: Promise.resolve(), front: new Map(), window: undefined, guards: new Map(), kept: new Map(), marks: new Map(), calls: [], byPage: new Set() });
  }

  /**
   * What the agent wrote in a tab of Chrome and what the user agreed to there. It belongs to the tab, whichever
   * conversation looks at it, and goes when the tab is closed or the user takes it back.
   */
  marksOf(tabId) {
    if (!this.marks.has(tabId)) this.marks.set(tabId, { wrote: null, agreed: [] });
    return this.marks.get(tabId);
  }
  /**
   * Chrome ends this worker when nothing happens for a while, so a copy is in the storage that is only memory: no page
   * can read it, and it ends with the browser. What a password field held is not in it.
   */
  async saveMarks(tabId) {
    const { wrote, agreed } = this.marksOf(tabId);
    const form = ({ closed, sent, ...f }) => ({ ...f, closed: [...closed], sent: sent.map(([name, v]) => [name, closed.has(name) ? NOT_KEPT : v]) });
    const copy = (texts) => ({ [`marks ${tabId}`]: { wrote: wrote && { owners: [...wrote.owners], texts }, agreed: agreed.map((k) => ({ ...k, forms: k.forms.map(form) })) } });
    // If there is no room for the texts, the website is still known.
    await chrome.storage.session.set(copy(wrote?.texts || [])).catch(() => chrome.storage.session.set(copy([])).catch(() => {}));
  }
  dropMarks(tabId) {
    this.marks.delete(tabId);
    return chrome.storage.session.remove(`marks ${tabId}`).catch(() => {});
  }
  /** After the worker was ended, for the tabs that are still there. */
  async readMarks(open) {
    for (const [key, m] of Object.entries(await chrome.storage.session.get(null))) {
      const tabId = Number(key.match(/^marks (\d+)$/)?.[1]);
      if (!tabId) continue;
      if (!open.has(tabId)) await this.dropMarks(tabId);
      else this.marks.set(tabId, { wrote: m.wrote && { ...m.wrote, owners: new Set(m.wrote.owners) }, agreed: m.agreed.map((k) => ({ ...k, forms: k.forms.map((f) => ({ ...f, closed: new Set(f.closed) })) })) });
    }
  }

  owner(tabId) {
    for (const s of this.sessions.values()) for (const t of s.tabs.values()) if (t.id === tabId) return { session: s, tab: t };
    return null;
  }

  /** Gives a tab to the session. `own`: opened by the agent, so the agent may close it. */
  async adopt(session, tabId, own) {
    const old = this.owner(tabId);
    if (old && old.session.id !== session.id) throw new Refusal("gone", "Another Touchdown session uses this tab.");
    if (old) return old.tab;
    const tab = { name: `t${++session.lastTab}`, id: tabId, own, dialogs: [], stopped: [], answers: new Map(), loader: null, moved: false, held: 0, said: [], typed: [] };
    session.tabs.set(tab.name, tab);
    session.current = tab.name;
    if (own) await this.group(session, tab);
    return tab;
  }

  async group(session, tab) {
    try {
      const t = await chrome.tabs.get(tab.id);
      const inWindow = session.group && (await chrome.tabGroups.get(session.group).catch(() => null))?.windowId === t.windowId;
      session.group = await chrome.tabs.group({ tabIds: tab.id, ...(inWindow ? { groupId: session.group } : { createProperties: { windowId: t.windowId } }) });
      tab.grouped = true;
      // A closed group is one small word in the row of tabs. Once the user opens it, it stays open.
      if (!inWindow && !t.active) await chrome.tabGroups.update(session.group, { collapsed: true });
      await this.label(session);
    } catch { /* small windows have no groups */ }
  }

  async label(session) {
    if (!session.group) return;
    const name = session.project ? `Touchdown: ${session.project}` : "Touchdown";
    const title = session.asks.length ? `${name} (needs you)` : session.state === "working" ? `${name} (working)` : name;
    await chrome.tabGroups.update(session.group, { title, color: "purple" }).catch(() => {});
  }

  /** The user takes a tab back, or it was closed. */
  async release(session, tab, closed = false) {
    session.tabs.delete(tab.name);
    if (session.current === tab.name) session.current = [...session.tabs.keys()].at(-1) || null;
    if (!closed) sign(tab.id, { on: false });
    await this.debug.detach(tab.id);
    await this.unguard(tab.id);
    await this.free(tab);
    if (!closed && tab.grouped) await chrome.tabs.ungroup(tab.id).catch(() => {});
  }

  get(session, name) {
    const tab = session.tabs.get(name || session.current);
    if (!tab) throw new Refusal("gone", name ? "This tab is not there any more." : "There is no tab yet. Open an address first.");
    return tab;
  }

  /** The debugger is there only while a task runs. */
  async ready(tab) {
    // Where it was lost, it is not tried again and again. Another page or another task is a new try.
    const { url = "" } = (await chrome.tabs.get(tab.id).catch(() => null)) || {};
    const here = `${this.owner(tab.id)?.session.task?.n} ${url}`;
    const isReady = tab.lostAt !== here && (await this.debug.attach(tab.id));
    tab.lostAt = isReady ? "" : here;
    if (!isReady) await this.keep(tab);
    await this.unguard(tab.id);
    if (isReady) await this.free(tab);
    return isReady;
  }

  /**
   * While the debugger is not there, Chrome itself blocks every form in this tab. The rule cannot be there all the time:
   * Chrome asks it before the debugger, so nobody would hear of a form any more.
   */
  async keep(tab) {
    const group = !tab.kept && tab.grouped && this.owner(tab.id)?.session.group;
    tab.kept ||= this.block(tab.id).then(async (id) => {
      this.kept.set(tab.id, id);
      await this.saveGuards();
      return id;
    });
    await tab.kept;
    // Chrome puts the tabs of a closed group to sleep as soon as no debugger is there, and then nothing reaches them.
    // If the user closes it again, it stays closed.
    if (group) await chrome.tabGroups.update(group, { collapsed: false }).catch(() => {});
  }
  async free(tab) {
    const { kept } = tab;
    tab.kept = null;
    if (!kept) return;
    this.kept.delete(tab.id);
    await this.unblock(await kept);
    await this.saveGuards();
  }

  // ---- where pages come from ----

  /**
   * Keeps from which addresses each website was answered in this tab. Nothing is forgotten while the debugger is
   * there: a website that was answered from inside once stays so, whatever its name leads to later.
   */
  answered(tabId, { url, ip, stored, loader }) {
    const tab = this.owner(tabId)?.tab;
    const origin = siteOf(url || "");
    if (!tab || !origin) return;
    if (loader) Object.assign(tab, { loader, origin, moved: true });
    // The own program of a website answers without the network, and says no address. It got there over https, so
    // the name was proven, and a device inside cannot have such a proof for a name of the internet.
    const from = ip || (stored && origin.startsWith("https:") ? "stored" : "unknown");
    if (!tab.answers.has(origin)) tab.answers.set(origin, new Set());
    tab.answers.get(origin).add(from);
  }

  /** The debugger was away and may have missed something. What it said about the page that is still there holds. */
  attached(tabId, loader) {
    const tab = this.owner(tabId)?.tab;
    if (!tab) return;
    const page = tab.loader === loader && tab.origin;
    tab.answers = new Map([...tab.answers].filter(([origin]) => origin === page));
    if (!page) tab.moved = false;
  }

  /** The words and recipients of a message, and the websites that may get them. An address can take them to others. */
  says(tab, { text, to, sites }) {
    const [texts, people] = [[text], to].map((all) => all.filter((t) => typeof t === "string" && t.trim()));
    if (texts.length || people.length) tab.said = [{ texts, people, sites: sites.filter(Boolean) }, ...tab.said].slice(0, KEEP_SAID);
  }
  /**
   * What this address, or a form with these `fields`, takes to a website that may not get it, or null. Large services pass the address of their own
   * user between their hosts, so a recipient alone counts only for another owner.
   */
  taken(tab, url, fields = []) {
    const { carries } = globalThis.touchdownClean;
    const [site, owner] = [siteOf(url), ownerOf(url)];
    if (site && tab.said.length && fields?.length) {
      const all = new URL(url);
      for (const [name, v] of fields) if (typeof v === "string") all.searchParams.append(name, v);
      url = all.href;
    }
    const has = (texts) => texts.some((t) => carries(url, t));
    return (site && tab.said.find(({ texts, people, sites }) => !sites.includes(site) && (has(texts) || (!sites.some((s) => ownerOf(s) === owner) && has(people))))) || null;
  }

  // ---- letting go ----

  /**
   * While the debugger leaves a tab, forms cannot be sent there. This rule holds without the debugger and without
   * this worker. What it gives back takes the rule away again, a moment later.
   */
  async leaving(tabId) {
    if (this.guards.has(tabId) && !this.guards.get(tabId).isOpen) return () => {}; // That rule is there already, and goes with the user's first press.
    const id = await this.block(tabId);
    return () => setTimeout(() => this.unblock(id), LEAVING_MS);
  }
  async block(tabId) {
    const id = (this.lastRule = Math.max(this.lastRule || RULES.leaving, RULES.leaving) + 1);
    const condition = { tabIds: [tabId], resourceTypes: ["main_frame", "sub_frame"], excludedRequestMethods: ["get", "head"] };
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: [{ id, priority: 100, action: { type: "block" }, condition }] });
    return id;
  }
  /**
   * The same for an address with the words of a message, for every website but those that may get them (`taken`). It
   * counts for what these websites open. An address that the user types comes from nobody, and is theirs.
   */
  async blockSaid(tab) {
    const ids = [];
    const hostOf = (site) => new URL(site).hostname.replace(/^\[|\]$/g, "");
    const ownerHost = (site) => (ownerOf(site).includes("://") ? hostOf(site) : ownerOf(site));
    const initiatorDomains = [...new Set([tab.site, ...tab.said.flatMap((s) => s.sites)].filter(Boolean).map(ownerHost))];
    for (const { texts, people, sites } of tab.said) {
      for (const [text, host] of [...texts.map((t) => [t, hostOf]), ...people.map((t) => [t, ownerHost])]) {
        const urlFilter = globalThis.touchdownClean.filterOf(text);
        if (!urlFilter) continue;
        const id = ++this.lastRule;
        const condition = { tabIds: [tab.id], resourceTypes: ["main_frame", "sub_frame"], urlFilter, initiatorDomains, excludedRequestDomains: [...new Set(sites.map(host))] };
        await chrome.declarativeNetRequest.updateSessionRules({ addRules: [{ id, priority: 100, action: { type: "block" }, condition }] }).then(() => ids.push(id), () => {});
      }
    }
    return ids;
  }
  unblock(...ids) {
    return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids }).catch(() => {});
  }

  /**
   * After the end of a task nobody looks at what a page sends. A rule of Chrome keeps forms in the tabs of the agent
   * until the user presses something there. The rule comes before the debugger goes, so that there is no
   * moment between them.
   */
  async letGo(session) {
    for (const tab of [...session.tabs.values()]) {
      await this.guard(session, tab);
      // The same conversation can have gone on meanwhile.
      if (session.task) await this.unguard(tab.id);
      else await this.debug.detach(tab.id);
      await this.free(tab);
    }
  }

  async guard(session, tab) {
    if (this.guards.get(tab.id)?.isOpen) await this.unguard(tab.id);
    if (!this.guards.has(tab.id)) {
      const g = { rule: 0, more: [], said: tab.said.map((s) => ({ ...s, owners: s.sites.map(ownerOf) })), session: session.id, blind: false };
      this.guards.set(tab.id, g);
      g.rule = await this.block(tab.id).catch(() => 0);
      g.more = await this.blockSaid(tab);
      await this.saveGuards();
    }
    await this.watchUser(tab.id);
  }

  /**
   * The page tells when the user presses something. Where nobody can listen, it is enough that they come there. But
   * Chrome's own page for an address that was stopped is no such place: Reload would send it. Returns the website that
   * tried it.
   */
  async watchUser(tabId) {
    const g = this.guards.get(tabId);
    if (!g) return "";
    const { error } = await call(tabId, null, "waitForUser", { said: g.said }, 2000).catch(() => ({ error: "gone" }));
    g.blind = error !== undefined;
    let tried = "";
    if (!g.blind) {
      // The user came here from a place where nobody could listen.
      if (g.isOpen) await this.unguard(tabId);
      else await callAll(tabId, "waitForUser", { said: g.said }, 2000).catch(() => {});
    } else if (error === "no_page") {
      const { url = "" } = (await chrome.tabs.get(tabId).catch(() => null)) || {};
      if (g.said?.length && !g.isTold && siteOf(url) && this.taken(g, url)) (tried = g.said[0].sites[0] || ""), (g.isTold = true);
    } else if (await this.isSeen({ id: tabId })) await this.open(tabId, g);
    if (!this.guards.has(tabId)) await callAll(tabId, "waitForUser", { off: true }, 2000).catch(() => {});
    return tried;
  }
  /**
   * The user is on a website that Touchdown may not look at, or on Chrome's page for it, and Chrome does not say which.
   * Their own forms go out there. Only the rules for the words of a message stay until the next page that can listen.
   */
  async open(tabId, g) {
    if (g.isOpen) return;
    if (!g.more?.length) return this.unguard(tabId);
    g.isOpen = true;
    const { rule, more } = g;
    [g.rule, ...g.more] = more;
    await this.unblock(rule);
    await this.saveGuards();
  }

  /** The user pressed something, perhaps before the debugger was gone. Their form waits in the page until all is open. */
  async used(tabId) {
    if (!this.guards.has(tabId)) return;
    if (!this.owner(tabId)?.session.task) await this.debug.detach(tabId);
    await this.unguard(tabId);
  }

  async unguard(tabId) {
    const g = this.guards.get(tabId);
    if (!g) return;
    this.guards.delete(tabId);
    await Promise.all([this.unblock(g.rule, ...(g.more || [])), callAll(tabId, "waitForUser", { off: true }, 2000).catch(() => {})]);
    await this.saveGuards();
  }

  saveGuards() {
    return chrome.storage.session.set({ guards: [...this.guards], kept: [...this.kept] }).catch(() => {});
  }

  /** After Chrome has stopped the worker. All rules go but those that still keep a tab. */
  async restore() {
    const { guards = [], kept: working = [] } = await chrome.storage.session.get(["guards", "kept"]);
    const rules = (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id);
    const open = new Set((await chrome.tabs.query({})).map((t) => t.id));
    await this.readMarks(open);
    this.byPage = new Set(((await chrome.storage.session.get("byPage")).byPage || []).filter((id) => open.has(id)));
    // Nobody works in these tabs any more, so they wait for the user like those at the end of a task.
    for (const [tabId, rule] of working) if (!guards.some(([id]) => id === tabId)) guards.push([tabId, { rule, session: "", blind: false }]);
    this.guards = new Map(guards.filter(([tabId, g]) => open.has(tabId) && rules.includes(g.rule)));
    const kept = [...this.guards.values()].flatMap((g) => [g.rule, ...(g.more || [])]);
    this.lastRule = Math.max(RULES.leaving, ...kept);
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.filter((id) => !kept.includes(id)) });
    await this.saveGuards();
    for (const tabId of this.guards.keys()) this.watchUser(tabId);
  }

  /** The user has come to this tab. */
  seen(tabId) {
    if (this.guards.get(tabId)?.blind) this.watchUser(tabId);
  }

  /** Whether the user has this tab before them. */
  async isSeen(tab) {
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    return Boolean(t?.active && (await chrome.windows.get(t.windowId).catch(() => null))?.focused);
  }

  /** Nothing else has stopped a request that must not go out. The page has to go. */
  async stuck(tabId) {
    if (this.owner(tabId)?.tab.own) await chrome.tabs.remove(tabId);
    else await chrome.tabs.update(tabId, { url: "about:blank" });
  }

  // ---- out of the user's way ----

  /** A new tab in the background, in the window in which the task was given. */
  async quietTab(session) {
    const windows = await chrome.windows.getAll({ windowTypes: ["normal"] });
    const last = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    const windowId = [session.windowId, last?.id, windows[0]?.id].find((id) => windows.some((w) => w.id === id && !w.incognito));
    if (windowId === undefined) throw new Refusal("gone", "Chrome has no open window. The user can open one, and then it goes on.");
    const t = await chrome.tabs.create({ url: "about:blank", active: false, windowId });
    return this.adopt(session, t.id, true);
  }

  /** After a click of the user on "Show tab", and never otherwise. */
  async show(tab) {
    const t = await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
  }

  /** A page brought a tab or window to the front, although everything was done against it. The user's comes back. */
  async giveBack(t) {
    const before = this.front.get(t.windowId);
    if (before !== undefined && before !== t.id) await chrome.tabs.update(before, { active: true }).catch(() => {});
    else if (this.window !== undefined && this.window !== t.windowId) await chrome.windows.update(this.window, { focused: true }).catch(() => {});
  }

  /** Remembers what the user has in front: `front` by window, and the window. */
  async watchFront() {
    for (const t of await chrome.tabs.query({ active: true })) this.front.set(t.windowId, t.id);
    this.window = (await chrome.windows.getLastFocused().catch(() => null))?.id;
  }

  /** At the end of a task only the tab stays in which the agent worked last, and any that the user is looking at. */
  async tidy(session) {
    for (const tab of [...session.tabs.values()]) {
      if (!tab.own || tab.name === session.current) continue;
      const t = await chrome.tabs.get(tab.id).catch(() => null);
      if (t?.active) continue;
      await chrome.tabs.remove(tab.id).catch(() => {});
      await this.release(session, tab, true);
    }
  }

  // ---- new tabs ----

  /**
   * Runs `act` while Chrome itself blocks pages in new tabs that this session may not open. Such a tab sends its
   * first request before the debugger could hold it.
   */
  async withNewTabsHeld(session, act) {
    let free;
    const turn = this.risky;
    this.risky = new Promise((done) => (free = done));
    await turn;
    session.tellOpened();
    session.popups = [];
    session.strangers = [];
    session.watching = true;
    try {
      await this.watchFront();
      await this.holdNewTabs(session);
      // After Stop nothing answers any more, and the user's own new tabs must not wait for that.
      const result = await session.race(act());
      // The tab, or the word that there will be one, comes at once. Timers are slow here, so there is only one.
      await new Promise((done) => setTimeout(done, 100));
      // For a link that opens a new tab, Chrome tells no address and names the wrong opener. The tab can take a moment.
      const leads = (result?.leads || []).map(bare);
      const mine = () => session.strangers.findIndex(({ address }) => leads.includes(bare(address)));
      for (const end = Date.now() + 1500; leads.length && mine() < 0 && !session.popups.length && !session.windowsOpened.length && Date.now() < end; ) await new Promise((done) => setTimeout(done, 25));
      if (mine() >= 0) {
        const [{ t, address }] = session.strangers.splice(mine(), 1);
        session.popups.push(this.take(session, t, address));
      }
      if (session.windowsOpened.length && !session.popups.length) await new Promise((done) => setTimeout(done, 300));
      const opened = [];
      let taken = 0;
      const gather = async () => {
        // The debugger's word may come a moment later than the tab.
        session.strangers = session.strangers.filter(({ t, address }) => {
          const i = session.windowsOpened.findIndex((u) => u === address || !address);
          if (i >= 0) session.popups.push(this.take(session, t, session.windowsOpened.splice(i, 1)[0]));
          return i < 0;
        });
        while (taken < session.popups.length) opened.push(await session.popups[taken++]);
      };
      await gather();
      if (!session.stopped) {
        // A page can open its tab in this very moment. As long as the rules stand they stop it there, so the step looks
        // until they are gone. Otherwise it would be nobody's, and stay.
        const told = session.windowsOpened.length;
        await this.letNewTabs();
        for (const end = Date.now() + 300; session.windowsOpened.length > told && taken === session.popups.length && Date.now() < end; ) await new Promise((done) => setTimeout(done, 10));
        await gather();
      }
      // Chrome told an address and made no tab for it: this window was kept from jumping to the front.
      const blocked = session.windowsOpened.splice(0).map((url) => ({ tab: null, url }));
      return { result, opened: [...opened.filter(Boolean), ...blocked] };
    } finally {
      // The click may have been on its way when the user pressed Stop.
      if (session.stopped) await new Promise((done) => setTimeout(done, LEAVING_MS));
      session.watching = false;
      await this.letNewTabs();
      free();
    }
  }
  async letNewTabs() {
    if (!this.stepRules) return;
    this.stepRules = null;
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: await ofStep() }).catch(() => {});
  }

  async holdNewTabs(session) {
    const known = (await chrome.tabs.query({})).map((t) => t.id);
    const at = { resourceTypes: ["main_frame"], excludedTabIds: known };
    // What the pages of this tab open is fetched only when the debugger is there, or nobody would know from where it
    // came. Forms that send something cannot be asked for a second time. So none goes
    // there: `steps.sendHere` takes care of it in the tab of its page.
    const tab = session.tabs.get(session.current);
    const from = [...new Set([tab?.site, ...(tab?.answers.keys() || [])].filter(Boolean).map((o) => new URL(o).hostname.replace(/^\[|\]$/g, "")))];
    const allowed = [...session.sites, ...Object.keys(this.settings().sites)];
    const all = session.mode === "auto" && (await chrome.permissions.contains({ origins: ["https://*/*", "http://*/*"] }));
    const block = { type: "block" };
    const forms = { resourceTypes: ["main_frame"], excludedTabIds: known, excludedRequestMethods: ["get", "head"] };
    const rules = [
      { id: RULES.forms, priority: 7, action: block, condition: forms },
      { id: RULES.stores, priority: 9, action: block, condition: { ...at, requestDomains: CLOSED_HOSTS } },
      ...(!from.length ? [] : [{ id: RULES.first, priority: 5, action: block, condition: { ...at, initiatorDomains: from, requestMethods: ["get"] } }]),
      ...(all ? INSIDE.map((regexFilter, i) => ({ id: RULES.inside + i, priority: 1, action: block, condition: { ...at, regexFilter } })) : [{ id: RULES.all, priority: 1, action: block, condition: at }]),
      ...allowed.slice(0, RULES.leaving - RULES.allowed).map((origin, i) => ({ id: RULES.allowed + i, priority: 2, action: { type: "allow" }, condition: { ...at, urlFilter: `|${origin}/` } })),
    ];
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: await ofStep(), addRules: rules });
    this.stepRules = rules;
    this.letIn = [];
  }

  /**
   * The debugger is in this new tab now and holds its pages, so these rules are over there. Otherwise a page that
   * fills its window a moment later would be stopped by Chrome, without a word to us. Forms still do not go there.
   */
  async admit(tabId) {
    if (!this.stepRules || !this.debug.has(tabId)) return;
    this.letIn.push(tabId);
    await this.outside();
  }
  async outside() {
    const rules = this.stepRules.filter((r) => r.id !== RULES.forms && r.id !== RULES.stores);
    const addRules = rules.map((r) => ({ ...r, condition: { ...r.condition, excludedTabIds: [...r.condition.excludedTabIds, ...this.letIn] } }));
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map((r) => r.id), addRules }).catch(() => {});
  }

  /** The debugger left this tab within the step, so nobody holds its pages any more. */
  async lost(tabId) {
    if (!this.stepRules || !this.letIn.includes(tabId)) return;
    this.letIn = this.letIn.filter((id) => id !== tabId);
    await this.outside();
  }

  /** From the debugger: a page of this tab opens a new one, if Chrome lets it. */
  opens(tabId, url) {
    const at = this.owner(tabId);
    if (!at) return;
    at.session.windowsOpened.push(url);
    this.calls = [...this.calls, { ...at, url, made: Date.now() }].slice(-50);
  }
  /** Tabs that a page opened while no step looked. Nobody chose them, so their website is asked about (`here` in steps.js). */
  markByPage(tabId, is) {
    this.byPage[is ? "add" : "delete"](tabId);
    return chrome.storage.session.set({ byPage: [...this.byPage] }).catch(() => {});
  }

  /** From Chrome: a tab was made. Is it one that a page of the agent opened? */
  created(t) {
    for (const session of this.sessions.values()) {
      if (!session.watching) continue;
      const from = [...session.tabs.values()].find((x) => x.id === t.openerTabId);
      const address = t.pendingUrl || t.url || "";
      const told = session.windowsOpened.findIndex((u) => u === address || !address || address === "about:blank");
      if (!from && told < 0) {
        // It may be the user's own new tab. Which one it is, shows a moment later.
        session.strangers.push({ t, address });
        return;
      }
      const url = told >= 0 ? session.windowsOpened.splice(told, 1)[0] : address;
      session.popups.push(this.take(session, t, url));
      return;
    }
  }

  /** The page can take along into a new tab what the agent wrote there. */
  takeAlong(from, tab) {
    const { wrote, agreed } = this.marksOf(from.id);
    this.marks.set(tab.id, { wrote: wrote && { owners: new Set(wrote.owners), texts: wrote.texts }, agreed: [...agreed] });
    tab.said = [...from.said];
    tab.typed = [...from.typed];
    this.saveMarks(tab.id);
  }

  async take(session, t, url) {
    if (t.active) await this.giveBack(t);
    const from = [...session.tabs.values()].find((x) => x.id === t.openerTabId) || session.tabs.get(session.current);
    const tab = await this.adopt(session, t.id, true);
    if (from) this.takeAlong(from, tab);
    const isReady = await this.ready(tab);
    // A file that a step waits for may come as soon as the page goes on.
    if (isReady && session.saving) await this.debug.letFilesIn(t.id);
    if (isReady) await this.admit(t.id);
    return { tab, url };
  }

  closed(tabId) {
    this.dropMarks(tabId);
    if (this.byPage.has(tabId)) this.markByPage(tabId, false);
    this.unguard(tabId);
    const at = this.owner(tabId);
    if (at) {
      this.release(at.session, at.tab, true);
      return at.session;
    }
    return null;
  }
}

/** The site of a tab, also where Chrome does not tell the extension its address. */
export async function addressOf(tab) {
  const t = await chrome.tabs.get(tab.id).catch(() => null);
  if (!t) throw new Refusal("gone", "The tab was closed.");
  return { url: t.pendingUrl && !t.url ? t.pendingUrl : t.url || "", loading: t.status !== "complete", title: t.title || "", site: siteOf(t.url || ""), kind: t.url ? kindOfAddress(t.url) : "" };
}
