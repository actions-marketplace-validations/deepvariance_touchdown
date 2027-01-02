// Acts in a page: finds out what a step would do, gets an element ready, and makes sure that a click or a key
// reaches exactly the element that was read. Needs read.js. Only the worker calls these functions, by name.
if (!globalThis.touchdownPage.facts) {
  const page = globalThis.touchdownPage;
  const { squash, within, safe, doc } = page;
  const clean = globalThis.touchdownClean;
  // Chrome slows down timers in tabs that nobody looks at, but still draws them while the debugger is there.
  const pause = (ms) =>
    new Promise((done) => {
      const end = performance.now() + ms;
      const tick = () => (performance.now() >= end ? done() : requestAnimationFrame(tick));
      requestAnimationFrame(tick);
      setTimeout(done, ms + 150);
    });

  const isField = (el) => el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
  const isWriting = (el) =>
    el instanceof HTMLTextAreaElement || (safe(el).isContentEditable && page.roleOf(el) === "field") ||
    (el instanceof HTMLInputElement && /^(text|email|tel|url|number|search|)$/.test(el.type));
  const methodOf = (form, button) => (button && safe(button).hasAttribute("formmethod") ? button.formMethod : form ? safe(form).method : "");
  const fieldsOf = (form) => (form ? [...safe(form).elements] : []);
  /** Where a button sends its form. `formAction` alone is the address of the page if the button names none. */
  const actionOf = (form, button) => (button && safe(button).hasAttribute("formaction") ? button.formAction : form ? safe(form).action : "");
  const outerOf = (el) => {
    const root = safe(el).getRootNode();
    return safe(el).parentElement || (root instanceof ShadowRoot ? root.host : null);
  };
  const formOf = (el) => safe(el).form || safe(el).closest?.("form") || null;
  const editorOf = (el) => {
    for (let e = el; e; e = outerOf(e)) if (isField(e) || (safe(e).isContentEditable && page.roleOf(e) === "field")) return e;
    return null;
  };
  const focused = () => {
    let el = doc.activeElement;
    for (let inner; el && (inner = el instanceof HTMLElement && chrome.dom.openOrClosedShadowRoot(el)?.activeElement); ) el = inner;
    return el;
  };

  // ---- is it still the same element? ----

  /** What must not change between reading and acting: what it is called, where it leads, where its form goes. */
  const signature = (real) => {
    const form = formOf(real);
    const el = safe(real);
    return JSON.stringify([page.roleOf(real), page.nameOf(real), el.type || "", el.href || "", actionOf(form, real), actionOf(form), methodOf(form, real), el.target || "", page.closed(real)]);
  };
  const signatures = new Map();

  /** Keeps what the elements look like now. The worker calls this together with every reading. */
  page.keep = (numbers) => {
    for (const n of numbers) {
      const el = page.element(n);
      if (el) signatures.set(n, signature(el));
    }
    return true;
  };
  const same = (n, el) => !signatures.has(n) || signatures.get(n) === signature(el);

  // ---- facts for the rules in the worker ----

  const SEARCH = /search|\bq\b|query|suche|recherche|buscar|cerca|zoek|поиск|検索|搜索/i;
  const isSearch = (real) => {
    const el = safe(real);
    return el.type === "search" || Boolean(el.closest?.("[role=search], search")) || el.getAttribute?.("role") === "searchbox" || SEARCH.test([el.name, el.id, el.placeholder, el.getAttribute?.("aria-label")].join(" "));
  };
  const TO = /^\W*(to|cc|bcc|recipients?|send to|an|empfänger|kopie|à|destinataires?|para|destinatarios?|a|destinatari|aan|naar|do|кому|宛先|收件人|받는\s?사람)\b/i;
  const SUBJECT = /subject|betreff|objet|asunto|assunto|oggetto|onderwerp|\btemat\b|тема|件名|主题|主旨|제목/i;
  const PERSON = /^(?:message|direct message|dm|write to|reply to|chat with|send (?:a )?message to|nachricht an|antwort an|message à|écrire à|mensaje a|mensagem para|messaggio a|bericht aan)[:\s]+(.+)$/i;
  const CHAT = /messag|chat|comment|reply|respon|post|say|tell|write|tweet|nachricht|kommentar|antwort|schreib|sag |mensaje|mensagem|coment|respost|respuest|répon|écri|messaggi|rispo|scriv|bericht|reactie|сообщен|ответ|коммент|メッセージ|返信|コメント|消息|评论|回复|메시지|댓글/i;
  const MAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

  /** The part of the page that belongs to a button or field: its form, its dialog, or what holds both it and a text. */
  function around(el) {
    const box = safe(el).closest("form, dialog, [role=dialog], [role=form]");
    if (box && (box instanceof HTMLFormElement || page.all(box, "textarea, input, [contenteditable]").length)) return box;
    let e = outerOf(el);
    for (let i = 0; e && e !== doc.body && i < 10; i++, e = outerOf(e)) {
      if (page.all(e, "textarea, [contenteditable]:not([contenteditable=false]), [role=textbox]").some((x) => page.visible(x))) return e;
    }
    return box || safe(el).parentElement || doc.body;
  }

  /** The message that a button near it would send: its text, the other fields, and who gets it. */
  function messageIn(box, el) {
    const texts = [];
    const others = [];
    const to = new Set();
    let named = "";
    let isPrivate = false;
    let subject = "";
    let hides = false;
    const fields = page.all(box, "textarea, input, [contenteditable]:not([contenteditable=false]), [role=textbox]");
    if (editorOf(el) && !fields.includes(editorOf(el))) fields.push(editorOf(el));
    for (const f of fields) {
      if (!isWriting(f) || page.closed(f) || !page.visible(f) || isSearch(f)) continue;
      const raw = page.valueOf(f).trim();
      const value = clean.plain(raw);
      const label = page.nameOf(f);
      const person = label.match(PERSON)?.[1];
      if (person) {
        named = person.replace(/^[@#]/, "").replace(/[.…]+$/, "").trim();
        isPrivate = true;
      }
      if (TO.test(label) || f.type === "email") {
        if (TO.test(label)) isPrivate = true;
        for (const t of raw.split(/[,;\n]/)) {
          const who = page.squash(t);
          // In an address, even a place for a line break makes another address.
          if (who) to.add((who.match(MAIL)?.[0] || who) + (clean.hidden(t) || (/@/.test(t) && clean.plain(t) !== t) ? clean.NOTE : ""));
        }
        if (TO.test(label)) continue;
      }
      if (!value) continue;
      // A field of one line is one for messages only if it says so. Else it is a field like others.
      const big = f instanceof HTMLTextAreaElement || safe(f).isContentEditable || (f === editorOf(el) && (isPrivate || CHAT.test([label, f.placeholder, f.name, f.id].join(" "))));
      if (!big && !subject && SUBJECT.test([label, f.name].join(" "))) subject = page.passage(raw, 2000);
      else if (big) texts.push(value), (hides ||= clean.hidden(raw));
      else others.push(page.passage(raw, 2000));
    }
    // Recipients that are shown as little boxes beside the field.
    for (const e of page.all(box, "[email], [data-email], [data-hovercard-id*='@']")) {
      if (page.visible(e) && !editorIn(e, box)) to.add(["email", "data-email", "data-hovercard-id"].map((a) => safe(e).getAttribute(a)).find(Boolean));
    }
    if (isPrivate || to.size) for (const m of clean.plain(ownText(box)).match(MAIL) || []) to.add(m);
    if (!to.size && named) to.add(named);
    const text = texts.join("\n\n");
    return { to: [...to].map((t) => page.words(t, 300)).slice(0, 50), subject, text: text.slice(0, 20_000) + (text.length > 20_000 ? "… (cut)" : "") + (hides ? clean.NOTE : ""), others: others.slice(0, 30), private: isPrivate || to.size > 0, more: text.length > 20_000 || to.size > 50 || others.length > 30 };
  }
  const editorIn = (e, box) => {
    for (let x = e; x && x !== box; x = outerOf(x)) if (safe(x).isContentEditable) return true;
    return false;
  };
  function ownText(box) {
    let out = "";
    const walk = doc.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode()) && out.length < 20_000; ) {
      const e = safe(n.parentElement);
      if (e && !e.isContentEditable && !/^(SCRIPT|STYLE|TEXTAREA)$/.test(e.tagName) && e.checkVisibility()) out += " " + n.data;
    }
    return out;
  }

  /** The words around an element. A form with little text says less than what stands around it. */
  function nearText(box) {
    let text = squash(ownText(box));
    for (let e = outerOf(box), i = 0; e && i < 3 && text.length < 60; e = outerOf(e), i++) text = squash(ownText(e));
    return text.slice(0, 2000);
  }

  /** What else a form would send, to see whether it changed: amounts and addresses, also in hidden fields. */
  const amounts = (form) =>
    fieldsOf(form)
      .filter((f) => (f.type === "hidden" ? /^[\d.,\s]{1,9}$|@/.test(f.value) : !page.closed(f)) && !/^(submit|button|reset|image|file|)$/.test(f.type || ""))
      .map((f) => `${f.name}=${/^(checkbox|radio)$/.test(f.type) ? f.checked : f.value}`).join("\n").slice(0, 20_000);

  /** A short mark of all that a form would send, so that hidden values are compared and never leave the page. */
  const everything = (form) => {
    let [a, b] = [1, 1];
    for (const f of fieldsOf(form)) {
      if (f.type !== "hidden" && page.closed(f)) continue;
      for (const c of `${f.name}=${/^(checkbox|radio)$/.test(f.type) ? f.checked : f.value}&`) (a = Math.imul(a ^ c.codePointAt(0), 16777619)), (b = Math.imul(b + c.codePointAt(0), 2654435761 | 0) ^ (b >>> 15));
    }
    return `${a} ${b}`;
  };

  /** What the page is about to send to this address: the button of that form, and a message written anywhere here. */
  page.written = ({ url, asAddress = false }) => {
    const bare = (a) => String(a).split(asAddress ? /[?#]/ : "#")[0];
    const out = { at: location.href };
    for (const form of doc.forms) {
      const button = fieldsOf(form).find((b) => /^(submit|image)$/.test(b.type) && bare(actionOf(form, b)) === bare(url));
      if (button) out.form ||= page.facts({ n: page.numberOf(button) });
    }
    if (out.form?.message.text) out.message = out.form.message;
    for (const box of page.all(document, "form, dialog, [role=dialog], [role=form]")) {
      if (out.message) break;
      if (!page.visible(box)) continue;
      const message = messageIn(box, null);
      if (message.text) out.message = message;
    }
    return out;
  };

  /**
   * The forms of this page that send something to this address in another tab, each with what it sends now. `n` is the
   * element of the act: a button that sends adds its own name, and so does the first one after Enter in a field.
   */
  /** In the form in which Chrome sends them. */
  const pairs = (form, button) => holds(form, button).all.map(([k, v]) => [k, typeof v === "string" ? v.replace(/\r\n?|\n/g, "\r\n") : { file: v.name }]);
  /** What the form of this button, or of a field in which Enter is pressed, would send now, and where. */
  page.holding = ({ n, act }) => {
    const el = page.element(n);
    const form = el && formOf(el);
    if (!form) return { error: "stale" };
    const button = act === "enter" ? fieldsOf(form).find((b) => b.type === "submit") || null : el;
    return { url: actionOf(form, button), method: methodOf(form, button), sent: pairs(form, button) };
  };
  /**
   * The forms in this document, with what they would send now. A script can send any of them, whatever was pressed. With
   * `n`, `isOwn` says which one that button is in, and `isBare` that it is in none. Searches only look for something.
   */
  page.formsHere = ({ n = 0 }) => {
    const el = n ? page.element(n) : null;
    const own = el && formOf(el);
    const looks = (form) => methodOf(form, null) === "get" && (Boolean(safe(form).closest("[role=search], search")) || fieldsOf(form).some(isSearch));
    const all = page.all(document, "form").filter((form) => form === own || !looks(form));
    return { isBare: Boolean(el && !own), forms: all.slice(0, 10).map((form) => ({ isOwn: form === own, url: actionOf(form, null), sent: pairs(form, null) })) };
  };
  page.posts = ({ url, n, act }) => {
    const on = n ? page.element(n) : null;
    const bare = (a) => String(a).split("#")[0];
    const forms = [];
    for (const form of doc.forms) {
      const buttons = fieldsOf(form).filter((b) => b.type === "submit");
      const by = act === "enter" && on?.form === form ? buttons[0] : buttons.find((b) => b === on || safe(b).contains(on));
      const fit = [by || null].find((b) => methodOf(form, b) === "post" && bare(actionOf(form, b)) === bare(url) && isApart(b?.getAttribute("formtarget") || safe(form).getAttribute("target") || doc.querySelector("base[target]")?.target));
      if (fit !== undefined) forms.push(pairs(form, fit));
    }
    return { forms };
  };

  /**
   * After the end of a task: says when the user presses something here, and stops forms that the page sends before
   * that. A rule of Chrome does the same where this does not reach. The first click of the user may send a form while
   * that rule is still there, so such a form waits until it is gone.
   */
  let waiting = null;
  let notOut = [];
  page.waitForUser = ({ off = false, said = [] }) => {
    notOut = said;
    if (off) waiting?.end();
    if (off || waiting) return { ok: true };
    const heard = new AbortController();
    const on = (target, types, f) => types.forEach((t) => target.addEventListener(t, f, { capture: true, signal: heard.signal }));
    // The extension may be gone by then, and its rule with it.
    const tell = async (m) => chrome.runtime.sendMessage({ from: location.href, ...m });
    let used = null;
    const end = () => {
      heard.abort();
      waiting = null;
    };
    const use = () => (used ||= tell({ guard: "used" }).catch(() => {}).then(end));
    waiting = { end };
    // A press on plain words says nothing about a form, also not now.
    on(window, ["pointerdown", "keydown", "click"], (e) => e.isTrusted && canSend(e) && use());
    on(window, ["submit"], (e) => {
      if (!used || !e.isTrusted) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const { target, submitter } = e;
      used.then(() => HTMLFormElement.prototype.requestSubmit.call(target, submitter));
    });
    on(window.navigation, ["navigate"], (e) => {
      const { origin: to, hostname } = new URL(e.destination.url);
      const has = (texts) => texts.some((t) => globalThis.touchdownClean.carries(e.destination.url, t));
      // As in `taken` of src/tabs.js.
      const isOwner = (o) => o === to || hostname === o || hostname.endsWith(`.${o}`);
      const takes = () => notOut.some(({ texts, people, sites, owners }) => !sites.includes(to) && (has(texts) || (!owners.some(isOwner) && has(people))));
      if (used || !(e.formData || takes())) return;
      e.preventDefault();
      tell({ guard: "form" }).catch(() => {});
    });
    // A press in a frame is only heard there. Frames may have come later, and some cannot be reached.
    let over = null;
    on(window, ["pointerover"], (e) => {
      const now = e.isTrusted && e.target instanceof HTMLIFrameElement ? e.target : null;
      if (now && now !== over) tell({ guard: "frames" }).catch(() => {});
      over = now;
    });
    on(window, ["blur"], () => over && doc.activeElement === over && use());
    return { ok: true };
  };

  /** What a form holds, as pairs, and the files in it. */
  function holds(form, button) {
    // A button that is switched off by now is still the one that sent the form.
    const extra = button?.name ? Object.assign(doc.createElement("input"), { type: "hidden", name: button.name, value: button.value }) : null;
    if (extra) button.after(extra);
    try {
      const all = [...new FormData(form)];
      // The page hears of this reading and can put other files into the list. So the files of the fields count.
      const files = fieldsOf(form).filter((f) => f.type === "file" && f.name && !f.matches(":disabled")).flatMap((f) => [...f.files]);
      const given = all.map(([, v]) => v).filter((v) => typeof v !== "string" && (v.name || v.size));
      return { all, files, honest: files.length === given.length && files.every((f, i) => f === given[i]) };
    } finally {
      extra?.remove();
    }
  }
  /**
   * Finds the form that sent this, or sends it once more: the same pairs, from a form of our own. That one stands in a
   * closed shadow root, so no code of the page hears of it (`submit`, `formdata`) or runs a second time.
   * It says how well a form of this page fits: 2 the same content, 1 the same address, 0 none. `keep` keeps the files
   * in it, and `go` sends it if they are still the same ones, but not after the time `until`. What is in a file object cannot be changed by a page.
   */
  let kept = [];
  page.again = ({ url, sent, keep = false, go = false, here = false, until = Infinity }) => {
    const bare = (a) => String(a).split("#")[0];
    const tidy = (all) => JSON.stringify(all.map(([k, v]) => [k, typeof v === "string" ? v.replace(/\r\n?|\n/g, "\n") : v.file ?? v.name]));
    const wanted = tidy(sent);
    let best = { fits: 0 };
    for (const form of doc.forms) {
      for (const button of [null, ...fieldsOf(form).filter((b) => b.type === "submit")]) {
        if (methodOf(form, button) !== "post" || bare(actionOf(form, button)) !== bare(url)) continue;
        const has = holds(form, button);
        const fits = tidy(has.all) === wanted ? 2 : 1;
        if (fits > best.fits) best = { fits, form, button, ...has };
      }
    }
    if (keep) kept = best.files || [];
    if (!best.fits) return { fits: 0 };
    const { form, button, all, files } = best;
    if (sent.some(([, v]) => v.file) && (!best.honest || files.length !== kept.length || files.some((f, i) => f !== kept[i]))) return { fits: 0 };
    if (!go) return { fits: best.fits };
    const own = doc.createElement("form");
    const said = (name) => (button?.hasAttribute(`form${name}`) ? button.getAttribute(`form${name}`) : safe(form).getAttribute(name));
    for (const [name, value] of [["action", actionOf(form, button)], ["method", "post"], ["enctype", said("enctype")], ["target", here ? "_self" : said("target")], ["accept-charset", said("accept-charset")], ["rel", said("rel")]]) if (value) own.setAttribute(name, value);
    for (const [name, v] of all) {
      const field = Object.assign(doc.createElement("input"), { type: typeof v === "string" ? "hidden" : "file", name });
      if (typeof v === "string") field.value = v;
      else if (v.name || v.size) {
        const list = new DataTransfer();
        list.items.add(v);
        field.files = list.files;
      }
      safe(own).append(field);
    }
    const host = doc.createElement("div");
    host.style.setProperty("display", "none", "important");
    host.attachShadow({ mode: "closed" }).append(own);
    doc.documentElement.append(host);
    // A call that Chrome kept waiting must not send what the worker has given up by now.
    if (Date.now() > until) return host.remove(), { late: true };
    safe(own).submit();
    setTimeout(() => host.remove(), 1000);
    return { fits: best.fits };
  };

  /** The little eye beside a password. */
  function showsClosed(el, words) {
    if (!/show|reveal|view|unhide|eye|toggle|anzeigen|einblenden|afficher|mostrar|visuali|toon|показать|表示|显示/i.test(words)) return false;
    let e = outerOf(el);
    for (let i = 0; e && e !== doc.body && !(e instanceof HTMLFormElement) && i < 3; i++, e = outerOf(e)) if (page.all(e, "input").some((f) => page.closed(f) && page.visible(f))) return true;
    return false;
  }

  /** Words that a style sheet writes before and after something. Signs of icon fonts are none. */
  function styledText(el) {
    const all = [el, ...page.all(el, "*").slice(0, 50)].flatMap((e) => ["::before", "::after"].map((at) => getComputedStyle(e, at).content));
    return all.filter((c) => /^"|counter/.test(c) && /[\p{L}\p{N}]/u.test(c)).join(" ").replace(/"/g, "");
  }

  /** What a click on `el` really sets off: the button of a label, or the link or button around a text that can be pressed. */
  const setsOff = (el) => {
    for (let e = el; e; e = outerOf(e)) {
      if (e instanceof HTMLLabelElement && e.control) return e.control;
      if (isField(e) || e instanceof HTMLButtonElement || e instanceof HTMLSelectElement || (e instanceof HTMLAnchorElement && e.hasAttribute("href"))) return e;
    }
    return el;
  };
  const isButton = (el) => el instanceof HTMLButtonElement || (el instanceof HTMLInputElement && /^(button|submit|reset|image)$/.test(el.type));
  /** All that can be seen on it. A page can call a button one thing and write another on it. */
  const shownOn = (el) => (isWriting(el) ? "" : isField(el) ? (/^(button|submit|reset)$/.test(el.type) ? el.value : "") : `${page.rawText(el)} ${styledText(el)}`);

  /** What the step `act` (`click`, `enter` or `key`) on this element would do, as far as the page shows it. */
  page.facts = ({ n, act = "click", ctrl = false }) => {
    const real = n ? page.element(n) : focused();
    if (!real) return { error: n ? "stale" : "nothing" };
    const el = safe(real);
    const box = around(real);
    const role = page.roleOf(real);
    // A press on a label, or on a text in a button or link, is one on that as well.
    const off = act === "click" ? setsOff(real) : real;
    const also = off !== real && (isButton(off) || off instanceof HTMLAnchorElement) ? off : null;
    const pressed = also && isButton(also) ? also : real;
    const form = formOf(pressed);
    const fields = page.all(box, "input").filter((f) => page.visible(f));
    const isEnter = act === "enter";
    const usual = isEnter && form ? safe(form).querySelector("button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]") : null;
    const chief = usual || real;
    const message = messageIn(box, real);
    const icon = page.iconOf(chief);
    // A picture of a bin or a paper plane says as much as a word.
    const drawn = { trash: "delete", delete: "delete", remove: "remove", send: "send", "paper-plane": "send", paperplane: "send", share: "share" }[icon] || "";
    const name = page.nameOf(chief);
    const shown = page.words([shownOn(chief), ...(also ? [page.nameOf(also), shownOn(also)] : [])].filter((t, i, all) => t.trim() && all.indexOf(t) === i).join(" "), 160);
    const title = page.words(chief instanceof SVGElement ? chief.querySelector("title")?.textContent : safe(chief).title, 160);
    // What the pictures in it say of themselves, which people see when they point at them, or hear.
    const pictures = [...new Set(page.all(chief, "svg, svg [aria-label], svg title, i, img, [role=img], [aria-labelledby]").slice(0, 20).flatMap((e) => [e.matches("title") ? e.textContent : "", page.labelledBy(e), e.getAttribute("aria-label"), e.getAttribute("title"), e.getAttribute("alt")]).map((t) => page.words(t || "", 80)).filter(Boolean))].slice(0, 5);
    const several = el instanceof HTMLTextAreaElement || el.isContentEditable;
    const submits = isEnter
      ? ctrl || Boolean(form && el instanceof HTMLInputElement) || (Boolean(message.text) && !(el instanceof HTMLTextAreaElement && form && !message.private))
      : Boolean(form && /^(submit|image)$/.test(safe(pressed).type));
    const facts = {
      act, ctrl,
      inForm: Boolean(safe(el.closest("form, dialog, [role=dialog], [role=form]"))?.contains(box)),
      newline: isEnter && !ctrl && several && !submits,
      // The choice in a list waits for a button.
      waits: Boolean(form && !el.hasAttribute("onchange") && safe(form).querySelector("button:not([type=button]):not([type=reset]), input[type=submit], input[type=image]")),
      get: Boolean(form && methodOf(form, usual || pressed) === "get" && /^[^#]/.test(safe(form).getAttribute("action") || "") && !/^javascript:/i.test(safe(form).getAttribute("action")) && !safe(form).hasAttribute("onsubmit")),
      role: page.closed(real) ? "closed" : role,
      name: name || drawn,
      shown, title, pictures,
      value: name && !new RegExp(drawn || "^$", "i").test(name) ? "" : drawn,
      label: page.closed(real) ? page.nameOf(real) : name || (icon && `(${icon} icon)`) || "(no name)",
      href: el instanceof HTMLAnchorElement && /^https?:$/.test(el.protocol) && !/^#|^javascript:/i.test(el.getAttribute("href")) ? el.href : "",
      address: el instanceof HTMLAnchorElement ? el.href : also instanceof HTMLAnchorElement ? also.href : "",
      button: el.getAttribute("role") === "button",
      download: [real, also].some((e) => e instanceof HTMLAnchorElement && e.hasAttribute("download")),
      submits,
      action: (submits && actionOf(form, usual || pressed)) || "",
      search: (isWriting(real) && isSearch(real)) || Boolean(el.closest("[role=search], search")) || Boolean(form && page.all(form, "input[type=search]").length) || (Boolean(form) && !message.text && fields.some(isSearch)),
      cardForm: fields.some((f) => page.closed(f) && /cc-|card|karte|carte|tarjeta|cart[aã]o|卡|cv[vc]/i.test([f.autocomplete, f.name, f.id, f.placeholder, page.nameOf(f)].join(" "))) || page.all(box, "iframe").some(page.cardFrame),
      signIn: (submits || (role === "button" && /^(sign|log) ?(in|on|up)\b|^(continue|next|submit|unlock|register|anmelden|einloggen|weiter|connexion|se connecter|entrar|acceder|accedi|inloggen|войти|ログイン|登录|로그인)/i.test(name))) && fields.some((f) => f.type === "password" && f.value !== ""),
      shows: showsClosed(real, [name, icon, el.id, el.className?.baseVal ?? el.className].join(" ")),
      botCheck: page.botCheck(real),
      frame: el instanceof HTMLIFrameElement ? el.src || "about:blank" : "",
      file: off instanceof HTMLInputElement && off.type === "file",
      opens: Boolean(el.getAttribute("aria-haspopup")),
      message: { ...message, text: message.text },
      close: nearText(real).slice(0, 600),
      near: nearText(box === doc.body ? el.parentElement || box : box),
      on: el.checked ?? el.getAttribute("aria-checked") === "true",
      writes: isWriting(real),
      field: role === "field" && isField(real),
      several,
      text: isWriting(real) && !page.closed(real) ? page.valueOf(real).slice(0, 2000) : "",
    };
    facts.hidden = [facts.name, shown, title, ...pictures, message.subject, message.text, ...message.to, ...message.others].some((t) => t.includes(clean.NOTE));
    facts.is = JSON.stringify([facts.name, facts.role, facts.shown, facts.title, facts.pictures]);
    const seen = [facts.message, facts.action, facts.address, clean.amounts(facts.near)];
    // `all` counts for what costs money, gives access or goes to people. Other forms may have fields that change by themselves.
    facts.sends = JSON.stringify([...seen, amounts(form)]);
    facts.all = JSON.stringify([...seen, amounts(form), everything(form)]);
    return facts;
  };

  /** Whether it is no longer what the user or the check agreed to. */
  const differs = (agreed) => Boolean(agreed) && page.facts({ n: agreed.n, act: agreed.act, ctrl: agreed.ctrl })[agreed.by] !== agreed.what;

  /** Which field has the keys now. */
  page.focusNow = () => {
    const el = focused();
    if (!el || el === doc.body || el === doc.documentElement) return { none: true };
    if (el instanceof HTMLIFrameElement) return { frame: true };
    return { n: page.numberOf(el), closed: page.closed(el), writes: Boolean(editorOf(el)) && !(el instanceof HTMLInputElement && /^(checkbox|radio|range|color|file|button|submit|reset|image)$/.test(el.type)) };
  };

  // ---- getting an element ready ----

  // Our own sign does not count. It makes room before anything is pressed.
  const over = (root, x, y) => {
    const el = safe(root).elementFromPoint(x, y);
    return el && el === page.signHost ? safe(root).elementsFromPoint(x, y).find((e) => e !== el) || null : el;
  };
  const top = (x, y) => {
    let el = over(document, x, y);
    for (let root; el instanceof HTMLElement && (root = chrome.dom.openOrClosedShadowRoot(el)); ) {
      const inner = over(root, x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  };
  page.at = top;
  const reaches = (hit, el) => {
    if (!hit) return false;
    if (within(hit, el)) return true;
    const label = safe(hit).closest?.("label");
    return Boolean((label && label.control === el) || (el instanceof HTMLLabelElement && el.control === hit));
  };

  /** Scrolls the element into view and gives a point on which a click reaches it. */
  page.prepare = async ({ n }) => {
    const el = page.element(n);
    if (!el) return { error: "stale" };
    if (!same(n, el)) return { error: "stale" };
    if (safe(el).disabled || safe(el).getAttribute("aria-disabled") === "true") return { error: "off" };
    let target = el;
    // The real checkbox is often hidden below its label.
    if (isField(el) && /^(checkbox|radio|file)$/.test(el.type) && !page.visible(el)) target = [...(el.labels || [])].find((l) => page.visible(l)) || el;
    const boxOf = () => [...safe(target).getClientRects()].find((r) => r.width > 1 && r.height > 1) || safe(target).getBoundingClientRect();
    let box = boxOf();
    if (!box.width || !box.height) return { error: "hidden" };
    if (box.top < 60 || box.bottom > innerHeight - 60 || box.left < 0 || box.right > innerWidth) {
      safe(target).scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      await pause(60);
    }
    // Things that slide in need a moment before they stand still.
    for (let i = 0; i < 12; i++) {
      const old = boxOf();
      await pause(30);
      box = boxOf();
      if (Math.abs(old.x - box.x) < 1 && Math.abs(old.y - box.y) < 1) break;
    }
    if (!page.element(n)) return { error: "stale" };
    // Our cursor stands beside the middle, so that the name of the button can still be read.
    const beside = (x, y) => {
      const p = { x: x + Math.min(box.width / 4, 40), y: y + Math.min(box.height / 4, 12) };
      const on = box.width >= 40 && p.x < Math.min(box.right, innerWidth) - 2 && p.y < Math.min(box.bottom, innerHeight) - 2;
      const at = on && top(p.x, p.y);
      return at && (reaches(at, el) || reaches(at, target)) ? p : { x, y };
    };
    let hit = null;
    let inner = null;
    for (const [fx, fy] of [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.2], [0.5, 0.8], [0.08, 0.15], [0.92, 0.85], [0.05, 0.5], [0.95, 0.5], [0.5, 0.05], [0.5, 0.95]]) {
      const x = Math.min(Math.max(box.x + box.width * fx, 1), innerWidth - 2);
      const y = Math.min(Math.max(box.y + box.height * fy, 1), innerHeight - 2);
      const now = top(x, y);
      // Something else in it, such as the button that deletes on a card, is a question of its own.
      const own = (reaches(now, el) && page.insideOf(now, el)) || (reaches(now, target) && page.insideOf(now, target));
      if (own) inner ||= own;
      else if (reaches(now, el) || reaches(now, target)) return { x, y, drawn: beside(x, y), apart: opensApart(target), box: { x: box.x, y: box.y, width: box.width, height: box.height } };
      hit ||= now;
    }
    if (inner) return { error: "inside", n: page.numberOf(inner) };
    return { error: "covered", by: hit ? page.roleOf(hit) || safe(hit).tagName.toLowerCase() : "" };
  };

  /**
   * Whether a click here may open a tab and does not change this one, so that it can be made with the key for new
   * tabs. That key would also move an ordinary link or form into a new tab, so those are clicked without it.
   */
  function isApart(target) {
    return Boolean(target) && !/^_(self|parent|top)$/i.test(target) && !isFrame(target);
  }
  /** Whether a frame of this page has this name. What is meant for it stays in the page. */
  function isFrame(name) {
    for (let w = window; ; w = w.parent) {
      try {
        if (w[name]?.parent === w && w[name] !== w) return true;
      } catch {
        // A page of another website has no frame with this name.
      }
      if (w === w.parent) return false;
    }
  }
  function opensApart(el) {
    // An address instead of true: a new tab with it will come, unless the page prevents it.
    const apart = (target, url) => isApart(target) && String(url);
    let e = el;
    while (e && !(e instanceof HTMLAnchorElement || e instanceof HTMLAreaElement || /^(submit|image)$/.test(e.type) || isField(e) || e instanceof HTMLSelectElement || e instanceof HTMLLabelElement || safe(e).isContentEditable)) e = outerOf(e);
    if (!e) return true;
    if (e instanceof HTMLAnchorElement || e instanceof HTMLAreaElement) return e.hasAttribute("href") ? apart(e.target || doc.querySelector("base[target]")?.target, e.href) : true;
    if (/^(submit|image)$/.test(e.type)) return e.form ? apart(e.getAttribute("formtarget") || safe(e.form).getAttribute("target"), actionOf(e.form, e)) : true;
    return false;
  }

  /**
   * After a click Chrome lets a page open windows for some seconds, and they would jump in front of the user. A file
   * dialog that nobody sees uses this up. Chrome then only tells the worker the address, which opens it quietly.
   */
  page.useUp = () => {
    try {
      // In a frame of another process the dialog would be real.
      if (!navigator.userActivation?.isActive || !window.top.document) return false;
    } catch {
      return false;
    }
    const input = doc.createElement("input");
    input.type = "file";
    input.click();
    return true;
  };

  // ---- the guard: only the right element hears it ----

  let guard = null;
  const MOUSE = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "auxclick"];
  const MOVES = ["pointermove", "mousemove"];
  const KEYS = ["keydown", "keypress", "beforeinput", "paste", "drop"];

  /** Whether this press or key may go on to the page. */
  const mayPass = (e) => {
    const { el, n } = guard;
    const path = e.composedPath();
    // The user presses Stop in our own bar, which has to work at any moment.
    if (page.signHost && path.includes(page.signHost)) return true;
    let hit = path[0];
    // A closed shadow root hides what is inside, so the place or the caret has to tell.
    if (hit !== el && hit instanceof HTMLElement && chrome.dom.openOrClosedShadowRoot(hit)) hit = (KEYS.includes(e.type) ? focused() : top(e.clientX, e.clientY)) || hit;
    const isKey = KEYS.includes(e.type);
    const right = reaches(hit, el) && (isKey || !page.insideOf(hit, el));
    if (MOVES.includes(e.type)) {
      guard.over ||= right;
      return true;
    }
    let ok = right;
    if (isKey) ok = (right || guard.anywhere) && !page.closed(editorOf(hit) || hit);
    // The button may go away or change after it was pressed, so only the first event is compared.
    else if (!guard.pressed) ok = right && same(n, el);
    else if (/^(click|mouseup|pointerup)$/.test(e.type)) ok = true;
    // What the user or the check agreed to must stand there until the very last event.
    const counts = safe(el).isConnected && (!guard.pressed || /^(click|mouseup|pointerup)$/.test(e.type));
    if (!ok || (counts && differs(guard.agreed))) return false;
    guard.heard = true;
    if (e.type === "beforeinput") guard.into = path[0];
    // Enter in a form also makes a click on its button.
    if (!isKey || e.key === "Enter" || e.key === " ") guard.pressed = true;
    if (guard.quiet && /^(click|keydown)$/.test(e.type)) page.useUp();
    return true;
  };
  const onEvent = (e) => {
    if (!guard || !e.isTrusted) return;
    let ok = false;
    try {
      ok = mayPass(e);
    } catch { /* What cannot be looked at does not pass. */ }
    if (ok || MOVES.includes(e.type)) return;
    guard.wrong = true;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  for (const type of [...MOVES, ...MOUSE, ...KEYS]) window.addEventListener(type, onEvent, { capture: true, passive: false });
  // A page can move the caret in the moment before the text comes.
  window.addEventListener("input", (e) => guard?.into && e.isTrusted && e.composedPath()[0] !== guard.into && (guard.elsewhere = true), { capture: true, passive: true });

  /** From now on a click or key that would reach anything but this element is cancelled. */
  page.guard = ({ n, anywhere = false, agreed = null, quiet = false }) => {
    const el = n ? page.element(n) : focused();
    if (!el) return { error: "stale" };
    guard = { el, n: n || page.numberOf(el), anywhere, agreed, quiet, heard: false, wrong: false, over: false, pressed: false };
    return {};
  };
  page.heard = () => (guard ? { heard: guard.heard, wrong: guard.wrong, elsewhere: guard.elsewhere === true, over: guard.over, same: Boolean(safe(guard.el).isConnected && same(guard.n, guard.el)) } : null);
  page.unguard = () => {
    const last = page.heard();
    // Some pages change the address of a link while it is pressed.
    if (last && safe(guard.el).isConnected) last.leads = opensApart(guard.el);
    guard = null;
    return last;
  };

  // ---- the user's own hand ----

  const PRESS_MS = 5000;
  const CAN_SEND = "button, input[type=submit], input[type=image], input[type=button], a[href], [role=button], [role=link]";
  const OTHERS = "form, button, input, select, textarea, [contenteditable]";
  /** The button or link under a press, or the one that its label belongs to. A listener on plain words makes no button of them. */
  const sendingOf = (e) => {
    const [first] = e.composedPath();
    const isShut = first instanceof HTMLElement && chrome.dom.openOrClosedShadowRoot(first) && !first.shadowRoot;
    const path = isShut ? [] : e.composedPath();
    if (isShut) for (let el = (e.type === "keydown" || (!e.clientX && !e.clientY) ? focused() : top(e.clientX, e.clientY)) || first; el; el = outerOf(el)) path.push(el);
    for (const at of path) {
      const el = at instanceof HTMLLabelElement ? at.control : at;
      if (at instanceof HTMLLabelElement && !el) return null;
      if (!(el instanceof Element)) continue;
      // What holds fields or other buttons is a part of the page, whatever it calls itself.
      if (safe(el).matches(CAN_SEND)) return el === doc.body || el === doc.documentElement || safe(el).matches(":disabled") || safe(el).querySelector(OTHERS) ? null : el;
      if (isField(el) || el !== at) return null;
    }
    return null;
  };
  /** What a key was pressed on: Enter in a field, or Enter or space on a button. */
  const keyOn = (e) => {
    if (e.repeat || e.isComposing || !/^(Enter| )$/.test(e.key)) return null;
    const field = editorOf(e.composedPath()[0]);
    const isField = Boolean(field && !safe(field).matches(CAN_SEND));
    // A space is a press only on a button, which hears of it as a click once the key is up.
    return isField && e.key === " " ? null : { el: isField ? field : sendingOf(e), isField };
  };
  const canSend = (e) => Boolean(e.type === "keydown" ? keyOn(e)?.el : sendingOf(e));
  const bare = (a) => String(a).split("#")[0];
  /** The last press of the user: what it was on, whether it is complete, and what the page has sent since. */
  let hand = null;
  const isHand = (e) => e.isTrusted && !guard && !(page.signHost && e.composedPath().includes(page.signHost));
  const hear = (type, f) => window.addEventListener(type, (e) => isHand(e) && f(e), { capture: true, passive: true });
  hear("pointerdown", (e) => (hand = { el: sendingOf(e), at: performance.now() }));
  hear("keydown", (e) => {
    const press = keyOn(e);
    if (press) hand = { ...press, isWhole: e.key === "Enter", at: performance.now() };
  });
  // Pressing on a button and letting go beside it is no press, and neither is what a page makes of other words.
  hear("click", (e) => hand?.el && !hand.isWhole && sendingOf(e) === hand.el && (hand.isWhole = true));
  window.navigation?.addEventListener("navigate", (e) => {
    if (e.isTrusted && e.formData && hand?.isWhole) hand.sends ||= { url: bare(e.destination.url), by: e.sourceElement };
  });

  /**
   * Whether the user has just pressed the button, or Enter in the field, that sends to this address. The press must
   * be in this document, and not inside of another form than the one that leaves. Each press is good for one form, `n`.
   */
  const isByHand = (url, n) => {
    if (!hand?.el || !hand.isWhole || (hand.used && hand.used !== n) || performance.now() - hand.at >= PRESS_MS) return false;
    const { el, isField: isText, sends } = hand;
    if (sends && sends.url !== bare(url)) return false;
    const fits = (form) => [null, ...fieldsOf(form).filter((b) => /^(submit|image)$/.test(b.type))].some((b) => methodOf(form, b) === "post" && bare(actionOf(form, b)) === bare(url));
    // Without the word of Chrome about which one it is, each form that could have sent this has to fit.
    // (Inside of a shadow root Chrome names only the element around it.)
    const by = sends?.by instanceof HTMLFormElement ? sends.by : sends?.by && formOf(sends.by);
    const forms = by ? [by] : page.all(document, "form").filter(fits);
    const own = formOf(el);
    const isBare = (form) => !fieldsOf(form).some((f) => f.type !== "hidden");
    const is = forms.length > 0 && forms.every((form) => form === own || (!isText && (!own || isBare(form))));
    if (is) hand.used = n;
    return is;
  };
  page.pressed = ({ url = "", n = 0 }) => {
    const counts = url !== "" && isByHand(url, n);
    return { counts, ...(counts ? { isField: hand.isField === true, facts: page.facts({ n: page.numberOf(hand.el), act: hand.isField ? "enter" : "click" }) } : {}) };
  };

  // ---- writing ----

  /** Puts the caret into the field: at its end, or around everything if it is to be replaced. */
  page.focusField = ({ n, clear }) => {
    const el = page.element(n);
    if (!el || !same(n, el)) return { error: "stale" };
    if (page.closed(el)) return { error: "closed" };
    if (isField(el) && (el.disabled || el.readOnly)) return { error: "off" };
    if (!isWriting(el)) return { error: el instanceof HTMLInputElement ? "special" : "no_field" };
    if (focused() !== el && !within(focused(), el)) safe(el).focus();
    if (isField(el)) {
      if (clear) el.select();
      else if (/^(text|search|tel|url|)$/.test(el.type) || el instanceof HTMLTextAreaElement) el.setSelectionRange(el.value.length, el.value.length);
    } else {
      const range = doc.createRange();
      range.selectNodeContents(el);
      if (!clear) range.collapse(false);
      const now = getSelection();
      now.removeAllRanges();
      now.addRange(range);
    }
    return { rich: !isField(el), empty: !page.valueOf(el), several: !(el instanceof HTMLInputElement) };
  };

  page.valueNow = ({ n }) => {
    const el = page.element(n);
    if (!el) return { gone: true };
    return page.closed(el) ? { closed: true } : { value: page.valueOf(el).slice(0, 100_000) };
  };

  const tell = (el) => {
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const setValue = (el, value) => {
    // React and others watch the property of the object, so the one of the class has to be used.
    const type = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(type.prototype, "value").set.call(el, value);
    tell(el);
  };

  /** Writes without real keys: for dates and sliders, and where Chrome does not let us send keys. */
  page.put = ({ n, text, clear }) => {
    const el = page.element(n);
    if (!el || !same(n, el)) return { error: "stale" };
    if (page.closed(el)) return { error: "closed" };
    if (isField(el) && (el.disabled || el.readOnly)) return { error: "off" };
    // Writing into a button would give it another name.
    if (el instanceof HTMLInputElement && /^(button|submit|reset|image|checkbox|radio|file|hidden)$/.test(el.type)) return { error: "no_field" };
    safe(el).focus?.();
    if (isField(el)) setValue(el, clear || !isWriting(el) ? text : el.value + text);
    else if (safe(el).isContentEditable) {
      page.focusField({ n, clear });
      doc.execCommand(text ? "insertText" : "delete", false, text);
    } else return { error: "no_field" };
    return { value: page.valueOf(el).slice(0, 100_000) };
  };

  /** Picks choices of a list by their text. */
  page.choose = ({ n, values, agreed = null }) => {
    const el = page.element(n);
    if (!el || !same(n, el) || differs(agreed)) return { error: "stale" };
    if (!(el instanceof HTMLSelectElement)) return { error: "no_list" };
    if (el.disabled) return { error: "off" };
    if (page.closed(el)) return { error: "closed" };
    const options = [...el.options];
    const text = (o) => squash(o.label || o.text).toLowerCase();
    const picks = [];
    for (const v of values) {
      const want = squash(v).toLowerCase();
      const pick = options.find((o) => text(o) === want) || options.find((o) => o.value.toLowerCase() === want) || options.find((o) => want && text(o).startsWith(want));
      if (!pick || pick.disabled) return { error: "no_choice", value: v, choices: options.map((o) => squash(o.label || o.text)).slice(0, 60) };
      picks.push(pick);
    }
    el.focus();
    if (!el.multiple) el.value = picks[0].value, (el.selectedIndex = options.indexOf(picks[0]));
    else for (const o of options) o.selected = picks.includes(o);
    tell(el);
    return { value: page.valueOf(el) };
  };

  /** A click or key without the debugger. Some pages do not accept it, since it is not a real one. */
  page.press = ({ n, double, key, agreed = null }) => {
    const real = n ? page.element(n) : focused();
    if (!real || (n && !same(n, real)) || differs(agreed)) return { error: "stale" };
    if (page.closed(real)) return { error: "closed" };
    const el = safe(real);
    // Drawings have no such function.
    const click = () => (el.click ? el.click() : el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, view: window })));
    if (key) {
      const go = el.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true, composed: true }));
      if (go && key === "Enter" && real instanceof HTMLInputElement) safe(real.form)?.requestSubmit();
      else if (go && (key === "Enter" || key === " ") && !isWriting(real)) click();
      el.dispatchEvent(new KeyboardEvent("keyup", { key, code: key, bubbles: true, composed: true }));
      return {};
    }
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"]) {
      const Kind = type.startsWith("pointer") ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Kind(type, { bubbles: true, cancelable: true, composed: true, view: window, button: 0 }));
    }
    click();
    if (double) el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true, composed: true, view: window }));
    return {};
  };

  page.scroll = ({ n, by }) => {
    if (n) {
      const el = page.element(n);
      if (!el) return { error: "stale" };
      safe(el).scrollIntoView({ block: "center", behavior: "instant" });
      return {};
    }
    // The page itself, or the biggest part of it that scrolls.
    const can = (e) => safe(e).scrollHeight > safe(e).clientHeight + 4 && /auto|scroll|overlay/.test(getComputedStyle(e).overflowY);
    let box = doc.scrollingElement;
    if (!box || safe(box).scrollHeight <= safe(box).clientHeight + 4) {
      const size = (e) => safe(e).clientWidth * safe(e).clientHeight;
      box = page.all(document, "main, div, section, ul, ol, [role]").filter((e) => can(e) && size(e) > 10_000).sort((a, b) => size(b) - size(a))[0] || box;
    }
    box = safe(box);
    const old = box.scrollTop;
    const step = box.clientHeight * 0.85;
    box.scrollTo({ top: { up: old - step, down: old + step, top: 0, bottom: box.scrollHeight }[by], behavior: "instant" });
    return { moved: Math.round(box.scrollTop - old), end: box.scrollTop + box.clientHeight >= box.scrollHeight - 2 };
  };

  // ---- files ----

  const fileField = (el) => {
    if (el instanceof HTMLInputElement && el.type === "file") return el;
    if (el instanceof HTMLLabelElement && el.control?.type === "file") return el.control;
    const inside = page.all(el, "input[type=file]")[0];
    if (inside) return inside;
    for (let e = outerOf(el), i = 0; e && i < 6; i++, e = outerOf(e)) {
      const near = page.all(e, "input[type=file]");
      if (near.length === 1) return near[0];
      if (near.length > 1) return null;
    }
    return null;
  };

  /** Puts files into the page, from bytes that the program on this computer has checked. */
  page.attach = ({ n, files }) => {
    const el = page.element(n);
    if (!el || !same(n, el)) return { error: "stale" };
    const all = new DataTransfer();
    for (const f of files) all.items.add(new File([Uint8Array.from(atob(f.data), (c) => c.charCodeAt(0))], f.name, { type: f.type || "" }));
    const field = fileField(el);
    if (field) {
      if (field.disabled) return { error: "off" };
      if (files.length > 1 && !field.multiple) return { error: "one_file" };
      field.files = all.files;
      tell(field);
      return { count: field.files.length };
    }
    // No field: a place onto which people drop files.
    for (const type of ["dragenter", "dragover", "drop"]) safe(el).dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: all }));
    return { count: files.length, dropped: true };
  };

  // ---- waiting ----

  /** Only our own sign came or went. */
  const isSign = (m) => m.type === "childList" && [...m.addedNodes, ...m.removedNodes].every((n) => n === page.signHost);

  /** Until nothing has changed for a moment, or until a text is there. */
  page.settle = async ({ text = "", still = 250, max = 2500 }) => {
    const start = Date.now();
    let changed = Date.now();
    const watch = new MutationObserver((list) => {
      if (list.some((m) => m.target !== page.signHost && !isSign(m))) changed = Date.now();
    });
    watch.observe(document, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "style", "hidden", "disabled", "aria-busy", "open"] });
    const want = squash(text).toLowerCase();
    try {
      for (;;) {
        const is = want ? squash(doc.body?.innerText).toLowerCase().includes(want) || page.find({ text: want }).lines.length > 0 : doc.readyState !== "loading" && Date.now() - changed >= still;
        if (is) return { ok: true };
        if (Date.now() - start >= max) return { ok: false };
        await pause(want ? 100 : 50);
      }
    } finally {
      watch.disconnect();
    }
  };

  // ---- pictures ----

  let covers = null;
  const secretBoxes = (open) => {
    const boxes = [];
    const add = (r) => r.width && r.height && boxes.push([r.x, r.y, r.width, r.height].map((v) => Math.round(v)));
    for (const el of page.all(document, "input, textarea")) if (page.closed(el) && el.type !== "hidden") add(el.getBoundingClientRect());
    for (const f of page.all(document, "iframe, frame, object, embed")) {
      let origin = "";
      try { origin = new URL(f.src || f.data || "", location.href).origin; } catch { /* stays closed */ }
      const own = !f.src || /^(about|javascript):/.test(f.src);
      if (page.cardFrame(f) || !(own || open.includes(origin))) add(f.getBoundingClientRect());
    }
    // Texts that the reader would leave out.
    const parts = [];
    const walk = (root) => {
      const it = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let n; (n = it.nextNode()); ) if (/\d/.test(n.data) || /code|pin|otp|tan|码|コード|코드|번호|код/i.test(n.data)) parts.push(n);
      for (const el of safe(root).querySelectorAll("*")) {
        const inner = el instanceof HTMLElement && el !== page.signHost && chrome.dom.openOrClosedShadowRoot(el);
        if (inner) walk(inner);
      }
    };
    walk(document);
    const texts = parts.map((n) => n.data.replace(/\n/g, " "));
    clean.lines(texts).forEach((t, i) => {
      if (t === texts[i]) return;
      const range = doc.createRange();
      range.selectNodeContents(parts[i]);
      for (const r of range.getClientRects()) add(r);
    });
    return boxes;
  };

  /** Paints over everything that no picture may show. `open` are the sites whose frames may be seen. */
  page.cover = ({ open }) => {
    page.uncover();
    const host = doc.createElement("div");
    host.style.cssText = "all:initial!important;position:absolute!important;left:0!important;top:0!important;width:0!important;height:0!important;overflow:visible!important;z-index:2147483647!important;pointer-events:none!important;display:block!important";
    const root = host.attachShadow({ mode: "closed" });
    const boxes = secretBoxes(open);
    for (const [x, y, w, h] of boxes) {
      const d = doc.createElement("div");
      d.style.cssText = `position:absolute;left:${x + scrollX - 2}px;top:${y + scrollY - 2}px;width:${w + 4}px;height:${h + 4}px;background:#6d6779`;
      root.append(d);
    }
    doc.documentElement.append(host);
    // On top of dialogs, which lie above everything else.
    if (host.showPopover) {
      host.popover = "manual";
      try { host.showPopover(); } catch { /* old page */ }
    }
    page.covering = true;
    if (page.signHost) page.signHost.style.setProperty("visibility", "hidden", "important");
    covers = { host, open, boxes: JSON.stringify(boxes) };
    return { count: boxes.length, width: innerWidth, height: innerHeight, scale: devicePixelRatio, full: Math.max(doc.documentElement.scrollHeight, innerHeight), left: scrollX, top: scrollY };
  };
  /** Takes the paint away again and says whether it covered everything until the end. */
  page.uncover = () => {
    if (!covers) return { ok: true };
    const { host, open, boxes } = covers;
    const ok = host.isConnected && JSON.stringify(secretBoxes(open)) === boxes;
    host.remove();
    covers = null;
    page.covering = false;
    if (page.signHost) page.signHost.style.removeProperty("visibility");
    return { ok };
  };
  page.boxOf = ({ n }) => {
    const el = page.element(n);
    if (!el) return { error: "stale" };
    safe(el).scrollIntoView({ block: "center", behavior: "instant" });
    const r = safe(el).getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  };
}
