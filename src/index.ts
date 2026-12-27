// @ts-nocheck
// Basalt connector for LM Studio. Sends the chat and tool list to a Basalt server and streams the reply back.
// It only talks to the address in its settings.
import { createConfigSchematics } from "@lmstudio/sdk";

const EFFORTS = ["none", "low", "medium", "high", "max"];

const globalConfig = createConfigSchematics()
  .field("baseUrl", "string", { displayName: "Basalt address", hint: "Where Basalt is running. The port must match the one in basalt_config.json." }, "http://127.0.0.1:8080/v1")
  .build();

const chatConfig = createConfigSchematics()
  .field("model", "string", { displayName: "Model name", hint: "Leave empty to use whichever model Basalt is running." }, "")
  .field("effort", "string", { displayName: "Thinking", hint: "none, low, medium, high or max. Lower is quicker." }, "medium")
  .field("temperature", "numeric", { displayName: "Temperature", hint: "Lower is steadier for code and tools.", min: 0, max: 2, slider: { min: 0, max: 2, step: 0.05 } }, 0.7)
  .build();

function clean(text) {
  return String(text || "").replace(/LM_STUDIO_INTERNAL_[A-Z_]+/g, "").replace(/<think>[\s\S]*?<\/think>\s*/gi, "");
}

function toMessages(history) {
  const out = [];
  let n = 0;
  let waiting = []; // ids of tool calls that have no result yet
  for (const m of history.getMessagesArray()) {
    const role = m.getRole();
    if (role === "tool") {
      for (const r of m.getToolCallResults()) {
        const at = r.toolCallId ? waiting.indexOf(r.toolCallId) : -1;
        const id = at >= 0 ? waiting.splice(at, 1)[0] : waiting.shift() || r.toolCallId || `call_${++n}`;
        out.push({ role: "tool", tool_call_id: id, content: String(r.content ?? "") });
      }
      continue;
    }
    const text = role === "assistant" ? clean(m.getText()) : m.getText();
    const calls = role === "assistant" ? m.getToolCallRequests() : [];
    if (calls.length) {
      const list = calls.map((c) => ({
        id: c.id || `call_${++n}`,
        type: "function",
        function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
      }));
      waiting = list.map((c) => c.id);
      out.push({ role, content: text, tool_calls: list });
    } else if (text || role === "user") {
      out.push({ role, content: text });
    }
  }
  return out;
}

const size = (x) => JSON.stringify(x).length;

// Makes a long chat fit: shortens old tool results first, then leaves out the oldest steps. The system prompt,
// the first message and the newest messages always stay. Returns null when nothing more can go.
function shrink(messages, targetChars) {
  let msgs = messages.map((m) => ({ ...m }));
  const keepFrom = msgs.length - 4;
  for (let i = 0; i < keepFrom && size(msgs) > targetChars; i++) {
    if (msgs[i].role === "tool" && msgs[i].content.length > 600) {
      msgs[i].content = msgs[i].content.slice(0, 400) + "\n[older tool output shortened to save space]";
    }
  }
  const groups = [];
  for (const m of msgs) {
    if (m.role === "tool" && groups.length) groups[groups.length - 1].push(m);
    else groups.push([m]);
  }
  const firstUser = groups.findIndex((g) => g[0].role === "user");
  let lastUser = -1;
  groups.forEach((g, i) => { if (g[0].role === "user") lastUser = i; });
  const keep = groups.map((g, i) => g[0].role === "system" || i === firstUser || i === lastUser || i >= groups.length - 2);
  let total = size(msgs);
  for (let i = 0; i < groups.length && total > targetChars; i++) {
    if (!keep[i]) { total -= size(groups[i]); groups[i] = null; }
  }
  msgs = groups.filter(Boolean).flat();
  // Still too long: cut the middle out of the biggest tool results, the newest included.
  if (size(msgs) > targetChars) {
    const tools = msgs.filter((m) => m.role === "tool");
    const each = Math.max(1500, Math.floor((targetChars - (size(msgs) - size(tools))) / Math.max(1, tools.length)));
    for (const m of tools) {
      if (m.content.length > each) {
        const half = Math.floor(each / 2) - 60;
        m.content = m.content.slice(0, half) + "\n[middle of this output left out: too long]\n" + m.content.slice(-half);
      }
    }
  }
  return size(msgs) < size(messages) ? msgs : null;
}

