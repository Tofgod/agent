import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { SQLiteDatabase } from "../../server/storage";
import { Store } from "../../lib/studio/store";
import { advanceRun } from "../../lib/studio/engine";
import { DEFAULT_SETTINGS } from "../../lib/studio/types";
import { initial, later, prefix, complete, after, questionId, questions, good, unoffered, variants,
  retryPrompt, failure, outputProgress, logCases, outputTrace } from "./execution-boundary-cases.mjs";
import { PresetPlugins } from "../../lib/studio/preset-plugins";
import { AppError } from "../../lib/studio/security";
import { consumeJobOutput } from "../../lib/studio/background-jobs";
const reply = (text) => ({ role: "assistant", content: text });
const database = () => { const db = new SQLiteDatabase(":memory:"); db.initialize("drizzle"); return db; };
async function submit(store, project, text) {
  const requestId = crypto.randomUUID();
  await store.acceptChatAtStep(project.id, { requestId, text, attachmentIds: [] });
  return store.db.prepare("SELECT run_id FROM messages WHERE request_id=?").bind(requestId).rows()[0].run_id;
}
const settings = { ...DEFAULT_SETTINGS, textApiKey: "fixture" };
async function runQuestion(kind) {
  const db = new SQLiteDatabase(":memory:"); db.initialize("drizzle");
  const store = new Store(db, { questionTimeout: kind === "blocking-headless" ? undefined : 1 });
  const project = await store.createProject("local", {}), scope = { projectId: project.id };
  const requests = [], streamStarted = Promise.withResolvers(), settleStep = Promise.withResolvers();
  const streaming = kind === "late-while-streaming";
  const model = async (_sys, messages, _tools, options) => {
    const index = requests.push(messages) - 1;
    if (index === 0) return { role: "assistant", content: null,
      tool_calls: [{ id: questionId, type: "function", function: { name: "ask_user_question", arguments: JSON.stringify({ questions }) } }] };
    if (streaming && index === 2) {
      await options.onText(prefix);
      streamStarted.resolve();
      await settleStep.promise;
    }
    return { role: "assistant", content: index === 1 ? "Initial request addressed" : streaming && index === 2 ? complete : after };
  };
  const send = async (text) => {
    const requestId = crypto.randomUUID();
    await store.acceptChatAtStep(project.id, { requestId, text, attachmentIds: [] });
    return db.prepare("SELECT run_id FROM messages WHERE request_id=?").bind(requestId).rows()[0].run_id;
  };
  const advance = (id) => advanceRun(store, project, id, settings, undefined, model);
  const drive = async () => {
    for (let i = 0; i < 18; i++) {
      const runs = await store.dueRuns();
      if (!runs.length) return;
      for (const run of runs) await advance(run.id);
    }
    assert.fail("not idle");
  };
  const view = () => store.workflow.view(scope);
  try {
    const owner = await send(initial);
    await drive();
    if (kind === "blocking-headless") {
      assert.equal((await store.run(owner, project.id)).status, "done");
      assert.deepEqual(view().interactions, []);
      const receipt = requests.at(-1).findLast(({ role }) => role === "tool");
      return { modelRequests: requests.length, receiptError: JSON.parse(receipt.content).code,
        turnEnds: db.prepare("SELECT count(*) AS n FROM events WHERE type='turn/end'").rows()[0].n };
    }
    const [waiting] = view().interactions;
    assert.equal(waiting.state, "waiting");
    await delay(Math.max(0, waiting.deadline - Date.now() + 15));
    await drive();
    assert.equal(view().interactions[0].state, "pending");
    let active, settling;
    if (streaming) {
      active = await send(later);
      settling = advance(active);
      await Promise.race([streamStarted.promise, settling.then(() => assert.fail("stream missing"))]);
    }
    let rejectedWrongId = false;
    if (!streaming) {
      try { await store.workflow.decide(scope, waiting.id, { action: "answer", answers: [{ ...unoffered[0], id: "missing" }] }); }
      catch (error) { rejectedWrongId = error.code === "INTERACTION_ANSWER_INVALID"; }
    }
    let result = true;
    try { await store.workflow.decide(scope, waiting.id, { action: "answer", answers: streaming ? good : unoffered }); }
    catch (error) { result = error.code; }
    settleStep.resolve();
    await settling;
    await drive();
    const replyAt = requests.findIndex((messages) => messages.some(({ source }) => source?.kind === "answer_to_pending_question"));
    if (!streaming) {
      const reply = requests[replyAt]?.find(({ source }) => source?.kind === "answer_to_pending_question");
      return { accepted: result, rejectedWrongId, delivered: reply ? JSON.parse(reply.content).answers : null,
        modelRequests: requests.length, deliveries: requests.at(-1).filter(({ source }) => source?.kind === "answer_to_pending_question").length };
    }
    const first = db.prepare("SELECT status,error_code,response FROM model_calls WHERE run_id=? ORDER BY rowid LIMIT 1").bind(active).rows()[0];
    return { modelRequests: requests.length, answerRequest: replyAt + 1, firstStepInterrupted: first.status === "interrupted",
      fullDraftReachedHistory: requests.at(-1).some(({ role, content }) => role === "assistant" && content === complete),
      fullDraftRecorded: (JSON.parse(first.response ?? "null")?.content === complete) };
  } finally { settleStep.resolve(); db.close(); }
}
async function retry() {
  const db = database();
  let modelCalls = 0, hookCalls = 0;
  const plugins = new PresetPlugins(db, {}, [{ id: "retry-check", name: "Retry check", setup(scope) {
    scope.registerExecutionHooks({ requestError() { hookCalls++; return "fail"; } });
  } }]);
  try {
    await plugins.start("local", ["retry-check"]);
    const store = new Store(db, { presetPlugins: plugins }), project = await store.createProject("local", {});
    const id = await submit(store, project, retryPrompt);
    for (let i = 0; i < 8; i++) {
      const current = await advanceRun(store, project, id, settings, undefined, async () => {
        if (++modelCalls === 1) throw new AppError(failure, 503, "MODEL_UNAVAILABLE");
        return reply("Recovered");
      });
      if (current.status === "failed") {
        assert.equal(current.errorCode, "MODEL_REQUEST_REJECTED");
        return { modelCalls, hookCalls, failed: true };
      }
      if (current.status === "done") return { modelCalls, hookCalls, failed: false };
      await delay(Math.max(10, current.nextAttemptAt - Date.now() + 10));
    }
    assert.fail("did not settle");
  } finally { await plugins.close(); db.close(); }
}
async function runOutput(chunks) {
  const db = database(), store = new Store(db, { completionDelivery: "quiet" });
  try {
    const project = await store.createProject("local", {}), root = await submit(store, project, "Start");
    assert.equal(await store.claimRun(root, project.id), true);
    const owner = await store.run(root, project.id);
    const id = (await store.startChild(owner, "job-fake", "media", "log", { stage: "composing", background: true,
      payload: { instruction: "", sourceVersions: {}, operation: { name: "compose_video", path: "/07_成片/fixture.mp4" } } })).task_id;
    assert.equal(await store.claimRun(id, project.id), true);
    const job = await store.run(id, project.id);
    for (const line of chunks) {
      await store.appendBackgroundOutput(job, [{ line: outputProgress, channel: "log" }, line]);
    }
    const result = await consumeJobOutput(store, owner, "read", id), text = result.text;
    return outputTrace(text, result.dropped === true);
  } finally { db.close(); }
}

export async function studioExecutionBoundaries() {
  const result = {};
  for (const variant of variants) result[variant] = await runQuestion(variant);
  result["retry-rejected-by-extension"] = await retry();
  result["background-output-utf8-boundary"] = {};
  for (const { name, chunks } of logCases) result["background-output-utf8-boundary"][name] = await runOutput(chunks);
  return result;
}
