import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("the package for the store is the extension without its key, and nothing else", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdpack-"));
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const zip = path.join(dir, "a.zip");
    execFileSync("sh", [path.join(root, "pack.sh"), zip]);
    const manifest = JSON.parse(execFileSync("unzip", ["-p", zip, "manifest.json"]));
    const { key, ...same } = JSON.parse(fs.readFileSync(path.join(root, "chrome/manifest.json"), "utf8"));
    assert.ok(key);
    assert.deepEqual(manifest, same);
    const names = execFileSync("unzip", ["-Z1", zip]).toString().trim().split("\n").filter((n) => !n.endsWith("/")).sort();
    const here = fs.readdirSync(path.join(root, "chrome"), { recursive: true }).map(String).filter((f) => fs.statSync(path.join(root, "chrome", f)).isFile() && !/^protocol|(^|\/)\./.test(f)).sort();
    assert.deepEqual(names, here);
    for (const n of names) assert.match(n, /\.(js|json|html|css|png)$/);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
