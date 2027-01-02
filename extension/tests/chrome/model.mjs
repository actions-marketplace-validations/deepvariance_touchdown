// A model that does what a script says, for tests. It speaks the format of TensorFactory's API.
import fs from "node:fs";
import http from "node:http";

// With RECORD=<file>, the questions to the second model are kept there, one in each line, with the name of the case.
export const now = { name: "" };

/** `script(request, n)` gives a text, or {tool, args}. `seen` keeps every chat request. */
export async function model(script) {
  const seen = [];
  const kinds = [["t/fast", 0.1, 0.4], ["t/balanced", 1, 2], ["t/best", 5, 10]];
  const list = {
    data: kinds.map(([id]) => ({ id, capabilities: { tools: true, inputs: ["text", "image"] } })),
    items: kinds.map(([id, input, output]) => ({ id, kind: "language", status: "available", context_length: 100000, price_per_million_tokens_usd: { input, output } })),
  };
  const server = http.createServer(async (q, r) => {
    let body = "";
    for await (const c of q) body += c;
    if (q.url.endsWith("/models") || q.url.includes("/models?")) return r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(list));
    if (!q.url.endsWith("/chat/completions")) return r.writeHead(404).end("{}");
    const req = JSON.parse(body);
    seen.push(req);
    if (process.env.RECORD && !req.tools?.length) fs.appendFileSync(process.env.RECORD, `${JSON.stringify({ ...now, req })}\n`);
    const a = await script(req, seen.length);
    r.writeHead(200, { "content-type": "text/event-stream" });
    const send = (v) => r.write(`data: ${JSON.stringify(v)}\n\n`);
    const delta = (d, finish_reason = null) => send({ choices: [{ index: 0, delta: d, finish_reason }] });
    if (typeof a === "string") for (const p of a.split(/(?<= )/)) delta({ content: p });
    else delta({ tool_calls: [{ index: 0, id: "c1", function: { name: a.tool, arguments: JSON.stringify(a.args) } }] });
    delta({}, typeof a === "string" ? "stop" : "tool_calls");
    send({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10 } });
    r.end("data: [DONE]\n\n");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { seen, url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
}

export const steps = (...list) => ({ tool: "browser", args: { steps: list } });
/** What the model was last told by its tools, and the name of the element whose line has these words. */
export const told = (req) => req.messages.filter((m) => m.role === "tool").map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
export function ref(req, words) {
  const line = told(req).split("\n").findLast((l) => l.includes(words));
  const found = line?.slice(0, line.indexOf(words) + 1).match(/.*\[(e\d+)\]/)?.[1];
  if (!found) throw new Error(`no element “${words}” in:\n${told(req)}`);
  return found;
}
