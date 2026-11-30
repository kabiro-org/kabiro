import type { ErroredQuery, PullRow, ResultType } from "@rocicorp/zero";
import { type Accessor, createMemo } from "solid-js";
import { type FactoryZeroSchema, zeroQueries } from "#zero-schema";
import { useZeroQuery } from "#zero-solid";
import type { ConversationEntry } from "../project-agent/contracts";

type TicketConversationRow = PullRow<"ticketConversation", FactoryZeroSchema>;
type ConversationEntryRow = PullRow<"conversationEntry", FactoryZeroSchema>;
type RequirementRevisionRow = PullRow<"requirementRevision", FactoryZeroSchema>;
type ChangeRow = PullRow<"change", FactoryZeroSchema>;
type RuntimeAttemptRow = PullRow<"runtimeAttempt", FactoryZeroSchema>;

export type ZeroConversationSummary = {
  id: string;
  projectId: string;
  ticketId: string | null;
  mode: TicketConversationRow["mode"];
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  activeCodingContextId: string | null;
};

export type ZeroRequirementRevision = {
  id: string;
  ticketId: string;
  ordinal: number;
  canonicalContent: string;
  contentDigest: string;
  createdBy: string;
  createdAt: string;
};

export type ZeroProjectChange = {
  id: string;
  projectId: string;
  ticketId: string;
  branchName: string;
  baseSha: string;
  runtimeAttemptId: string | null;
  state: ChangeRow["state"];
  version: number;
  createdBy: string;
  createdAt: string;
  cancelRequestedAt: string | null;
  cancelledAt: string | null;
  failure: string | null;
};

function toIsoTimestamp(value: number) {
  return new Date(value).toISOString();
}

export function selectZeroConversation(
  rows: readonly TicketConversationRow[] | undefined,
  ticketId: string | undefined,
  userId: string | undefined,
): TicketConversationRow | undefined {
  if (!rows?.length) return undefined;
  if (ticketId) return rows.find((row) => row.ticketId === ticketId);
  if (!userId) return undefined;
  return rows.find((row) => (row.ticketId ?? null) === null && row.createdBy === userId);
}

export function mapZeroConversation(row: TicketConversationRow): ZeroConversationSummary {
  return {
    id: row.id,
    projectId: row.projectId,
    ticketId: row.ticketId ?? null,
    mode: row.mode,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: toIsoTimestamp(row.createdAt),
    updatedAt: toIsoTimestamp(row.updatedAt),
    activeCodingContextId: row.activeCodingContextId ?? null,
  };
}

export function mapZeroConversationEntry(row: ConversationEntryRow): ConversationEntry {
  const rawPayload = row.payload;
  const payload =
    rawPayload !== null && typeof rawPayload === "object" && !Array.isArray(rawPayload)
      ? ({ ...rawPayload } as Record<string, unknown>)
      : {};
  return {
    id: row.id,
    ordinal: row.ordinal,
    kind: row.kind,
    actor: row.actor,
    mode: row.mode,
    body: row.body,
    payload,
    citations: [],
    inReplyToEntryId: row.inReplyToEntryId ?? undefined,
    requirementRevisionId: row.requirementRevisionId ?? undefined,
    createdAt: toIsoTimestamp(row.createdAt),
  };
}

export function mapZeroRequirementRevision(row: RequirementRevisionRow): ZeroRequirementRevision {
  return {
    id: row.id,
    ticketId: row.ticketId,
    ordinal: row.ordinal,
    canonicalContent: row.canonicalContent,
    contentDigest: row.contentDigest,
    createdBy: row.createdBy,
    createdAt: toIsoTimestamp(row.createdAt),
  };
}

export function mapZeroProjectChange(row: ChangeRow): ZeroProjectChange {
  return {
    id: row.id,
    projectId: row.projectId,
    ticketId: row.ticketId,
    branchName: row.branchName,
    baseSha: row.baseSha,
    runtimeAttemptId: row.runtimeAttemptId ?? null,
    state: row.state,
    version: row.version,
    createdBy: row.createdBy,
    createdAt: toIsoTimestamp(row.createdAt),
    cancelRequestedAt: row.cancelRequestedAt == null ? null : toIsoTimestamp(row.cancelRequestedAt),
    cancelledAt: row.cancelledAt == null ? null : toIsoTimestamp(row.cancelledAt),
    failure: row.failure ?? null,
  };
}

export function indexZeroChangesByTicket(
  changes: readonly ZeroProjectChange[],
): ReadonlyMap<string, ZeroProjectChange> {
  const byTicket = new Map<string, ZeroProjectChange>();
  for (const item of changes) {
    if (!byTicket.has(item.ticketId)) byTicket.set(item.ticketId, item);
  }
  return byTicket;
}

export type ZeroProjectRuntime = {
  id: string;
  projectId: string;
  changeId: string | null;
  workspaceId: string | null;
  generation: number;
  revision: string;
  state: RuntimeAttemptRow["state"];
  failure: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  isolatedKind: RuntimeAttemptRow["isolatedKind"] | null;
  verificationId: string | null;
  readyAt: string | null;
  appReadyAt: Record<string, string>;
};

