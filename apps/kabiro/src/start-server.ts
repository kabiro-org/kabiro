import { configureServerErrors } from "@solidjs/web";
import { configureServerFunctionsServer } from "@solidjs/web/server-functions/server";
import { createStartHandler, defaultStreamHandler } from "@tanstack/solid-start/server";
import { createServerEntry } from "@tanstack/solid-start/server-entry";
import { toSafeServerError } from "./platform/server-functions/endpoint";

// Environment commands have a 2 MiB input limit, plus the native argument envelope.
configureServerFunctionsServer({ bodySizeLimit: 2_097_152 + 8192 });
configureServerErrors({
  onError(error, context) {
    if (context.kind !== "server-function") return;
    return toSafeServerError(error);
  },
});

export {
  compiledFunctionID,
  kabiroFunctions,
  functionIDs,
} from "./platform/server-functions/entry";
export default createServerEntry({ fetch: createStartHandler(defaultStreamHandler) });
