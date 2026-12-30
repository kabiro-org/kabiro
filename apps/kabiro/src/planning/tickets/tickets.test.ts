import { expect, test } from "bun:test";
import { createRoot } from "solid-js";
import { markdownHTML } from "../editor/markdown";
import * as state from "./ticket-section-state";
import { createEpicRunController } from "./epic-run";

test.each([false, true])("Epic close drains advances (reject: %s)", async (reject) => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<Array<{ id: string; runState: string }>>();
  let reads = 0;
  const query = {
    from: () => query,
    where() {
      if (reads > 1) entered.resolve();
      return Object.assign(release.promise, {
        orderBy: async () => [
          { id: "epic", projectId: "project", runStartedBy: "user", createdBy: "user" },
        ],
      });
    },
  };
  const controller = createEpicRunController({
    database: {
      db: {
        select: () => {
          reads++;
          return query;
        },
      },
    } as never,
    implementTicket: async () => {
      throw new Error("must not admit after shutdown");
    },
  });
  await controller.recover();
  await entered.promise;
  let settled = false;
  const close = controller.close().then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  if (reject) release.reject(new Error("advance failed"));
  else release.resolve([{ id: "epic", runState: "paused" }]);
  await close;
  const previous = reads;
  await controller.recover();
  await controller.onTicketDelivered("project", "ticket", "user");
  expect(reads).toBe(previous);
});
import {
  createTicketDraft,
  formatRequirementMarkdown,
  parseRequirementMarkdown,
} from "./ticket-workspace-draft";

type ModelInput = Omit<state.TicketActionsInput, "phase"> &
  Pick<state.TicketPhaseInput, "hasRequirement" | "buildInProgress"> &
  Parameters<typeof state.deriveTicketSaveFeedback>[0];

const [noop, SHA] = [() => {}, "a".repeat(40)];
const ch = (over: Partial<NonNullable<state.TicketPhaseInput["change"]>> = {}) => ({
  id: "c-1",
  projectId: "p-1",
  state: "active" as const,
  baseSha: SHA,
  branchName: "kabiro/t-1",
  ...over,
});
const baseTicket = (over: Partial<state.TicketView> = {}): state.TicketView => ({
  id: "t-1",
  title: "Export",
  description: "CSV.",
  state: "ready",
  version: 1,
  ...over,
});
const modelOf = (over: Partial<ModelInput> = {}) => {
  const input: ModelInput = {
    ticket: baseTicket(),
    hasRequirement: true,
    pending: false,
    clarificationAction: { code: "ask", status: false },
    implementationAvailable: true,
    canDevelop: true,
    ...over,
  };
  const phase = state.deriveTicketPhase(input);
  const actions = state.deriveTicketActions({ ...input, phase });
  const buildStatus = state.deriveTicketBuildStatus({ ...input, phase });
  return {
    ...phase,
    ...actions,
    status: {
      saveFeedback: state.deriveTicketSaveFeedback(input),
      buildStatus,
      recovery: buildStatus ? undefined : state.deriveTicketRecovery({ ...input, phase }),
    },
  };
};

test.each(["pending", "dispatching", "completed", "failed", "stopped", undefined])(
  "ticket turn state %s is not active",
  (turn) => expect(state.isActiveTurnState(turn)).toBe(false),
);

test.each(["starting", "working", "verifying"])(
  "legacy change state %s does not create build activity",
  (legacy) => {
    const m = modelOf({
      change: ch({ state: legacy, headSha: SHA }),
      delivery: { verificationState: "succeeded", reviewState: "passed" },
    });
    expect(m.status.buildStatus).toBeUndefined();
  },
);

test.each([
  [{ verificationState: "pending" }, "checks"],
  [{ verificationState: "runner-starting" }, "checks"],
  [{ verificationState: "succeeded", reviewState: "pending" }, "review"],
  [{ correctionState: "running" }, "code"],
] as const)("canonical delivery state %o keeps activity visible", (delivery, activePhase) => {
  const m = modelOf({ change: ch({ headSha: SHA }), delivery });
  expect(m.status.buildStatus?.activePhase).toBe(activePhase);
});

test("canonical workspace starting state remains visible", () => {
  const m = modelOf({ change: ch({ runtimeState: "starting", deliveryState: "building" }) });
  expect(m.status.buildStatus?.activePhase).toBe("workspace");
});

test.each([
  [{ hasReviewView: true, buildStatus: undefined }, "review"],
  [{ hasReviewView: true, buildStatus: { activePhase: "code" as const } }, "activity"],
  [{ hasReviewView: true, buildStatus: { activePhase: "checks" as const } }, "activity"],
  [{ hasReviewView: true, buildStatus: { activePhase: "review" as const } }, "review"],
  [{ hasReviewView: false, buildStatus: undefined }, "spec"],
] as const)("resolveDefaultTicketTab(%o) -> %s", (input, expected) => {
  expect(state.resolveDefaultTicketTab(input)).toBe(expected);
});

