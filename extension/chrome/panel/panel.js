// The side panel. It shows what the worker holds and sends the user's clicks. It decides nothing by itself,
// except for the switches in the settings, which only this page can change.
import { h, icon, rich } from "./dom.js";
import { drawSettings, drawAdvanced, drawModels, drawPast } from "./settings.js";
import { connectScreen, connectKey, consentScreen, providersScreen, providersKey, yesScreen, hasReviewers, reviewerScreen, reviewersKey, command, inProvider, leaveProvider, forgetKey, resetSetup } from "./setup.js";
import { load, onChange, save, hasAllSites, ALL_SITES } from "../src/store.js";
import { siteOf, siteName, ownerOf, kindOfAddress } from "../src/rules.js";
import { asksFirst, goesTo, placeOf, toldOf, taskProblem, PROVIDER_TEXT, TENSORFACTORY } from "../src/words.js";

const $ = (id) => document.getElementById(id);
/** A key pressed for something else must not answer a question. */
const WAIT_MS = 500;

export const ui = {
  settings: null, view: null, screen: "talk", allSites: false,
  tab: null, dropped: null, // the tab in front, and the one that the user does not want to hand over
  model: null, later: false, folder: null, pictures: [], waiting: null, problem: "", missing: false, pick: false,
};

// ---- the line to the worker ----

let port = null;
let last = 0;
const answers = new Map();
export function ask(what, values = {}) {
  return new Promise((yes, no) => {
    answers.set(++last, { yes, no });
    port.postMessage({ ...values, do: what, id: last });
  });
}
function connect() {
  port = chrome.runtime.connect({ name: "panel" });
  port.onMessage.addListener((m) => {
    if (m.view) {
      Object.assign(pictures, m.view.pictures);
      ui.view = m.view;
      heard(m.view.host);
      draw();
    } else if (m.look) look();
    else {
      const a = answers.get(m.id);
      answers.delete(m.id);
      if (m.error) a?.no(Object.assign(new Error(m.error.message), m.error));
      else a?.yes(m.result);
    }
  });
  port.onDisconnect.addListener(() => {
    for (const a of answers.values()) a.no(new Error("The extension was restarted."));
    answers.clear();
    setTimeout(connect, 300);
  });
}
const pictures = {};

const session = () => ui.view?.session || null;
/** After an update Touchdown is away for a moment. That is no news while nothing runs. */
const QUIET_MS = 8000;
let known = null; // what Touchdown said the last time it was there
let away = 0; // since when it is not
function heard({ state, info: now }) {
  if (state === "ready") [known, away] = [now, 0];
  else if (!["lost", "connecting"].includes(state)) known = null;
  else if (known && !away) {
    away = Date.now();
    setTimeout(draw, QUIET_MS + 100);
  }
}
const gone = () => away > 0 && Date.now() - away > QUIET_MS;
const info = () => ui.view?.host.info || (away && !gone() ? known : null);
/** The model that was chosen the last time, if it is still there. */
let remembered = null;
function remember() {
  if (!ui.settings.model || ui.model) return null;
  return (remembered ||= ask("models").then(({ models }) => {
    ui.model ||= models.find((m) => m.id === ui.settings.model) || null;
    if (!ui.model) save({ model: null });
    draw();
  }, () => (remembered = null)));
}
const model = () => session()?.model || ui.model || info()?.model || null;
const mode = () => session()?.mode || ui.settings.mode;
const working = () => session()?.state === "working";
const agreed = (m) => !asksFirst(m) || ui.settings.providers.includes(m.provider);

// ---- the tab in front ----

/** Only what Chrome itself tells of the tab. Nothing is put into a page without a task. */
async function look() {
  if (!ui.settings?.consent) return;
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  ui.tab = t || null;
  if (ui.dropped !== t?.id) ui.dropped = null;
  if (ui.view) draw();
}
const usable = (t) => t?.url && siteOf(t.url) && kindOfAddress(t.url) !== "closed";
const handed = () => {
  const t = ui.tab;
  if (!usable(t) || ui.dropped === t.id || session()?.terminal || working()) return null;
  return session()?.tabs.some((x) => x.id === t.id) ? null : t;
};

// ---- cards ----

function site(origin) {
  if (!origin) return null;
  const name = siteName(origin);
  const owner = siteName(ownerOf(origin));
  const at = name.indexOf(owner);
  return at < 0 ? h("small", {}, h("b", {}, name)) : h("small", {}, name.slice(0, at), h("b", {}, owner), name.slice(at + owner.length));
}

