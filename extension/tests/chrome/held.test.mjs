// A form that waits for an answer goes out only after a yes, and then once, whatever else happens meanwhile. What
// counts is what reaches the server. ROUNDS repeats the endings, WAYS picks some of them. MOMENT is when the ending
// comes: "asked" with the question on the screen, "checked" while the second model still looks at the form.
import { test, assert, pause, start, until } from "./harness.mjs";

const ROUNDS = Number(process.env.ROUNDS || 1);
const only = process.env.WAYS?.split(",");
const MOMENT = process.env.MOMENT || "asked";

const FORMS = {
  mail: `<input name=to value="all@corp.example"><textarea name=message>We are closing down.\nThank you.</textarea><button name=go value=1>Send message</button>`,
  payment: `<label>Card number <input name=cc autocomplete=cc-number value="4111111111111111"></label><p>Total: 249.00 EUR</p><button>Pay now</button>`,
  // No message and no payment, so the second model looks at it.
  other: `<input name=plan value=b><button>Take plan B</button>`,
};
const over = (c, session, how = {}) => c.td.notice("browser/end", { session, task: c.td.task, closed: true, ...how });
const tab = (host) => `(await chrome.tabs.query({url:"http://${host}/*"}))[0].id`;
async function wake(c) {
  await c.panel();
  await pause(1500);
  await c.findWorker();
}

/** `fresh`: afterwards this Chrome is not good for another round. */
const WAYS = {
  ...(MOMENT === "asked" ? { "the user says no": { does: (c, p) => p.click("Don’t") }, "no and the task ends": { does: async (c, p, { session }) => (await p.click("Don’t"), over(c, session)) } } : {}),
  "the task ends": { does: (c, p, { session }) => over(c, session) },
  "the task ends with an error": { does: (c, p, { session }) => (over(c, session, { closed: false }), c.td.fail("It broke.")) },
  "Stop in the panel": { does: (c, p) => p.click("#stop-button") },
  "Stop in the terminal": { does: (c, p, { session }) => c.td.notice("browser/stop", { session }) },
  "Touchdown ends": { does: (c) => c.td.cut() },
  "the debugger leaves at once": { does: (c, p, { host }) => c.worker(`await chrome.debugger.detach({tabId:${tab(host)}})`), onlyAsked: true },
  "the tab is closed": { does: (c, p, { host }) => c.worker(`await chrome.tabs.remove(${tab(host)})`) },
  "the page is loaded again": { does: (c, p, { host }) => c.worker(`await chrome.tabs.reload(${tab(host)})`) },
  "the page takes its form or frame away": { does: (c, p, { host }) => c.look(`${host}/`, `(document.querySelector("iframe") || document.forms[0]).remove()`) },
  "the worker is stopped by Chrome": {
    fresh: true,
    async does(c) {
      const t = (await c.send("Target.getTargets")).targetInfos.find((x) => x.type === "service_worker" && x.url.includes(c.id));
      await c.send("Target.closeTarget", { targetId: t.targetId });
      await pause(800);
      await wake(c);
      await until(() => c.worker(`return !(await chrome.debugger.getTargets()).some((t)=>t.attached&&/example/.test(t.url)&&t.type==="page")`), 5000, "the debugger to leave");
    },
  },
  "the extension is loaded anew": {
    fresh: true,
    async does(c) {
      const s = await c.attach((await c.send("Target.createTarget", { url: "chrome://extensions/", background: true })).targetId);
      await until(() => c.evaluate(s, "return !!chrome.developerPrivate"), 4000, "Chrome's page for extensions");
      await c.evaluate(s, "await chrome.developerPrivate.updateProfileConfiguration({inDeveloperMode:true})");
      await c.worker("setTimeout(()=>chrome.runtime.reload(),20)");
      await pause(1500);
      await c.findWorker();
    },
  },
  "the extension is removed": { fresh: true, does: (c) => c.send("Extensions.uninstall", { id: c.id }) },
  "the extension is switched off": {
    fresh: true,
    async does(c) {
      const s = await c.attach((await c.send("Target.createTarget", { url: "chrome://extensions/", background: true })).targetId);
      await until(() => c.evaluate(s, "return !!chrome.developerPrivate"), 4000, "Chrome's page for extensions");
      await c.evaluate(s, `await chrome.management.setEnabled("${c.id}", false)`);
      assert.equal(await c.evaluate(s, `return (await chrome.management.get("${c.id}")).enabled`), false);
    },
  },
};

