import { withTryAdvisoryLock } from "#db/client";
import { CommandError } from "../command-error";
import type { RuntimeHub } from "../runtime/api";
import { createPrivateObjects, type PrivateObjects } from "../storage/objects";
import { type SourceStartupConfiguration, sourceStartupConfiguration } from "./source-startup";
import { createSourceHostManager } from "./substrate-source-host";
import { handleSourceRestoreEndpoint } from "./substrate-source-restore";
import {
  classifySourceLease,
  isFrozenLease,
  isLiveServiceLease,
  readSourceLease,
  readSourceWriter,
  type SourceDatabase,
  type SourceSQL,
  type SubstrateSourceLeaseRow,
  sourceCheckpointObjects,
  withSourceLock,
} from "./substrate-source-state";
import {
  cancelFrozenServiceImport,
  confirmSourceCheckpoint,
  freezeSourceLease,
  hasUngrantedStop,
  requireSourceRecipient,
  transferSourceOwner,
} from "./substrate-source-transfer";

export { type SubstrateSourceLeaseRow as SubstrateSourceLease, sourceCheckpointObjects };

export type SubstrateSourceHandoff = Pick<
  ReturnType<typeof createSubstrateSources>,
  "attach" | "freezeActor" | "makeIndependent" | "resume" | "requireIndependent"
> &
  Partial<Pick<ReturnType<typeof createSubstrateSources>, "startupConfiguration">>;

const READ_OPERATIONS = new Set(["stat", "list", "read", "search", "events"]);
const WRITE_OPERATIONS = new Set(["write", "mkdir", "rename", "delete"]);

