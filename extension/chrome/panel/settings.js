// The settings and the list of past conversations. The switches write straight into the storage of this profile.
// The worker has no message that could change them, so nothing but a click here can.
import { h, icon } from "./dom.js";
import { ui, ask, draw, to, menu } from "./panel.js";
import { providersScreen, providersKey } from "./setup.js";
import { save, forgetSite, patternOf, ALL_SITES } from "../src/store.js";
import { siteName } from "../src/rules.js";
import { FULL, FULL_TEXT, PROVIDER_TEXT, TENSORFACTORY, asksFirst, placeOf } from "../src/words.js";

let asking = false;

function row(title, small, control) {
  const id = `set-${title.replace(/\W+/g, "-").toLowerCase()}`;
  control.setAttribute("aria-labelledby", id);
  return h("label", { class: "set" }, h("div", {}, h("b", { id }, title), small && h("small", {}, small)), control);
}
const flip = (title, small, on, act) =>
  row(title, small, h("input", { type: "checkbox", role: "switch", class: "switch", checked: on, onclick: (e) => e.isTrusted || e.preventDefault(), onchange: (e) => act(e.target) }));
const gone = (label, small, remove, act) => h("div", { class: "set" }, h("div", {}, h("b", {}, label), h("small", {}, small)), h("button", { type: "button", class: "icon", "aria-label": `${remove} ${label}`, title: remove, onclick: act }, icon("cross")));

function fullCard(main, foot) {
  const again = () => (delete main.dataset.now, drawSettings(main, foot));
  return h("section", { class: "card", role: "alertdialog", "aria-labelledby": "full-title" }, h("h3", { id: "full-title" }, FULL.title), h("p", {}, FULL.sentence), h("p", { class: "why" }, FULL.below),
    h("div", { class: "buttons" },
      h("button", { type: "button", class: "risk", onclick: async (e) => {
        if (!e.isTrusted) return;
        asking = false;
        // Chrome's own question comes first, because it needs this click.
        await chrome.permissions.request({ origins: ALL_SITES }).catch(() => false);
        await save({ full: { on: FULL_TEXT } });
      } }, FULL.button),
      h("button", { type: "button", onclick: () => ((asking = false), again()) }, "Leave it off")));
}

/** Draws a screen again only if something on it changed, and leaves focus and place where they were. */
function fill(main, now, make) {
  const key = JSON.stringify([ui.screen, now]);
  if (main.dataset.now === key) return;
  main.dataset.now = key;
  const focus = document.activeElement?.getAttribute("aria-labelledby");
  const top = main.scrollTop;
  main.replaceChildren(...make().filter(Boolean));
  main.scrollTop = top;
  if (focus) main.querySelector(`[aria-labelledby="${CSS.escape(focus)}"]`)?.focus();
}
const further = (title, small, screen) => h("button", { type: "button", class: "set", onclick: () => to(screen) }, h("div", {}, h("b", {}, title), small && h("small", {}, small)), icon("next"));

function drawFoot(foot) {
  const { state, info } = ui.view.host;
  const ok = state === "ready";
  foot.replaceChildren(h("span", { class: `spot${ok ? "" : " off"}` }), ok ? `Connected to Touchdown ${info?.touchdown || ""}` : "Not connected to Touchdown");
}

export function drawSettings(main, foot) {
  const s = ui.settings;
  const session = ui.view.session;
  const sites = Object.keys(s.sites);
  const model = session?.model || ui.model || ui.view.host.info?.model;
  fill(main, [s, ui.allSites, asking, model, session?.id, session?.sites], () => [
    further("Models", model ? `${model.name}, ${placeOf(model)}` : "Set one up", "models"),
    asking ? fullCard(main, foot) : flip("Full access", "Every website, and hardly any questions. A page could trick the agent into acting and sending as you.", s.full, (box) => {
      if (s.full) return save({ full: null });
      box.checked = false;
      asking = true;
      draw();
    }),
    flip("Use tabs I already have open", "Otherwise only its own tabs and the one you hand over", s.openTabs, () => save({ openTabs: !s.openTabs })),

    h("h4", {}, "Websites you allowed"),
    ui.allSites ? gone("All websites", "In Auto. It still asks before it uses a device or page in your own network.", "Take back", async () => {
      await chrome.permissions.remove({ origins: ALL_SITES });
      draw();
    }) : h("button", { type: "button", class: "line", onclick: () => chrome.permissions.request({ origins: ALL_SITES }) }, "Allow all websites in Auto"),
    ...sites.map((o) => gone(siteName(o), "Always", "Take back", async () => {
      await forgetSite(o);
      if (!ui.allSites) await chrome.permissions.remove({ origins: [patternOf(o)] }).catch(() => {});
    })),
    ...(session?.sites || []).filter((o) => !s.sites[o]).map((o) => gone(siteName(o), "In this conversation", "Take back", () => ask("forget", { origin: o }))),

    h("h4", {}, "Who may get your pages"),
    flip(TENSORFACTORY.name, TENSORFACTORY.text, s.providers.includes(TENSORFACTORY.name), async () => {
      const { providers } = await chrome.storage.local.get("providers");
      const on = s.providers.includes(TENSORFACTORY.name);
      await save({ providers: { ...providers, [TENSORFACTORY.name]: on ? 0 : PROVIDER_TEXT } });
    }),
    h("p", { class: "note" }, h("a", { href: TENSORFACTORY.privacy, target: "_blank", rel: "noopener noreferrer" }, "Its privacy terms"), ". Other providers get pages when you choose their models."),
    h("div", { class: "space" }),
    further("Advanced", "", "advanced"),
  ]);
  if (asking) main.querySelector("[role=alertdialog] button:last-child")?.focus();
  drawFoot(foot);
}

