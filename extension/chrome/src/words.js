// The sentences to which the user agrees. They stand here and nowhere else. When one of them comes to cover more,
// its number goes up, and the user is asked again.

export const CONSENT_TEXT = 1;
export const CONSENT = {
  title: "Before you start",
  lines: [
    ["What it reads", "While you have a task running: the text, addresses and pictures of the tabs it works in, with their errors and requests."],
    ["What it leaves out", "Passwords, card numbers and one-time codes, wherever it recognises them."],
  ],
  button: "Agree and go on",
};

export const FULL_TEXT = 1;
export const FULL = {
  title: "Turn on full access?",
  sentence:
    "With full access, a website the agent visits can trick it into reading, sending, changing or deleting things in every account you are signed in to in this Chrome profile, without asking you first.",
  below: "Touchdown still refuses to read password fields and asks before payments it recognises. It does not recognise all of them. A separate Chrome profile with only the accounts you need helps most.",
  button: "Turn on full access",
};

export const PROVIDER_TEXT = 1;
export const TENSORFACTORY = {
  name: "TensorFactory",
  title: "Use TensorFactory for this?",
  text: "Pages you use go to TensorFactory. It keeps chats for 30 days. Some of its models are run by other companies, which may keep what they receive or train on it. Don’t use it for private pages such as email.",
  privacy: "https://tensorfactory.ai/privacy",
  yes: "Use TensorFactory",
  no: "Choose another model",
};

/** Providers that get pages only after an own yes of the user. */
export const asksFirst = (model) => Boolean(model && !model.local && (model.ask === true || /tensor\s*factory/i.test(`${model.provider} ${model.id}`)));

