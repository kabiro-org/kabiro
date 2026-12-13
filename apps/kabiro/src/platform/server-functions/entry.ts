import * as agents from "./agents";
import * as coding from "./coding";
import * as integrations from "./integrations";
import * as planning from "./planning";
import * as platform from "./platform";

// Introspection for deployment identity checks and owned integration fixtures.
// Start alone resolves and executes functions.
const authoredFunctions = {
  ...agents,
  ...coding,
  ...integrations,
  ...planning,
  ...platform,
};
// The Solid compiler also adds module-URL metadata to namespace exports.
// Only authored callable exports have a compiled function identity.
export const kabiroFunctions = Object.fromEntries(
  Object.entries(authoredFunctions).filter(([, value]) => typeof value === "function"),
) as typeof authoredFunctions;
export const publicFunctionIDs: ReadonlySet<string> = new Set([
  compiledFunctionID(platform.getBootstrap),
]);
export const functionIDs: ReadonlySet<string> = new Set(
  Object.values(kabiroFunctions).map(compiledFunctionID),
);
export function compiledFunctionID(fn: unknown): string {
  const id = (fn as { serverFnMeta?: { id?: unknown } }).serverFnMeta?.id;
  if (typeof id !== "string" || !id) throw new Error("Compiled Start function identity is missing");
  return id;
}
