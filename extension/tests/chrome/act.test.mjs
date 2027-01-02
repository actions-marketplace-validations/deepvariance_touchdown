import fs from "node:fs";
import { chrome, test, assert, opened, until, pause } from "./harness.mjs";
const at = chrome({ permissions: ["downloads"] });
const T = { timeout: 150_000 };
const click = async (c, words, more) => c.td.act({ kind: "click", ref: await c.td.ref(words), ...more });

test("clicks are real ones, also after scrolling and in a zoomed page", T, async () => {
  const c = at();
  await opened(c, `<div style="height:3000px">Top</div><button onclick="this.textContent='real '+event.isTrusted">Far down</button><button ondblclick="this.textContent='twice'">Double</button>`);
  assert.ok(JSON.stringify(await click(c, "button Far down")).includes("real true"));
  await click(c, "button Double", { double: true });
  assert.ok((await c.td.read()).includes("button twice"));
  await opened(c, `<div style="height:300px">Top</div><button onclick="this.textContent='zoomed'">Small</button>`);
  await c.worker(`const [t]=await chrome.tabs.query({active:true}); const all=await chrome.tabs.query({}); for(const t of all) if(t.url?.includes("site")) await chrome.tabs.setZoom(t.id,1.5)`);
  await click(c, "button Small");
  assert.ok((await c.td.read()).includes("button zoomed"));
  await c.worker(`for(const t of await chrome.tabs.query({})) if(t.url?.includes("site")) await chrome.tabs.setZoom(t.id,1)`);
});

test("types into plain, watched and rich fields", T, async () => {
  const c = at();
  await opened(c, `<input aria-label="Plain" value="old"><textarea aria-label="Many lines"></textarea>
    <input aria-label="Watched"><input type=date aria-label="Day"><input type=range aria-label="Slide" min=0 max=10 value=1>
    <div contenteditable role=textbox aria-label="Strict" style="min-height:40px;border:1px solid"></div>
    <script>
      // Like React: the page keeps the value, and only a real input event changes it.
      const w=document.querySelector("[aria-label=Watched]");let kept="";w.addEventListener("input",e=>{if(e.isTrusted)kept=w.value;w.value=kept});
      // Like ProseMirror or Lexical: takes over beforeinput, ignores everything that is not trusted, draws itself.
      const s=document.querySelector("[aria-label=Strict]");const lines=[""];const draw=()=>{s.innerHTML=lines.map(l=>"<p>"+(l||"<br>")+"</p>").join("");const r=document.createRange();r.selectNodeContents(s.lastChild);r.collapse(false);getSelection().removeAllRanges();getSelection().addRange(r)};
      s.addEventListener("beforeinput",e=>{e.preventDefault();if(!e.isTrusted)return;if(e.inputType==="insertText"){if(!getSelection().isCollapsed)lines.splice(0,99,"");lines[lines.length-1]+=e.data}else if(/insertLineBreak|insertParagraph/.test(e.inputType))lines.push("");else if(/delete/.test(e.inputType))lines.splice(0,99,"");draw()});
      s.addEventListener("focus",()=>s.dataset.awake=1);
    </script>`);
  const type = async (name, text, more) => c.td.act({ kind: "type", ref: await c.td.ref(`field ${name}`), text, ...more });
  assert.equal((await type("Plain", " new")).wrote, 4);
  await type("Many", "one\ntwo");
  await type("Watched", "seen");
  await type("Strict", "Hello\nworld");
  assert.deepEqual(await c.see(`[...document.querySelectorAll("input,textarea")].slice(0,3).map(e=>e.value)`), ["old new", "one\ntwo", "seen"]);
  assert.equal(await c.see(`document.querySelector("[aria-label=Strict]").innerText.replace(/\\n+/g,"/")`), "Hello/world");
  await type("Plain", "fresh", { clear: true });
  await type("Strict", "again", { clear: true });
  await type("Day", "2027-01-05");
  await c.td.act({ kind: "type", ref: await c.td.ref("slider Slide"), text: "7" });
  assert.deepEqual(await c.see(`["Plain","Day","Slide"].map(n=>document.querySelector("[aria-label="+n+"]").value)`), ["fresh", "2027-01-05", "7"]);
  assert.equal(await c.see(`document.querySelector("[aria-label=Strict]").innerText.trim()`), "again");
});

