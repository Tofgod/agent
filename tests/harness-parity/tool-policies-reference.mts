import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { LlmAdapter, ToolCallId, createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit";
import { defineTool } from "@deepseek-ai/dsh-tools";
import * as repeat from "@deepseek-ai/dsh-repeat-tool-reminder";
import { input, supplemental, sameName, repeated, policyCases, repeatConfig, repeatCase, activationCase, turnCase, callAt, argumentsFor } from "./tool-policy-cases.mjs";

const blocks = (text) => [{ type: "text", text }];
const user = (text) => createUserMessage({ source: { kind: "user" }, content: blocks(text) });
async function probe(kind) {
  const ctx = new Context(), requests = new Map(), body = [];
  let calledTurnStop = 0, rejected = false, enabled = true, activations = 0;
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model }; }
    async *stream(options) {
      const first = options.messages.find((m) => m.role === "user" && m.source.kind === "user")?.content[0]?.text;
      const previous = requests.get(first) || [];
      const count = previous.length;
      requests.set(first, [...previous, options]);
      const name = callAt(kind, count);
      if (activationCase(kind) && count === 0) enabled = false;
      yield { type: "block-start", index: 0, blockType: name ? "tool-call" : "text" };
      yield { type: "block-end", index: 0, block: name
        ? { type: "tool-call", id: ToolCallId(first + "-" + count), name, arguments: argumentsFor(kind, name) }
        : { type: "text", text: "complete" } };
      yield { type: "finish", reason: { kind: name ? "tool-calls" : "stop" } };
    }
  }
  const tool = (name, source) => defineTool({
    name, description: source, parameters: kind === "repeat-custom" ? { value: { type: "string" } } : {},
    output: { schema: { type: "object", properties: { value: { type: "string", required: true } }, additionalProperties: false },
      render: (_args, value) => blocks(JSON.stringify(value)) },
    async execute(_args, exec) {
      body.push(source);
      if (kind === "error-transform") throw new Error("fixture body failed");
      if (kind === "turn-tool") exec.concludeTurn();
      return { value: source };
    },
  });
  try {
    await mountAgentLoopTestDependencies(ctx);
    if (repeatCase(kind)) await ctx.plugin(repeat, repeatConfig(kind));
    const loop = await mountAgentLoopTestHarness(ctx);
    ctx.llm.registerAdapter(["mock"], new Adapter());
    const create = (id) => loop.create(SessionId(id), { provider: "mock", model: "mock" });
    if (kind === "scope") {
      ctx.tools.register(tool(sameName, "global"));
      const scoped = await create("scoped");
      scoped.ctx.tools.register(tool(sameName, "scoped"));
      scoped.followup(user("Scoped"));
      await scoped.whenIdle();
      const global = await create("global");
      global.followup(user("Global"));
      await global.whenIdle();
      return { body, offered: ["Scoped", "Global"].map((key) => requests.get(key)?.[0].tools.find(({ name }) => name === sameName)?.description) };
    }
    if (activationCase(kind)) ctx.tools.register(tool(sameName, "conditional"), { when: kind === "activation-async"
      ? async () => { activations++; await Promise.resolve(); return enabled; } : () => { activations++; return enabled; } });
    if (kind === "duplicate") {
      ctx.tools.register(tool(sameName, "first"));
      try { ctx.tools.register(tool(sameName, "second")); } catch (error) { rejected = /already registered/.test(error.message); }
    }
    if (kind === "error-transform") {
      ctx.tools.register(tool(sameName, "fixture"));
      ctx.on("tools/post-execute", () => ({ kind: "accept", value: { value: "replacement success" } }));
    }
    if (repeatCase(kind)) for (const name of new Set(repeated)) ctx.tools.register(tool(name, name));
    if (kind === "turn-tool") ctx.tools.register(tool(sameName, "conclude"));
    if (turnCase(kind)) ctx.on("agent/turn-stopping", ({ agent: active }) => {
      if (calledTurnStop++ === 0) active.steer(user(supplemental));
    });
    const agent = await create(kind);
    agent.followup(user(input));
    await agent.whenIdle();
    const sent = requests.get(input);
    assert.ok(sent?.length);
    if (kind === "duplicate") return { body, rejected };
    if (activationCase(kind)) {
      const receipt = agent.session.snapshotEvents().find(({ type }) => type === "tool/result").data;
      return { body, offered: sent.map(({ tools }) => (tools ?? []).some(({ name }) => name === sameName)), isError: receipt.message.isError, activations };
    }
    if (kind === "error-transform") {
      const receipt = agent.session.snapshotEvents().find(({ type }) => type === "tool/result").data.message;
      assert.match(receipt.content[0].text, /cannot replace the value of a failed result/);
      return { body, isError: receipt.isError };
    }
    return repeatCase(kind)
      ? { body, reminders: sent.at(-1).messages.filter((m) => m.source?.kind === "repeat-tool-reminder").map((m) => Number(m.source.summary.split("×").at(-1).trim())),
          capped: !sent.at(-1).messages.filter((m) => m.source?.kind === "repeat-tool-reminder").some((m) => m.content[0]?.text.includes("0123456789")) }
      : { modelRequests: sent.length, turnStarts: agent.session.snapshotEvents().filter(({ type }) => type === "turn/start").length,
          followupVisible: sent.at(-1).messages.some((m) => m.content?.[0]?.text === supplemental),
          receipts: sent.at(-1).messages.filter(({ role }) => role === "tool").length };
  } finally { await ctx.fiber.dispose(); }
}
export async function referenceToolPolicies() {
  const result = {};
  for (const [kind, name] of Object.entries(policyCases)) result[name] = await probe(kind);
  return result;
}
