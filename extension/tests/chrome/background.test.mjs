// The agent works behind the user's back in the good sense: its tabs never come to the front, whatever a page does.
import { test, assert, chrome, put, pause, until } from "./harness.mjs";
const at = chrome({ permissions: ["tabs"] });
const T = { timeout: 150_000 };
const click = async (c, words) => c.td.act({ kind: "click", ref: await c.td.ref(words) });
const tabs = (c) => c.worker("return (await chrome.tabs.query({})).map(({id,active,url,groupId,windowId})=>({id,active,url,groupId,windowId}))");

/** The user's own tab in front, and a list of everything that takes it away. */
async function user(c) {
  c.web.page("mine.example/", `<title>Mine</title><textarea id=t></textarea><script>gone=[];for(const e of ["visibilitychange","blur"])addEventListener(e,()=>gone.push(e),true)</script>`);
  const { targetId } = await c.send("Target.createTarget", { url: "http://mine.example/" });
  const s = await c.attach(targetId);
  await until(() => c.evaluate(s, "return !!document.getElementById('t')"));
  await c.evaluate(s, "document.getElementById('t').focus()");
  await pause(300);
  await c.evaluate(s, "gone.length=0");
  await c.worker(`globalThis.seen=[];if(!globalThis.watched){watched=true;
    chrome.tabs.onActivated.addListener(()=>seen.push("another tab"));chrome.windows.onCreated.addListener(()=>seen.push("a window"));chrome.windows.onFocusChanged.addListener((id)=>seen.push(id===-1?"another program":"the focus"))}`);
  return {
    run: (code) => c.evaluate(s, code),
    letter: (l) => c.send("Input.insertText", { text: l }, s),
    moved: async () => {
      const all = [...(await c.worker("return seen")), ...(await c.evaluate(s, "return gone"))];
      // With these alone, another program on this computer may have taken the focus, such as a second test.
      const alone = all.every((w) => ["another program", "blur"].includes(w) || (w === "the focus" && all.includes("another program")));
      return Object.assign(all, { alone });
    },
    /** If only the focus is gone, the act is done again. If the act is the reason, that happens every time. */
    async stays(act, words) {
      for (let i = 0; ; i++) {
        await c.worker("seen.length=0");
        await c.evaluate(s, "gone.length=0");
        await act();
        const all = await this.moved();
        if (!all.length) return;
        if (!all.alone || i === 3) assert.fail(`${words}: ${all}`);
        await pause(500);
      }
    },
  };
}

const PAGE = `<style>button,a{display:block}</style><title>Many ways</title>
<a href="http://more.example/1" target=_blank>Blank link</a><a href="http://more.example/2" onclick="event.preventDefault();window.open(this.href)">Link by script</a>
<button onclick="w=window.open('http://more.example/3');got=!!w;keys=event.metaKey||event.ctrlKey||event.getModifierState('Meta')">Open</button>
<button onclick="w=window.open('http://more.example/4','','width=300,height=300')">Pop-up</button>
<button onclick="setTimeout(()=>window.open('http://more.example/5'),250)">Later</button>
<form action="http://more.example/6" target=_blank><button>Blank form</button></form>
<form onsubmit="event.preventDefault();window.open('http://more.example/7')"><button>Form by script</button></form>
<button onclick="alert('Hello')">Say</button><button onclick="ok=confirm('Go on?')">Ask back</button><button onclick="focus();document.title='!!!'">Shout</button>
<button onclick="location.hash='here'">Stay</button><a href="/next">Next page</a>`;

test("nothing that the agent or a page does takes the screen from the user", T, async () => {
  const c = at();
  for (let i = 1; i < 8; i++) c.web.page(`more.example/${i}`, `<title>More ${i}</title>number ${i}`);
  c.web.page("*/next", "the next page");
  const me = await user(c);
  await c.td.begin("do it");
  const url = put(c, PAGE, "ways.example");
  let typed = "";
  let typing = true;
  const hand = (async () => {
    for (let i = 0; typing; i++) {
      const l = "abcdefghij"[i % 10];
      typed += l;
      await me.letter(l);
      await pause(25);
    }
  })();
  const first = (await c.td.act({ kind: "open", url })).tab;
  for (const [i, words] of ["link Blank link", "link Link by script", "button Open", "button Pop-up", "button Later", "button Blank form", "button Form by script"].entries()) {
    await me.stays(async () => {
      const r = await click(c, words);
      assert.match(r.text, /A new tab opened and is used now/, `${words}: ${r.text}`);
      assert.ok(r.page.some((p) => p.text.includes(`number ${i + 1}`)), `${words}: ${JSON.stringify(r)}`);
      await c.td.act({ kind: "close", tab: r.tab });
      await c.td.act({ kind: "use", tab: first });
    }, words);
  }
  assert.deepEqual(await c.look("ways.example", "[got, keys]"), [true, false], "the page got its window, and saw a plain click");
  for (const words of ["button Say", "button Ask back", "button Shout", "button Stay"]) {
    await me.stays(() => click(c, words), words);
  }
  assert.match((await click(c, "link Next page")).text, /new one now/, "an ordinary link stays in its tab");
  await c.td.act({ kind: "key", keys: "Tab" });
  await c.td.act({ kind: "picture" });
  c.td.notice("browser/end", { session: "term", task: c.td.task });
  await pause(600);
  typing = false;
  await hand;
  const all = await me.moved();
  assert.ok(all.alone, String(all));
  assert.equal(await me.run("return document.getElementById('t').value"), typed, "no letter was lost");
  assert.ok(typed.length > 50, `${typed.length} letters`);
});

