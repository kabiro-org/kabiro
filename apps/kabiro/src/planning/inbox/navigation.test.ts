import { expect, test } from "bun:test";
import { type InboxItem, inboxSectionItems } from "./contracts";

const item = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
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
  ...over,
});

test("Inbox sections and queue navigation preserve order and isolate sections", () => {
  const items = [
    item("request"),
    item("read", { needsAction: false, unread: false }),
    item("archived", { needsAction: false, unread: false, archived: true }),
    item("other", { projectId: "project-b" }),
  ];
  expect([
    inboxSectionItems(items, { section: "action", project: "project-a" }).map((i) => i.id),
    inboxSectionItems(items, { section: "activity", project: "" }).map((i) => i.id),
    inboxSectionItems(items, { section: "archive", project: "" }).map((i) => i.id),
  ]).toEqual([["request"], ["read"], ["archived"]]);
});
