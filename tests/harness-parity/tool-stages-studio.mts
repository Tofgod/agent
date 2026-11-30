import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Store } from "../../lib/studio/store";
import { SQLiteDatabase } from "../../server/storage";
import { advanceRun } from "../../lib/studio/engine";
import { tool } from "../../lib/studio/file-tools";
import { DEFAULT_SETTINGS } from "../../lib/studio/types";
import { PresetPlugins } from "../../lib/studio/preset-plugins";
import { payload, wake, marker, cases, stageCases, parallel, returnedValue } from "./tool-stage-cases.mjs";

const settings = { ...DEFAULT_SETTINGS, textApiKey: "fixture" };
const reply = (content) => ({ role: "assistant", content });
const receiptCode = (content) => {
  const { code } = JSON.parse(content);
  return code === "TOOL_ABORTED" ? "ABORTED" : code === "TOOL_NOT_STARTED" ? "ABORTED_BEFORE_DISPATCH" : code ?? "success";
};

async function probe(kind) {
  const directory = kind === "cancelled" ? await mkdtemp(join(tmpdir(), "doman-tool-stop-")) : undefined;
  const filename = directory ? join(directory, "studio.sqlite") : ":memory:";
  const open = () => { const db = new SQLiteDatabase(filename); db.initialize("drizzle"); return db; };
  let db = open();
  const gate = Promise.withResolvers(), gateEntered = Promise.withResolvers();
  const bStarted = Promise.withResolvers(), both = Promise.withResolvers();
  const executed = [], messages = [];
  const plugin = { id: "audit", name: "Audit", setup(scope) {
    scope.registerTool({
      schema: tool("alpha", "Fixture", { value: { type: "number" } }, ["value"]), label: "Fixture",
      outputSchema: { type: "object", properties: { value: { type: "number" } }, required: ["value"], additionalProperties: false },
      mode: (args) => parallel(kind, args),
      async execute(_context, id, args) {
        executed.push(id);
        if (id === "b") bStarted.resolve();
        if (executed.length === 2) both.resolve();
        if (kind === "cancelled") await gate.promise;
        return { result: returnedValue(id, args) };
      },
    });
    if (kind === "gates") scope.registerExecutionHooks({ async preTool({ call }) {
      if (call.id !== "a") return;
      gateEntered.resolve();
      await gate.promise;
    } });
    if (kind === "cancelled") scope.registerExecutionHooks({ postTool({ call, outcome }) {
      return { ...outcome, additionalContexts: [{ role: "user", source: { kind: "tool-context" }, content: marker + call.id }] };
    } });
  } };
  const plugins = new PresetPlugins(db, {}, [plugin]);
  let store = new Store(db, { tools: [], maxParallelTools: 2, presetPlugins: plugins });
  const project = await store.createProject("local", {});
  const send = async (text) => {
    const requestId = crypto.randomUUID();
    await store.acceptChatAtStep(project.id, { requestId, text, attachmentIds: [] });
    return db.prepare("SELECT run_id FROM messages WHERE request_id=?").bind(requestId).rows()[0].run_id;
  };
  const model = async (_system, current) => {
    messages.push(current);
    if (messages.length > 1) return reply("complete");
    return { ...reply(null), tool_calls: cases[kind].map(({ id, name, args }) => ({
      id, type: "function", function: { name, arguments: JSON.stringify(args) },
    })) };
  };
  const finish = async (id) => {
    for (let attempt = 0; attempt < 12; attempt++) {
      const run = await advanceRun(store, project, id, settings, undefined, model);
      if (["done", "cancelled", "failed"].includes(run.status)) return run;
    }
    assert.fail("Run did not settle");
  };
  try {
    await plugins.start("local", ["audit"]);
    const id = await send(payload);
    assert.equal((await advanceRun(store, project, id, settings, undefined, model)).status, "queued");
    const settling = finish(id);
    if (kind === "gates") {
      await Promise.race([gateEntered.promise, settling.then(() => assert.fail("Tool A never started its pre-check"))]);
      const before = await Promise.race([bStarted.promise.then(() => true), wait(120, false)]);
      gate.resolve();
      assert.equal((await settling).status, "done");
      return { bodyBStartedBeforeAllowingA: before, bodyOrder: executed };
    }
    if (kind === "cancelled") {
      await Promise.race([both.promise, settling.then(() => assert.fail("The two bodies never overlapped"))]);
      await store.controlTree(await store.run(id, project.id), "cancel");
      const next = await send(wake);
      assert.equal((await advanceRun(store, project, next, settings, undefined, model)).status, "queued");
      assert.equal(messages.length, 1);
      gate.resolve();
      assert.equal((await settling).status, "cancelled");
      assert.deepEqual(executed, ["first", "second"]);
      await plugins.close();
      db.close();
      db = open();
      store = new Store(db);
      assert.equal((await finish(next)).status, "done");
      const followup = messages.at(-1);
      const row = db.prepare("SELECT call_id,result FROM execution_steps WHERE run_id=? ORDER BY seq").bind(id).rows();
      const receipts = row.map(({ call_id, result }) => [call_id, receiptCode(result)]);
      assert.deepEqual(followup.filter(({ role }) => role === "tool")
        .map(({ tool_call_id, content }) => [tool_call_id, receiptCode(content)]), receipts);
      const deferredToNext = followup.filter(({ content }) => content?.startsWith(marker)).map(({ content }) => content);
      assert.ok(followup.findIndex(({ content }) => content === wake) > followup.findIndex(({ content }) => content === marker + "second"));
      assert.equal((await finish(await send("check no duplicate"))).status, "done");
      assert.deepEqual(messages.at(-1).filter(({ content }) => content?.startsWith(marker)).map(({ content }) => content), deferredToNext);
      return { receipts, deferredToNext };
    }
    assert.equal((await settling).status, "done");
    return { executed, receipts: messages.at(-1).filter(({ role }) => role === "tool")
      .map(({ tool_call_id, content }) => [tool_call_id, receiptCode(content)]) };
  } finally {
    gate.resolve();
    await plugins.close();
    db.close();
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

export async function studioToolStages() {
  const outcomes = {};
  for (const [kind, name] of Object.entries(stageCases)) outcomes[name] = await probe(kind);
  return outcomes;
}
