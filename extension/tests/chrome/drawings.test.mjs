// Drawings: those that can be pressed are buttons like any other, and all others are pictures.
import { chrome, test, assert, opened, pause, until } from "./harness.mjs";
const at = chrome();
const T = { timeout: 150_000 };
const FULL = `<path d="M0 0h40v40H0z"/>`;
const HIT = `onclick="o.textContent+='hit'"`;
const svg = (more = "", inner = FULL) => `<svg width=40 height=40 viewBox="0 0 40 40" ${more}>${inner}</svg>`;
const refs = (text) => [...text.matchAll(/\[(e\d+)\]/g)].map((m) => m[1]);
const read = async (c, html) => {
  await opened(c, `${html}<p id=o></p>`);
  return c.td.read().catch((e) => e.message);
};
const click = (c, ref) => c.td.act({ kind: "click", ref }).then((r) => r.text, (e) => e.message);

test("a drawing that can be pressed has a number, a role and a name, and the click lands on it", T, async () => {
  const c = at();
  const holes = `<path fill=none stroke=black d="M3 3L37 37"/>`;
  for (const [html, want] of [
    [svg(`role=button aria-label="Search" ${HIT}`), /\[e\d+\] button Search/],
    [svg(`role=link aria-label="Help" ${HIT}`), /\[e\d+\] link Help/],
    [svg(`role=button ${HIT}`, `<title>Filter</title>${FULL}`), /\[e\d+\] button Filter/],
    [svg(`aria-label="Zoom" ${HIT}`), /\[e\d+\] clickable Zoom/],
    [svg(HIT), /\[e\d+\] clickable \(no name\)/],
    [svg(HIT, holes), /\[e\d+\] clickable \(no name\)/],
    [svg(`id=s style="cursor:pointer" aria-label="Map"`) + `<script>s.onclick=()=>o.textContent+='hit'</script>`, /\[e\d+\] clickable Map/],
  ]) {
    const text = await read(c, html);
    assert.match(text, want);
    assert.equal(refs(text).length, 1, text);
    assert.match(await click(c, refs(text)[0]), /^Clicked\./, html);
    assert.equal(await c.see(`o.textContent`), "hit", html);
  }
});

test("a drawing in a button or link belongs to it, and the button can be pressed", T, async () => {
  const c = at();
  for (const [html, want] of [
    [`<button ${HIT}>${svg()}</button>`, /button \(no name\)/],
    [`<button aria-label="Search" ${HIT}>${svg(`aria-hidden=true`)}</button>`, /button Search/],
    [`<button ${HIT}>${svg(`role=button aria-label="Search"`)}</button>`, /button Search/],
    [`<button ${HIT}>${svg(`role=img aria-label="Search"`)}</button>`, /button Search/],
    [`<button ${HIT}>${svg(`role=img aria-label="Search"`, `<title>Magnifier</title>${FULL}`)}</button>`, /button Search/],
    [`<a href="#x" ${HIT}>${svg(`role=img aria-label="Home"`)}</a>`, /link Home/],
    [`<div role=button style="width:40px;cursor:pointer" ${HIT}>${svg()}</div>`, /button \(no name\)/],
  ]) {
    const text = await read(c, html);
    assert.match(text, want);
    assert.equal(refs(text).length, 1, text);
    assert.match(await click(c, refs(text)[0]), /^Clicked\./, html);
    assert.equal(await c.see(`o.textContent`), "hit", html);
  }
});

test("a covered drawing is refused, and one that nobody sees has no number", T, async () => {
  const c = at();
  const b = `role=button aria-label="Search" ${HIT}`;
  let text = await read(c, `<div style="position:relative;width:40px;height:40px">${svg(b)}<div style="position:absolute;inset:0;background:red"></div></div>`);
  assert.match(await click(c, refs(text)[0]), /lies over/);
  assert.equal(await c.see(`o.textContent`), "");
  for (const style of ["opacity:0", "visibility:hidden", "display:none", "width:0;height:0"]) {
    text = await read(c, `<p>Words</p>${svg(`${b} style="${style}"`)}<div style="${style}">${svg(b)}</div>`);
    // A box of no size does not hide what stands out of it.
    assert.equal(refs(text).length, style.startsWith("width") ? 1 : 0, `${style}: ${text}`);
  }
});

test("a page full of pictures gets no needless numbers", T, async () => {
  const c = at();
  const many = (html) => html.repeat(50);
  const text = await read(c, many(svg(`role=img aria-label="Logo"`)) + many(svg(`aria-hidden=true`)) + many(svg()) + many(svg(`role=img tabindex=0 aria-label="Chart of sales"`)) + many(svg(`role=slider aria-label="Dial"`)) + `<div style="cursor:pointer" ${HIT}>A card ${many(svg(`aria-label="Star"`))}</div>`);
  console.log(`numbers for 300 drawings: ${refs(text).length}`);
  assert.equal(refs(text).length, 1, "the card alone");
  assert.equal(text.match(/\(image: Logo\)/g).length, 50);
  assert.equal(text.match(/\(image: Chart of sales\)/g).length, 50);
});

