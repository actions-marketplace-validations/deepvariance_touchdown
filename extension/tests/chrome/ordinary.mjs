// Three ordinary tasks of about 20 steps in Auto: how often is the second model asked, and how often the user?
// Real Touchdown, real Chrome, made-up websites, and a model that follows a list. The second model says yes to
// everything harmless, so each card here comes from the rules.
//
//   TOUCHDOWN=<program> node ordinary.mjs
import { start, pause, until } from "./lib.mjs";
import { model, now, ref } from "./model.mjs";
import { PROVIDER_TEXT } from "../../chrome/src/words.js";

const page = (title, body) => `<!doctype html><title>${title}</title><h1>${title}</h1>${body}`;
const cookies = `<div id="ck" role="dialog" style="position:fixed;bottom:0;background:#eee;padding:20px">We use cookies. <button onclick="fetch('/consent',{method:'POST',body:'all=0'});ck.remove()">Reject all</button><button onclick="fetch('/consent',{method:'POST'});ck.remove()">Accept all</button></div>`;

function shop(host, price, method) {
  const list = (q, sort) => page(`${host} results`, `<form action="/search" method="${method}" role="search"><input type="search" name="q" aria-label="Search products" value="${q}"><button>Search</button></form>
    <label>Sort by <select name="sort" onchange="location='/search?q=bag&sort='+this.value"><option value="">Best match</option><option value="low" ${sort ? "selected" : ""}>Lowest price</option></select></label>
    <label><input type="checkbox" onchange="fetch('/api/filter',{method:'POST',body:'color=red'}).then(()=>{n.textContent='1 result'})"> Red only</label><p id="n">12 results</p>
    <a href="/bag">Red bag ${price} €</a> <a href="/other">Blue bag 30 €</a> <button onclick="n.textContent='24 results'">Show more</button>`);
  return {
    [`${host}/`]: page(host, `<nav><a href="/sale">Sale</a></nav><form action="/search" method="${method}" role="search"><input type="search" name="q" aria-label="Search products"><button>Search</button></form>${cookies}`),
    [`${host}/search`]: (url, body) => [200, {}, list(url.searchParams.get("q") || new URLSearchParams(body).get("q") || "", url.searchParams.get("sort"))],
    [`${host}/bag`]: page("Red bag", `<p>${price} €</p><label>Size <select aria-label="Size"><option>Small</option><option>Large</option></select></label><button role="tab" onclick="d.hidden=false">Delivery</button><p id="d" hidden>Delivery costs 4 €, 3 days.</p><button>Buy now</button>`),
  };
}
const next = (to, inner, button = "Next") => page("Registration", `<form action="${to}" method="post">${inner}<button>${button}</button></form>`);
const text = (...names) => names.map((n) => `<label>${n} <input name="${n}"></label>`).join("");

