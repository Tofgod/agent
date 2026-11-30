import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import { Context } from "@deepseek-ai/cordis";
import { LlmAdapter, ToolCallId, createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { payload, wake, marker, cases, stageCases, parallel, returnedValue } from "./tool-stage-cases.mjs";

const blocks = (text) => [{ type: "text", text }];
const text = (message) => message?.content?.find((part) => part.type === "text")?.text;
const user = (content) => createUserMessage({ source: { kind: "user" }, content: blocks(content) });

async function probe(kind) {
  const ctx = new Context();
  const gate = Promise.withResolvers(), gateEntered = Promise.withResolvers();
  const bStarted = Promise.withResolvers(), both = Promise.withResolvers();
  const executed = [], messages = [];
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model }; }
    async *stream(options) {
      messages.push(options.messages);
      if (messages.length === 1) {
        for (const [index, { id, name, args }] of cases[kind].entries()) {
          yield { type: "block-start", index, blockType: "tool-call" };
          yield { type: "block-end", index, block: { type: "tool-call", id: ToolCallId(id), name, arguments: JSON.stringify(args) } };
        }
        yield { type: "finish", reason: { kind: "tool-calls" } };
        return;
      }
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "block-end", index: 0, block: { type: "text", text: "complete" } };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  }
  try {
    await mountAgentLoopTestDependencies(ctx);
    const loop = await mountAgentLoopTestHarness(ctx);
    ctx.llm.registerAdapter(["mock"], new Adapter());
    ctx.tools.register(defineTool({
      name: "alpha", description: "Fixture", parameters: { value: { type: "number", required: true } },
      output: { schema: { type: "object", properties: { value: { type: "number", required: true } }, additionalProperties: false },
        render: (_args, value) => blocks(JSON.stringify(value)) },
      isConcurrencySafe: (args) => parallel(kind, args),
      async execute(args, exec) {
        const id = String(exec.callId);
        executed.push(id);
        if (id === "b") bStarted.resolve();
        if (executed.length === 2) both.resolve();
        if (kind === "cancelled") await gate.promise;
        return returnedValue(id, args);
      },
    }));
    if (kind === "gates") ctx.on("tools/pre-execute", async (exec, next) => {
      if (String(exec.callId) === "a") { gateEntered.resolve(); await gate.promise; }
      return next();
    });
    if (kind === "cancelled") ctx.on("tools/post-execute", async (exec, _result, next) => ({
      ...await next(), additionalContexts: [createUserMessage({
        source: { kind: "tool-context", form: "notice", summary: "Audit" }, content: blocks(marker + exec.callId),
      })],
    }));
    const agent = await loop.create(SessionId(kind), { provider: "mock", model: "mock" });
    const receipts = () => agent.session.snapshotEvents().filter(({ type }) => type === "tool/result")
      .map(({ data }) => [data.message.source.callId, data.error?.code ?? "success"]);
    agent.followup(user(payload));
    const settling = agent.whenIdle();
    if (kind === "gates") {
      await Promise.race([gateEntered.promise, settling.then(() => assert.fail("Tool A never started its pre-check"))]);
      const before = await Promise.race([bStarted.promise.then(() => true), wait(120, false)]);
      gate.resolve();
      await settling;
      return { bodyBStartedBeforeAllowingA: before, bodyOrder: executed };
    }
    if (kind === "cancelled") {
      await Promise.race([both.promise, settling.then(() => assert.fail("The two bodies never overlapped"))]);
      agent.cancel({ kind: "user" });
      agent.followup(user(wake));
      assert.equal(messages.length, 1);
      gate.resolve();
      await agent.whenIdle();
      assert.deepEqual(executed, ["first", "second"]);
      assert.equal(messages.length, 2);
      const deferredToNext = messages.at(-1).map(text).filter((value) => value?.startsWith(marker));
      assert.ok(messages.at(-1).findIndex((message) => text(message) === wake) >
        messages.at(-1).findIndex((message) => text(message) === marker + "second"));
      agent.followup(user("check no duplicate"));
      await agent.whenIdle();
      assert.deepEqual(messages.at(-1).map(text).filter((value) => value?.startsWith(marker)), deferredToNext);
      return { receipts: receipts(), deferredToNext };
    }
    await settling;
    assert.equal(messages.length, 2);
    return { executed, receipts: receipts() };
  } finally { gate.resolve(); await ctx.fiber.dispose(); }
}

export async function referenceToolStages() {
  const outcomes = {};
  for (const [kind, name] of Object.entries(stageCases)) outcomes[name] = await probe(kind);
  return outcomes;
}