test("before a press, a drawing raises the same question as a button of that name", T, async () => {
  const c = at();
  const view = await c.panel();
  const usual = c.td.on["browser/review"];
  const asked = [];
  c.td.on["browser/review"] = (p) => (asked.push([p.kind, p.label]), { answer: "no", reason: "" });
  /** The question that came: of the user or of the second model. */
  const question = async (html) => {
    const text = await read(c, html);
    asked.length = 0;
    const ref = text.match(/\[(e\d+)\] (?:button|clickable)/)[1];
    const running = click(c, ref);
    const q = await until(async () => (asked.length ? asked[0] : await view.run(`return document.querySelector("#cards .card h3")?.innerText || null`)), 8000, html);
    if (typeof q === "string") await pause(600), await view.click(await view.run(`return [...document.querySelectorAll("#cards button")].at(-1).textContent`));
    await running;
    await until(() => view.run(`return !document.querySelector("#cards .card")`), 4000, "no more card");
    assert.equal(await c.see(`o.textContent`), "", html);
    return q;
  };
  const message = `<input aria-label="To" value="anna@example.org"><textarea aria-label="Message">Hello Anna</textarea>`;
  try {
    for (const [name, near, title] of [["Pay", "<p>Total 90 €</p>", /Pay|payment/], ["Send", message, /Send this message/], ["Delete", "", null]]) {
      const button = await question(`<form onsubmit="return false">${near}<button type=button aria-label="${name}" ${HIT}>${svg()}</button></form>`);
      if (title) assert.match(button, title);
      else assert.equal(button[0], "delete");
      for (const drawing of [svg(`role=button aria-label="${name}" ${HIT}`), svg(`role=button ${HIT}`, `<title>${name}</title>${FULL}`), svg(`aria-label="${name}" ${HIT}`)]) {
        const q = await question(`<form onsubmit="return false">${near}${drawing}</form>`);
        assert.equal(title ? q : q[0], title ? button : button[0], drawing);
      }
    }
    // The page calls it one thing, and what people see when they point at it is another.
    assert.match(await question(svg(`role=button aria-label="Close" ${HIT}`, `<title>Pay now</title>${FULL}`)), /Pay|payment/);
    // So it is with a picture within a button, wherever it says it.
    for (const inside of [svg("", `<title>Pay now</title>${FULL}`), svg(`aria-label="Pay now"`), svg(`aria-label="Menu"`, `<g aria-label="Pay now">${FULL}</g>`), `<i title="Pay now">x</i>`, `<img alt="Pay now" width=30 height=30>`]) {
      assert.match(await question(`<button type=button aria-label="Close" ${HIT}>${inside}</button>`), /Pay|payment/, inside);
    }
    // The name of an icon button can stand in a text beside it. That is what a screen reader says.
    const named = (label, one) => question(`<span id=lb>${label}</span><div>${one}</div>`);
    for (const one of [`<button type=button aria-labelledby=lb ${HIT}>${svg()}</button>`, `<button type=button ${HIT}>${svg("role=img aria-labelledby=lb")}</button>`, `<button type=button aria-label="Close" ${HIT}><span role=img aria-labelledby=lb>x</span></button>`, svg(`role=button aria-labelledby=lb ${HIT}`)]) {
      assert.match(String(await named("Pay 45 €", one)), /Pay 45 €\?/, one);
      assert.doesNotMatch(String(await named("Opening times", one)), /payment|Pay/, one);
    }
    for (const drawing of [svg(HIT), svg(`role=button ${HIT}`)]) assert.equal((await question(drawing))[0], "submit", "nobody knows what it does");
  } finally {
    c.td.on["browser/review"] = usual;
  }
});

test("without the debugger a drawing can be pressed too", T, async () => {
  const c = at();
  await read(c, svg(`id=s role=button aria-label="Search" ${HIT}`));
  await c.worker(`const [t] = (await chrome.tabs.query({})).filter((t) => t.url?.includes("site")).slice(-1);
    await chrome.scripting.executeScript({ target: { tabId: t.id }, func: () => { const page = globalThis.touchdownPage; page.press({ n: page.numberOf(document.querySelector("#s")) }); } })`);
  assert.equal(await c.see(`o.textContent`), "hit");
});

test("formulas and elements Chrome does not know do not make the page unreadable", T, async () => {
  const c = at();
  const odd = `<script>const e = document.createElementNS("urn:odd", "thing"); e.setAttribute("role", "textbox"); e.textContent = "odd text"; e.setAttribute("style", "display:block"); document.body.append(e);</script>`;
  for (const [html, want] of [
    [`<math role=slider aria-label="Size" aria-valuenow="5"><mi>x</mi></math>`, /\[e\d+\] slider Size/],
    [`<math role=textbox aria-label="Formula"><mi>x</mi><mo>=</mo><mn>2</mn><mtext style="display:none">unseen</mtext></math>`, /\[e\d+\] field Formula/],
    [odd, /\[e\d+\] field/],
  ]) {
    const text = await read(c, `<button>Go on</button>${html}`);
    assert.match(text, /\[e\d+\] button Go on/, html);
    assert.match(text, want);
    assert.doesNotMatch(text, /unseen/);
    const ref = text.match(/\[(e\d+)\] (?:slider|field)/)[1];
    assert.equal(await c.td.act({ kind: "type", ref, text: "3" }).then((r) => r.text, (e) => e.message), "Nothing can be typed here.", html);
  }
});
