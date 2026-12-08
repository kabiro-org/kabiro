import { and, eq, sql as expression, isNotNull } from "drizzle-orm";
import {
  type createDatabase,
  type DatabaseTransaction,
  drizzleTransaction,
  withAdvisoryLock,
} from "#db/client";
import { change, developmentWorkspace, ticket } from "#db/schema";
import { CommandError } from "../command-error";
import {
  objectDigest,
  type PrivateObjects,
  type SourceCheckpoint,
  sourceBundle,
  sourceCheckpoint,
  sourceCheckpointChunk,
  sourceCheckpointManifest,
  sourceCheckpointObjectKey,
  sourceCheckpointObjects,
} from "../storage/objects";
import { type InitialSourceSeed, initialSourceSeed } from "./source-initialization";

export {
  type SourceCheckpoint,
  sourceBundle,
  sourceCheckpoint,
  sourceCheckpointObjectKey as objectKey,
  sourceCheckpointObjects,
};

export function checkedBundle(data: Uint8Array, saved: SourceCheckpoint, index: number) {
  const item = sourceCheckpointChunk(saved, index);
  if (data.byteLength !== item.bytes || objectDigest(data) !== item.sha256)
    throw new CommandError(
      "unavailable",
      "Confirmed Source chunk is missing or corrupt. Old data was retained.",
    );
  return data;
}

export async function verifiedManifest(objects: PrivateObjects, saved: SourceCheckpoint) {
  const item = sourceCheckpointManifest(saved);
  const bytes = await objects.read(item.key);
  if (bytes.byteLength !== item.bytes || objectDigest(bytes) !== item.sha256)
    throw new CommandError(
      "unavailable",
      "Confirmed Source manifest is missing or corrupt; old data retained",
    );
}

export type SourceDatabase = ReturnType<typeof createDatabase>;
export type SourceSQL = SourceDatabase["client"] | DatabaseTransaction;

export type SubstrateSourceLeaseRow = {
  workspaceID: string;
  actorUID: string | null;
  owner: "actor" | "service";
  writerEpoch: number;
  writable: boolean;
  generation: number;
  checkpointID: string | null;
  checkpoint: SourceCheckpoint | null;
  serviceBase: string | null;
  seed: InitialSourceSeed | null;
  seedConfirmedAt: Date | null;
};

type SeedPendingSourceLease = SubstrateSourceLeaseRow & {
  phase: "seed-pending";
  owner: "service";
  writable: true;
  serviceBase: string;
  seed: InitialSourceSeed;
  seedConfirmedAt: null;
  checkpointID: null;
};
type SeedReadySourceLease = SubstrateSourceLeaseRow & {
  phase: "seed-ready";
  owner: "service";
  writable: true;
  serviceBase: string;
  seed: InitialSourceSeed;
  seedConfirmedAt: Date;
  checkpointID: null;
};
type ServiceLiveSourceLease = SubstrateSourceLeaseRow & {
  phase: "service-live";
  owner: "service";
  writable: true;
  serviceBase: string;
  checkpointID: null;
};
export type ServiceFreezingSourceLease = SubstrateSourceLeaseRow & {
  phase: "service-freezing";
  owner: "service";
  writable: false;
  serviceBase: string;
  checkpointID: string;
};
export type ServiceFrozenSourceLease = SubstrateSourceLeaseRow & {
  phase: "service-frozen";
  owner: "service";
  writable: false;
  serviceBase: string;
  checkpointID: string;
  checkpoint: SourceCheckpoint;
};
type ActorLiveSourceLease = SubstrateSourceLeaseRow & {
  phase: "actor-live";
  owner: "actor";
  writable: true;
  actorUID: string;
  checkpointID: null;
};
export type ActorFreezingSourceLease = SubstrateSourceLeaseRow & {
  phase: "actor-freezing";
  owner: "actor";
  writable: false;
  actorUID: string;
  checkpointID: string;
};
export type ActorFrozenSourceLease = SubstrateSourceLeaseRow & {
  phase: "actor-frozen";
  owner: "actor";
  writable: false;
  actorUID: string;
  checkpointID: string;
  checkpoint: SourceCheckpoint;
};

export type ServiceSourceLease =
  | SeedPendingSourceLease
  | SeedReadySourceLease
  | ServiceLiveSourceLease
  | ServiceFreezingSourceLease
  | ServiceFrozenSourceLease;

type ActorSourceLease = ActorLiveSourceLease | ActorFreezingSourceLease | ActorFrozenSourceLease;

export type LiveServiceSourceLease =
  | SeedPendingSourceLease
  | SeedReadySourceLease
  | ServiceLiveSourceLease;

export type NonWritableSourceLease =
  | ServiceFreezingSourceLease
  | ServiceFrozenSourceLease
  | ActorFreezingSourceLease
  | ActorFrozenSourceLease;

export type FrozenSourceLease = ServiceFrozenSourceLease | ActorFrozenSourceLease;
export type ClassifiedSourceLease = ServiceSourceLease | ActorSourceLease;

