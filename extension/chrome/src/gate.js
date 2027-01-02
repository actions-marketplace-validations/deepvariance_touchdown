// Decides whether a step may happen, and asks the user where the user has to decide. What it knows comes from
// Chrome and from page/act.js, never from the model. The words of its questions are written here.
import { Refusal, kindOfAddress, isInside, siteOf, siteName, ownerOf, whoDecides, messageSaidByUser, addressSaidByUser, siteSaidByUser, saidByUser, madeUpSize, MADE_UP } from "./rules.js";
import { asksFirst } from "./words.js";
import { hasAllSites, patternOf, allowSite, save } from "./store.js";

const REVIEW_MS = 30_000;
/** Keys and clicks that come sooner were meant for something else. */
export const TOO_SOON_MS = 400;
const MAX_NO = 3;

const quote = (s, max = 90) => {
  // The words about hidden characters stand at the end and are never cut off.
  const { NOTE } = globalThis.touchdownClean;
  const [text, note] = s.endsWith(NOTE) ? [s.slice(0, -NOTE.length), NOTE] : [s, ""];
  return `“${text.length > max ? text.slice(0, max) + "…" : text}”${note}`;
};
/** Text for a question. Where something is missing, it says so. */
const cut = (s, max) => (s.length > max ? `“${s.slice(0, max)}” and ${s.length - max} more characters that are not shown here` : `“${s}”`);
const list = (all) => (all.length < 3 ? all.join(" and ") : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`);

/** Chrome tells an IPv6 address with brackets or without them, and `URL` brings all of them into one form. */
const hostOf = (ip) => {
  try {
    return new URL(`http://${ip.includes(":") && !ip.startsWith("[") ? `[${ip}]` : ip}/`).hostname;
  } catch {
    return "127.0.0.1"; // Not readable, so it is asked.
  }
};

export class Gate {
  constructor({ settings, host, changed, asking = () => {} }) {
    Object.assign(this, { settings, host, changed, asking, last: 0 });
  }

  // ---- sites ----

  /** Whether this site is open to the session, without asking. */
  async open(session, origin) {
    const kind = kindOfAddress(origin);
    if (kind === "closed") return false;
    if (!(session.sites.has(origin) || this.settings().sites[origin])) {
      // Everything else on the internet is open in Auto, once the user has agreed to that in Chrome.
      if (kind === "inside" || session.mode !== "auto") return false;
      return hasAllSites();
    }
    return true;
  }

  /** Lets a page be opened or read, or throws. Asks the user if the site is new, or `always`. */
  async site(session, address, why = "", before, always = false) {
    const kind = kindOfAddress(address);
    if (kind === "closed") throw new Refusal("refused", "This kind of page is closed to Touchdown.");
    const origin = siteOf(address);
    if (!always && (await this.open(session, origin))) return;
    const inside = kind === "inside";
    const answer = await this.ask(session, {
      kind: inside ? "local" : "site",
      origin,
      key: `site ${origin}`,
      title: inside ? "Use this address on your own network?" : "Use this website?",
      detail: why || (inside ? "It is not on the internet. Pages there can control devices or show things you are working on." : "Touchdown will read it, and click and write there for this task."),
      where: "browser",
      buttons: [["session", "This session"], ["always", "Always"], ["no", "No"]],
      need: { origins: [patternOf(origin)] },
      before,
    });
    if (!(await chrome.permissions.contains({ origins: [patternOf(origin)] }))) {
      throw new Refusal("denied", "Chrome did not get the user's permission for this site.");
    }
    if (answer.answer === "always") await allowSite(origin);
    session.sites.add(origin);
  }

  /**
   * The address of an answer that needs a question, "unknown" if Chrome tells none, or null if all is well. A public
   * name that leads into the user's network may be a trick, or a proxy.
   */
  suspect(session, tab, origin) {
    if (kindOfAddress(origin) !== "public") return null; // Inside ones have a question of their own.
    const allowed = (ip) => this.settings().networks[ip] || session.networks.has(ip === "unknown" ? origin : ip);
    const from = [...(tab.answers.get(origin) || [])];
    const bad = from.find((ip) => !["stored", "none", "unknown"].includes(ip) && isInside(hostOf(ip)) && !allowed(ip));
    if (bad) return bad;
    if (from.length && !from.includes("unknown")) return null;
    // The user opened this page before Touchdown came to it, so nobody led it there.
    if (!from.length && !tab.own && !tab.moved) return null;
    return allowed("unknown") ? null : "unknown";
  }

  /** Whether a page or a part of it may be given to the model now, without asking. */
  async mayRead(session, tab, origin) {
    return Boolean(origin) && (await this.open(session, origin)) && !this.suspect(session, tab, origin);
  }