test("ticket model, actions, status, recovery, markdown, stages, and drafts", () => {
  const ids = ["restore", "revision", "deliver", "follow-up", "implement"] as const;
  let pool: Array<{ id: state.TicketActionId }> = ["interview", ...ids]
    .reverse()
    .map((id) => ({ id: id as state.TicketActionId }));
  for (const id of ids) {
    expect(state.selectPrimaryHeaderActionId(pool)).toBe(id);
    pool = pool.filter((a) => a.id !== id);
  }
  expect([
    state.selectPrimaryHeaderActionId(pool),
    state.canShowReviewFeedback({ change: ch({ headSha: SHA }) }),
    state.canShowReviewFeedback({ change: ch() }),
    state.canShowReviewFeedback({ change: ch(), delivery: { openReviewThreads: 1 } }),
  ]).toEqual([undefined, true, false, true]);

  for (const [over, exp, canDeliver, primary] of [
    [{}, ["interview", "implement"], false, "implement"],
    [{ hasRequirement: false }, ["interview"], false, undefined],
    [{ change: ch({ state: "delivered" }) }, ["follow-up"], false, "follow-up"],
    [
      {
        change: ch({ headSha: SHA }),
        delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 0 },
      },
      ["deliver"],
      true,
      "deliver",
    ],
  ] as Array<
    [Partial<ModelInput>, state.TicketActionId[], boolean, state.TicketActionId | undefined]
  >) {
    const m = modelOf(over);
    const all = [m.chromePrimaryAction?.id, ...m.secondaryMenuActions.map((x) => x.id)];
    expect([exp.every((id) => all.includes(id)), m.canDeliver, m.chromePrimaryAction?.id]).toEqual([
      true,
      canDeliver,
      primary,
    ]);
  }

  const revM = modelOf({
    change: ch({ headSha: SHA }),
    delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 2 },
    openReviewThreads: 2,
    revisionAction: {
      count: 2,
      disabled: false,
      sending: false,
      canCarryApproval: true,
      request: noop,
    },
  });
  expect([revM.secondaryMenuActions.map((x) => x.id), revM.chromePrimaryAction?.id]).toEqual([
    ["ide"],
    "revision",
  ]);

  const waitM = modelOf({
    canDevelop: false,
    change: ch({ headSha: SHA }),
    delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 0 },
    openReviewThreads: 0,
  });
  expect([waitM.chromePrimaryAction, waitM.waitingForDeveloperPublish]).toEqual([undefined, true]);

  const html = markdownHTML("Handler[^1] `[^2]` <script>x</script>", true, [
    { reference: 1, label: `src/s.ts · ${SHA.slice(0, 8)}` },
  ]);
  expect([
    modelOf({ editing: true, hasChanges: true }).status.saveFeedback,
    modelOf({ saving: true }).status.saveFeedback,
    state.resolveTicketSaveError({
      editorError: "X",
      conflict: true,
      saving: false,
      hasChanges: true,
      title: "T",
    })?.kind,
    html.includes('data-citation="1"'),
    html.includes("<script>"),
    state.isActiveTurnState("running"),
    state.canEditTicketSpecification(baseTicket()),
    state.canEditTicketSpecification(baseTicket({ requirementApprovedAt: Date.UTC(2026, 0, 1) })),
    state.canEditTicketSpecification(baseTicket(), { inReview: true }),
    state.canEditTicketSpecification(baseTicket(), { changeState: "queued" }),
    state.canEditTicketSpecification(baseTicket(), { changeState: "delivering" }),
    state.canEditTicketSpecification(baseTicket({ state: "done" })),
    state.canEditTicketSpecification(baseTicket({ state: "cancelled" })),
    state.canEditTicketSpecification(baseTicket({ trashedAt: Date.UTC(2026, 0, 1) })),
    state.isSparseInterviewMode({
      hasRequirement: false,
      hasChange: false,
      interviewActive: true,
      body: "",
    }),
    state.isSparseInterviewMode({
      hasRequirement: false,
      hasChange: false,
      interviewActive: true,
      body: "- Item",
    }),
  ]).toEqual([
    "dirty",
    "saving",
    "conflict",
    true,
    false,
    true,
    true,
    true,
    false,
    false,
    false,
    false,
    false,
    false,
    true,
    false,
  ]);

  const drafts = new Map();
  createRoot((dispose) => {
    const tk = baseTicket({
      currentContent: JSON.stringify({
        summary: "Saved draft.",
        acceptanceCriteria: [],
        nonGoals: ["No PDF"],
      }),
    });
    const ctrl = createTicketDraft({
      ticket: () => tk,
      requirement: () => null,
      drafts,
      onSaveDocument: async () => undefined,
    });
    expect(ctrl.fields().body).toContain("No PDF");
    ctrl.sync.markDirty();
    ctrl.editField("title", "Updated", false);
    expect([ctrl.sync.editing(), ctrl.hasChanges()]).toEqual([true, true]);
    dispose();
  });
  expect(drafts.get("t-1")?.title).toBe("Updated");
  expect(
    modelOf({
      ticket: baseTicket({
        currentContent: JSON.stringify({
          summary: "Incomplete.",
          acceptanceCriteria: [],
          nonGoals: [],
        }),
      }),
    }).visibleDisabledReason,
  ).toBeTruthy();

  const parsed = { summary: "Intro.", acceptanceCriteria: ["Fast"], nonGoals: ["No PDF"] };
  expect(
    parseRequirementMarkdown(formatRequirementMarkdown(parsed), {
      includeStandaloneCheckboxes: false,
    }),
  ).toEqual(parsed);

  for (const [kind, over] of [
    ["resume-checks", { change: ch(), delivery: { checksRetryAttemptId: "ver-1" } }],
    ["retry-review", { change: ch(), delivery: { reviewState: "incomplete" } }],
    ["coding-failed", { change: ch({ state: "failed", failure: "Err" }) }],
    [
      "checks-failed",
      { change: ch(), delivery: { verificationState: "failed", verificationSummary: "Fail" } },
    ],
  ] as Array<[string, Partial<ModelInput>]>)
    expect<string | undefined>(modelOf(over).status.recovery?.kind).toBe(kind);
});
