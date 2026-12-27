import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { generate, shrink, toMessages } from "../src/index.ts";

const msg = (role, text, calls = [], results = []) => ({
  getRole: () => role, getText: () => text,
  getToolCallRequests: () => calls, getToolCallResults: () => results,
});
const chat = (...m) => ({ getMessagesArray: () => m });
const TOOLS = [{ type: "function", function: { name: "run_python", parameters: { type: "object", properties: {} } } }];

async function run(replies, { history = chat(msg("user", "hi")), context = 32768, tools = TOOLS } = {}) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "loaded-model" }] }));
    if (req.url === "/health") return res.end(JSON.stringify({ max_context: context }));
    let body = "";
    for await (const c of req) body += c;
    requests.push(JSON.parse(body));
    const r = replies[Math.min(requests.length, replies.length) - 1];
    res.statusCode = r.status || 200;
    if (r.error) return res.end(JSON.stringify({ error: { message: r.error } }));
    for (const e of r.events) res.write(`data: ${JSON.stringify(e)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise((d) => server.listen(0, "127.0.0.1", d));
  const log = [];
  const rec = (name) => (...a) => log.push([name, ...a]);
  const settings = { model: "", effort: "medium", temperature: 0.7, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
  const cfg = { get: (k) => settings[k] };
  const ctl = {
    abortSignal: new AbortController().signal,
    getPluginConfig: () => cfg, getGlobalPluginConfig: () => cfg, getToolDefinitions: () => tools,
    fragmentGenerated: rec("text"), toolCallGenerationStarted: rec("start"), toolCallGenerationNameReceived: rec("name"),
    toolCallGenerationArgumentFragmentGenerated: rec("args"), toolCallGenerationEnded: rec("end"), toolCallGenerationFailed: rec("fail"),
  };
  let error;
  try { await generate(ctl, history); } catch (e) { error = e; }
  server.closeAllConnections();
  await new Promise((d) => server.close(d));
  return { requests, log, error };
}
const delta = (d, finish_reason = null) => ({ choices: [{ delta: d, finish_reason }] });

test("streams thinking and text, and sends the tools and loaded model", async () => {
  const { requests, log, error } = await run([{ events: [delta({ reasoning_content: "hmm" }), delta({ content: "Hello" }), delta({}, "stop")] }]);
  assert.equal(error, undefined);
  assert.equal(requests[0].model, "loaded-model");
  assert.deepEqual(requests[0].tools, TOOLS);
  assert.deepEqual(log.map((l) => l[1]), ["<think>", "hmm", "</think>", "Hello"]);
});

test("rebuilds a tool call that arrives in pieces", async () => {
  const t = (f, id) => delta({ tool_calls: [{ index: 0, id, function: f }] });
  const { log, error } = await run([{ events: [t({ name: "run_python", arguments: '{"code":' }, "a"), t({ arguments: '"1+1"}' }), delta({}, "tool_calls")] }]);
  assert.equal(error, undefined);
  assert.deepEqual(log.find((l) => l[0] === "end")[1], { type: "function", id: "a", name: "run_python", arguments: { code: "1+1" } });
});

test("reports a broken tool call instead of running it", async () => {
  const { log } = await run([{ events: [delta({ tool_calls: [{ index: 0, id: "a", function: { name: "run_python", arguments: "{oops" } }] }), delta({}, "tool_calls")] }]);
  assert.ok(log.some((l) => l[0] === "fail"));
  assert.ok(!log.some((l) => l[0] === "end"));
});

test("matches tool results to their calls", () => {
  const out = toMessages(chat(msg("user", "go"), msg("assistant", "", [{ id: "x", name: "a", arguments: {} }]), msg("tool", "", [], [{ toolCallId: "x", content: "42" }])));
  assert.equal(out[1].tool_calls[0].id, "x");
  assert.deepEqual(out[2], { role: "tool", tool_call_id: "x", content: "42" });
});

test("shortens a long chat but keeps the first and newest messages", () => {
  const m = [{ role: "system", content: "sys" }, { role: "user", content: "first" }];
  for (let i = 0; i < 40; i++) m.push({ role: "assistant", content: "x".repeat(500) });
  m.push({ role: "user", content: "newest" });
  const out = shrink(m, 5000);
  assert.ok(JSON.stringify(out).length <= 5000);
  assert.deepEqual([out[0].content, out[1].content, out.at(-1).content], ["sys", "first", "newest"]);
});

test("retries with a shorter chat when Basalt says it is too long", async () => {
  const history = chat(msg("user", "first"), ...Array.from({ length: 20 }, () => msg("assistant", "y".repeat(1000))), msg("user", "newest"));
  const { requests, error } = await run([{ status: 400, error: "prompt (40000 tokens) exceeds the context" }, { events: [delta({ content: "ok" }), delta({}, "stop")] }], { history });
  assert.equal(error, undefined);
  assert.equal(requests.length, 2);
  assert.ok(JSON.stringify(requests[1].messages).length < JSON.stringify(requests[0].messages).length);
});

test("explains when the connection closes early", async () => {
  const { error } = await run([{ events: [delta({ content: "par" })] }]);
  assert.match(error.message, /closed the connection/);
});