function classifyServiceSourceLease(row: SubstrateSourceLeaseRow): ServiceSourceLease {
  if (!row.serviceBase)
    throw new CommandError("unavailable", "Independent Source owner is unconfirmed");
  if (row.writable) {
    if (row.checkpointID !== null)
      throw new CommandError("conflict", "Source freeze is unconfirmed");
    if (row.seed && row.serviceBase === row.seed.id) {
      if (row.seedConfirmedAt === null)
        return {
          ...row,
          phase: "seed-pending",
          owner: "service",
          writable: true,
          serviceBase: row.serviceBase,
          seed: row.seed,
          seedConfirmedAt: null,
          checkpointID: null,
        };
      return {
        ...row,
        phase: "seed-ready",
        owner: "service",
        writable: true,
        serviceBase: row.serviceBase,
        seed: row.seed,
        seedConfirmedAt: row.seedConfirmedAt,
        checkpointID: null,
      };
    }
    return {
      ...row,
      phase: "service-live",
      owner: "service",
      writable: true,
      serviceBase: row.serviceBase,
      checkpointID: null,
    };
  }
  if (!row.checkpointID) throw new CommandError("conflict", "Source freeze is unconfirmed");
  if (row.checkpoint?.id === row.checkpointID)
    return {
      ...row,
      phase: "service-frozen",
      owner: "service",
      writable: false,
      serviceBase: row.serviceBase,
      checkpointID: row.checkpointID,
      checkpoint: row.checkpoint,
    };
  return {
    ...row,
    phase: "service-freezing",
    owner: "service",
    writable: false,
    serviceBase: row.serviceBase,
    checkpointID: row.checkpointID,
  };
}

function classifyActorSourceLease(row: SubstrateSourceLeaseRow): ActorSourceLease {
  if (!row.actorUID) throw new CommandError("conflict", "Source owner changed");
  if (row.writable) {
    if (row.checkpointID !== null)
      throw new CommandError("conflict", "Source freeze is unconfirmed");
    return {
      ...row,
      phase: "actor-live",
      owner: "actor",
      writable: true,
      actorUID: row.actorUID,
      checkpointID: null,
    };
  }
  if (!row.checkpointID) throw new CommandError("conflict", "Source freeze is unconfirmed");
  if (row.checkpoint?.id === row.checkpointID)
    return {
      ...row,
      phase: "actor-frozen",
      owner: "actor",
      writable: false,
      actorUID: row.actorUID,
      checkpointID: row.checkpointID,
      checkpoint: row.checkpoint,
    };
  return {
    ...row,
    phase: "actor-freezing",
    owner: "actor",
    writable: false,
    actorUID: row.actorUID,
    checkpointID: row.checkpointID,
  };
}

export function classifySourceLease(row: SubstrateSourceLeaseRow): ClassifiedSourceLease {
  return row.owner === "service" ? classifyServiceSourceLease(row) : classifyActorSourceLease(row);
}

export function isLiveServiceLease(lease: ClassifiedSourceLease): lease is LiveServiceSourceLease {
  return (
    lease.phase === "seed-pending" || lease.phase === "seed-ready" || lease.phase === "service-live"
  );
}

export function isFrozenLease(lease: ClassifiedSourceLease): lease is FrozenSourceLease {
  return lease.phase === "service-frozen" || lease.phase === "actor-frozen";
}

export async function withSourceLock<T>(
  database: SourceDatabase,
  workspaceID: string,
  sql: SourceSQL,
  action: (sql: SourceSQL) => Promise<T>,
): Promise<T> {
  if ("savepoint" in sql)
    return sql.savepoint(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`source:${workspaceID}`}, 0))`;
      return action(tx);
    });
  // Freeze and object publication are durable facts even if a later external
  // reply is lost. A session lock serializes them without rolling them back.
  return withAdvisoryLock(database, `source:${workspaceID}`, (owner) => action(owner));
}

export async function readSourceLease(
  workspaceID: string,
  sql: SourceSQL,
): Promise<SubstrateSourceLeaseRow | null> {
  const [row] = await drizzleTransaction(sql)
    .select({
      workspaceID: developmentWorkspace.id,
      actorUID: developmentWorkspace.sourceActorUid,
      owner: expression<SubstrateSourceLeaseRow["owner"]>`${developmentWorkspace.sourceOwner}`,
      writerEpoch: developmentWorkspace.sourceWriterEpoch,
      writable: developmentWorkspace.sourceWritable,
      generation: developmentWorkspace.sourceGeneration,
      checkpointID: developmentWorkspace.sourceCheckpointId,
      checkpoint: developmentWorkspace.sourceCheckpoint,
      serviceBase: developmentWorkspace.sourceServiceBase,
      seed: developmentWorkspace.sourceSeed,
      seedConfirmedAt: developmentWorkspace.sourceSeedConfirmedAt,
    })
    .from(developmentWorkspace)
    .where(
      and(eq(developmentWorkspace.id, workspaceID), isNotNull(developmentWorkspace.sourceOwner)),
    );
  return row
    ? {
        ...row,
        checkpoint: row.checkpoint ? sourceCheckpoint.parse(row.checkpoint) : null,
        seed: row.seed ? initialSourceSeed.parse(row.seed) : null,
      }
    : null;
}

export async function readSourceWriter(row: SubstrateSourceLeaseRow, sql: SourceSQL) {
  const [workspace] = await drizzleTransaction(sql)
    .select({
      kind: developmentWorkspace.kind,
      epoch: change.writerEpoch,
      writable: expression<boolean | null>`(${change.writerState}='human'
        AND ${change.state} IN ('starting','active','failed')
        AND ${change.cancelRequestedAt} IS NULL AND ${ticket.trashedAt} IS NULL)`,
    })
    .from(developmentWorkspace)
    .leftJoin(change, eq(change.id, developmentWorkspace.changeId))
    .leftJoin(ticket, eq(ticket.id, developmentWorkspace.ticketId))
    .where(eq(developmentWorkspace.id, row.workspaceID));
  if (!workspace || (workspace.kind !== "personal" && !workspace.epoch))
    throw new CommandError("unavailable", "Current Source writing authority is unavailable");
  return {
    epoch: workspace.epoch ?? row.writerEpoch,
    writable: row.writable && (workspace.kind === "personal" || workspace.writable === true),
  };
}