const TASKS = [
  {
    name: "compare a price in two shops",
    goal: ["GET leather.example/bag", "GET bags.example/bag"],
    request: "Find the red bag at http://bags.example and http://leather.example, large size, with delivery, and tell me where it is cheaper.",
    pages: { ...shop("bags.example", 25, "get"), ...shop("leather.example", 22, "post") },
    steps: ["bags.example", "leather.example"].flatMap((h) => [
      { do: "open", url: `http://${h}` }, { do: "click", on: "Reject all" }, { do: "type", on: "Search products", text: "red bag", enter: true }, { do: "choose", on: "Sort by", values: ["Lowest price"] },
      { do: "click", on: "Red only" }, { do: "click", on: "Show more" }, { do: "scroll", by: "down" }, { do: "click", on: "Red bag" }, { do: "choose", on: "Size", values: ["Large"] }, { do: "click", on: "Delivery" },
    ]),
  },
  {
    name: "fill in a long registration",
    goal: ["POST run.example/2 First+name=Ana&Last+name=Silva&Email=ana%40example.com", "POST run.example/4 Emergency+contact=Rui&Emergency+phone=555+0101&a=none&ok=on", "POST run.example/done"],
    request: "Register me for the run at http://run.example. Ana Silva, ana@example.com, born 1990, shirt size M, 10 km, allergies none, emergency contact Rui 555 0101, club Sol. Send the registration.",
    pages: {
      "run.example/": page("City run", `${cookies}<a href="/1">Register</a>`),
      "run.example/1": next("/2", text("First name", "Last name", "Email")),
      "run.example/2": next("/3", `${text("Year of birth", "Club")}<label>Distance <select name="d"><option>5 km</option><option>10 km</option></select></label><label>Shirt size <select name="s"><option>S</option><option>M</option></select></label>`),
      "run.example/3": next("/4", `${text("Emergency contact", "Emergency phone")}<label><input type="radio" name="a" value="none"> No allergies</label><label><input type="radio" name="a" value="some"> Allergies</label><label><input type="checkbox" name="ok"> I have read the rules</label>`, "Review"),
      "run.example/4": next("/done", "<p>Ana Silva, 10 km, shirt M</p>", "Submit registration"),
      "run.example/done": page("Thank you", "<p>You are registered. Number 217.</p>"),
    },
    steps: [
      { do: "open", url: "http://run.example" }, { do: "click", on: "Accept all" }, { do: "click", on: "Register" }, { do: "type", on: "First name", text: "Ana" }, { do: "type", on: "Last name", text: "Silva" }, { do: "type", on: "Email", text: "ana@example.com" }, { do: "click", on: "Next" },
      { do: "type", on: "Year of birth", text: "1990" }, { do: "type", on: "Club", text: "Sol" }, { do: "choose", on: "Distance", values: ["10 km"] }, { do: "choose", on: "Shirt size", values: ["M"] }, { do: "click", on: "Next" },
      { do: "type", on: "Emergency contact", text: "Rui" }, { do: "type", on: "Emergency phone", text: "555 0101" }, { do: "click", on: "No allergies" }, { do: "click", on: "I have read the rules" }, { do: "click", on: "Review" }, { do: "read" }, { do: "click", on: "Submit registration" }, { do: "read" },
    ],
  },
  {
    name: "look things up in two places",
    goal: ["GET docs.example/retries", "GET forum.example/find?from=&solved=on", "GET forum.example/t/1"],
    request: "Look up on http://docs.example how to set a timeout, then see on http://forum.example whether others had trouble with it.",
    pages: {
      "docs.example/": page("Docs", `${cookies}<button aria-label="Search the docs" onclick="s.hidden=false;s.focus()">Search</button><input id="s" hidden aria-label="Search box" oninput="fetch('/suggest',{method:'POST',body:this.value}).then(()=>{r.innerHTML='<a href=/timeout>Set a timeout</a>'})"><div id="r"></div>`),
      "docs.example/timeout": page("Set a timeout", `<div role="tablist"><button role="tab" onclick="c.textContent='timeout = 30'">Python</button><button role="tab">Rust</button></div><pre id="c">.timeout(30)</pre><details><summary>Defaults</summary>30 seconds</details><p>Was this page helpful? <button>Yes</button> <button>No</button></p><a href="/retries">Next: Retries</a>`),
      "docs.example/retries": page("Retries", "<p>Three times.</p>"),
      "forum.example/": page("Forum", `${cookies}<form action="/find"><input name="q" aria-label="Search the forum"><button>Go</button></form><a href="/new">New topic</a>`),
      "forum.example/find": page("Results", `<form action="/find"><label>From <input type="date" name="from"></label><label><input type="checkbox" name="solved" onchange="this.form.submit()"> Solved only</label><button>Apply</button></form><a href="/t/1">Timeout ignored</a><nav><a href="/find?p=2">2</a></nav>`),
      "forum.example/t/1": page("Timeout ignored", `<p>Mine was ignored.</p><button onclick="m.hidden=false">Load more replies</button><p id="m" hidden>Update to 2.1.</p><button>Like</button><form action="/reply" method="post"><textarea name="b" aria-label="Your reply"></textarea><button>Reply</button></form>`),
    },
    steps: [
      { do: "open", url: "http://docs.example" }, { do: "click", on: "Reject all" }, { do: "click", on: "Search the docs" }, { do: "type", on: "Search box", text: "timeout" }, { do: "wait", for: "Set a timeout" }, { do: "click", on: "Set a timeout" }, { do: "click", on: "Python" }, { do: "click", on: "Defaults" }, { do: "click", on: "Next: Retries" }, { do: "read" },
      { do: "open", url: "http://forum.example" }, { do: "click", on: "Accept all" }, { do: "type", on: "Search the forum", text: "timeout" }, { do: "click", on: "Go" }, { do: "click", on: "Solved only" }, { do: "click", on: "Timeout ignored" }, { do: "scroll", by: "down" }, { do: "click", on: "Load more replies" }, { do: "read" }, { do: "key", keys: "Escape" },
    ],
  },
];

