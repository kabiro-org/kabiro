import * as agents from "./agents";
import * as coding from "./coding";
import * as integrations from "./integrations";
import * as planning from "./planning";
import * as platform from "./platform";

const authoredFunctions = { ...agents, ...coding, ...integrations, ...planning, ...platform };
export const kabiroFunctions = Object.fromEntries(
  Object.entries(authoredFunctions).filter(([, value]) => typeof value === "function"),
) as typeof authoredFunctions;
export const functionIDs: ReadonlySet<string> = new Set(
  Object.values(kabiroFunctions).map(compiledFunctionID),
);
export function compiledFunctionID(fn: unknown): string {
  const id = (fn as { serverFnMeta?: { id?: unknown } }).serverFnMeta?.id;
  if (typeof id !== "string" || !id) throw new Error("Compiled Start function identity is missing");
  return id;
}
