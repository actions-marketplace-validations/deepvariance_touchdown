// Pictures of every state of the panel, for looking at them, and the five for the store.
//
//   node shots.mjs <folder, or - for none> [store folder, or -] [part of a name]
import fs from "node:fs";
import path from "node:path";
import { start, pause, until } from "./lib.mjs";

const [, , to = "shots", store = "-", only = ""] = process.argv;
if (to !== "-") fs.mkdirSync(to, { recursive: true });
const never = () => new Promise(() => {});
const TF = { id: "tf/a", name: "Model A", provider: "TensorFactory", local: false, ask: true };
const MODEL = { id: "m1", name: "Kestrel 2", provider: "Example AI", local: false };
const page = (title, body) => `<!doctype html><title>${title}</title><style>body{font:15px/1.6 -apple-system,system-ui,sans-serif;margin:0;color:#22252b;background:#fff}header{padding:18px 40px;border-bottom:1px solid #e5e7eb;font-weight:600;font-size:18px}main{padding:28px 40px;max-width:900px}h1{font-size:26px;margin:0 0 14px}label{display:block;margin:14px 0 4px;font-size:13px;color:#555}input,textarea{font:inherit;width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid #c9ccd3;border-radius:8px}textarea{height:210px}button{font:inherit;border:0;border-radius:8px;background:#1f5fbf;color:#fff;padding:9px 18px;margin-top:16px}table{border-collapse:collapse;width:100%}td,th{border-bottom:1px solid #e5e7eb;padding:12px 8px;text-align:left}</style>${body}`;
const PAGES = {
  "northbeans.example/": page("North Beans", `<header>North Beans</header><main><h1>Wholesale prices, June</h1><p>All prices are for one bag of a kilogram.</p><table><tr><th>Coffee</th><th>May</th><th>June</th></tr><tr><td>House blend</td><td>14.20</td><td>14.60</td></tr><tr><td>Dark roast</td><td>15.10</td><td>15.10</td></tr><tr><td>Decaf</td><td>16.00</td><td>15.40</td></tr><tr><td>Single farm</td><td>19.50</td><td>20.10</td></tr></table><p>Orders before noon leave on the same day.</p></main>`),
  "mail.example/": page("Mail", `<header>Mail</header><main><h1>New message</h1><form onsubmit="event.preventDefault()"><label for=to>To</label><input id=to><label for=s>Subject</label><input id=s><label for=t>Message</label><textarea id=t></textarea><button>Send</button></form></main>`),
};

async function open(options = {}) {
  const c = await start({ ...options, storage: { terminal: false, ...options.storage }, host: { info: { model: MODEL, reviewer: MODEL, ...options.info }, on: { "session/prompt": never, ...options.on } } });
  c.td.models = [MODEL, { id: "m2", name: "Small Fox", provider: "Ollama", local: true }, TF];
  for (const [at, html] of Object.entries(PAGES)) c.web.page(at, html);
  return c;
}
const ready = (p) => until(() => p.run(`return document.getElementById("box")?.checkVisibility()`), 8000, "the box");
const LOOKS = [["light", {}], ["dark", { dark: true }], ["narrow", { width: 320, height: 640 }]];
/** One state in all three looks. */
async function shots(name, options, act = async () => {}, before = async () => {}) {
  if (only && !new RegExp(only).test(name)) return;
  for (const [look, view] of LOOKS) {
    const c = await open(options);
    try {
      await before(c);
      const p = await c.panel(view);
      await act(c, p);
      await pause(350);
      await p.shot(path.join(to, `${name}-${look}.png`));
      if (c.errors.length) console.log(name, look, c.errors);
    } catch (e) {
      console.log(name, look, "failed:", e.message);
    } finally {
      await c.stop();
    }
  }
}
async function task(c, p, words) {
  await ready(p);
  await p.type(words);
  await p.key("Enter", 13);
  await until(() => c.td.of("session/prompt").length, 5000, "the task");
  return c.td.of("session/prompt")[0].session;
}
const steps = (c, s, list, last = "") => {
  list.forEach((title, i) => {
    c.td.update(s, { kind: "step", step: i, title });
    c.td.update(s, { kind: "step_end", step: i, title, ok: !title.startsWith("Could"), summary: title.startsWith("Could") ? "The page did not load." : "" });
  });
  if (last) c.td.update(s, { kind: "step", step: 99, title: last });
};
const DONE = ["Opened northbeans.example", "Read the price list"];
const ANSWER = "Two prices changed upwards in June:\n\n- **House blend** from 14.20 to 14.60\n- **Single farm** from 19.50 to 20.10\n\nDecaf is cheaper now, 15.40 instead of 16.00. Dark roast stayed the same.";

