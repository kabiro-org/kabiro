import { and, eq, sql as expression, gt, isNull, notExists } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { developmentWorkspace, runtimeAttempt } from "#db/schema";
import { hashConnectorToken } from "#domain/runtime/identity";
import { CommandError } from "../command-error";
import {
  nativeInputStopIn,
  substrateRuntimePrincipalIn,
  substrateWorkspaceGrantIn,
} from "../runtime/source-api";
import type { PrivateObjects } from "../storage/objects";
import { boundedSourceBody } from "./source-body";
import { checkedBundle, objectKey, verifiedManifest } from "./substrate-source-checkpoints";
import type { SourceHostManager } from "./substrate-source-host";
import {
  classifySourceLease,
  readSourceLease,
  readSourceWriter,
  type SourceDatabase,
  withSourceLock,
} from "./substrate-source-state";
import {
  confirmSourceCheckpoint,
  freezeSourceLease,
  requireSourceRecipient,
  transferSourceOwner,
} from "./substrate-source-transfer";

const restoreCommitSchema = z.strictObject({
  checkpointID: z.uuid(),
  writerEpoch: z.number().int().positive(),
});

export type RestoreEndpointDeps = {
  database: SourceDatabase;
  hosts: SourceHostManager;
  objects: PrivateObjects;
  revoke: (workspaceID: string) => void;
};

type RestoreAttempt = {
  workspaceID: string;
  projectID: string;
  userID: string;
  token: string | null;
  actorUID: string | null;
  generation: number;
};

async function loadRestoreAttempt(
  sql: DatabaseTransaction,
  attemptID: string,
  lock: boolean,
): Promise<RestoreAttempt | null> {
  const db = drizzleTransaction(sql);
  const admitted = alias(runtimeAttempt, "restore_attempt");
  const newer = alias(runtimeAttempt, "newer");
  const select = db
    .select({
      workspaceID: developmentWorkspace.id,
      projectID: admitted.projectId,
      userID: admitted.createdBy,
      token: admitted.parentConnectorTokenHash,
      actorUID: admitted.actorUid,
      generation: admitted.generation,
    })
    .from(admitted)
    .innerJoin(
      developmentWorkspace,
      and(
        eq(developmentWorkspace.id, admitted.workspaceId),
        eq(developmentWorkspace.projectId, admitted.projectId),
        expression`${developmentWorkspace.changeId} IS NOT DISTINCT FROM ${admitted.changeId}`,
      ),
    )
    .where(
      and(
        eq(admitted.id, attemptID),
        eq(admitted.state, "starting"),
        isNull(admitted.stopIntendedAt),
        isNull(admitted.deleteIntendedAt),
        isNull(admitted.deletedAt),
        expression`${admitted.bindingIntent}->>'sourceRestoreProtocol'='2'`,
        notExists(
          db
            .select({ id: newer.id })
            .from(newer)
            .where(
              and(
                eq(newer.workspaceId, admitted.workspaceId),
                gt(newer.generation, admitted.generation),
              ),
            ),
        ),
      ),
    );
  const [attempt] = await (lock ? select.for("share", { of: admitted }) : select);
  return attempt ?? null;
}

function matchesRestoreAuth(
  attempt: RestoreAttempt | null,
  auth: string | undefined,
  actorHeader: string | null,
  generationHeader: string | null,
): attempt is RestoreAttempt & { actorUID: string } {
  return Boolean(
    attempt?.actorUID &&
      auth &&
      hashConnectorToken(auth) === attempt.token &&
      actorHeader === attempt.actorUID &&
      generationHeader === String(attempt.generation),
  );
}