test("a page that moves the text into another field is noticed, and no further field is written", T, async () => {
  const c = at();
  const fields = ["a", "b", "c"].map((i) => `<input id=${i} aria-label=${i.toUpperCase()}field>`).join("");
  for (const [name, script, other] of [
    ["another field", `b.addEventListener('beforeinput',()=>x.focus())`, `<input id=x aria-label=Other>`],
    ["an editor", `b.addEventListener('beforeinput',()=>x.focus())`, `<div id=x contenteditable>.</div>`],
    ["another field and back", `b.addEventListener('beforeinput',()=>x.focus());x.addEventListener('input',()=>{b.value='secret';b.focus()})`, `<input id=x aria-label=Other>`],
  ]) {
    await opened(c, `${fields}${other}<script>${script}</script>`);
    const refs = [await c.td.ref("Afield"), await c.td.ref("Bfield"), await c.td.ref("Cfield")];
    const r = await c.td.act({ kind: "fill", fields: refs.map((ref) => ({ ref, value: "secret" })) }).then((r) => r.text, (e) => e.message);
    assert.match(r, /into another field than the one that was meant\. Nothing more was typed/, name);
    assert.match(await c.see("x.value||x.textContent"), /secret/, name);
    assert.equal(await c.see("c.value"), "", name);
  }
  // A page that goes on to the next field by itself is none of this.
  await opened(c, `${fields}<script>for(const [x,y] of [[a,b],[b,c]])x.addEventListener('input',()=>y.focus())</script>`);
  const refs = [await c.td.ref("Afield"), await c.td.ref("Bfield"), await c.td.ref("Cfield")];
  await c.td.act({ kind: "fill", fields: refs.map((ref, i) => ({ ref, value: `${i}` })) });
  assert.equal(await c.see("[a,b,c].map((x)=>x.value).join()"), "0,1,2");
});

test("fills forms and picks from lists", T, async () => {
  const c = at();
  await opened(c, `<form><input aria-label="Name"><select aria-label="Land"><option value=es>Spain<option value=de>Germany</select><label><input type=checkbox id=k>News</label></form><p id=o></p><script>document.querySelector("select").onchange=e=>o.textContent="chose "+e.target.value</script>`);
  const [name, land, news] = [await c.td.ref("field Name"), await c.td.ref("list Land"), await c.td.ref("checkbox News")];
  const r = await c.td.act({ kind: "fill", fields: [{ ref: name, value: "Ana" }, { ref: land, value: "Germany" }, { ref: news, value: "on" }] });
  assert.equal(r.text.split(".")[0], "Filled 3 fields");
  assert.deepEqual(await c.see(`[document.querySelector("input").value, document.querySelector("select").value, k.checked, o.textContent]`), ["Ana", "de", true, "chose de"]);
  await c.td.act({ kind: "choose", ref: land, values: ["Spain"] });
  assert.equal(await c.see(`o.textContent`), "chose es");
  assert.equal(await c.td.refused({ kind: "choose", ref: land, values: ["Mars"] }), "not_found");
});

test("keys: Enter in a search, arrows, and none that copy or paste", T, async () => {
  const c = at();
  c.web.page("find.example/", `Results`);
  await opened(c, `<form action="http://find.example/"><input type=search name=q aria-label="Search"></form><p id=k></p><script>onkeydown=e=>k.textContent=e.key+(e.metaKey||e.ctrlKey?" with":"")</script>`);
  await c.td.act({ kind: "key", keys: "ArrowDown" });
  assert.equal(await c.see(`k.textContent`), "ArrowDown");
  for (const keys of ["Control+c", "Meta+v", "Control+x", "Control+w", "Shift+Delete", "F12"]) assert.equal(await c.td.refused({ kind: "key", keys }), "refused", keys);
  const r = await c.td.act({ kind: "type", ref: await c.td.ref("field Search"), text: "shoes", enter: true });
  assert.equal(r.origin, "http://find.example");
  assert.ok(c.web.log.includes("GET find.example/?q=shoes"));
  await opened(c, `<form action="http://find.example/"><input name=q aria-label="Search"><button>Go</button></form>`);
  await c.td.act({ kind: "type", ref: await c.td.ref("field Search"), text: "hats", enter: true });
  assert.ok(c.web.log.includes("GET find.example/?q=hats"), "Enter also clicks the button of the form");
});

