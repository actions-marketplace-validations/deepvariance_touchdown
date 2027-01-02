import test from "node:test";
import assert from "node:assert/strict";
import { Files } from "../../chrome/src/files.js";

test("a page decides how much it starts, but not how much is kept of it, and it pushes out nothing of another tab", () => {
  const session = { id: "s", task: { n: 1 } };
  const all = { 1: { name: "t1" }, 2: { name: "t2" } };
  const files = new Files({ debug: {}, tabs: { owner: (id) => ({ session, tab: all[id] }) } });
  files.begins(2, "http://a.example/other", true);
  files.begins(1, "http://a.example/file", false);
  for (let i = 0; i < 1000; i++) files.begins(1, `http://a.example/${i}`, true);
  assert.equal(files.begun.length, 201);
  const urls = files.begun.map((b) => b.url);
  assert.ok(urls.includes("http://a.example/other"), "of the other tab");
  assert.ok(urls.includes("http://a.example/file"), "a file that begins just now goes before windows");
  assert.ok(urls.includes("http://a.example/999") && !urls.includes("http://a.example/0"), "the oldest go");
});
