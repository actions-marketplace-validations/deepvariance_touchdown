// Carries out one step in the browser: checks, asks where needed, acts, waits, and says what happened.
import { Files, STOPPED_FILE } from "./files.js";
import { Refusal, siteOf, siteName, kindOfAddress, kindOfAct, strictest, kindOfPlace, isAccessPlace, recipientsIn, ownerOf, addressSaidByUser, siteSaidByUser, isBeside, alsoSays, isRealLink, isGrave, kindOfSending, whoDecides, whatChanged, changeText, isCounter, changesPayment, paysBy, kindOfDialog, isKeyLink, isInside, runsSomething, safeFileName, formAsText } from "./rules.js";
import { call, callAll, plainClick, sign } from "./page.js";
import { addressOf } from "./tabs.js";
import { quote, cut } from "./gate.js";
import { doingNow, unreached, UNWATCHED, WAITS } from "./words.js";

const MAX_READ = 12_000;
const FIRST_READ = 4_000;
const MAX_CHANGES = 2_000;
const LOAD_MS = 15_000;
/** A text of this length is no name and no usual search, so it is known again wherever it goes out. */
const LONG_TEXT = 30;
const flat = (text) => String(text).replace(/\s+/g, " ").trim().toLowerCase();
/** Words of a page for people and the model: characters that nobody sees are named, and codes and card numbers left out. */
const clean = (text) => globalThis.touchdownClean.text(globalThis.touchdownClean.noted(text));
const bare = (address) => String(address).split("#")[0];
/** An address without what comes after `?` and `#`. */
const placeOf = (address) => String(address).split(/[?#]/)[0];
/** What always needs the yes of the user, and keeps needing it when the page sends it later. */
const isLasting = (kind) => /^(payment|access|account)$/.test(kind);
const readable = (address) => {
  try {
    return decodeURIComponent(address);
  } catch {
    return address;
  }
};
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const isMac = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || "");

const STALE = new Refusal("stale", "This element changed or is gone. Read the page again.");
const PROBLEMS = {
  stale: ["stale", STALE.message],
  gone: ["stale", "The page changed. Read it again."],
  no_access: ["failed", "Chrome does not let extensions into this page."],
  off: ["failed", "This element is switched off or read only."],
  hidden: ["not_found", "This element cannot be seen now. Read the page again."],
  covered: ["covered", "Something lies over this element."],
  closed: ["refused", "This is a closed field. The user fills it in. Click it to hand over to the user."],
  no_field: ["failed", "Nothing can be typed here."],
  no_list: ["failed", "This is no list. Click it, read again, then click the choice."],
  one_file: ["failed", "Only one file fits here."],
  no_page: ["failed", "Chrome shows an error page here, since the website could not be reached. Open another address, or this one again."],
};
/** After a click or key that the page never answered. A second one could do it twice. */
const unsure = (e) => {
  if (e.code === "timeout") throw new Refusal("timeout", "The page did not answer after this. It may have worked, so look at the page before doing it again.");
  return null;
};
const LOST_FORM = "Touchdown did not send the form, because Chrome no longer lets it watch this tab. The page may have sent something by itself, so do not take it for unsent without looking. The user can do this step.";
/** Without Chrome's debugger nobody can hold what a page sends, or see that a click arrived where it should. */
const UNSEEN = "Chrome does not let Touchdown watch this tab, for example because of developer tools or another extension. So only simple steps work here, and this is none. The user can do it, or close what is in the way.";
const fail = (r) => {
  if (!r?.error) return r;
  if (r.error === "inside") throw new Refusal("covered", `Another button lies inside this one${r.ref ? `: [${r.ref}]` : ""}. Read the page again and use that one.`);
  if (r.error === "no_choice") throw Object.assign(new Refusal("not_found", "The list has no such choice. Read it again for its choices."), {});
  const [code, text] = PROBLEMS[r.error] || ["failed", "This did not work."];
  throw new Refusal(code, text);
};

/** Where the cursor stands, beside the name of the button, and `at` the place of the real press. */
const drawnAt = (corner, { x, y, drawn }) => ({ x: corner.x + drawn.x, y: corner.y + drawn.y, at: { x: corner.x + x, y: corner.y + y } });

/** After these a page may send something a moment later, also when the task is over by then. */
const ACTS = new Set(["click", "type", "key", "hover", "choose", "fill", "upload"]);
const notOpened = (url) => `While Touchdown typed, the page wanted to open a new tab${siteOf(url || "") ? ` with ${siteName(siteOf(url))}` : ""}. It was not opened.`;
const HERE = " The form was meant for a new tab. Touchdown keeps such forms in this one.";
/** So long after the last act the model waits with its last word. */
const QUIET_MS = 2000;
/** A form is held no longer than this for a check. Then it is stopped, and sent again if the answer is yes. */
const HOLD_MS = 3000;
const MAX_ASKED = 2;
/** So many fields are written while the clicks of other conversations wait. */
const MAX_HELD = 4;
/** A website may take this long for its first answer. */
const ANSWER_MS = 30_000;
/** So long a step may take in which nobody is asked and nothing new begins. The program waits 90 seconds. */
const STEP_MS = 60_000;
const DOWNLOAD_MS = 85_000;
/** So long a script may take after the press until it opens a new tab for its file. */
const LATER_MS = 600;
/** A page that stands in the new tab for so long without a file is a page. */
const PAGE_MS = 2000;
/** The same form again within this time was sent by the page and not by a step. */
const SAME_MS = 10_000;
/** What `keptFor` answers for the very form that the user has just agreed to. */
const SAME = Symbol("same");
/** What the page sends so soon after the user has pressed something in it is the user's. */
/** So long the page may take to send a form again. A call that runs later sends nothing. */
const AGAIN_MS = 2000;
const PAY_CHANGED = "Pay, although the page changed something?";

/** Whether the form goes to another website than the user had before them. Then only the user can say yes. */
const goesElsewhere = (changes) => Boolean(changes?.some((c) => c.name === "sent to" && siteOf(c.old || "") !== siteOf(c.now)));

/** Who gets a message by the fields of the form is told too, also where the page does not show it. */
function withRecipients(facts, sent) {
  const { to } = facts.message;
  const more = recipientsIn(sent).filter((t) => !to.some((known) => known.toLowerCase() === t.toLowerCase()));
  return more.length && facts.message.text ? { ...facts, message: { ...facts.message, to: [...to, ...more] } } : facts;
}

/**
 * What a card shows of a message for a form or an address with these fields: only what goes out there. A page can send
 * something else entirely after a message, and its old text on the card would say nothing true. Without the fields, as
 * it was. `isOwn`: the message stands in this very form, whose page may show a name for the number that it sends.
 */
function onlySent(facts, url, fields, isOwn = false) {
  if (!fields) return facts;
  const address = new URL(url);
  for (const [name, v] of fields) if (typeof v === "string") address.searchParams.append(name, v);
  const all = [...address.searchParams].map(([, v]) => flat(v));
  const isIn = (text) => Boolean(text) && (all.some((v) => v.includes(flat(text))) || globalThis.touchdownClean.carries(address.href, text));
  const { to, subject, text, others } = facts.message;
  return { ...facts, message: { ...facts.message, to: isOwn ? to : to.filter(isIn), subject: isIn(subject) ? subject : "", text: isIn(text) ? text : "", others: others.filter(isIn) } };
}

/** The message as it goes out now, where the page still shows the one from before. `changes` is from `whatChanged`. */
function asChanged(facts, changes) {
  const people = (v) => String(v).split(/[,;\n]/).map((t) => t.trim()).filter(Boolean);
  const swaps = changes.filter((c) => typeof c.old === "string").map((c) => ({ old: c.old, now: typeof c.now === "string" ? c.now : "" }));
  const swap = (text) => swaps.find((c) => text && flat(c.old) === flat(text))?.now ?? text;
  const to = facts.message.to.flatMap((t) => {
    const c = swaps.find(({ old }) => people(old).some((p) => flat(p) === flat(t)));
    return c ? people(c.now) : [t];
  });
  const { subject, text, others } = facts.message;
  return { ...facts, message: { ...facts.message, to: [...new Set(to)], subject: swap(subject), text: swap(text), others: others.map(swap).filter(Boolean) } };
}

/**
 * A mark of what a form holds, to compare it with another one. Secrets and tokens count too, and none is kept. Of a file
 * only the name counts, since some forms send nothing else of it.
 */
async function markOf(all) {
  const text = JSON.stringify(all.map(([name, v]) => [name, typeof v === "string" ? v.replace(/\r\n?|\n/g, "\n") : v.file]));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const wordsOf = (card) => [card.title, card.detail, card.text || ""].join("\n");
const hasFile = (sent) => Boolean(sent?.some(([, v]) => v.file));

export class Steps {
  constructor({ debug, gate, tabs, settings }) {
    Object.assign(this, { debug, gate, tabs, settings, forms: 0 });
    // Without the permission for downloads, a file that a script of the page makes itself is saved by Chrome as usual.
    this.files = new Files({ debug, tabs });
    const watch = () => this.files.watch();
    if (chrome.downloads) watch();
    chrome.permissions.onAdded.addListener(() => chrome.downloads && watch());
  }

  async run(session, step, act) {
    const kind = step?.kind;
    const does = { open: 1, tabs: 1, use: 1, close: 1, read: 1, find: 1, click: 1, type: 1, key: 1, scroll: 1, hover: 1, choose: 1, fill: 1, picture: 1, console: 1, network: 1, upload: 1, download: 1, wait: 1 };
    if (!Object.hasOwn(does, kind)) throw new Refusal("failed", "Unknown step.");
    // What pages wanted to open while no step ran.
    session.tellOpened();
    session = session.turn();
    session.doing = null;
    session.allowed = false;
    if (ACTS.has(kind)) session.actedAt = Date.now();
    this.says(session, kind);
    try {
      return await session.race(this.within(session, kind, () => this[kind === "tabs" ? "list" : kind](session, step, act)));
    } catch (e) {
      // Whatever went wrong because the task is over says nothing about the page, in whatever words it comes.
      if (!session.task || session.stopped || e.asleep || !(e instanceof Refusal)) session.check();
      if (e.asleep) session.add({ kind: "notice", text: e.message });
      // The debugger left in the middle of a command.
      if (!(e instanceof Refusal) && /detached|not attached/i.test(e.message)) throw new Refusal("failed", UNSEEN);
      throw e;
    } finally {
      this.says(session, "");
    }
  }

  /** A step that stands still is given up. It does not count as done, and what is left of it does nothing more. */
  async within(session, kind, run) {
    if (session.lapsed) throw new Refusal("failed", "The step before has not come to its end yet. Wait a moment. If this stays so, the user can press Stop.");
    let [since, last, timer] = [Date.now(), session.says, 0];
    const late = new Promise((_, no) => {
      timer = setInterval(() => {
        if (session.asks.length || this.gate.host.waiting.size || session.says !== last) (since = Date.now()), (last = session.says);
        if (Date.now() - since < (kind === "download" ? DOWNLOAD_MS : STEP_MS)) return;
        clearInterval(timer);
        session.lapsed = new Refusal("timeout", "This step took too long and was given up. It may have been done already, so look at the page before doing it again.");
        no(session.lapsed);
      }, 500);
    });
    const end = run().finally(() => {
      clearInterval(timer);
      session.lapsed = null;
    });
    return Promise.race([end, late]);
  }

  /** Every way into a page goes through here. A step that no rule has looked at does nothing. */
  reach(session, at) {
    session.check();
    if (!session.allowed) throw new Error("a step without a judgement");
    // It was judged as one that is watched. If nobody watches any more, it is another step.
    if (at.attached && !this.debug.has(at.tab.id)) throw new Refusal("failed", UNSEEN);
  }

  /** Directly before and after the real keys and clicks: whether somebody still watches. The page gets its keys back. */
  async orLost(session, at, e) {
    if (!this.debug.has(at.tab.id)) await call(at.tab.id, at.documentId, "unguard").catch(() => {});
    this.reach(session, at);
    if (e) throw e;
  }

  // ---- what the user sees of it in the page ----

  says(session, kind, label = "") {
    session.says = doingNow(kind, clean(label));
    this.draw(session);
  }

  /** Brings the page up to date, in the one tab in which the agent works. It waits for nothing. */
  draw(session, { renew = false } = {}) {
    if (!session.task || session.stopped) return;
    const tab = this.settings().showWork && session.tabs.get(session.working);
    for (const t of session.tabs.values()) if (t.says && t !== tab) this.wipe(t);
    if (!tab) return;
    const [ask] = session.asks;
    const text = ask ? WAITS[ask.kind === "hand_over" ? "page" : "panel"] : session.says;
    if (tab.says === text && !renew) return;
    tab.says = text;
    // A new page does not know where the cursor was. If the work here ended meanwhile, this may have come to a page
    // that began after the wiping.
    sign(tab.id, { on: true, text, to: tab.cursor }).then(() => tab.says || sign(tab.id, { on: false }));
  }
  /** The agent works in this tab from now on, also while its page still loads. */
  worksIn(session, tab) {
    session.working = tab.name;
    this.draw(session);
  }
  /** Another page has begun in this tab. Where the agent works, the bar with Stop is there from the start. */
  newPage(tabId) {
    const at = this.tabs.owner(tabId);
    if (at && at.session.working === at.tab.name) this.draw(at.session, { renew: true });
  }
  wipe(tab) {
    Object.assign(tab, { says: "", cursor: null });
    return sign(tab.id, { on: false });
  }

  /** Whether somebody may be looking at this tab. Nobody else has to wait for a movement. */
  async isShown(tab) {
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    return Boolean(t?.active && (await chrome.windows.get(t.windowId).catch(() => null))?.state !== "minimized");
  }

  /** The cursor goes to this place of the page, and the bar makes room there. */
  async moveTo(session, tab, to, field = false, glide = true) {
    if (!tab.says || !session.task || session.stopped) return 0;
    tab.cursor = to;
    const shown = glide && (await this.isShown(tab));
    const wait = await sign(tab.id, { on: true, text: tab.says, to: tab.cursor, glide: shown, field });
    if (shown && wait) await pause(wait);
    session.check();
    return wait;
  }

  // ---- where we are ----

  /** The tab, ready and on a site that is allowed. */
  async here(session, name) {
    const tab = this.tabs.get(session, name);
    const attached = await this.tabs.ready(tab);
    // Without the debugger Chrome slows this tab down as long as nobody looks at it.
    tab.slow = !attached;
    let { url } = await addressOf(tab);
    if (!url) {
      // Without the permission for a site, Chrome does not even tell where the tab is.
      const place = await call(tab.id, null, "place");
      url = place.href || "";
      if (!url) throw new Refusal("denied", "Chrome does not show this tab to Touchdown. The user can click the Touchdown icon in it, or allow its website.");
    }
    tab.site = siteOf(url);
    if (!attached) this.unwatched(session, tab);
    if (url === "about:blank") return { tab, attached, url, origin: "", session };
    const byPage = this.tabs.byPage.has(tab.id);
    await this.gate.site(session, url, byPage ? "This tab was opened from a page that Touchdown worked in, or at the same moment. Touchdown will read it, and click and write there for this task." : "", undefined, byPage);
    if (byPage) await this.tabs.markByPage(tab.id, false);
    await this.gate.network(session, tab, siteOf(url));
    session.check();
    this.worksIn(session, tab);
    return { tab, attached, url, origin: siteOf(url), session };
  }

  /** The user hears once for each tab why it can do so little there. */
  unwatched(session, tab) {
    if (tab.told === session.task || !session.task) return;
    tab.told = session.task;
    session.add({ kind: "notice", text: UNWATCHED(siteName(tab.site || "")) });
  }

  /**
   * The debugger left, whatever the reason: a page can do that itself with a frame of another extension. Chrome itself
   * keeps the forms of this tab from now on. None was held, since each is stopped before anybody judges it.
   */
  async lost(session, tab) {
    const kept = this.tabs.keep(tab);
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    await kept;
    if (!t) return;
    tab.lostAt = `${session.task?.n} ${t.url || ""}`;
    this.unwatched(session, tab);
    if (!session.asks.length || (session.doing?.at?.tab !== tab && !tab.asking)) return;
    const isForm = Boolean(tab.asking);
    this.gate.drop(session, isForm ? LOST_FORM : UNSEEN);
    session.add({ kind: "notice", text: isForm ? "Touchdown did not send the form." : "This step was not done." });
  }

  /** The element behind a name such as `e41`, with its tab and frame. */
  async target(session, ref) {
    const r = session.refs.get(ref);
    if (!r) throw new Refusal("stale", "There is no such element. Read the page again.");
    const at = await this.here(session, r.tab);
    session.current = r.tab;
    if (r.origin !== at.origin && !(await this.gate.open(session, r.origin))) await this.gate.site(session, r.origin);
    if (r.origin !== at.origin) await this.gate.network(session, at.tab, r.origin);
    return { ...at, ...r, tab: at.tab, page: at.origin, origin: r.origin };
  }

  /** The names of elements in a text from a page. */
  names(session, tab, frame, text) {
    const numbers = [];
    const named = text.replace(/\u0001n(\d+)\u0002/g, (_, n) => {
      const key = `${frame.documentId} ${n}`;
      let name = session.refNames.get(key);
      if (!name) {
        name = `e${++session.lastRef}`;
        session.refNames.set(key, name);
        session.refs.set(name, { tab: tab.name, documentId: frame.documentId, n: Number(n), origin: frame.origin });
      }
      numbers.push(Number(n));
      return `[${name}]`;
    });
    return { text: named, numbers };
  }

  async answer(session, at, text, more = {}) {
    const { tab } = at;
    text = [text, ...tab.stopped.splice(0)].join(" ");
    let title = "";
    let url = "";
    let origin = at.page || at.origin;
    const now = await addressOf(tab).catch(() => null);
    if (now) {
      const place = await call(tab.id, null, "place").catch(() => ({}));
      const href = now.url || place.href || "";
      if (await this.gate.mayRead(session, tab, siteOf(href))) {
        origin = siteOf(href);
        title = clean(place.title ?? now.title).slice(0, 200);
        const u = new URL(href);
        url = isKeyLink(href) ? `${u.origin}/` : clean(u.origin + u.pathname);
      } else if (siteOf(href)) origin = siteOf(href);
      session.working = tab.name;
      this.draw(session, { renew: true });
    }
    session.changed();
    return { text, tab: tab.name, origin, title, url, ...more };
  }

  /** An answer about a page that is new to the agent comes with the page, which saves a step. */
  async withPage(session, answer) {
    try {
      const at = await this.here(session);
      if (!at.origin) return answer;
      const r = await this.readAll(session, at, { max: FIRST_READ });
      return { ...answer, text: `${answer.text} ${r.text}`, page: [...(answer.page || []), ...r.page], ...(r.next === undefined ? {} : { next: r.next }) };
    } catch (e) {
      if (!(e instanceof Refusal) || e.code === "stopped") throw e;
      return answer;
    }
  }

  // ---- waiting ----

  /** Until the page stands still. A request that waits for the user does not count. */
  async settle(session, tab, { max = 2500, still = 200 } = {}) {
    let until = Date.now() + LOAD_MS;
    await pause(20);
    for (;;) {
      session.check();
      if (tab.held) until = Date.now() + LOAD_MS;
      const { loading } = await addressOf(tab);
      if (tab.held || tab.dialogOpen) {
        await pause(60);
        continue;
      }
      if (!loading) {
        const r = await call(tab.id, null, "settle", { still, max }).catch((e) => (e.code === "timeout" ? { ok: false } : Promise.reject(e)));
        if (r.error !== "gone") return r;
      }
      const page = loading && this.debug.pageOf(tab.id);
      const isSilent = page && !page.status && !page.end;
      if (Date.now() > until + (isSilent ? ANSWER_MS - LOAD_MS : 0)) return isSilent ? this.giveUp(tab, page) : { ok: false };
      await pause(60);
    }
  }

  /** A website that takes the request and says nothing. What was sent may have arrived, so only a plain page is stopped. */
  async giveUp(tab, { method, url }) {
    const site = siteName(siteOf(url));
    if (method !== "GET") return { ok: false, told: `${site} did not answer yet. What was sent may have arrived, so do not send it again.` };
    await this.debug.send(tab.id, "Page.stopLoading").catch(() => {});
    return { ok: false, error: "slow", told: unreached(site, "slow") };
  }

  /** Which website did not come, and why. */
  async unreached(tab) {
    const page = this.debug.pageOf(tab.id);
    const { url } = await addressOf(tab).catch(() => ({ url: "" }));
    const site = siteOf(url) || siteOf(page?.url || "");
    // The line can break after the form has arrived. Where no connection came about, nothing has.
    if (page?.failed && page.method !== "GET" && !/CONNECTION_REFUSED|NAME_NOT_RESOLVED|ADDRESS_|INTERNET_DISCONNECTED|BLOCKED|CERT_/.test(page.failed)) return `The connection to ${siteName(site)} broke before the answer came. What was sent may have arrived, so do not send it again.`;
    return unreached(site && siteName(site), page?.failed);
  }

  /** What happened beside the act itself: messages of the page, stopped requests, new tabs. */
  events(tab) {
    const out = [];
    const page = [];
    for (const d of tab.dialogs.splice(0)) {
      out.push({ alert: "The page showed a message, which was closed.", confirm: d.yes ? "The page asked back, and the answer was yes." : "The page asked back, and the answer was no.", prompt: "The page asked for a text, which was closed.", beforeunload: "The page wanted to keep unsaved things, and was left." }[d.type]);
      if (d.message) page.push({ origin: d.origin, text: clean(d.message).slice(0, 1000) });
    }
    for (const s of tab.stopped.splice(0)) out.push(s);
    return { text: out.join(" "), page };
  }

  /** After an act: wait, then say what is new. */
  async after(session, at, text, { opened = [], label = "", typed = false, ...more } = {}) {
    const { tab } = at;
    let now = tab;
    let broken = "";
    const rest = (one) => this.settle(session, one).then(async (r) => (broken = r.error === "no_page" ? await this.unreached(one) : r.told || ""), (e) => {
      if (e.code !== "gone") throw e;
    });
    // What opens a moment after the click is held back by Chrome too.
    if (!opened.length) {
      await rest(tab);
      opened = session.windowsOpened.splice(0).map((url) => ({ tab: null, url }));
      if (typed) for (const { url } of opened.splice(0)) tab.stopped.push(notOpened(url));
    }
    if (opened.length) {
      for (let { tab: fresh, url } of opened) {
        const no = await this.stopsWindow(session, tab, url);
        if (no) {
          if (fresh) await this.tabs.release(session, fresh, true), await chrome.tabs.remove(fresh.id).catch(() => {});
          text += ` ${no}`;
          continue;
        }
        if (!fresh) {
          if (!siteOf(url)) {
            text += " The page wanted to open an empty window, which does not work in the background.";
            continue;
          }
          if (await this.sendHere(session, tab, url)) {
            text += HERE;
            continue;
          }
          fresh = await this.openQuietly(session, tab, url).catch((e) => {
            if (!(e instanceof Refusal) || e.code === "stopped") throw e;
            return null;
          });
          if (!fresh) {
            text += " It wanted to open a new tab with a website that is not allowed.";
            continue;
          }
          now = fresh;
          text += ` A new tab opened and is used now: ${fresh.name}.`;
          continue;
        }
        const there = await call(fresh.id, null, "place").catch(() => ({ error: "gone" }));
        const isBlank = !url || url === "about:blank";
        if (!isBlank && (there.error || !siteOf(there.href)) && (await this.sendHere(session, tab, url))) {
          await this.tabs.release(session, fresh, true);
          await chrome.tabs.remove(fresh.id).catch(() => {});
          text += HERE;
          continue;
        }
        if (isBlank && there.error) text += " The page wanted to load or send something in a new window at once. That was stopped, and Touchdown sent nothing. If it is needed, the user can do this step.";
        if (!isBlank) {
          try {
            await this.gate.site(session, url);
          } catch (e) {
            if (!(e instanceof Refusal) || e.code === "stopped") throw e;
            await this.tabs.release(session, fresh, true);
            await chrome.tabs.remove(fresh.id).catch(() => {});
            text += " It wanted to open a new tab with a website that is not allowed.";
            continue;
          }
          this.worksIn(session, fresh);
          // Chrome has held it so far, unless a form has sent something there.
          if (there.error || !siteOf(there.href)) await this.debug.send(fresh.id, "Page.navigate", { url, ...(at.origin ? { referrer: `${at.origin}/` } : {}) }).catch(() => {});
        }
        now = fresh;
        text += ` A new tab opened and is used now: ${fresh.name}.`;
      }
      session.current = now.name;
    }
    if (now !== tab) await rest(now);
    // Chrome shows its own page instead of a form that it has blocked.
    if (broken) text += ` ${now.kept ? LOST_FORM : broken}`;
    const what = this.events(tab);
    const page = [];
    for (const p of what.page) if (!p.origin || (await this.gate.mayRead(session, tab, p.origin))) page.push(p);
    if (what.text) text += ` ${what.text}`;
    let fresh = "";
    let isNew = now !== tab;
    if (!isNew && !broken) {
      const parts = await this.changes(session, at);
      isNew = parts === null;
      if (isNew) text += " The page is a new one now.";
      else for (const p of parts) page.push(p), (fresh += p.text);
      session.fresh = parts && fresh ? { documentId: at.documentId, text: fresh } : null;
      if (parts && fresh) text += " What is new on the page follows.";
      else if (parts && !what.text) text += " Nothing new can be seen on the page.";
    }
    const done = await this.answer(session, { ...at, tab: now }, text, { ...(page.length ? { page } : {}), ...(label ? { label: clean(label).slice(0, 60) } : {}), ...more });
    return isNew && !broken ? this.withPage(session, done) : done;
  }

  /** New lines since `remember`, or null for a new page. */
  async changes(session, at) {
    const out = [];
    let left = MAX_CHANGES;
    let isNew = false;
    const frames = await callAll(at.tab.id, "changes");
    for (const [i, f] of frames.entries()) {
      if (i === 0 && f.result.fresh) isNew = true;
      if (!f.result.lines?.length || left <= 0) continue;
      const place = await call(at.tab.id, f.documentId, "place");
      if (!(await this.gate.mayRead(session, at.tab, place.origin))) continue;
      let text = "";
      for (const l of f.result.lines) {
        if (text.length + l.length > left) {
          text += "…\n";
          break;
        }
        text += l + "\n";
      }
      left -= text.length;
      const named = this.names(session, at.tab, { documentId: f.documentId, origin: place.origin }, text.trim());
      await call(at.tab.id, f.documentId, "keep", named.numbers);
      out.push({ origin: place.origin, text: named.text });
      session.task.read.add(place.origin);
    }
    return isNew ? null : out;
  }

  // ---- tabs ----

  async open(session, step, act) {
    const kind = kindOfAddress(step.url);
    if (kind === "closed" || isKeyLink(step.url)) throw new Refusal("refused", "This address is closed to Touchdown.");
    const url = new URL(step.url).href;
    // A click on the same link asks this too.
    if (isAccessPlace(url) && !addressSaidByUser(session.task.request, url)) {
      await this.gate.step(session, {
        kind: "access", origin: siteOf(url), act, label: "", key: `access ${url}`, about: "Opens a page that gives access", title: "Open this page to give access?",
        detail: `${cut(clean(url), 600)}\nThere, somebody or an app can get access to your account that stays after this task.`, buttons: [["yes", "Open"], ["no", "Don’t open"]],
      });
    }
    if (step.made_up) await this.gate.address(session, { url, act });
    await this.gate.site(session, url);
    session.check();
    let tab;
    if (step.tab) tab = this.tabs.get(session, step.tab);
    else {
      tab = await this.tabs.quietTab(session);
    }
    session.current = tab.name;
    const attached = await this.tabs.ready(tab);
    session.check();
    this.worksIn(session, tab);
    tab.opening = url;
    tab.went = false;
    let r = {};
    const site = siteName(siteOf(url));
    const isLate = async (e) => {
      if (e.code !== "timeout") throw e;
      tab.opening = null;
      await this.debug.send(tab.id, "Page.stopLoading").catch(() => {});
      throw new Refusal("failed", unreached(site, "slow"));
    };
    if (attached) r = await this.debug.send(tab.id, "Page.navigate", { url }).catch(isLate);
    else await chrome.tabs.update(tab.id, { url });
    const at = { tab, origin: siteOf(url), attached };
    // It may have been stopped for a question about where it leads.
    const rest = !r.errorText || tab.held ? await this.settle(session, tab) : {};
    if (tab.went) r = {};
    tab.opening = null;
    const what = this.events(tab);
    if (rest.told && !what.text) throw new Refusal("failed", rest.told);
    if (rest.error === "no_page" && !what.text) throw new Refusal("failed", await this.unreached(tab));
    if (r.errorText && !what.text) throw new Refusal("failed", r.errorText === "net::ERR_ABORTED" ? `The page of ${site} did not load.` : unreached(site, r.errorText));
    // A page that did not load has no address yet.
    const place = siteOf((await addressOf(tab)).url);
    if (place) await this.gate.network(session, tab, place);
    const done = await this.answer(session, at, r.errorText ? what.text : `Opened.${what.text ? " " + what.text : ""}`, what.page.length ? { page: what.page } : {});
    return r.errorText ? done : this.withPage(session, done);
  }

  /** A tab that the page in `from` wanted, with the same questions as any other. What was written or sent there counts on. */
  async openQuietly(session, from, url) {
    await this.gate.site(session, url);
    const tab = await this.tabs.quietTab(session);
    this.tabs.takeAlong(from, tab);
    const attached = await this.tabs.ready(tab);
    session.check();
    this.worksIn(session, tab);
    tab.opening = url;
    if (attached) await this.debug.send(tab.id, "Page.navigate", { url });
    else await chrome.tabs.update(tab.id, { url });
    await this.settle(session, tab);
    tab.opening = null;
    // A page that did not load has no address yet.
    const place = siteOf((await addressOf(tab)).url);
    if (place) await this.gate.network(session, tab, place);
    return tab;
  }

  async list(session) {
    const page = [];
    for (const tab of session.tabs.values()) {
      const { url, title } = await addressOf(tab).catch(() => ({ url: "" }));
      const origin = siteOf(url || "") || "";
      const open = await this.gate.mayRead(session, tab, origin);
      page.push({ origin, text: `${tab.name} ${open ? clean(title).slice(0, 120) : "(this site is not allowed yet)"}${tab.name === session.current ? " (in use)" : ""}` });
    }
    if (this.settings().openTabs) {
      for (const t of await chrome.tabs.query({ windowType: "normal" })) {
        if (this.tabs.owner(t.id) || this.tabs.byPage.has(t.id) || !t.url || kindOfAddress(t.url) === "closed" || t.incognito) continue;
        let name = [...session.offered].find(([, id]) => id === t.id)?.[0];
        if (!name) session.offered.set((name = `t${++session.lastTab}`), t.id);
        page.push({ origin: siteOf(t.url), text: `${name} ${clean(t.title || "").slice(0, 120)} (the user's own tab)` });
      }
    }
    const n = page.length;
    const text = `${n || "No"} tab${n === 1 ? "" : "s"}.`;
    if (!session.current) return { text, page, tab: "", origin: "", title: "", url: "" };
    return this.answer(session, { tab: this.tabs.get(session) }, text, { page });
  }

  async use(session, { tab: name }) {
    if (session.offered.has(name)) {
      if (!this.settings().openTabs) throw new Refusal("gone", "The user took this tab back.");
      const tab = await this.tabs.adopt(session, session.offered.get(name), false);
      session.tabs.delete(tab.name);
      session.offered.delete(name);
      tab.name = name;
      session.tabs.set(name, tab);
      session.current = name;
    }
    const at = await this.here(session, name);
    session.current = name;
    return this.withPage(session, await this.answer(session, at, `Using ${name}.`));
  }

  async close(session, { tab: name }) {
    const tab = this.tabs.get(session, name);
    if (!tab.own) throw new Refusal("refused", "This is the user's tab. It stays open.");
    await this.tabs.release(session, tab, true);
    await chrome.tabs.remove(tab.id).catch(() => {});
    if (!session.current) return { text: "Closed. No tab is left.", tab: "", origin: "", title: "", url: "" };
    return this.answer(session, { tab: this.tabs.get(session) }, "Closed.");
  }

  // ---- reading ----

  async read(session, { from, ref, max }) {
    max = Math.min(Math.max(Number(max) || MAX_READ, 500), 60_000);
    if (ref) {
      const at = await this.target(session, ref);
      const facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n }));
      if (facts.frame && !facts.botCheck) {
        const origin = siteOf(facts.frame);
        if (!origin) throw new Refusal("refused", "This frame is closed to Touchdown.");
        await this.gate.site(session, origin);
        await this.gate.network(session, at.tab, origin);
        return this.readAll(session, at, { from: 0, max, only: origin });
      }
      const r = fail(await call(at.tab.id, at.documentId, "readOne", { n: at.n }));
      session.task.read.add(at.origin);
      const named = this.names(session, at.tab, at, r.text);
      return this.answer(session, at, "This element.", { page: [{ origin: at.origin, text: named.text.slice(0, max) }] });
    }
    const at = await this.here(session);
    if (!at.origin) return this.answer(session, at, "The tab is empty.");
    await this.settle(session, at.tab, { max: 1500, still: 150 });
    return this.readAll(session, at, { from, max });
  }

  async readAll(session, at, { from, max, only }) {
    const frames = (await callAll(at.tab.id, "read")).filter((f) => !f.result.error);
    if (!frames.length) fail((await call(at.tab.id, null, "place")).error === "no_page" ? { error: "no_page" } : { error: "no_access" });
    const parts = [];
    let size = 0;
    let start = 0;
    for (const [i, f] of frames.entries()) {
      const r = f.result;
      if (i > 0 && (r.width < 30 || r.height < 20)) continue;
      if (only && r.origin !== only) continue;
      // Also the page itself: it can have gone on since it was checked.
      const open = await this.gate.mayRead(session, at.tab, r.origin);
      session.check();
      const lines = open ? r.lines : ["(closed: this site is not allowed)"];
      if (!lines.length) continue;
      if (open) session.task.read.add(r.origin);
      const part = { origin: r.origin, documentId: f.documentId, open, lines: [] };
      for (const [k, text] of lines.entries()) {
        if (i === 0 && k === r.at) start = size;
        part.lines.push([size, text]);
        size += text.length + 1;
      }
      parts.push(part);
    }
    if (from !== undefined && from !== null) start = Number(from) || 0;
    else if (size <= max) start = 0;
    const page = [];
    let left = max;
    let next = null;
    let end = start;
    for (const p of parts) {
      let text = "";
      for (const [at, line] of p.lines) {
        if (at + line.length < start || next !== null) continue;
        const rest = at < start ? line.slice(start - at) : line;
        if (rest.length > left) {
          // A line longer than all the room is cut, others wait for the next part.
          if (left === max) text += rest.slice(0, left) + "\n", (next = Math.max(at, start) + left);
          else next = Math.max(at, start);
          end = next;
          break;
        }
        text += rest + "\n";
        left -= rest.length + 1;
        end = at + line.length + 1;
      }
      if (!text) continue;
      const named = this.names(session, at.tab, p, text.trimEnd());
      if (p.open) await call(at.tab.id, p.documentId, "keep", named.numbers);
      page.push({ origin: p.origin, text: named.text });
    }
    let text = "The whole page.";
    if (!size) text = "The page shows no text.";
    else if (start > 0 || next !== null) {
      text = `Characters ${start} to ${Math.min(end, size)} of ${size}.`;
      if (from === undefined || from === null) text = `The visible part and what follows. ${text}${start ? " Read from 0 for the beginning." : ""}`;
      if (next === null) text += " This is the end.";
    }
    if (!at.attached) text += " Clicks and keys work only in a simple way in this tab.";
    return this.answer(session, at, text, { page, ...(next !== null ? { next } : {}) });
  }

  async find(session, { text }) {
    const at = await this.here(session);
    const page = [];
    let n = 0;
    for (const f of await callAll(at.tab.id, "find", { text: String(text || "") })) {
      if (!f.result.lines?.length) continue;
      const place = await call(at.tab.id, f.documentId, "place");
      if (!(await this.gate.mayRead(session, at.tab, place.origin))) continue;
      const named = this.names(session, at.tab, { documentId: f.documentId, origin: place.origin }, f.result.lines.join("\n").slice(0, MAX_READ));
      await call(at.tab.id, f.documentId, "keep", named.numbers);
      session.task.read.add(place.origin);
      page.push({ origin: place.origin, text: named.text });
      n += f.result.lines.length;
    }
    return this.answer(session, at, n ? `${n} found.` : "Nothing found.", { page });
  }

  async scroll(session, { ref, by }) {
    if (ref) {
      const at = await this.target(session, ref);
      fail(await call(at.tab.id, at.documentId, "scroll", { n: at.n }));
      return this.answer(session, at, "Scrolled to it.");
    }
    if (!["up", "down", "top", "bottom"].includes(by)) throw new Refusal("failed", "Scroll up, down, top or bottom.");
    const at = await this.here(session);
    const r = fail(await call(at.tab.id, null, "scroll", { by }));
    await this.settle(session, at.tab, { max: 1200, still: 200 });
    return this.answer(session, at, r.moved ? `Scrolled.${r.end ? " This is the end of the page." : ""}` : "The page did not move.");
  }

  async wait(session, step) {
    const max = Math.min(Math.max(Number(step.ms) || 10_000, 100), 30_000);
    const at = await this.here(session);
    const text = step.for === "quiet" || !step.for ? "" : String(step.for);
    const end = Date.now() + max;
    for (;;) {
      session.check();
      const r = await this.settle(session, at.tab, { max: 1, still: 0 }).then(() => (text ? this.waitText(at, text, Math.min(end - Date.now(), 3000)) : call(at.tab.id, null, "settle", { still: 500, max: Math.max(1, Math.min(end - Date.now(), 5000)) })));
      if (r.ok) return this.answer(session, at, text ? "The text is there." : "The page is quiet.");
      if (Date.now() >= end) throw new Refusal("timeout", [text ? "The text did not appear." : "The page did not come to rest.", ...at.tab.stopped.splice(0)].join(" "));
    }
  }
  async waitText(at, text, max) {
    const all = await callAll(at.tab.id, "settle", { text, max: Math.max(1, max) });
    return { ok: all.some((f) => f.result.ok) };
  }

  // ---- mouse and keys ----

  /** Every place on the screen where the top left corner of this frame may be. */
  async corners(tabId, documentId) {
    const frames = (await callAll(tabId, "place")).map((f) => ({ ...f.result, id: f.documentId, main: f.frameId === 0 }));
    const me = frames.find((f) => f.id === documentId);
    if (!me) fail({ error: "gone" });
    const of = (f, deep = 0) => {
      if (f.main) return [{ x: 0, y: 0 }];
      if (deep > 6) return [];
      const out = [];
      for (const outer of frames) {
        if (outer.above.length !== f.above.length - 1) continue;
        for (const i of outer.frames) {
          if (Math.abs(i.width - f.width) > 1.5 || Math.abs(i.height - f.height) > 1.5) continue;
          for (const c of of(outer, deep + 1)) out.push({ x: c.x + i.x, y: c.y + i.y });
        }
      }
      return out;
    };
    return of(me).slice(0, 12);
  }

  /** Shows the cursor at an element that is changed without a press. */
  async goNear(session, at) {
    if (!at.tab.says || !(await this.isShown(at.tab))) return;
    const spot = await call(at.tab.id, at.documentId, "prepare", { n: at.n });
    const [c] = spot.error ? [] : await this.corners(at.tab.id, at.documentId);
    if (c) await this.moveTo(session, at.tab, drawnAt(c, spot), { ...spot.box, x: c.x + spot.box.x, y: c.y + spot.box.y });
  }

  mouse(tabId, type, p, more = {}) {
    return this.debug.send(tabId, "Input.dispatchMouseEvent", { type, x: p.x, y: p.y, ...more });
  }

  /** Moves the real pointer onto the element and makes sure that it has arrived there. */
  async pointAt(session, at, plain = false, saves = plain, again = false) {
    const spot = await call(at.tab.id, at.documentId, "prepare", { n: at.n });
    if (spot.error === "inside" && spot.n) {
      this.names(session, at.tab, at, `\u0001n${spot.n}\u0002`);
      spot.ref = session.refNames.get(`${at.documentId} ${spot.n}`);
    }
    fail(spot);
    const zoom = await chrome.tabs.getZoom(at.tab.id).catch(() => 1);
    const corners = await this.corners(at.tab.id, at.documentId);
    const show = (c, glide) => this.moveTo(session, at.tab, drawnAt(c, spot), at.writes ? { ...spot.box, x: c.x + spot.box.x, y: c.y + spot.box.y } : false, glide);
    // Before the guard: while the cursor moves, the page belongs to the user as always.
    const waited = corners.length ? await show(corners[0], !again) : 0;
    fail(await call(at.tab.id, at.documentId, "guard", { n: at.n, agreed: at.agreed, quiet: !spot.apart && !saves }));
    if (plain) spot.apart = false;
    if (spot.apart) await plainClick(at.tab.id, at.documentId).catch(() => {});
    for (const c of zoom === 1 ? corners : corners.flatMap((c) => [{ ...c, by: 1 }, { ...c, by: zoom }])) {
      const p = { x: (c.x + spot.x) * (c.by || 1), y: (c.y + spot.y) * (c.by || 1), apart: spot.apart };
      if (c.x !== corners[0].x || c.y !== corners[0].y) await show(c, false);
      await this.mouse(at.tab.id, "mouseMoved", p);
      for (let i = 0; i < 4; i++) {
        const h = await call(at.tab.id, at.documentId, "heard");
        if (h?.over) return p;
        await pause(25);
      }
    }
    await call(at.tab.id, at.documentId, "unguard").catch(() => {});
    // The page may have moved while the cursor was on its way.
    if (waited) return this.pointAt(session, at, plain, saves, true);
    throw new Refusal("covered", PROBLEMS.covered[1]);
  }

  /** A click that reaches this element or nothing. */
  async press(session, at, { double = false, plain = false, saves = plain } = {}) {
    this.reach(session, at);
    if (!at.attached) {
      await this.goNear(session, at);
      return fail(await call(at.tab.id, at.documentId, "press", { n: at.n, double, agreed: at.agreed }));
    }
    const p = await this.pointAt(session, at, plain, saves).catch((e) => this.orLost(session, at, e));
    // Pages can change what lies under the pointer once it is there.
    const h = await call(at.tab.id, at.documentId, "heard");
    if (!h?.same || session.stopped) {
      await call(at.tab.id, at.documentId, "unguard").catch(() => {});
      session.check();
      throw STALE;
    }
    await this.orLost(session, at);
    if (at.tab.says) sign(at.tab.id, { on: true, glide: true, pressed: true });
    const button = { button: "left", clickCount: 1, ...(p.apart ? { modifiers: isMac ? 4 : 2 } : {}) };
    const sent = [this.mouse(at.tab.id, "mousePressed", p, { ...button, buttons: 1 }), this.mouse(at.tab.id, "mouseReleased", p, button)];
    if (double) sent.push(this.mouse(at.tab.id, "mousePressed", p, { ...button, buttons: 1, clickCount: 2 }), this.mouse(at.tab.id, "mouseReleased", p, { ...button, clickCount: 2 }));
    // A message of the page, or a new page, can keep this from ever being answered.
    await Promise.race([Promise.all(sent).catch(() => {}), pause(3000), this.untilDialog(at.tab)]);
    if (at.tab.dialogOpen) return {};
    // The new tab of a form comes a moment later, and needs what this would use up. So does a file that is saved.
    if (typeof p.apart === "string") for (const end = Date.now() + 800; !session.strangers.length && !session.popups.length && !session.windowsOpened.length && Date.now() < end; ) await pause(20);
    if (!saves) await call(at.tab.id, null, "useUp").catch(() => {});
    const end = await call(at.tab.id, at.documentId, "unguard").catch(unsure);
    if (end && !end.error && end.wrong) throw STALE;
    if (end && !end.error && !end.heard) this.reach(session, at);
    if (end && !end.error && !end.heard) throw new Refusal("covered", "The click did not arrive at this element.");
    return { leads: [p.apart, end?.leads].filter((u) => typeof u === "string") };
  }

  async untilDialog(tab) {
    // A click that was answered needs nobody who waits for longer than this.
    for (const end = Date.now() + 3000; !tab.dialogOpen && Date.now() < end; ) await pause(20);
  }

  keyOf(keys) {
    const parts = String(keys || "").split("+").map((k) => k.trim());
    if (String(keys).endsWith("+")) parts.splice(-2, 2, "+");
    const last = parts.pop();
    const mods = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, command: 4, cmd: 4, shift: 8 };
    let modifiers = 0;
    for (const m of parts) {
      if (!mods[m.toLowerCase()]) throw new Refusal("failed", "This key is not known.");
      modifiers |= mods[m.toLowerCase()];
    }
    const named = {
      enter: ["Enter", 13, "\r"], tab: ["Tab", 9], escape: ["Escape", 27], esc: ["Escape", 27], backspace: ["Backspace", 8], delete: ["Delete", 46], space: [" ", 32, " ", "Space"], " ": [" ", 32, " ", "Space"],
      arrowup: ["ArrowUp", 38], arrowdown: ["ArrowDown", 40], arrowleft: ["ArrowLeft", 37], arrowright: ["ArrowRight", 39], up: ["ArrowUp", 38], down: ["ArrowDown", 40], left: ["ArrowLeft", 37], right: ["ArrowRight", 39],
      home: ["Home", 36], end: ["End", 35], pageup: ["PageUp", 33], pagedown: ["PageDown", 34],
    }[last.toLowerCase()];
    const f = last.match(/^F([1-9]|1[0-2])$/i);
    const control = modifiers & 6;
    if (!named && !f && [...last].length !== 1) throw new Refusal("failed", "This key is not known.");
    const key = named ? named[0] : f ? last.toUpperCase() : last;
    if (control && !/^([abiukzy/]|Enter|Backspace|Delete|Home|End|Arrow\w+)$/i.test(key)) throw new Refusal("refused", "This key is not allowed. Copy, cut and paste are left to the user.");
    if ((modifiers & 8 && key === "Delete") || f) throw new Refusal("refused", "This key is not allowed.");
    // One word for both: the key for commands is a different one on a Mac.
    if (control) modifiers = (modifiers & ~6) | (isMac ? 4 : 2);
    const text = control ? undefined : named ? named[2] : key;
    const code = named ? named[3] || key : /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : "";
    const commands = control && isMac ? { a: ["selectAll"], z: [modifiers & 8 ? "redo" : "undo"], b: ["toggleBold"], i: ["toggleItalic"], u: ["toggleUnderline"], Backspace: ["deleteToBeginningOfLine"] }[key] : undefined;
    return { key, code, windowsVirtualKeyCode: named ? named[1] : key.toUpperCase().charCodeAt(0), modifiers, text, commands };
  }

  async strike(tabId, k) {
    const { text, commands, ...rest } = k;
    await this.debug.send(tabId, "Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...rest, ...(text ? { text, unmodifiedText: text } : {}), ...(commands ? { commands } : {}) });
    await this.debug.send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...rest });
  }

  // ---- what a step would do ----

  /** Stops at everything that only the user may do, and sorts the rest. */
  async judge(session, at, facts, act, { verb = "Click", shown = "", isSaved = false } = {}) {
    const site = at.origin;
    if (facts.botCheck) return this.handOver(session, at, "Please solve the check on this page", "The website wants to know whether you are a person.");
    if (facts.role === "closed") return this.handOver(session, at, "Please fill this in yourself", `${facts.label ? `Field: ${facts.label}. ` : ""}Touchdown does not read or type passwords, card numbers and codes.`);
    if (facts.signIn) return this.handOver(session, at, "Please sign in yourself", `Press ${quote(facts.label, 60)} when the fields are right. Touchdown does not send passwords.`);
    if (facts.shows) throw new Refusal("refused", "Touchdown does not make passwords or codes visible.");
    const address = facts.address || facts.action;
    if (address && !/^(javascript:|#)/i.test(address) && kindOfAddress(address) === "closed") throw new Refusal("refused", "This leads to a page that is closed to Touchdown.");
    if (address && isKeyLink(address)) throw new Refusal("refused", "This link signs somebody in or sets a password. It is left to the user.");
    if (facts.download && !isSaved) throw new Refusal("failed", "This is a download. Use the download step.");
    if (facts.file) throw new Refusal("failed", "This takes files. Use the upload step.");
    return this.weigh(session, at, facts, act, { verb, shown });
  }

  /** Every address that counts for an element: first its own frame, then the frames around that one, and the page. */
  async placesOf(at) {
    const all = (await callAll(at.tab.id, "place", {}, 2000)).map((f) => ({ ...f.result, id: f.documentId }));
    const me = all.find((f) => f.id === at.documentId);
    // `above` names only the websites, from the inside out. All frames that can be meant count.
    const around = me ? all.filter((f) => f === me || (f.above.length < me.above.length && [f.origin, f.opaque && "null"].includes(me.above[me.above.length - f.above.length - 1]))) : all;
    return [...new Set([me?.href || at.url, at.url, ...around.map((f) => f.href)])].filter((a) => /^https?:/.test(a || ""));
  }

  /** What an act on this element is, by all of these addresses and by where its form goes. */
  kindOf(at, facts) {
    const [own = at.url, ...around] = at.places || [];
    return kindOfAct(facts, [own, ...(/^https?:/.test(facts.action || "") ? [facts.action] : [])], around);
  }

  /** The card of a step: what the user is asked. `kind` can come from the check, which may see more than the rules. */
  cardOf(at, facts, { verb, shown = "", kind = this.kindOf(at, facts) }) {
    const other = isRealLink(facts) ? "" : alsoSays(facts);
    const label = other ? `${other} (the page calls it ${facts.label})` : facts.shown === "" && facts.role === "button" ? `${facts.label} (a picture without words)` : facts.label;
    const m = facts.message;
    const words = clean([m.subject, ...m.others, m.text].filter(Boolean).join("\n"));
    // Three clear parts, and whatever else the form sends. The same as text for a terminal.
    const parts = [["To", m.to.join(", ") || (kind === "message" ? "Touchdown could not read who gets it. Check the page." : "")], ["Subject", m.subject || ""], ...m.others.map((o) => ["Also in it", o]), ["Text", m.text], ["Not shown", m.more ? "There is more text, or more recipients or fields, than fits here. Check the page." : ""]]
      .filter(([, v]) => v).map(([name, v]) => [name, clean(v)]);
    const told = parts.map(([name, v]) => (name === "Text" ? `\n${v}` : `${name}: ${v}`)).join("\n").trim();
    const price = facts.near.match(/(?:total|summe|gesamt|betrag|amount|importe|montant|totale?|totaal)[^\d$€£¥₹]{0,40}((?:[$€£¥₹]|\b(?:USD|EUR|GBP|CHF|INR))?\s?\d[\d.,]*(?:\s?(?:[$€£¥₹]|(?:USD|EUR|GBP|CHF|INR)\b))?)/i)?.[1]?.trim() || `${label} ${facts.near}`.match(/(?:[$€£¥₹]|\b(?:USD|EUR|GBP|CHF|INR)\b)\s?\d[\d.,]*|\d[\d.,]*\s?(?:[$€£¥₹]|(?:USD|EUR|GBP|CHF|INR)\b)/)?.[0] || "";
    const cards = {
      step: [`${verb} ${quote(clean(label), 60)}?`, shown, null, `${verb}s an element`],
      payment: [price ? `Pay ${price}?` : "Go on with this payment?", `Button: ${quote(clean(label), 80)}. Check the amount on the page. Touchdown cannot be sure that this is all.`, ["Pay", "Don’t pay"], "Pays"],
      access: ["Give lasting access?", `${quote(clean(label), 80)} can give somebody or an app access to your account that stays after this task.`, ["Give access", "Don’t"], "Gives access"],
      message: ["Send this message?", told, ["Send", "Don’t send"], "Sends a message"],
      post: ["Post this?", words ? told : `Button: ${quote(clean(label), 80)}`, ["Post", "Don’t post"], "Posts something"],
      account: ["Delete or close this account?", `Button: ${quote(clean(label), 80)}. This often cannot be undone.`, ["Go on", "Don’t"], "Deletes or closes an account"],
      submit: [`${verb} ${quote(clean(label), 60)}?`, shown || "This sends something to the website. Touchdown could not tell what.", null, "Sends something that no rule recognised"],
      delete: ["Delete this?", `Button: ${quote(clean(label), 80)}`, ["Delete", "Don’t delete"], "Clicks something that deletes or ends something"],
      settings: ["Change this setting?", `Button: ${quote(clean(label), 80)}`, ["Change", "Don’t change"], "Changes a setting"],
    };
    const [title, start, buttons, about] = cards[kind];
    // A frame can show a website that is not the one in the address bar.
    const isFrame = at.page && at.origin && ownerOf(at.page) !== ownerOf(at.origin);
    const detail = isFrame ? `${start}\nThis part of ${siteName(at.page)} comes from ${siteName(at.origin)}.`.trim() : start;
    return {
      kind, origin: at.origin, label: clean(label).slice(0, 60), about, title, detail, ...(words && /^(message|post)$/.test(kind) ? { parts } : {}), ...(words ? { text: words } : {}), to: m.to,
      message: { ...m }, near: clean([facts.near.slice(0, 600), facts.fresh].filter(Boolean).join("\n")).slice(0, 600), ...(buttons ? { buttons: [["yes", buttons[0]], ["no", buttons[1]]] } : {}),
    };
  }

  /** Lets the rules, the check or the user decide, by what the page shows of the element. */
  async weigh(session, at, facts, act, look) {
    // A part of the page that unfolded by the last step may hold the amount.
    if (session.fresh?.documentId === at.documentId) facts = { ...facts, fresh: session.fresh.text };
    at.places = await this.placesOf(at);
    // What the form of this button holds belongs to the question, also where nobody sees it on the page.
    const told = facts.submits && session.mode !== "plan" ? await this.holding(at, facts) : null;
    if (told) facts = withRecipients(facts, told.sent);
    if (told && !facts.search && paysBy(told.sent)) look = { ...look, kind: "payment" };
    const card = this.cardOf(at, facts, look);
    if (!at.attached && card.kind !== "step") throw new Refusal("failed", UNSEEN);
    // Ask asks for every step anyway, and in Plan there is none.
    if (card.kind === "submit" && session.mode !== "auto") Object.assign(card, { kind: "step" });
    // A name with signs that nobody sees is not the name that the user sees.
    if (facts.hidden && card.kind === "step" && session.mode === "auto" && !isRealLink(facts) && !facts.writes) card.kind = "submit";
    if (facts.hidden) card.message.more = true;
    // A search only shows more, unless another website gets it.
    if (told && card.kind === "step" && session.mode === "auto" && siteOf(told.url) !== siteOf(card.origin)) card.kind = "submit";
    const { kind } = card;
    if (told) this.tell(card, told, facts);
    // A button that sends by script does not say what it sends. Where its form goes now stands on the card, and only
    // what stood there counts later, whatever the page says then.
    const own = told || kind === "step" ? null : await this.ownForm(at);
    const goesTo = own?.url || "";
    const files = own?.sent.filter(([, v]) => v.file) || [];
    const whole = (one) => this.tellFiles(this.tellWhere(one, goesTo), files);
    whole(card);
    // These very files were in the question, and no others with the same name go out after a yes (`repeat`).
    if (told && isGrave(kind) && hasFile(told.sent)) await call(at.tab.id, at.documentId, "again", { url: told.url, sent: told.sent, keep: true }).catch(() => {});
    if (files.length) await call(at.tab.id, at.documentId, "again", { url: own.url, sent: own.sent, keep: true }).catch(() => {});
    // After a no, another button or key on the same page may do the same thing.
    const refused = session.task.refused.has(at.documentId);
    const same = !isRealLink(facts) && !(facts.act === "click" && facts.writes) && !facts.search && (!isBeside(facts.name) || Boolean(alsoSays(facts)));
    session.doing = session.judged = { at, facts, act, passed: false, decided: "", told, goesTo, files, words: wordsOf(card) };
    let decided = kind;
    let forms = isLasting(kind) ? await this.formsOf(at, told) : null;
    // A button beside an amount is checked once, as long as nothing around it changes.
    const once = kind === "submit" && facts.act === "click" && !facts.submits ? JSON.stringify([at.documentId, at.n, facts.name, facts.sends, facts.fresh, goesTo]) : "";
    if (once && session.task.checked.has(once) && !refused) {
      session.allowed = true;
      Object.assign(session.doing, { passed: true, by: "model" });
      return null;
    }
    try {
      session.doing.by = await this.gate.step(session, { ...card, act, ...(refused && same ? { person: true } : {}), as: (k) => ({ ...whole(this.tell(this.cardOf(at, facts, { ...look, kind: (decided = k) }), told, facts)), act }) });
    } catch (e) {
      if (e.code === "denied" && (kind !== "step" || refused)) session.task?.refused.add(at.documentId);
      throw e;
    }
    if (once) session.task.checked.add(once);
    session.doing.passed = kind !== "step" || (refused && same) || ((facts.submits || facts.search) && !facts.get) || session.mode === "ask";
    session.doing.decided = decided;
    if (session.doing.passed && /^(message|post)$/.test(decided)) this.remember(at.tab, facts, [at.origin, session.doing.by === "user" && siteOf(told?.url || goesTo)]);
    if (session.doing.by === "user" && isLasting(decided)) this.keep(at.tab, { ...session.doing, forms: (forms ||= await this.formsOf(at, told)) });
    // Somebody may have thought about it for a while. It must still be the same, now and when it is pressed.
    if (kind !== "step" || refused || session.mode === "ask") {
      await this.agree(session, at, facts, /^(step|submit|settings|delete)$/.test(kind) ? "sends" : "all");
    }
    return null;
  }

  /** What was judged has to be there still, now and at the press. */
  async agree(session, at, facts, by) {
    session.check();
    const again = await call(at.tab.id, at.documentId, "facts", { n: at.n, act: facts.act, ctrl: facts.ctrl });
    if (again.error || again[by] !== facts[by] || again.is !== facts.is) throw STALE;
    at.agreed = { n: at.n, act: facts.act, ctrl: facts.ctrl, by, what: facts[by] };
  }

  /** Puts everything that the form holds into the question, also what the page hides, and where it goes. Answers the card. */
  tell(card, told, facts) {
    return told ? this.tellWhere(this.tellForm(card, told, facts), told.url) : card;
  }
  /** Names the website that gets the form, if it is not the one of the button. */
  tellWhere(card, url) {
    const site = siteOf(url);
    if (site) card.goesTo = site;
    if (!site || site === siteOf(card.origin)) return card;
    const where = `${siteName(site)}, another website`;
    if (card.parts) card.parts = [["Goes to", where], ...card.parts];
    card.masked = `Goes to: ${where}\n${card.masked ?? card.detail}`.trim();
    card.detail = `Goes to: ${where}\n${card.detail}`.trim();
    return card;
  }
  /** The files in the form of a button that sends by script. The user's own words are no yes to them. */
  tellFiles(card, files) {
    if (!files.length) return card;
    const names = files.map(([, v]) => globalThis.touchdownClean.noted(v.file)).join(", ");
    const line = `${files.length === 1 ? "File" : "Files"}: ${names}`;
    if (card.parts) card.parts = [...card.parts, line.split(/: (.*)/s).slice(0, 2)];
    card.masked = `${card.masked ?? card.detail}\n${line}`.trim();
    card.detail = `${card.detail}\n${line}`.trim();
    card.form = [card.text, line].filter(Boolean).join("\n");
    return card;
  }
  tellForm(card, told, facts) {
    // The user sees the number of an account in full. Everybody else gets `masked`.
    const words = (s) => s.replace(/([:=] ?)closed field(?=[;&]|$)/g, "$1a password field");
    if (!/^(message|post)$/.test(card.kind)) {
      if (/^(submit|delete|settings)$/.test(card.kind)) card.text = told.text;
      card.key = `${card.kind} ${card.origin} ${card.label} ${card.text || ""}`;
      card.masked = `${card.detail}\nIn the form: ${words(told.text)}`.trim();
      card.detail = `${card.detail}\nIn the form: ${words(told.forUser())}`.trim();
      return card;
    }
    // Here the message stands on the card already, so only the rest is named.
    const { to, subject, text: body, others } = facts.message;
    const known = new Set([subject, body, ...others, ...to].map(flat));
    const rest = told.sent.filter(([, v]) => v.file || (typeof v === "string" && v.trim() && !known.has(flat(v)) && !flat(v).split(/[,;]/).every((p) => known.has(p.trim()))));
    if (!rest.length) return card;
    const [more, masked] = [told.forUser(rest), told.shown(rest)].map((s) => words(s.replace(/^sent to: .*?; /, "")));
    card.parts = [...(card.parts || []), ["Also in the form", more]];
    card.masked = `${card.detail}\nAlso in the form: ${masked}`.trim();
    card.detail = `${card.detail}\nAlso in the form: ${more}`.trim();
    // The user's own words cannot be a yes to something that they do not name. Tokens are no content.
    if (/: (?!hidden code, \d+ characters(;|$))/.test(more)) card.form = told.text;
    return card;
  }

  /**
   * A form that is sent right after an act. Somebody has to look at what it does: a yes to an unknown button is none to
   * a message or a payment. Nothing is held meanwhile, since Chrome lets go of that when the debugger is taken away.
   * So it is stopped at once, and after a yes it is sent once more (`repeat`).
   */
  async maySend(session, tab, r, changed) {
    // Between two steps too, unless the user has this tab in front and may have pressed something there.
    const { url } = r;
    // What the user does alone counts for their tab only, and says nothing about any other form.
    const byUser = session.doing?.byUser;
    let doing = byUser ? null : session.doing;
    if (session.stopped) return false;
    // The form that we send ourselves after a yes (`repeat`), with what was in that question.
    const again = changed?.told ? changed : null;
    if (!changed && this.isSecond(session, tab, r)) changed = "twice";
    const isTheirs = await this.isTheirs(session, tab);
    // A website may pass on what the user sent. That is still the same form.
    const what = JSON.stringify(r.sent());
    const isPassed = r.isPassedOn && r.sent() && tab.byHand?.what === what && Date.now() - tab.byHand.at < LOAD_MS;
    const pressed = !changed && isTheirs && (isPassed ? {} : await this.pressedFor(tab, url));
    const isMarked = isTheirs && (await this.isMarked(session, tab));
    if (pressed) {
      tab.byHand = { what, at: Date.now() };
      // The user has said yes to this very form already, and only had to press themselves.
      const isAgreed = byUser?.agreed === JSON.stringify([url, r.sent()]);
      if (!isMarked || isPassed || isAgreed) return this.goesOut(session, tab, r);
      // It is not what the last step of the agent did, and each press has a question of its own.
      doing = tab.asked = null;
    }
    // The button of this very form was judged, with everything in the form. A page can change that in the moment in
    // which it is sent, whoever said yes, so what goes out is compared with what was in the question.
    const found = again || pressed || byUser ? null : await this.keptFor(session, tab, r, doing);
    const kept = found === SAME ? false : found;
    if (kept?.isTwice && !changed) changed = "twice";
    const asked = again || kept || (doing?.passed ? doing : null);
    let isNew = false;
    let changes = [];
    if (asked?.by === "model" || (asked?.by === "user" && !asked.told && !isGrave(asked.decided))) {
      // What the second model said yes to was this button, and the form as it was told. Another one is a new question.
      // A yes of the user to an unknown button does not hold for an unknown form either.
      isNew = !(await this.wasTold(asked, r));
    } else if (asked && (asked.by === "user" || isGrave(asked.decided)) && !(asked.by === "rules" && session.mode === "auto" && this.settings().full)) {
      changes = this.changedSince(asked, r);
      isNew = !changes || changes.length > 0;
      if (again && !isNew) return this.goesOut(session, tab, r);
    }
    // The words of a message in a form count like those in an address (`mayLeave`).
    const taken = r.isPassedOn || again ? null : this.takesAlong(session, tab, url, r.sent());
    // Many shops send their form a moment after the press, when the next step of the agent runs already. It is the form
    // of the card, unchanged and not sent yet, so a second question would say nothing new.
    if (found === SAME && session.task && !changed && !taken && !hasFile(r.sent())) return this.goesOut(session, tab, r);
    // An amount together with an account is a payment, whatever was pressed. One that a website passes on was judged before.
    const pays = !r.isPassedOn && kept !== false && !doing?.facts?.search && paysBy([...new URL(url).searchParams, ...(r.sent() || [])]);
    const isSame = !changed && !kept && doing?.passed && !isNew && !(pays && doing.decided !== "payment") && !(taken && doing.by !== "user");
    if (isSame && doing.facts.submits && bare(doing.facts.action) === bare(url)) {
      // Nobody can see here what is inside of a file. So the page does not send it: we do, with the file of the question.
      if (doing.by !== "user" || !isGrave(doing.decided) || !hasFile(r.sent()) || r.isPassedOn || r.apart) return this.goesOut(session, tab, r);
      tab.held++;
      try {
        await r.stop();
        return await this.repeat(session, tab, r, doing);
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        return this.unsent(session, tab, r.url, e);
      } finally {
        tab.held--;
      }
    }
    // A page of another website sends this now, as the bank of a shop does. Its form is a question of its own.
    const page = doing?.passed && isGrave(doing.decided) && !kept && !again ? await this.siteNow(tab) : "";
    const moved = page && page !== siteOf(doing.at.page || doing.at.origin) ? page : "";
    if (moved && changes) changes = changes.filter((c) => c.now !== null);
    const at = moved ? { origin: moved, page: moved, url: `${moved}/`, tab } : doing?.at || { origin: tab.site || "", url: tab.site ? `${tab.site}/` : url, tab };
    let facts = (kept ? kept.facts : doing?.facts) || { name: "", label: "the page", near: "", message: { to: [], subject: "", text: "", others: [] }, role: "", act: "key" };
    tab.held++;
    const slow = setTimeout(r.stop, HOLD_MS);
    let isAllowed = false;
    try {
      const sent = r.sent();
      // One that a website passes on cannot be sent again, so only that one waits for the second model.
      if (!r.isPassedOn || r.apart) await r.stop();
      if (moved || !changes || changes.length) await this.onlyOnce(session, tab);
      // The files of the first question are kept already.
      if (hasFile(sent) && !(isSame && doing.files?.length)) await callAll(tab.id, "again", { url, sent, keep: true }, 2000).catch(() => {});
      // The form may hold a message or pay, although the step was at another place.
      const pages = (await callAll(tab.id, "written", { url }, 2000).catch(() => [])).map((f) => ({ ...f.result, documentId: f.documentId }));
      const form = pages.find((p) => p.form && !p.form.error);
      const message = form?.message || facts.message.text ? form?.message || facts.message : pages.find((p) => p.message)?.message;
      // Where it goes counts as much as where it stands, also if the page has hidden the form by now.
      const places = await this.placesOf({ tab, url: at.url, documentId: form?.documentId || at.documentId });
      const byPlace = pays && !form?.form.search ? "payment" : form ? kindOfAct({ ...form.form, submits: true }, [form.at, url], places.filter((a) => a !== form.at)) : kindOfPlace([url]);
      if (form && /^(payment|access|account)$/.test(byPlace)) facts = form.form;
      else if (message) facts = { ...facts, message };
      if (changes?.length) facts = asChanged(facts, changes);
      facts = withRecipients(facts, sent || []);
      const copy = taken ? taken.texts[0] || taken.people.join(", ") : isMarked && !form?.form.search ? this.copied(tab, sent) : "";
      if (copy && !facts.message.text) facts = { ...facts, message: { ...facts.message, to: recipientsIn(sent || []), text: copy } };
      let kind = /^(payment|access|account)$/.test(byPlace) ? byPlace : facts.message.text ? kindOfSending(facts, facts.name) : "submit";
      if ((isNew || kept) && !isGrave(kind) && isGrave(asked.decided)) kind = asked.decided;
      // What the user pressed can say more than the form, as with the agent.
      const byPress = pressed?.facts && !pressed.facts.error ? kindOfAct({ ...pressed.facts, submits: true, href: "", role: "button" }, [form?.at || places[0] || url, url], places) : "";
      if (!isGrave(kind) && isGrave(byPress)) [kind, facts] = [byPress, withRecipients(pressed.facts, sent || [])];
      if (isMarked && !sent && !isGrave(kind)) kind = "post"; // Nobody can read what this one holds.
      if (pressed && (!isGrave(kind) || this.isFree(session, kind))) return await this.goesOn(session, tab, r);
      const own = isMarked && isGrave(kind) && !this.isFree(session, kind);
      if (isSame && pages.length && (!isGrave(kind) || this.wasDecided(doing, kind, facts))) {
        isAllowed = true;
        return await this.goesOn(session, tab, r, doing);
      }
      const whole = facts.message;
      facts = onlySent(facts, url, sent, Boolean(form?.message));
      const shown = `The page sends a form to ${siteName(siteOf(url))} after this step.`;
      const look = { verb: "Go on after", shown, kind };
      const card = this.cardOf(at, facts, look);
      // The second model judges the form itself and not the press before it. The user sees the same.
      const told = await this.formText(tab, url, sent, at.origin);
      const full = (one) => {
        this.tell(one, told, facts);
        one.message = whole; // Who decides is asked with all of it, so nothing that is left out makes a yes easier.
        if (changes?.length) this.tellChange(one, changes, told, kept || moved);
        if (own) this.tellOwn(one, pressed);
        // After a no, the page cannot ask again with a slightly different form.
        if (one.kind === "submit") Object.assign(one, { form: told.text, text: "", key: `submit ${one.origin} ${one.label}` });
        return one;
      };
      full(card);
      if (session.mode !== "auto" && !isGrave(kind)) card.kind = "step";
      if (changed === "twice") Object.assign(card, { title: "Send the same form a second time?", ...(card.parts ? {} : { detail: `The page has just sent it once.\n${card.detail}` }) });
      // The task is over, so nobody can be asked any more.
      if (!session.task) return this.tooLate(session, tab.site || siteOf(url));
      const before = () => this.beforeAsking(session, tab, r);
      const by = await this.gate.step(session, { ...card, act: doing?.act, before, ...(own ? { own } : {}), ...(own || kept || moved || taken || goesElsewhere(changes) || session.mode === "ask" || (byUser && changed) || (isNew && asked.by === "user" && (asked.told || isGrave(asked.decided))) ? { person: true } : {}), as: (k) => ({ ...full(this.cardOf(at, facts, { ...look, kind: k })), act: doing?.act, before }) });
      isAllowed = true;
      if (taken) taken.sites.push(siteOf(url));
      const words = wordsOf(card);
      if (by === "user" && isLasting(kind)) this.keep(tab, { decided: kind, words, facts, forms: [{ ...told, isOwn: true, isTold: true }] });
      if (/^(message|post)$/.test(kind)) this.remember(tab, facts, [at.origin, by === "user" && siteOf(url)]);
      if (r.stopped) return await this.goesOn(session, tab, r, { told, by, decided: kind, words });
      if (doing) Object.assign(doing, { passed: true, by, told, words, decided: kind, facts: { ...facts, submits: true, action: url } });
      return this.goesOut(session, tab, r);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      // The task ended while the question was open. The user may have wanted this form, so they hear of it.
      if (!session.task) return !session.stopped && this.tooLate(session, siteOf(url), true);
      if (e.code === "denied" && at.documentId) session.task?.refused.add(at.documentId);
      if (isAllowed) return this.unsent(session, tab, url, e);
      tab.stopped.push(e.toTell || "The page wanted to send a form, which was not allowed. It was stopped.");
      return false;
    } finally {
      clearTimeout(slow);
      if (tab.asking === r) tab.asking = null;
      tab.held--;
    }
  }

  /** What counts as changed since the question, or null if nobody can read what goes out. */
  changedSince({ told, words, decided, by, at, goesTo, files = [] }, r) {
    const sent = r.sent();
    if (!sent) return null;
    // What stands in the address counts like a field.
    const all = (url, fields) => [...new URL(url).searchParams, ...fields];
    const place = (url) => new URL(url).origin + new URL(url).pathname;
    const changes = whatChanged(told ? all(told.url, told.sent) : files, all(r.url, sent), { words, closed: told?.closed, isStrict: /^(payment|access|account)$/.test(decided) });
    if (r.isPassedOn) return changes;
    if (told) return place(told.url) !== place(r.url) ? [{ name: "sent to", old: place(told.url), now: place(r.url) }, ...changes] : changes;
    // Of a button that sends by script only the website counts: its own one, or the one that the user saw on the card.
    const known = [siteOf(at?.origin || ""), by === "user" ? siteOf(goesTo || "") : null];
    return known.includes(siteOf(r.url)) ? changes : [{ name: "sent to", old: null, now: place(r.url) }, ...changes];
  }

  /**
   * Opening an address is free, but not for a form that was in a question: a page can change how it is sent, and then
   * it leaves as an address. Answers what is different from the question, or null if this address is not that form.
   */
  asAddress(session, tab, url) {
    const { doing } = session;
    const { told } = doing || {};
    if (!doing?.passed || !isGrave(doing.decided) || doing.left || doing.opens === url || tab.lastSent?.doing === doing) return null;
    if (doing.by === "rules" && session.mode === "auto" && this.settings().full) return null;
    const place = (a) => new URL(a).origin + new URL(a).pathname;
    if (!told) {
      // Of a button that sends by script only the message is known.
      const { to, text } = doing.facts.message;
      const known = new Set([text, ...to].map(flat).filter(Boolean));
      const changes = this.changedSince(doing, { url, sent: () => [] });
      if ([...new URL(url).searchParams].some(([, v]) => known.has(flat(v)))) return changes;
      // An empty form has nothing to know it by, only where it goes.
      return goesElsewhere(changes) ? Object.assign(changes.slice(0, 1), { isUnsure: true }) : null;
    }
    const has = new Set(new URL(url).searchParams.keys());
    const names = [...new Set(told.sent.filter(([, v]) => typeof v === "string" && v).map(([name]) => name))];
    const shared = names.filter((name) => has.has(name)).length;
    if (!shared || (shared === 1 && names.length > 1 && place(url) !== place(told.url))) return null;
    const isGet = told.method === "get";
    // A form that is sent as an address leaves out what stood in its own one.
    const changes = this.changedSince({ ...doing, told: isGet ? { ...told, url: place(told.url) } : told }, { url, sent: () => [] });
    return isGet ? changes : [{ name: "sent as", old: "a form", now: "an address, which others may see" }, ...changes];
  }

  /**
   * Why the page may not open this address in a new tab, or "". Where the website alone is the doubt, the user is asked.
   * `typed`: what was only typed counts like a message.
   */
  async stopsWindow(session, tab, url, typed = false) {
    if (!siteOf(url || "")) return "";
    let changes = this.asAddress(session, tab, url);
    if (!changes?.length && (this.takesAlong(session, tab, url) || (typed && this.typedAlong(session, tab, url)))) changes = Object.assign([{ name: "sent to", old: null, now: placeOf(url) }], { isUnsure: true });
    if (!changes?.length) return "";
    if (!changes.isUnsure) return "After the yes, the page changed the form and wanted to send it in a new tab. Touchdown did not send it. The user can do this step.";
    return (await this.askWindow(session, tab, url, changes)) ? "" : `After the yes, the page wanted to open ${siteName(siteOf(url))} in a new tab. The user said no to that website.`;
  }

  /** The question for an address that the page opens in a new tab after a yes. */
  async askWindow(session, tab, url, changes) {
    try {
      await this.gate.step(session, { ...(await this.cardOfAddress(session, tab, url, changes)), person: true });
      session.doing.opens = url; // It comes by here once more.
      return true;
    } catch (e) {
      if (!(e instanceof Refusal) || e.code === "stopped") throw e;
      return false;
    }
  }
  async cardOfAddress({ doing }, tab, url, changes) {
    const { at, facts, decided } = doing;
    const u = new URL(url);
    const sent = [...u.searchParams];
    const told = await this.formText(tab, u.origin + u.pathname, sent, at.origin);
    const now = withRecipients(asChanged(facts, changes), sent);
    const card = this.tell(this.cardOf(at, now, { verb: "Go on after", kind: decided }), told, now);
    this.tellChange(card, changes, told);
    return card;
  }

  /** The same question again for a form that leaves as an address. Always false, since the old request is gone. */
  async askAddress(session, tab, r, changes) {
    const { doing } = session;
    const { act } = doing;
    tab.held++;
    try {
      await r.stop();
      await this.onlyOnce(session, tab);
      if (r.frame) throw Object.assign(new Refusal("failed", "It changed."), { toTell: `After the yes, the page wanted to send the form in another way or to another place${goesElsewhere(changes) ? `, ${siteName(siteOf(r.url))}` : ""}. Touchdown did not send it. The user can do this step.` });
      const card = await this.cardOfAddress(session, tab, r.url, changes);
      await this.gate.step(session, { ...card, act, before: () => this.beforeAsking(session, tab, r), ...(doing.by === "user" || goesElsewhere(changes) || session.mode === "ask" ? { person: true } : {}) });
      session.check();
      if (!this.debug.has(tab.id)) return this.unsent(session, tab, r.url, { toTell: LOST_FORM });
      doing.left = true;
      tab.agreedTo = r.url; // It comes by here once more.
      tab.went = true;
      await Promise.race([this.debug.send(tab.id, "Page.navigate", { url: r.url, ...(tab.site ? { referrer: `${tab.site}/` } : {}) }).catch(() => {}), pause(3000)]);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      if (!session.task) return !session.stopped && this.tooLate(session, siteOf(r.url), true);
      tab.stopped.push(e.toTell || "The page wanted to send a form, which was not allowed. It was stopped.");
    } finally {
      if (tab.asking === r) tab.asking = null;
      tab.held--;
    }
    return false;
  }

  /**
   * One line about what the page has changed, on top of the card. `kept`: the yes was for an earlier form. The next step of
   * a shop is asked about as well, but it is called a change only if it changes the payment.
   */
  tellChange(card, all, told, kept = null) {
    // Where it goes stands on the card already. If nobody could say it before, it is no change.
    all = all.filter((c) => c.name !== "sent to" || c.old !== null);
    const isNext = kept && card.kind === "payment";
    if (card.kind === "payment" && all.some(changesPayment)) card.title = PAY_CHANGED;
    else if (isNext) card.title = "Go on with this payment?";
    const changes = isNext ? all.filter((c) => !isCounter(c)) : all;
    if (!changes.length) return;
    const line = (isForUser) => changeText(changes, isForUser, told.closed, (all) => globalThis.touchdownClean.lines(all));
    const start = "The page changed this after the yes: ";
    const before = card.masked ?? card.detail;
    card.detail = `${start}${line(true)}\n${card.detail}`.trim();
    card.masked = `${start}${line(false)}\n${before}`.trim();
    if (card.parts) card.parts = [["Changed after the yes", line(true)], ...card.parts];
  }

  async siteNow(tab) {
    return siteOf((await addressOf(tab).catch(() => null))?.url || "") || tab.site || "";
  }
  /**
   * A changed form is asked about once for each website that sends one. If it changes again after that, nobody can say
   * what the page sends. How many websites there can be, `beforeAsking` limits.
   */
  async onlyOnce(session, tab) {
    const site = await this.siteNow(tab);
    if (tab.changedOnce?.task !== session.task || tab.changedOnce.act !== session.judged) tab.changedOnce = { task: session.task, act: session.judged, sites: new Set() };
    const { sites } = tab.changedOnce;
    if (!sites.has(site)) return void sites.add(site);
    session.add({ kind: "notice", text: "The page changed the form again after your yes. Touchdown did not send it." });
    throw Object.assign(new Refusal("failed", "It changed again."), { toTell: "The page changed the form again after the second yes, so nobody can say what it sends. Touchdown did not send it and does not ask again. The user can do this step." });
  }

  /** From here on nothing waits that could be let go by accident. `what` is asked about: a form, or the website it goes to. */
  async beforeAsking(session, tab, r, what = "forms") {
    const busy = tab.asking;
    // One click of the agent is good for two questions at most: the form, and the same or a changed one after it. Two more
    // can name a website, as with the bank of a shop, whose form must not be lost for that.
    const last = tab.asked?.task === session.task && tab.asked.act === session.judged ? tab.asked : (tab.asked = { task: session.task, act: session.judged, forms: 0, sites: 0 });
    if (!busy && ++last[what] > MAX_ASKED) {
      await r.stop();
      const text = `The page goes on sending forms by itself. Touchdown did not send the last one to ${siteName(siteOf(r.url))}. If it belongs to your task, please do this step yourself.`;
      if (session.items.at(-1)?.text !== text) session.add({ kind: "notice", text });
      throw Object.assign(new Refusal("failed", "It asks again and again."), { toTell: "The page goes on sending forms by itself. They were stopped without asking the user again." });
    }
    if (!busy) tab.asking = r;
    await r.stop();
    // If the page tries again meanwhile, the answer to the open question is compared with what it sends by then.
    if (busy) throw Object.assign(new Refusal("failed", "A question is open."), { toTell: "The page wanted to send a form while a question about it was open. That was stopped." });
    if (r.isPassedOn) this.passedOn(session, r);
  }

  /** The first website has it already, so nobody may send it a second time, also not after a yes that came too late. */
  passedOn(session, r) {
    const to = siteName(siteOf(r.url));
    session.add({ kind: "notice", text: `The first website already has this form. Touchdown stopped it from going on to ${to}.` });
    throw Object.assign(new Refusal("failed", "This was sent on."), { isTold: true, toTell: `The first website already has this form. It was stopped from going on to ${to}, and the user was told. Do not send it again.` });
  }

  /** The form in which a button stands, as `{url, sent}`, or null. */
  async ownForm(at) {
    const { forms = [] } = await call(at.tab.id, at.documentId, "formsHere", { n: at.n }, 2000).catch(() => ({}));
    return forms.find((f) => f.isOwn) || null;
  }

  /** The form of a button before it is pressed, as `formText` tells it. */
  async holding(at, facts) {
    const { url, method, sent, error } = await call(at.tab.id, at.documentId, "holding", { n: at.n, act: facts.act });
    if (error || !/^https?:/.test(url)) return null;
    return { ...(await this.formText(at.tab, url, sent, at.origin)), method };
  }

  /** Whether exactly this form was in the question. One that a website only passes on has been sent already. */
  async wasTold({ told }, r) {
    const sent = r.sent();
    return Boolean(told?.mark && sent) && told.mark === (await markOf(sent)) && (bare(told.url) === bare(r.url) || Boolean(r.isPassedOn));
  }

  /** Whether what this tab does now can be the user's doing: between two steps with the tab in front, or in a step of theirs. */
  async isTheirs(session, tab) {
    const byUser = session.doing?.byUser;
    return byUser ? byUser.tab === tab.id && ownerOf(byUser.site) === ownerOf(tab.site || "") : Boolean(session.task && !session.acting && (await this.tabs.isSeen(tab)));
  }
  /** The press of the user on what sends this, as `{isField, facts}`, or null. The presses of the agent do not count. */
  async pressedFor(tab, url) {
    const n = ++this.forms;
    return (await callAll(tab.id, "pressed", { url, n }, 1000).catch(() => [])).find((f) => f.result.counts)?.result || null;
  }

  // ---- what the user has agreed to ----

  /**
   * The forms that a payment or the like can go out with. `isOwn` are the one of its button and, if that is in none, all
   * of them. The others are asked about too, as what they are by themselves.
   */
  async formsOf(at, told) {
    const here = await call(at.tab.id, at.documentId, "formsHere", { n: at.n }, 2000).catch(() => ({}));
    const others = (await callAll(at.tab.id, "formsHere", {}, 2000).catch(() => [])).filter((p) => p.documentId !== at.documentId);
    const all = [...(here.forms || []), ...others.flatMap((p) => p.result.forms || [])].filter((f) => /^https?:/.test(f.url));
    const forms = await Promise.all(all.slice(0, 10).map(async (f) => ({ ...(await this.formText(at.tab, f.url, f.sent, at.origin)), isOwn: f.isOwn || here.isBare === true })));
    return [...(told ? [{ ...told, isOwn: true, isTold: true }] : []), ...forms];
  }
  /** What a message says and who gets it, so that it is known when an address takes it along (`takesAlong`). */
  remember(tab, { message: { to, text } }, sites) {
    this.tabs.says(tab, { text, to, sites });
  }
  /**
   * Whether this address, or a form with these `fields`, takes the words or a recipient of a message to another website than the one of its page, one
   * that the user said yes to, or one that the user named. That can come long after the step, and after the form itself.
   */
  takesAlong(session, tab, url, fields) {
    const site = siteOf(url);
    if (!site || session.doing?.opens === url || (session.mode === "auto" && this.settings().full)) return null;
    const one = this.tabs.taken(tab, url, fields);
    return one && !(session.task && siteSaidByUser(session.task.request, site)) ? one : null;
  }
  /** Remembers a yes for this tab and website, until the tab is closed or the user takes it back. */
  keep(tab, { decided, words, facts, forms }) {
    const marks = this.tabs.marksOf(tab.id);
    marks.agreed = [{ owner: ownerOf(tab.site || ""), at: Date.now(), decided, words, facts, forms }, ...marks.agreed].slice(0, 20);
    this.tabs.saveMarks(tab.id);
  }
  /**
   * The yes that a form of the page belongs to, by its address or the names of its fields, with `changes`. A page can
   * send it long after the step, and then it still is a payment, whatever it looks like. Null if there is none, or if
   * the last step has sent it. If a moment ago the user has agreed to just this with its button: SAME if it stood on the
   * card and has not gone out yet, else false.
   */
  async keptFor(session, tab, r, doing) {
    const owner = ownerOf(tab.site || "");
    const all = this.tabs.marksOf(tab.id).agreed.filter((k) => k.owner === owner);
    if (!all.length || (doing?.passed && (isGrave(doing.decided) || (doing.by === "user" && (await this.wasTold(doing, r)))))) return null;
    const sent = r.sent();
    // Another website only gets passed on what has just gone out.
    if (r.isPassedOn && sent && tab.lastSent && JSON.parse(tab.lastSent.what)[1] && JSON.stringify(JSON.parse(tab.lastSent.what)[1]) === JSON.stringify(sent)) return null;
    const namesOf = (url, fields) => new Set([...new URL(url).searchParams, ...(fields || [])].map(([name]) => name));
    const now = namesOf(r.url, sent);
    const has = (f, some) => [...namesOf(f.url, f.sent)][some ? "some" : "every"]((name) => now.has(name));
    const isThere = (f) => placeOf(f.url) === placeOf(r.url) && (!r.isGet || has(f, true));
    const isLike = (f) => namesOf(f.url, f.sent).size > 0 && has(f);
    for (const fits of [(f) => f.isOwn && isThere(f), (f) => f.isOwn && isLike(f), isThere, isLike]) {
      for (const k of all) {
        const told = k.forms.find(fits);
        if (!told) continue;
        const changes = this.changedSince({ told, words: k.words, decided: k.decided }, r);
        const isSame = changes && !changes.length && Date.now() - k.at < SAME_MS;
        const isTwice = isSame && told.isTold && k.isUsed;
        if (isSame && !isTwice) return told.isTold ? SAME : told.isOwn ? false : null;
        // A form beside the one of the button is judged by what it holds itself.
        return { ...k, ...(told.isOwn ? {} : { decided: "submit", facts: null }), told, by: "user", changes: changes || [], isTwice };
      }
    }
    return null;
  }

  // ---- where the agent has written ----

  /**
   * From here on a press of the user in this tab is no yes to a message or the like, since the words may be those of the
   * agent. It counts for the whole website, as a page can copy a text into another form, and for as long as the
   * tab is there, also in another conversation, unless the user takes the tab back.
   */
  mark(at, text = "") {
    const wrote = (this.tabs.marksOf(at.tab.id).wrote ||= { owners: new Set(), texts: [] });
    for (const o of [at.origin, at.page]) if (o) wrote.owners.add(ownerOf(o));
    // As `people`, since a website may pass what was typed between its own hosts.
    if (String(text).replace(/[^\p{L}\p{N}]/gu, "").length >= 6) at.tab.typed = [{ texts: [], people: [text], sites: [at.origin, at.page].filter(Boolean) }, ...at.tab.typed].slice(0, 50);
    if (flat(text).length >= LONG_TEXT) wrote.texts = [...wrote.texts, flat(text)].slice(-50);
    this.tabs.saveMarks(at.tab.id);
  }
  /** With full access the agent may send a message itself, so there the user may too. Payments and access are still asked. */
  isFree(session, kind) {
    return session.mode === "auto" && Boolean(this.settings().full) && whoDecides(kind, session.mode, true) !== "user";
  }
  /** Frames count like the page. */
  async isMarked(session, tab) {
    const { wrote } = this.tabs.marksOf(tab.id);
    if (!wrote) return false;
    const frames = await callAll(tab.id, "place", {}, 2000).catch(() => []);
    return !frames.length || frames.some((f) => f.result.origin && wrote.owners.has(ownerOf(f.result.origin)));
  }
  /** The field that goes out and holds a longer text of the agent. */
  copied(tab, sent) {
    const { texts = [] } = this.tabs.marksOf(tab.id).wrote || {};
    return (sent || []).map(([, v]) => v).find((v) => typeof v === "string" && texts.some((t) => flat(v).includes(t))) || "";
  }
  tellOwn(card, pressed) {
    const label = pressed?.isField ? "" : clean(pressed?.facts?.label || "");
    const text = `${label ? `You pressed ${quote(label, 40)}. ` : ""}Touchdown wrote in this page, so please check what goes out.`;
    Object.assign(card, { masked: `${text}\n${card.masked ?? card.detail}`.trim(), detail: `${text}\n${card.detail}`.trim(), key: `own ${++this.forms}` });
    if (card.parts) card.parts = [["Please check", text], ...card.parts];
  }

  /**
   * The same for what leaves as an address. Most of these only move on, so it takes a grave form of the page, a longer
   * text of the agent in the address, or a place that gives access. Answers whether it may go on.
   */
  async mayLeave(session, tab, r) {
    const { url } = r;
    if (tab.agreedTo === url) return (tab.agreedTo = null), true;
    if (url === tab.opening || !/^https?:/.test(url)) return true;
    const place = placeOf(url);
    const sent = [...new URL(url).searchParams];
    const taken = this.takesAlong(session, tab, url);
    if (taken) {
      await r.stop();
      if (!session.task) return !session.stopped && this.tooLate(session, tab.site || siteOf(url));
      if (r.frame) return tab.stopped.push(`The page wanted to take the message to ${siteName(siteOf(url))}, another website, in a part of the page. Touchdown stopped it. The user can do this step.`), false;
    }
    const { facts: by } = session.doing || {};
    const isLink = by?.role === "link" && by.href && bare(by.href) === bare(url);
    const found = sent.length && !isLink ? await this.keptFor(session, tab, { url, sent: () => [], isGet: true }, null) : null;
    const kept = found === SAME ? false : found;
    const isMarked = Boolean(this.tabs.marksOf(tab.id).wrote) && (await this.isTheirs(session, tab)) && (await this.isMarked(session, tab));
    if (!kept && !isMarked && !taken) return true;
    const form = sent.length ? (await callAll(tab.id, "written", { url: place, asAddress: true }, 2000).catch(() => [])).map((f) => f.result).find((p) => p.form && !p.form.error) : null;
    const copy = taken ? taken.texts[0] || taken.people.join(", ") : !isMarked || form?.form.search ? "" : this.copied(tab, [...sent, ["", readable(place)]]);
    let facts = kept?.facts || form?.form || { name: "", label: "the page", near: "", message: { to: [], subject: "", text: "", others: [] }, role: "", act: "key" };
    if (copy && !facts.message.text) facts = { ...facts, message: { ...facts.message, to: recipientsIn(sent), text: copy } };
    facts = withRecipients(facts, sent);
    let kind = isAccessPlace(url) ? "access" : form ? kindOfAct({ ...facts, submits: true }, [form.at, url]) : "step";
    if (!isGrave(kind) && kept) kind = kept.decided;
    if (!isGrave(kind) && !copy && !kept) return true;
    if (!isGrave(kind) && copy) kind = kindOfSending(facts, "");
    if (!kept && !taken && this.isFree(session, kind)) return true;
    facts = onlySent(facts, url, []);
    tab.held++;
    try {
      await r.stop();
      const at = { origin: tab.site || siteOf(url), url, tab };
      const told = await this.formText(tab, place, sent, at.origin);
      const card = this.tell(this.cardOf(at, facts, { verb: "Go on after", kind }), told, facts);
      if (kept?.changes.length) this.tellChange(card, kept.changes, told, kept);
      if (isMarked) this.tellOwn(card, null), (tab.asked = null);
      await this.gate.step(session, { ...card, ...(isMarked ? { own: true } : {}), person: true, before: () => this.beforeAsking(session, tab, r) });
      session.check();
      if (isLasting(kind)) this.keep(tab, { decided: kind, words: wordsOf(card), facts, forms: [{ ...told, isOwn: true, isTold: true }] });
      if (taken) taken.sites.push(siteOf(url));
      if (r.frame) throw Object.assign(new Refusal("failed", "A frame."), { toTell: "Touchdown stopped an address in a part of the page and cannot open it again there. The user can do this step." });
      if (!this.debug.has(tab.id)) return this.unsent(session, tab, url, { toTell: LOST_FORM });
      tab.agreedTo = url;
      await Promise.race([this.debug.send(tab.id, "Page.navigate", { url, ...(tab.site ? { referrer: `${tab.site}/` } : {}) }).catch(() => {}), pause(3000)]);
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      if (!session.task) return !session.stopped && this.tooLate(session, siteOf(url), true);
      tab.stopped.push(e.toTell || "The user said no to what the page wanted to send.");
    } finally {
      if (tab.asking === r) tab.asking = null;
      tab.held--;
    }
    return false;
  }

  /**
   * What a form holds, as it is on its way: `text` is "name: value; name: value", of secrets only that they are there.
   * `shown` does the same for some of its fields, and `mark` is for comparing.
   */
  async formText(tab, url, sent, from) {
    // What stands in the address counts like a field.
    const query = [...new URL(url).searchParams];
    const pages = await callAll(tab.id, "hides", { sent: [...query, ...(sent || [])] }, 2000).catch(() => []);
    const closed = new Set(pages.flatMap((p) => p.result.closed || []));
    const shown = (all, before) => all.map(([name, v], i) => [name, closed.has(before + i) ? "closed field" : (v.file ?? globalThis.touchdownClean.noted(v))]);
    const isKnown = pages.length > 0;
    const fields = isKnown && sent ? shown(sent, query.length) : null;
    const asText = (some, isForUser = false) => formAsText({ url, from, query: isKnown ? shown(query, 0) : null, fields: some, isForUser }, (all) => globalThis.touchdownClean.lines(all));
    const pick = (some) => fields && fields.filter((_, i) => some.includes(sent[i]));
    return { closed: new Set([...query, ...(sent || [])].filter((_, i) => closed.has(i)).map(([name]) => name)), text: asText(fields), shown: (some) => asText(pick(some)), forUser: (some = sent) => asText(pick(some), true), url, sent: sent || [], mark: sent ? await markOf(sent) : "" };
  }

  /** A page may send the same form twice after one act, as after a double click. The second time is a new question. */
  isSecond(session, tab, r) {
    const last = tab.lastSent;
    if (!last || last.task !== (session.task || last.task) || Date.now() - last.at > SAME_MS || (session.doing && session.doing !== last.doing)) return false;
    return last.what === JSON.stringify([r.url, r.sent()]);
  }
  goesOut(session, tab, r) {
    // A yes is good for one sending, whatever goes out in between (`keptFor`).
    const isThis = (f) => f.isTold && placeOf(f.url) === placeOf(r.url);
    const used = this.tabs.marksOf(tab.id).agreed.filter((k) => !k.isUsed && k.forms.some(isThis));
    for (const k of used) k.isUsed = true; // Also in a tab that took it along, which has the same object.
    if (used.length) this.tabs.saveMarks(tab.id);
    tab.lastSent = { task: session.task, doing: session.doing, at: Date.now(), what: JSON.stringify([r.url, r.sent()]) };
    return true;
  }

  /** After a yes: a request that still waits is let go, and one that was stopped is sent again. */
  async goesOn(session, tab, r, asked) {
    if (!r.stopped) return this.goesOut(session, tab, r);
    if (r.isPassedOn) this.passedOn(session, r);
    return this.repeat(session, tab, r, asked);
  }
  /** A form that was allowed and did not go out. The model hears of it, and the user too. Always false. */
  unsent(session, tab, url, e = {}) {
    tab.stopped.push(e.toTell || "Touchdown stopped this form and did not send it. Tell the user that it was not sent.");
    if (!e.isTold) session.add({ kind: "notice", text: `Touchdown did not send the form to ${siteName(siteOf(url))}. Please look at the page before you send it yourself.` });
    return false;
  }

  /**
   * Sends the form that was stopped before the question. It never reached the website. Only the same content goes
   * through (`mayLoad`), once and soon, anything else is a new question. Always false, since the old request is gone.
   */
  async repeat(session, tab, r, asked = {}) {
    if (tab.asking === r) tab.asking = null;
    session.check();
    // The debugger was taken away meanwhile, and with it every way to see that exactly this form goes out.
    if (!this.debug.has(tab.id)) return this.unsent(session, tab, r.url, { toTell: LOST_FORM });
    const sent = r.sent();
    const pages = sent ? (await callAll(tab.id, "again", { url: r.url, sent }, 2000).catch(() => [])).filter((p) => p.result.fits) : [];
    pages.sort((a, b) => b.result.fits - a.result.fits);
    session.check();
    if (pages.length) {
      let came;
      const arrived = new Promise((done) => (came = done));
      const again = (tab.again = { ...asked, r, what: JSON.stringify([r.url, r.frameId, sent]), task: session.task, came });
      // A page that hangs runs this call only later, when the user may have pressed the button. Then it is over.
      await call(tab.id, pages[0].documentId, "again", { url: r.url, sent, go: true, here: r.here, until: Date.now() + AGAIN_MS }, AGAIN_MS).catch(() => {});
      const did = await Promise.race([arrived.then(() => true), pause(AGAIN_MS + 1000)]);
      if (tab.again === again) tab.again = null;
      if (did) return false;
    }
    const before = session.doing;
    session.doing = { passed: true, byUser: { tab: tab.id, site: tab.site || "", agreed: JSON.stringify([r.url, sent]) } };
    const origin = tab.site || siteOf(r.url);
    const told = "Touchdown could not send this form.";
    await this.gate.ask(session, { kind: "hand_over", origin, key: `hand_over ${origin} ${r.url}`, title: "Touchdown did not send the form. Please press the button yourself", detail: "Touchdown stopped it before your answer and cannot send it again from this page. The page was not loaded again.", where: "browser", show: tab.name, buttons: [["yes", "I’m done"], ["no", "Skip this"]] })
      .catch((e) => Promise.reject(Object.assign(e, { isTold: true, toTell: `${told} The user did not send it either.` })))
      .finally(() => (session.doing = before && { ...before, passed: false }));
    tab.stopped.push(`${told} The user was asked to do it and says it is done.`);
    return false;
  }

  /** What a page sends after the end is stopped, and the user hears of it. */
  tooLate(session, site, wasAsked = false) {
    const text = wasAsked ? `The task ended before you answered. Touchdown did not send the form to ${siteName(site)}.` : `${siteName(site)} tried to send a form after the task ended. Touchdown stopped it.`;
    if (session && !session.task && session.items.at(-1)?.text !== text) session.add({ kind: "notice", text });
    return false;
  }

  /**
   * Before the model may say that it is done: what the last act set off shows within a moment, and an open question
   * is answered first. Returns what the model has to hear.
   */
  async quiet(session) {
    const tabs = [...session.tabs.values()];
    const end = session.actedAt + QUIET_MS;
    while (Date.now() < end || tabs.some((t) => t.held)) await session.race(pause(60));
    return tabs.flatMap((t) => t.stopped.splice(0)).join(" ").slice(0, 1000);
  }

  /**
   * A form for a new tab cannot be held there from its first moment, so Chrome has stopped it. It goes the way of
   * every other form instead, and after a yes into the tab of its page, which is watched. Whether it was a form.
   */
  async sendHere(session, tab, url) {
    const { facts } = session.doing || {};
    if (facts?.role === "link" && facts.href && bare(facts.href) === bare(url)) return false;
    const pages = await callAll(tab.id, "posts", { url }).catch(() => []);
    // The names of elements only count in the document of the act.
    const { at } = session.doing || {};
    const own = at && pages.find((f) => f.documentId === at.documentId);
    if (own) own.result = await call(tab.id, own.documentId, "posts", { url, n: at.n, act: facts.act });
    const found = pages.flatMap((f) => (f.result.forms || []).map((sent) => ({ sent, isMain: !f.frameId })));
    if (!found.length) return false;
    const frameId = this.debug.mainOf(tab.id);
    if (found.length > 1 || !found[0].isMain || !frameId) {
      tab.stopped.push(`The page wanted to send a form to ${siteName(siteOf(url))} in a new tab. Touchdown stopped it, because it cannot watch it there. The user can do this step.`);
      return true;
    }
    const { sent } = found[0];
    const r = { url, method: "POST", frame: false, frameId, apart: false, isPassedOn: false, stopped: true, here: true, response: null, sent: () => sent, stop: async () => {} };
    if (await this.maySend(session, tab, r, false)) {
      await this.repeat(session, tab, r).catch((e) => {
        if (!(e instanceof Refusal) || e.code === "stopped") throw e;
        this.unsent(session, tab, url, e);
      });
    }
    await this.settle(session, tab).catch((e) => {
      if (e.code !== "gone") throw e;
    });
    return true;
  }

  /** Whether the yes to this act was one to this payment or this message. */
  wasDecided({ decided, facts }, kind, now) {
    if (!/^(message|post)$/.test(kind)) return decided === kind;
    if (!/^(message|post)$/.test(decided)) return false;
    return facts.message.text === now.message.text && now.message.to.every((t) => facts.message.to.includes(t));
  }

  /** The user does something in the page and then says so. */
  async handOver(session, at, title, detail) {
    if (session.mode === "plan") throw new Refusal("mode", "Plan mode only reads. The user can change the mode.");
    // What is sent from here on, the user sends, if they have just pressed something in this tab.
    session.doing = { passed: true, byUser: { tab: at.tab.id, site: at.tab.site || at.origin } };
    // Pages that come meanwhile have to hear of the first press too.
    const listen = setInterval(() => callAll(at.tab.id, "pressed", {}, 1000).catch(() => {}), 300);
    try {
      await callAll(at.tab.id, "pressed", {}, 1000).catch(() => {});
      await this.gate.ask(session, { kind: "hand_over", origin: at.origin, key: `hand_over ${at.origin} ${title}`, title, detail, where: "browser", show: at.tab.name, buttons: [["yes", "I’m done"], ["no", "Skip this"]] });
      await this.settle(session, at.tab);
    } finally {
      clearInterval(listen);
      session.doing = null;
    }
    return this.answer(session, at, "The user did this step.");
  }

  async click(session, { ref, double }, act, isSaved = false) {
    const at = await this.target(session, ref);
    const facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n }));
    if (facts.frame && !facts.botCheck) return this.read(session, { ref });
    const done = await this.judge(session, at, facts, act, { isSaved });
    if (done) return done;
    this.says(session, "click", facts.label);
    // Nobody would see where the page behind this link comes from. So it is opened in a tab of its own that is watched from
    // the start, once, and what stands in the old page stays there.
    if (!at.attached && isRealLink(facts) && bare(facts.href) !== bare(at.url)) {
      this.reach(session, at);
      const tab = await this.openQuietly(session, at.tab, facts.href);
      return this.after(session, at, "Clicked.", { opened: [{ tab, url: facts.href }], label: facts.label });
    }
    await callAll(at.tab.id, "remember");
    const { opened } = await this.tabs.withNewTabsHeld(session, () => this.press(session, at, { double }));
    return this.after(session, at, "Clicked.", { opened, label: facts.label });
  }

  async hover(session, { ref }, act) {
    const at = await this.target(session, ref);
    const facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n, act: "hover" }));
    // Pages can act on the pointer alone. Where that changes nothing, looking is free in every mode.
    at.places = await this.placesOf(at);
    if (session.mode === "auto" || this.kindOf(at, facts) !== "step") await this.weigh(session, at, facts, act, { verb: "Point at" });
    else session.allowed = true;
    this.says(session, "hover", facts.label);
    await callAll(at.tab.id, "remember");
    if (at.attached) {
      this.reach(session, at);
      await this.pointAt(session, at);
      await call(at.tab.id, at.documentId, "unguard").catch(() => {});
    }
    return this.after(session, at, "The pointer is on it.", { label: facts.label });
  }

  /**
   * Typing and ticking need no new tab. One that the page wants to open then could take along what was typed before
   * anybody has looked, so it is named and not opened.
   */
  async alone(session, tab, act) {
    const { result, opened } = await this.tabs.withNewTabsHeld(session, act);
    for (const { tab: fresh, url } of opened) {
      if (fresh) await this.tabs.release(session, fresh, true), await chrome.tabs.remove(fresh.id).catch(() => {});
      if (fresh) session.current = tab.name;
      tab.stopped.push(notOpened(url));
    }
    return result;
  }

  /** Writes into one field. The user or the rules have already agreed. */
  async write(session, at, text, clear) {
    this.reach(session, at);
    this.mark(at, text);
    const n = at.n;
    const start = await call(at.tab.id, at.documentId, "facts", { n });
    fail(start);
    if (start.role === "closed") fail({ error: "closed" });
    if (!at.attached || !start.writes) {
      const r = fail(await call(at.tab.id, at.documentId, "put", { n, text, clear: true && clear }));
      return { value: r.value, same: r.value.includes(text) };
    }
    if (!start.several) text = text.replace(/\s*\n\s*/g, " ");
    // Many editors wake up only by a real click.
    await this.press(session, { ...at, writes: true });
    session.check();
    const ready = await call(at.tab.id, at.documentId, "focusField", { n, clear });
    fail(ready);
    fail(await call(at.tab.id, at.documentId, "guard", { n }));
    const before = await call(at.tab.id, at.documentId, "valueNow", { n });
    try {
      if (!text) {
        if (clear && !ready.empty) await this.strike(at.tab.id, this.keyOf("Backspace"));
      } else if (ready.rich) {
        // In editors and chats a bare Enter may send, so new lines are made with Shift.
        for (const [i, line] of text.split("\n").entries()) {
          session.check();
          if (i) await this.strike(at.tab.id, { ...this.keyOf("Enter"), modifiers: 8 });
          if (line) await this.debug.send(at.tab.id, "Input.insertText", { text: line });
        }
      } else await this.debug.send(at.tab.id, "Input.insertText", { text });
      await pause(30);
    } finally {
      // Typing too lets the page open windows for some seconds.
      await call(at.tab.id, null, "useUp").catch(() => {});
      const h = await call(at.tab.id, at.documentId, "unguard").catch(() => null);
      if (h?.wrong) throw STALE;
      if (h?.elsewhere) throw new Refusal("failed", "The page moved the text into another field than the one that was meant. Nothing more was typed. Read the page before you go on.");
    }
    const flat = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
    let now = await call(at.tab.id, at.documentId, "valueNow", { n });
    if (now.closed) fail({ error: "closed" });
    if (now.gone) return { value: "", same: false };
    if (text && now.value === before.value && !flat(now.value).includes(flat(text))) {
      // The page took no keys. Put it there directly.
      now = fail(await call(at.tab.id, at.documentId, "put", { n, text, clear }));
    }
    return { value: now.value, same: clear ? flat(now.value) === flat(text) : flat(now.value).includes(flat(text)) };
  }

  async mayWrite(session, at, facts, text, act, title) {
    if (facts.role === "closed") fail({ error: "closed" });
    await this.gate.carry(session, { origin: at.origin, text, act, what: `It wants to type into ${quote(clean(facts.label), 60)}` });
    if (title) await this.gate.step(session, { kind: "step", origin: at.origin, act, label: clean(facts.label).slice(0, 60), about: "Types", title, detail: text.length > 5000 ? cut(text, 5000) : text, text });
  }

  async type(session, step, act) {
    const text = String(step.text ?? "");
    const at = await this.target(session, step.ref);
    const facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n }));
    await this.mayWrite(session, at, facts, text, act, `Type into ${quote(clean(facts.label), 60)}?`);
    if (session.mode === "plan") await this.gate.step(session, { kind: "step" });
    this.says(session, "type", facts.label);
    await callAll(at.tab.id, "remember");
    const { value, same } = await this.alone(session, at.tab, () => this.write(session, at, text, step.clear === true));
    const said = same || !text ? "Typed." : "Typed, but the field shows something else now.";
    if (step.enter) return this.enter(session, at, act, { said, wrote: text.length, label: facts.label });
    const out = await this.after(session, at, said, { label: facts.label, wrote: text.length, typed: true });
    if (!same && text) (out.page ||= []).push({ origin: at.origin, text: clean(value).slice(0, 1000) });
    return out;
  }

  /** Enter in a field: it may send a form or a message. */
  async enter(session, at, act, { said = "Pressed.", key = "Enter", ...more } = {}) {
    // On a button or link, Enter is a click. With the key for commands it sends, wherever the caret is.
    const k = this.keyOf(key);
    const ctrl = Boolean(k.modifiers & 6);
    let facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n, act: "enter", ctrl }));
    if (!ctrl && at.n && /^(button|link)$/.test(facts.role)) facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n }));
    const done = await this.judge(session, at, facts, act, { verb: "Press Enter in" });
    if (done) return done;
    const { opened } = await this.tabs.withNewTabsHeld(session, async () => {
      this.reach(session, at);
      if (!at.attached) return fail(await call(at.tab.id, at.documentId, "press", { n: at.n, key: "Enter", agreed: at.agreed }));
      fail(await call(at.tab.id, at.documentId, "guard", { n: at.n, agreed: at.agreed, anywhere: !at.n, quiet: true }));
      const now = await call(at.tab.id, at.documentId, "focusNow");
      if (at.n && now.n !== at.n && !now.writes) fail(await call(at.tab.id, at.documentId, "focusField", { n: at.n }));
      await Promise.race([this.strike(at.tab.id, k).catch(() => {}), pause(3000), this.untilDialog(at.tab)]);
      if (at.tab.dialogOpen) return;
      const h = await call(at.tab.id, at.documentId, "unguard").catch(unsure);
      if (h?.wrong) throw STALE;
      if (h && !h.error && !h.heard) this.reach(session, at);
    });
    return this.after(session, at, said === "Pressed." ? said : `${said} Pressed Enter.`, { opened, ...more });
  }

  async key(session, { keys }, act) {
    const at = await this.here(session);
    const k = this.keyOf(keys);
    // Which frame and element have the keys?
    let focus = { none: true };
    let doc = null;
    for (const f of await callAll(at.tab.id, "focusNow")) {
      const place = await call(at.tab.id, f.documentId, "place");
      if (!(await this.gate.mayRead(session, at.tab, place.origin))) continue;
      if (f.frameId === 0) {
        focus = f.result;
        doc = { ...at, documentId: f.documentId, page: at.origin };
        if (!focus.frame) break;
      } else if (!f.result.none && !f.result.frame) {
        focus = f.result;
        doc = { ...at, documentId: f.documentId, origin: place.origin, page: at.origin };
      }
    }
    if (!doc || focus.frame) throw new Refusal("refused", "The keys would go into a frame that is closed to Touchdown.");
    if (focus.closed) fail({ error: "closed" });
    const target = { ...doc, n: focus.n };
    const activates = k.key === "Enter" || (k.key === " " && !focus.writes);
    if (activates && (focus.n || k.key === "Enter")) {
      if (k.key === "Enter") return this.enter(session, target, act, { key: keys });
      const facts = fail(await call(at.tab.id, target.documentId, "facts", { n: focus.n }));
      const done = await this.judge(session, target, facts, act, { verb: "Press" });
      if (done) return done;
    } else {
      // Outside of fields, keys are commands of the page, and these ones delete.
      const deletes = !focus.writes && /^(Delete|Backspace|#)$/.test(k.key);
      const quiet = /^(Escape|Tab|Arrow\w+|Home|End|Page\w+)$/.test(k.key);
      if (quiet && focus.n && !focus.writes && session.mode === "auto") {
        // An arrow chooses in lists, tabs and round buttons.
        const facts = await call(at.tab.id, target.documentId, "facts", { n: focus.n, act: "key" });
        if (facts.error) throw STALE;
        target.places = await this.placesOf(target);
        // A key for moving on a button presses nothing yet, so a payment there is no question for the user. The check looks.
        await this.weigh(session, target, facts, act, { verb: "Press a key in", kind: this.kindOf(target, facts) === "step" ? "step" : "submit" });
      } else if (!quiet || session.mode === "plan") {
        const facts = await call(at.tab.id, target.documentId, "facts", { n: focus.n, act: "key" });
        if (facts.error) throw STALE;
        // In a field a key writes. Elsewhere the page decides what it does.
        const kind = deletes ? "delete" : focus.writes || session.mode !== "auto" ? "step" : "submit";
        const name = String(keys).slice(0, 30);
        await this.weigh(session, target, { ...facts, name: focus.writes ? facts.name : "", label: name }, act, { verb: "Press", kind });
      } else session.allowed = true; // Moving around in a page is reading.
    }
    await callAll(at.tab.id, "remember");
    this.reach(session, at);
    if (focus.writes) this.mark(doc);
    if (!at.attached) fail(await call(at.tab.id, doc.documentId, "press", { n: focus.n, key: k.key, agreed: target.agreed }));
    else {
      const { opened } = await this.tabs.withNewTabsHeld(session, async () => {
        // The page may have moved the keys to another button since that one was judged.
        fail(await call(at.tab.id, doc.documentId, "guard", { n: focus.n, agreed: target.agreed, quiet: true }));
        const now = await call(at.tab.id, doc.documentId, "focusNow");
        if (now.n !== focus.n) {
          await call(at.tab.id, doc.documentId, "unguard").catch(() => {});
          throw STALE;
        }
        await Promise.race([this.strike(at.tab.id, k).catch(() => {}), pause(3000), this.untilDialog(at.tab)]);
      });
      const h = at.tab.dialogOpen ? null : await call(at.tab.id, doc.documentId, "unguard").catch(unsure);
      if (h?.wrong && !h.heard) throw STALE;
      if (h && !h.error && !h.heard) this.reach(session, at);
      return this.after(session, doc, "Pressed.", { opened });
    }
    return this.after(session, doc, "Pressed.");
  }

  async choose(session, { ref, values }, act) {
    if (!Array.isArray(values) || !values.length) throw new Refusal("failed", "Say which choice.");
    const at = await this.target(session, ref);
    const facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n, act: "choose" }));
    await this.mayWrite(session, at, facts, values.join(", "), act);
    // A list can act as soon as something is chosen, so the choice counts like a button of that name.
    await this.weigh(session, at, { ...facts, label: `${facts.label}: ${values.join(", ")}`, value: values.join(", ") }, act, { verb: "Choose" });
    this.says(session, "choose", facts.label);
    await callAll(at.tab.id, "remember");
    await this.goNear(session, at);
    this.reach(session, at);
    this.mark(at, values.join(", "));
    fail(await call(at.tab.id, at.documentId, "choose", { n: at.n, values: values.map(String), agreed: at.agreed }));
    return this.after(session, at, "Chosen.", { label: facts.label });
  }

  async fill(session, { fields }, act) {
    if (!Array.isArray(fields) || !fields.length) throw new Refusal("failed", "Say which fields.");
    const all = [];
    for (const f of fields) {
      const at = await this.target(session, f.ref);
      const facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n }));
      if (facts.role === "closed") throw new Refusal("refused", `${PROBLEMS.closed[1]} (${f.ref}) Nothing was filled in.`);
      all.push({ at, facts, value: String(f.value ?? "") });
    }
    const [{ at }] = all;
    for (const origin of new Set(all.map((f) => f.at.origin))) {
      await this.gate.carry(session, { origin, text: all.filter((f) => f.at.origin === origin).map((f) => f.value).join("\n"), act, what: "It wants to fill in" });
    }
    await this.gate.step(session, { kind: "step", origin: at.origin, act, label: "", about: "Fills in fields", title: `Fill in ${all.length} field${all.length === 1 ? "" : "s"}?`, detail: all.map((f) => `${clean(f.facts.label)}: ${f.value}`).join("\n"), text: all.map((f) => f.value).join("\n") });
    await callAll(at.tab.id, "remember");
    let wrote = 0;
    const odd = [];
    /** Writes one field after the other. Nothing is asked in there, since others wait for their turn. */
    const write = async (fields) => {
      for (const f of fields) {
        session.check();
        this.reach(session, f.at);
        this.mark(f.at, f.value);
        this.says(session, "fill", f.facts.label);
        const r = await this.write(session, f.at, f.value, true);
        if (!r.same && f.value) odd.push(clean(f.facts.label).slice(0, 60));
        wrote += f.value.length;
      }
    };
    const isText = (f) => !/^(list|checkbox|switch|radio button)$/.test(f.facts.role);
    while (all.length) {
      // New tabs are held once for many fields that follow each other, which saves time. Then others have their turn.
      const end = all.findIndex((f) => !isText(f));
      const texts = all.splice(0, Math.min(end < 0 ? all.length : end, MAX_HELD));
      if (texts.length) {
        await this.alone(session, at.tab, () => write(texts));
        continue;
      }
      const f = all.shift();
      this.reach(session, f.at);
      this.mark(f.at, f.value);
      // Boxes and lists can act at once, so they count like a click on them.
      const acts = f.facts.role === "list" ? "choose" : "click";
      const facts = fail(await call(f.at.tab.id, f.at.documentId, "facts", { n: f.at.n, act: acts }));
      f.at.places = await this.placesOf(f.at);
      if (session.mode === "auto" || isGrave(this.kindOf(f.at, facts))) {
        await this.weigh(session, f.at, acts === "choose" ? { ...facts, label: `${facts.label}: ${f.value}`, value: f.value } : facts, act, { verb: acts === "choose" ? "Choose" : "Click" });
      }
      this.says(session, "fill", f.facts.label);
      if (f.facts.role === "list") await this.goNear(session, f.at);
      if (f.facts.role === "list") fail(await call(f.at.tab.id, f.at.documentId, "choose", { n: f.at.n, values: [f.value], agreed: f.at.agreed }));
      else {
        const want = /^(on|yes|true|1|checked|x)$/i.test(f.value);
        const facts = await call(f.at.tab.id, f.at.documentId, "facts", { n: f.at.n });
        if (!facts.error && facts.on !== want) await this.alone(session, f.at.tab, () => this.press(session, f.at));
      }
      wrote += f.value.length;
    }
    return this.after(session, at, `Filled ${fields.length} field${fields.length === 1 ? "" : "s"}.${odd.length ? ` ${odd.length} of them show something else than was typed.` : ""}`, { wrote, typed: true });
  }

  // ---- pictures, console, requests ----

  async picture(session, { ref, whole }) {
    const at = ref ? await this.target(session, ref) : await this.here(session);
    if (!at.attached) throw new Refusal("failed", "No picture can be taken of this tab, because Chrome does not let Touchdown watch it. Reading it works.");
    let box = null;
    if (ref) box = fail(await call(at.tab.id, at.documentId, "boxOf", { n: at.n }));
    for (let tries = 0; tries < 3; tries++) {
      session.check();
      const places = (await callAll(at.tab.id, "place")).filter((f) => f.result.origin);
      const open = [];
      for (const f of places) if (await this.gate.mayRead(session, at.tab, f.result.origin)) open.push(f);
      const sites = open.map((f) => f.result.origin);
      let size = null;
      let data = "";
      let ok = true;
      try {
        for (const f of open) {
          const r = await call(at.tab.id, f.documentId, "cover", { open: sites });
          if (r.error) ok = false;
          if (f.frameId === 0) size = r;
        }
        if (!size || !ok) continue;
        const corner = ref ? (await this.corners(at.tab.id, at.documentId))[0] || { x: 0, y: 0 } : null;
        const clip = box ? { x: Math.max(0, corner.x + box.x), y: Math.max(0, corner.y + box.y), width: Math.max(1, box.width), height: Math.max(1, Math.min(box.height, 3000)) } : whole ? { x: 0, y: 0, width: size.width, height: Math.min(size.full, 5000) } : { x: 0, y: 0, width: size.width, height: size.height };
        if (!whole) (clip.x += size.left), (clip.y += size.top);
        const scale = Math.min(1, 1280 / clip.width) / size.scale;
        ({ data } = await this.debug.send(at.tab.id, "Page.captureScreenshot", { format: "jpeg", quality: 70, captureBeyondViewport: Boolean(whole), clip: { ...clip, scale } }));
      } finally {
        for (const f of open) {
          const r = await call(at.tab.id, f.documentId, "uncover").catch(() => ({ ok: false }));
          if (!r.ok) ok = false;
        }
      }
      if (!ok || !data) continue;
      for (const o of sites) session.task.read.add(o);
      return this.answer(session, at, whole ? "A picture of the page." : ref ? "A picture of this element." : "A picture of the visible part.", { picture: { type: "image/jpeg", data } });
    }
    throw new Refusal("failed", "The page keeps changing, so no picture could be taken without showing closed fields.");
  }

  async console(session) {
    const at = await this.here(session);
    const all = await this.debug.console(at.tab.id);
    const lines = all.map(([level, text, url, line]) => `${level} ${url ? `${shortFile(url)}${line !== undefined ? ":" + (line + 1) : ""} ` : ""}${String(text).replace(/\s+/g, " ").slice(0, 500)}`);
    session.task.read.add(at.origin);
    const text = clean(lines.join("\n")).slice(-MAX_READ);
    return this.answer(session, at, `${all.length || "No"} message${all.length === 1 ? "" : "s"}.`, { page: text ? [{ origin: at.origin, text }] : [] });
  }

  async network(session) {
    const at = await this.here(session);
    const all = this.debug.requests(at.tab.id).filter((r) => /^https?:/.test(r.url));
    const lines = all.map((r) => {
      const u = new URL(r.url);
      const url = isKeyLink(r.url) ? u.origin : (u.origin + u.pathname).slice(0, 200);
      return `${r.method} ${url} ${r.failed ? "failed: " + r.failed : r.status || "waiting"} ${r.type}${r.end ? ` ${Math.round((r.end - r.start) * 1000)} ms` : ""}`;
    });
    session.task.read.add(at.origin);
    const text = clean(lines.join("\n")).slice(-MAX_READ);
    return this.answer(session, at, `${all.length || "No"} request${all.length === 1 ? "" : "s"}.`, { page: text ? [{ origin: at.origin, text }] : [] });
  }

  // ---- files ----

  async upload(session, { ref, files }, act) {
    if (!Array.isArray(files) || !files.length) throw new Refusal("failed", "No file was given.");
    const all = files.map((f) => ({ name: safeFileName(f.name), type: String(f.type || ""), data: String(f.data || "") }));
    const at = await this.target(session, ref);
    if (!at.attached) throw new Refusal("failed", UNSEEN);
    const facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n }));
    const size = (n) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1000))} KB`);
    await this.gate.step(session, {
      kind: "upload", origin: at.origin, act, label: all.map((f) => f.name).join(", ").slice(0, 60), about: "Gives files from this computer to the website",
      title: all.length === 1 ? "Upload this file?" : `Upload ${all.length} files?`, detail: all.map((f) => `${f.name} (${size(f.data.length * 0.75)})`).join("\n"), buttons: [["yes", "Upload"], ["no", "Don’t upload"]],
    });
    this.reach(session, at);
    this.mark(at);
    await callAll(at.tab.id, "remember");
    const r = fail(await call(at.tab.id, at.documentId, "attach", { n: at.n, files: all }));
    return this.after(session, at, r.dropped ? `Dropped ${all.length} file${all.length === 1 ? "" : "s"} there. Check that the page took ${all.length === 1 ? "it" : "them"}.` : `Added ${all.length} file${all.length === 1 ? "" : "s"}.`, { label: facts.label });
  }

  async download(session, { ref }, act) {
    const at = await this.target(session, ref);
    const facts = fail(await call(at.tab.id, at.documentId, "facts", { n: at.n }));
    if (facts.role === "closed" || facts.signIn || (facts.address && isKeyLink(facts.address))) throw new Refusal("refused", "This is left to the user.");
    if (facts.botCheck) return this.judge(session, at, facts, act);
    if (!at.attached) throw new Refusal("failed", UNSEEN);
    at.places = await this.placesOf(at);
    const kind = this.kindOf(at, facts);
    if (!/^(step|submit)$/.test(kind)) {
      // A button that pays, sends, deletes or gives access is pressed as such or not at all, with the question for that.
      if (!isRealLink(facts)) {
        const r = await this.click(session, { ref }, act, true);
        return { ...r, text: `This button does more than save a file, so it was only clicked. ${r.text.replace(STOPPED_FILE, "A file came and was stopped. The user can save it.")}` };
      }
      await this.weigh(session, at, facts, act, { verb: "Save" });
    } else if (kind === "submit" && session.mode === "auto" && this.settings().full) await this.weigh(session, at, facts, act, { verb: "Save with" });
    if (/^https?:/.test(facts.address)) await this.gate.site(session, facts.address);
    const name = facts.address ? safeFileName(decodeURIComponent(new URL(facts.address, "https://x.invalid").pathname.split("/").pop() || "")) : "";
    if (runsSomething(name)) throw new Refusal("refused", "This file can run programs. It is left to the user.");
    const missing = !(await chrome.permissions.contains({ permissions: ["downloads"] }));
    const told = facts.submits ? await this.holding(at, facts) : null;
    session.doing = session.judged = { at, facts, act, passed: false, decided: "", told };
    // The same words as on the card of a click: what the button says and shows, its website, and its form.
    const card = this.tell(this.cardOf(at, facts, { verb: "Save with", kind: "submit", shown: " " }), told, facts);
    const by = await this.gate.step(session, {
      ...card, kind: "download", act, about: "Saves a file", title: "Save this file?", as: (k) => ({ ...this.tell(this.cardOf(at, facts, { verb: "Save with", kind: k }), told, facts), act }),
      detail: `Button or link: ${card.title.replace(/^Save with |\?$/g, "")}${card.detail.trimEnd()}\nInto the folder Touchdown in your downloads.${missing ? " Chrome will ask you to allow downloads, only this first time." : ""}`,
      buttons: [["yes", "Save"], ["no", "Don’t save"]], ...(missing ? { person: true, where: "browser", need: { permissions: ["downloads"] } } : {}),
    });
    if (!(await chrome.permissions.contains({ permissions: ["downloads"] }))) throw new Refusal("denied", "Chrome did not get the user's permission for downloads.");
    Object.assign(session.doing, { passed: true, by, decided: "submit" });
    await this.agree(session, at, facts, "sends");
    const wanted = this.files.expect(session, at, facts.download ? facts.address : "");
    session.saving = true;
    let opened = [];
    let stays = null;
    try {
      const had = at.tab.stopped.length;
      ({ opened } = await this.tabs.withNewTabsHeld(session, async () => {
        // A file that came through the debugger would never be finished, so what comes back is let in until the file
        // has begun. What the page sends is held and judged as always, and the name is checked when Chrome chooses it.
        if (at.attached && !(await this.debug.letFilesIn(at.tab.id))) throw new Refusal("failed", "The page is waiting for an answer about something else. Try again after that.");
        // For a link that saves, the key that keeps new tabs in the background would open one.
        const r = await this.press(session, at, { plain: facts.download, saves: true });
        // A script can open its new tab a moment later. It is held back like one that opens at once.
        const isQuiet = () => wanted.id === null && !wanted.isOver && !session.popups.length && !session.windowsOpened.length && !session.strangers.length && !at.tab.held;
        for (const end = Date.now() + LATER_MS; !isRealLink(facts) && isQuiet() && Date.now() < end; ) await pause(25);
        // From here on Chrome only tells of a new tab, and it is opened below like one that came at once. So a slow file
        // holds nobody's new tabs, and nothing opens that nobody looks at. This is done while new tabs are still held.
        await call(at.tab.id, null, "useUp").catch(() => {});
        return facts.download ? {} : r;
      }));
      let fresh = await this.openForFile(session, at, wanted, opened);
      let end = "";
      while ((end = await this.fileOrPage(session, at, wanted, fresh)) === "late") {
        const late = session.windowsOpened.splice(0).map((url) => ({ tab: null, url }));
        opened.push(...late);
        fresh = await this.openForFile(session, at, wanted, late);
      }
      await this.debug.holdAgain(at.tab.id);
      if (end === "page") {
        stays = fresh.tab;
        session.saving = false;
        wanted.end();
        await this.debug.holdAgain(stays.id);
        return await this.after(session, at, "This opened a page and no file. Nothing was saved.", { opened: [fresh], label: facts.label });
      }
      const why = [...at.tab.stopped.splice(had), ...(fresh?.tab?.stopped.splice(0) || [])].join(" ");
      const got = wanted.id === null && !wanted.isOver ? { error: "none" } : await Promise.race([wanted.done, pause(60_000).then(() => ({ error: "slow" }))]);
      if (got.error === "none" && (why || end)) throw new Refusal("failed", why || end);
      if (got.error === "none") throw new Refusal("timeout", "No download started. Chrome may be asking the user whether this website may save several files.");
      if (got.error === "runs") throw new Refusal("refused", "This file can run programs. It is left to the user.");
      if (got.error === "danger") throw new Refusal("refused", "Chrome thinks that this file is dangerous. It is left to the user.");
      if (got.error === "slow") {
        // Only the user can press it, so they hear of it too.
        session.add({ kind: "notice", text: `The file from ${siteName(at.origin)} has not arrived after a minute. Chrome may be waiting for you to press Keep, in its list of downloads.` });
        throw new Refusal("timeout", "The file has not arrived after a minute. Chrome may be waiting for the user to press Keep.");
      }
      if (got.error) throw new Refusal("failed", "The download did not work.");
      return this.answer(session, at, "Saved.", { file: got.file, label: clean(facts.label).slice(0, 60) });
    } finally {
      session.saving = false;
      wanted.end();
      if (wanted.id === null && this.debug.has(at.tab.id)) await this.debug.holdAgain(at.tab.id);
      for (const { tab } of opened.filter((o) => o.tab && o.tab !== stays)) {
        await this.tabs.release(session, tab, true);
        await chrome.tabs.remove(tab.id).catch(() => {});
      }
      if (!stays) session.current = at.tab.name;
    }
  }

  /**
   * With full access nobody is asked about messages, so a new tab that takes words to another website is not opened for a
   * file. Chrome may have refused it to the page, and Touchdown does not open it instead.
   */
  keepsWords(session, tab, url) {
    if (!(session.mode === "auto" && this.settings().full) || !this.typedAlong(session, { ...tab, typed: [...tab.said, ...tab.typed] }, url)) return;
    const text = `The page wanted to open ${siteName(siteOf(url))} in a new tab, with words that Touchdown typed or sent. It was not opened.`;
    session.add({ kind: "notice", text: `${text} You can press the button yourself.` });
    throw new Refusal("failed", `${text} The user can press the button themselves.`);
  }
  /** Whether this address takes what Touchdown typed to another website that the user did not name. */
  typedAlong(session, tab, url) {
    return session.doing?.opens !== url && !siteSaidByUser(session.task.request, siteOf(url)) && Boolean(this.tabs.taken({ said: tab.typed }, url));
  }

  /**
   * A press that saves a file opened a new tab. Chrome has held its first page, as with every click. So the address is
   * opened now, once, in a tab that is watched, and what comes back is let in there. The rules for addresses, websites
   * and forms are those of a click. Returns what opened, or null where the file comes another way.
   */
  async openForFile(session, at, wanted, opened) {
    const [one, ...others] = opened;
    if (!one || wanted.id !== null || wanted.isOver) return null;
    if (others.length) at.tab.stopped.push("The page wanted to open more than one new tab. Touchdown opened only the first.");
    const { url } = one;
    if (siteOf(url || "")) this.keepsWords(session, at.tab, url);
    const no = await this.stopsWindow(session, at.tab, url, true);
    if (no) throw new Refusal("failed", no);
    const letIn = async () => {
      if (!this.debug.has(one.tab.id)) throw new Refusal("failed", UNSEEN);
      if (!(await this.debug.letFilesIn(one.tab.id)) && !this.debug.letsFilesIn(one.tab.id)) throw new Refusal("failed", "The new tab is waiting for an answer about something else. The user can do this step.");
    };
    if (!siteOf(url || "")) {
      // An empty window, which the page fills now, or something that the page made itself.
      if (one.tab) return await letIn(), one;
      throw new Refusal("failed", "The page wanted to open a window of its own, which does not work in the background. The user can do this step.");
    }
    if (kindOfAddress(url) === "closed") throw new Refusal("refused", "The new tab leads to an address that is closed to Touchdown.");
    const isThere = async () => Boolean(siteOf((await call(one.tab.id, null, "place").catch(() => ({}))).href || ""));
    // Chrome did not hold this one, so its request is on its way.
    for (const end = Date.now() + 1000; one.tab && (await chrome.tabs.get(one.tab.id).catch(() => null))?.status === "loading" && wanted.id === null && Date.now() < end; ) await pause(25);
    if (one.tab && (wanted.id !== null || (await isThere()) || (await chrome.tabs.get(one.tab.id).catch(() => null))?.status === "loading")) return await letIn(), one;
    if (await this.sendHere(session, at.tab, url)) return null;
    await this.gate.site(session, url);
    if (!one.tab) {
      one.tab = await this.tabs.quietTab(session);
      this.tabs.takeAlong(at.tab, one.tab);
      await this.tabs.ready(one.tab);
    }
    session.check();
    await letIn();
    one.loads = this.debug.send(one.tab.id, "Page.navigate", { url, ...(at.origin ? { referrer: `${at.origin}/` } : {}) }).then((r) => r.errorText || "", () => "");
    return one;
  }

  /** Waits for the file to begin. Returns "page" if a page stands in the new tab instead, "late" if the page wants to open its first one only now, or why nothing came. */
  async fileOrPage(session, at, wanted, fresh) {
    const tabs = [at.tab, fresh?.tab].filter(Boolean);
    let error = "";
    let isOver = !fresh?.loads;
    fresh?.loads?.then((e) => ((error = e), (isOver = true)));
    let shown = 0;
    // A question about a form or an address of this button takes as long as it takes.
    for (let end = Date.now() + 12_000, last = Date.now() + ANSWER_MS; wanted.id === null && !wanted.isOver && Date.now() < end; await pause(50)) {
      session.check();
      if (!fresh && session.windowsOpened.length) return "late";
      if (tabs.some((t) => t.held) || session.asks.length) (end = Date.now() + 12_000), (last = Date.now() + ANSWER_MS), (shown = 0);
      else if (!isOver) end = Math.max(end, last);
      else if (fresh) {
        if (fresh.tab.stopped.length) return "";
        if (error && error !== "net::ERR_ABORTED") return unreached(siteName(siteOf(fresh.url)), error);
        const t = await chrome.tabs.get(fresh.tab.id).catch(() => null);
        if (!t) return "The new tab was closed, and no file came.";
        // Chrome does this by itself on its way to some of its own pages.
        if (!this.debug.has(fresh.tab.id)) return "The new tab went to a page that Chrome does not let Touchdown watch, so it was closed. The user can do this step.";
        if (t.status !== "complete" || !siteOf(t.url || "")) shown = 0;
        // Some pages start their file a moment after they stand there.
        else if (!shown) shown = Date.now();
        else if (Date.now() - shown > PAGE_MS) return siteOf((await call(fresh.tab.id, null, "place").catch(() => ({}))).href || "") ? "page" : await this.unreached(fresh.tab);
      }
    }
    return "";
  }

  // ---- what the debugger reports ----

  /**
   * A tab was made while no step looked at new tabs, as a page can where the user allows pop-ups. If a page of the agent
   * did that, the user hears of it. The tab leaves the group of the agent, and the one that was in front comes back.
   */
  async openedByPage(t) {
    // Mostly Chrome does not say the address yet. Then it is the one that was told of in the same moment.
    const [address, made] = [t.pendingUrl || t.url || "", Date.now()];
    const isIt = (o) => !o.session.watching && Math.abs(o.made - made) < (address ? 2000 : 500) && (!address || o.url === address);
    let by;
    for (const end = Date.now() + 500; !(by = this.tabs.calls.find(isIt)); await pause(25)) if (Date.now() > end) return;
    this.tabs.calls = this.tabs.calls.filter((o) => o !== by);
    await pause(200);
    if (this.tabs.owner(t.id)) return; // Touchdown has made it.
    const { tab, url } = by;
    await this.tabs.markByPage(t.id, true);
    // Chrome may have blocked the window of the page, and this is the user's own empty tab. Then it stays where it is.
    let now = null;
    const shows = async () => (now = await chrome.tabs.get(t.id).catch(() => null))?.pendingUrl || now?.url;
    for (const end = Date.now() + 500; !(await shows()) && now && siteOf(url) && Date.now() < end; ) await pause(50);
    const isSure = !!(now?.pendingUrl || now?.url);
    const words = this.tabs.taken({ said: [...tab.said, ...tab.typed] }, url) ? " The address holds words that Touchdown typed or sent." : "";
    by.session.add({ kind: "notice", text: `${siteName(tab.site)} ${isSure ? "opened" : "wanted to open"} ${siteOf(url) ? siteName(siteOf(url)) : "an empty window"} in a new tab${isSure ? " by itself" : ""}.${words} Touchdown does not work there.` });
    if (!isSure && siteOf(url)) return;
    // The user may have gone elsewhere in the meantime.
    const isInFront = t.active && (await chrome.tabs.get(t.id).catch(() => null))?.active;
    if (isInFront && t.openerTabId) await chrome.tabs.update(t.openerTabId, { active: true }).catch(() => {});
    if ((await chrome.tabs.get(t.id).catch(() => null))?.groupId === by.session.group) await chrome.tabs.ungroup(t.id).catch(() => {});
  }

  /** Whether a page may load in this tab. This runs before anything was sent. */
  async mayLoad(session, tab, r) {
    session = session.turn();
    const { url, frame, method, response } = r;
    if (response) return this.mayArrive(session, tab, r);
    if (method !== "GET") {
      // Another form of the page is none of this.
      const again = tab.again && (tab.again.r.frameId === r.frameId || bare(tab.again.r.url) === bare(url)) ? tab.again : null;
      if (again) tab.again = null;
      again?.came();
      const is = again && session.task === again.task && !session.stopped;
      if (again && !is) return false;
      if (is && again.what === JSON.stringify([url, r.frameId, r.sent()])) this.goesOut(session, tab, r);
      else if (!(await this.maySend(session, tab, r, again || false))) return false;
      else if (r.stopped) return this.unsent(session, tab, url); // It is gone, whatever was allowed.
    } else {
      if (!frame) tab.again = null; // The tab goes elsewhere, and a yes to a form of the old page is over.
      const changes = this.asAddress(session, tab, url);
      // Pages load much into frames after a press. Without a sign of the form itself, this is none.
      const isOther = changes?.isUnsure && frame && !(await this.debug.isForm(tab.id, r.frameId, url));
      if (changes?.length && !isOther) return this.askAddress(session, tab, r, changes);
      if (!(await this.mayLeave(session, tab, r))) return false;
    }
    const kind = kindOfAddress(url);
    if (frame) {
      // Frames of other sites load as usual but stay closed. A page of the internet gets none from this network.
      if (/^(about|data|blob):/.test(url)) return true;
      const top = (await addressOf(tab)).url;
      if (kind === "closed" && !/^https?:/.test(url)) return false;
      return kind !== "inside" || (top && isInside(new URL(top).hostname));
    }
    if (url === tab.opening && kind !== "closed") return true;
    if (kind === "closed") {
      tab.stopped.push("The page wanted to go to an address that is closed to Touchdown. It was stopped.");
      return false;
    }
    if (await this.gate.open(session, siteOf(url))) return true;
    if (!session.task || session.stopped) return false;
    tab.held++;
    try {
      await this.gate.site(session, url, `The page wants to go on to ${siteName(siteOf(url))}.`, () => (method === "GET" ? r.stop() : this.beforeAsking(session, tab, r, "sites")));
      if (!r.stopped) return true;
      if (method !== "GET") return await this.repeat(session, tab, r);
      session.check();
      tab.went = true;
      const from = tab.site ? { referrer: `${tab.site}/` } : {};
      await Promise.race([this.debug.send(tab.id, "Page.navigate", { url, ...from }).catch(() => {}), pause(3000)]);
      return false;
    } catch (e) {
      if (e.toTell) return tab.stopped.push(e.toTell), false;
      tab.stopped.push(`The page wanted to go to ${siteName(siteOf(url))}, which is not allowed. It was stopped.`);
      if (!(e instanceof Refusal)) throw e;
      return false;
    } finally {
      if (tab.asking === r) tab.asking = null;
      tab.held--;
    }
  }

  mayArrive(session, tab, { url, response: { headers, status } }) {
    if (!status || status === 204 || status === 205 || (status >= 300 && status < 400)) return true;
    const h = (name) => headers.find((x) => x.name.toLowerCase() === name)?.value || "";
    const type = h("content-type").toLowerCase();
    const disposition = h("content-disposition");
    const attached = /^\s*attachment/i.test(disposition);
    const shown = !type || /^(text\/|image\/|video\/|audio\/|application\/(xhtml|xml|json|pdf|javascript|[\w.-]+\+(xml|json)))/.test(type);
    if (!attached && shown) return true;
    this.files.byItself(session, tab, { url, filename: disposition.match(/filename="?([^";]+)/i)?.[1] || shortFile(url) });
    return false;
  }

  /** A message of the page holds everything up, so it is answered at once, or by the user. */
  async dialog(session, tab, { type, message, url }) {
    session = session.turn();
    tab.dialogOpen = true;
    const origin = siteOf(url) || "";
    let yes = type === "alert" || type === "beforeunload";
    try {
      if (type === "confirm" && session.task && !session.stopped) {
        // "Continue?" says little, but where it is asked may say more.
        const { doing } = session;
        const there = kindOfPlace([url, ...(doing?.at?.places || [])].filter((a) => /^https?:/.test(a || "")));
        const said = kindOfDialog(message);
        const found = there && !(doing?.passed && doing.decided === there) ? strictest([said, there]) : said;
        const known = found !== "submit";
        if (known || session.mode === "ask" || !session.doing?.passed) {
          const card = { kind: known || session.mode === "auto" ? found : "step", origin, label: "", about: "The page asks back before it goes on", title: "Answer yes to this question of the page?", detail: quote(clean(message), 1000), near: clean(message).slice(0, 600), message: { more: true }, buttons: [["yes", "Yes"], ["no", "No"]] };
          await this.gate.step(session, { ...card, as: (kind) => ({ ...card, kind }) });
        }
        yes = true;
      }
    } catch (e) {
      if (!(e instanceof Refusal)) console.error("Touchdown:", e);
    } finally {
      tab.dialogs.push({ type, message, origin, yes });
      await this.debug.send(tab.id, "Page.handleJavaScriptDialog", { accept: yes }).catch(() => {});
      tab.dialogOpen = false;
    }
  }
}

const shortFile = (url) => {
  try {
    return new URL(url).pathname.split("/").pop() || new URL(url).host;
  } catch {
    return "";
  }
};