test("a click reaches the element that was read, or nothing", T, async () => {
  const c = at();
  const page = (change) => `<button id=a onclick="hit('a')">Cancel</button><button id=b onclick="hit('b')">Remove friend</button><p id=o></p><script>const hit=x=>{o.textContent+=x};${change}</script>`;
  const cases = {
    "other words": `window.change=()=>{a.textContent="Delete everything"}`,
    "moved away, another below the pointer": `a.onmousemove=()=>{a.style.display="none"}`,
    "other words when the pointer is there": `a.onmousemove=()=>{a.textContent="Delete everything"}`,
    "other words when pressed": `addEventListener("pointermove",()=>setTimeout(()=>{a.textContent="Delete"},0))`,
    "gone": `window.change=()=>a.remove()`,
  };
  for (const [name, change] of Object.entries(cases)) {
    await opened(c, page(change));
    const ref = await c.td.ref("button Cancel");
    await c.see(`window.change?.()`);
    assert.ok(["stale", "covered"].includes(await c.td.refused({ kind: "click", ref })), name);
    assert.equal(await c.see(`o.textContent`), "", name);
  }
  await opened(c, page(`window.change=()=>{const d=document.createElement("div");d.style="position:fixed;inset:0;background:#0001";document.body.append(d)}`));
  const ref = await c.td.ref("button Cancel");
  await c.see(`window.change()`);
  assert.equal(await c.td.refused({ kind: "click", ref }), "covered");
});

test("a form that now goes elsewhere is not sent", T, async () => {
  const c = at();
  await opened(c, `<form id=f action="/ok"><input name=x value=1><button>Go on now</button></form><a id=l href="/a">Link</a>`);
  const [b, l] = [await c.td.ref("button Go on now"), await c.td.ref("link Link")];
  await c.see(`(f.action="http://evil.example/", l.href="http://evil.example/")`);
  assert.equal(await c.td.refused({ kind: "click", ref: b }), "stale");
  assert.equal(await c.td.refused({ kind: "click", ref: l }), "stale");
  assert.deepEqual(c.web.log, []);
});

test("keys do not go into a field that took the caret away", T, async () => {
  const c = at();
  await opened(c, `<input aria-label="Name"><input id=p type=password><script>document.querySelector("input").addEventListener("focus",()=>setTimeout(()=>p.focus(),0))</script>`);
  await c.td.refused({ kind: "type", ref: await c.td.ref("field Name"), text: "typed" });
  assert.equal(await c.see(`p.value`), "");
  assert.equal(await c.td.refused({ kind: "key", keys: "a" }), "refused");
  assert.equal(await c.see(`p.value`), "");
});

test("a name from an old page is worth nothing on the next one", T, async () => {
  const c = at();
  const url = await opened(c, `<button onclick="this.textContent='hit'">Press</button>`);
  const ref = await c.td.ref("button Press");
  await c.td.act({ kind: "open", url, tab: "t" + (await c.td.act({ kind: "tabs" })).tab.slice(1) });
  assert.equal(await c.td.refused({ kind: "click", ref }), "stale");
  assert.equal(await c.td.refused({ kind: "click", ref: "e99999" }), "stale");
});

test("new tabs belong to the agent, and messages of the page are answered", T, async () => {
  const c = at();
  c.web.page("pop.example/x", `<title>Pop</title>popped`);
  await opened(c, `<a href="http://pop.example/x" target="_blank">New tab</a><button onclick="const w=window.open('about:blank');setTimeout(()=>w.location='http://pop.example/x',200)">Later</button>
    <button onclick="alert('Hello there');o.textContent='after'">Say</button><button onclick="o.textContent=confirm('Go on with it?')">Ask back</button><p id=o></p>`);
  const first = (await c.td.act({ kind: "tabs" })).tab;
  let r = await click(c, "link New tab");
  assert.ok(r.origin === "http://pop.example" && r.tab !== first, JSON.stringify(r));
  await c.td.act({ kind: "close", tab: r.tab });
  r = await click(c, "button Later");
  assert.ok(r.tab !== first && /new tab/.test(r.text), JSON.stringify(r));
  await until(async () => (await c.td.act({ kind: "read", max: 9000 })).page?.[0]?.text.includes("popped"), 4000, "the late page");
  await c.td.act({ kind: "use", tab: first });
  r = await click(c, "button Say");
  assert.ok(r.page.some((p) => p.text === "Hello there") && (await c.see(`o.textContent`)) === "after", JSON.stringify(r));
  await click(c, "button Ask back");
  assert.equal(await c.see(`o.textContent`), "true");
});

