export const payload = "GO";
export const wake = "WAKE";
export const marker = "RESULT_CONTEXT";
export const cases = {
  gates: [{ id: "a", name: "alpha", args: { value: 1 } }, { id: "b", name: "alpha", args: { value: 2 } }],
  contract: [{ id: "bad-input", name: "alpha", args: { value: "text" } }, { id: "bad-output", name: "alpha", args: { value: 2 } },
    { id: "lossy-output", name: "alpha", args: { value: 3 } }, { id: "valid", name: "alpha", args: { value: 4 } }],
  cancelled: [{ id: "first", name: "alpha", args: { value: 1 } }, { id: "second", name: "alpha", args: { value: 2 } },
    { id: "skipped", name: "alpha", args: { value: 3 } }],
};

export const parallel = (kind, args) => kind === "gates" || kind === "cancelled" && args.value !== 3;
export const returnedValue = (id, args) => ({ value: id === "bad-output" ? "not a number" : id === "lossy-output" ? Infinity : args.value });

export const stageCases = {
  gates: "Parallel tool bodies wait for ordered asynchronous pre-checks",
  contract: "Extension tools enforce argument and return schemas",
  cancelled: "Stopping drains tools and defers accepted context to the next turn",
};