/** A real step that asks before a message goes out, in a session of the panel. */
async function askFirst(c, p) {
  const words = "Write Dana that the June prices are out, and what changed.";
  const s = await task(c, p, words);
  await c.td.request("browser/begin", { session: s, task: 1, terminal: false, project: "", mode: "auto", model: MODEL, request: [words] });
  c.td.session = s;
  c.td.task = 1;
  await c.td.act({ kind: "open", url: "http://mail.example/" });
  const text = "Hi Dana,\n\nthe June prices are out. House blend is 14.60 now and single farm 20.10. Decaf went down to 15.40.\n\nBest, Sam";
  await c.td.act({ kind: "fill", fields: [{ ref: await c.td.ref("field To"), value: "dana@corner-cafe.example" }, { ref: await c.td.ref("field Subject"), value: "June prices" }, { ref: await c.td.ref("field Message"), value: text }] });
  steps(c, s, ["Opened mail.example", "Filled in the message"], "Sending the message");
  c.td.act({ kind: "click", ref: await c.td.ref("button Send") }).catch(() => {});
  await p.wait("Send this message?");
}
const settings = async (c, p) => {
  await ready(p);
  await p.click("#settings-button");
  await p.wait("Who may get your pages");
};

if (to !== "-") {
  await shots("01-first-start", { storage: { consent: null } }, (c, p) => p.wait("Where it goes"));
  await shots("02-start", {}, (c, p) => ready(p));
  await shots("03-all-websites", { sites: [], storage: { askedAll: false } }, async (c, p) => { await ready(p); await p.type("Compare the prices"); await p.key("Enter", 13); await p.wait("Which websites"); });
  await shots("04-provider", { info: { model: TF } }, (c, p) => p.wait("Use TensorFactory"));
  await shots("05-working", {}, async (c, p) => steps(c, await task(c, p, "What changed in the June prices of North Beans?"), DONE, "Comparing the prices"));
  await shots("06-asks-first", {}, askFirst);
  // A long name loses its beginning, since its owner stands at the end.
  await shots("32-long-name", {}, async (c, p) => {
    const s = await task(c, p, "Is the bag in stock?");
    Object.assign(c.td, { session: s, task: 1 });
    await c.td.request("browser/begin", { session: s, task: 1, terminal: false, project: "", mode: "auto", model: MODEL, request: ["Is the bag in stock?"] });
    c.web.page("shop.example.secure-login.evil.example/", page("Bags", "<main><h1>Bags</h1></main>"));
    await c.td.act({ kind: "open", url: "http://shop.example.secure-login.evil.example/" });
    steps(c, s, ["Opened shop.example.secure-login.evil.example"], "Reading the page");
    await p.wait("Show tab");
  });
  // Two tasks run while the panel shows a new conversation: each has its own Stop.
  await shots("31-stop-beside", { storage: { terminal: true } }, async (c, p) => {
    const s = await task(c, p, "What changed in the June prices of North Beans?");
    steps(c, s, DONE, "Comparing with May");
    await p.click("#new-button");
    await c.td.begin("look", { session: "one", project: "corner-cafe" });
    await c.td.act({ kind: "open", url: "http://northbeans.example/" });
    c.td.act({ kind: "wait", for: "never there", ms: 30_000 }).catch(() => {});
    await until(async () => (await p.run(`return document.querySelectorAll(".bar .stop").length`)) === 2, 5000, "both");
  });
  await shots("07-finished", {}, async (c, p) => {
    const s = await task(c, p, "What changed in the June prices of North Beans?");
    steps(c, s, DONE);
    c.td.update(s, { kind: "text", text: ANSWER });
    c.td.update(s, { kind: "text_end" });
    c.td.finish({ outcome: "finished" });
    await p.wait("Done");
  });
  await shots("08-failed", {}, async (c, p) => {
    const s = await task(c, p, "What changed in the June prices?");
    steps(c, s, DONE);
    c.td.fail("offline", "offline");
    await p.wait("No connection to the model");
  });
  await shots("09-stopped", {}, async (c, p) => { steps(c, await task(c, p, "What changed in the June prices?"), DONE, "Comparing"); await pause(200); await p.click("#stop-button"); await p.wait("Stopped."); });
  await shots("10-lost", {}, async (c, p) => { steps(c, await task(c, p, "What changed in the June prices?"), DONE); await pause(200); c.td.close(); await p.wait("Touchdown was interrupted"); });
  await shots("11-not-connected", { hostIsThere: false }, (c, p) => p.wait("Connect Touchdown"));
  await shots("12-old-touchdown", { info: { protocol: 0 } }, (c, p) => p.wait("Update Touchdown"));
  const nobody = { info: { signed_in: false, model: null, reviewer: null } };
  const provider = (name, more = async () => {}) => async (c, p) => { await p.wait("Choose your model provider"); await p.click(name); await pause(600); await more(c, p); };
  await shots("13-providers", nobody, (c, p) => p.wait("Choose your model provider"));
  await shots("23-provider-key", nobody, provider("Example AI"));
  await shots("24-provider-refused", nobody, provider("Example AI", async (c, p) => { await p.run(`document.getElementById("key").value="made-up"`); await p.click("Save and test"); await p.wait("did not accept"); }));
  await shots("25-provider-here", nobody, provider("Ollama"));
  await shots("26-sign-in", { ...nobody, on: { "provider/sign_in": never } }, provider("TensorFactory", async (c, p) => { await p.click("Sign in on its website"); await p.wait("Sign in on the page"); c.td.notice("provider/open", { provider: "tensorfactory", url: "https://sign.example/", code: "WDJB-MJHT" }); await p.wait("WDJB"); }));
  await shots("27-reviewer", { info: { reviewer: null } }, (c, p) => p.wait("Who checks risky steps?"));
  await shots("28-models", {}, async (c, p) => { Object.assign(c.td.providers[0], { state: "ready", from: "saved", removable: true }); await settings(c, p); await p.click("Models"); await p.wait("Set up"); });
  await shots("29-model-ready", {}, async (c, p) => { Object.assign(c.td.providers[0], { state: "ready", from: "saved", removable: true }); await settings(c, p); await p.click("Models"); await p.wait("Set up"); await p.click("Example AI"); await p.answer("Test again"); await p.wait("It works"); });
  await shots("30-advanced", { storage: { networks: { "10.0.0.1": true } } }, async (c, p) => { await settings(c, p); await p.click("Advanced"); await p.wait("Checks risky steps"); });
  await shots("14-waits-for-macos", {}, async (c, p) => { await ready(p); c.td.notice("host/waits", { text: "macOS asks whether Chrome may open files in this folder. Look for its window and answer there." }); await p.wait("macOS asks"); });
  await shots("15-hand-over", { storage: { terminal: true } }, (c, p) => p.wait("sign in yourself"), async (c) => {
    c.web.page("mail.example/", page("Mail", `<main><form><label for=u>Name</label><input id=u value=sam><label for=p>Password</label><input id=p type=password value=made-up><button>Sign in</button></form></main>`));
    await c.td.begin("Read my mail");
    await c.td.act({ kind: "open", url: "http://mail.example/" });
    c.td.act({ kind: "click", ref: await c.td.ref("button Sign in") }).catch(() => {});
  });
  await shots("16-mode-menu", {}, async (c, p) => { await ready(p); await p.click("#mode-button"); });
  await shots("17-model-menu", {}, async (c, p) => { await ready(p); await p.click("#model-button"); await p.wait("Small Fox"); });
  await shots("18-settings", { storage: { sites: { "https://northbeans.example": true } } }, settings);
  await shots("19-settings-end", { storage: { sites: { "https://northbeans.example": true } } }, async (c, p) => { await settings(c, p); await p.run(`document.getElementById("other").scrollTop=1e5`); });
  await shots("33-table", {}, async (c, p) => {
    const s = await task(c, p, "Compare the two small computers");
    c.td.update(s, { kind: "text", text: "| | Small | Large |\n|---|---|---|\n| Memory | 16 GB, which is enough for most work | 64 GB |\n| Storage | 512 GB | 2 TB, and there is room for a second one |\n| Processor | 8 cores | 16 cores |\n\nThe large one costs twice as much." });
    await p.wait("twice as much");
  });
  await shots("34-two-tasks", { storage: { terminal: true } }, async (c, p) => { await ready(p); await p.wait("town-and-the-villages"); }, async (c) => {
    await c.td.begin("Compare the prices", { session: "a", project: "shop" });
    await c.td.begin("Compare the prices", { session: "b", project: "prices-of-all-coffee-shops-in-the-town-and-the-villages" });
  });
  await shots("20-full-access", {}, async (c, p) => { await settings(c, p); await p.click("[aria-labelledby=set-full-access]"); await p.wait("Turn on full access?"); });
  await shots("21-full-access-on", { storage: { full: { on: 1 } } }, (c, p) => ready(p));
  await shots("22-past", { on: { "session/list": () => ({ sessions: [{ session: "a", title: "What changed in the June prices?", time: 1782900000 }, { session: "b", title: "Find a hall for 40 people", time: 1782800000, folder: { id: "f", name: "party", path: "/home/sam/party" } }] }) } }, async (c, p) => { await ready(p); await p.click("#plus-button"); await p.click("Past conversations"); await p.wait("hall for 40"); });
}