async function* events(body) {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const part of body) {
    buf += decoder.decode(part, { stream: true });
    let at;
    while ((at = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, at).trim();
      buf = buf.slice(at + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return;
      if (data) yield JSON.parse(data);
    }
  }
}

async function send(url, request, signal) {
  try {
    return await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(request), signal });
  } catch (e) {
    if (signal && signal.aborted) throw e;
    throw new Error(`Could not reach Basalt at ${url}. Start Basalt, wait until its model has loaded, check the address in this plugin's settings, then send this again.`);
  }
}

// Basalt stops a request when the PC is nearly out of memory. If nothing was written yet, wait and send it again.
const LOW_MEMORY = /RAM (is )?low|RAM critical|out of (RAM|memory)/i;
const RETRIES = 6;

function pause(ms, signal) {
  return new Promise((done, fail) => {
    const stop = () => { clearTimeout(timer); fail(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); done(); }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}

async function generate(ctl, history) {
  for (let attempt = 1; ; attempt++) {
    const state = { started: false };
    try {
      return await generateOnce(ctl, history, state);
    } catch (e) {
      if (ctl.abortSignal.aborted || state.started || !LOW_MEMORY.test(String(e && e.message))) throw e;
      if (attempt > RETRIES) throw new Error("Your PC is too low on memory for Basalt to reply. Close some programs, then send this again. (" + e.message + ")");
      await pause(10000, ctl.abortSignal);
    }
  }
}

async function generateOnce(ctl, history, state) {
  const cfg = ctl.getPluginConfig(chatConfig);
  const base = String(ctl.getGlobalPluginConfig(globalConfig).get("baseUrl")).trim().replace(/\/+$/, "");
  const effort = String(cfg.get("effort")).trim().toLowerCase();
  const tools = ctl.getToolDefinitions();
  const toolChars = tools.length ? size(tools) : 0;
  let messages = toMessages(history);

  const request = {
    model: String(cfg.get("model")).trim(),
    messages,
    stream: true,
    stream_options: { include_usage: true },
    temperature: cfg.get("temperature"),
    reasoning_effort: EFFORTS.includes(effort) ? effort : "medium",
  };
  if (tools.length) request.tools = tools;

  // Basalt never shortens a chat itself, so keep about 4,000 tokens free for the reply.
  let context = 0;
  try {
    // An empty or outdated name means: whichever model Basalt is running.
    const known = ((await (await fetch(base + "/models", { signal: ctl.abortSignal })).json()).data || []).map((m) => m.id);
    if (known.length && !known.includes(request.model)) request.model = known[0];
  } catch (e) {
    if (ctl.abortSignal.aborted) throw e;
  }
  try {
    const h = await (await fetch(base.replace(/\/v1$/, "") + "/health", { signal: ctl.abortSignal })).json();
    context = Number(h.max_context) || 0;
  } catch (e) {
    if (ctl.abortSignal.aborted) throw e;
  }
  const reserve = Math.min(4096, Math.floor(context / 4));
  if (context) {
    const room = (context - reserve) * 3.2 - toolChars;
    if (size(messages) > room) messages = shrink(messages, Math.max(4000, room)) || messages;
  }

  let res;
  for (let attempt = 0; ; attempt++) {
    request.messages = messages;
    res = await send(`${base}/chat/completions`, request, ctl.abortSignal);
    if (res.ok) break;
    const raw = await res.text();
    let why = raw;
    try { why = JSON.parse(raw).error.message || raw; } catch {}
    if (res.status === 400 && /context/i.test(why)) {
      const used = Number((/prompt \((\d+) tokens\)/.exec(why) || [])[1]) || 0;
      const total = size(messages) + toolChars;
      const goal = used && context ? total * ((context - reserve) / used) * 0.95 : total * 0.7;
      const smaller = attempt < 5 ? shrink(messages, Math.max(2000, goal - toolChars)) : null;
      if (smaller) { messages = smaller; continue; }
      throw new Error("This chat and its tools no longer fit in Basalt's memory limit. Start a new chat, or turn off tools you don't need. (" + why + ")");
    }
    throw new Error(`Basalt refused the request (${res.status}): ${String(why).slice(0, 500)}`);
  }

  let thinking = false;
  let reported = 0;
  let finish = null;
  let usage = null;
  let call = null; // the tool call being written: { index, id, name, args }
  const say = (text, reasoningType) => { reported++; ctl.fragmentGenerated(text, { reasoningType, tokenCount: 1 }); };
  const stopThinking = () => {
    if (!thinking) return;
    thinking = false;
    ctl.fragmentGenerated("</think>", { reasoningType: "reasoningEndTag", tokenCount: 0 });
  };
  const endCall = () => {
    if (!call) return;
    const c = call;
    call = null;
    let args;
    try {
      args = c.args.trim() ? JSON.parse(c.args) : {};
      if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("the arguments were not an object");
    } catch (e) {
      ctl.toolCallGenerationFailed(new Error(`The model wrote a broken call to ${c.name}: ${e.message}`));
      return;
    }
    ctl.toolCallGenerationEnded({ type: "function", id: c.id, name: c.name, arguments: args });
  };

  for await (const ev of events(res.body)) {
    if (ev.error) throw new Error(`Basalt stopped: ${ev.error.message || JSON.stringify(ev.error)}`);
    if (ev.usage) usage = ev.usage;
    const choice = ev.choices && ev.choices[0];
    if (!choice) continue;
    const d = choice.delta || {};
    if (d.reasoning_content || d.content || (d.tool_calls && d.tool_calls.length)) state.started = true;
    if (d.reasoning_content) {
      if (!thinking) {
        thinking = true;
        ctl.fragmentGenerated("<think>", { reasoningType: "reasoningStartTag", tokenCount: 0 });
      }
      say(d.reasoning_content, "reasoning");
    }
    if (d.content) { stopThinking(); say(d.content, "none"); }
    for (const t of d.tool_calls || []) {
      stopThinking();
      const f = t.function || {};
      if (!call || call.index !== t.index) {
        endCall();
        call = { index: t.index, id: t.id || `call_${Date.now()}_${t.index}`, name: f.name || "", args: "" };
        ctl.toolCallGenerationStarted({ toolCallId: call.id });
        ctl.toolCallGenerationNameReceived(call.name);
      }
      if (f.arguments) { call.args += f.arguments; ctl.toolCallGenerationArgumentFragmentGenerated(f.arguments); }
    }
    if (choice.finish_reason) finish = choice.finish_reason;
  }
  stopThinking();
  endCall();
  if (!finish && !ctl.abortSignal.aborted) throw new Error("Basalt closed the connection before finishing. Look in the window running Basalt for an error.");
  if (finish === "length") say("\n\n[Stopped: this chat reached Basalt's memory limit. Start a new chat to continue.]", "none");
  // One streamed piece can hold several tokens, so add the rest: this keeps LM Studio's speed figure right.
  const missing = usage ? usage.completion_tokens - reported : 0;
  if (missing > 0) ctl.fragmentGenerated("", { reasoningType: "none", tokenCount: missing });
}

async function main(context) {
  context.withGlobalConfigSchematics(globalConfig).withConfigSchematics(chatConfig).withGenerator(generate);
}

export { main, generate, toMessages, shrink };
