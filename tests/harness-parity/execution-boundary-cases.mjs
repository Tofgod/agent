export const initial = "Ask about the next work item";
export const later = "Continue drafting independently";
export const prefix = "visible prefix";
export const complete = "visible prefix, complete";
export const after = "Received the choice";
export const questionId = "fixture-question";
export const questions = [{ id: "choice", question: "Which version?", options: [{ label: "Alpha" }, { label: "Beta" }] }];
export const good = [{ id: "choice", selected: ["Alpha"] }];
export const unoffered = [{ id: "choice", selected: ["Invented option"] }];
export const variants = ["blocking-headless", "late-unoffered-choice", "late-while-streaming"];

export const retryPrompt = "Review a draft";
export const failure = "fixture transient failure";
export const outputProgress = "provider progress";
const logChunk = (index) => "part-" + String(index).padStart(3, "0") + ":" + "界".repeat(338) + "\n";
export const logCases = [
  { name: "exact", chunks: Array.from({ length: 256 }, (_, index) => logChunk(index)) },
  { name: "overflow", chunks: Array.from({ length: 257 }, (_, index) => logChunk(index)) },
  { name: "oversized-chunk", chunks: ["xx", "界".repeat(87383) + "!\n"] },
];
export function outputTrace(text, dropped) {
  const markers = [...text.matchAll(/part-(\d{3}):/g)].map((match) => Number(match[1]));
  return { oldest: markers[0], newest: markers.at(-1), retained: markers.length,
    bytes: Buffer.byteLength(text.replace(/^\[some output was dropped[^\n]*\]$/m, ""), "utf8"), dropped };
}