// Source ownership has its own short lock. Native Resume waits for bootstrap,
// which must be able to import Source without waiting on that Runtime lock.
export function createSubstrateSources(
  database: SourceDatabase,
  hub: RuntimeHub,
  objects: PrivateObjects = createPrivateObjects(),
) {
  let revoke = (_workspaceID: string) => {};
  const hosts = createSourceHostManager(database, hub, objects);
  const lease = (workspaceID: string, sql: SourceSQL = database.client) =>
    readSourceLease(workspaceID, sql);

  return {
    lease,
    startupConfiguration(
      workspaceID: string,
      actorTemplatePath: string,
      sql: SourceSQL,
    ): Promise<SourceStartupConfiguration | undefined> {
      return withSourceLock(database, workspaceID, sql, async (sql) => {
        let row = await lease(workspaceID, sql);
        if (!row) return;
        const state = classifySourceLease(row);
        if (!isLiveServiceLease(state))
          throw new CommandError(
            "unavailable",
            "Independent Source is not ready for Workspace Start",
          );
        await hosts.ensureService(state, sql);
        row = await lease(workspaceID, sql);
        if (!row)
          throw new CommandError("unavailable", "Source owner changed before Workspace Start");
        const role = await readSourceWriter(row, sql);
        return sourceStartupConfiguration(
          sql,
          row,
          (operation, body) =>
            this.forward(
              workspaceID,
              null,
              operation,
              new Request("http://source.internal/", {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "X-Kabiro-Writer-Epoch": String(role.epoch),
                },
                body: JSON.stringify(body),
                signal: AbortSignal.timeout(15_000),
              }),
              sql,
            ),
          actorTemplatePath,
        );
      });
    },
    onTransfer(callback: (workspaceID: string) => void) {
      revoke = callback;
    },
    async available(workspaceID: string) {
      const locked = await withTryAdvisoryLock(database, `source:${workspaceID}`, async (sql) => {
        const row = await lease(workspaceID, sql);
        if (row) {
          const state = classifySourceLease(row);
          if (state.owner === "service") {
            await hosts.ensureService(state, sql);
            return true;
          }
        }
        return false;
      });
      return locked.acquired ? locked.value : false;
    },
    attach(workspaceID: string, actorUID: string, sql: SourceSQL) {
      return withSourceLock(database, workspaceID, sql, async (sql) => {
        const row = await lease(workspaceID, sql);
        if (!row) throw new CommandError("unavailable", "Independent Source was not admitted");
        const state = classifySourceLease(row);
        if (state.owner === "actor" && state.actorUID === actorUID) return;
        await requireSourceRecipient(state, actorUID, sql);
      });
    },
    freezeActor(workspaceID: string, attemptID: string, sql: SourceSQL) {
      return withSourceLock(database, workspaceID, sql, async (sql) => {
        const row = await lease(workspaceID, sql);
        const current = row ? classifySourceLease(row) : null;
        if (current?.owner === "service") return;
        if (
          current &&
          (current.phase === "actor-live" || current.phase === "actor-freezing") &&
          !hub.sourceConnected(attemptID)
        )
          throw new CommandError(
            "unavailable",
            "Confirmed independent Source is unavailable; the original Parent was retained.",
          );
        const frozen = await freezeSourceLease(workspaceID, "actor", sql);
        if (frozen.phase === "actor-frozen") return;
        await hub.childOperation(attemptID, {
          operationId: frozen.checkpointID,
          action: "source-drain",
        });
        await hub.parentOperation(attemptID, {
          operationId: frozen.checkpointID,
          action: "source-drain",
          data: frozen.checkpointID,
        });
        await confirmSourceCheckpoint(frozen, attemptID, hosts, objects, sql);
      });
    },
    makeIndependent(workspaceID: string, sql: SourceSQL) {
      return withSourceLock(database, workspaceID, sql, async (sql) => {
        const row = await lease(workspaceID, sql);
        if (!row) throw new Error("Source owner is missing");
        const state = classifySourceLease(row);
        if (state.owner === "actor") await transferSourceOwner(state, "service", revoke, sql);
        else if (state.phase === "service-freezing" || state.phase === "service-frozen")
          await cancelFrozenServiceImport(workspaceID, state, hosts, revoke, sql);
        const refreshed = await lease(workspaceID, sql);
        if (!refreshed)
          throw new CommandError("unavailable", "Transferred Source owner is missing");
        const current = classifySourceLease(refreshed);
        if (current.owner !== "service")
          throw new CommandError("unavailable", "Independent Source owner is unconfirmed");
        await hosts.ensureService(current, sql);
      });
    },
    requireIndependent(workspaceID: string, actorUID: string, sql: SourceSQL) {
      return withSourceLock(database, workspaceID, sql, async (sql) => {
        const row = await lease(workspaceID, sql);
        const state = row ? classifySourceLease(row) : null;
        if (
          !state ||
          !isLiveServiceLease(state) ||
          (!(await hasUngrantedStop(workspaceID, actorUID, sql)) &&
            (state.actorUID !== actorUID || !state.checkpoint))
        )
          throw new CommandError(
            "unavailable",
            "Workspace Stop requires confirmed independent Source; the original Actor was retained",
          );
        await hosts.ensureService(state, sql);
      });
    },
    resume(workspaceID: string, attemptID: string, sql: SourceSQL) {
      return withSourceLock(database, workspaceID, sql, async (sql) => {
        const current = await lease(workspaceID, sql);
        if (!current) throw new Error("Source owner is missing");
        const state = classifySourceLease(current);
        if (state.phase === "actor-live") return;
        if (state.phase === "actor-freezing" || state.phase === "actor-frozen")
          throw new CommandError("unavailable", "Finish the recorded Source pause before resuming");
        if (state.phase === "seed-pending") await hosts.ensureService(state, sql);
        await confirmSourceCheckpoint(
          await freezeSourceLease(workspaceID, "service", sql),
          attemptID,
          hosts,
          objects,
          sql,
        );
      });
    },
    async forward(
      workspaceID: string,
      attemptID: string | null,
      operation: string,
      request: Request,
      sql: SourceSQL,
    ) {
      const row = await readSourceLease(workspaceID, sql);
      const state = row ? classifySourceLease(row) : null;
      if (
        !state ||
        state.phase === "actor-freezing" ||
        state.phase === "actor-frozen" ||
        ((state.phase === "service-freezing" || state.phase === "service-frozen") &&
          !READ_OPERATIONS.has(operation)) ||
        (state.phase === "actor-live" && (!attemptID || !hub.sourceConnected(attemptID)))
      )
        throw new CommandError(
          "unavailable",
          "Current Source writer is frozen or unavailable; keep the editor buffer",
        );
      if (WRITE_OPERATIONS.has(operation)) {
        const role = await readSourceWriter(state, sql);
        if (!role.writable || request.headers.get("X-Kabiro-Writer-Epoch") !== String(role.epoch))
          throw new CommandError("conflict", "Source writer changed; keep the editor buffer");
        const fence = await hosts.request(
          workspaceID,
          attemptID,
          state,
          "fence",
          new Request("http://source.internal/", {
            method: "POST",
            body: JSON.stringify({ writerEpoch: role.epoch, writable: true }),
            signal: request.signal,
          }),
          sql,
        );
        if (!fence.ok || (await fence.json()).confirmed !== true)
          throw new CommandError("unavailable", "Source writing fence is unconfirmed");
      }
      return hosts.request(workspaceID, attemptID, state, operation, request, sql);
    },
    async fence(
      workspaceID: string,
      attemptID: string,
      epoch: string,
      writable: boolean,
      sql: SourceSQL,
      requireLiveRole = false,
    ) {
      const row = await readSourceLease(workspaceID, sql);
      if (!row) {
        if (requireLiveRole)
          throw new CommandError("unavailable", "Current Source role is unavailable");
        return;
      }
      const state = classifySourceLease(row);
      if (
        requireLiveRole &&
        (state.phase !== "actor-live" || !hub.ready(attemptID) || !hub.sourceConnected(attemptID))
      )
        throw new CommandError("unavailable", "Current Source role cannot be confirmed");
      if (!state.writable) {
        if (!writable && isFrozenLease(state)) return;
        throw new CommandError(
          "unavailable",
          "Source owner is frozen; writing fence is unconfirmed",
        );
      }
      const response = await hosts.request(
        workspaceID,
        attemptID,
        state,
        "fence",
        new Request("http://source.internal/", {
          method: "POST",
          body: JSON.stringify({ writerEpoch: Number(epoch), writable }),
          signal: AbortSignal.timeout(10_000),
        }),
        sql,
      );
      if (!response.ok || (await response.json()).confirmed !== true)
        throw new CommandError(
          "unavailable",
          "Source writing fence is unconfirmed. Existing buffers are preserved.",
        );
    },
    restoreEndpoint(request: Request, attemptID: string) {
      return handleSourceRestoreEndpoint(
        { database, hosts, objects, revoke: (id) => revoke(id) },
        request,
        attemptID,
      );
    },
    close: () => hosts.close(),
  };
}
