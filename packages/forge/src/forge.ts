import { createForgejoDiagnostics } from "./diagnostics";
import { createForgeBranches, createForgeFiles } from "./forge-files";
import {
  createForgeTransport,
  type ForgeClientOptions,
  ForgeConflictError,
  ForgeHttpError,
  type ForgeTransport,
  isTransientForgeError,
  VERIFICATION_WORKFLOW_PATH,
} from "./forge-http";
import { createForgePullRequests } from "./forge-pulls";
import { createForgeActions, createForgeHooks, createForgeSetup } from "./forge-setup";
import { createForgejoPushMirrors } from "./mirrors";

export { ForgeConflictError, ForgeHttpError, isTransientForgeError, VERIFICATION_WORKFLOW_PATH };

export function createForgejoClient(
  options: ForgeClientOptions & { readonly transport?: ForgeTransport },
) {
  const transport = options.transport ?? createForgeTransport(options);
  const branches = createForgeBranches(transport);
  return {
    pushMirrors: createForgejoPushMirrors(transport),
    ...createForgeSetup(transport),
    ...createForgeHooks(transport),
    ...branches,
    ...createForgePullRequests(transport, branches),
    ...createForgeFiles(transport),
    ...createForgejoDiagnostics(transport, options.token),
    ...createForgeActions(transport),
  };
}
