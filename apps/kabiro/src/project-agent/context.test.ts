import { expect, test } from "bun:test";
import type { ConversationEntry } from "../conversations/store";
import { ProjectContextLimitError, projectContextByteLimit, projectModelContext } from "./context";

const entry = (ordinal: number, values: Partial<ConversationEntry> = {}): ConversationEntry => ({
  id: crypto.randomUUID(),
  ordinal,
  kind: "user-message",
  actor: "user",
  mode: "plan",
  body: `decision-${ordinal}`,
  payload: {},
  citations: [],
  inReplyToEntryId: null,
  requirementRevisionId: null,
  createdAt: "2026-10-13T00:00:00Z",
  ...values,
});
const bgEntries = (n: number, start: number, body: string) =>
  Array.from({ length: n }, (_, i) =>
    entry(i + start, { actor: "project-agent", kind: "agent-message", body }),
  );

test("identity, frozen context/studio, long interviews, custom answers, bounds, and pinned events", () => {
  const prior = entry(1, { body: "yes" });
  const focus = {
    studio: "system" as const,
    kind: "service" as const,
    id: "service:orders-api",
    label: "orders-api",
    subtitle: "v1.4.2 · 1 err",
  };
  const cur = entry(2, {
    body: "yes",
    payload: {
      commandId: "operational-not-for-model",
      ticketContext: { title: "Current title" },
      projectContext: { project: { id: "frozen-project" } },
      studioFocus: focus,
    },
  });
  const d1 = JSON.parse(
    projectModelContext({ prompt: "yes", history: [prior, cur], inputEntryId: cur.id }),
  );
  expect([
    d1.conversation.length,
    d1.conversation[0].id,
    d1.currentInput.id,
    d1.currentInput.text,
    d1.frozenTicket.title,
    d1.frozenProject.project.id,
    JSON.stringify(d1).includes("operational-not-for-model"),
  ]).toEqual([1, prior.id, cur.id, "yes", "Current title", "frozen-project", false]);
  expect(d1.frozenStudio).toEqual(focus);

  const q = entry(1, {
    actor: "project-agent",
    kind: "question",
    body: "Who?",
    payload: {
      question: { options: [{ id: "reader", label: "Reader", description: "Read only" }] },
    },
  });
  const a = entry(2, {
    kind: "answer",
    body: "Reader",
    inReplyToEntryId: q.id,
    payload: { selectedOptionIds: ["reader"], customText: "" },
  });
  const prop = entry(33, {
    kind: "requirement",
    actor: "project-agent",
    body: "Proposal",
    payload: { requirement: { summary: "read only" } },
    citations: [{ source: "ticket", id: crypto.randomUUID(), label: "Intent" }],
  });
  const corr = entry(34, { body: "Correction: editors may change their own name" });
  const d2 = JSON.parse(
    projectModelContext({
      prompt: corr.body,
      inputEntryId: corr.id,
      history: [q, a, ...Array.from({ length: 30 }, (_, i) => entry(i + 3)), prop, corr],
    }),
  );
  expect([
    d2.conversation.find((e: { id: string }) => e.id === a.id).payload.selectedOptionIds,
    d2.conversation[0].payload.question.options[0].description,
    d2.conversation.filter((e: { actor: string }) => e.actor === "user").length,
    d2.conversation.at(-1).citations,
    d2.currentInput.text,
  ]).toEqual([["reader"], "Read only", 31, prop.citations, corr.body]);

  const bounded = projectModelContext({
    prompt: "Continue",
    history: bgEntries(10, 1, "界".repeat(20_000)),
  });
  expect(Buffer.byteLength(bounded)).toBeLessThanOrEqual(projectContextByteLimit);
  expect(JSON.parse(bounded).omittedBackgroundEntries).toBeGreaterThan(0);
  expect(() =>
    projectModelContext({ prompt: "Continue", history: [entry(1, { body: "界".repeat(40_000) })] }),
  ).toThrow(ProjectContextLimitError);

  const custom = entry(2, {
    kind: "answer",
    body: "CURRENT_CUSTOM_SENTINEL",
    inReplyToEntryId: "question-id",
    payload: { selectedOptionIds: [], customText: "CURRENT_CUSTOM_SENTINEL" },
  });
  const customCtx = projectModelContext({
    prompt: custom.body,
    history: [custom],
    inputEntryId: custom.id,
  });
  expect([
    customCtx.split("CURRENT_CUSTOM_SENTINEL").length,
    JSON.parse(customCtx).currentInput.inReplyToEntryId,
    JSON.parse(customCtx).currentInput.answer.hasCustomText,
  ]).toEqual([2, "question-id", true]);

  const pinnedCases = [
    [
      "system" as const,
      "kabiroAction",
      { kind: "create-ticket", result: { id: crypto.randomUUID(), state: "ready" } },
      10,
      "Background".repeat(10_000),
    ],
    [
      "project-agent" as const,
      "workerBroadcast",
      {
        ticketId: crypto.randomUUID(),
        gate: "blocked",
        gateKey: "blocked:1",
        summary: "missing REDIS_URL",
      },
      12,
      "Ordinary prose ".repeat(2_000),
    ],
  ] as const;
  for (const [actor, key, val, bgCount, chunk] of pinnedCases) {
    const pinned = entry(1, {
      actor,
      kind: "agent-message",
      body: "Pinned",
      payload: { [key]: val },
    });
    const d = JSON.parse(
      projectModelContext({
        prompt: "Follow up",
        history: [pinned, ...bgEntries(bgCount, 2, chunk)],
      }),
    );
    if (bgCount === 10) expect(d.omittedBackgroundEntries).toBeGreaterThan(0);
    expect(d.conversation.find((v: { id: string }) => v.id === pinned.id)?.payload[key]).toEqual(
      val,
    );
  }
});