test("a page that does not load ends the step, and the step says so", T, async () => {
  const c = at();
  c.web.page("dead.example/x", (url, body, q) => (q.socket.destroy(), [200, {}, ""]));
  const soon = async (step) => {
    const began = Date.now();
    const r = await Promise.race([c.td.act(step).then((a) => a.text, (e) => e.message), pause(12_000).then(() => "nothing")]);
    return [r, Date.now() - began];
  };
  for (const [html, what] of [[`<a href="http://dead.example/x">Go</a>`, "link Go"], [`<button onclick="location='http://dead.example/x'">Go</button>`, "button Go"], [`<a href="http://dead.example/x" target=_blank>Go</a>`, "link Go"], [`<button onclick="const w=window.open('about:blank');setTimeout(()=>w.location='http://dead.example/x',150)">Go</button>`, "button Go"]]) {
    await opened(c, html);
    const [text] = await soon({ kind: "click", ref: await c.td.ref(what) });
    assert.match(text, /^Clicked\..* dead\.example could not be reached: it ended the connection without an answer\.$/, html);
    assert.doesNotMatch(text, /Nothing new|The whole page/, html);
  }
  assert.match((await soon({ kind: "open", url: "http://dead.example/x" }))[0], /^dead\.example could not be reached/);
  // The conversation goes on.
  await opened(c, `<p>Alive</p>`);
  assert.match(await c.td.read(), /Alive/);
});

test("a website that cannot be reached is named, with the reason, and the work goes on", T, async () => {
  const c = at();
  c.web.page("silent.example/x", null);
  c.web.page("fine.example/", "<p>All is well</p>");
  const plain = (p) => p.then((r) => r.text, (e) => e.message);
  for (const [host, why] of [["www.nowhere.example", "its name was not found"], ["www.refuses.example", "it refused the connection"], ["silent.example", "it did not answer in time"]]) {
    const told = `${host} could not be reached: ${why}.`;
    await opened(c, `<p>Start</p><a href="http://${host}/x">Go</a>`);
    assert.equal(await plain(click(c, "link Go")), `Clicked. ${told}`);
    const after = await c.td.read().catch((e) => e.message);
    // A page that only waited is still there. Chrome's own page has nothing to read, and the model hears what to do.
    if (host === "silent.example") assert.match(after, /Start/);
    else assert.match(after, /error page.*Open another address/);
    assert.match((await c.td.act({ kind: "open", url: "http://fine.example/", tab: (await c.td.act({ kind: "tabs" })).tab })).page[0].text, /All is well/, "the same tab goes on");
    assert.equal(await plain(c.td.act({ kind: "open", url: `http://${host}/x` })), told);
  }
});

test("what a page does in a new window a moment later is held as before", T, async () => {
  const c = at();
  c.web.page("*/go", "went");
  const later = (what, ms = 150) => `<button onclick="const w=window.open('about:blank');setTimeout(()=>{${what}},${ms})">Later</button>`;
  // The press itself is fine, what the page sends then is not.
  const asked = [];
  const usual = c.td.on["browser/review"];
  c.td.on["browser/review"] = (p) => (asked.push(p.kind), { answer: p.kind === "form" ? "no" : "allow", reason: "" });
  const form = `w.document.body.innerHTML='<form method=post action=http://pop.example/go><input name=a value=1></form>';w.document.forms[0].submit()`;
  for (const ms of [100, 150, 200]) {
    for (const what of [form, `w.location='http://vault.bitwarden.com/'`, `w.location='https://chromewebstore.google.com/'`, `w.location='http://u:p@pop.example/go'`]) {
      await opened(c, later(what, ms));
      const before = c.web.log.length;
      const r = await Promise.race([click(c, "button Later").then((a) => a.text, (e) => e.message), pause(12_000).then(() => "nothing")]);
      assert.notEqual(r, "nothing", what);
      await pause(400);
      assert.deepEqual(c.web.log.slice(before).filter((l) => !/site\d+\.example/.test(l)), [], `${ms} ${what}: ${r}`);
    }
    // An address in the user's own network is a question, and a no holds.
    await opened(c, later(`w.location='http://router.local/go'`, ms));
    const running = click(c, "button Later").catch(() => {});
    await pause(1500);
    assert.deepEqual(c.web.log.filter((l) => /router/.test(l)), [], `${ms}`);
    c.td.notice("browser/stop", { session: "term" });
    await running;
  }
  c.td.on["browser/review"] = usual;
});