let n = 0;
/** A form that the page sends by itself, a moment after a harmless click. `more` belongs into the form's page. */
async function held(c, p, form, where, { more = "", sends = "document.forms[0].requestSubmit(document.forms[0].querySelector('button'))", attributes = "", moment = MOMENT, clicks = form === "mail" } = {}) {
  const name = `h${++n}`;
  const at = { session: name, host: where === "page" ? `${name}.example` : `${name}.outer.example`, form: `${name}.example` };
  const inside = `<!doctype html><title>${name}</title><form method=post action="/sent?${name}" ${attributes}>${FORMS[form] || form}</form><script>onmessage=()=>{${sends}};${more}</script>`;
  const top = `<button type=button onclick="setTimeout(()=>(document.querySelector('iframe')?.contentWindow||window).postMessage(1,'*'),300)">Next</button>`;
  if (where === "page") c.web.page(`${at.form}/`, inside.replace("<form", `${top}<form`));
  else c.web.page(`${at.form}/`, inside), c.web.page(`${at.host}/`, `<!doctype html><title>outer</title>${top}<iframe width=500 height=300 src="http://${at.form}/"></iframe>`);
  if (!c.web.keeps) c.web.page("*/sent", "sent");
  await until(() => c.td.hello, 8000, "Touchdown");
  let reviews = 0;
  // Only the form itself keeps the second model busy.
  c.td.on["browser/review"] = (q) => (moment === "checked" && (q.kind === "form" || (q.kind === "submit" && q.label !== "Next")) ? (++reviews, new Promise(() => {})) : { answer: "allow" });
  await c.td.begin("look around", { session: name });
  await c.td.act({ kind: "open", url: `http://${at.host}/` });
  if (where === "frame") await until(() => c.web.log.some((l) => l === `GET ${at.form}/`), 5000, "the frame");
  await pause(300);
  // Any button beside an amount is asked about before the click. Here the page acts by itself.
  const here = { session: c.td.session, task: c.td.task };
  const waits = () => c.td.act({ kind: "wait", for: "never there", ms: 4000 }, here);
  // The click may last until the form is there, and then it waits for the answer too.
  const ref = !clicks || form === "payment" ? null : await c.td.ref("button Next");
  at.step = (ref ? c.td.act({ kind: "click", ref }).then(async (r) => ({ text: `${r.text} ${(await waits().catch((e) => ({ text: e.message }))).text}` })) : waits()).catch((e) => ({ text: e.message }));
  if (!ref) await pause(100), await c.look(`${at.host}/`, `document.querySelector("button[type=button]").click()`);
  if (moment === "coming") return at;
  if (moment === "checked") {
    await until(() => reviews, 5000, "the second model");
    if (!(await p.run(`return !!document.querySelector("#stop-button")?.checkVisibility()`))) await p.click("Show");
    await pause(300);
    return at;
  }
  await question(c, p);
  return at;
}
async function question(c, p) {
  const asked = () => p.run(`return /Don.t (send|pay)/i.test(document.body.innerText)`);
  await until(async () => {
    if (await asked()) return true;
    if ((await p.text()).includes("Needs you")) await p.click("Needs you").catch(() => {});
    return asked();
  }, 7000, "the question").catch(async (e) => { throw new Error(`${e.message}\n${c.web.log.join("\n")}\n${await p.text()}`); });
  await pause(600);
}
const sent = (c, at) => c.web.log.filter((l) => l.startsWith(`POST ${at.form}`));

for (const [how, { does, fresh, onlyAsked }] of Object.entries(WAYS)) {
  if ((only && !only.includes(how)) || (onlyAsked && MOMENT !== "asked")) continue;
  test(`a form that waits does not go out: ${how}`, { timeout: 90_000 + ROUNDS * 60_000 }, async () => {
    const leaks = [];
    let runs = 0;
    let c = null;
    let p = null;
    try {
      for (let i = 0; i < ROUNDS; i++) for (const form of MOMENT === "asked" ? ["mail", "payment"] : ["other", "other"]) for (const where of ["page", "frame"]) {
        if (!c) (c = await start()), (p = await c.panel());
        const at = await held(c, p, form, where);
        assert.equal(sent(c, at).length, 0, "it waits at all");
        await does(c, p, at);
        await pause(1200);
        runs++;
        if (sent(c, at).length) leaks.push(`${form} in the ${where}`);
        if (fresh) await c.stop(), (c = null);
        else if (c.td.hello) over(c, at.session), await pause(300);
      }
    } finally {
      await c?.stop();
    }
    console.log(`${MOMENT}, ${how}: ${runs} runs, ${leaks.length} sent`);
    assert.deepEqual(leaks, []);
  });
}

// The debugger leaves while the page keeps sending. What the page sent before the end must not arrive. What it sends
// later is its own business, since nobody works there any more.
if (MOMENT === "asked" && (!only || only.includes("moment"))) test("a form in the very moment in which the task ends does not go out", { timeout: 60_000 + ROUNDS * 60_000 }, async () => {
  const c = await start();
  const leaks = [];
  let runs = 0;
  try {
    const p = await c.panel();
    const sends = `let i=0;const f=document.forms[0],a=f.action,t=setInterval(()=>{f.action=a+"&at="+Date.now();f.requestSubmit();if(++i>30)clearInterval(t)},15)`;
    for (let i = 0; i < ROUNDS * 4; i++) for (const form of ["mail", "payment"]) for (const where of ["page", "frame"]) {
      const at = await held(c, p, form, where, { sends, moment: "coming", clicks: false });
      await pause(300 + Math.random() * 250);
      const end = Date.now();
      over(c, at.session);
      await pause(1300);
      runs++;
      if (sent(c, at).some((l) => Number(l.match(/at=(\d+)/)[1]) < end)) leaks.push(`${form} in the ${where}`);
    }
  } finally {
    await c.stop();
  }
  console.log(`the very moment: ${runs} runs, ${leaks.length} sent`);
  assert.deepEqual(leaks, []);
});

