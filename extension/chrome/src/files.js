// Whose file is it? Chrome does not say from which tab a download comes. But the debugger tells it for the tabs of the
// agent, also when a page sends the file into a new tab. What nobody tells of is the user's and is left alone.
import { runsSomething, safeFileName, siteName, siteOf } from "./rules.js";

export const STOPPED_FILE = "A download started and was stopped. Use the download step to save a file.";
const BY_ITSELF = "the page started it by itself";
const RUNS = "it can run programs";
const LATE = "it came after Stop";

const LATE_MS = 60_000;
/** Chrome's two words about one download, from the debugger and from the list of downloads, come this close together. */
const WORD_MS = 300;
/** A website may take so long to answer a new tab before the file begins. */
const WINDOW_MS = 120_000;
/** So much is kept of what one tab has begun. Its page decides how much that is. */
const MAX_BEGUN = 200;
/** So many files that a page starts by itself are named, for each task and website. The others are only counted. */
const MAX_NAMED = 3;
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

const isFrom = (item, origin) => Boolean(origin) && (siteOf(item.url.replace(/^blob:/, "")) === origin || siteOf(item.referrer || "") === origin);

export class Files {
  constructor({ debug, tabs }) {
    // `wanted`: what steps wait for, one for each session. `begun`: what the debugger told and no download has taken yet.
    // `running`: unfinished downloads of tasks, by number. `stopped`: what had not begun when the user pressed Stop.
    Object.assign(this, { debug, tabs, wanted: new Set(), begun: [], running: new Map(), stopped: [], listening: false });
  }

  /** One file that may now come from this tab, or from one that the press in it opens. */
  expect(session, { tab, origin }, link) {
    let done;
    const real = this.tabs.sessions.get(session.id) || session;
    const w = { session: real, task: session.task, tab, origin, link, others: new Set([...real.tabs.values()].filter((t) => t !== tab)), id: null, name: "", done: new Promise((r) => (done = r)) };
    const over = (r) => ((w.isOver = true), done(r));
    w.fail = (error) => over({ error });
    w.finish = () => over({ file: w.name });
    w.end = () => this.wanted.delete(w);
    this.wanted.add(w);
    return w;
  }

  /** From the debugger: a page of this tab starts a file, or opens a new tab with something that may become one. */
  begins(tabId, url, inNewTab) {
    const at = this.tabs.owner(tabId);
    if (!at?.session.task) return;
    const now = Date.now();
    this.begun = this.begun.filter((b) => now - b.at < (b.inNewTab ? WINDOW_MS : LATE_MS));
    const wanted = [...this.wanted].find((w) => w.session === at.session && !w.others.has(at.tab)) || null;
    this.begun.push({ ...at, url, inNewTab, wanted, at: now });
    // A file that begins is asked about at once, so new tabs that may never become one go first.
    const own = this.begun.filter((b) => b.tab === at.tab);
    if (own.length > MAX_BEGUN) this.begun.splice(this.begun.indexOf(own.find((b) => b.inNewTab) || own[0]), 1);
  }

  /** What the debugger told about this download. It is told of each only once. */
  async told(item) {
    const isIt = (b) => b.url === item.url || (!b.inNewTab && b.url === item.finalUrl);
    for (const end = Date.now() + WORD_MS; ; await pause(20)) {
      const i = this.begun.findIndex((b) => !b.inNewTab && isIt(b));
      const at = i >= 0 ? i : this.begun.findIndex(isIt);
      if (at >= 0) {
        const [b] = this.begun.splice(at, 1);
        // A new tab that is watched by now tells of the same file once more.
        this.begun = this.begun.filter((x) => !(x.inNewTab && x.session === b.session && x.url === item.url));
        return b;
      }
      if (Date.now() > end || !this.concerns(item)) return null;
    }
  }
  /** Whether it comes from a website where an agent works. Nobody waits for a word about any other file. */
  concerns(item) {
    if ([...this.wanted].some((w) => isFrom(item, w.origin))) return true;
    return [...this.tabs.sessions.values()].some((s) => s.task && [...s.tabs.values()].some((t) => isFrom(item, t.site)));
  }

  /** After Stop, what this task was still saving ends, and Chrome removes the unfinished file. What is finished stays. */
  stop(session) {
    const { task } = session;
    if (!task) return;
    for (const [id, w] of this.running) if (w.task === task) this.cancel(id, session, { url: w.url, filename: w.name }, "of Stop");
    for (const w of [...this.wanted].filter((x) => x.task === task)) {
      if (w.id === null) this.stopped.push({ session, origin: w.origin, link: w.link, at: Date.now(), isWatched: this.debug.has(w.tab.id) });
      w.fail("stopped");
      w.end();
    }
  }

  /**
   * Whether this was asked for before Stop and comes only now. What the user starts after that is theirs, and so is what
   * had begun before, if the debugger was there and told of nothing. Chrome asks for a link that saves a file by itself
   * and knows the download only once the website answers, so the first one counts.
   */
  late(item) {
    const i = this.stopped.findIndex((w) => isFrom(item, w.origin) && ((!w.isWatched && Date.parse(item.startTime) < w.at) || (w.link === item.url && Date.now() - w.at < LATE_MS)));
    return i >= 0 ? this.stopped.splice(i, 1)[0] : null;
  }

