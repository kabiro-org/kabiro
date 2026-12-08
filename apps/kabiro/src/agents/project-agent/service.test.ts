import { expect, test } from "bun:test";
import { ZodError } from "zod";
import type { ConversationStreamEvent } from "./contracts";
import { createConversationService } from "./service";

type Service = ReturnType<typeof createConversationService>;
type View = Awaited<
  ReturnType<Parameters<typeof createConversationService>[0]["controller"]["get"]>
>;

const uid = crypto.randomUUID();
const pid = crypto.randomUUID();
const ts = "2026-11-20T10:00:00.000Z";
const unconfirmed =
  "Conversation response is unconfirmed. Refresh its saved history before retrying.";

const mkConv = (createdAt: Date | string) => ({
  id: crypto.randomUUID(),
  projectId: pid,
  mode: "plan",
  version: "3",
  contexts: [
    {
      id: crypto.randomUUID(),
      kind: "research",
      title: "Owned",
      ordinal: 1,
      original: true,
      createdAt,
    },
  ],
  entries: [
    {
      id: crypto.randomUUID(),
      ordinal: "1",
      kind: "user-message",
      actor: "user",
      mode: "plan",
      body: "Clarify",
      payload: {},
      citations: [],
      createdAt,
    },
  ],
});
const mkSvc = (value: unknown) => {
  const res = async () => value as View;
  return createConversationService({
    access: { requireProject: async () => {} },
    controller: {
      get: res,
      newConversation: res,
      message: res,
      observe: res,
      stop: res,
      answer: res,
      confirmEpic: async () => {
        throw new Error("Unused");
      },
    },
  });
};
const cmds = (s: Service) => [
  () => s.newConversation(uid, pid, { commandId: crypto.randomUUID() }),
  () =>
    s.answer(uid, pid, {
      commandId: crypto.randomUUID(),
      questionEntryId: crypto.randomUUID(),
      answer: { selectedOptionIds: [], customText: "Keep scope" },
    }),
];
async function msgEvents(s: Service) {
  const reader = (
    await s.message(
      uid,
      pid,
      { commandId: crypto.randomUUID(), text: "Clarify" },
      new AbortController().signal,
    )
  ).getReader();
  const out: ConversationStreamEvent[] = [];
  for (;;) {
    const e = await reader.read();
    if (e.done) return out;
    out.push(e.value);
  }
}

test.each([
  ["Date", new Date(ts)],
  ["ISO", ts],
] as const)("normalizes %s timestamps and validates DTOs", async (_k, createdAt) => {
  const s = mkSvc(mkConv(createdAt));
  const view = await s.get(uid, pid, {});
  if (!view) throw new Error("Missing conversation");
  expect([
    view.version,
    view.contextId,
    view.activeCodingContextId,
    view.codingHistory,
    view.contexts[0]?.createdAt,
    view.entries[0]?.ordinal,
    view.entries[0]?.createdAt,
  ]).toEqual([3, null, null, null, ts, 1, ts]);
  for (const cmd of cmds(s)) expect(await cmd()).toEqual(view);
  expect(await msgEvents(s)).toEqual([{ type: "complete", conversation: view }]);
});

test("missing read returns null while unconfirmed commands fail 503; invalid DTOs fail with ZodError", async () => {
  const empty = mkSvc(null);
  expect(await empty.get(uid, pid, {})).toBeNull();
  for (const cmd of cmds(empty))
    await expect(cmd()).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
      message: unconfirmed,
    });
  expect(await msgEvents(empty)).toEqual([{ type: "error", error: unconfirmed }]);

  const bads = [
    { ...mkConv(ts), version: "invalid" },
    { ...mkConv(ts), entries: [{ ...mkConv(ts).entries[0], createdAt: null }] },
  ];
  for (const bad of bads) {
    const s = mkSvc(bad);
    await expect(s.get(uid, pid, {})).rejects.toBeInstanceOf(ZodError);
    for (const cmd of cmds(s)) await expect(cmd()).rejects.toBeInstanceOf(ZodError);
    expect(await msgEvents(s)).toEqual([
      { type: "error", error: "The Project Agent could not finish its response." },
    ]);
  }
});
