import { expect, test } from "bun:test";
import { createRoot } from "solid-js";
import { formatTechnicalDesignHTML } from "./technical-design-html";
import * as state from "./ticket-section-state";
import {
  createTicketDraft,
  formatRequirementMarkdown,
  parseRequirementMarkdown,
} from "./ticket-workspace-draft";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

const [noop, SHA] = [() => {}, "a".repeat(40)];
const NOOPS = Object.fromEntries(
  "onAssignEpic,onInterview,onFullPlanning,onTechnicalPlanning,onFollowUp,onOpenTicket,onOpenEpic,onTrash,onRestore,onImplement,onStopImplementation,onOpenIDE,onOpenPreview,onApproveDelivery,onRetryReview,onResumeChecks"
    .split(",")
    .map((k) => [k, noop]),
);
const ch = (over: Partial<NonNullable<TicketWorkspaceProps["change"]>> = {}) => ({
  id: "c-1",
  projectId: "p-1",
  state: "active" as const,
  baseSha: SHA,
  branchName: "kabiro/t-1",
  ...over,
});
const makeWs = (over: Partial<TicketWorkspaceProps> = {}): TicketWorkspaceProps =>
  ({
    current: {
      ticket: { id: "t-1", title: "Export", description: "CSV.", state: "ready", version: 1 },
      documentRevisions: [],
      origin: null,
      followUps: [],
      technicalDesigns: [],
      technicalDesignPresent: false,
      technicalPlanningPending: false,
    },
    ticketReference: "BILL-1",
    latestRevision: { id: "rev-1", ordinal: 1, canonicalContent: "{}", contentDigest: "d-1" },
    pending: false,
    epics: [],
    dependencies: {
      prerequisites: [],
      candidates: [],
      admitted: false,
      pending: false,
      onOpen: noop,
      onAdd: async () => false,
      onRemove: noop,
    },
    drafts: new Map(),
    clarificationAction: { label: "Ask AI to clarify", status: false },
    implementationAvailable: true,
    canDevelop: true,
    onSaveDocument: async () => undefined,
    onConfirmRequirements: async () => undefined,
    ...NOOPS,
    ...over,
  }) as TicketWorkspaceProps;

const modelOf = (over: Partial<state.DeriveTicketModelInput> = {}) =>
  state.deriveTicketModel({
    workspace: makeWs(),
    proposal: undefined,
    currentDocument: undefined,
    editing: false,
    hasChanges: false,
    saving: false,
    editorError: undefined,
    savedDocument: false,
    technical: undefined,
    technicalDirty: false,
    openReviewThreads: undefined,
    reviewActions: undefined,
    onConfirmProposal: async () => {},
    ...over,
  });