  /** Where nobody watches a tab, nobody tells of its files. So it counts as its file only if no other tab can have sent it. */
  async fromUnwatched(item) {
    const site = siteOf(item.referrer || "");
    for (const session of this.tabs.sessions.values()) {
      if (!session.task || session.stopped) continue;
      const tab = [...session.tabs.values()].find((t) => t.site === site && !this.debug.has(t.id));
      if (site && tab && !(await chrome.tabs.query({})).some((t) => siteOf(t.url || "") === site && !this.tabs.owner(t.id))) return { session, tab };
    }
    return null;
  }

  drop(item, { session, tab }) {
    chrome.downloads.cancel(item.id).catch(() => {});
    this.byItself(session, tab, item);
  }
  cancel(id, session, item, why) {
    chrome.downloads.cancel(id).catch(() => {});
    this.tell(session, item, why);
  }

  /** The user hears of every file that is not saved, and why. */
  tell(session, item, why) {
    const real = this.tabs.sessions.get(session.id) || session;
    const site = siteOf(item.url.replace(/^blob:/, "")) || siteOf(item.referrer || "");
    return real.add({ kind: "notice", text: `Touchdown cancelled the file “${safeFileName(item.filename).slice(0, 60)}”${site ? ` from ${siteName(site)}` : ""}, because ${why}.` });
  }

  /** A page that starts one file after the other gets one line that counts, so that it does not fill the panel. */
  byItself(session, tab, item) {
    if (!tab.stopped.includes(STOPPED_FILE)) tab.stopped.push(STOPPED_FILE);
    const real = this.tabs.sessions.get(session.id) || session;
    if (real.files?.task !== session.task) real.files = { task: session.task, sites: new Map() };
    const { sites } = real.files;
    const at = sites.get(tab.site) || { n: 0, line: null };
    sites.set(tab.site, at);
    if (++at.n <= MAX_NAMED) return void this.tell(session, item, BY_ITSELF);
    const n = at.n - MAX_NAMED;
    const text = `Touchdown cancelled ${n} more file${n === 1 ? "" : "s"} from ${siteName(tab.site)}, because the page started ${n === 1 ? "it" : "them"} by itself.`;
    if (!at.line) at.line = real.add({ kind: "notice", text });
    else (at.line.text = text), real.changed();
  }

  /** Puts a file that a task asked for into its folder, and stops those that its page starts by itself. */
  async decide(item, suggest) {
    const b = await this.told(item);
    let w = b?.wanted;
    if (!b) {
      const late = this.late(item);
      if (late) return this.cancel(item.id, late.session, item, LATE), suggest();
      // Its tab was closed or is not watched any more, so nobody tells of it.
      const open = [...this.wanted].filter((x) => x.id === null && !x.isOver && isFrom(item, x.origin) && !this.debug.has(x.tab.id));
      w = open.find((x) => x.link === item.url) || (open.length === 1 ? open[0] : null);
      const from = w ? null : await this.fromUnwatched(item);
      if (from) this.drop(item, from);
      if (!w) return suggest();
    }
    if (!w || w.id !== null || w.isOver) {
      if (w?.session.stopped) this.late(item), this.cancel(item.id, w.session, item, LATE);
      else if (b.session.task) this.drop(item, b);
      return suggest();
    }
    const name = safeFileName(item.filename);
    Object.assign(w, { id: item.id, name, url: item.url });
    this.running.set(item.id, w);
    if (runsSomething(name) || /x-(msdownload|sh|apple-diskimage)|x-ms-installer/.test(item.mime || "")) {
      w.fail("runs");
      this.cancel(item.id, w.session, item, RUNS);
      return suggest();
    }
    suggest({ filename: `Touchdown/${name}`, conflictAction: "uniquify" });
  }
  watch() {
    if (this.listening) return;
    this.listening = true;
    chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
      let isSaid = false;
      const say = (name) => void (isSaid || ((isSaid = true), suggest(name)));
      this.decide(item, say).catch((e) => (console.error("Touchdown:", e), say()));
      return true; // Chrome waits for the name.
    });
    // One that failed is over too, so the next one from there is the user's.
    chrome.downloads.onCreated.addListener((item) => item.state === "interrupted" && this.late(item));
    chrome.downloads.onChanged.addListener((d) => {
      const w = this.running.get(d.id);
      if (!w) return;
      if (d.state) this.running.delete(d.id); // It is finished or broken off.
      if (d.filename?.current) w.name = d.filename.current.split(/[\\/]/).pop();
      // Chrome's own warning is never waved through.
      if (d.danger && !["safe", "accepted"].includes(d.danger.current)) {
        w.fail("danger");
        this.cancel(d.id, w.session, { url: w.url, filename: w.name }, "Chrome thinks that it is dangerous");
      }
      if (d.state?.current === "complete") w.finish();
      if (d.state?.current === "interrupted") w.fail("interrupted");
    });
  }
}
