import { isDeepStrictEqual } from "node:util";
import type { AgentTool } from "./file-tools";
import { AppError } from "./security";
import { parseToolArguments, toolAborted, toolNotStarted, toolOutcomeUnknown } from "./tool-history";
import { assertObjectJsonSchema, validateJsonSchemaValue, type ObjectJsonSchema } from "./harness/json-schema";
import { snapshotJsonValue } from "./harness/json-values";
import type { BlobStore } from "./storage";
import type { Store } from "./store";
import type { SessionPreset } from "./session-presets";
import type { TextModelResolver } from "./providers";
import { executionScope, type ExecutionHooks } from "./execution-hooks";
import type { SkillDiscovery } from "./skills";
import type { AgentDefinition, AgentImage, AgentMessage, AgentToolCall, Project, ProviderSettings, Run } from "./types";

export interface ToolContext {
  store: Store;
  run: Run;
  project: Project;
  settings: ProviderSettings;
  bucket?: BlobStore;
  tasks: Run[];
  roles?: readonly AgentDefinition[];
  preset?: SessionPreset | null;
  externalTools?: readonly ToolRegistration[];
  scopedTools?: readonly ToolRegistration[];
  skillDiscovery?: SkillDiscovery;
  ensureCurrent: () => Promise<void>;
  liveSettings?: () => Promise<ProviderSettings>;
  resolveModel?: TextModelResolver;
  executionHooks?: readonly ExecutionHooks[];
}

export interface ToolContinuation { concludesTurn?: boolean; additionalContexts?: AgentMessage[] }
export type ToolResultOutcome = { result: Record<string, unknown>; images?: AgentImage[]; outputRef?: string; artifactIds?: string[]; observedTasks?: Run[] } & ToolContinuation;
export type ToolOutcome = ToolResultOutcome | { waitFor: string[]; waitForTasksUntil?: number }
  | { waitForInputUntil: number } | { waitForInteraction: string };
export interface ToolRegistration {
  name?: string;
  schema: AgentTool | ((context: ToolContext) => AgentTool | undefined);
  /** Ordinary visibility, sampled when assembling a model step. */
  available?: (context: ToolContext) => boolean;
  when?: (context: ToolContext & { signal: AbortSignal }) => boolean | Promise<boolean>;
  /** Live authorization or connection validity, checked again at dispatch. */
  canDispatch?: (context: ToolContext) => boolean;
  label: string;
  mode?: "parallel" | ((args: unknown, context: ToolContext) => boolean);
  timeoutMs?: number;
  approval?: (args: unknown, context: ToolContext) => string | undefined;
  matchAdmitted?: boolean;
  binding?: string;
  outputSchema?: ObjectJsonSchema;
  execute: (context: ToolContext & { signal: AbortSignal }, callId: string, args: unknown) => Promise<ToolOutcome>;
}
export interface PreparedToolCall { call: AgentToolCall; args: unknown; valid: boolean }
export interface ToolStepConditions { available: Map<ToolRegistration, boolean>; activated: Map<ToolRegistration, boolean> }

function failedReceipt(outcome: ToolOutcome) {
  return "result" in outcome && (Boolean(outcome.result.error) ||
    [toolAborted, toolNotStarted, toolOutcomeUnknown].some(({ code }) => outcome.result.code === code));
}

export function toolSettingsSnapshot(settings: ProviderSettings) {
  const { textBaseUrl, textThinking, textReasoningEffort, webSearchEnabled, imageModel, videoModel, arkBaseUrl, minimaxBaseUrl } = settings;
  return { textBaseUrl, textThinking, textReasoningEffort, webSearchEnabled, imageModel, videoModel, arkBaseUrl, minimaxBaseUrl };
}

export function applyToolSettings(current: ProviderSettings, saved: Partial<ReturnType<typeof toolSettingsSnapshot>>) {
  const settings = { ...current, ...toolSettingsSnapshot({ ...current, ...saved }) };
  settings.webSearchEnabled &&= current.webSearchEnabled;
  for (const [base, key] of [["textBaseUrl", "textApiKey"], ["arkBaseUrl", "arkApiKey"], ["minimaxBaseUrl", "minimaxApiKey"]] as const) {
    if (settings[base] !== current[base] && new URL(settings[base]).origin !== new URL(current[base]).origin) settings[key] = "";
  }
  return settings;
}

const runtimeBindings = new WeakMap<object, string>();

export function runtimeToolBinding(owner: object) {
  let binding = runtimeBindings.get(owner);
  if (!binding) { binding = crypto.randomUUID(); runtimeBindings.set(owner, binding); }
  return binding;
}

