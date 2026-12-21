import { existsSync } from "node:fs";
import { resolve } from "node:path";

// The production image uses dist. Owned source-run proofs select one immutable
// build so another developer or test build cannot replace their client/handler.
export function kabiroBuildDirectory(directory = process.env["KABIRO_BUILD_DIRECTORY"]) {
  if (directory) return resolve(directory);
  const local = resolve(import.meta.dirname, "../../../dist");
  return existsSync(local) ? local : resolve("apps/kabiro/dist");
}
