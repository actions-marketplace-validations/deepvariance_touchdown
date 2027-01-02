// Takes pictures of what the user sees of the agent in a page: node tests/chrome/cursorshots.mjs <folder>
import fs from "node:fs";
import path from "node:path";
import { start, until, pause } from "./lib.mjs";
import { pageOf } from "./overlay.mjs";

const to = path.resolve(process.argv[2] || "shots");
fs.mkdirSync(to, { recursive: true });
const PAGE = `<!doctype html><html lang=en><title>Harbour Books</title><meta name=viewport content="width=device-width"><style>
:root{color-scheme:light dark}*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui;background:light-dark(#fff,#101418);color:light-dark(#1d2329,#e6eaee)}
header{display:flex;align-items:center;gap:22px;padding:16px 40px;border-bottom:1px solid light-dark(#e3e7ea,#262d34)}header b{font-size:18px;margin-right:auto}header a{color:inherit;text-decoration:none}
main{max-width:940px;margin:0 auto;padding:36px 20px}h1{font-size:28px;margin:0 0 18px}form{display:flex;gap:10px;margin-bottom:28px}input{flex:1;font:inherit;padding:10px 12px;border:1px solid light-dark(#c9d0d6,#3a434c);border-radius:8px;background:transparent;color:inherit}
button{font:600 14px system-ui;padding:10px 18px;border:0;border-radius:8px;background:light-dark(#0b5d6b,#3aa3b5);color:light-dark(#fff,#06181c)}.all{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}
article{border:1px solid light-dark(#e3e7ea,#262d34);border-radius:12px;padding:16px}article i{display:block;height:120px;border-radius:8px;margin-bottom:12px}p{margin:2px 0 12px;color:light-dark(#57626c,#9aa6b0)}</style>
<header><b>Harbour Books</b><a href="#a">New</a><a href="#b">Travel</a><a href="#c">Cooking</a><a href="#d">Basket</a></header>
<main><h1>Find your next book</h1><form onsubmit="return false"><input aria-label="Search books" placeholder="Title or author"><button type=button>Search</button></form><div class=all>
${[["Tides of the North", "#3c7f8c", "M. Aldane"], ["Bread at Dawn", "#c98a4b", "P. Ruiz"], ["A Small Lighthouse", "#6a7fb5", "I. Novak"]].map(([t, c, a], i) => `<article><i style="background:${c}"></i><b>${t}</b><p>${a}, ${12 + i}.50</p><button type=button>Look inside</button></article>`).join("")}</div></main>`;

for (const look of ["light", "dark"]) {
  const c = await start({ size: "1180,820" });
  try {
    c.web.page("harbour-books.example/", PAGE);
    await c.td.begin("find a book about the sea");
    await c.td.act({ kind: "open", url: "http://harbour-books.example/" });
    const page = await pageOf(c, "harbour-books.example/");
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: look }] });
    await page.send("Emulation.setDeviceMetricsOverride", { width: 1180, height: 760, deviceScaleFactor: 2, mobile: false });
    await pause(300);
    const shot = async (name) => fs.writeFileSync(path.join(to, `${name}-${look}.png`), Buffer.from((await page.send("Page.captureScreenshot", { format: "png" })).data, "base64"));
    await shot("1-reading");
    const speed = (playbackRate) => page.send("Animation.setPlaybackRate", { playbackRate });
    await page.send("Animation.enable");
    let act = c.td.act({ kind: "type", ref: await c.td.ref("field Search books"), text: "sea and sailing" });
    await until(() => page.run(`document.querySelector("input").value`), 4000, "the text");
    await shot("4-typing");
    await act;
    // Slow enough for a picture of what otherwise passes at once.
    act = c.td.act({ kind: "click", ref: await c.td.ref("button Look inside") });
    await page.shows((o) => o.moves);
    await speed(0.3);
    await pause(60);
    await speed(0.01);
    await shot("2-gliding");
    await speed(1);
    await act;
    await c.td.act({ kind: "click", ref: await c.td.ref("button Search") });
    await speed(0.6);
    act = c.td.act({ kind: "click", ref: await c.td.ref("button Search") });
    await page.shows((o) => o.rings);
    await pause(200);
    await speed(0.01);
    await shot("3-pressing");
    await speed(1);
    await act;
    const open = c.td.act({ kind: "open", url: "http://asks.local/" }).catch(() => {});
    await page.shows((o) => o.text.startsWith("Waiting for your"));
    await pause(300);
    await shot("5-waiting");
    c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
    await open;
    await until(async () => !(await page.overlay()));
    await shot("6-afterwards");
  } finally {
    await c.stop();
  }
}