/** Page and panel side by side at the size that the store wants. */
if (store !== "-") {
  const both = async (n, name, options, act, address = "northbeans.example/") => {
    const c = await open(options);
    try {
      const web = await c.send("Target.createTarget", { url: "about:blank" });
      const s = await c.attach(web.targetId);
      await c.send("Emulation.setDeviceMetricsOverride", { width: 880, height: 800, deviceScaleFactor: 1, mobile: false }, s);
      await c.send("Page.navigate", { url: `http://${address}` }, s);
      const p = await c.panel({ width: 400, height: 800, scale: 1 });
      await act(c, p);
      await pause(500);
      let of = s;
      if (address === "mail.example/") {
        // The tab in which the extension really works.
        const t = await c.target((x) => x.type === "page" && x.url.includes("mail.example") && x.targetId !== web.targetId);
        of = await c.attach(t.targetId);
        await c.send("Emulation.setDeviceMetricsOverride", { width: 880, height: 800, deviceScaleFactor: 1, mobile: false }, of);
      }
      const shot = async (x) => (await c.send("Page.captureScreenshot", { format: "png" }, x)).data;
      const [left, right] = [await shot(of), await shot(p.session)];
      const sheet = await c.send("Target.createTarget", { url: "about:blank" });
      const z = await c.attach(sheet.targetId);
      await c.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, z);
      await c.evaluate(z, `document.body.style.cssText="margin:0;display:flex;background:#fff";for(const [d,w] of [["${left}",880],["${right}",400]]){const i=new Image(w,800);i.src="data:image/png;base64,"+d;await i.decode();if(w===400)i.style.cssText="box-sizing:border-box;border-left:1px solid #d9d6e0";document.body.append(i)}`);
      await pause(600); // The new size has to reach the picture, or Chrome repeats the old one.
      const { data } = await c.send("Page.captureScreenshot", { format: "png" }, z);
      fs.writeFileSync(path.join(store, `4-screenshot-${n}.png`), Buffer.from(data, "base64"));
      if (c.errors.length) console.log(name, c.errors);
    } catch (e) {
      console.log(name, "failed:", e.message);
    } finally {
      await c.stop();
    }
  };
  await both(1, "start", {}, (c, p) => ready(p));
  await both(2, "working", {}, async (c, p) => steps(c, await task(c, p, "What changed in the June prices of North Beans?"), DONE, "Comparing the prices"));
  await both(3, "asks first", {}, askFirst, "mail.example/");
  await both(4, "finished", {}, async (c, p) => {
    const s = await task(c, p, "What changed in the June prices of North Beans?");
    steps(c, s, DONE);
    c.td.update(s, { kind: "text", text: ANSWER });
    c.td.update(s, { kind: "text_end" });
    c.td.finish({ outcome: "finished" });
    await p.wait("Done");
  });
  await both(5, "settings", { storage: { networks: {}, sites: { "https://northbeans.example": true } } }, settings);
}
process.exit();
