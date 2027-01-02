// One Chrome for many tests, since each start takes seconds.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { start, pause, until } from "./lib.mjs";
export { test, assert, pause, until, start };

/** `const c = chrome({...})`, then `c().td` inside of tests. */
export function chrome(options) {
  let c = null;
  before(async () => (c = await start(options)), { timeout: 40_000 });
  after(async () => {
    const errors = [...(c?.errors || [])];
    await c?.stop();
    assert.deepEqual(errors, [], "errors in the worker or the panel");
  });
  return () => c;
}
/** A page with this content under an address of its own. */
let n = 0;
export function put(c, html, host = `site${++n}.example`) {
  c.web.page(`${host}/`, `<!doctype html><title>${host}</title>${html}`);
  return `http://${host}/`;
}
export async function opened(c, html, request = "do it", { host, ...more } = {}) {
  const url = put(c, html, host);
  // A conversation of its own, which has read nothing yet.
  if (c.td.task && !more.session) c.td.notice("browser/end", { session: "term", task: c.td.task, closed: true });
  await c.td.begin(request, more);
  await c.td.act({ kind: "open", url });
  c.web.log.length = 0;
  /** Looks into this page from outside. */
  c.see = (code) => c.look(new URL(url).host + "/", code);
  return url;
}
