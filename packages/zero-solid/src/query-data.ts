import { createStore, reconcile } from "solid-js";

function rowKey(row: unknown, primaryKey: readonly string[]): string | undefined {
  if (!row || typeof row !== "object") return undefined;
  if (primaryKey.length === 1) {
    const field = primaryKey[0] as string;
    if (!(field in row)) return undefined;
    const value = (row as Record<string, unknown>)[field];
    return typeof value === "string" || typeof value === "number"
      ? String(value)
      : JSON.stringify(value);
  }
  const record = row as Record<string, unknown>;
  let compound = "";
  for (let i = 0; i < primaryKey.length; i++) {
    const field = primaryKey[i] as string;
    if (!(field in record)) return undefined;
    const value = record[field];
    if (typeof value === "string" && !value.includes("\0")) {
      compound += (i > 0 ? "\0" : "") + value;
    } else if (typeof value === "number" || typeof value === "boolean") {
      compound += (i > 0 ? "\0" : "") + String(value);
    } else {
      return JSON.stringify(primaryKey.map((key) => record[key]));
    }
  }
  return compound;
}

export function createQueryData<T>() {
  const [state, setState] = createStore<{ data: T | undefined }>({ data: undefined });
  let lastPublished: T | undefined;
  let hasPublished = false;
  return {
    data: () => state.data,
    clear: () => {
      hasPublished = false;
      lastPublished = undefined;
      setState((draft) => {
        draft.data = undefined;
      });
    },
    publish(value: T, primaryKey: readonly string[]) {
      if (hasPublished && Object.is(value, lastPublished)) return;
      hasPublished = true;
      lastPublished = value;
      setState(reconcile({ data: value }, (row) => rowKey(row, primaryKey)));
    },
  };
}
