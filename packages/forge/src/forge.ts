import { createForgejoDiagnostics } from "./diagnostics";
import { createForgeBranches, createForgeFiles } from "./forge-files";
import {
  createForgeTransport,
  ForgeAmbiguousWriteError,
  type ForgeClientOptions,
  ForgeConflictError,
} from "./forge-http";
import { createForgePullRequests } from "./forge-pulls";
import { createForgeActions, createForgeHooks, createForgeSetup, gitBlobSha1 } from "./forge-setup";
import { createForgejoPushMirrors } from "./mirrors";

export { ForgeAmbiguousWriteError, ForgeConflictError, gitBlobSha1 };

export function createForgejoClient(options: ForgeClientOptions) {
  const transport = createForgeTransport(options);
  const branches = createForgeBranches(transport);
  const files = createForgeFiles(transport);
  const pulls = createForgePullRequests(transport, branches, files);
  const setup = createForgeSetup(transport, branches, files);
  const hooks = createForgeHooks(transport);
  const actions = createForgeActions(transport);

  return {
    pushMirrors: createForgejoPushMirrors(transport.send),
    ...setup,
    ...hooks,
    ...branches,
    ...pulls,
    ...files,
    ...createForgejoDiagnostics(transport.response, options.token),
    ...actions,
  };
}
