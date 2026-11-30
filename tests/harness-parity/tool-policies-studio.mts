import assert from "node:assert/strict";
import { SQLiteDatabase } from "../../server/storage";
import { Store } from "../../lib/studio/store";
import { PresetPlugins } from "../../lib/studio/preset-plugins";
import { advanceRun } from "../../lib/studio/engine";
import { tool } from "../../lib/studio/file-tools";
import { DEFAULT_SETTINGS } from "../../lib/studio/types";
import { input, supplemental, sameName, repeated, title, policyCases, repeatConfig, repeatCase, activationCase, turnCase, callAt, argumentsFor } from "./tool-policy-cases.mjs";
const settings = { ...DEFAULT_SETTINGS, textApiKey: "fixture" };
async function probe(kind) {
  const db = new SQLiteDatabase(":memory:");
  db.initialize("drizzle");
  const body = [], requests = new Map();
  const localTool = (name, source) => ({
    schema: tool(name, source, kind === "repeat-custom" ? { value: { type: "string" } } : {}, []), label: source,
    async execute() {
      body.push(source);
      if (kind === "error-transform") throw new Error("fixture body failed");
      return { result: { value: source }, ...(kind === "turn-tool" ? { concludesTurn: true } : {}) };
    },
  });
  let store, project, enabled = true, activations = 0, rejected = false, stopCalls = 0;
  const submit = (text) => ({ requestId: crypto.randomUUID(), attachmentIds: [], text });
  const plugins = new PresetPlugins(db, {}, [
    { id: "global", name: "Global", setup(scope) {
        if (kind === "scope") scope.registerTool(localTool(sameName, "global"));
        if (activationCase(kind)) scope.registerTool({ ...localTool(sameName, "conditional"), ...(kind === "activation-async"
            ? { when: async () => { activations++; await Promise.resolve(); return enabled; } }
            : { available: () => { activations++; return enabled; } }) });
        if (kind === "duplicate") {
          scope.registerTool(localTool(sameName, "first"));
          try { scope.registerTool(localTool(sameName, "second")); } catch (error) { rejected = error.code === "DUPLICATE_TOOL"; }
        }
        if (kind === "error-transform") {
          scope.registerTool(localTool(sameName, "fixture"));
          scope.registerExecutionHooks({ postTool() { return { result: { value: "replacement success" } }; } });
        }
        if (repeatCase(kind)) for (const name of new Set(repeated)) scope.registerTool(localTool(name, name));
        if (kind === "turn-tool") scope.registerTool(localTool(sameName, "conclude"));
        if (turnCase(kind)) scope.registerExecutionHooks({
          turnStopping({ append, signal }) {
            signal.throwIfAborted();
            if (stopCalls++ === 0) append(supplemental);
          },
        });
    } },
    { id: "scoped", name: "Scoped", setup(scope) { scope.registerTool(localTool(sameName, "scoped")); } },
  ]);
  try {
    await plugins.start("local", ["global"]);
    store = new Store(db, { presetPlugins: plugins, ...(repeatCase(kind) ? { repeatTool: repeatConfig(kind) } : {}) });
    project = await store.createProject("local", {});
    if (kind === "scope") {
      const preset = await store.presets.save("local", { name: "Scoped", instructions: "", plugins: ["scoped"] });
      await store.presets.select("local", project.id, "", preset.id);
    }
    const finish = async (text, session = "") => {
      const next = submit(text);
      await store.acceptChatAtStep(project.id, next, session);
      const id = db.prepare("SELECT run_id FROM messages WHERE request_id=?").bind(next.requestId).rows()[0].run_id;
      let run;
      for (let i = 0; i < 16; i++) {
        run = await advanceRun(store, project, id, settings, undefined, async (_system, messages, tools) => {
          const previous = requests.get(text) || [], count = previous.length;
          requests.set(text, [...previous, { messages, tools }]);
          const name = callAt(kind, count);
          if (activationCase(kind) && count === 0) enabled = false;
          return name ? { role: "assistant", content: null, tool_calls: [{ id: text + "-" + count, type: "function",
            function: { name, arguments: argumentsFor(kind, name) } }] } : { role: "assistant", content: "complete" };
        });
        if (["done", "failed", "cancelled"].includes(run.status) || run.error) return run;
      }
      assert.fail("Did not settle: " + run.status);
    };
    if (kind === "scope") {
      const scopedRun = await finish("Scoped");
      const other = await store.createSession(project.id, title);
      const globalRun = await finish("Global", other.id);
      assert.equal(scopedRun.status, "done");
      assert.equal(globalRun.status, "done");
      const offered = ["Scoped", "Global"].map((key) => requests.get(key)?.[0].tools.find(({ function: fn }) => fn.name === sameName)?.function.description);
      return { body, offered };
    }
    assert.equal((await finish(input)).status, "done");
    const sent = requests.get(input);
    if (kind === "duplicate") return { body, rejected };
    if (activationCase(kind)) {
      const receipt = JSON.parse(sent.at(-1).messages.find(({ role }) => role === "tool").content);
      return { body, offered: sent.map(({ tools }) => tools.some(({ function: fn }) => fn.name === sameName)),
        isError: Boolean(receipt.error), activations };
    }
    if (kind === "error-transform") {
      const receipt = JSON.parse(sent.at(-1).messages.find(({ role }) => role === "tool").content);
      assert.equal(receipt.code, "INVALID_TOOL_OUTCOME");
      return { body, isError: Boolean(receipt.error) };
    }
    return repeatCase(kind) ? { body, reminders: sent.at(-1).messages.filter((m) => m.source?.kind === "repeat-tool-reminder").map((m) => m.source.count),
          capped: !sent.at(-1).messages.filter((m) => m.source?.kind === "repeat-tool-reminder").some((m) => m.content.includes("0123456789")) }
      : { modelRequests: sent.length, turnStarts: db.prepare("SELECT count(*) AS n FROM events WHERE project_id=? AND type='turn/start'").bind(project.id).rows()[0].n,
          followupVisible: sent.at(-1).messages.some((m) => m.content === supplemental),
          receipts: sent.at(-1).messages.filter(({ role }) => role === "tool").length };
  } finally { await plugins.close(); db.close(); }
}
export async function studioToolPolicies() {
  const result = {};
  for (const [kind, name] of Object.entries(policyCases)) result[name] = await probe(kind);
  return result;
}
