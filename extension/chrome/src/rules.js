// What Touchdown may do in a browser, as plain functions without a browser. The worker asks these rules
// before each step. Nothing here trusts the words of a page or of the model: they only make a step stricter.

import "../page/clean.js";

/** Whether a number with a currency stands there, also with one that we do not know. */
const hasAmount = (text) => globalThis.touchdownClean.amounts(text || "").length > 0;

/** Why a step was refused or has to wait. `code` is for the program, the text for the model and the user. */
export class Refusal extends Error {
  constructor(code, text) {
    super(text);
    this.code = code;
  }
}

// ---- addresses ----

// Extension stores: Chrome closes its own to extensions, and a click in the others could add one.
const STORES = [
  "chromewebstore.google.com",
  "chrome.google.com",
  "microsoftedge.microsoft.com",
  "addons.mozilla.org",
  "addons.opera.com",
];

// Pages whose purpose is to show passwords or recovery codes.
const VAULTS = [
  "passwords.google.com",
  "vault.bitwarden.com",
  "vault.bitwarden.eu",
  "app.dashlane.com",
  "keepersecurity.com",
  "keepersecurity.eu",
  "pass.proton.me",
];
const VAULT_DOMAINS = ["1password.com", "1password.eu", "1password.ca", "lastpass.com"];

