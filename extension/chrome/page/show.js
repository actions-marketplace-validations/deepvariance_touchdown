// What the user sees of the agent in the page: a cursor, a soft edge, and a small bar that says what happens and has
// Stop. All of it lies in a closed shadow root of its own, so the page cannot read it, and nothing of ours reads it.
// It takes no press except on Stop, and it goes away by itself if nobody renews it.
if (!globalThis.touchdownPage.sign) {
  const page = globalThis.touchdownPage;
  const { doc } = page;
  const ALONE_MS = 10_000;
  const GLIDE_MS = 240;
  const SVG = "http://www.w3.org/2000/svg";
  const BALL =
    "M13.8 2.2C10.2 1.2 6.4 2 4.2 4.2 2 6.4 1.2 10.2 2.2 13.8 5.8 14.8 9.6 14 11.8 11.8 14 9.6 14.8 5.8 13.8 2.2ZM10.9 4.3 11.7 5.1 10.7 6.1 11.3 6.7 10.5 7.5 9.9 6.9 8.9 7.9 9.5 8.5 8.7 9.3 8.1 8.7 7.1 9.7 7.7 10.3 6.9 11.1 6.3 10.5 5.1 11.7 4.3 10.9 5.5 9.7 4.9 9.1 5.7 8.3 6.3 8.9 7.3 7.9 6.7 7.3 7.5 6.5 8.1 7.1 9.1 6.1 8.5 5.5 9.3 4.7 9.9 5.3Z";
  const ARROW = "M4 4 21 10.4 13.2 13.2 10.4 21Z";
  // Everything is set here, so that no style of the page reaches it.
  const HOST =
    "all:initial!important;position:fixed!important;inset:0!important;width:auto!important;height:auto!important;max-width:none!important;max-height:none!important;overflow:visible!important;" +
    "z-index:2147483646!important;pointer-events:none!important;display:block!important;direction:ltr!important;background:none!important;border:0!important;margin:0!important;padding:0!important";
  const STYLE = `
    :host::backdrop { display: none !important; }
    * { box-sizing: border-box; }
    div, svg, button { pointer-events: none; }
    .edge { position: absolute; inset: 0; box-shadow: inset 0 0 0 2px rgba(124, 58, 237, .5), inset 0 0 22px rgba(124, 58, 237, .28); }
    .field { position: absolute; border: 1.5px solid #7c3aed; border-radius: 6px; box-shadow: 0 0 0 1px rgba(255, 255, 255, .8); }
    .cursor { position: absolute; left: 0; top: 0; }
    .cursor svg { position: absolute; left: -4px; top: -4px; filter: drop-shadow(0 1px 2px rgba(27, 24, 34, .35)); }
    .cursor span { position: absolute; left: 17px; top: 17px; padding: 2px 7px; border-radius: 7px; background: #7c3aed; color: #fff; font: 600 11px/1.45 -apple-system, system-ui, "Segoe UI", sans-serif; box-shadow: 0 0 0 1px rgba(255, 255, 255, .85), 0 1px 4px rgba(27, 24, 34, .25); }
    .cursor.left span { left: auto; right: 8px; }
    .cursor.up span { top: auto; bottom: 8px; }
    .ring { position: absolute; width: 44px; height: 44px; margin: -22px; border: 2.5px solid #7c3aed; border-radius: 50%; box-shadow: 0 0 0 2px rgba(255, 255, 255, .85); opacity: 0; }
    .bar { position: absolute; left: 50%; transform: translateX(-50%); bottom: 16px; display: flex; align-items: center; max-width: calc(100% - 24px); height: 36px; padding: 0 4px 0 11px; border-radius: 18px;
      background: #fff; color: #1b1822; border: 1px solid #e7e4ec; box-shadow: 0 2px 12px rgba(27, 24, 34, .16); font: 500 13px/1.4 -apple-system, system-ui, "Segoe UI", sans-serif; }
    .bar.top { bottom: auto; top: 16px; }
    .bar svg { flex: none; margin-right: 8px; }
    .bar span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    button { all: unset; pointer-events: auto; cursor: pointer; flex: none; margin-left: 10px; padding: 4px 11px; border-radius: 14px; background: #f6f4f9; color: #1b1822; font: inherit; font-weight: 600; user-select: none; }
    button:hover { background: #e7e4ec; }
    .ball { fill: #7c3aed; fill-rule: evenodd; }
    .arrow { fill: #7c3aed; stroke: #fff; stroke-width: 1.8; stroke-linejoin: round; paint-order: stroke; }
    [hidden] { display: none !important; }
    @media (prefers-color-scheme: dark) {
      .bar { background: #17151c; color: #f1eef6; border-color: #312d3a; }
      button { background: #2b2734; color: #f1eef6; }
      button:hover { background: #312d3a; }
      .ball { fill: #a78bfa; }
      .edge { box-shadow: inset 0 0 0 2px rgba(167, 139, 250, .6), inset 0 0 22px rgba(139, 92, 246, .35); }
    }`;

  let latest = 0;
  let parts = null;
  let point = null; // where the cursor stands
  let target = null; // where the agent presses, close to it
  let alone = null;
  let begins = null; // waits for the body of a page that has only just begun
  page.signHost = null;

  const make = (name, kind = "div") => {
    const el = doc.createElement(kind);
    if (name) el.className = name;
    return el;
  };
  const drawing = (name, size, path) => {
    const svg = doc.createElementNS(SVG, "svg");
    svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
    const d = doc.createElementNS(SVG, "path");
    d.setAttribute("d", path);
    d.setAttribute("class", name);
    svg.append(d);
    return svg;
  };

  const build = () => {
    const host = make();
    host.setAttribute("aria-hidden", "true"); // The panel says the same to a screen reader, and has Stop too.
    const root = host.attachShadow({ mode: "closed" });
    const style = new CSSStyleSheet();
    style.replaceSync(STYLE);
    root.adoptedStyleSheets = [style];
    const [edge, field, ring, cursor, bar] = ["edge", "field", "ring", "cursor", "bar"].map((n) => make(n));
    const [name, words] = [make("", "span"), make("", "span")];
    const stop = make("", "button");
    const [arrow, ball] = [drawing("arrow", 24, ARROW), drawing("ball", 16, BALL)];
    for (const [svg, size] of [[arrow, 24], [ball, 16]]) for (const side of ["width", "height"]) svg.setAttribute(side, size);
    name.textContent = "Touchdown";
    stop.textContent = "Stop";
    stop.tabIndex = -1;
    cursor.append(arrow, name);
    bar.append(ball, words, stop);
    field.hidden = cursor.hidden = true;
    root.append(edge, field, ring, cursor, bar);
    // The page keeps its caret, and does not take this for a press beside its menu.
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      stop.addEventListener(type, (e) => {
        e.stopPropagation();
        e.preventDefault();
        // Only a hand can press it: what a script of the page makes up is not trusted.
        if (type !== "click" || !e.isTrusted) return;
        try {
          chrome.runtime.sendMessage({ guard: "stop" }).catch(() => {});
        } catch { /* the extension is gone, and so is the agent */ }
      });
    }
    page.signHost = host;
    parts = { host, field, ring, cursor, bar, words, stop };
  };

  const remove = () => {
    clearTimeout(alone);
    page.signHost?.remove();
    page.signHost = parts = point = target = null;
  };

  /** Above everything, also above a dialog that came later. Chrome lets nothing outside of an open one be pressed. */
  const raise = () => {
    const { host } = parts;
    const place = page.all(document, "dialog:modal").at(-1) || doc.documentElement;
    if (host.parentNode !== place) page.safe(place).append(host);
    try {
      host.popover = "manual";
      if (host.matches(":popover-open")) host.hidePopover();
      host.showPopover();
    } catch { /* then the number of its layer has to do */ }
  };
  const isOnTop = () => {
    const box = parts.stop.getBoundingClientRect();
    return box.width > 0 && doc.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === parts.host;
  };

  const USED = "a, button, input, select, textarea, summary, label, iframe, video, [contenteditable], [onclick], [role=button], [role=link], [role=textbox], [role=menuitem], [role=tab], [role=checkbox]";
  /** How much the bar would hide where it is now. */
  const hides = () => {
    const box = parts.bar.getBoundingClientRect();
    let n = 0;
    for (const y of [0.25, 0.75]) for (const x of [0.03, 0.2, 0.4, 0.6, 0.8, 0.97]) if (page.at(box.x + box.width * x, box.y + box.height * y)?.closest(USED)) n++;
    // The place where the agent presses always counts more.
    if (target && target.x > box.left - 16 && target.x < box.right + 16 && target.y > box.top - 16 && target.y < box.bottom + 16) n += 100;
    return n;
  };
  const aside = () => {
    const now = hides();
    if (!now) return;
    parts.bar.classList.toggle("top");
    if (hides() >= now) parts.bar.classList.toggle("top");
  };

  const goTo = ({ x, y, at }, glide) => {
    target = at || { x, y };
    if (point?.x === x && point.y === y) return 0;
    const { cursor, bar } = parts;
    const box = bar.getBoundingClientRect();
    const from = point || { x: box.x + 18, y: box.y + box.height / 2 };
    const far = Math.hypot(x - from.x, y - from.y);
    for (const a of cursor.getAnimations()) a.cancel();
    point = { x, y };
    const where = (p) => `translate(${p.x}px, ${p.y}px)`;
    cursor.hidden = false;
    cursor.style.transform = where(point);
    cursor.classList.toggle("left", x > innerWidth - 100);
    cursor.classList.toggle("up", y > innerHeight - 44);
    const ms = glide && far > 3 ? Math.round(GLIDE_MS * Math.min(1, 0.8 + far / 2000)) : 0;
    if (ms) cursor.animate([{ transform: where(from) }, { transform: where(point) }], { duration: ms, easing: "cubic-bezier(.3, 0, .2, 1)" });
    return ms;
  };

  const press = () => {
    if (!point) return;
    const at = `translate(${point.x}px, ${point.y}px)`;
    parts.ring.animate([{ transform: `${at} scale(.3)`, opacity: 1 }, { opacity: 0.9, offset: 0.6 }, { transform: `${at} scale(1)`, opacity: 0 }], { duration: 420, easing: "ease-out" });
  };

  // What scrolls leaves the outline behind.
  addEventListener("scroll", () => parts && (parts.field.hidden = true), { capture: true, passive: true });

  /**
   * Draws, renews or removes all of it. Calls can overtake each other, so an older `n` changes nothing.
   * `text`: what happens now. `to`: where the cursor goes, and `to.at` where the press is, `glide`: as a movement. `field`: the box of a field that is
   * written into, or false. `pressed`: the ring. Answers how long the movement takes.
   */
  page.sign = (what) => {
    const { n, on, text = "", to = null, glide = false, field, pressed = false } = what;
    if (n < latest) return { wait: 0 };
    latest = n;
    begins?.disconnect();
    begins = null;
    if (!on || !doc.body || window.top !== window) {
      remove();
      if (on && window.top === window) {
        begins = new MutationObserver(() => doc.body && page.sign(what));
        begins.observe(document, { childList: true, subtree: true });
      }
      return { wait: 0 };
    }
    if (!parts) build();
    clearTimeout(alone);
    alone = setTimeout(remove, ALONE_MS);
    const { host, words, field: outline } = parts;
    host.style.cssText = HOST + (page.covering ? ";visibility:hidden!important" : "");
    // With the pointer of the user on Stop, it stays where it is, however long the words are.
    const held = parts.stop.matches(":hover");
    parts.bar.style.width = held ? `${parts.bar.getBoundingClientRect().width}px` : "";
    if (text) words.textContent = text;
    const fresh = !host.isConnected;
    if (fresh || (!page.covering && !isOnTop())) raise();
    const moves = glide && doc.visibilityState === "visible" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    const wait = to ? goTo(to, moves) : 0;
    if (pressed && moves) press();
    if (field !== undefined) {
      outline.hidden = !field;
      if (field) Object.assign(outline.style, { left: `${field.x - 3}px`, top: `${field.y - 3}px`, width: `${field.width + 6}px`, height: `${field.height + 6}px` });
    }
    aside();
    return { wait };
  };
}
