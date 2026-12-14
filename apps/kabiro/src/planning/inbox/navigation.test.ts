import { expect, test } from "bun:test";
import type { ParsedInboxItemId } from "./attention-queries";
import { type InboxDatabase, parseInboxItemId } from "./attention-sources";
import {
  type InboxItem,
  type InboxQueue,
  inboxSectionItems,
  nextInboxQueueItem,
} from "./contracts";
import { createInboxService, invalidateInboxCache } from "./service";

const item = (id: string, values: Partial<InboxItem> = {}): InboxItem => ({
  id,
  eventId: id,
  projectId: "project-a",
  projectName: "A",
  ticketId: id,
  ticketTitle: id,
  title: "Review",
  preview: "Preview",
  createdAt: "2026-10-26T12:00:00Z",
  needsAction: true,
  archived: false,
  unread: true,
  updates: 1,
  target: "ticket",
  targetId: null,
  contextId: null,
  ...values,
});

test("Inbox sections keep read activity visible and never mix requests with archive", () => {
  const items = [
    item("request"),
    item("read", { needsAction: false, unread: false }),
    item("archived", { needsAction: false, unread: false, archived: true }),
    item("other", { projectId: "project-b" }),
  ];
  expect(
    inboxSectionItems(items, { section: "action", project: "project-a" }).map((item) => item.id),
  ).toEqual(["request"]);
  expect(
    inboxSectionItems(items, { section: "activity", project: "" }).map((item) => item.id),
  ).toEqual(["read"]);
  expect(
    inboxSectionItems(items, { section: "archive", project: "" }).map((item) => item.id),
  ).toEqual(["archived"]);
});

test("next Inbox item preserves chosen order and skips resolved or inaccessible sources", () => {
  const queue: InboxQueue = {
    ids: ["first", "resolved", "next", "last"],
    current: item("first"),
    section: "action",
    project: "",
  };
  const remaining = [item("arrival"), item("last"), item("next")];
  expect(nextInboxQueueItem(queue, remaining)?.id).toBe("next");
  expect(nextInboxQueueItem({ ...queue, current: item("next") }, remaining)?.id).toBe("last");
  expect(nextInboxQueueItem({ ...queue, current: item("last") }, remaining)).toBeUndefined();
  expect(nextInboxQueueItem({ ...queue, current: item("unknown") }, remaining)).toBeUndefined();
});

test("next Inbox item respects the original section and Project without acknowledging anything", () => {
  const queue: InboxQueue = {
    ids: ["first", "archived", "other", "request", "read"],
    current: item("first", { needsAction: false }),
    section: "activity",
    project: "project-a",
  };
  const items = [
    item("archived", { needsAction: false, archived: true }),
    item("other", { needsAction: false, projectId: "project-b" }),
    item("request"),
    item("read", { needsAction: false, unread: false }),
  ];
  const before = JSON.stringify(items);
  expect(nextInboxQueueItem(queue, items)?.id).toBe("read");
  expect(JSON.stringify(items)).toBe(before);
});

const SAMPLE_UUID = "11111111-1111-4111-8111-111111111111";
const SAMPLE_CTX = "22222222-2222-4222-8222-222222222222";

const PARSE_CASES: ReadonlyArray<readonly [string, ParsedInboxItemId | null]> = [
  [
    `conversation:${SAMPLE_UUID}:original`,
    { prefix: "conversation", entityId: SAMPLE_UUID, contextKey: "original", needsAction: false },
  ],
  [
    `coding:${SAMPLE_UUID}:${SAMPLE_CTX}`,
    { prefix: "coding", entityId: SAMPLE_UUID, contextKey: SAMPLE_CTX, needsAction: false },
  ],
  [`feedback:${SAMPLE_UUID}`, { prefix: "feedback", entityId: SAMPLE_UUID, needsAction: false }],
  [
    `responsibility:${SAMPLE_UUID}`,
    { prefix: "responsibility", entityId: SAMPLE_UUID, needsAction: false },
  ],
  [`input:${SAMPLE_UUID}`, { prefix: "input", entityId: SAMPLE_UUID, needsAction: false }],
  [`question:${SAMPLE_UUID}`, { prefix: "question", entityId: SAMPLE_UUID, needsAction: true }],
  [
    `requirement:${SAMPLE_UUID}`,
    { prefix: "requirement", entityId: SAMPLE_UUID, needsAction: true },
  ],
  [`design:${SAMPLE_UUID}`, { prefix: "design", entityId: SAMPLE_UUID, needsAction: true }],
  [`turn:${SAMPLE_UUID}`, { prefix: "turn", entityId: SAMPLE_UUID, needsAction: true }],
  [`change:${SAMPLE_UUID}`, { prefix: "change", entityId: SAMPLE_UUID, needsAction: true }],
  [`recheck:${SAMPLE_UUID}`, { prefix: "recheck", entityId: SAMPLE_UUID, needsAction: true }],
  [`delivery:${SAMPLE_UUID}`, { prefix: "delivery", entityId: SAMPLE_UUID, needsAction: true }],
  [`review:${SAMPLE_UUID}`, { prefix: "review", entityId: SAMPLE_UUID, needsAction: true }],
  [
    `verification:${SAMPLE_UUID}`,
    { prefix: "verification", entityId: SAMPLE_UUID, needsAction: true },
  ],
  [`unknown:${SAMPLE_UUID}`, null],
  [`conversation:${SAMPLE_UUID}:bad-ctx`, null],
  [`question:${SAMPLE_UUID}:extra`, null],
  ["question:not-a-uuid", null],
];

test.each(PARSE_CASES)("parseInboxItemId(%s)", (input, expected) => {
  expect(parseInboxItemId(input)).toEqual(expected);
});

const USER_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const USER_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

test("createInboxService deduplicates concurrent list calls per user", async () => {
  const client = {};
  let scopeQueries = 0;
  let gate: PromiseWithResolvers<void> | undefined;
  const database = {
    client,
    db: {
      async execute() {
        scopeQueries++;
        if (gate) await gate.promise;
        return [
          { disabled: false, projectId: null, projectName: null, develop: null, manage: null },
        ];
      },
    },
  } as unknown as InboxDatabase;

  const svc = createInboxService(database);
  gate = Promise.withResolvers();
  const concurrent = Promise.all([svc.list(USER_A), svc.list(USER_A), svc.list(USER_A)]);
  const otherUser = svc.list(USER_B);
  await Promise.resolve();
  expect(scopeQueries).toBe(2);
  gate.resolve();
  gate = undefined;
  const [r1, r2, r3] = await concurrent;
  await otherUser;
  expect([r1, r2, r3]).toEqual([
    { items: [], count: 0 },
    { items: [], count: 0 },
    { items: [], count: 0 },
  ]);

  invalidateInboxCache(client, USER_A);
  await svc.list(USER_A);
  expect(scopeQueries).toBe(3);
});