export class ToolRegistry {
  private readonly entries = new Map<string, { registration: ToolRegistration; schema: AgentTool; binding: string;
    inputContract?: ObjectJsonSchema; outputContract?: ObjectJsonSchema }>();
  constructor(private readonly context: ToolContext, registrations: readonly ToolRegistration[], admitted?: readonly string[], schemas?: readonly AgentTool[],
    bindings?: Readonly<Record<string, string>>, builtIn: ReadonlySet<ToolRegistration> = new Set(),
    private readonly currentRegistration?: (registration: ToolRegistration) => boolean,
    checked = new Set(registrations), private readonly conditions?: ToolStepConditions) {
    const admittedNames = admitted ? new Set(admitted) : undefined;
    const saved = schemas ? new Map(schemas.map((schema) => [schema.function.name, schema])) : undefined;
    for (const registration of registrations) {
      if (!saved && !admittedNames && registration.available) {
        const available = conditions?.available.get(registration) ?? registration.available(context);
        conditions?.available.set(registration, available);
        if (!available) continue;
      }
      const stableName = registration.name ?? (typeof registration.schema !== "function" ? registration.schema.function.name : undefined);
      const schema = saved && stableName ? saved.get(stableName) :
        typeof registration.schema === "function" ? registration.schema(context) : registration.schema;
      if (!schema) continue;
      if (saved && registration.matchAdmitted && typeof registration.schema !== "function" &&
          !isDeepStrictEqual(schema.function.parameters, registration.schema.function.parameters)) continue;
      const name = schema.function.name;
      if (saved ? !saved.has(name) : admittedNames && !admittedNames.has(name)) continue;
      if (this.entries.has(name)) throw new Error("重复注册工具 " + name);
      const binding = registration.binding ?? (builtIn.has(registration) ? "builtin:" + name : runtimeToolBinding(registration));
      if (bindings && (!Object.hasOwn(bindings, name) || bindings[name] !== binding)) continue;
      const admittedSchema = saved?.get(name) ?? schema;
      const inputContract = checked.has(registration) ? structuredClone(admittedSchema.function.parameters) : undefined;
      const outputContract = registration.outputSchema === undefined ? undefined : structuredClone(registration.outputSchema);
      if (inputContract !== undefined) assertObjectJsonSchema(inputContract);
      if (outputContract !== undefined) assertObjectJsonSchema(outputContract);
      this.entries.set(name, { registration, schema: admittedSchema, binding, inputContract, outputContract });
    }
  }
  async resolveActivation(signal: AbortSignal) {
    for (const [name, { registration }] of this.entries) {
      if (!registration.when) continue;
      signal.throwIfAborted();
      let enabled: boolean;
      try {
        enabled = this.conditions?.activated.get(registration) ?? await registration.when({ ...this.context, signal });
      } catch {
        signal.throwIfAborted();
        throw new AppError("工具启用检查失败：" + name, 500, "TOOL_ACTIVATION_FAILED");
      }
      signal.throwIfAborted();
      this.conditions?.activated.set(registration, enabled);
      if (!enabled) this.entries.delete(name);
    }
  }
  schemas() {
    return [...this.entries.keys()].sort().map((name) => this.entries.get(name)!.schema);
  }
  bindings() {
    return Object.fromEntries([...this.entries].map(([name, { binding }]) => [name, binding]));
  }
  get(name: string) { return this.entries.get(name)?.registration; }
  prepare(call: AgentToolCall): PreparedToolCall {
    const args = parseToolArguments(call.function.arguments);
    return { call, args: args ?? call.function.arguments, valid: args !== undefined };
  }
  isParallel(prepared: PreparedToolCall) {
    if (!prepared.valid) return false;
    const entry = this.get(prepared.call.function.name);
    if (!entry || entry.approval) return false;
    const mode = entry.mode;
    try { return mode === "parallel" || (typeof mode === "function" && mode(prepared.args, this.context) === true); }
    catch { return false; }
  }
  private validateOutcome(name: string, outcome: ToolOutcome, internalResult = false): ToolOutcome {
    const registered = this.entries.get(name);
    if (!registered || !(registered.inputContract || registered.outputContract) || !("result" in outcome)) return outcome;
    const result = snapshotJsonValue(outcome.result);
    if (!result || typeof result !== "object" || Array.isArray(result))
      throw new AppError("工具返回值必须是可无损保存的 JSON 对象", 500, "INVALID_TOOL_OUTPUT");
    const isControlResult = internalResult && [toolAborted, toolNotStarted, toolOutcomeUnknown].some(({ code }) => result.code === code);
    const issues = registered.outputContract && !result.error && !isControlResult
      ? validateJsonSchemaValue(registered.outputContract, result) : [];
    if (issues.length) throw new AppError(issues.slice(0, 8).join("，"), 500, "INVALID_TOOL_OUTPUT");
    return { ...outcome, result };
  }
  async projectToolResult(prepared: PreparedToolCall, result: ToolOutcome, signal: AbortSignal, settlingCancellation = false) {
    for (const hook of this.context.executionHooks ?? []) {
      if (!hook.postTool) continue;
      if (!settlingCancellation) signal.throwIfAborted();
      const projected = await hook.postTool({ ...executionScope(this.context.run), call: structuredClone(prepared.call),
        outcome: structuredClone(result), signal });
      if (!projected) continue;
      if (failedReceipt(result) && !failedReceipt(projected))
        throw new AppError("工具后置钩子不能将失败回执改为成功", 500, "INVALID_TOOL_OUTCOME");
      result = projected;
    }
    return this.validateOutcome(prepared.call.function.name, result, true);
  }
  async authorize({ call, args, valid }: PreparedToolCall, signal: AbortSignal) {
    const { name } = call.function;
    const registered = this.entries.get(name);
    const entry = registered?.registration;
    const dispatchContext = async () => {
      const live = entry?.canDispatch && this.context.liveSettings ? await this.context.liveSettings() : undefined;
      const { settings } = this.context;
      return live ? { ...this.context, settings: { ...settings,
        webSearchEnabled: settings.webSearchEnabled && live.webSearchEnabled,
        textApiKey: new URL(settings.textBaseUrl).origin === new URL(live.textBaseUrl).origin ? live.textApiKey : "" } } : this.context;
    };
    let context = await dispatchContext();
    const unavailable = () => new AppError("当前会话没有此工具：" + name, 400, "UNKNOWN_TOOL");
    if (!registered || !entry || entry.canDispatch?.(context) === false || this.currentRegistration?.(entry) === false) throw unavailable();
    if (!valid) throw new AppError("工具参数必须是完整的 JSON 对象", 400, "INVALID_ARGS");
    signal.throwIfAborted();
    for (const hook of this.context.executionHooks ?? []) {
      if (!hook.preTool) continue;
      const decision = await hook.preTool({ ...executionScope(context.run), call: structuredClone(call), args: structuredClone(args), signal });
      signal.throwIfAborted();
      if (decision) throw new AppError(decision.reason, 403, decision.kind === "deny" ? "TOOL_DENIED" : "TOOL_CANCELLED");
    }
    const verifyRegistration = () => {
      if (entry.canDispatch?.(context) === false || this.currentRegistration?.(entry) === false) throw unavailable();
    };
    verifyRegistration();
    const approvalReason = entry.approval?.(args, context);
    if (entry.approval && (approvalReason || context.store.workflow.findInteraction(context.run.id, call.id)?.kind === "approval")) {
      const decision = await context.store.workflow.requireApproval(context.run, call.id, name, approvalReason ?? name);
      if ("waitForInteraction" in decision) return decision;
      if (decision.outcome !== "allowed-once")
        throw new AppError("用户未授权本次工具调用", 403, decision.outcome === "cancelled" ? "APPROVAL_CANCELLED" : "APPROVAL_REJECTED");
    }
    const { inputContract } = registered;
    return { dispatch: async (record?: () => Promise<void>, started?: () => void): Promise<ToolOutcome> => {
      context = await dispatchContext();
      signal.throwIfAborted();
      verifyRegistration();
      await record?.();
      signal.throwIfAborted();
      verifyRegistration();
      const invoke = async (toolSignal: AbortSignal) => {
        started?.();
        if (inputContract) {
          const issues = validateJsonSchemaValue(inputContract, args, "args");
          if (issues.length) throw new AppError(issues.slice(0, 8).join("，"), 400, "INVALID_ARGS");
        }
        return this.validateOutcome(name, await entry.execute({ ...context, signal: toolSignal }, call.id, args));
      };
      if (entry.timeoutMs === undefined) return invoke(signal);
      const deadline = new AbortController();
      const timeout = new AppError("工具执行超过 " + entry.timeoutMs + " 毫秒", 504, "TOOL_TIMEOUT");
      const toolSignal = AbortSignal.any([signal, deadline.signal]);
      const timer = setTimeout(() => deadline.abort(timeout), entry.timeoutMs);
      try {
        const result = await invoke(toolSignal);
        if (toolSignal.reason === timeout) throw timeout;
        return result;
      } catch (error) {
        throw toolSignal.reason === timeout ? timeout : error;
      } finally { clearTimeout(timer); }
    } };
  }
  async execute(call: PreparedToolCall, signal: AbortSignal) {
    const authorized = await this.authorize(call, signal);
    return "dispatch" in authorized ? authorized.dispatch() : authorized;
  }
}