test("ticket model, actions, status, recovery, markdown, stages, and drafts", () => {
  const ids = ["restore", "confirm", "revision", "deliver", "follow-up", "implement"];
  let pool = ["epic", "interview", ...ids].reverse().map((id) => ({ id }));
  for (const id of ids) {
    expect(
      state.selectPrimaryHeaderActionId(pool, { ticketState: "ready", continueTechnical: false }),
    ).toBe(id);
    pool = pool.filter((a) => a.id !== id);
  }
  expect([
    state.selectPrimaryHeaderActionId(pool, { ticketState: "ready", continueTechnical: true }),
    state.canShowReviewFeedback({ change: ch({ headSha: SHA }) }),
    state.canShowReviewFeedback({ change: ch() }),
    state.canShowReviewFeedback({ change: ch(), delivery: { openReviewThreads: 1 } }),
  ]).toEqual(["interview", true, false, true]);

  for (const [over, exp, canDeliver, primary] of [
    [{}, ["interview", "implement"], false, "implement"],
    [{ latestRevision: undefined }, ["interview"], false, "interview"],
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
  ] as Array<[Partial<TicketWorkspaceProps>, string[], boolean, string]>) {
    const m = modelOf({ workspace: makeWs(over) });
    const all = [m.chromePrimaryAction?.id, ...m.secondaryMenuActions.map((x) => x.id)];
    expect([exp.every((id) => all.includes(id)), m.canDeliver, m.chromePrimaryAction?.id]).toEqual([
      true,
      canDeliver,
      primary,
    ]);
  }

  const revM = modelOf({
    workspace: makeWs({
      change: ch({ headSha: SHA }),
      delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 2 },
    }),
    openReviewThreads: 2,
    reviewActions: {
      revision: { count: 2, disabled: false, sending: false, request: noop },
      reload: noop,
    },
  });
  expect([revM.secondaryMenuActions.map((x) => x.id), revM.chromePrimaryAction?.id]).toEqual([
    ["ide"],
    "revision",
  ]);

  const waitM = modelOf({
    workspace: makeWs({
      canDevelop: false,
      change: ch({ headSha: SHA }),
      delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 0 },
    }),
    openReviewThreads: 0,
  });
  expect([waitM.chromePrimaryAction, waitM.waitingForDeveloperPublish]).toEqual([undefined, true]);

  const html = formatTechnicalDesignHTML("Handler[^1] `[^2]` <script>x</script>", [
    {
      source: "code",
      id: "10000000-0000-4000-8000-000000000001",
      label: "H",
      path: "src/s.ts",
      commitSha: SHA,
      reference: 1,
    },
  ]);
  const td = {
    context: "S.",
    proposedChanges: "F.",
    decisions: ["P"],
    assumptions: ["S"],
    risks: ["D"],
    validation: [{ criterion: 1, check: "t" }],
  };
  expect([
    modelOf({
      proposal: {
        base: { version: 1, title: "T", description: "D" },
        content: { summary: "", acceptanceCriteria: [], nonGoals: [] },
      } as never,
      editing: true,
      hasChanges: true,
    }).status.saveFeedback,
    modelOf({ saving: true }).status.saveFeedback,
    state.resolveTicketSaveError({
      editorError: "X",
      conflict: true,
      saving: false,
      hasChanges: true,
      hasProposal: false,
      title: "T",
    })?.kind,
    state.validateTechnicalDesignForSave({ kind: "editing", baseID: "r1", draft: td }, "r1").ok,
    state.validateTechnicalDesignForSave({ kind: "editing", baseID: "r1", draft: td }, "r2").ok,
    html.includes('data-citation="1"'),
    html.includes("<script>"),
    state.technicalDesignStale({ requirementRevisionId: "r-1" }, "r-2"),
    state.isActiveTurnState("running"),
    state.documentChangedSinceImplementation(
      {
        title: "T2",
        description: "D",
        currentContent: "{}",
        updatedAt: "2026-01-01T12:00:00Z",
      },
      {
        title: "T",
        description: "D",
        canonicalContent: "{}",
        approvedAt: "2026-01-01T11:00:00Z",
      },
    ),
    state.isSparseInterviewMode({
      hasRevision: false,
      hasProposal: false,
      hasChange: false,
      interviewActive: true,
      body: "",
    }),
    state.isSparseInterviewMode({
      hasRevision: false,
      hasProposal: false,
      hasChange: false,
      interviewActive: true,
      body: "- Item",
    }),
  ]).toEqual([
    "proposal-private",
    "saving",
    "conflict",
    true,
    false,
    true,
    false,
    true,
    true,
    true,
    true,
    false,
  ]);

  const drafts = new Map();
  createRoot((dispose) => {
    const ctrl = createTicketDraft({
      props: makeWs({
        drafts,
        current: {
          ...makeWs().current,
          ticket: {
            ...makeWs().current.ticket,
            currentContent: JSON.stringify({
              summary: "Saved draft.",
              acceptanceCriteria: [],
              nonGoals: ["No PDF"],
            }),
          },
        },
      }),
    });
    expect(ctrl.bodyMarkdown()).toContain("No PDF");
    ctrl.beginEditing();
    ctrl.setTitle("Updated");
    expect([ctrl.editing(), ctrl.hasChanges()]).toEqual([true, true]);
    dispose();
  });
  expect(drafts.get("t-1")?.title).toBe("Updated");
  expect(
    modelOf({
      workspace: makeWs({
        current: {
          ...makeWs().current,
          ticket: {
            ...makeWs().current.ticket,
            currentContent: JSON.stringify({
              summary: "Incomplete.",
              acceptanceCriteria: [],
              nonGoals: [],
            }),
          },
        },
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
  ] as Array<[string, Partial<TicketWorkspaceProps>]>)
    expect<string | undefined>(modelOf({ workspace: makeWs(over) }).status.recovery?.kind).toBe(
      kind,
    );
});
