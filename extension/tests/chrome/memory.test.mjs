// What the conversation has read counts for as long as it lives.
import { test, assert, opened, pause, start, until } from "./harness.mjs";

test("what was read in an earlier message is not forgotten, also when the worker was stopped in between", { timeout: 90_000 }, async () => {
  const c = await start();
  try {
  let p = await c.panel();
  c.td.on["browser/review"] = () => ({ answer: "ask", reason: "" });
  c.web.page("writes.example/", `<title>Writes</title><input aria-label="Name">`);
  const writes = async (title) => {
    await c.td.act({ kind: "open", url: "http://writes.example/" });
    const r = c.td.act({ kind: "type", ref: await c.td.ref("field Name"), text: "Balance 1234" }).then((x) => x.text, (e) => e.data?.code);
    await until(async () => (await p.text()).includes("Don’t allow") || ((await p.text()).includes("Needs you") && p.click("Needs you").then(() => false)), 6000, "the question");
    assert.ok((await p.text()).includes(`has read ${title}`), await p.text());
    await p.answer("Don’t allow");
    assert.equal(await r, "denied");
    assert.equal(await c.look("writes.example", "document.querySelector('input').value"), "");
  };
  await opened(c, `<p>Balance 1234</p>`, "what does my mail say", { host: "mail.example" });
  await c.td.read();
  await c.td.begin("write it on writes.example");
  await writes("mail.example");
  assert.ok(c.td.of("browser/review").at(-1).read.includes("http://mail.example"));
  // A list of the host that is shorter takes nothing away.
  await c.td.begin("once more", { read: [] });
  await writes("mail.example");
  const t = (await c.send("Target.getTargets")).targetInfos.find((x) => x.type === "service_worker" && x.url.includes(c.id));
  c.td.hello = null;
  await c.send("Target.closeTarget", { targetId: t.targetId });
  await pause(500);
  p = await c.panel();
  await until(() => c.td.hello, 8000, "the new worker");
  await c.findWorker();
  await c.td.begin("write it now", { read: ["http://mail.example"] });
  await writes("mail.example");
  await c.td.begin("write it now", { session: "old", read: ["unknown"] });
  await writes("an earlier page");
  c.td.notice("browser/end", { session: "old", task: c.td.task, closed: true });
  } finally {
    await c.stop();
  }
});