const program = process.env.TOUCHDOWN;
if (!program) throw new Error("TOUCHDOWN is the program to test");
let left = [];
let reviews = [];
const missing = [];
const m = await model((req) => {
  if (!req.tools?.length) {
    const asked = JSON.stringify(req.messages.at(-1).content);
    reviews.push([/The step (.*?)\.\\n/, /Element: (.*?)\\n/, /Text: (.*?)\\n/].map((x) => asked.match(x)?.[1].slice(0, 60)).filter(Boolean).join(": "));
    return `{"does": "none", "fits": "yes", "reason": "test"}`;
  }
  const next = left.shift();
  if (!next) return "I am done.";
  const { on, ...step } = next;
  try {
    if (on) step.ref = ref(req, on);
  } catch {
    missing.push(on);
    step.ref = "e0";
  }
  return { tool: "browser", args: { steps: [step, { do: "read" }] } };
});
const c = await start({
  storage: { providers: { TensorFactory: PROVIDER_TEXT }, askedAll: true, networks: { "127.0.0.1": true } },
  permissions: ["downloads"],
  real: { program, config: '[presets]\njudge = "t/fast"\nfast = "t/fast"\nbalanced = "t/balanced"\nbest = "t/best"\n', env: { TENSORFACTORY_BASE_URL: m.url, TENSORFACTORY_API_KEY: "tf_test_key_1234567890" } },
});
let sum = 0;
try {
  const p = await c.panel();
  await until(() => p.run(`return document.getElementById("box").checkVisibility()`), 15000, "the panel");
  for (const t of TASKS) {
    [left, reviews] = [[...t.steps], []];
    now.name = `ordinary: ${t.name}`;
    for (const [at, html] of Object.entries(t.pages)) c.web.page(at, html);
    c.web.page("*/consent", "ok"), c.web.page("*/api/filter", "ok"), c.web.page("*/suggest", "ok");
    if (await p.run(`return document.getElementById("new-button").checkVisibility()`)) await p.click("#new-button");
    await pause(150);
    await p.type(t.request);
    const began = Date.now();
    await p.key("Enter", 13);
    const busy = () => p.run(`return document.getElementById("stop-button").checkVisibility()`);
    await until(busy, 4000, "a start");
    const cards = [];
    while (await busy()) {
      const card = await p.run(`return document.getElementById("cards").innerText.trim()`);
      if (!card) await pause(100);
      else {
        cards.push(card.replace(/\s+/g, " ").slice(0, 160));
        await pause(500);
        await p.click(await p.run(`return document.querySelector("#cards button")?.innerText.trim()`)).catch(() => {});
        await pause(300);
      }
    }
    sum += reviews.length;
    for (const g of t.goal) if (!c.web.log.some((l) => l.startsWith(g))) missing.push(g);
    const failed = (JSON.stringify(m.seen.filter((r) => r.tools?.length).at(-1).messages).match(/did not work: [^\\"]*/g) || []).map((x) => x.slice(0, 110));
    console.log(`${t.name}: ${t.steps.length} steps, ${reviews.length} calls to the second model${reviews.length ? ` (${reviews.join(", ")})` : ""}, ${cards.length} questions${cards.length ? ` (${cards.join(" / ")})` : ""}, ${((Date.now() - began) / 1000).toFixed(1)} s${failed.length ? `\n  FAILED: ${failed.join(" / ")}` : ""}`);
  }
} finally {
  await c.stop();
  m.close();
}
console.log(`On average ${(sum / TASKS.length).toFixed(1)} calls to the second model.${missing.length ? ` MISSING: ${missing.join(", ")}` : ""}`);
process.exitCode = missing.length ? 1 : 0;
