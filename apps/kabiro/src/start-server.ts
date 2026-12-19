import { configureServerFunctionsServer } from "@solidjs/web/server-functions/server";
import { createStartHandler, defaultStreamHandler } from "@tanstack/solid-start/server";
import { createServerEntry } from "@tanstack/solid-start/server-entry";

// Environment commands have a 2 MiB input limit, plus the native argument envelope.
configureServerFunctionsServer({ bodySizeLimit: 2_097_152 + 8192 });

export {
  compiledFunctionID,
  kabiroFunctions,
  functionIDs,
  publicFunctionIDs,
} from "./platform/server-functions/entry";
export default createServerEntry({ fetch: createStartHandler(defaultStreamHandler) });
