// A test run that is broken off leaves no browser and no folder behind.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { watchOver, until } from "../chrome/lib.mjs";

test("the browser of a killed test run is closed and its folder deleted, and no other program is touched", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tdchrome-"));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "tdchrome-"));
  const program = (...args) => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", ...args], { stdio: "ignore" });
  const run = program();
  const browser = program(`--user-data-dir=${dir}/p`);
  const stranger = program("something else"); // Its number was once that of a browser.
  const isOver = (p) => p.signalCode !== null || p.exitCode !== null;
  try {
    watchOver(run.pid, browser.pid, dir);
    watchOver(run.pid, stranger.pid, other);
    await new Promise((done) => setTimeout(done, 1500));
    assert.ok(!isOver(browser) && fs.existsSync(dir), "nothing happens while the run goes on");
    run.kill("SIGKILL");
    await until(() => isOver(browser) && !fs.existsSync(dir) && !fs.existsSync(other), 6000, "the end of the browser");
    assert.ok(!isOver(stranger));
  } finally {
    for (const p of [run, browser, stranger]) p.kill("SIGKILL");
    for (const d of [dir, other]) fs.rmSync(d, { recursive: true, force: true });
  }
});