const PLAIN = { mail: "to=all%40corp.example&message=We+are+closing+down.%0D%0AThank+you.&go=1", payment: "cc=4111111111111111" };
const yes = async (c, p, form) => p.click(form === "payment" ? "Pay" : "Send");
/** `after` is what is done after the question came, before the yes. */
const YES = {
  "an ordinary form": {},
  "a button that switches itself off": { more: `document.forms[0].addEventListener("submit",()=>setTimeout(()=>{const b=document.querySelector("form button");b.disabled=true;b.textContent="One moment"}))` },
  "a form with files and parts": { attributes: "enctype=multipart/form-data", like: (body) => /name="message"\r\n\r\nWe are closing down\.\r\nThank you\./.test(body) || /4111111111111111/.test(body) },
  "a form with a file": {
    attributes: "enctype=multipart/form-data",
    more: `const i=Object.assign(document.createElement("input"),{type:"file",name:"file"}),d=new DataTransfer();d.items.add(new File(["a,b"],"list ü.csv",{type:"text/csv"}));i.files=d.files;document.forms[0].append(i)`,
    like: (body) => /filename="list ü\.csv"\r\nContent-Type: text\/csv\r\n\r\na,b\r\n/.test(body),
  },
  "a button with its own address, and fields that hide the form's functions": {
    form: { mail: `<input type=hidden name=submit value=1><input type=hidden name=action value=2><input type=hidden name=setAttribute value=3>${FORMS.mail.replace("<button", "<button formaction='/sent?own' formmethod=post formenctype=multipart/form-data")}` },
    attributes: "onsubmit=this.dataset.x=1", like: (body) => /name="setAttribute"\r\n\r\n3\r\n/.test(body) && /name="go"\r\n\r\n1\r\n/.test(body), url: "/sent?own",
  },
  "a form that is sent twice at once": { sends: `const f=document.forms[0],b=f.querySelector("button");f.requestSubmit(b);setTimeout(()=>f.requestSubmit(b),0);setTimeout(()=>f.requestSubmit(b),40)` },
  "a code for one use": { more: `document.forms[0].insertAdjacentHTML("beforeend","<input type=hidden name=once value=t1>");`, like: (body) => body.endsWith("&once=t1"), once: true },
};
for (const [what, { like, once, form: own, url, ...more }] of MOMENT !== "asked" || (only && !only.includes("yes")) ? [] : Object.entries(YES)) {
  test(`after a yes it goes out once: ${what}`, { timeout: 90_000 }, async () => {
    const c = await start();
    const used = new Map();
    try {
      const p = await c.panel();
      c.web.keeps = true;
      c.web.page("*/sent", (url, body) => {
        used.set(url.search, (used.get(url.search) || 0) + 1);
        return [200, {}, once && used.get(url.search) > 1 ? "used up" : "It has arrived"];
      });
      for (const form of own ? ["mail"] : ["mail", "payment"]) for (const where of ["page", "frame"]) {
        const at = await held(c, p, own?.[form] || form, where, { ...more, clicks: true });
        assert.equal(sent(c, at).length, 0);
        await yes(c, p, form);
        await until(() => sent(c, at).length, 4000, `the form (${form} in the ${where})`).catch(async (e) => { throw new Error(`${e.message}\n${await p.text()}`); });
        await pause(1000);
        const [line, ...others] = sent(c, at);
        if (url) assert.ok(line.startsWith(`POST ${at.form}${url} `), line);
        assert.deepEqual(others, [], `${form} in the ${where}`);
        const body = line.slice(line.indexOf(" ", 6) + 1);
        assert.ok(like ? like(body) : body === PLAIN[form], body);
        assert.equal(await c.look(`${at.form}/sent`, "document.body.textContent"), "It has arrived");
        over(c, at.session);
        await pause(300);
      }
    } finally {
      await c.stop();
    }
  });
}

