export const input = "Go";
export const supplemental = "Check once more";
export const sameName = "check_scope";
export const repeated = ["same_check", "auxiliary_status", "same_check", "same_check"];
export const title = "Scenario audit";

export const policyCases = {
  scope: "Preset tool shadows a global tool without changing other sessions",
  duplicate: "Same-layer tool registration rejects a duplicate",
  turn: "Turn-stopping hook adds a step in the same turn",
  "turn-tool": "Turn-stopping hook runs after a tool concludes the step",
  repeat: "Excluded tools leave the repeat chain intact",
  "repeat-custom": "Repeat reminder uses custom thresholds, filters and preview length",
  "error-transform": "Post hook cannot turn a tool failure into success",
  activation: "An admitted tool uses its frozen activation condition",
  "activation-async": "An async activation condition resolves once per step",
};
export const repeatConfig = (kind) => kind === "repeat-custom"
  ? { thresholds: [3, 2], include: ["same_*", "auxiliary_*"], exclude: ["auxiliary_*"], argumentsPreviewChars: 4 }
  : { thresholds: [3, 5, 8], exclude: ["auxiliary_*"] };
export const repeatCase = (kind) => kind === "repeat" || kind === "repeat-custom";
export const activationCase = (kind) => kind === "activation" || kind === "activation-async";
export const turnCase = (kind) => kind === "turn" || kind === "turn-tool";
export function callAt(kind, index) {
  if (repeatCase(kind)) return repeated[index];
  if (index === 0 && (activationCase(kind) || ["scope", "duplicate", "error-transform", "turn-tool"].includes(kind))) return sameName;
}
export const argumentsFor = (kind, name) => kind === "repeat-custom" && name === "same_check"
  ? '{"value":"0123456789"}' : "{}";
