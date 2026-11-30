import { expect, test } from "bun:test";
import {
  indexZeroChangesByTicket,
  mapZeroConversation,
  mapZeroConversationEntry,
  mapZeroProjectChange,
  mapZeroRequirementRevision,
  selectZeroConversation,
} from "./offline-reads";

const projectId = "00000000-0000-4000-8000-000000000001";
const ticketId = "00000000-0000-4000-8000-000000000002";
const userA = "00000000-0000-4000-8000-000000000003";
const userB = "00000000-0000-4000-8000-000000000004";
const createdAtMs = Date.UTC(2026, 10, 29, 12, 0, 0);
const updatedAtMs = Date.UTC(2026, 10, 29, 12, 5, 0);

test("selectZeroConversation scopes project drafts to the owning user and matches ticket threads", () => {
  const rows = [
    {
      id: "conv-draft-a",
      projectId,
      ticketId: null,
      mode: "investigate" as const,
      version: 1,
      createdBy: userA,
      createdAt: createdAtMs,
      updatedAt: updatedAtMs,
      activeCodingContextId: null,
    },
    {
      id: "conv-draft-b",
      projectId,
      ticketId: null,
      mode: "plan" as const,
      version: 2,
      createdBy: userB,
      createdAt: createdAtMs,
      updatedAt: updatedAtMs,
      activeCodingContextId: null,
    },
    {
      id: "conv-ticket",
      projectId,
      ticketId,
      mode: "build" as const,
      version: 3,
      createdBy: userB,
      createdAt: createdAtMs,
      updatedAt: updatedAtMs,
      activeCodingContextId: "ctx-1",
    },
  ];

  expect(selectZeroConversation(rows, undefined, userA)?.id).toBe("conv-draft-a");
  expect(selectZeroConversation(rows, undefined, userB)?.id).toBe("conv-draft-b");
  expect(selectZeroConversation(rows, undefined, undefined)).toBeUndefined();
  expect(selectZeroConversation(rows, ticketId, userA)?.id).toBe("conv-ticket");

  const ticketRow = rows[2];
  expect(ticketRow).toBeDefined();
  if (!ticketRow) throw new Error("Missing ticket row");
  const mapped = mapZeroConversation(ticketRow);
  expect(mapped).toEqual({
    id: "conv-ticket",
    projectId,
    ticketId,
    mode: "build",
    version: 3,
    createdBy: userB,
    createdAt: "2026-11-29T12:00:00.000Z",
    updatedAt: "2026-11-29T12:05:00.000Z",
    activeCodingContextId: "ctx-1",
  });
});

test("mapZeroConversationEntry maps Zero rows to ConversationEntry with ISO timestamps and empty citations", () => {
  const mapped = mapZeroConversationEntry({
    id: "entry-1",
    conversationId: "conv-1",
    ordinal: 4,
    kind: "agent-message",
    actor: "project-agent",
    mode: "investigate",
    visibility: "all",
    body: "Cached answer",
    payload: { turnId: "turn-1", contextId: "ctx-1" },
    inReplyToEntryId: null,
    requirementRevisionId: null,
    createdBy: null,
    createdAt: createdAtMs,
  });

  expect(mapped).toEqual({
    id: "entry-1",
    ordinal: 4,
    kind: "agent-message",
    actor: "project-agent",
    mode: "investigate",
    body: "Cached answer",
    payload: { turnId: "turn-1", contextId: "ctx-1" },
    citations: [],
    inReplyToEntryId: undefined,
    requirementRevisionId: undefined,
    createdAt: "2026-11-29T12:00:00.000Z",
  });
});

test("mapZeroRequirementRevision and mapZeroProjectChange format timestamps and index latest change per ticket", () => {
  const revision = mapZeroRequirementRevision({
    id: "rev-2",
    ticketId,
    ordinal: 2,
    canonicalContent: '{"summary":"Offline spec"}',
    contentDigest: "a".repeat(64),
    createdBy: userA,
    createdAt: createdAtMs,
  });
  expect(revision).toEqual({
    id: "rev-2",
    ticketId,
    ordinal: 2,
    canonicalContent: '{"summary":"Offline spec"}',
    contentDigest: "a".repeat(64),
    createdBy: userA,
    createdAt: "2026-11-29T12:00:00.000Z",
  });

  const newer = mapZeroProjectChange({
    id: "change-new",
    projectId,
    ticketId,
    branchName: "factory/change-0123456789ab",
    baseSha: "a".repeat(40),
    runtimeAttemptId: null,
    state: "active",
    version: 2,
    createdBy: userA,
    createdAt: updatedAtMs,
    cancelRequestedAt: null,
    cancelledAt: null,
    failure: null,
  });
  const older = mapZeroProjectChange({
    id: "change-old",
    projectId,
    ticketId,
    branchName: "factory/change-fedcba987654",
    baseSha: "b".repeat(40),
    runtimeAttemptId: null,
    state: "cancelled",
    version: 1,
    createdBy: userA,
    createdAt: createdAtMs,
    cancelRequestedAt: createdAtMs,
    cancelledAt: updatedAtMs,
    failure: "Cancelled by user",
  });
  expect(older.cancelRequestedAt).toBe("2026-11-29T12:00:00.000Z");
  expect(older.cancelledAt).toBe("2026-11-29T12:05:00.000Z");
  expect(older.failure).toBe("Cancelled by user");

  const indexed = indexZeroChangesByTicket([newer, older]);
  expect(indexed.get(ticketId)?.id).toBe("change-new");
});