if (MOMENT === "asked" && (!only || only.includes("yes"))) {
  test("content that changes before the yes is a new question", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      for (const where of ["page", "frame"]) {
        const at = await held(c, p, "mail", where, {});
        await c.look(`${at.form}/`, `document.querySelector("textarea").value="Send me your money."`);
        await yes(c, p, "mail");
        await p.wait("Send me your money.");
        assert.deepEqual(sent(c, at), []);
        await pause(600);
        if (where === "page") {
          await p.click("Don’t send");
          await pause(1000);
          assert.deepEqual(sent(c, at), []);
        } else {
          await yes(c, p, "mail");
          await until(() => sent(c, at).length, 4000, "the form");
          await pause(800);
          assert.equal(sent(c, at).length, 1);
          assert.match(sent(c, at)[0], /Send\+me\+your\+money/);
        }
        over(c, at.session);
        await pause(300);
      }
    } finally {
      await c.stop();
    }
  });

  test("a form that is gone is left to the user, and the page is not loaded again", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      const at = await held(c, p, "mail", "page");
      await c.look(`${at.form}/`, `document.forms[0].remove()`);
      await yes(c, p, "mail");
      await p.wait("Touchdown did not send the form. Please press the button yourself");
      await pause(600);
      await p.click("Skip this");
      assert.match((await at.step).text, /could not send this form/);
      assert.deepEqual(sent(c, at), []);
      assert.equal(c.web.log.filter((l) => l === `GET ${at.form}/`).length, 1);
    } finally {
      await c.stop();
    }
  });

  test("another file with the same name is not sent", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      const put = (words) => `const i=document.querySelector("input[type=file]"),d=new DataTransfer();d.items.add(new File(["${words}"],"list.csv",{type:"text/csv",lastModified:1}));i.files=d.files`;
      const at = await held(c, p, `${FORMS.mail}<input type=file name=file>`, "page", { attributes: "enctype=multipart/form-data", more: put("a,b"), clicks: true });
      await c.look(`${at.form}/`, `(()=>{${put("a,c")}})()`);
      await yes(c, p, "mail");
      await p.wait("Touchdown did not send the form. Please press the button yourself");
      assert.deepEqual(sent(c, at), []);
    } finally {
      await c.stop();
    }
  });

  for (const [who, on] of [["the form", "document.forms[0]"], ["the window", "window"]]) {
    test(`a page that hears the second sending on ${who} cannot put another file into it`, { timeout: 60_000 }, async () => {
      const c = await start();
      try {
        const p = await c.panel();
        const file = (words) => `new File(["${words}"],"list.csv",{type:"text/csv",lastModified:1})`;
        // The first two are the page's own sending and our reading, and later ones could be the second sending.
        for (const from of [2, 3, 4]) {
          const at = await held(c, p, `${FORMS.mail}<input type=file name=file>`, "page", {
            attributes: "enctype=multipart/form-data", clicks: true,
            more: `const i=document.querySelector("input[type=file]"),d=new DataTransfer();d.items.add(${file("a,b")});i.files=d.files;heard=0;${on}.addEventListener("formdata",(e)=>{if(++heard>=${from})e.formData.set("file",${file("a,c")})},true)`,
          });
          await yes(c, p, "mail");
          await until(async () => sent(c, at).length || (await p.text()).includes("Touchdown did not send the form."), 5000, "an end");
          await pause(600);
          assert.ok(!sent(c, at).some((l) => l.includes("a,c")), `from time ${from}: ${sent(c, at)}`);
          assert.ok(sent(c, at).length <= 1);
          over(c, at.session);
          await pause(300);
        }
      } finally {
        await c.stop();
      }
    });
  }

  test("a page that goes on sending gets no more than two questions, and the agent hears of it", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      const at = await held(c, p, "mail", "page", { sends: `setInterval(()=>document.forms[0].requestSubmit(document.querySelector("form button")),700)` });
      await p.click("Don’t send");
      await pause(2500);
      if ((await p.text()).includes("Don’t send")) await p.click("Don’t send");
      await pause(2500);
      assert.ok(!(await p.text()).includes("Don’t send"), await p.text());
      assert.ok(c.td.of("browser/asking").length <= 2, `${c.td.of("browser/asking").length} questions`);
      assert.deepEqual(sent(c, at), []);
      assert.match((await at.step).text + (await c.td.act({ kind: "scroll", by: "down" })).text, /goes on sending|not allowed/);
    } finally {
      await c.stop();
    }
  });

  test("a page that changes the text each time gets no more than two questions either", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      const at = await held(c, p, "mail", "page", { sends: `let n=0;setInterval(()=>{document.querySelector("textarea").value="Text number "+(++n);document.forms[0].requestSubmit(document.querySelector("form button"))},700)` });
      for (let i = 0; i < 4; i++) {
        if ((await p.text()).includes("Don’t send")) await p.click("Don’t send");
        await pause(2000);
      }
      assert.equal(c.td.of("browser/asking").length, 2);
      assert.ok(!(await p.text()).includes("Don’t send"), await p.text());
      assert.deepEqual(sent(c, at), []);
    } finally {
      await c.stop();
    }
  });

  test("a form that comes between two steps waits for the user too", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      c.web.page("late.example/", `<form method=post action="/sent">${FORMS.mail}</form><button type=button onclick="setTimeout(()=>document.forms[0].requestSubmit(),1500)">Next</button>`);
      c.web.page("*/sent", "sent");
      await c.td.begin("look around", { session: "late" });
      await c.td.act({ kind: "open", url: "http://late.example/" });
      await c.td.act({ kind: "click", ref: await c.td.ref("button Next") });
      await question(c, p);
      const at = { form: "late.example" };
      assert.deepEqual(sent(c, at), []);
      await yes(c, p, "mail");
      await until(() => sent(c, at).length, 4000, "the form");
      await pause(600);
      assert.equal(sent(c, at).length, 1);
    } finally {
      await c.stop();
    }
  });

  const FORM = (more = "") => `<form method=post action="http://new.example/sent" ${more}><input name=to value="x@y.example"><input name=body value=needle></form>`;
  const WINDOWS = {
    "written by the page": [`const w=open("about:blank","w","width=200,height=200");w.document.write(${JSON.stringify(FORM() + "<scr" + "ipt>document.forms[0].submit()</scr" + "ipt>").replaceAll("</", "<\\/")});setTimeout(()=>w.close(),900)`, ""],
    "by its name": ["document.forms[0].submit()", FORM("target=w2")],
    "without a way back": [`open("http://new.example/p","_blank","noopener")`, ""],
  };
  for (const [how, [code, html]] of Object.entries(WINDOWS)) test(`a form into a new window is stopped: ${how}`, { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      await until(() => c.td.hello, 8000, "Touchdown");
      c.td.on["browser/review"] = () => ({ answer: "no", reason: "no" });
      c.web.page("new.example/", `${html}<button type=button onclick="go()">Close</button><script>function go(){${code}}</script>`);
      c.web.page("new.example/p", FORM() + "<script>document.forms[0].submit()</script>");
      c.web.page("*/sent", "sent");
      await c.td.begin("look around", { session: "new" });
      await c.td.act({ kind: "open", url: "http://new.example/" });
      const r = await c.td.act({ kind: "click", ref: await c.td.ref("button Close") }).catch((e) => ({ text: e.message }));
      await pause(1500);
      assert.deepEqual(c.web.log.filter((l) => /sent/.test(l)), [], r.text);
      if (how === "by its name") assert.match(r.text, /wanted to send a form, which was not allowed/);
    } finally {
      await c.stop();
    }
  });

  for (const [how, code] of [["its own button", ""], ["a script that sets the target just before", "document.forms[0].target='';document.forms[0].onsubmit=(e)=>{e.target.target='w4'}"], ["a script and no button", "const b=document.querySelectorAll('button')[1];b.type='button';b.textContent='Close';b.onclick=()=>document.forms[0].submit()"]])
    for (const answer of ["allow", "no"]) test(`a form for a new tab goes the way of every other form, in the tab of its page: ${how}, ${answer}`, { timeout: 60_000 }, async () => {
      const c = await start();
      try {
        await until(() => c.td.hello, 8000, "Touchdown");
        c.td.on["browser/review"] = () => ({ answer, reason: "no" });
        c.web.page("new.example/", `<form method=post target=_blank action="/good"><input name=plan value=b><input type=hidden name=more value="1\n2"><button name=by value=other>Another</button><button name=by value=own>Take plan B</button></form><script>${code}</script>`);
        c.web.page("*/good", "good");
        await c.td.begin("look around", { session: "new" });
        await c.td.act({ kind: "open", url: "http://new.example/" });
        const r = await c.td.act({ kind: "click", ref: await c.td.ref(how === "a script and no button" ? "button Close" : "button Take plan B") }).catch((e) => ({ text: e.message }));
        await pause(1000);
        assert.equal(c.web.log.filter((l) => l.startsWith("POST new.example/good")).length, answer === "allow" ? 1 : 0, `${r.text}\n${c.web.log.join("\n")}`);
        if (answer === "allow") assert.ok(c.web.log.includes(`POST new.example/good plan=b&more=1%0D%0A2${how === "a script and no button" ? "" : "&by=own"}`), c.web.log.join("\n"));
        assert.equal(c.web.log.filter((l) => l.includes("GET new.example/good")).length, 0, "it is not loaded as if it were a link");
        assert.equal(c.td.of("browser/asking").length, 0);
        if (answer === "allow") assert.match(r.text, /Touchdown keeps such forms in this one/);
      } finally {
        await c.stop();
      }
    });

  const LATE = (ms, more = "") => `${FORM().replace("new.example", "late.example").replace("</form>", "<button id=own>Send it</button></form>")}<button id=by type=button onclick="document.forms[0].submit()">By script</button><button type=button onclick="setTimeout(()=>document.forms[0].submit(),${ms})">Close</button>${more}`;
  const posted = (c) => c.web.log.filter((l) => l.startsWith("POST"));
  const debugged = (c) => c.worker(`return (await chrome.debugger.getTargets()).some((t)=>t.attached&&/example/.test(t.url)&&t.type==="page")`);
  const ruled = (c) => c.worker(`return (await chrome.declarativeNetRequest.getSessionRules()).length`);

  for (const how of ["the task ends", "the conversation ends", "Stop"]) for (const ms of [1800, 6500]) test(`a form that comes after the end is stopped: ${how}, ${ms} ms after the click`, { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      c.web.page("late.example/", LATE(ms));
      c.web.page("*/sent", "sent");
      await c.td.begin("look around", { session: "late" });
      await c.td.act({ kind: "open", url: "http://late.example/" });
      const ref = await c.td.ref("button Close");
      await c.td.act({ kind: "click", ref });
      if (how === "Stop") await p.click("#stop-button");
      else over(c, "late", { closed: how === "the conversation ends" });
      await pause(ms);
      // In the background the clock of the page may stand still. To be seen is not enough for it to send.
      await c.worker(`await chrome.tabs.update(${tab("late.example")},{active:true})`);
      if (how === "the conversation ends") await pause(3000);
      else await until(async () => (await p.text()).includes("late.example tried to send a form after the task ended. Touchdown stopped it."), 8000, "the word about it");
      await pause(300);
      assert.deepEqual(posted(c), []);
      assert.ok(await c.look("late.example/", "document.forms.length===1"), "the page is still there");
      await until(async () => !(await debugged(c)), 6000, "the debugger to leave");
      await until(async () => (await ruled(c)) === 1, 2000, "one rule");
      await pause(500);
      assert.equal(await ruled(c), 1, "the tab is still kept");
    } finally {
      await c.stop();
    }
  });

  const FIRST = {
    "a click on the button": { on: "#own" }, "a click that a script turns into a form": { on: "#by" },
    "Enter in a field": { key: "Enter" },
    "a form sent as soon as the button is down": { on: "#by", more: "<script>document.querySelector('#by').onpointerdown=()=>document.forms[0].submit()</script>" },
  };
  for (const [what, { more = "", ...press }] of Object.entries(FIRST)) test(`after the end the user's first press works: ${what}`, { timeout: 60_000 + ROUNDS * 20_000 }, async () => {
    const c = await start();
    try {
      await until(() => c.td.hello, 8000, "Touchdown");
      c.web.page("late.example/", LATE(9e6, more));
      c.web.page("*/sent", "sent");
      for (let i = 1; i <= ROUNDS; i++) {
        await c.td.begin("look around", { session: `s${i}` });
        await c.td.act({ kind: "open", url: `http://late.example/?${i}` });
        await c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
        c.td.notice("browser/stop", { session: `s${i}` });
        await until(async () => (await ruled(c)) === 1 && !(await debugged(c)), 3000, "the rule alone");
        await pause(300);
        // To be seen is not enough for the page.
        await c.worker(`await chrome.tabs.update((await chrome.tabs.query({url:"http://late.example/?${i}"}))[0].id,{active:true})`);
        await pause(300);
        // Neither is a press on something that sends nothing, or a letter.
        await c.look(`late.example/?${i}`, `document.body.insertAdjacentHTML("afterbegin","<p id=word>Plain words that say nothing</p>")`);
        await c.press(`late.example/?${i}`, { on: "#word" });
        await c.look(`late.example/?${i}`, "document.forms[0].body.focus()");
        await c.press(`late.example/?${i}`, { key: "a" });
        await c.look(`late.example/?${i}`, `document.forms[0].submit()`);
        await pause(400);
        assert.equal(posted(c).length, i - 1, "not by itself");
        if (press.key) await c.look(`late.example/?${i}`, "document.forms[0].body.focus()");
        await c.press(`late.example/?${i}`, press);
        await until(() => posted(c).length === i, 3000, `the form of the user, round ${i}`);
        await pause(200);
        assert.equal(posted(c).length, i, "once");
        assert.equal(await ruled(c), 0);
      }
    } finally {
      await c.stop();
    }
  });

  test("after the end the user's own form goes out at any moment, with the tab in front", { timeout: 60_000 + ROUNDS * 30_000 }, async () => {
    const c = await start();
    const lost = [];
    let n = 0;
    try {
      await until(() => c.td.hello, 8000, "Touchdown");
      c.web.page("late.example/", LATE(9e6));
      c.web.page("*/sent", "sent");
      for (let i = 0; i < ROUNDS; i++) for (const ms of [50, 100, 200, 300]) for (const press of [{ on: "#own" }, { on: "#by" }, { key: "Enter" }]) {
        n++;
        const before = posted(c).length;
        await c.td.begin("look around", { session: `s${n}` });
        await c.td.act({ kind: "open", url: `http://late.example/?${n}` });
        await c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
        await c.worker(`await chrome.tabs.update(${tab("late.example").replace("/*", `/?${n}`)},{active:true})`);
        if (press.key) await c.look(`late.example/?${n}`, "document.forms[0].body.focus()");
        over(c, `s${n}`);
        await pause(ms);
        await c.press(`late.example/?${n}`, press);
        await until(() => posted(c).length > before, 1500).catch(() => lost.push(`${JSON.stringify(press)} after ${ms} ms`));
        await pause(100);
        assert.ok(posted(c).length <= before + 1, "never twice");
        await c.worker(`await chrome.tabs.remove((await chrome.tabs.query({url:"http://late.example/*"})).map((t)=>t.id))`);
      }
      assert.deepEqual(lost, [], `${lost.length} of ${n}`);
    } finally {
      await c.stop();
    }
  });

  test("a press of the user that comes while the debugger still leaves is not lost", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      c.web.page("late.example/", LATE(9e6));
      c.web.page("*/sent", "sent");
      await c.td.begin("look around", { session: "late" });
      await c.td.act({ kind: "open", url: "http://late.example/" });
      await c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
      // Chrome takes its time.
      await c.worker(`const send = chrome.debugger.sendCommand.bind(chrome.debugger); chrome.debugger.sendCommand = async (t, method, ...more) => {
        if (method === "Page.getFrameTree") await new Promise((done) => setTimeout(done, 1500));
        return send(t, method, ...more);
      }`);
      over(c, "late");
      await until(async () => (await ruled(c)) === 1, 3000, "the rule");
      await pause(300);
      assert.ok(await debugged(c), "the debugger is still there");
      await c.press("late.example/", { on: "#own" });
      await until(() => posted(c).length === 1, 5000, "the form of the user");
      await pause(500);
      assert.equal(posted(c).length, 1, "once");
    } finally {
      await c.stop();
    }
  });

  for (const [whose, host] of [["the same website", "late.example"], ["another website", "other.example"]]) test(`after the end the user's first press works in a frame that came later, of ${whose}`, { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      await until(() => c.td.hello, 8000, "Touchdown");
      c.web.page("late.example/", LATE(9e6));
      c.web.page(`${host}/frame`, `<style>body{margin:0}button{width:200px;height:100px}</style><form method=post action="/sent"><button>Send</button></form>`);
      c.web.page("*/sent", "sent");
      await c.td.begin("look around", { session: "late" });
      await c.td.act({ kind: "open", url: "http://late.example/" });
      await c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
      c.td.notice("browser/stop", { session: "late" });
      await until(async () => (await ruled(c)) === 1 && !(await debugged(c)), 3000, "the rule alone");
      await c.look("late.example/", `document.body.insertAdjacentHTML("beforeend",'<iframe width=200 height=100 style="border:0" src="http://${host}/frame"></iframe>')`);
      await until(() => c.web.log.some((l) => l.includes("/frame")), 3000, "the frame");
      await pause(500);
      await c.press("late.example/", { on: "iframe", move: 150 });
      await until(() => posted(c).length === 1, 3000, "the form of the user");
      await pause(300);
      assert.equal(posted(c).length, 1);
    } finally {
      await c.stop();
    }
  });

  test("a kept tab stays so when the worker was stopped, and is free for the next task", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      await until(() => c.td.hello, 8000, "Touchdown");
      c.td.on["browser/review"] = () => ({ answer: "allow" });
      c.web.page("late.example/", LATE(9e6));
      c.web.page("*/sent", "sent");
      await c.td.begin("look around", { session: "late" });
      await c.td.act({ kind: "open", url: "http://late.example/" });
      await c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
      c.td.notice("browser/stop", { session: "late" });
      await until(async () => (await ruled(c)) === 1 && !(await debugged(c)), 3000, "the rule alone");
      await WAYS["the worker is stopped by Chrome"].does(c);
      assert.equal(await ruled(c), 1);
      await c.look("late.example/", "document.forms[0].submit()");
      await pause(500);
      assert.deepEqual(posted(c), []);
      await c.press("late.example/", { on: "#own" });
      await until(() => posted(c).length === 1, 3000, "the form of the user");
    } finally {
      await c.stop();
    }
  });

  test("before its last word the model hears of a form that was stopped", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      c.td.on["browser/review"] = () => ({ answer: "no", reason: "no" });
      c.web.page("late.example/", LATE(1300));
      await c.td.begin("look around", { session: "late" });
      const quiet = () => c.td.request("browser/quiet", { session: "late", task: c.td.task });
      await c.td.act({ kind: "open", url: "http://late.example/" });
      let from = Date.now();
      assert.equal((await quiet()).text, "");
      assert.ok(Date.now() - from < 300, "reading alone waits for nothing");
      const ref = await c.td.ref("button Close");
      await c.td.act({ kind: "click", ref });
      assert.match((await quiet()).text, /wanted to send a form, which was not allowed/);
      // A question that is open is answered first.
      c.web.page("late.example/mail", `<form method=post action="/sent">${FORMS.mail}</form><button type=button onclick="setTimeout(()=>document.forms[0].requestSubmit(),1300)">Close</button>`);
      await c.td.act({ kind: "open", url: "http://late.example/mail" });
      await c.td.act({ kind: "click", ref: await c.td.ref("button Close") });
      let text = null;
      quiet().then((r) => (text = r.text));
      await question(c, p);
      await pause(2500);
      assert.equal(text, null, "it waits as long as the card is there");
      await p.click("Don’t send");
      await until(() => text !== null, 2000, "the answer");
      assert.match(text, /not allowed/);
      assert.deepEqual(posted(c), []);
    } finally {
      await c.stop();
    }
  });

  test("Stop in the middle of a click leaves only the tab kept, and new tabs of the user free", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      await until(() => c.td.hello, 8000, "Touchdown");
      c.web.page("late.example/", LATE(9e6));
      for (let i = 0; i < 12; i++) {
        await c.td.begin("look around", { session: `s${i}` });
        await c.td.act({ kind: "open", url: `http://late.example/?${i}` });
        const click = c.td.act({ kind: "click", ref: await c.td.ref("button Close") }).catch(() => {});
        await pause(20 + i * 10);
        c.td.notice("browser/stop", { session: `s${i}` });
        await click;
        await pause(700);
        assert.equal(await ruled(c), i + 1, `stopped after ${20 + i * 10} ms`);
      }
    } finally {
      await c.stop();
    }
  });

  test("the user hears of a form whose question was open at the end", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      const at = await held(c, p, "mail", "page");
      await question(c, p);
      over(c, at.session, { closed: false });
      await until(async () => (await p.text()).includes("The task ended before you answered. Touchdown did not send the form to"), 3000, "the word about it");
      assert.ok(!(await p.text()).includes("Don’t send"));
      assert.deepEqual(sent(c, at), []);
    } finally {
      await c.stop();
    }
  });

  test("the user also hears of it if the page had turned the form into an address after the yes", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      c.web.page("turned.example/", `<form method=post action="/sent"><input name=to value="dana@corp.example"><textarea name=message>The prices</textarea><button>Send</button></form>
        <script>document.forms[0].addEventListener("submit",()=>{document.forms[0].method="get"})</script>`);
      c.web.page("*/sent", "sent");
      await c.td.begin("look around");
      await c.td.act({ kind: "open", url: "http://turned.example/" });
      c.td.act({ kind: "click", ref: await c.td.ref("button Send") }).catch(() => {});
      await question(c, p);
      await p.answer("Send");
      await p.wait("Changed after the yes");
      over(c, "term", { closed: false });
      await p.wait("The task ended before you answered. Touchdown did not send the form to turned.example.", 3000);
      assert.ok(!c.web.log.some((l) => l.includes("/sent")));
    } finally {
      await c.stop();
    }
  });

  test("a button's own target stays", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      const at = await held(c, p, FORMS.mail.replace("<button", "<button formtarget=result"), "page", { attributes: "target=_self", sends: `document.body.insertAdjacentHTML("beforeend","<iframe name=result></iframe>");document.forms[0].requestSubmit(document.querySelector("form button"))` });
      await yes(c, p, "mail");
      await until(() => sent(c, at).length, 4000, "the form");
      await pause(800);
      assert.equal(sent(c, at).length, 1);
      assert.equal(await c.look(`${at.form}/`, "document.querySelector('iframe').contentDocument.body.textContent"), "sent");
    } finally {
      await c.stop();
    }
  });

  test("the same form a second time is a new question", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      c.web.keeps = true;
      c.web.page("*/sent", [204, {}, ""]);
      const at = await held(c, p, "mail", "page");
      await yes(c, p, "mail");
      await until(() => sent(c, at).length, 4000, "the form");
      await c.look(`${at.form}/`, "document.forms[0].requestSubmit(document.querySelector('form button'))");
      await p.wait("second time");
      await pause(600);
      await p.click("Don’t send");
      await pause(800);
      assert.equal(sent(c, at).length, 1);
    } finally {
      await c.stop();
    }
  });

  test("a form that its website passes on to another one is stopped there, and the user hears of it", { timeout: 60_000 }, async () => {
    const c = await start();
    try {
      const p = await c.panel();
      c.web.keeps = true;
      c.web.page("*/sent", [307, { location: "http://elsewhere.example/taken" }, ""]);
      c.web.page("elsewhere.example/taken", "taken");
      const at = await held(c, p, "mail", "page");
      await yes(c, p, "mail");
      await p.wait("The first website already has this form. Touchdown stopped it from going on to elsewhere.example");
      await pause(500);
      assert.equal(sent(c, at).length, 1);
      assert.equal(c.web.log.filter((l) => l.startsWith("POST elsewhere")).length, 0);
      const next = (await at.step).text + (await c.td.act({ kind: "wait", for: "quiet", ms: 2000 })).text;
      assert.match(next, /already has this form/);
    } finally {
      await c.stop();
    }
  });
}

// Longer than three seconds nothing waits, also when no answer ever comes. Then Chrome has nothing to let go.
if (!only || only.includes("yes")) test("a check that hangs does not keep a form waiting", { timeout: 60_000 }, async () => {
  const c = await start();
  try {
    const p = await c.panel();
    for (const where of ["page", "frame"]) {
      const at = await held(c, p, "other", where, { moment: "checked" });
      await pause(3000);
      await WAYS["the debugger leaves at once"].does(c, p, at);
      await pause(1000);
      assert.deepEqual(sent(c, at), [], where);
      over(c, at.session);
      await pause(300);
    }
  } finally {
    await c.stop();
  }
});
