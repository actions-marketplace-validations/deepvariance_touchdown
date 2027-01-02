// What the extension keeps in this Chrome profile. Only in `storage.local`: the synced storage would copy the
// switches to every computer of the user. Nothing here ever comes from Touchdown, a page or the model.

import { CONSENT_TEXT, FULL_TEXT, PROVIDER_TEXT } from "./words.js";

const START = {
  profile: null,
  consent: null, // {agreed: CONSENT_TEXT}
  full: null, // {on: FULL_TEXT}
  providers: {}, // {"TensorFactory": PROVIDER_TEXT}: may get pages, although it keeps them
  told: "", // whose line about pages the user saw last: the company of the model, and that of the second one
  sites: {}, // {"https://example.com": true}
  networks: {}, // {"10.0.0.1": true}: public names may be answered from here, such as by a proxy
  reviewerAsked: false, // the first start has asked who checks risky steps
  notify: false,
  askedAll: false, // the first start of Auto has asked for all websites
  terminal: false,
  openTabs: false,
  showSteps: true,
  showWork: true, // the cursor, the edge and the bar in the pages
  mode: "auto",
  model: null,
};

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const only = (v) => (isObject(v) ? Object.fromEntries(Object.entries(v).filter(([, on]) => on === true)) : {});

/** Everything odd, missing or older means off. */
export function read(raw) {
  const s = { ...START, ...raw };
  return {
    profile: isObject(s.profile) && typeof s.profile.id === "string" ? { id: s.profile.id, name: String(s.profile.name || "Chrome") } : null,
    consent: isObject(s.consent) && s.consent.agreed === CONSENT_TEXT,
    full: isObject(s.full) && s.full.on === FULL_TEXT,
    providers: isObject(s.providers) ? Object.keys(s.providers).filter((k) => s.providers[k] === PROVIDER_TEXT) : [],
    told: typeof s.told === "string" ? s.told : "",
    sites: only(s.sites),
    networks: only(s.networks),
    reviewerAsked: s.reviewerAsked === true,
    notify: s.notify === true,
    askedAll: s.askedAll === true,
    terminal: s.terminal === true,
    openTabs: s.openTabs === true,
    showSteps: s.showSteps !== false,
    showWork: s.showWork !== false,
    mode: ["plan", "ask", "auto"].includes(s.mode) ? s.mode : "auto",
    model: typeof s.model === "string" ? s.model : null,
  };
}

export async function load() {
  return read(await chrome.storage.local.get(null));
}

export const save = (values) => chrome.storage.local.set(values);

export function onChange(listener) {
  chrome.storage.onChanged.addListener((_, area) => {
    if (area === "local") load().then(listener);
  });
}

export async function allowSite(origin) {
  const { sites } = await load();
  await save({ sites: { ...sites, [origin]: true } });
}

export async function forgetSite(origin) {
  const { sites } = await load();
  delete sites[origin];
  await save({ sites });
}

export const ALL_SITES = ["https://*/*", "http://*/*"];
export const hasAllSites = () => chrome.permissions.contains({ origins: ALL_SITES });
/** The pattern in which Chrome keeps the permission for a site. It knows no ports. */
export const patternOf = (origin) => {
  const u = new URL(origin);
  return `${u.protocol}//${u.hostname}/*`;
};
