// The way from nothing to the first task: connect Touchdown, agree, choose a provider, choose who checks. One thing
// at a time, and what is done is skipped. The list of providers is also in the settings, under "Models".
//
// A key is read from its field only when the user presses the button, goes to the worker in that one message, and is
// cleared from the field at the same moment. It is in no variable that stays, in no storage and in nothing drawn.
import { h, icon } from "./dom.js";
import { ui, ask, draw, buttons, pickModel } from "./panel.js";
import { save } from "../src/store.js";
import { asksFirst, whereTo, goesToProvider, isHere, placeOf, toldOf, providerProblem, TENSORFACTORY, CONSENT, CONSENT_TEXT } from "../src/words.js";

const PRIVACY = "https://github.com/deepvariance/touchdown/blob/main/docs/chrome-privacy.md";
const SOURCE = "https://github.com/deepvariance/touchdown";
const system = navigator.userAgentData?.platform || navigator.platform || "";
const isLinux = /linux/i.test(system);
const WAYS = { npm: "npm install -g @deepvariance/touchdown", Homebrew: "brew install deepvariance/tap/touchdown" };

const state = { way: "npm", list: null, loading: false, open: null, busy: "", problem: null, tested: null, reviewers: null, work: null };
export const OTHER = { id: "other", name: "Another server", how: ["address", "key"], state: "none", removable: false };

const out = (label, href) => h("a", { href, target: "_blank", rel: "noopener noreferrer" }, label);

export function command(text) {
  const button = h("button", { type: "button", "aria-label": `Copy: ${text}`, onclick: async () => {
    const ok = await navigator.clipboard.writeText(text).then(() => true, () => false);
    button.textContent = ok ? "Copied" : "Select it";
  } }, "Copy");
  return h("div", { class: "command" }, h("code", {}, text), button);
}

// ---- 1: is Touchdown there? ----

export function connectScreen() {
  if (/win|cros|chrome ?os|android/i.test(system) && !/darwin/i.test(system)) {
    return h("section", { class: "first-screen" }, icon("ball"), h("h2", {}, "Not on this computer yet"),
      h("p", {}, "Touchdown for Chrome runs on macOS and Linux. It does not run on Windows or ChromeOS yet."), h("p", { class: "where" }, out("Follow the project", SOURCE)));
  }
  const ways = h("div", { class: "ways", role: "group", "aria-label": "How to install" }, Object.keys(WAYS).map((w) =>
    h("button", { type: "button", "aria-pressed": String(w === state.way), onclick: () => ((state.way = w), draw()) }, w)));
  return h("section", { class: "first-screen" }, icon("ball"), h("h2", {}, "Connect Touchdown"),
    h("p", {}, "The work is done by a free program on this computer. Paste this into a terminal:"),
    ways, command(`${WAYS[state.way]} && touchdown chrome`),
    h("p", { class: "where" }, "Already installed? Then only this:"), command("touchdown chrome"),
    isLinux && h("p", { class: "where" }, "On Linux it also needs ", h("code", {}, "bubblewrap"), ", from your package manager."),
    h("p", { class: "where waiting", role: "status" }, h("span", { class: "dot" }), "Waiting for Touchdown. This goes on by itself."),
    buttons([["Check again", () => ask("connect"), ""]]),
    h("p", { class: "where" }, out("What is Touchdown?", SOURCE)));
}
export const connectKey = () => state.way;

// ---- 2: what is read, and where it goes ----

export function consentScreen(model, second) {
  const where = whereTo(model, second);
  return h("section", { class: "first-screen" }, icon("ball"), h("h2", {}, CONSENT.title),
    h("div", { class: "points" }, [...CONSENT.lines, ["Where it goes", where.text]].map(([b, text]) => h("div", {}, h("b", {}, b), h("p", {}, text)))),
    where.link && h("p", { class: "where" }, out(`Privacy at ${where.at}`, where.link)),
    buttons([[CONSENT.button, () => save({ consent: { agreed: CONSENT_TEXT }, told: model ? toldOf(model, second) : "" }), "first"]]),
    h("p", { class: "where" }, out("Privacy of this extension", PRIVACY)));
}

// ---- 3: providers ----