/** Buttons that take no click before the user can have read the card. */
export function buttons(list) {
  const row = h("div", { class: "buttons" });
  const ready = Date.now() + WAIT_MS;
  for (const [label, act, look] of list) {
    row.append(h("button", { type: "button", class: look, onclick: (e) => {
      if (!e.isTrusted || Date.now() < ready) return;
      act();
    } }, label));
  }
  return row;
}

const partsOf = (parts) => h("dl", { class: "parts", tabindex: "0", "aria-label": "What is sent" }, parts.map(([name, text]) => h("div", {}, h("dt", {}, name), h("dd", { dir: "auto" }, text))));

function card({ id, origin, title, detail, parts, why, list, link }) {
  return h("section", { class: "card", role: "group", "aria-labelledby": `${id}-title`, "data-id": id },
    site(origin), h("h3", { id: `${id}-title` }, title),
    parts?.length ? partsOf(parts) : detail && h("p", { dir: "auto", class: detail.length > 600 ? "long" : "", ...(detail.length > 600 ? { tabindex: "0" } : {}) }, detail),
    why && h("p", { class: "why" }, why),
    link && h("p", { class: "why" }, h("a", { href: link, target: "_blank", rel: "noopener noreferrer" }, "Read its privacy terms")),
    buttons(list));
}

async function answer(q, value) {
  const words = $("text").value.trim();
  if (value !== "no" && q.need) {
    // Has to be the first thing after the click, or Chrome refuses to ask.
    const ok = await chrome.permissions.request(q.need).catch(() => false);
    if (!ok) value = "no";
  }
  if (value === "no" && words) $("text").value = "", grow();
  await ask("answer", { ask: q.id, answer: value, words: value === "no" ? words : "" }).catch(() => {});
}

function questionCard(s, q) {
  const tab = q.show && s.tabs.find((t) => t.name === q.show && t.id !== ui.tab?.id);
  return card({
    id: `ask-${s.id}-${q.id}`, origin: q.origin, title: q.title, detail: q.detail, parts: q.parts, why: q.reason && (q.host === undefined ? `The check says: ${q.reason}` : q.reason),
    list: [...(tab ? [["Show tab", () => ask("showTab", { tab: tab.name }), "first"]] : []), ...q.buttons.map(([value, label], i) => [label, () => answer(q, value), i === 0 && !tab ? "first" : ""])],
  });
}

/** Cards of the panel itself: what has to be settled before the first task. */
function ownCards() {
  const out = [];
  const w = ui.waiting;
  if (w === "provider") {
    const m = ui.pending?.model || model();
    out.push(card({ id: "provider", title: TENSORFACTORY.title, detail: TENSORFACTORY.text, link: TENSORFACTORY.privacy, list: [
      [TENSORFACTORY.yes, async () => {
        await agree(m);
        ui.waiting = null;
        go();
      }, "first"],
      [TENSORFACTORY.no, () => (ui.waiting = null, draw(), openModels())],
    ] }));
  } else if (w === "sites") {
    out.push(card({ id: "sites", title: "Which websites may it use?", detail: "Auto works alone, so Chrome asks you once for all websites. You can also allow them one by one. Payments and giving lasting access always ask.", list: [
      ["Allow all websites", async () => {
        const ok = await chrome.permissions.request({ origins: ALL_SITES }).catch(() => false);
        await decided(ok);
      }, "first"],
      ["Ask me site by site", () => decided(false)],
    ] }));
  }
  if (ui.view.host.waits) out.push(h("section", { class: "card", role: "status", "data-id": "waits" }, h("h3", {}, "Waiting for you"), h("p", {}, ui.view.host.waits)));
  if (ui.problem) out.push(h("section", { class: "card", role: "alert", "data-id": "problem" }, h("p", {}, ui.problem)));
  return out;
}
async function decided(ok) {
  await save({ askedAll: true });
  ui.settings = await load();
  ui.allSites = ok;
  ui.waiting = null;
  go();
}

// ---- sending ----