  async network(session, tab, origin) {
    for (let ip; (ip = this.suspect(session, tab, origin)); ) {
      const known = ip !== "unknown";
      const answer = await this.ask(session, {
        kind: "local",
        origin,
        key: `network ${known ? ip : origin}`,
        title: "Is this website inside your network?",
        detail: known
          ? `${siteName(origin)} was answered from ${ip}, an address inside your own network. That is normal with a proxy or in a company. If you do not expect it, say no.`
          : `Chrome does not tell from where ${siteName(origin)} was answered, so it could be a page of your own network under a false name. If you know this website, go on.`,
        where: "browser",
        buttons: [["session", "Go on"], ...(known ? [["always", "Always for " + ip]] : []), ["no", "No"]],
      });
      if (answer.answer === "always") await save({ networks: { ...this.settings().networks, [ip]: true } });
      session.networks.add(known ? ip : origin);
    }
  }

  // ---- steps ----

  /**
   * Lets a step happen or throws a Refusal. Answers who let it: "rules", "model" or "user".
   * `step`: {kind, origin, label, about, title, detail, text, form, to, message, buttons, where, need, act, person, goesTo}
   * `goesTo` is the website that gets the form, if it is known.
   */
  async step(session, step) {
    const by = await this.decide(session, step);
    // Nothing reaches the page in a step that nobody judged (`reach` in steps.js). A form, or the question about
    // another website, says nothing about the step itself.
    if (!step.before && step.kind !== "carry") session.allowed = true;
    return by;
  }

  async decide(session, step) {
    const task = session.task;
    let who = whoDecides(step.kind, session.mode, this.settings().full);
    if (who === "no" && !step.own) throw new Refusal("mode", "Plan mode only reads. The user can change the mode.");
    // Whatever lets a step happen without a person was meant for the website of the page.
    const other = step.goesTo && step.goesTo !== step.origin ? step.goesTo : "";
    // Their words are no yes to other things in the same form, so the check looks at those.
    if (who === "words") who = messageSaidByUser(task.request, step.kind, step.origin, step.message) && (!other || siteSaidByUser(task.request, other)) ? (step.form ? "review" : "yes") : "user";
    if (step.person) who = "user";
    if (who === "user" && step.kind === "step" && !step.person && !other && task.plain.has(step.origin)) return "user";
    if (who === "yes") return "rules";
    const key = step.key || `${step.kind} ${step.origin} ${step.label} ${step.text || ""}`;
    if (task.denied.has(key)) throw this.denied();
    let reason = "";
    const reviewer = this.host.info?.reviewer;
    // The check sees words of the page too, so its company needs the same yes.
    const full = session.mode === "auto" && this.settings().full;
    if (who === "review" && asksFirst(reviewer) && !this.settings().providers.includes(reviewer.provider)) {
      if (full) return "model";
      who = "user";
    }
    if (who === "review") {
      const review = await session.race(
        this.host.request("browser/review", {
          session: session.id, task: task.n, act: step.act, kind: step.form === undefined ? step.kind : "form", origin: step.origin, label: step.label || "", about: (step.about || step.title) + (other ? `. It goes to ${siteName(other)}, another website` : ""), ...(step.near ? { near: step.near } : {}),
          ...(step.form || step.text ? { text: step.form || step.text } : {}), ...(step.to?.length ? { to: step.to } : {}), read: [...task.read],
        }, REVIEW_MS).catch((e) => ({ answer: "ask", reason: e.code === "timeout" ? "" : "The check did not work." })),
      );
      // The check has seen a payment or the like that the rules did not know. That is always the user's.
      if (["payment", "access", "account"].includes(review?.answer) && step.as) {
        return this.step(session, step.as(review.answer));
      }
      if (review?.answer === "allow" || full) return "model";
      if (review?.answer === "no") throw Object.assign(new Refusal("denied", "This is not allowed here."), { words: String(review.reason || "") });
      reason = String(review?.reason || "");
    }
    const answer = await this.ask(session, {
      ...step, key, reason,
      where: step.where || (/^(payment|access|account)$/.test(step.kind) ? "browser" : "either"),
      buttons: step.buttons || (step.kind === "step" && !step.person && !other ? [["yes", "Yes"], ["task", "Yes to all here"], ["no", "No"]] : [["yes", "Yes"], ["no", "No"]]),
    });
    if (answer.answer === "task") task.plain.add(step.origin);
    return "user";
  }