export async function loadProviders() {
  if (state.loading) return;
  state.loading = true;
  try {
    state.list = (await ask("providerList")).providers;
  } catch (e) {
    state.problem = { text: e.message };
    state.list ||= [];
  }
  state.loading = false;
  draw();
}
/** Forgets what was loaded, for example after Touchdown was started again. */
export function resetSetup() {
  Object.assign(state, { list: null, open: null, busy: "", problem: null, tested: null, reviewers: null, work: null });
}
const change = (values) => (Object.assign(state, values), draw());
export const inProvider = () => state.open !== null;
export const leaveProvider = () => {
  if (state.busy === "sign_in") ask("cancelSignIn", { provider: state.open }).catch(() => {});
  change({ open: null, busy: "", problem: null, tested: null, work: null });
};
/** The code of the sign-in that the view waits for. One that was left no longer counts. */
const codeOf = (id) => (state.busy === "sign_in" && ui.view?.signIn?.provider === id ? ui.view.signIn.code : "");
// Only what is seen. A view that is built again takes no press for a moment and loses what was typed.
export const providersKey = () => JSON.stringify([state.open, state.busy, state.problem, state.tested, state.open === null ? state.list : state.list?.find((p) => p.id === state.open), codeOf(state.open), ui.settings.providers, ui.view.host.info?.reviewer]);

/** The server is meant to be on this computer. That says nothing about where its models run. */
const isLocal = (p) => p.running !== undefined || isHere(p.address);
function note(p) {
  if (p.state === "ready") return p.from === "environment" ? "Set up, from a variable of your terminal" : p.from === "shared" ? "Set up, shared with other programs" : "Set up";
  if (p.running === true) return "Runs on this computer now";
  if (isLocal(p)) return "On this computer, not started";
  return "";
}

/** The list, or one provider of it. `first` is the first start, which has a title of its own. */
export function providersScreen(first) {
  const p = state.open === "other" ? state.list?.find((x) => x.id === "other") || OTHER : state.list?.find((x) => x.id === state.open);
  if (p) return providerScreen(p, first);
  if (!state.list) {
    loadProviders();
    return h("p", { class: "note", role: "status" }, "One moment");
  }
  const all = state.list.some((x) => x.id === "other") ? state.list : [...state.list, OTHER];
  // What runs here already needs no key, so it stands before what is not set up.
  const rank = (x) => (x.state === "ready" ? 0 : x.running ? 1 : 2);
  return h("section", { class: first ? "first-screen list" : "" },
    first && [icon("ball"), h("h2", {}, "Choose your model provider"), h("p", {}, "It does the thinking. You need an account there, or a model on this computer.")],
    state.problem && h("p", { class: "bad", role: "alert" }, state.problem.text || providerProblem(state.problem.code, "Touchdown")),
    h("div", { class: "rows" }, [...all].sort((a, b) => rank(a) - rank(b)).map((x) =>
      h("button", { type: "button", class: "set", onclick: () => change({ open: x.id, problem: null, tested: null }) },
        h("div", {}, h("b", {}, x.name), note(x) && h("small", {}, note(x))), icon("next")))));
}