export async function handleSourceRestoreEndpoint(
  deps: RestoreEndpointDeps,
  request: Request,
  attemptID: string,
): Promise<Response> {
  if (
    !["GET", "POST"].includes(request.method) ||
    request.headers.get("X-Kabiro-Source-Protocol") !== "2"
  )
    return new Response(null, { status: 403 });
  if (
    request.headers.has("X-Kabiro-Source-Continuation") ||
    request.headers.has("X-Kabiro-Source-Previous-Checkpoint")
  )
    return new Response(null, { status: 400 });
  const commit =
    request.method === "POST"
      ? restoreCommitSchema.safeParse(
          await boundedSourceBody(request)
            .then((body) => JSON.parse(new TextDecoder().decode(body)) as unknown)
            .catch(() => null),
        )
      : null;
  if (commit && !commit.success) return new Response(null, { status: 400 });

  const auth = request.headers.get("authorization")?.replace(/^Bearer /, "");
  const actorHeader = request.headers.get("X-Kabiro-Runtime-Actor-UID");
  const generationHeader = request.headers.get("X-Kabiro-Runtime-Generation");

  // Phase 1: Short read transaction committed before acquiring the Source lock.
  const initialAttempt = await deps.database.client.begin((sql) =>
    loadRestoreAttempt(sql, attemptID, false),
  );
  if (!matchesRestoreAuth(initialAttempt, auth, actorHeader, generationHeader))
    return new Response(null, { status: 403 });

  const receipt = commit?.success ? commit.data : null;

  // Phase 2: Serialize Source handoff on its dedicated coordination connection
  // outside any app-pool transaction so row locks are never held across I/O.
  return withSourceLock(
    deps.database,
    initialAttempt.workspaceID,
    deps.database.client,
    async (owner) => {
      const verified = await deps.database.client.begin(async (sql) => {
        const attempt = await loadRestoreAttempt(sql, attemptID, true);
        if (!matchesRestoreAuth(attempt, auth, actorHeader, generationHeader))
          return { response: new Response(null, { status: 403 }) };
        const inputStop = await nativeInputStopIn(sql, attemptID);
        if (inputStop && (!inputStop.resumed || inputStop.completed))
          return { response: new Response(null, { status: 409 }) };
        if (!inputStop) {
          const principal = await substrateRuntimePrincipalIn(sql, attemptID);
          await substrateWorkspaceGrantIn(deps.database, sql, attempt.workspaceID, principal);
        }
        const initialRow = await readSourceLease(attempt.workspaceID, sql);
        if (!initialRow) return { response: new Response(null, { status: 409 }) };
        const initialState = classifySourceLease(initialRow);
        if (
          initialState.phase === "actor-live" &&
          initialState.actorUID === attempt.actorUID &&
          !receipt &&
          !inputStop &&
          !new URL(request.url).search
        ) {
          // A native ROOTFS wake already contains this Actor's canonical
          // checkout. Authorize its retained private import identity, never
          // offer the obsolete initial seed for another materialization.
          const role = await readSourceWriter(initialState, sql);
          return {
            response: Response.json(
              {
                version: 2,
                retained: true,
                actorUID: attempt.actorUID,
                writerEpoch: initialState.writerEpoch,
                changeWriterEpoch: role.epoch,
                readOnly: !role.writable,
                checkpoint: null,
              },
              { headers: { "cache-control": "no-store" } },
            ),
          };
        }
        if (initialState.owner === "actor") {
          // A lost ACK can only confirm the same committed grant. GET never
          // replays a checkpoint over a tree this Actor may already have changed.
          if (
            !receipt ||
            initialState.phase !== "actor-live" ||
            initialState.actorUID !== attempt.actorUID ||
            initialState.writerEpoch !== receipt.writerEpoch ||
            initialState.checkpoint?.id !== receipt.checkpointID
          )
            return { response: new Response(null, { status: 409 }) };
          const role = await readSourceWriter(initialState, sql);
          return {
            response: Response.json(
              {
                version: 2,
                actorUID: attempt.actorUID,
                ...receipt,
                changeWriterEpoch: role.epoch,
                readOnly: Boolean(inputStop) || !role.writable,
              },
              { headers: { "cache-control": "no-store" } },
            ),
          };
        }
        await requireSourceRecipient(initialState, attempt.actorUID, sql);
        return {
          response: null,
          attempt,
          inputStop,
          state: initialState,
        };
      });
      if (verified.response) return verified.response;

      const { attempt, inputStop } = verified;
      let state = verified.state;
      if (!receipt && state.phase !== "service-frozen") {
        // A seed may not have been opened in the IDE before explicit Start.
        // Its publication confirmation commits separately from this request.
        await deps.hosts.ensureService(state, owner);
        const refreshed = await readSourceLease(attempt.workspaceID, owner);
        if (!refreshed) throw new CommandError("unavailable", "Independent Source owner changed");
        state = await confirmSourceCheckpoint(
          await freezeSourceLease(attempt.workspaceID, "service", owner),
          attemptID,
          deps.hosts,
          deps.objects,
          owner,
        );
      }
      if (state.phase !== "service-frozen") return new Response(null, { status: 409 });
      const plannedEpoch = state.writerEpoch + 1;
      if (
        inputStop &&
        (state.checkpoint.id !== inputStop.sourceCheckpointID ||
          plannedEpoch !== inputStop.sourceWriterEpoch)
      )
        return new Response(null, { status: 409 });
      if (state.checkpoint.actorUID === null) {
        if (
          inputStop ||
          !state.seedConfirmedAt ||
          !state.seed ||
          state.checkpoint.seedID !== state.seed.id ||
          state.seed.workspaceID !== attempt.workspaceID
        )
          return new Response(null, { status: 409 });
      } else if (state.checkpoint.actorUID !== attempt.actorUID) {
        const [predecessor] = await drizzleTransaction(owner)
          .select({ actorUID: runtimeAttempt.actorUid })
          .from(runtimeAttempt)
          .where(
            and(
              eq(runtimeAttempt.workspaceId, attempt.workspaceID),
              expression`${runtimeAttempt.generation}<${attempt.generation}`,
              eq(runtimeAttempt.state, "stopped"),
              expression`${runtimeAttempt.deletedAt} IS NOT NULL`,
              eq(runtimeAttempt.actorUid, state.checkpoint.actorUID),
            ),
          );
        if (!predecessor) return new Response(null, { status: 409 });
      }
      if (receipt) {
        if (receipt.checkpointID !== state.checkpoint.id || receipt.writerEpoch !== plannedEpoch)
          return new Response(null, { status: 409 });
        await verifiedManifest(deps.objects, state.checkpoint);
        await deps.hosts.stopHost(attempt.workspaceID);
        const frozenState = state;
        return deps.database.client.begin(async (sql) => {
          const current = await loadRestoreAttempt(sql, attemptID, true);
          if (!matchesRestoreAuth(current, auth, actorHeader, generationHeader))
            return new Response(null, { status: 403 });
          const currentInputStop = await nativeInputStopIn(sql, attemptID);
          if (currentInputStop && (!currentInputStop.resumed || currentInputStop.completed))
            return new Response(null, { status: 409 });
          if (
            currentInputStop &&
            (frozenState.checkpoint.id !== currentInputStop.sourceCheckpointID ||
              plannedEpoch !== currentInputStop.sourceWriterEpoch)
          )
            return new Response(null, { status: 409 });
          if (!currentInputStop) {
            const principal = await substrateRuntimePrincipalIn(sql, attemptID);
            await substrateWorkspaceGrantIn(deps.database, sql, current.workspaceID, principal);
          }
          await requireSourceRecipient(frozenState, current.actorUID, sql);
          const role = await readSourceWriter(
            { ...frozenState, writable: true, writerEpoch: plannedEpoch },
            sql,
          );
          await transferSourceOwner(frozenState, "actor", deps.revoke, sql, current.actorUID);
          // This durable writer grant precedes the ACK. Cold entry or
          // cold Work entry requires that exact confirmation.
          return Response.json(
            {
              version: 2,
              actorUID: current.actorUID,
              ...receipt,
              changeWriterEpoch: role.epoch,
              readOnly: Boolean(currentInputStop) || !role.writable,
            },
            { headers: { "cache-control": "no-store" } },
          );
        });
      }
      const url = new URL(request.url);
      const chunk = url.searchParams.get("chunk");
      if (chunk === null) {
        await verifiedManifest(deps.objects, state.checkpoint);
        const role = await readSourceWriter(
          { ...state, writable: true, writerEpoch: plannedEpoch },
          owner,
        );
        return Response.json(
          {
            version: 2,
            actorUID: attempt.actorUID,
            checkpointActorUID: state.checkpoint.actorUID,
            checkpointSeedID: state.checkpoint.seedID ?? null,
            writerEpoch: plannedEpoch,
            changeWriterEpoch: role.epoch,
            readOnly: Boolean(inputStop) || !role.writable,
            checkpoint: state.checkpoint,
            ...(inputStop ? { inputStop: inputStop.assignment } : {}),
          },
          { headers: { "cache-control": "no-store" } },
        );
      }
      if (
        !/^\d{1,4}$/.test(chunk) ||
        request.headers.get("X-Kabiro-Source-Writer-Epoch") !== String(plannedEpoch) ||
        url.searchParams.get("checkpoint") !== state.checkpoint.id ||
        Number(chunk) >= state.checkpoint.bundle.chunks.length
      )
        return new Response(null, { status: 409 });
      return new Response(
        new Uint8Array(
          checkedBundle(
            await deps.objects.read(objectKey(state.checkpoint, `chunk-${Number(chunk)}`)),
            state.checkpoint,
            Number(chunk),
          ),
        ).buffer,
        {
          headers: { "content-type": "application/octet-stream", "cache-control": "no-store" },
        },
      );
    },
  );
}