/** `https://example.com:8443`, or null for an address that is no web page. */
export function siteOf(address) {
  try {
    const u = new URL(address);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** The site in the words of people: without `https://`. */
/** Something that was read before, and nobody knows any more where. It is foreign to every site. */
export const EARLIER = "unknown";

export function siteName(site) {
  if (site === EARLIER) return "an earlier page";
  return String(site).replace(/^https?:\/\//, "");
}

function ipv4(host) {
  // `URL` has already turned decimal, octal and hex forms into this one.
  const m = host.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  return m && m.slice(1).map(Number);
}

function inside4([a, b, c]) {
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b < 128) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

function inside6(ip) {
  // `URL` has already shortened it, so at most one `::` stands for the zeros.
  const [start, end] = ip.split("::").map((s) => (s ? s.split(":") : []));
  const all = end ? [...start, ...Array(8 - start.length - end.length).fill("0"), ...end] : start;
  const n = all.map((s) => parseInt(s, 16));
  if (n.length !== 8 || n.some(Number.isNaN)) return true;
  // An IPv4 address inside an IPv6 one: `::ffff:0:0/96`, `64:ff9b::/96` and `2002::/16`.
  const v4 = (hi, lo) => inside4([hi >> 8, hi & 255, lo >> 8]);
  if (n.slice(0, 5).every((x) => x === 0) && n[5] === 0xffff) return v4(n[6], n[7]);
  if (n[0] === 0x64 && n[1] === 0xff9b && n.slice(2, 6).every((x) => x === 0)) return v4(n[6], n[7]);
  if (n[0] === 0x2002) return v4(n[1], n[2]);
  // Special uses: tunnels such as Teredo, and addresses for examples.
  if ((n[0] === 0x2001 && (n[1] < 0x200 || n[1] === 0xdb8)) || (n[0] === 0x3fff && n[1] < 0x1000)) return true;
  // Only 2000::/3 is the public internet. What is not known counts as inside.
  return n[0] < 0x2000 || n[0] > 0x3fff;
}

/** Whether this host is this computer or inside a local network. */
export function isInside(host) {
  host = host.toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[")) {
    return inside6(host.slice(1, -1));
  }
  const v4 = ipv4(host);
  if (v4) return inside4(v4);
  return (
    !host.includes(".") ||
    /\.(localhost|local|internal|intranet|lan|home|corp|private|test|home\.arpa)$/.test(host)
  );
}

/** `public`, `inside` or `closed`. A closed address is refused in every mode, also with Full access. */
export function kindOfAddress(address) {
  let u;
  try {
    u = new URL(address);
  } catch {
    return "closed";
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return "closed";
  if (u.username || u.password) return "closed";
  const host = u.hostname.replace(/\.$/, "");
  if (STORES.includes(host) || VAULTS.includes(host)) return "closed";
  if (VAULT_DOMAINS.some((d) => host === d || host.endsWith("." + d))) return "closed";
  return isInside(host) ? "inside" : "public";
}

// Under these names, strangers get names of their own, so two of them have nothing in common.
const SHARED =
  /(^|\.)((co|com|org|net|gov|edu|ac|gob|or|ne|go)\.[a-z]{2}|(github|gitlab|codeberg)\.(io|page)|(vercel|netlify|web|pages|fly|herokuapp|onrender|workers|myshopify|blogspot|wordpress|substack|notion|firebaseapp|azurewebsites|cloudfront|r2|replit|streamlit|framer|deno|lovable|ngrok|ngrok-free|trycloudflare|wixsite|weebly|tumblr|webflow|hf|glitch|surge|carrd|bubbleapps|repl|appspot|altervista|neocities)\.(app|dev|com|net|site|io|space|me|sh|co|org))$/;
// Here the name of the stranger can stand further to the left, so only the same host is the same owner.
const SHARED_DEEP = /(^|\.)(amazonaws\.com(\.cn)?|windows\.net|azurestaticapps\.net|cloudapp\.net|run\.app|digitaloceanspaces\.com|backblazeb2\.com|blogspot\.[a-z]{2,3}(\.[a-z]{2})?)$/;

/** The part of a host that one owner has: `mail.example.com` and `example.com` are the same owner. */
export function ownerOf(site) {
  let host;
  try {
    host = new URL(site).hostname;
  } catch {
    return String(site);
  }
  if (ipv4(host) || host.startsWith("[")) return site;
  if (SHARED_DEEP.test(host)) return host;
  const parts = host.split(".");
  const two = parts.slice(-2).join(".");
  return isInside(host) ? site : SHARED.test(two) ? parts.slice(-3).join(".") : two;
}

/** An address for the eyes of people and for lists: without what comes after `?` and `#`. */
export function shortAddress(address) {
  try {
    const u = new URL(address);
    return u.host + (u.pathname === "/" ? "" : u.pathname);
  } catch {
    return "";
  }
}

/** Links that sign somebody in or set a new password are worth as much as a code. */
export function isKeyLink(address) {
  let u;
  try {
    u = new URL(address);
  } catch {
    return false;
  }
  const path = u.pathname.toLowerCase();
  const about =
    /(reset|forgot|recover|change|set|new)[-_/]?(your[-_])?(password|passwd|pwd)|password[-_/](reset|recover|change|new|edit)|magic[-_]?(link|login)|passwordless|verify[-_]?(email|login|device)|email[-_]?(login|signin|verif)|(login|signin)[-_/](link|token|callback|verify)|one[-_]?time/;
  const secret = [...u.searchParams.values(), ...path.split("/"), u.hash.slice(1)].some(
    (v) => v.length >= 16 && /\d/.test(v) && /[a-z]/i.test(v),
  );
  return about.test(path + u.search.toLowerCase()) && secret;
}

/** An address that the model made up can carry what it has read. So much of it needs no question. */
export const MADE_UP = { path: 100, host: 40, perTask: 500 };

export function madeUpSize(address) {
  const u = new URL(address);
  const host = u.hostname.replace(/\.$/, "");
  const owner = ownerOf(`http://${host}`);
  // The names in front of the owner's domain are free text too: whoever has the domain sees each of them.
  const front = host.endsWith(`.${owner}`) ? host.slice(0, -owner.length - 1).replace(/^www$/, "") : "";
  const rest = u.port + u.pathname.slice(1) + u.search + u.hash;
  return { host: host.length, front: front.length, path: rest.length };
}

// ---- the user's own words ----

const plain = (s) => String(s || "").normalize("NFKC").toLowerCase().replace(/[“”„«»"'‘’`]/g, "").replace(/\s+/g, " ").trim();

/** Whether these words stand in the user's request, as they are, and not as a part of a longer word or address. */
export function saidByUser(request, words) {
  const w = plain(words);
  if (!w) return false;
  return [request].flat().some((one) => {
    const all = plain(one);
    for (let at = all.indexOf(w); at >= 0; at = all.indexOf(w, at + 1)) {
      const before = all.slice(0, at);
      const after = all.slice(at + w.length);
      if (!/[\p{L}\p{N}@._%+-]$/u.test(before) && !/^(?:[\p{L}\p{N}@_%+-]|\.[\p{L}\p{N}])/u.test(after)) return true;
    }
    return false;
  });
}

/** The user named this address or site in the request. */
export function addressSaidByUser(request, address) {
  const u = new URL(address);
  const bare = (u.host + u.pathname + u.search + u.hash).replace(/^www\./, "").replace(/\/$/, "");
  return saidByUser(request, bare) || saidByUser(request, bare.replace(/^/, "www."));
}

/** The user named the place of a post: its host, its owner's domain, or that domain's name (`github`). */
export function placeSaidByUser(request, site) {
  const owner = siteName(ownerOf(site));
  return [siteName(site), owner, owner.split(".")[0]].some((w) => saidByUser(request, w));
}

/** The user named this website or its owner's domain in full. One word of it is not enough, since a page can choose its own. */
export function siteSaidByUser(request, site) {
  return [siteName(site).replace(/^www\./, ""), siteName(ownerOf(site))].some((w) => saidByUser(request, w) || saidByUser(request, `www.${w}`));
}

/**
 * The user has already said yes to a message or post, because all of it stands in the request: the text, the
 * subject, every other field, and everybody who gets it. A recipient that we could not read counts as no.
 */
export function messageSaidByUser(request, kind, site, { to = [], subject = "", text = "", others = [], more } = {}) {
  if (more || text.trim().length < 2) return false;
  if (!saidByUser(request, text) || ![...others, ...(subject ? [subject] : [])].every((t) => saidByUser(request, t))) return false;
  if (!to.every((t) => saidByUser(request, t))) return false;
  return kind === "message" ? to.length > 0 : placeSaidByUser(request, site);
}

// ---- what a click does ----

// Whole words in the languages that we know. A button in another language or without a name is not recognised.
const word = (list) => new RegExp(`(^|[^\\p{L}])(${list})(?![\\p{L}])`, "iu");

const PAY = word(
  "pay|pay now|buy|buy now|purchase|place (your |the )?order|order now|complete (your |the )?(order|purchase|payment)|submit (order|payment)|confirm (and pay|order|payment|purchase|booking)|book now|donate|subscribe and pay|start (paid )?(membership|subscription)|upgrade (now|plan)|checkout|check out|send money|transfer( money| funds)?|withdraw|swap|place bid|" +
  "bezahlen|jetzt bezahlen|kaufen|jetzt kaufen|zahlungspflichtig bestellen|bestellen|kostenpflichtig \\S+|überweisen|spenden|" +
  "payer|acheter|commander|valider la commande|passer (la )?commande|virer|" +
  "pagar|comprar|comprar ahora|realizar pedido|finalizar compra|transferir|" +
  "paga|acquista|acquista ora|ordina|conferma ordine|" +
  "betalen|kopen|nu kopen|bestelling plaatsen|" +
  "finalizar pedido|zapłać|kup|kup teraz|zamawiam|купить|оплатить|заказать|支払う|購入|注文を確定|付款|购买|支付|提交订单|결제|구매|" +
  "fizetés|fizetés most|fizetek|megrendelés|megveszem|zaplatit|koupit|objednat|zaplatiť|kúpiť|plătește|cumpără|platiti|kupiti|satın al|satın alın|ödeme yap|öde|bayar|beli|beli sekarang|mua|mua ngay|thanh toán|" +
  "betala|köp|köp nu|betal|køb|kjøp|osta|maksa|πληρωμή|αγορά|купити|сплатити|оплата|شراء|ادفع|קנה|שלם|खरीदें|भुगतान करें|ซื้อ|ชำระเงิน",
);
const PRICE = /(?:[$€£¥₹₩₽₺₴₫฿₪₱]|\b(?:usd|eur|gbp|chf|inr|jpy|cad|aud|brl|pln|sek|btc|eth|usdc|usdt)\b)\s?\d[\d.,\s]*|\d[\d.,]*\s?(?:[$€£¥₹₩₽₺₴₫฿₪₱]|(?:usd|eur|gbp|chf|inr|jpy|cad|aud|brl|pln|sek|nok|dkk|huf|czk|ron|btc|eth|usdc|usdt|zł|kr|ft|kč|lei|tl)(?!\p{L}))/iu;
const GO_ON = word("confirm|continue|submit|next|proceed|finish|complete|ok|agree|weiter|bestätigen|absenden|abschließen|continuer|confirmer|valider|continuar|confirmar|enviar|conferma|continua|doorgaan|bevestigen|dalej|potwierdź|подтвердить|продолжить|確認|次へ|确认|继续|확인");
const PAY_PLACES =
  /(^|\.)(checkout\.stripe\.com|buy\.stripe\.com|donate\.stripe\.com|checkout\.paypal\.com|pay\.google\.com|checkout\.shopify\.com|pay\.shopify\.com|payments\.amazon\.com|checkout\.square\.site|pay\.gocardless\.com|commerce\.coinbase\.com)$/;
const PAY_PATH = /\/(checkout|checkouts|payment|payments|billing|pay|place-?order|gp\/buy|webapps\/hermes|transfer|send-money)(\/|$|\?)/i;

const ACCESS = word(
  "authori[sz]e|authori[sz]e app|allow access|grant access|grant|give access|accept and (install|authorize)|install (app|& authorize|and authorize)|" +
  "generate (new )?(token|key|password|secret)|create (new )?(token|api key|access key|secret|app password)|new (token|api key|secret key)|regenerate \\S+|add (ssh |gpg |deploy |security )?key|add passkey|" +
  "add (a )?forwarding address|enable forwarding|share|invite|send invite|add (people|member|collaborator|user|admin|owner)|make (admin|owner)|transfer ownership|approve device|link device|add recovery \\S+|" +
  "zugriff (erlauben|gewähren)|autorisieren|freigeben|einladen|teilen|autoriser|partager|inviter|autorizar|compartir|invitar|compartilhar|convidar|autorizza|condividi|invita|toestaan|delen|uitnodigen",
);
const ACCESS_PLACES = [
  /^accounts\.google\.com\/(o\/oauth2|signin\/oauth|v3\/signin\/challenge)/, /^github\.com\/(login\/oauth|login\/device|settings\/(tokens|keys|ssh|personal-access|applications|installations|apps))/,
  /^github\.com\/apps\/[^/]+\/installations/, /^gitlab\.com\/(oauth|-\/(profile|user_settings)\/(personal_access_tokens|ssh_keys))/,
  /^login\.microsoftonline\.com\/.*(oauth2|consent|devicelogin)/, /^appleid\.apple\.com\/auth/, /^(www\.)?facebook\.com\/.*dialog\/oauth/,
  /^(api\.)?(twitter|x)\.com\/(i\/)?oauth/, /^slack\.com\/oauth/, /^discord\.com\/(api\/)?oauth2/, /^www\.linkedin\.com\/oauth/,
  /^myaccount\.google\.com\/(apppasswords|device-activity|recovery|permissions|connections)/, /^[^/]+\/(oauth2?|connect)\/(v\d\/)?(authori[sz]e|consent|device)/,
];
const YES = word("yes|allow|accept|agree|approve|continue|confirm|authori[sz]e.*|install|next|add|save|ok|ja|zulassen|akzeptieren|weiter|autoriser|accepter|permitir|aceptar|aceitar|consenti|accetta|許可|允许|허용");

const SEND = word(
  "send|send (now|message|email|mail|reply|invitation|dm|sms)|reply|reply all|forward|post|post (reply|comment|now)|publish|publish now|comment|add comment|submit (comment|reply|review|post|answer|question)|tweet|tweet all|post all|share now|message|dm|schedule send|start discussion|create (issue|pull request|post)|submit new issue|submit proposal|apply now|submit application|" +
  "senden|absenden|jetzt senden|antworten|veröffentlichen|posten|kommentieren|weiterleiten|envoyer|répondre|publier|commenter|enviar|responder|publicar|comentar|invia|rispondi|pubblica|commenta|verzenden|versturen|beantwoorden|plaatsen|wyślij|odpowiedz|opublikuj|отправить|ответить|опубликовать|送信|返信|投稿|发送|回复|发布|보내기|답장|게시",
);
const SENDS_ALONE = /^(send|publish|post|tweet|submit|senden|absenden|envoyer|publier|enviar|publicar|invia|pubblica|verzenden|отправить|送信|发送|보내기)/i;
const DELETE = word(
  "delete|delete (all|forever|account|permanently|selected|message|file|repository|project)|remove|remove (all|permanently)|discard|erase|empty (trash|bin|spam)|clear all|wipe|destroy|drop|cancel (my |your )?(subscription|membership|order|booking|account|plan|reservation|appointment)|unsubscribe|close account|deactivate|archive all|reset|revoke|leave (group|team|organization)|unfollow|block|" +
  "löschen|entfernen|endgültig löschen|papierkorb leeren|kündigen|stornieren|zurücksetzen|supprimer|effacer|annuler (la|ma) \\S+|résilier|eliminar|borrar|suprimir|darse de baja|excluir|apagar|elimina|cancella|rimuovi|verwijderen|wissen|usuń|удалить|削除|删除|삭제",
);
const CLOSE = /(delete|close|remove|erase|deactivate|disable|terminate|cancel|löschen|schließen|supprimer|fermer|clôturer|eliminar|borrar|cerrar|excluir|encerrar|elimina|cancella|chiudi|verwijderen|sluiten|usuń|zamknij|удалить|закрыть|削除|删除|注销|삭제)/iu;
const WHOLE = /((my|your|this|the) )?(account|profile|membership)(?!\p{L})|konto|benutzerkonto|compte|cuenta|conta(?!\p{L})|account|профиль|аккаунт|アカウント|账户|账号|帐号|계정/iu;
const ACCOUNT = word(
  "save (changes|settings)|update (profile|password|email|account|settings|address)|change (password|email|username|phone|plan|address)|(turn|switch) (on|off)|enable|disable|connect (account|app)|disconnect|" +
  "einstellungen speichern|passwort ändern|enregistrer les modifications|guardar cambios|salvar alterações|salva modifiche",
);
const ACCOUNT_PATH = /\/(settings|account|preferences|security|privacy|profile\/edit|einstellungen|konto|admin|organizations?\/[^/]+\/settings)(\/|$|\?)/i;
const SEARCH = word("search|find|go|filter|apply filters?|sort|suche|suchen|chercher|rechercher|buscar|cerca|zoeken|szukaj|найти|поиск|検索|搜索|검색|log ?in|sign ?in|anmelden|einloggen");

// Buttons that stand beside a message and do not send it.
const BESIDE = /attach|insert|emoji|gif|sticker|bold|italic|underlin|strike|quote|code|list|indent|align|link|image|photo|picture|video|file|format|font|colou?r|size|undo|redo|close|cancel|minimi|maximi|expand|collapse|full ?screen|preview|write|more|option|help|\bb?cc\b|show|hide|menu|draft|mention|template|translat|spell|choose|select|upload|browse|edit|change|add |record|dictat|copy|anhang|anhängen|einfügen|fett|kursiv|schließen|abbrechen|entwurf|vorschau|joindre|insérer|fermer|annuler|adjuntar|insertar|cerrar|cancelar|anexar|fechar|allega|chiudi|annulla/i;
// The question about cookies that lies over half of the web.
const COOKIES = /cookies?(?!\p{L})|gdpr|tracking|werbepartner|traceurs/iu;
const COOKIE_ANSWER = /accept|agree|allow|reject|refuse|deny|decline|necessary|essential|got it|ok|save|confirm|akzept|zustimm|ablehn|notwendig|speicher|accepter|refuser|aceptar|rechazar|aceitar|rejeitar|accetta|rifiuta|accepteren|weigeren|zaakceptuj|odrzuć/i;
// Lists that only change what is shown.
const SHOWS = /size|größe|taille|talla|tamanho|taglia|maat|colou?r|farbe|couleur|sort|order by|filter|per page|show|view|display|categor|language|sprache|langue|idioma|lingua|region|year|month|unit|theme|sortier|anzeig|trier|afficher|ordenar|mostrar|ordina|並|排序|정렬/i;

/** A link with an address. One that is only drawn may do anything. */
export const isRealLink = (facts) => Boolean(facts.role === "link" && facts.href && !facts.button);

/** What only the user decides, or the user's own words. */
const TO_NAME = /^(to|cc|bcc|an|para|destinataires?|destinatarios?|empfaenger|empfänger)(?![a-z])|recipient|bcc|mail_?to|send_?to|copy_?to|forward_?to/i;
/** Everybody who gets it by the fields of a form, also by hidden ones. `all`: [[name, value]]. */
export function recipientsIn(all) {
  // An address under any other name gets something too, unless it is the sender's own.
  const isTo = (name, v) => TO_NAME.test(name) || (/^\s*[^\s@]+@[^\s@]+\.[^\s@]+\s*$/.test(v) && !/from|sender|reply|user|login|account|own|my/i.test(name));
  return all.filter(([name, v]) => typeof v === "string" && v.trim() && isTo(name.replace(/([a-z])([A-Z])/g, "$1_$2"), v)).flatMap(([, v]) => v.split(/[,;\n]/)).map((v) => v.trim()).filter(Boolean);
}

export const isGrave = (kind) => /^(payment|access|account|message|post)$/.test(kind);

/** A message has somebody who gets it, a post is for everybody at a place. */
export function kindOfSending({ message }, label) {
  return message?.to?.length || message?.private || /mail|message|chat|\bdm\b/i.test(label) ? "message" : "post";
}

/**
 * What a step does, as far as the page shows it: `payment`, `access`, `account` (deletes or closes one), `message`,
 * `post`, `delete`, `settings`, `submit` for what sends something that no rule knows, or `step` for everything else. `facts` come from `facts()` in page/act.js.
 * `addresses` are all that count: of the frame, of what lies around it, of the page, and where the form goes. The
 * strictest one decides, since a page can put any other page into a frame. `around` are those of the frames and the page
 * around the own one: what it costs stands there, out of sight for the frame.
 */
export function kindOfAct(facts, addresses, around = []) {
  return strictest([...[addresses].flat().map((a) => kindAt(facts, a)), ...around.map((a) => kindAt(facts, a, true))]);
}

const ORDER = ["payment", "access", "account", "message", "post", "delete", "settings", "submit", "step"];
/** Of several kinds the one that asks most. */
export const strictest = (kinds) => ORDER.find((k) => kinds.includes(k)) || "submit";

/** An address that gives access to an account, such as the page on which an app is let in. */
export const isAccessPlace = (address) => ACCESS_PLACES.some((p) => p.test(String(address).replace(/^https?:\/\//, "")));

/** What a yes to a question of the page does by where it is asked, or "" if that says nothing. */
export function kindOfPlace(addresses) {
  const kind = kindOfAct({ act: "click", role: "button", name: "Continue", shown: "Continue", label: "", near: "", submits: false, message: {} }, addresses);
  return /^(payment|access)$/.test(kind) ? kind : "";
}

function kindAt(facts, address, isAround = false) {
  const label = [facts.name, isRealLink(facts) ? "" : alsoSays(facts), facts.value].filter(Boolean).join(" ").slice(0, 400);
  const u = new URL(address);
  const at = u.host + u.pathname + u.search;
  // A plain link only moves on. What does something is the button on the page behind it.
  const moves = isRealLink(facts);
  // A click into a field only puts the caret there, and one on a list only opens it.
  if (/^(click|hover)$/.test(facts.act) && (facts.writes || facts.role === "list")) return "step";

  const paying = PAY_PLACES.test(u.hostname) || facts.cardForm;
  if (PAY.test(label) && (!moves || PRICE.test(label))) return "payment";
  if (!moves && (GO_ON.test(label) || facts.submits)) {
    if (paying || (PAY_PATH.test(u.pathname) && (isAround || PRICE.test(facts.near || ""))) || (PRICE.test(label) && facts.submits)) return "payment";
  }
  if (moves) return ACCESS_PLACES.some((p) => p.test(facts.href.replace(/^https?:\/\//, ""))) ? "access" : "step";

  if (ACCESS_PLACES.some((p) => p.test(at)) && (YES.test(label) || facts.submits)) return "access";
  if (ACCESS.test(label)) return "access";
  if (CLOSE.test(label) && (WHOLE.test(label) || (/delet|clos|deactivat/i.test(u.pathname) && WHOLE.test(facts.near || "")))) return "account";
  if (DELETE.test(label)) return "delete";

  const writes = Boolean(facts.message?.text);
  // `Reply` that only opens an empty field sends nothing.
  if (SEND.test(label) && (writes || facts.submits || SENDS_ALONE.test(label.trim()))) return kindOfSending(facts, label);
  if (writes && facts.submits && !facts.search) return kindOfSending(facts, label);
  // In the form of a written message, a button whose name says nothing known may be the one that sends.
  if (writes && facts.inForm && facts.role === "button" && !facts.opens && !facts.search && !BESIDE.test(label)) return kindOfSending(facts, label);
  if (ACCOUNT.test(label) || (ACCOUNT_PATH.test(u.pathname) && facts.submits && !SEARCH.test(label))) return "settings";
  return sends(facts, label) ? "submit" : "step";
}

// Buttons beside a price that everybody knows, and those without letters, such as `+` and `2`.
const KNOWN = /cart|basket|bag|wish|favou?rite|save|like|share|follow|detail|read|learn|more|next|prev|back|play|pause|zoom|review|rating|question|spec|describ|delivery|shipping|return|size|quantity|increase|decrease|plus|minus|compare|print|warenkorb|merk|teilen|weiter|zurück|mehr|panier|suivant|précédent|voir|carrito|siguiente|anterior|ver |carrinho|carrello|avanti|indietro|winkel(wagen|mand)|volgende|vorige/i;
const isHarmless = (label) => (label && !/\p{L}/u.test(label)) || KNOWN.test(label) || BESIDE.test(label) || SEARCH.test(label) || SHOWS.test(label) || COOKIE_ANSWER.test(label);

// The whole name of a button that everybody knows as harmless. All other buttons are looked at by the second model.
// The list is short on purpose: a page chooses its own names, so each word here is one it can hide behind.
const HARMLESS = /^(?:[-+−<>‹›«»←→×✕…⋯⋮☰]{1,3}|\d{1,3}|(?:show |load |see |read )?more|show less|less|next|previous|prev|back|close|cancel|menu|search|play|pause|expand|collapse|zoom in|zoom out|copy|help|details|add to (?:cart|basket|bag)|mehr(?: anzeigen)?|weiter|zurück|schließen|abbrechen|suchen|in den warenkorb|(?:voir )?plus|suivant|précédent|retour|fermer|annuler|rechercher|(?:ver )?más|siguiente|anterior|volver|cerrar|cancelar|buscar|(?:ver )?mais|próximo|voltar|fechar|altro|avanti|indietro|chiudi|annulla|cerca)$/iu;

/** What a button shows or says apart from its name, unless it is as harmless as that. A picture in it counts if it says something grave. */
export function alsoSays(facts) {
  const name = (facts.name || "").toLowerCase();
  const others = [facts.shown, facts.title, ...(facts.pictures || []).filter((t) => [PAY, ACCESS, CLOSE, DELETE, SEND].some((words) => words.test(t)))].map((t) => (t || "").trim());
  return [...new Set(others)].filter((t) => t && !HARMLESS.test(t) && !name.includes(t.toLowerCase())).join(", ");
}

/** Something that is a button or is drawn as one, and says neither what it does nor a name from the list. */
function unknownButton(facts, label) {
  if (!(/^(button|clickable)$/.test(facts.role) || (facts.role === "link" && !isRealLink(facts))) || facts.writes || facts.field) return false;
  // A picture without words can show anything. Its name alone does not say what the user sees.
  if (facts.shown === "") return true;
  return !HARMLESS.test(label.trim()) || hasAmount(label) || Boolean(facts.cardForm);
}

/** Whether something leaves the page, by what happens and not by the words. Searching and filtering only show more. */
function sends(facts, label) {
  const near = facts.near || "";
  if (facts.search || facts.newline) return false;
  if (COOKIES.test(near) && COOKIE_ANSWER.test(label) && !facts.message?.text && !PRICE.test(near)) return false;
  const amount = hasAmount(facts.close) || hasAmount(facts.fresh);
  if (facts.act === "choose") return amount || PAY.test(facts.close || "") || (!facts.waits && !SHOWS.test(facts.name || ""));
  // Whatever can be pressed beside an amount may pay, whatever it is and is called. Real links and text fields do not.
  const pressed = (facts.role || facts.act !== "key") && !facts.writes && !facts.field && !isRealLink(facts);
  const pays = amount && pressed && !isHarmless(label);
  if (facts.act !== "hover" && !facts.submits && unknownButton(facts, label)) return true;
  if (facts.act === "hover") return pays || (facts.role === "button" && !facts.opens);
  if (pays && !facts.submits) return true;
  if (facts.act !== "enter" && !facts.submits) return false;
  // A form that only asks for a page is a link with questions.
  return !(facts.get && !PRICE.test(near));
}

/** Whether this button stands beside a message and does not send it. */
export const isBeside = (name) => Boolean(name) && BESIDE.test(name);

/** What a question of the page itself (`confirm`) is about. */
export function kindOfDialog(text) {
  if (PAY.test(text) || PRICE.test(text)) return "payment";
  if (CLOSE.test(text) && WHOLE.test(text)) return "account";
  if (DELETE.test(text)) return "delete";
  if (ACCESS.test(text)) return "access";
  if (SEND.test(text)) return "message";
  return "submit";
}

// ---- who decides ----

export const MODES = ["plan", "ask", "auto"];

/**
 * Who decides about a step: `yes`, `no`, `user`, `words` (the user's own words, else the user) or `review`.
 * Full access counts in Auto. Ask still asks and Plan still changes nothing, because the mode that the user
 * sees has to be true. Sites have rules of their own in gate.js.
 */
export function whoDecides(kind, mode, full) {
  if (kind === "read") return "yes";
  if (mode !== "ask" && mode !== "auto") return "no";
  if (kind === "payment" || kind === "access" || kind === "account") return "user";
  if (mode === "ask") return "user";
  // With full access the check still looks, but only for the three kinds above.
  if (kind === "submit") return "review";
  if (full || kind === "step") return "yes";
  return kind === "message" || kind === "post" ? "words" : "review";
}

// ---- files ----

/** Files that run something when they are opened. */
export function runsSomething(name) {
  return /\.(app|bat|bin|chm|cmd|com|command|cpl|crx|deb|desktop|dll|dmg|docm|dotm|elf|exe|gadget|hta|inf|ins|iso|jar|jnlp|js|jse|ksh|lnk|mobileconfig|msc|msi|msix|msp|pif|pkg|pl|pptm|ps1|psm1|py|rb|reg|rpm|run|scf|scpt|scr|sct|sh|shortcut|sys|terminal|tool|url|vb|vbe|vbs|webloc|workflow|ws|wsf|wsh|xip|xlam|xlsm|xltm|xpi|zsh|bash|appimage|apk|ipa|action|service)$/i.test(
    name.trim().replace(/[.\s]+$/, ""),
  );
}

/** A name without a way into another folder. */
export function safeFileName(name) {
  const last = String(name || "").split(/[\\/]/).pop();
  const clean = last.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069<>:"|?*]/g, "").replace(/^\.+/, "").trim();
  return clean.slice(-120) || "file";
}

// ---- forms as text ----

const TOKEN_NAME = /csrf|xsrf|token|nonce|session|\bsid\b|auth|\bkey\b|apikey|signature|\bsig\b|secret|\bstate\b|viewstate|validation|ticket/i;
const MAX_FORM = 1500;

/** A part without a separator that nobody writes by hand: letters and digits mixed, or capitals all over. */
const isMixed = (p) => (/\d/.test(p) && /[a-z]/i.test(p)) || (p.length >= 10 && (p.match(/[a-z](?=[A-Z])/g) || []).length >= p.length / 6);
/** Whether this looks like a token: a long piece of chance, and not words with a year or a number behind them. */
function isChance(piece) {
  if (piece.length < 16) return false;
  const parts = piece.split(/[-_.~+/=]/);
  return parts.some((p) => /^\d{16,}$/.test(p)) || parts.filter(isMixed).reduce((n, p) => n + p.length, 0) >= 12;
}

/** The number of a bank account, by its own check digits. Whoever pays has to see where the money goes. */
function isAccount(value) {
  const v = value.replace(/\s/g, "").toUpperCase();
  if (!/^[A-Z]{2}\d{2}[A-Z\d]{11,30}$/.test(v)) return false;
  return [...(v.slice(4) + v.slice(0, 4))].reduce((n, c) => Number(`${n}${parseInt(c, 36)}`) % 97, 0) === 1;
}

/** One value as the second model may see it, or as the user sees it on a card (`isForUser`). Words stay readable, whatever their field is called. */
function shownValue(name, value, isForUser = false) {
  const hidden = `hidden code, ${value.length} characters`;
  if (isAccount(value)) return isForUser ? value : hidden;
  if (/^[\w+/~.-]{16,}={0,2}$/.test(value) && isChance(value)) return hidden;
  const named = TOKEN_NAME.test(name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " "));
  if (named && /^\S+$/.test(value) && !/[@:]/.test(value)) {
    if (/\d{4}/.test(value) || value.split(/[-_.]/).some(isMixed)) return hidden;
    // One long word may be a secret made of words, or something that the page wants to hide.
    if (/^[a-z]{16,}$/i.test(value)) return `${hidden}, readable`;
  }
  // A token can also stand inside of something else, such as an address.
  return value.replace(/[\w~-]{16,}(?:\.[\w~-]+)*/g, (p) => (isChance(p) ? `(hidden code, ${p.length} characters)` : p));
}

/** Where a form goes, such as "/save?role=admin", with the website if it is another one than `from`. */
function shownPlace({ url, from, query }, clean) {
  const u = new URL(url);
  const open = (part) => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  };
  const path = u.pathname.split("/").map((p) => shownValue("", open(p))).join("/");
  const rest = query ? query.map(([name, value]) => `${shownValue("", name)}=${shownValue(name, value)}`).join("&") : "unknown";
  const [line] = clean([`${u.origin === from ? "" : u.host}${path}${u.search ? `?${rest}` : ""}`.replace(/\s+/g, " ")]);
  return line;
}

/**
 * A form as "sent to: /place; name: value; name: value". `fields` and `query` are null if nobody could read them.
 * `clean` leaves out card numbers and codes. If there is much, each value becomes shorter, so that no long field
 * pushes the last ones out of sight, and the end says what is missing.
 */
export function formAsText({ url, from, query, fields, isForUser }, clean = (all) => all) {
  const place = shownPlace({ url, from, query }, clean);
  const start = `sent to: ${place.length > 200 ? `${place.slice(0, 200)}…` : place}`;
  if (!fields) return `${start}; unknown fields`;
  if (!fields.length) return `${start}; no fields`;
  const flat = (s) => String(s).replace(/\s+/g, " ").trim();
  const plain = fields.map(([name, value]) => [flat(name), flat(value)]);
  const cleaned = clean(plain.map(([name, value]) => `${name}: ${value}`)).map((line, i) => {
    const [name] = plain[i];
    return line.startsWith(`${name}: `) ? [name, line.slice(name.length + 2)] : ["", line];
  });
  const shown = cleaned.map(([name, value]) => [name && shownValue("", name), shownValue(name, value, isForUser)]);
  let lines = [];
  for (const max of [200, 100, 50, 25]) {
    const short = (s) => (s.length > max ? `${s.slice(0, max)}…` : s);
    lines = [start, ...shown.map(([name, value]) => `${name ? `${short(name)}: ` : ""}${short(value)}`)];
    if (lines.join("; ").length <= MAX_FORM) return lines.join("; ");
  }
  let n = 0;
  for (let size = 50; n < lines.length && (size += lines[n].length + 2) <= MAX_FORM; ) n++;
  return [...lines.slice(0, n), `and ${lines.length - n} more field${lines.length - n === 1 ? "" : "s"} not shown here`].join("; ");
}

// ---- what a page changes after a yes ----

const DAY = 86_400_000;
const isMail = (v) => /[^\s@<,;]+@[^\s@>,;]+\.[^\s@>,;]+/.test(v);
const ACCOUNT_NAME = /iban|bic|swift|account|acct|konto|payee|beneficiary|routing|wallet|\bsort_?code/i;
/** Who gets the money, in the languages that we know. Only the whole name counts, since `merchant_session` changes by itself. */
const PAID_NAME = new RegExp(
  "(^|[^\\p{L}])(receiver|merchant|seller|shop|store[_-]?(?=id|name|no)|vendor|biller|creditor|supplier|collector|destination|(pay|paid|payable)[_-]?to|" +
  "begünstigte[rn]?|beguenstigte[rn]?|(zahlungs)?empfänger|(zahlungs)?empfaenger|händler|haendler|verkäufer|verkaeufer|gläubiger|glaeubiger|" +
  "bénéficiaire|beneficiaire|destinataire|vendeur|marchand|commerçant|commercant|créancier|creancier|boutique|" +
  "destinatario|destinatário|beneficiario|beneficiário|vendedor|comercio|comerciante|tienda|acreedor|loja|lojista|credor|favorecido|recebedor|venditore|commerciante|negozio|creditore|esercente|" +
  "begunstigde|ontvanger|verkoper|winkel|odbiorca|sprzedawca|sklep|получатель|продавец|магазин|受取人|販売者|店舗|收款人|收款方|商户|商家|卖家|수취인|판매자|가맹점)" +
  "s?([\\]\\[_. -]*(id|no|nr|num|number|code|name))?\\]*$", "iu");
const getsMoney = (name) => PAID_NAME.test(name.normalize("NFC").replace(/([a-z])([A-Z])/g, "$1_$2"));
const MONEY_NAME = /amount|price|total|sum(?![a-z])|betrag|preis|cost|fee|qty|quantity|menge|anzahl|seats|units|importe|montant|prix|precio/i;
const SUM_NAME = /amount|price|total|sum(?![a-z])|betrag|preis|cost|importe|montant|prix|precio/i;
/** How many of something, such as `total_points`. */
const COUNT = "points?|punkte|seats?|qty|quantity|quantities|menge|anzahl|counts?|items?|pieces|pcs|stars?|nights?";
const COUNT_NAME = new RegExp(`(^|[^a-z])(${COUNT})$|^(points?|punkte|seats?|counts?)[^a-z]+(total|sum)$`, "i");
/** A price for each thing is a price, whatever the name ends with: `price_per_night`. An `amount_of_seats` is none. */
const PRICE_NAME = /price|preis|cost|fee(?![a-z])|betrag|prix|precio|importe|montant|(^|[^a-z])per([^a-z]|$)|amount(?![^a-z]+of[^a-z])/i;
const isCount = (name) => COUNT_NAME.test(name) && !PRICE_NAME.test(name);
const CENTS = /(^|[^a-z])(cents?|pence|minor[ _-]?units?)([^a-z]|$)/i;

/** A value without the differences that mean nothing: spaces, plain marks of an editor, and how a number is written. */
function simple(v) {
  let s = String(v).replace(/<\/?(p|div|br|b|i|u|em|strong|span|ul|ol|li)\s*\/?>/gi, " ").replace(/&(nbsp|amp|lt|gt|quot|#39);/g, (_, n) => ({ nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[n]);
  s = s.replace(/\s+/g, " ").trim();
  if (isAccount(s)) return s.replace(/ /g, "").toUpperCase();
  const people = addresses(s);
  if (people) return people.join(", ");
  const sum = money(s);
  if (sum) return `${sum.code ? `${sum.code} ` : ""}${sum.cents / 100}`;
  if (/^[+(\d][\d ()/-]{6,}$/.test(s)) return s.replace(/[ ()/-]/g, "");
  return s;
}

/** The mail addresses in a value that holds nothing else, each once and in order, or null: `Dana <dana@corp.example>`, `["a@b.example"]`. */
function addresses(value) {
  let all = value.split(/[,;]/);
  if (/^\[.*\]$/.test(value)) {
    try {
      all = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const out = [];
  for (const one of all) {
    if (typeof one !== "string") return null;
    if (!one.trim()) continue;
    const m = one.trim().match(/^(?:[^<>]*<\s*([^\s<>@"]+)@([^\s<>@"]+\.[^\s<>@"]+)\s*>|([^\s<>@"]+)@([^\s<>@"]+\.[^\s<>@"]+))$/);
    if (!m) return null;
    // Only the domain is the same in capitals.
    out.push(`${m[1] ?? m[3]}@${(m[2] ?? m[4]).toLowerCase()}`);
  }
  return out.length ? [...new Set(out)].sort() : null;
}

/** Signs that stand for one currency only. Nobody knows which dollar `$` is. */
const SIGNS = { "€": "EUR", "£": "GBP", "₹": "INR", "US$": "USD" };
const CODE = /^(USD|EUR|GBP|INR|CHF|JPY|CNY|CAD|AUD|NZD|SEK|NOK|DKK|PLN|CZK|HUF|BRL|MXN|ZAR|SGD|HKD|KRW|TRY|RUB|AED|ILS)$/i;
/** A value that is an amount and nothing else, as {cents, code}, or null, also if it can be read in two ways such as `1,234`. */
function money(value) {
  const m = value.match(/^([^\d\s.,+-]{1,3})? ?(\d[\d.,]*?) ?([^\d\s.,+-]{1,3})?$/);
  if (!m || (m[1] && m[3])) return null;
  const sign = m[1] || m[3] || "";
  const code = SIGNS[sign] || (CODE.test(sign) ? sign.toUpperCase() : sign === "$" ? "$" : sign ? null : "");
  if (code === null) return null;
  const n = m[2].match(/^(0|[1-9]\d{0,11}|[1-9]\d{0,2}(?:,\d{3})+(?=\.)|[1-9]\d{0,2}(?:\.\d{3})+(?=,))(?:[.,](\d{1,2}))?$/);
  return n ? { cents: Number(n[1].replace(/\D/g, "")) * 100 + Number((n[2] || "").padEnd(2, "0")), code } : null;
}
/** The currency that a value names and nothing else. */
const currency = (v) => SIGNS[v] || (CODE.test(v) ? v.toUpperCase() : null);
/** The currencies that a text names for certain. */
const currenciesIn = (text) => new Set([...(text.match(/US\$|[€£₹]/g) || []), ...(text.match(/\b[A-Z]{3}\b/g) || [])].map(currency).filter(Boolean));

/** A time of today. Pages write it into the form when it is sent. */
function isClock(v) {
  if (/^(\d{10}|\d{13})$/.test(v)) return Math.abs(Number(v.padEnd(13, "0")) - Date.now()) < DAY;
  return /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d/.test(v) && Math.abs(Date.parse(v) - Date.now()) < DAY;
}

/** Whether `v` stands in `text` as a whole, and not as a part of a longer word or number. */
function standsIn(text, v) {
  for (let i = -1; (i = text.indexOf(v, i + 1)) >= 0; ) {
    if (!/[\p{L}\p{N}@._+-]$/u.test(text.slice(0, i)) && !/^([\p{L}\p{N}@_+-]|[.,]\p{L}|[.,]\p{N})/u.test(text.slice(i + v.length))) return true;
  }
  return false;
}

/** Stands for what a password or card field held. */
export const NOT_KEPT = "•";

/**
 * What a form holds now that the user has not seen in the question: [{name, old, now}], empty if nothing counts.
 * `before` and `now` are [[name, value]], and a file is {file}. `words` is what else stood on the card. Codes and times change by
 * themselves, so they do not count, unless their field names somebody who gets something, or an amount. Something new
 * counts if it can be a person, an amount, an account or a text, and where access is given, in any case. It does not if
 * the same stands in the question already, in whatever way it is written.
 */
export function whatChanged(before, now, { words = "", closed = new Set(), isStrict = false } = {}) {
  const made = (all) => all.map(([name, v]) => ({ name, v, isFile: typeof v !== "string", s: typeof v === "string" ? simple(v) : v.file })).filter((f) => f.s);
  // Of a password or card field that was kept over the sleep of the worker, nobody knows any more what it held.
  const unknown = new Set(before.filter(([name, v]) => v === NOT_KEPT && closed.has(name)).map(([name]) => name));
  const [old, fresh] = [made(before), made(now)].map((all) => all.filter((f) => f.isFile || !unknown.has(f.name)));
  for (const f of [...fresh]) {
    const i = old.findIndex((o) => o.name === f.name && o.isFile === f.isFile && o.s === f.s);
    if (i >= 0) old.splice(i, 1), fresh.splice(fresh.indexOf(f), 1);
  }
  const textOf = (all) => all.filter((f) => !f.isFile).map((f) => f.s).join("\n");
  const seen = `${textOf(made(before))}\n${simple(words)}\n${words.split("\n").map(simple).join("\n")}`;
  const goes = textOf(made(now));
  const isCode = (f) => !f.isFile && shownValue(f.name, f.s, true).startsWith("hidden code");
  const names = (f) => TO_NAME.test(f.name) || ACCOUNT_NAME.test(f.name) || (isStrict && getsMoney(f.name));
  const isNow = (f) => !f.isFile && isClock(f.s) && !names(f) && !MONEY_NAME.test(f.name);
  const isIdle = (f) => isNow(f) || (isCode(f) && !names(f));
  const all = made(before).filter((f) => !f.isFile);
  // Everybody, and every amount, that stood in the question.
  const groups = all.map((f) => addresses(f.s)).filter(Boolean);
  const told = words.match(/^To: (.*)$/m)?.[1];
  for (const people of [[...new Set(groups.flat())].sort(), told && addresses(told)]) if (people?.length) groups.push(people);
  const amountsOf = (text) => globalThis.touchdownClean.amounts(text).map((a) => money(a.trim())).filter(Boolean);
  const sums = [...all.map((f) => money(f.s)).filter(Boolean), ...amountsOf(words)];
  const paid = currenciesIn(words + "\n" + all.map((f) => f.v).join("\n"));
  const isCents = (f) => /^[1-9]\d*$/.test(f.v) && (CENTS.test(f.name.replace(/([a-z])([A-Z])/g, "$1_$2")) || now.some(([name, v]) => /unit|currency|format/i.test(name) && typeof v === "string" && /^(cents?|minor([ _-]?units?)?)$/i.test(v)));
  /** Whether something new says only what the question said. */
  const wasSaid = (f) => {
    const people = addresses(f.s);
    if (people) return groups.some((g) => g.join() === people.join());
    if (currency(f.s)) return paid.size === 1 && paid.has(currency(f.s));
    const sum = money(f.s);
    if (sum && isCents(f)) return sums.some((a) => a.cents === Number(f.v));
    if (sum && MONEY_NAME.test(f.name)) return sums.some((a) => a.cents === sum.cents && (!sum.code || sum.code === a.code));
    return standsIn(seen, f.s);
  };
  const out = [];
  for (const f of fresh) {
    const i = old.findIndex((o) => o.name === f.name);
    const was = i >= 0 ? old.splice(i, 1)[0] : null;
    const both = { name: f.name, old: was?.v ?? null, now: f.v };
    if (isIdle(f) && (!was || isIdle(was) || (isNow(f) && was.s === "0"))) continue;
    // What a password or card field holds stands on no card. Pages often encode it when it is sent.
    if (was && !closed.has(f.name)) out.push(both);
    else if (f.isFile) out.push(both);
    else if (wasSaid(f)) continue;
    else if (currency(f.s) || isCents(f) || names(f) || isMail(f.s) || isAccount(f.s) || /^\+?\d{8,}$/.test(f.s) || globalThis.touchdownClean.amounts(f.s).length || (MONEY_NAME.test(f.name) && /\d/.test(f.s))) out.push(both);
    else if (/\S\s+\S+\s+\S/.test(f.s) && f.s !== globalThis.navigator?.userAgent) out.push(both);
    else if (isStrict && !/^(0|1|true|false|on|off|yes|no)$/i.test(f.s)) out.push(both);
  }
  for (const o of old) {
    if (isIdle(o) || closed.has(o.name) || (!o.isFile && standsIn(goes, o.s))) continue;
    out.push({ name: o.name, old: o.v, now: null });
  }
  return out;
}

/** A number of a shop that counts its own steps, such as `step` from 1 to 2. Whatever could be an amount is none. */
export function isCounter({ name, old, now }) {
  if (!/(^|[^a-z])(step|stage)([_-]?(no|nr|num|number|index))?$/i.test(name.replace(/([a-z])([A-Z])/g, "$1_$2"))) return false;
  if (TO_NAME.test(name) || ACCOUNT_NAME.test(name) || MONEY_NAME.test(name)) return false;
  return [old, now].every((v) => typeof v === "string" && /^\d{1,2}$/.test(v) && Number(v) <= 12) && Number(now) > Number(old) && Number(now) - Number(old) <= 3;
}
/** Whether an amount, somebody who gets something, an account or a file is another one than in the yes. A number in doubt is an amount. */
export function changesPayment({ name, old, now }) {
  if (name === "sent to") return siteOf(old) !== siteOf(now);
  const values = [old, now].filter((v) => v !== null);
  if (values.some((v) => typeof v !== "string") || TO_NAME.test(name) || ACCOUNT_NAME.test(name) || getsMoney(name) || MONEY_NAME.test(name)) return true;
  if (isCounter({ name, old, now })) return false;
  if (old === null && /^\d{3,10}$/.test(now) && /zip|post(al)?[_-]?code|plz/i.test(name)) return false;
  return values.some((v) => isMail(v) || isAccount(v) || currency(v.trim()) || /^[+-]?\d[\d.,\s]*$/.test(v.trim()) || money(v.trim()) || globalThis.touchdownClean.amounts(v).length);
}

/**
 * Whether what a form holds pays somebody: an amount, and the number of an account or a card. `all` is [[name, value]].
 * The limits of a search and the numbers that a shop gives its customers are none.
 */
export function paysBy(all) {
  const fields = all.filter(([, v]) => typeof v === "string" && v.trim()).map(([name, v]) => [name.replace(/([a-z])([A-Z])/g, "$1_$2"), v.trim()]);
  const isSum = ([name, v]) => Boolean(money(v)?.cents) && ((SUM_NAME.test(name) && !isCount(name)) || Boolean(money(v).code)) && !/(^|[^a-z])(min|max|from|to|von|bis|over|under|limit)([^a-z]|$)/i.test(name);
  const isNumber = ([name, v]) => isAccount(v) || (/^[\d -]{8,23}$/.test(v) && /iban|konto_?(nr|nummer)|account_?(no|nr|num)|(card|cc|karten?)_?(no|nr|num)|(^|[^a-z])pan([^a-z]|$)/i.test(name));
  return fields.some(isSum) && fields.some(isNumber);
}

/** The same in one line for the card. */
export function changeText(changes, isForUser = false, closed = new Set(), clean = (all) => all) {
  const one = (name, v) => {
    if (closed.has(name)) return "a password field";
    const s = typeof v === "string" ? shownValue(name, v.replace(/\s+/g, " ").trim(), isForUser) : `the file ${v.file}`;
    return s.length > 80 ? `${s.slice(0, 80)}…` : s;
  };
  const lines = changes.map(({ name, old, now }) => {
    const label = name.replace(/\s+/g, " ").slice(0, 40);
    return now === null ? `${label}: ${one(name, old)} is gone` : old === null ? `${label}: ${one(name, now)} is new` : `${label}: now ${one(name, now)}, before ${one(name, old)}`;
  });
  return clean([...lines.slice(0, 3), ...(lines.length > 3 ? [`and ${lines.length - 3} more`] : [])]).join("; ");
}
