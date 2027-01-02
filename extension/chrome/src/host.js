// The line to Touchdown on this computer. See protocol.md.

export const PROTOCOL = { min: 1, max: 1 };
const NAME = "com.deepvariance.touchdown";
const MAX_JOINED = 64 * 1024 * 1024;

export class HostError extends Error {
  constructor(message, code, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

export class Host {
  /**
   * `answers` has a function for each request and notice that Touchdown may send. `changed` hears about `state`:
   * off, connecting, ready, missing (Touchdown is not set up), version, lost.
   */
  constructor({ hello, answers, changed, connect = () => chrome.runtime.connectNative(NAME) }) {
    Object.assign(this, { hello, answers, changed, connect, state: "off", info: null, problem: "", retry: null, tries: 0 });
    this.reset();
  }

  reset() {
    this.port = null;
    this.last = 0;
    this.waiting = new Map();
    this.parts = new Map();
    this.joined = 0;
  }

  to(state, problem = "") {
    this.state = state;
    this.problem = problem;
    this.changed();
  }

  async open() {
    if (this.port) return;
    clearTimeout(this.retry);
    this.to("connecting");
    let port;
    try {
      port = this.connect();
    } catch (e) {
      this.to("missing", e.message);
      return;
    }
    this.reset();
    this.port = port;
    port.onMessage.addListener((m) => this.port === port && this.receive(m));
    port.onDisconnect.addListener(() => {
      const why = globalThis.chrome?.runtime?.lastError?.message || "";
      if (this.port === port) this.closed(why);
    });
    try {
      const info = await this.request("hello", await this.hello(), 20_000);
      if (this.port !== port) return;
      if (info.protocol < PROTOCOL.min || info.protocol > PROTOCOL.max) throw new HostError("", "version", { min: info.protocol, max: info.protocol });
      this.info = info;
      this.tries = 0;
      this.to("ready");
    } catch (e) {
      if (this.port !== port) return;
      if (e.code === "version") {
        this.close();
        // Which side is older?
        this.to("version", (e.data?.min ?? 0) > PROTOCOL.max ? "extension" : "touchdown");
      } else this.closed(e.message);
    }
  }

  /** Waits until the line is there again. After an update Touchdown is away for a moment. */
  async ready(ms = 8000) {
    if (["off", "lost"].includes(this.state)) this.open();
    for (const end = Date.now() + ms; this.state !== "ready"; ) {
      if (Date.now() > end || ["missing", "version"].includes(this.state)) throw new HostError("Touchdown is not running on this computer. Try again in a moment.", "lost");
      await new Promise((done) => setTimeout(done, 50));
    }
  }

  /** Ends the line for good, until `open`. */
  close() {
    clearTimeout(this.retry);
    const port = this.port;
    this.fail();
    port?.disconnect();
    this.to("off");
  }

  fail() {
    const waiting = [...this.waiting.values()];
    this.reset();
    for (const w of waiting) w.no(new HostError("The connection to Touchdown was lost. Try again in a moment.", "lost"));
  }

  closed(why) {
    const port = this.port;
    this.fail();
    port?.disconnect();
    if (/not found|forbidden|not registered/i.test(why)) return this.to("missing", why);
    this.to("lost", why);
    // Quickly at first, then every half minute.
    this.retry = setTimeout(() => this.open(), Math.min(30_000, 1000 * 2 ** this.tries++));
  }

  send(message) {
    if (!this.port) throw new HostError("The connection to Touchdown was lost. Try again in a moment.", "lost");
    this.port.postMessage({ jsonrpc: "2.0", ...message });
  }

  notice(method, params = {}) {
    if (this.port) this.send({ method, params });
  }

  request(method, params = {}, ms = 0) {
    return new Promise((yes, no) => {
      const id = ++this.last;
      const timer = ms && setTimeout(() => this.waiting.delete(id) && no(new HostError("Touchdown did not answer. Try again in a moment.", "timeout")), ms);
      this.waiting.set(id, { yes: (v) => (clearTimeout(timer), yes(v)), no: (e) => (clearTimeout(timer), no(e)) });
      try {
        this.send({ id, method, params });
      } catch (e) {
        this.waiting.delete(id);
        clearTimeout(timer);
        no(e);
      }
    });
  }

  receive(m) {
    if (m?.part) return this.join(m.part);
    if (m === null || typeof m !== "object" || m.jsonrpc !== "2.0") return;
    if (typeof m.method === "string") return this.answer(m);
    const w = this.waiting.get(m.id);
    if (!w) return;
    this.waiting.delete(m.id);
    if (m.error) w.no(new HostError(String(m.error.message || "This did not work. Try again in a moment."), m.error.data?.code, m.error.data));
    else w.yes(m.result);
  }

  join({ id, at, of, text }) {
    const p = this.parts.get(id) || { texts: [], of };
    this.joined += typeof text === "string" ? text.length : 0;
    if (typeof text !== "string" || at !== p.texts.length || of !== p.of || this.joined > MAX_JOINED) return this.closed("A message from Touchdown was broken.");
    p.texts.push(text);
    this.parts.set(id, p);
    if (p.texts.length < of) return;
    this.parts.delete(id);
    const whole = p.texts.join("");
    this.joined -= whole.length;
    let m;
    try {
      m = JSON.parse(whole);
    } catch {
      return this.closed("A message from Touchdown was broken.");
    }
    if (!m?.part) this.receive(m);
  }

  async answer({ id, method, params }) {
    const isRequest = id !== undefined;
    const port = this.port;
    const reply = (body) => {
      if (isRequest && this.port === port) this.send({ id, ...body });
    };
    const act = Object.hasOwn(this.answers, method) ? this.answers[method] : null;
    // Nothing is taken from Touchdown before both sides know that they understand each other.
    if (!act || this.state !== "ready") return reply({ error: { code: -32601, message: "Unknown request." } });
    try {
      const result = await act(params && typeof params === "object" ? params : {}, id);
      reply({ result: result ?? {} });
    } catch (e) {
      const known = typeof e.code === "string";
      if (!known) console.error("Touchdown:", method, e);
      const data = { code: known ? e.code : "failed", ...(e.words ? { words: e.words } : {}) };
      reply({ error: { code: -32000, message: known ? e.message : "The browser step did not work.", data } });
    }
  }
}