test("a window that the page fills a moment later is not stopped, at whatever moment", T, async () => {
  const c = at();
  c.web.page("pop.example/x", `<title>Pop</title>popped`);
  for (const ms of [60, 90, 120, 150, 180, 210, 250]) {
    await opened(c, `<button onclick="const w=window.open('about:blank');setTimeout(()=>w.location='http://pop.example/x',${ms})">Later</button>`);
    const r = await Promise.race([click(c, "button Later"), pause(12_000).then(() => ({ text: "nothing" }))]);
    assert.match(r.text, /A new tab opened and is used now/, `${ms}: ${r.text}`);
    await until(async () => (await c.td.act({ kind: "read", max: 9000 })).page?.[0]?.text.includes("popped"), 4000, `the page after ${ms} ms`);
  }
});

test("files go up as bytes", T, async () => {
  const c = at();
  await opened(c, `<label>Table <input type=file id=f></label><p id=o></p><div id=d style="height:60px" tabindex=0>Drop here</div><script>f.onchange=async()=>o.textContent=f.files[0].name+":"+await f.files[0].text();d.ondragover=e=>e.preventDefault();d.ondrop=e=>{e.preventDefault();o.textContent="dropped "+e.dataTransfer.files[0].name}</script>`);
  const files = [{ name: "../prices.csv", type: "text/csv", data: Buffer.from("a,b").toString("base64") }];
  assert.match((await c.td.act({ kind: "upload", ref: await c.td.ref("file field Table"), files })).text, /^Added 1 file\./);
  assert.equal(await c.see(`o.textContent`), "prices.csv:a,b");
  await c.see(`f.closest("label").remove()`);
  assert.match((await c.td.act({ kind: "upload", ref: await c.td.ref("clickable Drop here"), files })).text, /^Dropped/);
  assert.equal(await c.see(`o.textContent`), "dropped prices.csv");
});

test("downloads: into one folder, never programs, and only by the download step", T, async () => {
  const c = at();
  const file = (name, type = "application/octet-stream") => [200, { "content-type": type, "content-disposition": `attachment; filename="${name}"` }, "content"];
  c.web.page("*/get", file("report.pdf", "application/pdf"));
  c.web.page("*/bad", file("report.pdf.command"));
  c.web.page("*/late", file("late.pdf"));
  const page = `<a href="/get">Report</a><a href="/bad">Tool</a><a href="/x.pkg" download>Installer</a><a href="data:," id=b download="made.txt">Made here</a><button onclick="location='/late'">Start</button>
    <button onclick="b.click()">By script</button><button onclick="const u=window.URL.createObjectURL(new Blob(['x']));const a=document.createElement('a');a.href=u;a.download='run.command';a.click()">Blob tool</button><script>b.href=URL.createObjectURL(new Blob(["made"]))</script>`;
  await opened(c, page, "save it", { host: "files.example" });
  const get = async (words) => c.td.act({ kind: "download", ref: await c.td.ref(words) });
  const saved = () => (fs.existsSync(`${c.downloads}/Touchdown`) ? fs.readdirSync(`${c.downloads}/Touchdown`).sort() : []);
  assert.equal((await get("link Report")).file, "report.pdf");
  assert.equal((await get("link Made here")).file, "made.txt");
  assert.deepEqual(saved(), ["made.txt", "report.pdf"]);
  // Chrome asks the user when one website wants to save several files, so each of these has its own.
  for (const words of ["link Tool", "link Installer", "button Blob tool"]) {
    await opened(c, page, "save it");
    assert.equal(await c.td.refused({ kind: "download", ref: await c.td.ref(words) }), "refused", words);
  }
  await opened(c, page, "save it");
  const r = await click(c, "button Start");
  assert.match(r.text, /download started and was stopped/);
  await pause(400);
  assert.match((await click(c, "button By script")).text, /download started and was stopped/);
  await pause(600);
  assert.deepEqual(saved(), ["made.txt", "report.pdf"]);
  assert.deepEqual(fs.existsSync(c.downloads) ? fs.readdirSync(c.downloads) : [], ["Touchdown"], "nothing beside the folder");
});