/** Each click goes as far as it can. What is missing is asked in a card, whose button comes back here. */
async function go() {
  ui.problem = "";
  const text = ui.pending?.text ?? $("text").value.trim();
  if (!text) return draw();
  const s = session();
  const q = s?.asks[0];
  if (q && !ui.pending) return answer(q, "no");
  if (working()) {
    const { pictures } = ui;
    clear();
    try {
      return await ask("steer", { text });
    } catch (e) {
      if (e.code !== "over") {
        $("text").value ||= text;
        grow();
        return problem(e);
      }
      ui.pending = { text, pictures, tab: handed()?.id }; // So it begins something new.
    }
  }
  await remember();
  const m = model();
  if (!m) {
    draw();
    return openModels("Choose the model that does the work.");
  }
  ui.pending ||= { text, pictures: ui.pictures, tab: handed()?.id };
  ui.pending.model = m;
  clear();
  if (!agreed(m)) return void ((ui.waiting = "provider"), draw());
  if (mode() === "auto" && !ui.allSites && !ui.settings.askedAll) return void ((ui.waiting = "sites"), draw());
  const p = ui.pending;
  ui.pending = null;
  const seen = toldOf(m, info()?.reviewer);
  if (seen !== ui.settings.told) save({ told: seen });
  try {
    await ask("start", {
      text: p.text, pictures: p.pictures, tabs: p.tab ? [p.tab] : [], windowId: ui.tab?.windowId, mode: ui.settings.mode,
      model: ui.model?.id, modelInfo: m, folder: ui.folder?.id,
    });
  } catch (e) {
    $("text").value = p.text;
    grow();
    problem(e);
  }
}
function clear() {
  $("text").value = "";
  ui.pictures = [];
  grow();
}
function problem(e) {
  ui.problem = e.message;
  draw();
}

// ---- drawing ----

/** Keeps elements whose content is the same, so that focus, selection and scrolling stay where they are. */
function put(parent, list) {
  const old = new Map([...parent.children].map((el) => [el.dataset.id, el]));
  let at = parent.firstElementChild;
  for (const { id, now, make } of list) {
    let el = old.get(id);
    if (!el || el.dataset.now !== now) {
      const fresh = make();
      fresh.dataset.id = id;
      fresh.dataset.now = now;
      if (el === at) at = el?.nextElementSibling ?? null;
      el?.remove();
      el = fresh;
    }
    if (el === at) at = at.nextElementSibling;
    else parent.insertBefore(el, at);
    old.delete(id);
  }
  for (const el of old.values()) el.remove();
}

