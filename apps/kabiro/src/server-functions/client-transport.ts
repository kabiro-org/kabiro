import { configureServerFunctionsClient } from "@solidjs/web/server-functions/client";
import { sharedReadFetch } from "./shared-reads";

// Registered reads that overlap in flight share one request (see shared-reads.ts).
export function configureKabiroFunctionClient() {
  configureServerFunctionsClient({
    fetch: sharedReadFetch,
  });
}
