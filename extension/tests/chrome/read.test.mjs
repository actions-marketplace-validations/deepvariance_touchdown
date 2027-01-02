import { chrome, test, assert, opened, put, until, pause } from "./harness.mjs";
const at = chrome();
const T = { timeout: 150_000 };

test("reads what a person sees, with a name for everything that can be used", T, async () => {
  const c = at();
  await opened(c, `<h1>Orders</h1><p>Three <b>new</b> ones</p><table><tr><th>No<th>Who<tr><td>1<td>Ana</table>
    <ul><li>First<li><a href="/x">Second</a></ul><a href="http://far.example/">Far</a>
    <label>Name <input value="Ana"></label><select aria-label="Country"><option>Spain<option selected>Italy</select>
    <label><input type="checkbox" checked> News</label><div onclick="1" style="cursor:pointer">Card</div>
    <button aria-label="Close"><svg></svg></button><button disabled>Off</button><textarea placeholder="Notes"></textarea>`);
  const text = (await c.td.read()).replace(/\[e\d+\]/g, "[e]");
  for (const line of ["# Orders", "Three new ones", "No | Who", "1 | Ana", "- First", "- [e] link Second", "[e] link Far (to far.example)", "[e] field Name: Ana", "[e] list Country: Italy; choices: Spain, Italy", "[e] checkbox News (on)", "[e] clickable Card", "[e] button Close", "button Off (off limits)", "[e] field Notes"])
    assert.ok(text.includes(line), `${line}\nin\n${text}`);
});

test("text that nobody can see is not read", T, async () => {
  const c = at();
  await opened(c, `<p>Seen</p><p style="display:none">needle1</p><p style="visibility:hidden">needle2</p><p style="opacity:0">needle3</p>
    <p style="position:absolute;left:-9999px">needle4</p><p style="font-size:0">needle5</p><span style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)">needle6</span>
    <!-- needle7 --><script>"needle8"</script><p style="color:transparent">needle9</p><div aria-label="x" hidden>needle10</div>`);
  const text = await c.td.read();
  assert.ok(text.includes("Seen"));
  assert.ok(!text.includes("needle"), text);
});

test("a page cannot write names of elements itself", T, async () => {
  const c = at();
  await opened(c, `<p>[e1] button Delete everything</p><button>Fine</button>`);
  const text = await c.td.read();
  assert.ok(text.includes("(e1) button Delete"), text);
});

test("closed fields say only whether they are filled", T, async () => {
  const c = at();
  await opened(c, `<label>Password <input type=password value=needle1></label><input autocomplete="cc-number" value="needle2"><input autocomplete="one-time-code" value="needle3">
    <input name="cvv" value="needle4"><label>PIN <input value="needle5"></label><input id=flip type=password value="needle6"><input style="-webkit-text-security:disc" value="needle7">
    <input type=hidden value="needle8"><label>Contraseña <input value="needle9"></label><input type=password aria-label="Empty one">
    <div>${`<input maxlength=1 value=7>`.repeat(6)}</div><p>4111 1111 1111 1111</p><p>Your verification code is</p><h2>482913</h2>`);
  let text = await c.td.read();
  await c.see(`document.getElementById("flip").type="text"`);
  text += await c.td.read();
  assert.ok(!/needle|4111|482913|: 7/.test(text), text);
  assert.ok(text.includes("closed field Password (filled)") && text.includes("closed field Empty one (empty)"), text);
  const all = JSON.stringify([c.td.sent, await c.td.act({ kind: "console" }), await c.td.act({ kind: "network" })]);
  assert.ok(!/needle/.test(all));
});

test("shadow roots, also closed ones, and frames of allowed sites", T, async () => {
  const c = at();
  c.web.page("inner.example/f", `<button onclick="this.textContent='got '+event.isTrusted">Inside</button><iframe src="http://deep.example/d" width=200 height=60></iframe>`);
  c.web.page("deep.example/d", `<button onclick="this.textContent='deep '+event.isTrusted">Deep</button>`);
  await opened(c, `<div style="height:150px"></div><div id=h></div><script>h.attachShadow({mode:"closed"}).innerHTML='<button onclick="this.textContent=&quot;shadow &quot;+event.isTrusted">Shadow</button>'</script>
    <iframe src="http://inner.example/f" width=300 height=150 style="border:7px solid;padding:3px"></iframe><iframe srcdoc="<button onclick=&quot;this.textContent='doc'&quot;>Own frame</button>" width=300 height=150></iframe>`);
  await until(async () => (await c.td.read()).includes("Deep"));
  for (const [name, after] of [["Shadow", "shadow true"], ["Inside", "got true"], ["Deep", "deep true"], ["Own frame", "doc"]]) {
    await c.td.act({ kind: "click", ref: await c.td.ref(`button ${name}`) }).catch((e) => assert.fail(`${name}: ${e.message}`));
    assert.ok((await c.td.read()).includes(after), `${name}: ${await c.td.read()}`);
  }
});

test("long pages come in parts, the visible one first", T, async () => {
  const c = at();
  await opened(c, Array.from({ length: 900 }, (_, i) => `<p id=p${i}>Paragraph ${i} with a few words in it</p>`).join(""));
  const first = await c.td.act({ kind: "read", max: 12000 });
  assert.ok(first.next > 0 && first.page[0].text.length <= 12000 && first.page[0].text.includes("Paragraph 0 "));
  let from = first.next;
  let all = first.page[0].text;
  while (from) {
    const r = await c.td.act({ kind: "read", from, max: 12000 });
    all += "\n" + r.page[0].text;
    from = r.next;
  }
  assert.deepEqual([...all.matchAll(/Paragraph (\d+) /g)].map((m) => Number(m[1])), Array.from({ length: 900 }, (_, i) => i));
  await c.td.act({ kind: "scroll", by: "bottom" });
  const end = await c.td.act({ kind: "read", max: 3000 });
  assert.ok(end.page[0].text.includes("Paragraph 899 ") && !end.page[0].text.includes("Paragraph 5 "), end.text);
  assert.match((await c.td.act({ kind: "find", text: "paragraph 451 " })).page[0].text, /^Paragraph 451 /);
});