export function drawAdvanced(main, foot) {
  const s = ui.settings;
  const checks = ui.view.host.info?.reviewer;
  fill(main, [s, checks], () => [
    h("div", { class: "set" }, h("div", {}, h("b", { id: "set-checks" }, "Checks risky steps"), h("small", {}, checks ? `${checks.name}, ${placeOf(checks)}` : "Nobody. You are asked instead.")),
      h("button", { type: "button", class: "text", "aria-label": "Change who checks risky steps", "aria-haspopup": "menu", onclick: (e) => pickReviewer(e.currentTarget) }, "Change")),
    checks && asksFirst(checks) && !s.providers.includes(checks.provider) ? h("p", { class: "note" }, `You have not agreed to send pages to ${checks.provider}, so you are asked instead.`) : null,
    flip("Tell me when it is done", "A message from your computer, also when it needs you", s.notify, async (box) => {
      if (s.notify) return save({ notify: false });
      const ok = await chrome.permissions.request({ permissions: ["notifications"] }).catch(() => false);
      if (ok) return save({ notify: true });
      box.checked = false;
    }),
    flip("Show what the agent does on the page", "A cursor, a soft edge and a small bar with Stop", s.showWork, () => save({ showWork: !s.showWork })),
    flip("Show each step", "", s.showSteps, () => save({ showSteps: !s.showSteps })),
    flip("Terminal may use this browser", "Touchdown in a terminal can then work in this profile", s.terminal, () => save({ terminal: !s.terminal })),
    row("Name of this profile", "Shown in the terminal", h("input", { type: "text", value: s.profile?.name || "", maxlength: "40", onchange: (e) => save({ profile: { id: s.profile.id, name: e.target.value.trim() || "Chrome" } }) })),
    Object.keys(s.networks).length ? h("h4", {}, "Your proxy or company network") : null,
    ...Object.keys(s.networks).map((ip) => gone(ip, "Websites may reach you through this address. You allowed it.", "Take back", () => {
      const networks = { ...s.networks };
      delete networks[ip];
      return save({ networks });
    })),
    h("h4", {}, "Always protected"),
    h("p", { class: "note" }, "Passwords, card numbers and codes are left out where Touchdown recognises them. Payments and lasting access ask you. Pages go to the model you choose. The one that checks risky steps gets part of them."),
    h("h4", {}, "Remove"),
    h("p", { class: "note" }, "First run ", h("code", {}, "touchdown chrome remove"), " in a terminal, then remove the extension in Chrome."),
  ]);
  drawFoot(foot);
}

async function pickReviewer(button) {
  menu(button, [{ note: "One moment" }]);
  try {
    const { reviewers = [] } = await ask("models");
    const now = ui.view.host.info?.reviewer?.id;
    menu(button, [
      { note: reviewers.length ? "Pick a model that says no. One that agrees to everything protects nothing." : "There is no other model yet. Set one up under Models." },
      ...reviewers.map((m) => ({ label: m.name, small: placeOf(m), on: m.id === now, act: () => ask("reviewer", { model: m.id }).catch(() => {}) })),
    ]);
  } catch (e) {
    menu(button, [{ note: e.message }]);
  }
}

export function drawModels(main, foot) {
  const ready = ui.view.host.state === "ready";
  fill(main, [ready, providersKey()], () => [ready ? providersScreen(false) : h("p", { class: "note" }, "This works again as soon as Touchdown is connected.")]);
  drawFoot(foot);
}

export async function drawPast(main) {
  main.replaceChildren(h("p", { class: "note" }, "One moment"));
  try {
    const { sessions } = await ask("list");
    const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
    main.replaceChildren(...(sessions.length ? sessions.map((s) => h("button", { type: "button", class: "set", onclick: async () => {
      await ask("load", { session: s.session, title: s.title }).catch((e) => (ui.problem = e.message));
      to("talk");
    } }, h("div", {}, h("b", {}, s.title || "Without a title"), h("small", {}, day.format(s.time * 1000) + (s.folder ? `, ${s.folder.name || s.folder}` : ""))))) : [h("p", { class: "note" }, "No past conversations.")]));
  } catch (e) {
    main.replaceChildren(h("p", { class: "note" }, e.message));
  }
}