function itemRow(it, isNow) {
  switch (it.kind) {
    case "user":
      return h("div", { class: "me", dir: "auto" }, h("span", { class: "", "aria-label": "You" }), it.text, it.pictures ? h("small", { class: "quiet" }, `\n${it.pictures} picture${it.pictures > 1 ? "s" : ""}`) : null);
    case "text":
      return h("div", { class: "say" }, rich(it.text));
    case "step": {
      const bad = it.ok === false;
      return h("div", { class: `step${isNow ? " now" : ""}${bad ? " bad" : ""}` },
        isNow ? h("span", { class: "dot" }) : icon(bad || it.cut ? "cross" : "check"),
        h("div", { dir: "auto" }, h("span", {}, stepTitle(it.title)), bad && it.summary && h("small", {}, it.summary)));
    }
    case "picture":
      return pictures[it.id] ? h("img", { class: "shot", src: pictures[it.id], alt: "Picture of the page" }) : h("div", { class: "quiet" }, "Picture of the page");
    default:
      return h("div", { class: "quiet" }, it.text);
  }
}
/** Names of files and code stand between backticks. */
const stepTitle = (t) => String(t).split(/`([^`]+)`/).map((part, i) => (i % 2 ? h("code", {}, part) : part));

function endRow(s) {
  if (s.state === "finished") {
    const text = { passed: "Done. The project’s check passed.", builds: "Done. The project builds.", failing: "Finished, but the project’s check still fails." }[s.outcome] || "Done";
    return h("div", { class: "quiet end" }, s.outcome === "failing" ? null : icon("check"), text);
  }
  if (s.state === "stopped") return h("div", { class: "quiet" }, s.problem || "Stopped. What was already sent cannot be taken back.");
  if (s.state === "failed") {
    if (s.code === "lost" && gone()) return null; // The card below says why.
    const [title, text, label] = taskProblem(s.code, s.problem, s.model);
    const act = {
      "Go on": () => ((ui.pending = { text: "Go on.", pictures: [] }), go()), "New conversation": fresh,
      "Choose another model": () => openModels(), "Set up models": () => to("models"),
    }[label];
    return h("section", { class: "card", role: "alert" }, h("h3", {}, title), h("p", {}, stepTitle(text)), buttons([[label, act, "first"]]));
  }
  return null;
}

function drawItems(s) {
  const all = s?.items || [];
  const showSteps = ui.settings.showSteps;
  const rows = [];
  let hidden = 0;
  const flush = (now) => {
    if (hidden) {
      const n = hidden;
      rows.push({ id: `n${rows.length}`, now: `${n}${now}`, make: () => h("div", { class: "quiet" }, `${n} step${n === 1 ? "" : "s"}`) });
    }
    hidden = 0;
  };
  const lastStep = all.findLast((i) => i.kind === "step");
  for (const it of all) {
    const isNow = it.kind === "step" && !it.done && s.state === "working";
    if (it.kind === "step" && !showSteps && !(it === lastStep && isNow) && it.ok !== false) {
      hidden++;
      continue;
    }
    if (it.kind === "picture" && !showSteps) continue;
    flush("");
    rows.push({ id: `${s.id} ${it.id}`, now: JSON.stringify([it.text, it.title, it.done, it.ok, it.cut, isNow]), make: () => itemRow(it, isNow) });
  }
  flush("");
  const busy = s?.state === "working" && !s.asks.length && (!lastStep || lastStep.done) && !(all.at(-1)?.kind === "text" && !all.at(-1).done);
  if (busy) rows.push({ id: "busy", now: "", make: () => h("div", { class: "step now" }, h("span", { class: "dot" }), "Thinking") });
  const end = s && all.length && !working() ? endRow(s) : null;
  if (end) rows.push({ id: "end", now: `${s.state} ${s.outcome} ${s.problem} ${s.code}`, make: () => end });
  if (s?.terminal && s.needsUser) {
    rows.push({ id: "go-on", now: "", make: () => h("section", { class: "card" }, h("h3", {}, "You stopped this session"), h("p", {}, "It cannot use the browser until you allow it again."), buttons([["Let it go on", () => ask("goOn"), "first"]])) });
  }
  put($("items"), rows);
}

function suggestions() {
  const t = handed();
  const own = t && /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(t.url);
  const list = own ? ["Test this page and fix what breaks", "Find errors on this page"]
    : t ? ["Summarise this page", "Find something on this website", "Fill in this form for me"]
    : ["Compare prices for something", "Collect facts from a few websites", "Fill in a form for me"];
  return ui.settings.openTabs ? [...list, "Compare my open tabs"] : list;
}

/** Why nothing can be done now, or null. */
function trouble() {
  const { state, problem: why } = ui.view.host;
  const again = buttons([["Check again", () => ask("connect"), "first"]]);
  if (state === "version") {
    return why === "extension"
      ? h("section", { class: "card" }, h("h3", {}, "Update this extension"), h("p", {}, "Touchdown on this computer is newer than the extension. Chrome updates it by itself, usually within a day. To do it now, open chrome://extensions, switch on Developer mode and press Update."), again)
      : h("section", { class: "card" }, h("h3", {}, "Update Touchdown"), h("p", {}, "This extension needs a newer Touchdown on this computer. Run this in a terminal:"), command("touchdown update"), again);
  }
  if (gone() || (state === "lost" && !away)) return h("section", { class: "card", role: "alert" }, h("h3", {}, "Touchdown is not running"), h("p", {}, "It is started again by itself. Nothing is repeated without you."), again);
  return null;
}

function drawBars() {
  const list = [];
  if (ui.settings.full) {
    list.push({ id: "full", now: "", make: () => h("div", { class: "bar full" }, h("span", {}, "Full access is on"), h("button", { type: "button", onclick: () => save({ full: null }) }, "Turn off")) });
  }
  // The box with its Stop is only there in the conversation itself. Everywhere else each task has its own Stop.
  const own = ui.screen !== "talk" && working() ? [{ ...session(), asks: session().asks.length, site: "" }] : [];
  const tasks = [...own, ...ui.view.others];
  const named = (o) => `${o.terminal ? "In a terminal: " : ""}${o.title || "Another task"}`;
  for (const o of tasks) {
    const isTwin = o.site && tasks.some((x) => x !== o && named(x) === named(o));
    const name = isTwin ? `${named(o)}, ${siteName(o.site)}` : named(o);
    const show = async () => {
      if (ui.screen !== "talk") to("talk");
      await ask("show", { session: o.id });
    };
    const stop = () => {
      ask("stop", { session: o.id });
      // This button goes away now, and the keyboard would be nowhere.
      $(ui.screen === "talk" ? "talk" : "other").focus();
    };
    const busy = o.state === "working" || o.asks > 0;
    list.push({ id: o.id, now: JSON.stringify([name, busy]), make: () => h("div", { class: "bar task", role: "group", "aria-label": name },
      h("button", { type: "button", class: "show", onclick: show }, h("i", { class: "spot" }), h("span", { title: name }, name), h("b", {})),
      busy && h("button", { type: "button", class: "go stop", "aria-label": `Stop: ${name}`, title: "Stop", onclick: stop }, icon("stop"))) });
  }
  const m = model();
  const second = info()?.reviewer;
  if (ui.screen === "talk" && ui.settings.consent && m && !stage() && ui.settings.told !== toldOf(m, second) && agreed(m)) {
    const where = goesTo(m, second);
    list.push({ id: "told", now: where.text, make: () => h("div", { class: "bar" }, h("span", {}, where.text, where.link && [" ", h("a", { href: where.link, target: "_blank", rel: "noopener noreferrer" }, "Privacy terms")]), h("button", { type: "button", onclick: () => save({ told: toldOf(m, second) }) }, "OK")) });
  }
  put($("bars"), list);
  // Only the word changes when a question comes, so that a press on Stop at this moment is not lost.
  for (const o of tasks) {
    const word = [...$("bars").children].find((el) => el.dataset.id === o.id).querySelector("b");
    const now = o.asks ? "Needs you" : "Show";
    if (word.textContent !== now) word.textContent = now;
  }
}

/**
 * A website in the line above the box. Its owner stands at the end of the name, so a long one loses its beginning
 * (panel.css): `mail.example.com.evil.example` must not look like mail.example.com. `small` gives way first.
 */
const siteLine = (name, small) =>
  h("span", { class: "site", title: name }, h("span", { class: "name" }, h("bdi", { dir: "ltr" }, name)), small && h("small", {}, small));

function drawBox() {
  const s = session();
  const t = handed();
  const chips = [];
  const chip = (id, label, remove, drop, small, isSite) => ({ id, now: `${label} ${small}`, make: () => h("div", { class: "chip" }, h("i"), isSite ? siteLine(label, small) : h("span", {}, label), h("button", { type: "button", class: "icon", "aria-label": `${remove}: ${label}`, title: remove, onclick: drop }, icon("cross"))) });
  if (t) chips.push(chip(`tab ${t.id}`, siteName(siteOf(t.url)), "Do not hand over this tab", () => ((ui.dropped = t.id), draw()), "Works here, in this tab", true));
  const front = s?.tabs.find((x) => x.id === ui.tab?.id);
  if (front && usable(ui.tab)) chips.push(chip(`own ${front.name}`, siteName(siteOf(ui.tab.url)), "Take this tab back", () => ask("takeBack", { tab: front.name }), working() ? "Works here, in this tab" : "", true));
  // Its own tabs stay in the background until the user wants to see one.
  const hidden = s?.tabs.find((x) => x.now && x.id !== ui.tab?.id);
  if (hidden) {
    const name = hidden.site ? siteName(hidden.site) : "a new tab";
    const small = hidden.slow && working() ? "May stand still until you show it" : working() ? "Works in the background" : "";
    chips.push({ id: "hidden", now: `${name} ${small} ${hidden.name}`, make: () => h("div", { class: "chip" }, h("i"), siteLine(name, small), h("button", { type: "button", class: "text", onclick: () => ask("showTab", { tab: hidden.name }) }, "Show tab")) });
  }
  if (ui.folder && !s) chips.push(chip("folder", ui.folder.name, "Leave out this folder", () => ((ui.folder = null), draw())));
  if (s?.folder) chips.push({ id: "in", now: s.folder.name, make: () => h("div", { class: "chip", title: s.folder.path }, h("i"), h("span", {}, s.folder.name)) });
  ui.pictures.forEach((p, i) => chips.push(chip(`picture ${p.key}`, p.name, "Remove", () => (ui.pictures.splice(i, 1), draw()))));
  put($("chips"), chips);

  const asks = s?.asks.length > 0;
  const label = asks ? "Or say what to change" : working() ? "Add something" : s?.items.length ? "What next?" : "Describe a task";
  const text = $("text");
  text.placeholder = label;
  text.setAttribute("aria-label", label);
  const closed = s?.terminal === true;
  text.disabled = closed && !asks;
  if (closed && !asks) text.placeholder = "This session is in a terminal. Write there.";
  $("plus-button").disabled = closed;
  $("mode-button").disabled = closed;
  $("model-button").disabled = closed;

  const word = { plan: "Plan", ask: "Ask", auto: "Auto" }[mode()];
  $("mode-button").replaceChildren(h("span", {}, word), icon("down"));
  $("mode-button").setAttribute("aria-label", `Mode: ${word}`);
  const m = model();
  $("model-button").replaceChildren(h("span", {}, m ? m.name : "Choose a model", m && h("small", {}, placeOf(m))), icon("down"));
  $("model-button").setAttribute("aria-label", m ? `Model: ${m.name}, ${placeOf(m)}` : "Choose a model");
  $("model-button").title = m ? `${m.name}, ${placeOf(m)}` : "";
  const busy = working() || (closed && s.state === "working");
  $("stop-button").hidden = !busy;
  $("send-button").hidden = busy && !text.value.trim();
}

async function agree(m) {
  const { providers } = await chrome.storage.local.get("providers");
  await save({ providers: { ...providers, [m.provider]: PROVIDER_TEXT }, told: m.provider });
  ui.settings = await load();
  draw();
}

/** What is still missing before the first task: connect, consent, provider, its own yes, reviewer. What is done is skipped. */
function stage() {
  const { state } = ui.view.host;
  // While it looks again by itself, the screen stays as it is.
  if (state === "missing") {
    if (!ui.missing) resetSetup();
    ui.missing = true;
  }
  else if (state !== "connecting") ui.missing = false;
  if (ui.missing && !session()?.items.length) return "connect";
  if (state === "version") return null;
  if (!ui.settings.consent) return info() || gone() || state === "lost" ? "consent" : "wait";
  if (!info()) return null;
  if (!info().signed_in) return "provider";
  // Some providers need a yes of their own. Later, a card asks for it before the first task.
  if (model() && !agreed(model()) && !session() && !ui.later) return "yes";
  if (!info().reviewer && !ui.settings.reviewerAsked && mode() === "auto" && !session()) return hasReviewers();
  return null;
}
const SCREENS = {
  connect: [connectScreen, connectKey], consent: [() => consentScreen(model(), info()?.reviewer), () => JSON.stringify([model(), info()?.reviewer])],
  provider: [() => providersScreen(true), providersKey],
  yes: [() => yesScreen(() => agree(model()), () => ((ui.later = true), draw(), openModels())), () => "yes"], reviewer: [reviewerScreen, reviewersKey],
};
/** After a provider was set up with several models, the user picks one. */
export function pickModel() {
  ui.pick = true;
  draw();
}

export function draw() {
  if (!ui.view || !ui.settings) return;
  const talk = ui.screen === "talk";
  const step = stage();
  const first = step !== null;
  $("talk").hidden = !talk;
  $("other").hidden = talk;
  $("back-button").hidden = talk;
  $("title-ball").toggleAttribute("hidden", !talk);
  $("title").textContent = talk ? "Touchdown" : { past: "Past conversations", settings: "Settings", advanced: "Advanced", models: "Models" }[ui.screen];
  $("new-button").hidden = !talk || first;
  $("settings-button").hidden = !talk || first;
  $("foot").hidden = talk || ui.screen === "past";
  drawBars();
  if (!talk) {
    $("box").hidden = true;
    ({ settings: drawSettings, advanced: drawAdvanced, models: drawModels })[ui.screen]?.($("other"), $("foot"));
    return;
  }

  const s = session();
  if (info()) remember();
  const bad = first ? null : trouble();
  const connecting = !info() && !bad;
  const atEnd = $("talk").scrollHeight - $("talk").scrollTop - $("talk").clientHeight < 60;
  const own = first ? [] : ownCards();
  if (!first && ui.pick) {
    ui.pick = false;
    if (!model()) setTimeout(() => openModels("Choose the model that does the work."));
  }
  const waits = ui.pending ? [{ id: "pending", now: ui.pending.text, make: () => h("div", { class: "me", dir: "auto" }, ui.pending.text) }] : [];
  $("empty").hidden = first || Boolean(s?.items.length || own.length || bad || s?.asks.length || waits.length);
  const wasHidden = $("box").hidden;
  $("box").hidden = first || (Boolean(bad) && !s?.items.length) || connecting;
  // One can write at once, unless something else is being used already.
  if (wasHidden && !$("box").hidden && document.activeElement === document.body) $("text").focus({ preventScroll: true });
  if (first) {
    const [make, key] = SCREENS[step] || [];
    put($("items"), make ? [{ id: `first-${step}`, now: key(), make }] : []);
    put($("cards"), []);
  } else {
    drawItems(s);
    const cards = [
      ...waits,
      ...own.map((el) => ({ id: el.dataset.id, now: el.textContent, make: () => el })),
      ...(bad ? [{ id: "trouble", now: bad.textContent, make: () => bad }] : []),
      ...(s?.asks || []).map((q) => ({ id: `ask-${s.id}-${q.id}`, now: "", make: () => questionCard(s, q) })),
    ];
    put($("cards"), cards);
  }
  const list = suggestions();
  if ($("suggestions").dataset.now !== list.join("\n")) {
    $("suggestions").dataset.now = list.join("\n");
    $("suggestions").replaceChildren(...list.map((text) => h("button", { type: "button", class: "suggestion", onclick: () => (($("text").value = text), grow(), $("text").focus(), draw()) }, text)));
  }
  drawBox();
  if (first) return;
  if (atEnd || s?.asks.length || own.length) $("talk").scrollTop = $("talk").scrollHeight;
}

const HOME = { advanced: "settings", models: "settings" };
export function to(screen) {
  forgetKey();
  if (inProvider()) leaveProvider();
  if (screen === "models") resetSetup();
  ui.screen = screen;
  $("other").replaceChildren();
  delete $("other").dataset.now;
  draw();
  (screen === "talk" ? $("text") : $("other")).focus();
}

// ---- menus ----

let opener = null;
export function menu(button, entries) {
  const box = $("menu");
  box.replaceChildren(...entries.filter(Boolean).map((e) => {
    if (e.head) return h("h4", { role: "presentation" }, e.head);
    if (e.note) return h("p", { role: "presentation" }, e.note);
    return h("button", { type: "button", role: e.on === undefined ? "menuitem" : "menuitemradio", ...(e.on === undefined ? {} : { "aria-checked": String(e.on) }), onclick: () => {
      box.hidePopover();
      e.act();
    } }, h("span", {}, e.label, e.small && h("small", {}, e.small)), e.on ? icon("check") : null);
  }));
  // A long list gets a field to search in.
  if (entries.length > 12) {
    const find = h("input", { type: "search", "aria-label": "Search in this list", placeholder: "Search", oninput: () => {
      for (const b of box.querySelectorAll("button")) b.hidden = !b.textContent.toLowerCase().includes(find.value.trim().toLowerCase());
    } });
    box.prepend(find);
  }
  opener = button;
  if (!box.matches(":popover-open")) box.showPopover();
  const at = button.getBoundingClientRect();
  const size = box.getBoundingClientRect();
  box.style.left = `${Math.max(14, Math.min(at.left, innerWidth - size.width - 14))}px`;
  box.style.top = `${Math.max(8, at.top - size.height - 6)}px`;
  (box.querySelector("input") || box.querySelector("[aria-checked=true]") || box.querySelector("button"))?.focus();
}
$("menu").addEventListener("keydown", (e) => {
  const all = [...$("menu").querySelectorAll("button:not([hidden])")];
  const i = all.indexOf(document.activeElement);
  if (document.activeElement.matches("input") && /^(Home|End)$/.test(e.key)) return;
  const next = { ArrowDown: i + 1, ArrowUp: i - 1, Home: 0, End: all.length - 1 }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  all.at(next % all.length)?.focus();
});
$("menu").addEventListener("toggle", (e) => {
  opener?.setAttribute("aria-expanded", String(e.newState === "open"));
  if (e.newState === "closed" && $("menu").contains(document.activeElement)) opener?.focus();
});

$("mode-button").addEventListener("click", () => {
  const pick = (m) => async () => {
    await save({ mode: m });
    if (session()) await ask("set", { mode: m }).catch(problem);
    draw();
  };
  const now = mode();
  menu($("mode-button"), [
    { label: "Plan", small: "Only reads and plans", on: now === "plan", act: pick("plan") },
    { label: "Ask", small: "Asks before each change", on: now === "ask", act: pick("ask") },
    { label: "Auto", small: ui.settings.full ? "Works alone. Full access: hardly ever asks" : "Works alone, asks before risky things", on: now === "auto", act: pick("auto") },
  ]);
});

async function openModels(why) {
  const button = $("model-button");
  menu(button, [{ note: "One moment" }]);
  let models;
  try {
    ({ models } = await ask("models"));
  } catch (e) {
    return menu(button, [{ note: e.message }]);
  }
  const now = model();
  menu(button, [
    why ? { note: why } : null,
    ...models.map((m) => ({ label: m.name, small: placeOf(m), on: m.id === now?.id, act: async () => {
      ui.model = m;
      await save({ model: m.id });
      if (session()) await ask("set", { model: m.id }).catch(problem);
      if (ui.pending) go();
      else draw();
    } })),
    models.length ? { label: "Set up models", act: () => to("models") } : { note: "No model yet. Set one up in the settings, under Models." },
  ]);
}
$("model-button").addEventListener("click", () => openModels());

$("plus-button").addEventListener("click", () => {
  const s = session();
  const folders = info()?.folders || [];
  menu($("plus-button"), [
    ui.dropped && usable(ui.tab) ? { label: "Hand over this tab", small: siteName(siteOf(ui.tab.url)), act: () => ((ui.dropped = null), draw()) } : null,
    { label: "Add a picture", act: () => $("picture").click() },
    s?.folder ? null : { label: "Work in a folder", small: s ? "Starts a new conversation" : "Reads and changes files there", act: () => chooseFolder() },
    ...(s?.folder ? [] : folders.slice(0, 4).map((f) => ({ label: f.name, small: f.path, act: () => useFolder(f) }))),
    { label: "Past conversations", act: () => (to("past"), drawPast($("other"))) },
  ]);
});
async function useFolder(f) {
  if (session()) await ask("fresh");
  ui.folder = f;
  draw();
}
async function chooseFolder(path) {
  try {
    const { folder } = await ask("folder", { path });
    if (folder) await useFolder(folder);
  } catch (e) {
    if (e.code !== "no_dialog") return problem(e);
    // No dialog on this computer, so the path is typed.
    const input = h("input", { type: "text", "aria-label": "Path of the folder", placeholder: "/home/you/project" });
    const row = h("form", { class: "command", onsubmit: (ev) => (ev.preventDefault(), row.remove(), chooseFolder(input.value.trim())) }, input, h("button", {}, "Use"));
    $("cards").append(row);
    input.focus();
  }
}

// ---- the box ----

const text = $("text");
function grow() {
  text.style.height = "auto";
  text.style.height = `${text.scrollHeight}px`;
}
text.addEventListener("input", () => (grow(), drawBox()));
text.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (e.isTrusted) go();
});
$("box").addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.isTrusted) go();
});
$("stop-button").addEventListener("click", () => ask("stop"));

async function addPictures(files) {
  for (const f of files) {
    if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type) || f.size > 5e6) {
      problem(new Error("Only pictures up to 5 MB fit here."));
      continue;
    }
    const data = await new Promise((done) => {
      const r = new FileReader();
      r.onload = () => done(r.result.split(",")[1]);
      r.readAsDataURL(f);
    });
    ui.pictures.push({ type: f.type, data, name: f.name || "Picture", key: `${Date.now()} ${ui.pictures.length}` });
  }
  draw();
}
$("picture").addEventListener("change", (e) => (addPictures([...e.target.files]), (e.target.value = "")));
text.addEventListener("paste", (e) => {
  const files = [...e.clipboardData.files];
  if (files.length) e.preventDefault(), addPictures(files);
});

$("settings-button").addEventListener("click", () => to("settings"));
const back = () => (ui.screen === "models" && inProvider() ? (forgetKey(), leaveProvider()) : to(HOME[ui.screen] || "talk"));
$("back-button").addEventListener("click", back);
async function fresh() {
  Object.assign(ui, { pending: null, waiting: null, problem: "", folder: null });
  await ask("fresh");
  text.focus();
}
$("new-button").addEventListener("click", fresh);
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && ui.screen !== "talk" && !document.querySelector(":popover-open")) back();
});

// ---- start ----

ui.settings = await load();
ui.allSites = await hasAllSites();
onChange(async (now) => {
  ui.settings = now;
  ui.allSites = await hasAllSites();
  draw();
  look();
});
for (const e of [chrome.permissions.onAdded, chrome.permissions.onRemoved]) {
  e.addListener(async () => {
    ui.allSites = await hasAllSites();
    look();
  });
}
chrome.tabs.onActivated.addListener(look);
chrome.tabs.onUpdated.addListener((id, change) => id === ui.tab?.id && (change.url || change.status) && look());
connect();
look();
// Somebody who has just installed Touchdown need not press anything here.
setInterval(() => ui.missing && document.visibilityState === "visible" && ask("connect").catch(() => {}), 3000);