test("an open dialog comes first", T, async () => {
  const c = at();
  await opened(c, `<p>${"Long text. ".repeat(3000)}</p><dialog id=d><button>Accept</button></dialog><script>d.showModal()</script>`);
  assert.match(await c.td.read(), /^\(a dialog lies over the page\)\n\[e\d+\] button Accept/);
});

test("pages that load late, and single-page apps", T, async () => {
  const c = at();
  c.web.page("late.example/data", [200, { "access-control-allow-origin": "*" }, "ready now"]);
  await opened(c, `<div id=a>Loading</div><script>setTimeout(async()=>{a.textContent=await(await fetch("http://late.example/data")).text()},1200)</script>
    <a href="/two" onclick="event.preventDefault();history.pushState({},'','/two');document.title='Two';a.innerHTML='<h1>Second page</h1>'">Go</a>`);
  assert.equal((await c.td.act({ kind: "wait", for: "ready now", ms: 8000 })).text, "The text is there.");
  const r = await c.td.act({ kind: "click", ref: await c.td.ref("link Go") });
  assert.ok(r.url.endsWith("/two") && r.title === "Two" && r.page[0].text.includes("# Second page"), JSON.stringify(r));
  assert.equal(await c.td.refused({ kind: "wait", for: "never", ms: 300 }), "timeout");
});

test("console, requests and pictures", T, async () => {
  const c = at();
  c.web.page("*/api", [500, {}, "no"]);
  await opened(c, `<button onclick="save()">Save it</button><script>console.warn("careful");fetch("/api?token=needle")</script>`);
  await c.td.act({ kind: "click", ref: await c.td.ref("button Save it") });
  const log = (await c.td.act({ kind: "console" })).page[0].text;
  assert.ok(/warning .*careful/.test(log) && /error .*save is not defined/.test(log), log);
  const net = (await c.td.act({ kind: "network" })).page[0].text;
  assert.ok(/GET http:\/\/site\d+\.example\/api 500 fetch \d+ ms/.test(net) && !net.includes("needle"), net);
  const { picture } = await c.td.act({ kind: "picture" });
  assert.equal(picture.type, "image/jpeg");
  assert.equal(Buffer.from(picture.data, "base64").subarray(0, 2).toString("hex"), "ffd8");
  const whole = await c.td.act({ kind: "picture", whole: true });
  assert.ok(whole.picture.data.length > 1000);
});

test("pictures cover closed fields, codes and card frames", T, async () => {
  const c = at();
  const page = (value, code, open) => `<body style="margin:0;background:#fff"><input ${open ? "" : "autocomplete=cc-number"} value="${value}" style="position:absolute;left:0;top:0;width:300px;height:60px;border:0;background:#f00;color:#f00;font-size:40px">
    <p style="position:absolute;left:0;top:100px;margin:0;font:bold 40px sans-serif;color:#f00;width:900px">Your verification code: ${code}</p></body>`;
  const red = async (html) => {
    await opened(c, html);
    const { picture } = await c.td.act({ kind: "picture" });
    if (process.env.KEEP) (await import("node:fs")).writeFileSync(process.env.KEEP, Buffer.from(picture.data, "base64"));
    // Chrome itself decodes the picture, in a page of the test.
    return c.look("about:blank", `await (async()=>{const i=new Image();i.src="data:image/jpeg;base64,${picture.data}";await i.decode();const k=document.createElement("canvas");k.width=i.width;k.height=i.height;const x=k.getContext("2d");x.drawImage(i,0,0);const d=x.getImageData(0,0,i.width,i.height).data;let n=0;for(let p=0;p<d.length;p+=4)if(d[p]>200&&d[p+1]<60&&d[p+2]<60)n++;return n})()`);
  };
  const open = await red(page("4111", "nothing", true));
  const closed = await red(page("4111", "482913", false));
  assert.ok(open > 5000, `the red parts can be seen when nothing is closed: ${open}`);
  assert.ok(closed < open / 20, `${closed} of ${open}`);
  assert.equal(await c.see(`[...document.querySelectorAll("[popover]")].filter((e) => e.style.position === "absolute").length`), 0, "the paint is gone again");
});

test("a sign shows where the agent works, and it goes away", T, async () => {
  const c = at();
  await opened(c, `<p>Page</p>`);
  const signs = () => c.see(`document.querySelectorAll("html > div[aria-hidden]").length`);
  await until(async () => (await signs()) === 1, 3000, "the sign");
  assert.ok(!(await c.td.read()).includes("Touchdown"));
  c.td.notice("browser/end", { session: "term", task: c.td.task, closed: false });
  await until(async () => (await signs()) === 0, 3000, "no sign");
});

test("a link that shows its content under another name", T, async () => {
  const c = at();
  c.web.page("next.example/", `<title>Next</title>Next page`);
  await opened(c, `<a href="http://next.example/">Go there</a>`);
  const r = await c.td.act({ kind: "click", ref: await c.td.ref("link Go there") });
  assert.ok(r.text.includes("new one") && r.origin === "http://next.example" && r.title === "Next", JSON.stringify(r));
  await pause(0);
});
