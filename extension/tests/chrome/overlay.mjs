// Looks at what the extension draws into a page, from outside. A closed shadow root is open only for Chrome's test door.
import { pause, until } from "./lib.mjs";

/** A line to the page whose address has `part`, brought to the front of its window. */
export async function pageOf(c, part, { front = true } = {}) {
  const { targetId } = await c.target((t) => t.type === "page" && t.url.includes(part));
  if (front) await c.send("Target.activateTarget", { targetId });
  const s = await c.attach(targetId);
  if (front) await pause(150);
  const at = {
    session: s,
    run: (code) => c.evaluate(s, `return ${code}`),
    send: (method, params) => c.send(method, params, s),
    /** A real press at a place, without the help of the page. */
    async press(x, y) {
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) c.send("Input.dispatchMouseEvent", { type, x, y, ...(type === "mouseMoved" ? {} : { button: "left", clickCount: 1 }) }, s).catch(() => {});
    },
    /** A press made up by a script, as if one had got into our shadow root. */
    madeUp: () => at.overlay(true),
    /** `{text, top, bar, stop, cursor, moves, field, hidden}` or null if nothing of ours is there. */
    async overlay(press = false) {
      const { root } = await c.send("DOM.getDocument", { depth: -1, pierce: true }, s);
      const find = (n) => (n.attributes?.join(" ").split(" ").includes("bar") && n.inClosed ? n : [...(n.children || []), ...(n.shadowRoots || []).map((r) => (r.children?.forEach((x) => (x.inClosed = r.shadowRootType === "closed")), r))].reduce((f, x) => f || find(x), null));
      const bar = find(root);
      if (!bar) return null;
      const { object } = await c.send("DOM.resolveNode", { nodeId: bar.nodeId }, s).catch(() => ({}));
      if (!object) return null;
      const look = function (press) {
        if (press) this.querySelector("button").click();
        const r = this.getRootNode();
        const box = (e) => (({ x, y, width, height }) => ({ x, y, width, height }))(e.getBoundingClientRect());
        const cursor = r.querySelector(".cursor");
        const field = r.querySelector(".field");
        const m = new DOMMatrix(getComputedStyle(cursor).transform);
        return {
          presses: window.presses?.length, text: this.querySelector("span").textContent, top: this.classList.contains("top"), bar: box(this), stop: box(this.querySelector("button")), edge: box(r.querySelector(".edge")),
          cursor: cursor.checkVisibility() ? { x: m.e, y: m.f } : null, moves: cursor.getAnimations().length > 0, rings: r.querySelector(".ring").getAnimations().length,
          field: field.checkVisibility() ? box(field) : null, hidden: getComputedStyle(this).visibility === "hidden", parent: r.host.parentNode?.nodeName, backdrop: getComputedStyle(r.host, "::backdrop").display,
        };
      };
      return (await c.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: String(look), arguments: [{ value: press }], returnByValue: true }, s)).result.value ?? null;
    },
    shows: (what, ms = 4000) => until(async () => { const o = await at.overlay(); return o && what(o) ? o : null; }, ms, `the bar: ${what}`),
    close: () => c.send("Target.detachFromTarget", { sessionId: s }).catch(() => {}),
  };
  return at;
}