function providerScreen(p, first) {
  const has = (how) => p.how.includes(how);
  const field = (label, input, below) => h("label", { class: "field" }, h("span", {}, label), input, below);
  // `off` keeps Chrome from offering to fill or keep it, and the others tell the same to password managers.
  const key = !has("key") ? null : h("input", { type: "password", id: "key", autocomplete: "off", spellcheck: "false", autocapitalize: "off", "data-1p-ignore": "", "data-lpignore": "true", "data-bwignore": "", "aria-describedby": "provider-result" });
  const address = !has("address") ? null : h("input", { type: "url", id: "address", autocomplete: "off", spellcheck: "false", value: p.address || "", placeholder: "http://localhost:1234" });
  const keyFor = isLocal(p) || p.id === "other" ? "Key, if it needs one" : "Key";

  /** What was left or started again changes nothing any more when it ends, apart from the list. */
  const finish = (work) => ((state.work = work), work.then(async (r) => {
    // The list tells the new state, and the first start goes on by itself as soon as a model can be used.
    await loadProviders();
    if (state.work !== work) return pickModel();
    change({ busy: "", problem: null, tested: r?.models?.length ?? null, ...(r?.provider?.id ? { open: r.provider.id } : {}) });
    pickModel();
  }, (e) => state.work === work && change({ busy: "", problem: e.code === "cancelled" ? null : { code: e.code } })));

  const send = () => {
    const values = { provider: p.id, ...(key?.value.trim() ? { key: key.value.trim() } : {}), ...(address?.value.trim() ? { address: address.value.trim() } : {}) };
    if (key) key.value = "";
    if (!values.key && key && !address) return change({ problem: { code: "empty" } });
    const work = ask("providerAdd", values);
    delete values.key;
    change({ busy: "add", problem: null, tested: null });
    finish(work);
  };
  const signIn = () => {
    const work = ask("signIn", { provider: p.id, windowId: ui.tab?.windowId });
    change({ busy: "sign_in", problem: null, tested: null });
    finish(work);
  };
  const enter = (e) => {
    if (e.key === "Enter" && e.isTrusted) e.preventDefault(), send();
  };
  for (const input of [key, address]) input && input.addEventListener("keydown", enter);

  const waiting = state.busy === "sign_in";
  const code = codeOf(p.id);
  const ready = p.state === "ready";
  const where = goesToProvider(p, ui.view.host.info?.reviewer);
  return h("section", { class: "provider" },
    first && h("button", { type: "button", class: "line back", onclick: leaveProvider }, icon("back"), "All providers"),
    h("h2", {}, p.name), h("p", { class: "note" }, where.text, where.link && [" ", out("Privacy", where.link)]),
    ready && h("p", { class: "good" }, icon("check"), state.tested ? `It works. ${state.tested} model${state.tested === 1 ? "" : "s"}.` : note(p)),
    waiting ? h("div", { role: "status" },
      code ? [h("p", {}, "Check that the page shows the same code:"), h("p", { class: "code" }, code)] : h("p", {}, "Sign in on the page that has opened. This goes on by itself."),
      buttons([["Cancel", leaveProvider, ""]])) : [
      has("browser") && buttons([[ready ? "Sign in again" : "Sign in on its website", signIn, ready ? "" : "first"]]),
      has("browser") && (key || address) && h("p", { class: "or" }, "or"),
      address && field("Address", address, isLocal(p) && p.running === false ? h("small", {}, `Start ${p.name} first. This is its usual address.`) : null),
      key && field(keyFor, key, p.key_page && /^https:\/\//.test(p.key_page) ? h("small", {}, out("Get a key", p.key_page)) : null),
      (key || address) && buttons([[state.busy === "add" ? "Testing" : ready ? "Save a new one and test" : "Save and test", state.busy ? () => {} : send, has("browser") || ready ? "" : "first"]]),
      ready && buttons([
        ["Test again", () => (finish(ask("providerTest", { provider: p.id })), change({ busy: "test", problem: null, tested: null })), ""],
        p.removable ? ["Remove", () => ask("providerRemove", { provider: p.id }).then(async () => (await loadProviders(), change({ open: null })), (e) => change({ problem: { code: e.code } })), ""] : null,
      ].filter(Boolean)),
      ready && p.from === "environment" && h("p", { class: "note" }, "This key comes from a variable of your terminal. It can be removed only there."),
      ready && p.from === "shared" && h("p", { class: "note" }, "Other programs use this sign-in too, so it is not removed here."),
    ],
    h("p", { id: "provider-result", class: state.problem ? "bad" : "note", role: state.problem ? "alert" : "status" }, state.problem ? providerProblem(state.problem.code, p.name, isLocal(p)) : state.busy === "add" || state.busy === "test" ? "One moment" : ""));
}

/** The field is empty before anything else can look at the page again. */
export function forgetKey() {
  const key = document.getElementById("key");
  if (key) key.value = "";
}
addEventListener("pagehide", forgetKey);

// ---- 4: the own yes that some providers need ----

export function yesScreen(yes, no) {
  return h("section", { class: "first-screen" }, icon("ball"), h("h2", {}, TENSORFACTORY.title), h("p", {}, TENSORFACTORY.text),
    h("p", { class: "where" }, out(`Privacy at ${TENSORFACTORY.name}`, TENSORFACTORY.privacy)),
    buttons([[TENSORFACTORY.yes, yes, "first"], [TENSORFACTORY.no, no, ""]]));
}

// ---- 5: who checks risky steps ----

export async function loadReviewers() {
  if (state.reviewers) return;
  state.reviewers = [];
  await ask("models").then((r) => (state.reviewers = r.reviewers || []), () => {});
  draw();
}
const usable = () => (state.reviewers || []).filter((m) => !asksFirst(m) || ui.settings.providers.includes(m.provider));
/** Nobody is asked to choose from an empty list. The question comes once there is somebody to choose. */
export function hasReviewers() {
  loadReviewers();
  return usable().length ? "reviewer" : null;
}
export const reviewersKey = () => JSON.stringify([state.reviewers, ui.settings.providers]);
export function reviewerScreen() {
  const done = () => save({ reviewerAsked: true });
  return h("section", { class: "first-screen list" }, icon("ball"), h("h2", {}, "Who checks risky steps?"),
    h("p", {}, "Before Touchdown sends, deletes or changes something on its own, a second model looks at it and at part of the page. Choose a strong one that says no when something is odd."),
    h("div", { class: "rows" }, usable().map((m) => h("button", { type: "button", class: "set", onclick: async (e) => {
      if (!e.isTrusted) return;
      await ask("reviewer", { model: m.id }).then(done, (x) => ((ui.problem = x.message), draw()));
    } }, h("div", {}, h("b", {}, m.name), h("small", {}, m.local ? "On this computer" : placeOf(m))), icon("next")))),
    buttons([["Ask me instead", done, ""]]));
}
