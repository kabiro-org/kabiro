import type { DatabaseTransaction } from "#db/client";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import type { CodingRuntimeShutdown, PendingWriterHandoff } from "../agent/api";
import type { SubstrateSourceHandoff } from "../workspace/api";
import type { RuntimeHub } from "./hub";
import {
  createSubstrateExecContext,
  type Database,
  type SubstrateConfiguration,
  type SubstrateIsolatedConfiguration,
  type SubstrateVerificationConfiguration,
} from "./substrate-exec-actor";
import {
  authorizeConnectorRequest,
  getExecution,
  recoverExecution,
  resumeExecution,
  startExecution,
  stopExecution,
  stoppedWorkRetainedIn,
  supportsInitialSourceRole,
  suspendExecution,
} from "./substrate-exec-workspace";

export {
  requireDurableROOTFS,
  requireSubstrateActor,
  type SubstrateConfiguration,
  type SubstrateIsolatedConfiguration,
  type SubstrateVerificationConfiguration,
  substrateActorSelector,
  substrateTemplateSHA256,
} from "./substrate-exec-actor";

// One concrete facade. Substrate owns transitions; Kabiro retains only its
// existing Attempt intent, an immutable native binding, and observed outcomes.
// Construction performs no database writes or external calls.
export function createSubstrateExecution(
  database: Database,
  hub: RuntimeHub,
  secret: string,
  input:
    | SubstrateConfiguration
    | SubstrateVerificationConfiguration
    | SubstrateIsolatedConfiguration,
  shutdownCoding: CodingRuntimeShutdown,
  rpc?: SubstrateCall,
  sources?: SubstrateSourceHandoff,
) {
  const ctx = createSubstrateExecContext(
    database,
    hub,
    secret,
    input,
    shutdownCoding,
    rpc,
    sources,
  );
  return {
    stoppedWorkRetainedIn: (sql: DatabaseTransaction, stopID: string) =>
      stoppedWorkRetainedIn(ctx, sql, stopID),
    supportsInitialSourceRole: (sql: DatabaseTransaction) => supportsInitialSourceRole(ctx, sql),
    recover: () => recoverExecution(ctx),
    start: (userID: string) => startExecution(ctx, userID),
    get: () => getExecution(ctx),
    resume: (userID: string, sourceOnly = false) => resumeExecution(ctx, userID, sourceOnly),
    suspend: () => suspendExecution(ctx),
    stop: (handoff?: PendingWriterHandoff) => stopExecution(ctx, handoff),
    authorizeConnector: (request: Request) => authorizeConnectorRequest(ctx, request),
  };
}