export function mapZeroProjectRuntime(row: RuntimeAttemptRow): ZeroProjectRuntime {
  const rawReady = row.appReadyAt;
  const appReadyAt: Record<string, string> = {};
  if (rawReady && typeof rawReady === "object" && !Array.isArray(rawReady)) {
    for (const [key, value] of Object.entries(rawReady)) {
      if (typeof value === "string") appReadyAt[key] = value;
    }
  }
  return {
    id: row.id,
    projectId: row.projectId,
    changeId: row.changeId ?? null,
    workspaceId: row.workspaceId ?? null,
    generation: row.generation,
    revision: row.revision,
    state: row.state,
    failure: row.failure ?? null,
    createdBy: row.createdBy,
    createdAt: toIsoTimestamp(row.createdAt),
    updatedAt: toIsoTimestamp(row.updatedAt),
    isolatedKind: row.isolatedKind ?? null,
    verificationId: row.verificationId ?? null,
    readyAt: row.readyAt == null ? null : toIsoTimestamp(row.readyAt),
    appReadyAt,
  };
}

export function useZeroConversation(
  projectId: Accessor<string | undefined>,
  ticketId: Accessor<string | undefined>,
  userId: Accessor<string | undefined>,
): {
  conversation: Accessor<ZeroConversationSummary | undefined>;
  entries: Accessor<ConversationEntry[]>;
  completeness: Accessor<ResultType>;
  error: Accessor<ErroredQuery | undefined>;
  retry: () => void;
} {
  const conversations = useZeroQuery(() => {
    const id = projectId();
    return id ? zeroQueries.conversations.byProject({ projectId: id }) : null;
  });

  const conversation = createMemo(() => {
    const match = selectZeroConversation(conversations.data(), ticketId(), userId());
    return match ? mapZeroConversation(match) : undefined;
  });

  const entriesQuery = useZeroQuery(() => {
    const id = conversation()?.id;
    return id ? zeroQueries.conversations.entries({ conversationId: id }) : null;
  });

  const entries = createMemo(() => entriesQuery.data()?.map(mapZeroConversationEntry) ?? []);

  const completeness = createMemo<ResultType>(() => {
    if (!projectId()) return "unknown";
    const listState = conversations.completeness();
    if (listState !== "complete") return listState;
    return conversation() ? entriesQuery.completeness() : "complete";
  });

  const error = createMemo(() => conversations.error() ?? entriesQuery.error());
  const retry = () => {
    conversations.retry();
    entriesQuery.retry();
  };

  return { conversation, entries, completeness, error, retry };
}

export function useZeroTicketRequirement(ticketId: Accessor<string | undefined>): {
  latest: Accessor<ZeroRequirementRevision | undefined>;
  revisions: Accessor<ZeroRequirementRevision[]>;
  completeness: Accessor<ResultType>;
  error: Accessor<ErroredQuery | undefined>;
  retry: () => void;
} {
  const query = useZeroQuery(() => {
    const id = ticketId();
    return id ? zeroQueries.requirements.byTicket({ ticketId: id }) : null;
  });

  const revisions = createMemo(() => query.data()?.map(mapZeroRequirementRevision) ?? []);
  const latest = createMemo(() => revisions()[0]);

  return {
    latest,
    revisions,
    completeness: query.completeness,
    error: query.error,
    retry: query.retry,
  };
}

export function useZeroProjectChanges(projectId: Accessor<string | undefined>): {
  changes: Accessor<ZeroProjectChange[]>;
  byTicketId: Accessor<ReadonlyMap<string, ZeroProjectChange>>;
  completeness: Accessor<ResultType>;
  error: Accessor<ErroredQuery | undefined>;
  retry: () => void;
} {
  const query = useZeroQuery(() => {
    const id = projectId();
    return id ? zeroQueries.changes.byProject({ projectId: id }) : null;
  });

  const changes = createMemo(() => query.data()?.map(mapZeroProjectChange) ?? []);
  const byTicketId = createMemo(() => indexZeroChangesByTicket(changes()));

  return {
    changes,
    byTicketId,
    completeness: query.completeness,
    error: query.error,
    retry: query.retry,
  };
}

export function useZeroProjectRuntimes(projectId: Accessor<string | undefined>): {
  runtimes: Accessor<ZeroProjectRuntime[]>;
  completeness: Accessor<ResultType>;
  error: Accessor<ErroredQuery | undefined>;
  retry: () => void;
} {
  const query = useZeroQuery(() => {
    const id = projectId();
    return id ? zeroQueries.runtimes.byProject({ projectId: id }) : null;
  });
  const runtimes = createMemo(() => query.data()?.map(mapZeroProjectRuntime) ?? []);
  return {
    runtimes,
    completeness: query.completeness,
    error: query.error,
    retry: query.retry,
  };
}