test("the agent's tabs stand in a closed group, in the window of the task, and only the last one stays", T, async () => {
  const c = at();
  await user(c);
  const before = (await tabs(c)).map((t) => t.id);
  await c.td.begin("do it");
  for (const n of ["one", "two", "three"]) await c.td.act({ kind: "open", url: put(c, n, `${n}.example`) });
  const own = (await tabs(c)).filter((t) => !before.includes(t.id));
  assert.equal(own.length, 3);
  assert.equal(new Set(own.map((t) => t.groupId)).size, 1);
  const group = await c.worker(`return chrome.tabGroups.get(${own[0].groupId})`);
  assert.deepEqual([group.collapsed, group.color], [true, "purple"]);
  // A group that the user opened stays open.
  await c.worker(`await chrome.tabGroups.update(${own[0].groupId},{collapsed:false})`);
  await c.td.act({ kind: "open", url: put(c, "four", "four.example") });
  assert.equal((await c.worker(`return chrome.tabGroups.get(${own[0].groupId})`)).collapsed, false);
  await c.td.act({ kind: "use", tab: (await c.td.act({ kind: "tabs" })).page.find((p) => p.text.includes("two.example")).text.split(" ")[0] });
  // The user looks at one of them just now.
  const three = (await tabs(c)).find((t) => t.url.includes("three.example"));
  await c.worker(`await chrome.tabs.update(${three.id},{active:true})`);
  c.td.notice("browser/end", { session: "term", task: c.td.task });
  await until(async () => (await tabs(c)).filter((t) => !before.includes(t.id)).length === 2, 4000, "the others to close");
  assert.deepEqual((await tabs(c)).filter((t) => !before.includes(t.id)).map((t) => new URL(t.url).host).sort(), ["three.example", "two.example"]);
});

test("pages in the background draw, load and count as if somebody looked", T, async () => {
  const c = at();
  c.web.page("lazy.example/pic", [200, { "content-type": "image/svg+xml" }, "<svg xmlns='http://www.w3.org/2000/svg' width='9' height='9'/>"]);
  await user(c);
  await c.td.begin("do it");
  await c.td.act({ kind: "open", url: put(c, `<p id=o>waiting</p><ul id=l></ul><div id=end style="height:40px">end</div><img id=i loading=lazy src=/pic><canvas id=v width=9 height=9></canvas><script>
    frames_=0;ticks=0;(f=()=>{frames_++;requestAnimationFrame(f)})();setInterval(()=>ticks++,50);
    const go=()=>document.visibilityState==="visible"&&document.hasFocus()&&(o.textContent="started");go();document.addEventListener("visibilitychange",go);addEventListener("focus",go);
    n=0;new IntersectionObserver((e)=>{if(e[0].isIntersecting&&n<200){for(let k=0;k<40;k++)l.append(Object.assign(document.createElement("li"),{textContent:"row "+ ++n}))}}).observe(end);
    vid=document.createElement("video");vid.muted=true;vid.srcObject=v.captureStream(10);vid.play();setInterval(()=>v.getContext("2d").fillRect(0,0,9,9),50)</script>`, "lazy.example") });
  await pause(1500);
  const [frames, ticks, time, text] = await c.look("lazy.example", "[frames_, ticks, vid.currentTime, o.textContent]");
  assert.ok(frames > 20 && ticks > 10 && time > 0.5, JSON.stringify([frames, ticks, time]));
  assert.equal(text, "started", "a page that waits until it is seen");
  for (let i = 0; i < 6; i++) await c.td.act({ kind: "scroll", by: "bottom" });
  assert.ok((await c.look("lazy.example", "n")) >= 120, "a list that grows when one scrolls");
  assert.equal(await c.look("lazy.example", "i.naturalWidth"), 9, "a picture that loads late");
});

test("when the user is needed, no tab jumps to the front either", T, async () => {
  const c = at();
  const me = await user(c);
  await c.td.begin("sign in");
  await c.td.act({ kind: "open", url: put(c, `<form><label>Name <input value=sam></label><label>Password <input type=password value=made-up></label><button>Sign in</button></form>`) });
  const p = await c.panel();
  await me.run("gone.length=0");
  const r = click(c, "button Sign in");
  await p.wait("Please sign in yourself");
  const all = await me.moved();
  assert.ok(all.alone, String(all));
  assert.equal(await c.worker("return chrome.action.getBadgeText({})"), "!");
  // Only this button does it.
  await p.answer("Show tab");
  await until(async () => (await tabs(c)).find((t) => t.active)?.url.includes("site"), 3000, "the tab of the agent");
  assert.ok((await p.text()).includes("Please sign in yourself"), "the question is still open");
  await p.click("I’m done");
  assert.match((await r).text, /The user did this step/);
});
