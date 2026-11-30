import assert from "node:assert/strict";
import { Context } from "@deepseek-ai/cordis";
import { LlmAdapter, ToolCallId, createUserMessage, resolveRetryPolicy } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from "@deepseek-ai/dsh-agent-loop-testkit";
import * as Ask from "@deepseek-ai/dsh-tool-ask-user";
import Questions from "@deepseek-ai/dsh-user-questions";
import { initial, later, prefix, complete, after, questionId, questions, good, unoffered, variants,
  retryPrompt, failure, outputProgress, logCases, outputTrace } from "./execution-boundary-cases.mjs";
import * as Retry from "@deepseek-ai/dsh-llm-retry";
import { LocalJobRegistry } from "@deepseek-ai/dsh-jobs-local";
import * as ToolJobs from "@deepseek-ai/dsh-tool-jobs";
import { executeToolFixture } from "@deepseek-ai/dsh-tool-testkit";
const options = { provider: "mock", model: "mock" };
const textBlock = (text) => ({ type: "text", text });
const user = (text) => createUserMessage({ source: { kind: "user" }, content: [textBlock(text)] });

async function runQuestion(kind) {
  const ctx = new Context(), requests = [];
  const streamStarted = Promise.withResolvers(), settleStep = Promise.withResolvers();
  const streaming = kind === "late-while-streaming";
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model }; }
    async *stream(request) {
      const index = requests.push(request.messages) - 1;
      if (index === 0) {
        yield { type: "block-start", index: 0, blockType: "tool-call" };
        yield { type: "block-end", index: 0, block: { type: "tool-call", id: ToolCallId(questionId), name: "ask_user_question", arguments: JSON.stringify({ questions }) } };
        yield { type: "finish", reason: { kind: "tool-calls" } };
        return;
      }
      yield { type: "block-start", index: 0, blockType: "text" };
      if (streaming && index === 2) {
        yield { type: "text-delta", index: 0, text: prefix };
        streamStarted.resolve();
        await settleStep.promise;
      }
      const text = index === 1 ? "Initial request addressed" : streaming && index === 2 ? complete : after;
      yield { type: "block-end", index: 0, block: textBlock(text) };
      yield { type: "finish", reason: { kind: "stop" } };
    }
  }
  try {
    await mountAgentLoopTestDependencies(ctx);
    await ctx.plugin(Questions);
    await ctx.plugin(Ask, kind === "blocking-headless" ? { mode: "legacy" } : { mode: "timed", timeout: 1 });
    const loop = await mountAgentLoopTestHarness(ctx);
    ctx.llm.registerAdapter(["mock"], new Adapter());
    const agent = await loop.create(SessionId(kind), { provider: "mock", model: "mock" });
    agent.followup(user(initial));
    await agent.whenIdle();
    const events = () => agent.session.snapshotEvents();
    const receipt = events().find(({ type }) => type === "tool/result")?.data;
    if (kind === "blocking-headless") return { modelRequests: requests.length, receiptError: receipt.error?.code, turnEnds: events().filter(({ type }) => type === "turn/end").length };
    assert.equal(JSON.parse(receipt.message.content[0].text).pending, true);
    if (streaming) {
      agent.followup(user(later));
      await Promise.race([streamStarted.promise, agent.whenIdle().then(() => assert.fail("stream missing"))]);
    }
    let rejectedWrongId = false;
    if (!streaming) {
      try { ctx.userQuestions.answer(agent, ToolCallId(questionId), { answers: [{ ...unoffered[0], id: "missing" }] }); }
      catch (error) { rejectedWrongId = error.code === "BAD_ANSWER"; }
    }
    let result;
    try { result = ctx.userQuestions.answer(agent, ToolCallId(questionId), { answers: streaming ? good : unoffered }); }
    catch (error) { result = error.code; }
    settleStep.resolve();
    await agent.whenIdle();
    const replyAt = requests.findIndex((messages) => messages.some(({ source }) => source?.kind === "user-question-reply"));
    if (!streaming) {
      const reply = requests[replyAt]?.find(({ source }) => source?.kind === "user-question-reply");
      return { accepted: result, rejectedWrongId, delivered: reply ? JSON.parse(reply.content[0].text).answers : null,
        modelRequests: requests.length, deliveries: requests.at(-1).filter(({ source }) => source?.kind === "user-question-reply").length };
    }
    const firstTurnLog = events().filter(({ type, data }) => type === "assistant/message" && data.turn === 2);
    return { modelRequests: requests.length, answerRequest: replyAt + 1,
      firstStepInterrupted: firstTurnLog[0]?.data.interrupted === true,
      fullDraftReachedHistory: requests.at(-1).some(({ role, content }) => role === "assistant" && content.some(({ text }) => text === complete)),
      fullDraftRecorded: firstTurnLog[0]?.data.message.content.some(({ text }) => text === complete) };
  } finally { settleStep.resolve(); await ctx.fiber.dispose(); }
}
async function retry() {
  const ctx = new Context();
  let modelCalls = 0, hookCalls = 0;
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model }; }
    providerRetryPolicy() { return resolveRetryPolicy(undefined, "fixture"); }
    async *stream() {
      if (++modelCalls === 1) {
        yield { type: "finish", reason: { kind: "error", failure: { code: "SERVER", message: failure } } };
      } else {
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "block-end", index: 0, block: textBlock("Recovered") };
        yield { type: "finish", reason: { kind: "stop" } };
      }
    }
  }
  try {
    await mountAgentLoopTestDependencies(ctx);
    const loop = await mountAgentLoopTestHarness(ctx);
    await ctx.plugin(Retry);
    ctx.on("agent/request-error", () => { hookCalls++; return Promise.resolve(undefined); }, { prepend: true });
    ctx.llm.registerAdapter(["mock"], new Adapter());
    const agent = await loop.create(SessionId("retry"), options);
    agent.followup(user(retryPrompt));
    await agent.whenIdle();
    return { modelCalls, hookCalls, failed: agent.session.snapshotEvents().findLast(({ type }) => type === "turn/end")?.data.reason.kind === "error" };
  } finally { await ctx.fiber.dispose(); }
}
async function runOutput(chunks) {
  const ctx = new Context(), done = Promise.withResolvers();
  try {
    await mountAgentLoopTestDependencies(ctx);
    await ctx.plugin(LocalJobRegistry);
    await ctx.plugin(ToolJobs, { completionDelivery: "quiet" });
    const loop = await mountAgentLoopTestHarness(ctx);
    const owner = await loop.create(SessionId("job-overflow"), options);
    let handle;
    const id = ctx.jobs.start({ kind: "test", label: "log", owner: owner.id, run(job) {
      handle = job;
      return { cancel() { done.resolve({ status: "killed" }); }, done: done.promise };
    } });
    for (const line of chunks) {
      handle.updateProgress(outputProgress);
      handle.append(line, { channel: "stdout" });
    }
    const result = await executeToolFixture(ctx, { agent: owner, signal: AbortSignal.timeout(3000), callId: ToolCallId("read"),
      name: "job_output", arguments: { job_id: id } });
    assert.equal(result.isError, false);
    const text = result.value.text;
    return outputTrace(text, text.includes("output was dropped"));
  } finally { done.resolve({ status: "completed" }); await ctx.fiber.dispose(); }
}

export async function referenceExecutionBoundaries() {
  const result = {};
  for (const variant of variants) result[variant] = await runQuestion(variant);
  result["retry-rejected-by-extension"] = await retry();
  result["background-output-utf8-boundary"] = {};
  for (const { name, chunks } of logCases) result["background-output-utf8-boundary"][name] = await runOutput(chunks);
  return result;
}
