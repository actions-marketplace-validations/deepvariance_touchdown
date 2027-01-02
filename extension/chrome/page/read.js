// Reads a page: what a person sees, in lines, with a number for everything that can be used. Runs in Chrome's
// isolated world, where the page cannot see or change these functions. Only the worker calls them, by name.
// An element with this id stands under `touchdownPage` too, but not as a property of the window's own.
if (!Object.hasOwn(globalThis, "touchdownPage")) {
  const page = (globalThis.touchdownPage = {});
  const clean = globalThis.touchdownClean;

  // ---- elements that hide their own properties ----

  // A field named `getAttribute` stands in the place of this function of its form, and an image named `body` in the
  // place of `document.body`. So both are asked through their classes, where a page cannot put anything.
  const asked = new WeakMap();
  const byClass = {
    get: (node, name) => {
      const v = Reflect.get(Object.getPrototypeOf(node), name, node);
      return typeof v === "function" ? v.bind(node) : v;
    },
  };
  /** For reading properties of anything that may be a form. Only the element itself can be compared or handed on. */
  const safe = (node) => {
    if (!(node instanceof HTMLFormElement) && node !== document) return node;
    if (!asked.has(node)) {
      const through = new Proxy(node, byClass);
      asked.set(node, through).set(through, through);
    }
    return asked.get(node);
  };
  const doc = safe(document);
  Object.assign(page, { safe, doc });

  // ---- elements and their numbers ----

  const numbers = new WeakMap();
  const elements = new Map();
  let last = 0;

  page.numberOf = (el) => {
    let n = numbers.get(el);
    if (!n) {
      n = ++last;
      numbers.set(el, n);
      elements.set(n, new WeakRef(el));
    }
    return n;
  };

  page.element = (n) => {
    const el = elements.get(n)?.deref();
    return safe(el)?.isConnected ? el : null;
  };

  const shadowOf = (el) => (el instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(el) : null);
  const parentOf = (n) => safe(n).assignedSlot || safe(n).parentNode || (n instanceof ShadowRoot ? n.host : null);
  const childrenOf = (el) => {
    if (el instanceof HTMLSlotElement) {
      const put = el.assignedNodes();
      if (put.length) return put;
    }
    return safe(shadowOf(el) || el).childNodes;
  };

  /** Whether `el` lies in `outer`, also through shadow roots. */
  page.within = (el, outer) => {
    for (let n = el; n; n = parentOf(n)) if (n === outer) return true;
    return false;
  };

  /** All elements below `root` that match, also inside shadow roots. */
  page.all = (root, selector, found = []) => {
    for (const el of safe(root).querySelectorAll?.("*") || []) {
      if (safe(el).matches(selector)) found.push(el);
      const inner = shadowOf(el);
      if (inner) page.all(inner, selector, found);
    }
    return found;
  };

  const squash = (s) => clean.plain(s).replace(/\s+/g, " ").trim();
  const cut = (s, max) => (s.length > max ? s.slice(0, max) + "… (cut)" : s);
  /** In one line, no longer than `max`. It says if it was cut and if characters that can mislead were in it. */
  const words = (s, max) => cut(squash(s), max) + (clean.hidden(s) ? clean.NOTE : "");
  /** The same with all its lines. */
  const passage = (s, max) => cut(clean.plain(s), max) + (clean.hidden(s) ? clean.NOTE : "");
  Object.assign(page, { squash, words, passage });

  // ---- what a person can see ----

  /** `no`: not this element nor anything in it. `through`: only things in it. */
  function seen(el, style) {
    if (style.display === "none" || !safe(el).checkVisibility()) return style.display === "contents" ? "through" : "no";
    if (Number(style.opacity) === 0) return "no";
    if (style.position === "absolute" || style.position === "fixed") {
      const box = safe(el).getBoundingClientRect();
      const small = box.width <= 1 || box.height <= 1;
      if (small && (style.overflow !== "visible" || style.clip !== "auto" || style.clipPath !== "none")) return "no";
      if (box.width && box.height && (box.right + scrollX <= 0 || box.bottom + scrollY <= 0)) return "no";
    }
    if (style.visibility !== "visible" || style.fontSize === "0px" || /^rgba\(.*, 0\)$/.test(style.color)) return "through";
    return "yes";
  }

  page.visible = (el) => {
    for (let n = el; n instanceof Element || n instanceof ShadowRoot; n = parentOf(n)) {
      if (n instanceof ShadowRoot) continue;
      const how = seen(n, getComputedStyle(n));
      if (how === "no" || (how === "through" && n === el && getComputedStyle(n).display !== "contents")) return false;
    }
    const box = safe(el).getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  };

  // ---- closed fields: passwords, codes and cards ----

  const everClosed = new WeakSet();
  const watched = new WeakSet();
  const watch = (root) => {
    if (watched.has(root)) return;
    watched.add(root);
    new MutationObserver((list) => {
      for (const m of list) if (/^password$/i.test(m.oldValue || "") || safe(m.target).type === "password") everClosed.add(m.target);
    }).observe(root, { subtree: true, attributes: true, attributeFilter: ["type"], attributeOldValue: true });
    for (const el of safe(root).querySelectorAll("input[type=password]")) everClosed.add(el);
  };

  const CLOSED_NAMES =
    /pass(word|wd|code|phrase)|\bpwd\b|passwor[td]|kennwort|mot de passe|contraseña|clave (secreta|de acceso)|\bsenha\b|wachtwoord|hasło|пароль|密码|密碼|パスワード|비밀번호|\bcv[vc]2?\b|\bcsc\b|security code|sicherheitscode|prüfziffer|code de sécurité|\bpin\b|card.?(number|no\b)|cc.?(number|num|cvc|csc|exp)|kartennummer|numéro de (la )?carte|número de (la )?tarjeta|número do cartão|numero (della )?carta|kaartnummer|卡号|カード番号|\botp\b|one.?time|(verification|login|sign.?in|auth\w*|2fa|sms|e-?mail|confirmation).?code|(bestätigungs|einmal)code|验证码|認証コード|인증번호|seed phrase|recovery phrase|private key/i;

  const isClosedName = (words) => CLOSED_NAMES.test(words.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " "));
  const plainLabel = (el) => [...(el.labels || [])].map((l) => l.textContent).join(" ");

  /** A field whose content nobody but the user may see or write. */
  page.closed = (el) => {
    if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement)) return false;
    if (/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/.test(el.type)) return el.type === "hidden";
    if (el.type === "password") everClosed.add(el);
    if (everClosed.has(el)) return true;
    if (/(^|\s)(current-password|new-password|one-time-code|cc-\S+)(\s|$)/i.test(el.autocomplete || el.getAttribute("autocomplete") || "")) return true;
    if (getComputedStyle(el).webkitTextSecurity !== "none") return true;
    // Single boxes for the digits of a code.
    if (el.maxLength === 1 && page.all(el.closest("form, [role=dialog], fieldset, div:has(> * + * + * input)") || document, "input[maxlength='1']").length >= 4) return true;
    return isClosedName([el.name, el.id, el.placeholder, el.getAttribute("aria-label"), plainLabel(el)].join(" \n "));
  };

  /** Which fields of a form on its way, `[name, value]`, hold what stands in a closed field or are named like one. */
  page.hides = ({ sent }) => {
    const all = page.all(document, "input, textarea").filter((el) => el.type !== "hidden" && page.closed(el));
    const names = new Set(all.map((el) => el.name).filter(Boolean));
    const values = all.map((el) => el.value).filter((v) => v.length >= 4);
    return { closed: sent.flatMap(([name, v], i) => (names.has(name) || isClosedName(name) || (typeof v === "string" && values.some((x) => v.includes(x))) ? [i] : [])) };
  };

  // ---- roles and names ----

  const ROLES = {
    button: "button", link: "link", checkbox: "checkbox", radio: "radio button", switch: "switch", tab: "tab", menuitem: "menu item",
    menuitemcheckbox: "menu item", menuitemradio: "menu item", option: "option", combobox: "field", textbox: "field", searchbox: "field",
    spinbutton: "field", slider: "slider", treeitem: "tree item", gridcell: "",
  };

  /** The word for an element that can be used, or "" for one that is only read. */
  page.roleOf = (real, style = getComputedStyle(real)) => {
    const el = safe(real);
    const role = (el.getAttribute("role") || "").trim().split(/\s+/)[0].toLowerCase();
    if (ROLES[role]) return ROLES[role];
    if (el instanceof HTMLAnchorElement) return el.hasAttribute("href") ? "link" : "";
    if (el instanceof HTMLButtonElement || el.tagName === "SUMMARY") return "button";
    if (el instanceof HTMLSelectElement) return "list";
    if (el instanceof HTMLTextAreaElement) return "field";
    if (el instanceof HTMLInputElement) {
      if (/^(button|submit|reset|image)$/.test(el.type)) return "button";
      return { checkbox: "checkbox", radio: "radio button", file: "file field", range: "slider", hidden: "" }[el.type] ?? "field";
    }
    // The real checkbox is hidden, and its label is drawn like one.
    if (el instanceof HTMLLabelElement && el.control && !el.control.checkVisibility()) return page.roleOf(el.control);
    if (el.isContentEditable && !safe(el.parentElement)?.isContentEditable) return "field";
    if (el instanceof HTMLHtmlElement || real === doc.body || el.isContentEditable) return "";
    if (el.hasAttribute("onclick") || (el.hasAttribute("tabindex") && el.tabIndex >= 0 && role !== "tabpanel" && !/auto|scroll/.test(style.overflowY))) return "clickable";
    if (style.cursor === "pointer" && !(el instanceof HTMLLabelElement && el.control)) {
      const outer = el.parentElement || (el.getRootNode() instanceof ShadowRoot ? el.getRootNode().host : null);
      if (!outer || getComputedStyle(outer).cursor !== "pointer") return "clickable";
    }
    return "";
  };

  /** Only what is on the screen counts as text, so that a page cannot whisper to the model. */
  function rawText(el, max = 400) {
    let out = "";
    const walk = (node) => {
      if (out.length > max) return;
      if (node instanceof Text) {
        out += node.data;
        return;
      }
      if (!(node instanceof Element) || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/.test(safe(node).tagName)) return;
      const style = getComputedStyle(node);
      const how = node === el ? "yes" : seen(node, style);
      if (how === "no") return;
      if (node instanceof HTMLImageElement) out += ` ${node.alt} `;
      if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) return;
      const block = !style.display.startsWith("inline");
      if (block) out += " ";
      for (const c of childrenOf(node)) if (how === "yes" || c instanceof Element) walk(c);
      if (block) out += " ";
    };
    walk(el);
    return out;
  }
  const textIn = (el, max) => squash(rawText(el, max));
  Object.assign(page, { textIn, rawText });

  /** What pressing this gives: its words, where it leads, and which form it sends. */
  const purpose = (real) => {
    const el = safe(real);
    const form = /^(submit|image)$/.test(el.type) ? el.form || el.closest("form") : null;
    return JSON.stringify([textIn(real) || page.nameOf(real), String(el.href?.baseVal ?? el.href ?? ""), form ? el.getAttribute("formaction") || safe(form).action : ""]);
  };
  /**
   * Whether `el`, which lies in `outer`, is something of its own: a press on it is not simply one on `outer`, as with
   * the button that deletes on a card that opens.
   */
  const isOwn = (el, outer) => {
    const held = outer instanceof HTMLLabelElement ? outer.control : null;
    if (!(el instanceof Element) || el === outer || el === held) return false;
    if (el instanceof HTMLIFrameElement || el instanceof HTMLFrameElement) return true;
    if (el instanceof HTMLLabelElement && el.control) return el.control !== outer && el.control !== held;
    if (safe(el).isContentEditable && safe(outer).isContentEditable) return false;
    const role = page.roleOf(el);
    if (!role) return false;
    if (role === "clickable" && !attr(el, "onclick") && !(Number(attr(el, "tabindex") ?? -1) >= 0)) {
      // Only the shape of the pointer says so. In a button that is a part of its drawing.
      if (!/^(clickable|option|tree item|menu item|tab|)$/.test(page.roleOf(outer))) return false;
    }
    return !/^(button|link|clickable|menu item|option|tab|tree item)$/.test(role) || purpose(el) !== purpose(outer);
  };
  /** What a press that lands on `hit` would press, if that is not `outer` but something in it. */
  page.insideOf = (hit, outer) => {
    for (let n = hit; n && n !== outer; n = parentOf(n)) {
      if (n instanceof HTMLLabelElement && n.control === outer) return null;
      if (isOwn(n, outer)) return n;
    }
    return null;
  };

  function iconOf(real) {
    const el = safe(real);
    const icon = el.matches("svg, i") ? el : page.all(real, "svg, i, use, [class*=icon]")[0];
    if (!icon) return "";
    const use = icon.matches("use") ? icon : icon.querySelector("use");
    const hint = [use?.getAttribute("href") || use?.getAttribute("xlink:href"), icon.querySelector("title")?.textContent, attr(icon, "data-icon"), attr(icon, "class"), el.getAttribute("data-testid"), el.id].join(" ");
    return hint.match(/trash|delete|remove|send|paper-?plane|close|menu|search|edit|pencil|heart|like|share|settings|gear|cart|plus|add|download|upload|attach|reply|star|save|next|prev(?:ious)?|back|play|pause|home|user|profile|bell|more/i)?.[0].toLowerCase() || "";
  }
  page.iconOf = iconOf;

  /** The name that an element takes from other texts of the page. */
  page.labelledBy = (real) => (attr(real, "aria-labelledby") || "").split(/\s+/).filter(Boolean).map((id) => safe(safe(safe(real).getRootNode()).getElementById?.(id))?.textContent || "").join(" ");

  /** What a person would call the element. */
  page.nameOf = (real) => {
    const el = safe(real);
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement;
    const tries = [() => page.labelledBy(real), () => el.getAttribute("aria-label")];
    if (field) tries.push(() => [...(el.labels || [])].map((l) => rawText(l)).join(" "));
    if (el instanceof HTMLInputElement && /^(button|submit|reset)$/.test(el.type)) tries.push(() => el.value, () => el.type);
    if (!field && !(el.isContentEditable && page.roleOf(real) === "field")) tries.push(() => rawText(real));
    tries.push(() => el.getAttribute("placeholder") || el.getAttribute("data-placeholder") || el.getAttribute("aria-placeholder"), () => el.title, () => el.alt, () => page.labelledBy(el.querySelector?.("[aria-labelledby]") || el), () => el.querySelector?.("img[alt]:not([alt=''])")?.alt, () => el.querySelector?.("svg[aria-label]:not([aria-label=''])")?.getAttribute("aria-label"), () => el.querySelector?.("svg title")?.textContent);
    if (field) tries.push(() => el.name);
    for (const t of tries) {
      const name = t();
      if (squash(name)) return words(name, 160);
    }
    return "";
  };

  /** What stands in a field, for the user's own eyes and the rules in the worker. Closed ones only say whether. */
  page.valueOf = (el) => {
    if (page.closed(el)) return el.value ? "(filled)" : "(empty)";
    if (el instanceof HTMLSelectElement) return words([...el.selectedOptions].map((o) => o.label || o.text).join(", "), 2000);
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) return el.value;
    return (safe(el).innerText ?? rawText(el, 100_000)).replace(/\u00a0/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  };

  const attr = (el, name) => safe(el).getAttribute(name);

  function stateOf(real, role) {
    let el = safe(real);
    if (el instanceof HTMLLabelElement && el.control) el = el.control;
    const out = [];
    if (role === "checkbox" || role === "switch" || role === "radio button" || attr(el, "aria-checked")) out.push((el.checked ?? attr(el, "aria-checked") === "true") ? "on" : "off");
    if (attr(el, "aria-expanded")) out.push(attr(el, "aria-expanded") === "true" ? "open" : "closed up");
    if (attr(el, "aria-selected") === "true" || attr(el, "aria-current") || attr(el, "aria-pressed") === "true") out.push("selected");
    if (el.disabled || attr(el, "aria-disabled") === "true") out.push("off limits");
    if (el.required || attr(el, "aria-required") === "true") out.push("needed");
    if (el.readOnly) out.push("read only");
    if (attr(el, "aria-invalid") === "true" || (el.willValidate && el.value && !el.checkValidity())) out.push(`not accepted${el.validationMessage ? ": " + squash(el.validationMessage) : ""}`);
    return out.length ? ` (${out.join(", ")})` : "";
  }

  // The letter keeps the number from looking like a code.
  const mark = (n) => `\u0001n${n}\u0002`;

  /** One line for an element that can be used. */
  page.describe = (real, role = page.roleOf(real)) => {
    const el = safe(real);
    const id = mark(page.numberOf(real));
    if (page.closed(real)) return `${id} closed field ${page.nameOf(real)} ${page.valueOf(real)}`;
    const name = page.nameOf(real) || (iconOf(real) ? `(${iconOf(real)} icon)` : "(no name)");
    let line = `${id} ${role} ${name}${stateOf(real, role)}`;
    if (role === "field" || role === "slider") {
      const auto = el.matches(":autofill");
      const value = auto ? "(filled in by Chrome)" : words(page.valueOf(real), 500);
      if (value) line += `: ${value}`;
    } else if (role === "list") {
      const options = [...el.options].map((o) => squash(o.label || o.text));
      line += `: ${page.valueOf(el) || "nothing"}; choices: ${options.slice(0, 40).join(", ")}${options.length > 40 ? `, and ${options.length - 40} more` : ""}`;
    } else if (role === "file field" && el.files?.length) {
      line += `: ${[...el.files].map((f) => squash(f.name)).join(", ")}`;
    } else if (role === "link" && /^https?:$/.test(el.protocol || "") && el.host !== location.host) {
      line += ` (to ${el.host})`;
    }
    return line;
  };

  // ---- known helpers inside pages ----

  const CHECKS = /^https:\/\/([\w.-]*\.)?(google\.com\/recaptcha|recaptcha\.net\/recaptcha|gstatic\.com\/recaptcha|hcaptcha\.com|challenges\.cloudflare\.com|arkoselabs\.com|funcaptcha\.com|captcha-delivery\.com|perimeterx\.net|px-captcha\.com|friendlycaptcha\.com|awswaf\.com)/i;
  const CARD_FRAMES = /^https:\/\/([\w.-]*\.)?(js\.stripe\.com|checkout\.stripe\.com|braintreegateway\.com|adyen\.com|checkoutshopper[\w.-]*\.adyen\.com|paypal\.com|squarecdn\.com|squareup\.com|klarna\.com|checkout\.com|mollie\.com|worldpay\.com|pci\.shopifyinc\.com|checkout\.shopifycs\.com|spreedly\.com|vgs[\w-]*\.com|razorpay\.com|pay\.google\.com)/i;

  page.botCheck = (el) => {
    if (!(el instanceof HTMLIFrameElement) || !CHECKS.test(el.src) || el.closest(".grecaptcha-badge")) return false;
    const box = el.getBoundingClientRect();
    return box.width >= 100 && box.height >= 50 && page.visible(el);
  };
  page.cardFrame = (el) => el instanceof HTMLIFrameElement && CARD_FRAMES.test(el.src) && page.visible(el);

  // ---- the whole page in lines ----

  /** `{lines, at}`: all lines, and the first one that is on the screen now. */
  page.lines = () => {
    watch(document);
    const lines = [];
    let at = -1;
    let line = "";
    let lead = "";
    let onScreen = false;
    let hides = false;
    const end = () => {
      const text = line.replace(/[ \t\u00a0]+/g, " ").trim() + (hides && /\S/.test(line) ? clean.NOTE : "");
      if (text) {
        if (onScreen && at < 0) at = lines.length;
        lines.push(lead + text);
        lead = "";
      }
      line = "";
      onScreen = hides = false;
    };
    const look = (box) => {
      if (at < 0 && box.width && box.bottom > 0 && box.top < innerHeight && box.right > 0 && box.left < innerWidth) onScreen = true;
    };
    // A page must not be able to write numbers of its own.
    const own = (s) => s.replace(/[\u0001\u0002]/g, "").replace(/\[(e\d+)\]/g, "($1)");

    const walk = (node) => {
      if (node instanceof Text) {
        if (!/\S/.test(node.data)) {
          if (node.data) line += " ";
          return;
        }
        if (label) return; // Its field has it as a name.
        if (at < 0) {
          const range = doc.createRange();
          range.selectNodeContents(node);
          look(range.getBoundingClientRect());
        }
        hides ||= clean.hidden(node.data);
        line += own(clean.plain(node.data).replace(/\s+/g, " "));
        return;
      }
      if (!(node instanceof Element) || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|HEAD)$/.test(safe(node).tagName) || node === page.signHost) return;
      if (node instanceof HTMLBRElement) return end();
      const style = getComputedStyle(node);
      const how = seen(node, style);
      if (how === "no") {
        // Pretty checkboxes and file buttons hide the real one below something drawn.
        if (!(node instanceof HTMLInputElement) || !/^(checkbox|radio|file)$/.test(node.type) || !node.checkVisibility()) return;
      }
      if (node instanceof SVGElement && !(node instanceof SVGAElement)) {
        const name = squash(attr(node, "aria-label"));
        const role = drawnRole(node, style, name);
        if (role) {
          look(node.getBoundingClientRect());
          line += ` ${mark(page.numberOf(node))}${own(page.describe(node, role).slice(mark(page.numberOf(node)).length))} `;
        } else if (name) line += ` (image: ${own(name)})`;
        return;
      }
      const block = !/^(inline|contents)/.test(style.display);
      if (block) end();

      if (node instanceof HTMLIFrameElement || node instanceof HTMLFrameElement) {
        const box = node.getBoundingClientRect();
        if (box.width < 30 || box.height < 20) return;
        end();
        look(box);
        if (page.botCheck(node)) line = `${mark(page.numberOf(node))} bot check: the user has to do this`;
        else {
          let from = "";
          try { from = new URL(node.src, location.href).host; } catch { /* no address */ }
          line = `${mark(page.numberOf(node))} frame${from ? " of " + from : ""}${node.title ? ": " + own(squash(node.title)) : ""}`;
        }
        return end();
      }

      const role = page.roleOf(node, style);
      if (role) {
        look(safe(node).getBoundingClientRect());
        const nested = !/^(field|list|slider|file field)$/.test(role) && ((/^(clickable|link|option|tree item)$/.test(role) && hasUsable(node)) || page.all(node, "*").slice(0, 300).some((x) => safe(x).checkVisibility() && isOwn(x, node)));
        const n = page.numberOf(node);
        if (!nested) {
          const said = page.describe(node, role).slice(mark(n).length);
          if (/field|list|slider/.test(role) && line.trim()) end();
          line += ` ${mark(n)}${own(said)} `;
          if (/field|list|slider/.test(role) || block) end();
          return;
        }
        // Its words follow, with what lies in it. Only a name that is not among them has to be said.
        const name = page.nameOf(node);
        const isNew = name && !textIn(node, 2000).includes(name.replace(/… \(cut\).*$/, ""));
        line += ` ${mark(n)} ${role}${isNew ? ` ${own(name)}` : ""}${own(stateOf(node, role))} `;
      }
      if (node instanceof HTMLImageElement) {
        const box = node.getBoundingClientRect();
        if (node.alt && box.width > 24 && box.height > 24) line += ` (image: ${own(cut(squash(node.alt), 200))}) `;
        return;
      }
      const level = safe(node).tagName.match(/^H([1-6])$/)?.[1] || (attr(node, "role") === "heading" ? attr(node, "aria-level") || "2" : "");
      if (level) lead = "#".repeat(Math.min(6, Number(level))) + " ";
      else if (style.display === "list-item") lead = "- ";
      if (node instanceof HTMLTableCellElement && node.cellIndex > 0 && lines.length) {
        // One line for a row that has nothing but text.
        const before = lines.at(-1);
        if (row && row.last === lines.length - 1 && row.el === node.parentElement) {
          for (const c of childrenOf(node)) walk(c);
          const from = lines.length;
          end();
          if (lines.length === from + 1) lines.splice(from - 1, 2, `${before} | ${lines[from]}`);
          row = { el: node.parentElement, last: lines.length - 1 };
          return;
        }
      }
      const before = label;
      if (node instanceof HTMLLabelElement && node.control && node.control.labels[0] === node && page.nameOf(node.control) === words(rawText(node), 160)) label = node;
      for (const c of childrenOf(node)) if (how === "yes" || c instanceof Element) walk(c);
      label = before;
      if (block) end();
      if (node instanceof HTMLTableCellElement) row = { el: node.parentElement, last: lines.length - 1 };
      if (level || style.display === "list-item") lead = "";
    };
    /** What a drawing can be used for. A named chart stays a picture, also if the Tab key reaches it. */
    const drawnRole = (el, style, name) => {
      const box = el.getBoundingClientRect();
      const isChart = name && /^(img|graphics-\S+)$/i.test(attr(el, "role") || "") && !attr(el, "onclick") && style.cursor !== "pointer";
      const role = style.visibility === "visible" && box.width && box.height && !isChart ? page.roleOf(el, style) : "";
      return /^(field|slider)$/.test(role) ? "" : role;
    };
    let row = null;
    let label = null;
    const hasUsable = (el) => page.all(el, "a[href], button, input, select, textarea, [role=button], [role=link], [role=checkbox], [contenteditable=true]").some((x) => x !== el && safe(x).checkVisibility());

    // An open dialog lies over everything, so it comes first and alone is on the screen.
    const over = page.all(document, "dialog, [role=dialog], [role=alertdialog]").filter((d) => (safe(d).matches(":modal") || attr(d, "aria-modal") === "true") && page.visible(d)).at(-1);
    if (over) {
      lines.push("(a dialog lies over the page)");
      at = 0;
      walk(over);
      end();
      lines.push("(the page below it)");
    }
    if (doc.body) walk(doc.body);
    end();
    return { lines: clean.lines(lines), at: Math.max(0, at) };
  };

  const deepOrigin = () => (self.origin === "null" && location.protocol.startsWith("http") ? new URL(location.href).origin : self.origin);

  /** Where this frame is and what lies in it, so that the worker can find it on the screen. */
  page.place = () => ({
    origin: deepOrigin(),
    opaque: self.origin === "null",
    href: location.href,
    title: clean.text(words(doc.title, 200)),
    width: innerWidth,
    height: innerHeight,
    above: [...(location.ancestorOrigins || [])],
    frames: page.all(document, "iframe, frame").filter((f) => f.checkVisibility()).map((f) => {
      const box = f.getBoundingClientRect();
      const style = getComputedStyle(f);
      return {
        x: box.x + f.clientLeft + parseFloat(style.paddingLeft), y: box.y + f.clientTop + parseFloat(style.paddingTop),
        width: f.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight), height: f.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
        n: page.numberOf(f),
      };
    }),
  });

  page.read = () => ({ ...page.place(), ...page.lines() });

  /** The part below one element. */
  page.readOne = ({ n }) => {
    const el = page.element(n);
    if (!el) return { error: "stale" };
    if (page.closed(el)) return { text: page.describe(el) };
    const text = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || (safe(el).isContentEditable && page.roleOf(el)) ? page.valueOf(el) : rawText(el, 60_000).replace(/\s+/g, " ");
    return { text: clean.text(passage(text, 60_000)) };
  };

  page.find = ({ text }) => {
    const words = squash(text).toLowerCase();
    if (!words) return { lines: [] };
    const { lines } = page.lines();
    let hits = lines.filter((l) => l.toLowerCase().includes(words));
    if (!hits.length) {
      const parts = words.split(" ").filter((w) => w.length > 2);
      hits = parts.length > 1 ? lines.filter((l) => parts.every((w) => l.toLowerCase().includes(w))) : [];
    }
    return { lines: hits.slice(0, 40), more: hits.length > 40 };
  };

  // ---- what changed ----

  let before = null;
  page.remember = () => {
    before = new Set(page.lines().lines);
    return true;
  };
  page.changes = () => {
    if (!before) return { fresh: true };
    const now = page.lines().lines.filter((l) => !before.has(l));
    before = null;
    return { lines: now };
  };
}
