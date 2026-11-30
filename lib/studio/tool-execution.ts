import { ZodError } from "zod";
import { watchExecution } from "./run-execution";
import { AppError, safeError } from "./security";
import type { Store } from "./store";
import type { PreparedToolCall, ToolOutcome, ToolRegistry, ToolResultOutcome } from "./tool-registry";
import type { Run } from "./types";
import { toolAborted, toolNotStarted, toolOutcomeUnknown } from "./tool-history";

function toolFailure(error: unknown) {
  if (error instanceof ZodError) {
    const fields = [...new Set(error.issues.map(({ path }) => path.join(".")).filter(Boolean))].slice(0, 8);
    return { result: { error: fields.length ? "请检查工具参数 " + fields.join("、") : "请检查工具参数格式", code: "INVALID_ARGS" } };
  }
  return { result: { error: safeError(error), code: error instanceof AppError ? error.code : "TOOL_ERROR" } };
}

export async function executeToolGroup(store: Store, run: Run, registry: ToolRegistry, calls: PreparedToolCall[],
  ensureCurrent: () => Promise<void>, parallel: boolean, step: { requestId?: string; index: number }) {
  const execution = watchExecution(store, run);
  type DispatchResult = { outcome: ToolOutcome; post: boolean; stage: boolean; started?: boolean };
  type Admission = DispatchResult | { dispatch: () => Promise<DispatchResult> };
  const cancelled = () => execution.cancelled();
  const aborted = (result: DispatchResult, outcome: ToolResultOutcome) => {
    if (!outcome.result.error && ![toolAborted, toolNotStarted, toolOutcomeUnknown].some(({ code }) => outcome.result.code === code))
      return { result: result.started ? toolAborted : toolNotStarted,
        ...(outcome.additionalContexts?.length ? { additionalContexts: outcome.additionalContexts } : {}) };
    return outcome;
  };
  const complete = async (call: PreparedToolCall, dispatched: DispatchResult): Promise<ToolOutcome> => {
    if (!dispatched.stage || !("result" in dispatched.outcome)) return dispatched.outcome;
    const raw = dispatched.outcome;
    if (dispatched.started && (parallel || raw.concludesTurn || raw.additionalContexts?.length) && !cancelled())
      await store.commitReadReceipt(run, call.call.id, raw.result, raw);
    let outcome: ToolOutcome = cancelled() ? aborted(dispatched, raw) : raw;
    if (dispatched.post) {
      try { outcome = await registry.projectToolResult(call, outcome, execution.signal, cancelled()); }
      catch (error) {
        if (!cancelled()) execution.check();
        outcome = toolFailure(error);
      }
    }
    if (!("result" in outcome)) throw new Error("结算钩子不能把已返回的工具结果改为等待");
    await store.stageToolOutcome(run, call.call.id, outcome, aborted(dispatched, outcome));
    return outcome;
  };
  const admit = async (prepared: PreparedToolCall, index: number): Promise<Admission> => {
    const { call } = prepared;
    await ensureCurrent();
    execution.check();
    const settled = await store.settledToolOutput(run.id, call.id);
    if (settled) return { outcome: settled, post: false, stage: false };
    const cached = await store.toolReceipt(run.id, call.id);
    await store.beginStep(run, call, step.requestId, step.index + index);
    const recoverableInteraction = ["ask_user_question", "exit_plan_mode"].includes(call.function.name);
    if (cached || store.toolStepDispatched(run.id, call.id) && !recoverableInteraction)
      return { outcome: cached && cached.result.status !== "pending" ? cached : { result: toolOutcomeUnknown },
        post: Boolean(cached && cached.result.status !== "pending"), stage: true, started: true };
    let started = false;
    const failed = (error: unknown): DispatchResult => {
      const stopped = error instanceof AppError && ["RUN_STOPPED", "AGENT_STEER"].includes(error.code);
      const cancellation = error === execution.signal.reason || error instanceof Error && error.name === "AbortError";
      if (cancelled() && (stopped || cancellation))
        return { outcome: { result: started ? toolAborted : toolNotStarted }, post: true, stage: true, started };
      if (stopped) throw error;
      if (execution.signal.aborted && cancellation) throw execution.signal.reason;
      const outcome = toolFailure(error);
      return { outcome, post: started || ["UNKNOWN_TOOL", "TOOL_DENIED", "TOOL_CANCELLED", "INVALID_ARGS"].includes(outcome.result.code),
        stage: true, started };
    };
    try {
      // Finish each asynchronous authorization before admitting the next call.
      const authorization = await registry.authorize(prepared, execution.signal);
      if (!("dispatch" in authorization)) return { outcome: authorization, post: false, stage: false };
      return { dispatch: async () => {
        try {
          const outcome = await authorization.dispatch(async () => {
            execution.check();
            await store.dispatchStep(run, call.id);
          }, () => { started = true; });
          return { outcome, post: "result" in outcome, stage: true, started };
        } catch (error) { return failed(error); }
      } };
    } catch (error) {
      return failed(error);
    }
  };
  try {
    if (!parallel || !registry.isParallel(calls[0])) {
      const admission = await admit(calls[0], 0);
      const outcome = await complete(calls[0], "dispatch" in admission ? await admission.dispatch() : admission);
      execution.check();
      return [outcome];
    }
    const outcomes: ToolOutcome[] = [];
    const inFlight = new Map<number, Promise<number>>(), buffered = new Map<number, DispatchResult>();
    let next = 0, committed = 0, failure: { error: unknown } | undefined;
    const commitReady = async () => {
      while (buffered.has(committed)) {
        const index = committed++, result = buffered.get(index)!;
        buffered.delete(index);
        try {
          outcomes[index] = await complete(calls[index], result);
          if (!("result" in outcomes[index])) throw new Error("并发工具不能进入等待");
        } catch (error) { failure ??= { error }; }
      }
    };
    const fillPool = async () => {
      while (!failure && !execution.signal.aborted && next < calls.length && inFlight.size < store.maxParallelTools) {
        const prepared = calls[next], index = next;
        if (index && !registry.isParallel(prepared)) break;
        try {
          const admission = await admit(prepared, index);
          if (failure) break;
          if ("dispatch" in admission) {
            inFlight.set(index, admission.dispatch().then((result) => {
              buffered.set(index, result);
              return index;
            }, (error: unknown) => {
              failure ??= { error };
              return index;
            }));
          } else buffered.set(index, admission);
          next++;
          await commitReady();
        } catch (error) { failure ??= { error }; }
      }
    };
    await fillPool();
    // Leave a completed prefix durable even while a later read is still running.
    while (inFlight.size) {
      inFlight.delete(await Promise.race(inFlight.values()));
      await commitReady();
      await fillPool();
    }
    if (failure) throw failure.error;
    execution.check();
    return outcomes;
  } finally { execution.close(); }
}
