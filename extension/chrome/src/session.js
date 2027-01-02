// One conversation: what the panel shows of it, its tabs, its task, and the way to end it at once.
import { EARLIER, Refusal, siteName, siteOf } from "./rules.js";

const STOPPED = "The user pressed Stop.";
const MAX_ITEMS = 1000;

export class Session {
  constructor({ id, terminal = false, changed = () => {} }) {
    Object.assign(this, {
      id, terminal, project: "", title: "", folder: null, mode: "auto", model: null,
      state: "idle", // idle, working, finished, failed, stopped
      outcome: "", problem: "", code: "", unseen: false, thinking: false, usage: null, items: [], pictures: new Map(), lastItem: 0,
      tabs: new Map(), current: null, lastTab: 0, group: null, windowId: null, offered: new Map(),
      refs: new Map(), refNames: new Map(), lastRef: 0,
      // What was read stays in the conversation, so it is known for as long as that lives and not only for one task.
      read: new Set(), madeUp: 0, actedAt: 0,
      sites: new Set(), networks: new Set(), asks: [], task: null, acting: false,
      doing: null, fresh: null, stopped: false, needsUser: false, watching: false, popups: [], windowsOpened: [], strangers: [],
      changed: () => changed(this),
    });
    this.renew();
  }

  renew() {
    this.stopped = false;
    this.lapsed = null;
    this.saving = false; // a download step runs
    this.halt = Promise.withResolvers();
    this.halt.promise.catch(() => {});
  }

  /** Touchdown begins a task, or renews the words of the present one. */
  begin({ task, request, mode, project, read }) {
    if (this.needsUser) throw new Refusal("stopped", STOPPED);
    for (const o of Array.isArray(read) ? read : []) this.read.add(o === EARLIER ? EARLIER : siteOf(String(o)) || EARLIER);
    const words = Array.isArray(request) ? request.filter((r) => typeof r === "string") : [];
    this.mode = ["plan", "ask", "auto"].includes(mode) ? mode : "plan";
    if (project) this.project = String(project);
    if (this.task?.n === task) {
      this.task.request = words;
      return;
    }
    this.renew();
    this.task = { n: task, request: words, read: this.read, pairs: new Set(), denied: new Set(), refused: new Set(), checked: new Set(), plain: new Set(), noes: 0 };
    if (this.terminal) Object.assign(this, { state: "working", outcome: "", problem: "", code: "" });
  }

  /** The conversation is over, and its text with it. */
  forget() {
    this.read.clear();
    this.madeUp = 0;
  }

  check() {
    if (this.stopped) throw new Refusal("stopped", STOPPED);
    // What is left of a step that was given up must not go on.
    if (this.lapsed) throw this.lapsed;
  }

  /**
   * This session as one step sees it. After Stop, or once another task has begun, the step has no task any more, and
   * nothing that it still does changes the session.
   */
  turn() {
    const { task, halt } = this;
    const isOver = () => this.stopped || this.task !== task;
    const nobody = () => {
      throw new Refusal("stopped", this.stopped ? STOPPED : "This task is over.");
    };
    return new Proxy(this, {
      get: (s, name) => {
        if (name === "task") return isOver() ? null : task;
        if (name === "stopped") return this.stopped || Boolean(this.task && this.task !== task);
        if (name === "check") return () => void (isOver() && nobody());
        if (name === "halt") return halt;
        return Reflect.get(s, name);
      },
      // The one that looks for new tabs has to say that it no longer does. The next one waits for that.
      set: (s, name, value) => (isOver() && name !== "watching") || Reflect.set(s, name, value),
    });
  }

  /** What pages wanted to open while no step looked at new tabs. */
  tellOpened() {
    for (const url of this.windowsOpened.splice(0)) if (siteOf(url)) this.tabs.get(this.current)?.stopped.push(`Since the last step the page wanted to open a new tab with ${siteName(siteOf(url))}.`);
  }

  /** `promise`, unless the user stops first. */
  race(promise) {
    promise.catch?.(() => {});
    return Promise.race([this.halt.promise, promise]);
  }

  stop(byUser) {
    this.stopped = true;
    if (byUser) this.needsUser = true;
    this.halt.reject(new Refusal("stopped", STOPPED));
  }

  // ---- what the panel shows ----

  add(item) {
    const it = { id: ++this.lastItem, ...item };
    this.items.push(it);
    if (this.items.length > MAX_ITEMS) this.items.shift();
    this.changed();
    return it;
  }

  update(u) {
    const last = this.items.at(-1);
    const step = (n) => this.items.findLast((i) => i.kind === "step" && i.step === n && !i.done);
    if (u.kind !== "status") this.thinking = u.kind === "thinking";
    switch (u.kind) {
      case "user":
        return void this.add({ kind: "user", text: String(u.text) });
      case "text":
        if (last?.kind === "text" && !last.done) last.text += u.text;
        else this.add({ kind: "text", text: String(u.text), done: false });
        break;
      case "text_end":
        if (last?.kind === "text") last.done = true;
        break;
      case "step":
        return void this.add({ kind: "step", step: u.step, title: String(u.title), name: String(u.name || ""), done: false });
      case "step_end": {
        const s = step(u.step) || this.add({ kind: "step", step: u.step });
        Object.assign(s, { title: String(u.title || s.title), ok: u.ok !== false, summary: String(u.summary || ""), done: true });
        break;
      }
      case "picture": {
        if (!/^image\/(png|jpeg|webp|gif)$/.test(u.type)) return;
        const it = this.add({ kind: "picture", step: u.step });
        this.pictures.set(it.id, `data:${u.type};base64,${u.data}`);
        // Older ones only cost memory.
        for (const id of [...this.pictures.keys()].slice(0, -30)) this.pictures.delete(id);
        break;
      }
      case "retry":
        if (last?.kind === "text") this.items.pop();
        return void this.add({ kind: "notice", text: String(u.text) });
      case "notice":
        return void this.add({ kind: "notice", text: String(u.text) });
      case "status":
        this.usage = { used: u.used, size: u.size, cost: u.cost };
    }
    this.changed();
  }

  /** What was still open when the work ended has not been done. */
  settleItems() {
    for (const i of this.items) if (!i.done && (i.kind === "step" || i.kind === "text")) Object.assign(i, { done: true, cut: true });
    this.thinking = false;
  }

  view() {
    return {
      id: this.id, terminal: this.terminal, project: this.project, title: this.title, folder: this.folder, mode: this.mode, model: this.model,
      state: this.state, outcome: this.outcome, problem: this.problem, code: this.code, thinking: this.thinking, usage: this.usage, needsUser: this.needsUser,
      items: this.items, tabs: [...this.tabs.values()].map((t) => ({ name: t.name, id: t.id, own: t.own, site: t.site || "", slow: t.slow === true, now: t.name === this.current })), sites: [...this.sites],
      asks: this.asks.map(({ id, at, kind, origin, title, detail, parts, show, reason, buttons, need, host }) => ({ id, at, kind, origin, title, detail, parts, show, reason, buttons, need, host })),
    };
  }
}