const KEEPS = "TensorFactory keeps chats for 30 days. Some of its models are run by other companies, which may keep what they receive or train on it.";
const privacyOf = (model) => (asksFirst(model) ? TENSORFACTORY.privacy : /^https:\/\//.test(model.privacy || "") ? model.privacy : "");

// `local` says that the model itself runs on this computer. With `runs: "cloud"` its server does, and passes everything
// on to Ollama's servers. With `runs: "unknown"` the server is here, and nobody knows where the model is.
const cloud = (m) => m?.runs === "cloud";
const unknown = (m) => m?.runs === "unknown";
const servers = (m) => (cloud(m) ? `${m.provider}’s servers` : m.provider);
const receives = (m) => (unknown(m) ? `${m.provider} on this computer. Touchdown cannot tell whether ${m.name} runs here or on other servers.` : "");
const withName = (m) => receives(m) || `${servers(m)}, which ${cloud(m) ? "run" : "runs"} ${m.name}.`;

/** Where a model runs, in a word or two beside its name. */
export const placeOf = (m) => (m.local ? "on this computer" : servers(m));

/** The second model checks risky steps and sees a part of the page for that. Null if the same company has it all anyway. */
function other(model, second) {
  if (!second || second.local) return null;
  const same = model && !model.local && second.provider === model.provider && (!cloud(second) || cloud(model));
  return same ? null : second;
}

/** Text, and the privacy page of the company that keeps the most of what it gets: `{text, link, at}`. */
function where(text, model, second) {
  const two = other(model, second);
  const main = model && !model.local ? model : null;
  const part = two ? ` Before risky steps, part of the page goes to ${asksFirst(two) ? withName(two).replace(/\.$/, ", if you agreed to that.") : withName(two)}` : "";
  const of = [main, two].find(asksFirst) || [main, two].find((m) => m && privacyOf(m));
  return { text: `${text}${part}${asksFirst(main) || asksFirst(two) ? ` ${KEEPS}` : ""}`, link: of ? privacyOf(of) : "", at: of?.provider || "" };
}

/** The third point of the first screen: where pages go with this model, and with the `second` one that checks risky steps. */
export function whereTo(model, second) {
  const start = "To Touchdown on this computer";
  if (!model) return where(`${start}, and from there to the model you choose.`, null, second);
  if (model.local) return where(`${start}. ${model.name} runs here too${other(model, second) ? "" : ", so pages stay on this computer"}.`, model, second);
  return where(`${start}, and from there to ${withName(model)}`, model, second);
}

/** The same in one line, for a model that is in use. */
export function goesTo(model, second) {
  if (model.id === "other") return where("Pages go to the server at this address.", model, second);
  if (model.local) return where(other(model, second) ? "Pages go to a model on this computer." : "Pages stay on this computer.", model, second);
  return where(`Pages go to ${receives(model) || `${servers(model)}.`}`, model, second);
}

/** Whether a provider has its address on this computer. Its models may run elsewhere all the same. */
export const isHere = (address) => /^https?:\/\/(localhost|127(\.\d+){3}|\[::1\])(?![^:/])/.test(address || "");

/** The same where a provider is set up. Which model it will be is open, so an address here promises nothing. */
export function goesToProvider({ id, name, address }, second) {
  const here = isHere(address) ? " on this computer" : "";
  const model = { provider: name, id, local: false };
  if (id === "other") return goesTo(model, second);
  if (id === "ollama") return where(`Pages go to ${name}${here}, and on to ${name}’s servers if you choose one of its cloud models.`, model, second);
  return where(`Pages go to ${name}${here}.${here && " Touchdown cannot tell whether its models run here or on other servers."}`, model, second);
}

/** Whose line the user has seen. Another company, also behind the second model, is told of again. */
export function toldOf(model, second) {
  const who = (m) => m && (unknown(m) ? `${m.provider}, perhaps elsewhere` : m.provider && servers(m));
  return [who(model), who(other(model, second))].filter(Boolean).join(" + ");
}

/** Why setting up a provider did not work, and what to do. */
export function providerProblem(code, name, local = false) {
  return {
    empty: "Paste your key first.",
    key_refused: `${name} did not accept this key. Copy the whole key and paste it again, or make a new one there.`,
    key_needed: "This server asks for a key. Paste it above.",
    offline: `${name} cannot be reached. Check your internet connection and try again.`,
    not_running: `Nothing answers at this address. Start ${name === "Another server" ? "the server" : name} on this computer and try again.`,
    no_models: local ? `${name} runs, but it has no model yet. Load one there and try again.` : `The key works, but ${name} offers no model for it. Look at your account there.`,
    bad_address: "This address does not work here. It starts with https://, or with http:// for a server on this computer.",
    lost: "The connection to Touchdown was lost. Your key was not saved. Try again in a moment.",
    timeout: `${name} takes too long to answer. Try again in a moment.`,
  }[code] || `This did not work with ${name}. Try again in a moment.`;
}

/** Why a task ended: what happened, what to do, and the one button that helps. */
export function taskProblem(code, message, model) {
  const name = model?.provider && !model.local ? model.provider : model?.name || "The model";
  const again = "Go on";
  return {
    offline: ["No connection to the model", `${name} cannot be reached. Check your internet connection, then go on.`, again],
    not_running: ["The model is not running", `Start ${model?.provider || "it"} on this computer, then go on.`, again],
    key_refused: ["The model needs a new sign-in", `${name} no longer accepts your key.`, "Set up models"],
    ollama_signin: ["Ollama refused the request", message || "If the model runs on Ollama’s servers, run `ollama signin` in a terminal, then go on.", again],
    limit: ["The limit of your account is reached", `${name} takes no more requests from your account for now. Wait, add credit there, or choose another model.`, "Choose another model"],
    busy: ["The model had a problem", `${name} could not answer just now. That often passes in a minute.`, again],
    too_long: ["This conversation is too long", "The model cannot take in any more of it. Start a new one and say in a sentence what is left to do.", "New conversation"],
    model: ["The model did not answer", "That often passes in a minute. You can also choose another model.", again],
    lost: ["Touchdown was interrupted", "The program on this computer stopped or was restarted. What was already sent stays sent.", again],
    silent: ["Touchdown stopped answering", "The work was stopped, so that nothing goes on without you.", again],
    provider: ["Choose a model first", message || "This provider has no yes from you yet.", "Choose another model"],
  }[code] || ["This did not work", message || "Try again in a moment.", again];
}

/** Why there is little that the agent can do in a tab, in one sentence. */
export const UNWATCHED = (site) => `Something in the tab${site ? ` with ${site}` : ""}, such as another extension or developer tools, blocks Touchdown’s checks, so it only reads and does simple steps there. Touchdown sends no forms there. You can finish this step yourself once the work has stopped.`;

/** Chrome does this to tabs in a closed group that no debugger watches. */
export const ASLEEP = "Chrome has put this tab to sleep, so nothing was done there. Opening its group in the row of tabs, or the tab itself, wakes it. Loading it again helps too, but loses what was typed.";

const DOING = {
  open: "Opening the page", use: "Looking at this tab", read: "Reading the page", find: "Searching the page", click: "Clicking", type: "Typing", key: "Pressing a key", scroll: "Scrolling",
  hover: "Pointing at", choose: "Choosing in", fill: "Filling in", picture: "Taking a picture", console: "Reading the console", network: "Reading the requests", upload: "Adding a file",
  download: "Saving a file", wait: "Waiting for the page",
};
const SHORT = 24;
/** What the bar in the page says. `label` is the name of a button or field and is shown as plain text, shortened. */
export function doingNow(kind, label = "") {
  const words = (Object.hasOwn(DOING, kind) && DOING[kind]) || "Thinking";
  const all = [...String(label).replace(/\s+/g, " ").trim()];
  const name = all.length > SHORT ? `${all.slice(0, SHORT - 1).join("").trim()}…` : all.join("");
  if (!name) return { click: "Clicking", hover: "Pointing", choose: "Choosing", fill: "Filling in fields" }[kind] || words;
  return `${kind === "type" ? "Typing in" : words} “${name}”`;
}
export const WAITS = { panel: "Waiting for your answer in the panel", page: "Waiting for you" };

const WHY = [
  [/NAME_NOT_RESOLVED|DNS/, "its name was not found"],
  [/CONNECTION_REFUSED/, "it refused the connection"],
  [/TIMED_OUT|^slow$/, "it did not answer in time"],
  [/EMPTY_RESPONSE|CONNECTION_(CLOSED|RESET|ABORTED|FAILED)/, "it ended the connection without an answer"],
  [/INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NETWORK_CHANGED|PROXY|TUNNEL/, "there is no way to it from here now"],
  [/CERT|SSL/, "its connection is not safe"],
  [/BLOCKED/, "Chrome stopped it"],
];
/** One sentence for a website that did not come. `why` is Chrome's own word for it. */
export function unreached(site, why = "") {
  const reason = WHY.find(([r]) => r.test(why))?.[1];
  return `${site || "The website"} could not be reached${reason ? `: ${reason}` : ""}.`;
}
