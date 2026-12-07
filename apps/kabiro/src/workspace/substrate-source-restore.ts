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
} from "../runtime/api";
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

type RestoreReceipt = z.infer<typeof restoreCommitSchema>;
type RestoreAuth = {
  auth: string | undefined;
  actorHeader: string | null;
  generationHeader: string | null;
};

async function respondForActorOwnedLease(
  sql: DatabaseTransaction,
  initialState: Extract<ReturnType<typeof classifySourceLease>, { owner: "actor" }>,
  attempt: RestoreAttempt & { actorUID: string },
  inputStop: Awaited<ReturnType<typeof nativeInputStopIn>>,
  receipt: RestoreReceipt | null,
  requestURL: string,
): Promise<Response> {
  if (
    initialState.phase === "actor-live" &&
    initialState.actorUID === attempt.actorUID &&
    !receipt &&
    !inputStop &&
    !new URL(requestURL).search
  ) {
    // A native ROOTFS wake already contains this Actor's canonical
    // checkout. Authorize its retained private import identity, never
    // offer the obsolete initial seed for another materialization.
    const role = await readSourceWriter(initialState, sql);
    return Response.json(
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
    );
  }
  // A lost ACK can only confirm the same committed grant. GET never
  // replays a checkpoint over a tree this Actor may already have changed.
  if (
    !receipt ||
    initialState.phase !== "actor-live" ||
    initialState.actorUID !== attempt.actorUID ||
    initialState.writerEpoch !== receipt.writerEpoch ||
    initialState.checkpoint?.id !== receipt.checkpointID
  )
    return new Response(null, { status: 409 });
  const role = await readSourceWriter(initialState, sql);
  return Response.json(
    {
      version: 2,
      actorUID: attempt.actorUID,
      ...receipt,
      changeWriterEpoch: role.epoch,
      readOnly: Boolean(inputStop) || !role.writable,
    },
    { headers: { "cache-control": "no-store" } },
  );
}

async function verifyInitialRestoreLease(
  deps: RestoreEndpointDeps,
  attemptID: string,
  credentials: RestoreAuth,
  receipt: RestoreReceipt | null,
  requestURL: string,
) {
  return deps.database.client.begin(async (sql) => {
    const attempt = await loadRestoreAttempt(sql, attemptID, true);
    if (
      !matchesRestoreAuth(
        attempt,
        credentials.auth,
        credentials.actorHeader,
        credentials.generationHeader,
      )
    )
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
    if (initialState.owner === "actor") {
      return {
        response: await respondForActorOwnedLease(
          sql,
          initialState,
          attempt,
          inputStop,
          receipt,
          requestURL,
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
}

async function validateFrozenCheckpointProvenance(
  owner: Parameters<Parameters<typeof withSourceLock>[3]>[0],
  attempt: RestoreAttempt & { actorUID: string },
  state: Extract<ReturnType<typeof classifySourceLease>, { phase: "service-frozen" }>,
  inputStop: Awaited<ReturnType<typeof nativeInputStopIn>>,
  plannedEpoch: number,
): Promise<boolean> {
  if (
    inputStop &&
    (state.checkpoint.id !== inputStop.sourceCheckpointID ||
      plannedEpoch !== inputStop.sourceWriterEpoch)
  )
    return false;
  if (state.checkpoint.actorUID === null) {
    return Boolean(
      !inputStop &&
        state.seedConfirmedAt &&
        state.seed &&
        state.checkpoint.seedID === state.seed.id &&
        state.seed.workspaceID === attempt.workspaceID,
    );
  }
  if (state.checkpoint.actorUID === attempt.actorUID) return true;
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
  return Boolean(predecessor);
}

async function commitRestoreReceipt(
  deps: RestoreEndpointDeps,
  attemptID: string,
  credentials: RestoreAuth,
  frozenState: Extract<ReturnType<typeof classifySourceLease>, { phase: "service-frozen" }>,
  plannedEpoch: number,
  receipt: RestoreReceipt,
) {
  if (receipt.checkpointID !== frozenState.checkpoint.id || receipt.writerEpoch !== plannedEpoch)
    return new Response(null, { status: 409 });
  await verifiedManifest(deps.objects, frozenState.checkpoint);
  await deps.hosts.stopHost(frozenState.workspaceID);
  return deps.database.client.begin(async (sql) => {
    const current = await loadRestoreAttempt(sql, attemptID, true);
    if (
      !matchesRestoreAuth(
        current,
        credentials.auth,
        credentials.actorHeader,
        credentials.generationHeader,
      )
    )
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

async function serveRestoreManifestOrChunk(
  deps: RestoreEndpointDeps,
  request: Request,
  attempt: RestoreAttempt & { actorUID: string },
  state: Extract<ReturnType<typeof classifySourceLease>, { phase: "service-frozen" }>,
  inputStop: Awaited<ReturnType<typeof nativeInputStopIn>>,
  plannedEpoch: number,
  owner: Parameters<Parameters<typeof withSourceLock>[3]>[0],
) {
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

  const credentials: RestoreAuth = {
    auth: request.headers.get("authorization")?.replace(/^Bearer /, ""),
    actorHeader: request.headers.get("X-Kabiro-Runtime-Actor-UID"),
    generationHeader: request.headers.get("X-Kabiro-Runtime-Generation"),
  };

  // Phase 1: Short read transaction committed before acquiring the Source lock.
  const initialAttempt = await deps.database.client.begin((sql) =>
    loadRestoreAttempt(sql, attemptID, false),
  );
  if (
    !matchesRestoreAuth(
      initialAttempt,
      credentials.auth,
      credentials.actorHeader,
      credentials.generationHeader,
    )
  )
    return new Response(null, { status: 403 });

  const receipt = commit?.success ? commit.data : null;

  // Phase 2: Serialize Source handoff on its dedicated coordination connection
  // outside any app-pool transaction so row locks are never held across I/O.
  return withSourceLock(
    deps.database,
    initialAttempt.workspaceID,
    deps.database.client,
    async (owner) => {
      const verified = await verifyInitialRestoreLease(
        deps,
        attemptID,
        credentials,
        receipt,
        request.url,
      );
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
        !(await validateFrozenCheckpointProvenance(owner, attempt, state, inputStop, plannedEpoch))
      )
        return new Response(null, { status: 409 });
      if (receipt) {
        return commitRestoreReceipt(deps, attemptID, credentials, state, plannedEpoch, receipt);
      }
      return serveRestoreManifestOrChunk(
        deps,
        request,
        attempt,
        state,
        inputStop,
        plannedEpoch,
        owner,
      );
    },
  );
}