  /** What is written on one site after something was read on another. Asked once for each pair in a task. */
  async carry(session, { origin, text, act, what }) {
    const task = session.task;
    const from = [...task.read].filter((o) => ownerOf(o) !== ownerOf(origin));
    const fresh = from.filter((o) => !task.pairs.has(`${ownerOf(o)} ${ownerOf(origin)}`));
    if (!fresh.length || saidByUser(task.request, text)) return;
    if (session.mode === "ask") return; // Every step is asked there.
    await this.step(session, {
      kind: "carry", origin, act, text, label: "", key: `carry ${ownerOf(origin)}`,
      about: `Writes on ${siteName(origin)} after reading ${list(fresh.map(siteName))}`,
      title: `Write on ${siteName(origin)}?`,
      detail: `Touchdown has read ${list(fresh.map(siteName))} in this conversation. ${what}: ${cut(text, 2000)}`,
      buttons: [["yes", "Allow"], ["no", "Don’t allow"]],
    });
    for (const o of fresh) task.pairs.add(`${ownerOf(o)} ${ownerOf(origin)}`);
  }

  /** An address that the model made up can carry away what it has read. */
  async address(session, { url, act }) {
    const task = session.task;
    if (addressSaidByUser(task.request, url)) return;
    const { host, front, path } = madeUpSize(url);
    const hasRead = task.read.size > 0;
    session.madeUp += front + path;
    const long = hasRead && (host > MADE_UP.host || path > MADE_UP.path || session.madeUp > MADE_UP.perTask);
    // The bare name of a site carries nothing, so the question about the site is enough. Once something was read,
    // that is only true for the owner's domain itself: `what-it-read.example.com` carries words as a path does.
    if (path === 0 && host <= MADE_UP.host && !(hasRead && front > 0)) return;
    await this.step(session, {
      kind: "address", origin: siteOf(url), act, label: "", text: url, key: `address ${url}`, person: long && !(session.mode === "auto" && this.settings().full),
      about: "Opens an address that the model wrote itself", title: "Open this address?", detail: url,
      buttons: [["yes", "Open"], ["no", "Don’t open"]],
    });
  }
  // ---- questions ----

  denied(words) {
    return Object.assign(new Refusal("denied", "The user said no."), words ? { words } : {});
  }

  /**
   * Shows a card in the panel and waits. Throws if the answer is no. `before` runs before anybody sees the card:
   * nothing may be held while a person thinks.
   */
  async ask(session, { before, ...q }) {
    const task = session.task;
    if (task.denied.has(q.key)) throw this.denied();
    if (task.noes >= MAX_NO && !q.own) throw new Refusal("denied", "The user said no several times. Stop using the browser in this task and say what is missing.");
    await before?.();
    session.check();
    const question = { id: ++this.last, at: Date.now(), ...q, detail: q.detail || "" };
    const answered = new Promise((done) => (question.done = done));
    session.asks.push(question);
    this.changed(session);
    this.asking(session);
    this.host.notice("browser/asking", { session: session.id, ask: question.id, kind: q.kind, origin: q.origin, title: q.title, detail: q.masked ?? q.detail ?? "", where: q.where });
    let answer = { answer: "no" };
    try {
      answer = await session.race(answered);
    } finally {
      session.asks = session.asks.filter((a) => a !== question);
      this.host.notice("browser/asked", { session: session.id, ask: question.id, answer: answer.answer === "no" ? "no" : "yes" });
      this.changed(session);
    }
    if (answer.lost) throw Object.assign(new Refusal("failed", answer.lost), { toTell: answer.lost });
    if (answer.answer !== "no") return answer;
    // A no to what the user pressed themselves says nothing about the agent.
    if (session.task === task && !q.own) {
      task.denied.add(q.key);
      task.noes++;
    }
    throw this.denied(answer.words);
  }

  /** What was asked about cannot be done any more, and a late yes changes nothing. What the user does alone stays. */
  drop(session, why) {
    for (const q of session.asks) if (q.done && q.host === undefined && !/^(hand_over|site|local)$/.test(q.kind)) q.done({ answer: "no", lost: why });
  }

  /** From the panel, after a click of the user. */
  answer(session, id, answer, words = "") {
    const q = session.asks.find((a) => a.id === id);
    if (!q || Date.now() - q.at < TOO_SOON_MS || !q.buttons.some(([a]) => a === answer)) return false;
    q.done({ answer, words: String(words || "").slice(0, 2000) });
    return true;
  }

  /** From a terminal. It cannot allow sites or payments, whatever it says. */
  answerFromTerminal(session, { ask, answer, words }) {
    const q = session.asks.find((a) => a.id === ask);
    if (!q || q.where !== "either" || !["yes", "no"].includes(answer)) return false;
    q.done({ answer, words: String(words || "").slice(0, 2000) });
    return true;
  }
}

export { quote, cut, list };