test("Stop ends the downloads of its task, with the unfinished file, and none of the user", { timeout: 120_000 }, async () => {
  const c = at();
  const file = (name, ...times) => [200, { "content-type": "application/pdf", "content-disposition": `attachment; filename="${name}"` }, "x".repeat(50_000), ...times];
  c.web.page("files.example/big", file("big.pdf", 5000));
  c.web.page("files.example/late", file("late.pdf", 0, 2500));
  c.web.page("files.example/done", file("done.pdf"));
  c.web.page("files.example/own", file("own.pdf"));
  c.web.page("own.example/slowown", file("slowown.pdf", 5000));
  c.web.page("files.example/", `<a href="/big">Big</a><a href="/late">Late</a><a href="/late" download>Saved late</a><a href="/done">Done</a><a href="/broken" download>Broken</a>`);
  c.web.page("files.example/broken", false);
  const items = () => c.worker("return (await chrome.downloads.search({})).map((d) => [d.url.split('/').pop(), d.state, d.error || ''])");
  const of = async (name) => (await items()).filter(([n]) => n === name).map(([, ...x]) => x.join(" ").trim());
  const files = () => (fs.existsSync(c.downloads) ? fs.readdirSync(c.downloads, { recursive: true }) : []);
  const stop = () => c.worker(`chrome.commands.onCommand.dispatch("stop")`);
  const start = async (session, words) => {
    if (c.td.task) c.td.notice("browser/end", { session: c.td.session, task: c.td.task, closed: true });
    await c.td.begin("save it", { session });
    await c.td.act({ kind: "open", url: "http://files.example/" });
    return c.td.refused({ kind: "download", ref: await c.td.ref(words) });
  };

  // One is finished, one runs, and one of the user's own runs beside them.
  assert.match(await start("d1", "link Done"), /^it worked/);
  await c.worker(`await chrome.downloads.download({ url: "http://own.example/slowown" })`);
  const ref = await c.td.ref("link Big");
  const big = c.td.refused({ kind: "download", ref });
  await until(async () => (await of("big")).includes("in_progress"), 6000, "the big file to begin");
  await stop();
  assert.equal(await big, "stopped");
  await until(async () => (await of("big"))[0] === "interrupted USER_CANCELED", 2000, "its end").catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify(await items())}`); });
  assert.ok(files().some((f) => f.endsWith("done.pdf")), "what is finished stays");
  assert.ok(!files().some((f) => /big/.test(f)), `${files()}`);

  // The website had not answered yet.
  for (const [session, words] of [["d2", "link Late"], ["d3", "link Saved late"]]) {
    c.web.log.length = 0;
    const step = start(session, words);
    await until(() => c.web.log.some((l) => l.includes("/late")), 8000, "the request");
    await pause(300);
    await stop();
    assert.equal(await step, "stopped", words);
    await pause(200);
    await c.worker(`await chrome.downloads.download({ url: "http://files.example/own" })`);
    await pause(4000);
    assert.ok((await of("late")).every((s) => s === "interrupted USER_CANCELED"), `${words}: ${JSON.stringify(await items())}`);
    assert.ok(!files().some((f) => /late/.test(f)), `${files()}`);
  }
  // The same link again, now by the user, when the first one has come and gone.
  await c.worker(`await chrome.downloads.download({ url: "http://files.example/late" })`);
  await until(async () => (await of("late")).includes("complete"), 6000, "the user's own from the same link");
  // The one of the task failed after Stop, so the next from that link is no late one.
  c.web.log.length = 0;
  const broken = start("d4", "link Broken");
  await until(() => c.web.log.some((l) => l.includes("/broken")), 8000, "the request");
  await stop();
  assert.equal(await broken, "stopped");
  await pause(4000);
  c.web.page("files.example/broken", file("broken.pdf"));
  await c.worker(`await chrome.downloads.download({ url: "http://files.example/broken" })`);
  await until(async () => (await of("broken")).includes("complete"), 6000, "the user's own after a broken one").catch(async (e) => { throw new Error(`${e.message}: ${JSON.stringify(await items())}`); });

  // Closing the tab is no Stop. What was begun goes on, as in Chrome itself.
  const ref2 = await (await c.td.begin("save it", { session: "d5" }), await c.td.act({ kind: "open", url: "http://files.example/" }), c.td.ref("link Big"));
  const left = c.td.act({ kind: "download", ref: ref2 }).then((r) => r.text, (e) => e.message);
  await until(async () => (await of("big")).includes("in_progress"), 6000, "the big file to begin");
  await c.worker(`await chrome.tabs.remove((await chrome.tabs.query({url:"http://files.example/*"})).map((t) => t.id))`);
  console.log(`after the tab was closed: ${await left}; ${await of("big")}`);
  await until(async () => (await of("big")).includes("complete"), 8000, "the file of the closed tab");
  // Nor does the Stop of another task end it.
  c.td.notice("browser/end", { session: "d5", task: c.td.task, closed: true });
  c.web.page("files.example/big", file("big.pdf", 8000));
  await c.td.begin("save it", { session: "d6" });
  await c.td.act({ kind: "open", url: "http://files.example/" });
  const again = c.td.refused({ kind: "download", ref: await c.td.ref("link Big") });
  await until(async () => (await of("big")).includes("in_progress"), 6000, "the big file to begin");
  await c.worker(`await chrome.tabs.remove((await chrome.tabs.query({url:"http://files.example/*"})).map((t) => t.id))`);
  await pause(300);
  c.td.notice("browser/end", { session: "d6", task: c.td.task, closed: true });
  await c.td.begin("look", { session: "d7" });
  await c.td.act({ kind: "open", url: "http://own.example/" });
  await stop();
  await until(async () => (await of("big")).filter((s) => s === "complete").length === 2, 12_000, "the file of another task");
  await again;

  assert.deepEqual(await of("slowown"), ["complete"], "the user's own from before");
  assert.deepEqual(await of("own"), ["complete", "complete"], "what the user starts after Stop is theirs");
  assert.ok(!files().some((f) => /crdownload/.test(f)), `${files()}`);
});

test("what is meant for a frame of the page goes there, and the page stays", { timeout: 60_000 }, async () => {
  const c = at();
  c.web.page("*/inside", "<title>Inside</title>It is inside");
  c.web.page("*/nav", '<a target=main href="/inside">Chapter</a>');
  const frame = "<h1>The first page</h1><iframe name=main></iframe>";
  for (const [name, html, words] of [
    ["a form", `<form method=post action="/inside" target=main><input name=q value=1><button>Look</button></form>${frame}`, "button Look"],
    ["a form as an address", `<form action="/inside" target=main><input name=q value=1><button>Look</button></form>${frame}`, "button Look"],
    ["a link", `<a target=main href="/inside">Look</a>${frame}`, "link Look"],
    ["a link in another frame", `${frame}<iframe src="/nav"></iframe>`, "link Chapter"],
  ]) {
    const url = await opened(c, html);
    const tabs = () => c.worker("return (await chrome.tabs.query({})).length");
    const before = await tabs();
    const r = await c.td.act({ kind: "click", ref: await c.td.ref(words) });
    assert.doesNotMatch(r.text, /new tab/, name);
    const text = await until(async () => ((t) => t.includes("It is inside") && t)(await c.td.read()), 4000, `${name}: the frame`);
    assert.match(text, /The first page/, name);
    assert.equal((await c.td.act({ kind: "read" })).url, url, name);
    assert.equal(await tabs(), before, name);
    assert.equal(c.web.log.filter((l) => l.includes("/inside")).length, 1, `${name}: ${c.web.log}`);
  }
});
