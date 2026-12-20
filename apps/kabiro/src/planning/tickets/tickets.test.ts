import { expect, test } from "bun:test";
import { createRoot } from "solid-js";
import type { TicketDocumentRevision } from "../../coding/change/contracts";
import * as state from "./ticket-section-state";
import { formatTechnicalDesignHTML } from "./technical-design-html";
import { validateTechnicalDesignForSave } from "./ticket-section-state";
import {
  canShowReviewFeedback,
  createTicketWorkspaceActions,
  selectPrimaryHeaderActionId,
} from "./ticket-workspace-actions";
import {
  createTicketDraft,
  formatRequirementMarkdown,
  parseRequirementMarkdown,
} from "./ticket-workspace-draft";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

const noop = () => {};
const falsy = () => false;
const undef = () => undefined;
const SHA = "a".repeat(40);
const NOOPS = Object.fromEntries(
  "onAssignEpic,onInterview,onFullPlanning,onTechnicalPlanning,onFollowUp,onOpenTicket,onOpenEpic,onTrash,onRestore,onImplement,onStopImplementation,onOpenIDE,onOpenPreview,onApproveDelivery,onRetryReview,onRetryPromotion,onResumeChecks"
    .split(",")
    .map((k) => [k, noop]),
);
const ch = (over: Partial<NonNullable<TicketWorkspaceProps["change"]>> = {}) => ({
  id: "c-1",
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
    clarificationAction: { label: "Clarify", status: false },
    implementationAvailable: true,
    canDevelop: true,
    onSaveDocument: async () => undefined,
    onConfirmRequirements: async () => undefined,
    ...NOOPS,
    ...over,
  }) as TicketWorkspaceProps;
const withTicket = (
  tk: Partial<TicketWorkspaceProps["current"]["ticket"]>,
  extra: Partial<TicketWorkspaceProps> = {},
) => {
  const base = makeWs().current;
  return { ...extra, current: { ...base, ticket: { ...base.ticket, ...tk } } };
};

const statusOf = (over: Partial<state.DeriveTicketViewInput> = {}) =>
  state.deriveTicketViewState({
    workspace: makeWs(),
    hasProposal: false,
    editing: false,
    hasChanges: false,
    saving: false,
    editorError: undefined,
    savedDocument: false,
    technical: undefined,
    technicalDirty: false,
    incompleteReason: "Incomplete",
    visibleDisabledReason: undefined,
    ...over,
  }).status;

test("ticket actions, status, recovery, markdown, workflow steps, and drafts", () => {
  const [base, ids] = [
    { ticketState: "ready" as const, continueTechnical: false, technicalPlanningPending: false },
    ["restore", "confirm", "revision", "deliver", "follow-up", "implement"],
  ];
  let pool = ["epic", "interview", ...ids].reverse().map((id) => ({ id }));
  for (const id of ids) {
    expect(selectPrimaryHeaderActionId(pool, base)).toBe(id);
    pool = pool.filter((a) => a.id !== id);
  }
  expect([
    selectPrimaryHeaderActionId(pool, {
      ...base,
      continueTechnical: true,
    }),
    canShowReviewFeedback({ change: ch({ headSha: SHA }) }),
    canShowReviewFeedback({ change: ch() }),
    canShowReviewFeedback({ change: ch(), delivery: { openReviewThreads: 1 } }),
  ]).toEqual(["interview", true, false, true]);

  for (const [over, expectedIds, canDeliver, primaryId] of [
    [{}, ["interview", "implement"], false, "implement"],
    [{ latestRevision: undefined }, ["interview"], false, "interview"],
    [{ change: ch({ state: "delivered" }) }, ["follow-up"], false, "follow-up"],
    [withTicket({ trashedAt: "2026-01-01T00:00:00Z" }), ["restore"], false, "restore"],
    [
      {
        change: ch({ implementationState: "committed" }),
        delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 0 },
      },
      ["deliver"],
      true,
      "deliver",
    ],
  ] as Array<[Partial<TicketWorkspaceProps>, string[], boolean, string]>) {
    createRoot((dispose) => {
      const a = createTicketWorkspaceActions({
        props: makeWs(over),
        proposal: undef,
        currentDocument: undef,
        hasChanges: falsy,
        saving: falsy,
        technical: undef,
        technicalDirty: falsy,
        openReviewThreads: undef,
        reviewActions: undef,
        onConfirmProposal: async () => {},
      });
      expect([
        expectedIds.every((id) => a.headerActions().some((x) => x.id === id)),
        a.canDeliver(),
        a.chromePrimaryAction()?.id,
      ]).toEqual([true, canDeliver, primaryId]);
      dispose();
    });
  }
  createRoot((dispose) => {
    const revActions = createTicketWorkspaceActions({
      props: makeWs({
        change: ch({ implementationState: "committed" }),
        delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 2 },
      }),
      proposal: undef,
      currentDocument: undef,
      hasChanges: falsy,
      saving: falsy,
      technical: undef,
      technicalDirty: falsy,
      openReviewThreads: () => 2,
      reviewActions: () => ({
        revision: { count: 2, disabled: false, sending: false, request: noop },
        reload: noop,
      }),
      onConfirmProposal: async () => {},
    });
    expect(revActions.chromePrimaryAction()?.id).toBe("revision");
    const contributorReady = createTicketWorkspaceActions({
      props: makeWs({
        canDevelop: false,
        change: ch({ implementationState: "committed" }),
        delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 0 },
      }),
      proposal: undef,
      currentDocument: undef,
      hasChanges: falsy,
      saving: falsy,
      technical: undef,
      technicalDirty: falsy,
      openReviewThreads: () => 0,
      reviewActions: undef,
      onConfirmProposal: async () => {},
    });
    expect([
      contributorReady.chromePrimaryAction(),
      contributorReady.waitingForDeveloperPublish(),
    ]).toEqual([undefined, true]);
    dispose();
  });

  const pendingWs = makeWs({
    planningBusy: false,
    clarificationAction: { label: "Run", status: true, working: true },
  });
  pendingWs.current.technicalPlanningPending = true;
  const ps = statusOf({ workspace: pendingWs });
  const draft = {
    context: "S.",
    proposedChanges: "F.",
    decisions: ["P"],
    assumptions: ["S"],
    risks: ["D"],
    validation: [{ criterion: 1, check: "test" }],
  };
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
  const doc = (over: Partial<TicketDocumentRevision>): TicketDocumentRevision => ({
    id: "doc-1",
    ordinal: 1,
    title: "T",
    description: "D",
    canonicalContent: "{}",
    contentDigest: "d1",
    requirementRevisionId: "rev-1",
    createdAt: "2026-01-01T10:00:00Z",
    ...over,
  });
  const [d1, d2] = [
    doc({}),
    doc({ id: "doc-2", ordinal: 2, title: "T2", createdAt: "2026-01-01T12:00:00Z" }),
  ];
  const impl = { id: "rev-1", approvedAt: "2026-01-01T11:00:00Z" };
  expect([
    statusOf({ hasProposal: true, editing: true, hasChanges: true }).saveFeedback,
    statusOf({ saving: true }).saveFeedback,
    statusOf({ savedDocument: true }).saveFeedback,
    state.resolveTicketSaveError({
      editorError: "X",
      conflict: true,
      saving: false,
      hasChanges: true,
      hasProposal: false,
      title: "T",
    })?.kind,
    state.resolveTicketSaveError({
      editorError: "N",
      conflict: false,
      saving: false,
      hasChanges: true,
      hasProposal: false,
      title: "T",
    })?.kind,
    ps.technicalBadge?.labelKey,
    ps.technicalBadge?.live,
    ps.clarificationStatus,
    validateTechnicalDesignForSave({ kind: "editing", baseID: "r1", draft, error: "x" }, "r1").ok,
    validateTechnicalDesignForSave({ kind: "editing", baseID: "r1", draft, error: "x" }, "r2").ok,
    html.includes('data-citation="1"'),
    html.includes("[^2]"),
    html.includes("<script>"),
    state.technicalDesignStale({ requirementRevisionId: "r-1" }, "r-2"),
    state.effectiveOpenReviewThreads(undefined, 2),
    state.effectiveOpenReviewThreads(0, 2),
    state.isActiveTurnState("running"),
    state.documentChangedSinceImplementation([d2, d1], impl),
    state.documentChangedSinceImplementation([d1], impl),
  ]).toEqual([
    "proposal-private",
    "saving",
    "saved",
    "conflict",
    "retryable",
    "tickets.badgeTechPlanningInProgress",
    true,
    undefined,
    true,
    false,
    true,
    true,
    false,
    true,
    2,
    0,
    true,
    true,
    false,
  ]);
  expect(statusOf({ technicalDirty: true })).toMatchObject({
    technicalBadge: { labelKey: "tickets.badgeEditingDesign", live: false },
    banner: { actionable: true },
  });

  const drafts = new Map();
  createRoot((dispose) => {
    const ctrl = createTicketDraft({ props: makeWs({ drafts }) });
    ctrl.beginEditing();
    ctrl.setTitle("Updated");
    expect([ctrl.editing(), ctrl.hasChanges()]).toEqual([true, true]);
    dispose();
  });
  expect(drafts.get("t-1")?.title).toBe("Updated");

  const buildCases: Array<[string, Partial<TicketWorkspaceProps>, boolean, string]> = [
    [
      "workspace",
      { change: ch({ state: "starting", runtimeState: "starting" }) },
      true,
      "tickets.buildActivityStartingWorkspace",
    ],
    [
      "code",
      { change: ch({ implementationState: "working", buildTurnState: "running" }) },
      true,
      "tickets.buildActivityWritingCode",
    ],
    [
      "checks",
      {
        change: ch({ implementationState: "committed" }),
        delivery: { verificationState: "running" },
      },
      false,
      "tickets.buildActivityRunningChecks",
    ],
    [
      "review",
      {
        change: ch({ implementationState: "committed" }),
        delivery: { verificationState: "succeeded", reviewState: "running" },
      },
      false,
      "tickets.buildActivityRunningReview",
    ],
  ];
  for (const [activePhase, over, buildInProgress, activityKey] of buildCases)
    expect(statusOf({ workspace: makeWs({ ...over, buildInProgress }) }).buildStatus).toMatchObject(
      {
        activePhase,
        activityKey,
      },
    );

  for (const [kind, over] of [
    [
      "retry-promotion",
      {
        change: ch({ state: "delivering" }),
        delivery: { mergeState: "succeeded", promotionState: "failed", promotionId: "p-1" },
      },
    ],
    ["resume-checks", { change: ch(), delivery: { checksStopId: "stop-1" } }],
    ["retry-review", { change: ch(), delivery: { reviewState: "incomplete" } }],
    ["coding-failed", { change: ch({ state: "failed", failure: "Branch error" }) }],
    [
      "checks-failed",
      {
        change: ch(),
        delivery: { verificationState: "failed", verificationSummary: "Tests failed" },
      },
    ],
  ] as Array<[string, Partial<TicketWorkspaceProps>]>)
    expect<string | undefined>(statusOf({ workspace: makeWs(over) }).recovery?.kind).toBe(kind);

  const mdCases: Array<
    [string, { summary: string; acceptanceCriteria: string[]; nonGoals: string[] }]
  > = [
    [
      "Intro.\n\n## Acceptance criteria\n\n- [ ] Fast\n\n## Out of scope\n\n- No PDF",
      { summary: "Intro.", acceptanceCriteria: ["Fast"], nonGoals: ["No PDF"] },
    ],
    [
      "Text.\n\n## Akzeptanzkriterien\n\n- [ ] Schnell\n\n## Nicht im Umfang\n\n- Kein PDF",
      { summary: "Text.", acceptanceCriteria: ["Schnell"], nonGoals: ["Kein PDF"] },
    ],
  ];
  for (const [md, exp] of mdCases) {
    expect(parseRequirementMarkdown(md, { includeStandaloneCheckboxes: false })).toEqual(exp);
    expect(
      parseRequirementMarkdown(formatRequirementMarkdown(exp), {
        includeStandaloneCheckboxes: false,
      }),
    ).toEqual(exp);
  }

  for (const [over, busy, expectedKey] of [
    [withTicket({ state: "inbox" }, { latestRevision: undefined }), false, "common.ideas"],
    [withTicket({ state: "ready" }), false, "common.specs"],
    [{ change: ch({ implementationState: "working" }) }, true, "common.building"],
    [{ change: ch({ implementationState: "committed" }) }, false, "common.review"],
    [{ change: ch({ state: "delivered" }) }, false, "common.published"],
    [withTicket({ state: "cancelled" }), false, undefined],
  ] as Array<[Partial<TicketWorkspaceProps>, boolean, string | undefined]>) {
    const phase = state.resolveTicketPhase(makeWs({ ...over, buildInProgress: busy }));
    expect<string | undefined>(state.resolveTicketStageLabelKey(phase.stage)).toBe(expectedKey);
  }
});

test.each([
  [
    "empty ticket interviewing",
    { hasRevision: false, hasProposal: false, hasChange: false, interviewActive: true, body: "" },
    true,
  ],
  [
    "short seed interviewing",
    {
      hasRevision: false,
      hasProposal: false,
      hasChange: false,
      interviewActive: true,
      body: "Add dark mode toggle",
    },
    true,
  ],
  [
    "long body interviewing",
    {
      hasRevision: false,
      hasProposal: false,
      hasChange: false,
      interviewActive: true,
      body: "A".repeat(120),
    },
    false,
  ],
  [
    "list body interviewing",
    {
      hasRevision: false,
      hasProposal: false,
      hasChange: false,
      interviewActive: true,
      body: "- Item one\n- Item two",
    },
    false,
  ],
  [
    "structured spec interviewing",
    {
      hasRevision: false,
      hasProposal: false,
      hasChange: false,
      interviewActive: true,
      body: "Intro\n\n## Acceptance criteria\n- Works",
    },
    false,
  ],
  [
    "proposal ready",
    { hasRevision: false, hasProposal: true, hasChange: false, interviewActive: true, body: "" },
    false,
  ],
  [
    "change active",
    { hasRevision: false, hasProposal: false, hasChange: true, interviewActive: true, body: "" },
    false,
  ],
  [
    "saved revision exists",
    { hasRevision: true, hasProposal: false, hasChange: false, interviewActive: true, body: "" },
    false,
  ],
  [
    "not interviewing",
    { hasRevision: false, hasProposal: false, hasChange: false, interviewActive: false, body: "" },
    false,
  ],
] as const)("sparse interview mode: %s", (_label, input, expected) => {
  expect(state.isSparseInterviewMode(input)).toBe(expected);
});

test("extractBuildLog filters noise, moves re-edited files to end, and summarizes milestones", () => {
  const log = state.extractBuildLog([
    {
      id: "m1",
      role: "tool",
      text: "Read src/app.ts",
      at: 1,
      activity: { name: "read", status: "completed", navigation: { path: "src/app.ts" } },
    },
    {
      id: "m2",
      role: "tool",
      text: "Grep foo",
      at: 2,
      activity: { name: "grep", status: "completed" },
    },
    {
      id: "m3",
      role: "tool",
      text: "Edit src/planning/tickets/ticket-workspace.tsx",
      at: 3,
      activity: {
        name: "edit",
        status: "completed",
        navigation: { path: "apps/kabiro/src/planning/tickets/ticket-workspace.tsx" },
      },
    },
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `cmd-${i}`,
      role: "tool" as const,
      text: `bun test suite-${i}`,
      at: 10 + i,
      activity: { name: "bash", status: "completed" as const },
    })),
    {
      id: "m4",
      role: "tool",
      text: "Edit src/planning/tickets/ticket-workspace.tsx",
      at: 20,
      activity: {
        name: "edit",
        status: "running",
        navigation: { path: "apps/kabiro/src/planning/tickets/ticket-workspace.tsx" },
      },
    },
    {
      id: "m4b",
      role: "tool",
      text: "Write README.md",
      at: 21,
      activity: { name: "write", status: "completed" },
    },
    {
      id: "m5",
      role: "tool",
      text: "bun test",
      at: 22,
      activity: { name: "bash", status: "error" },
    },
    {
      id: "m6",
      role: "assistant",
      text: "Updated the workspace layout. Next checking tests.",
      at: 23,
    },
  ]);

  expect(log.editedFilesCount).toBe(2);
  expect(log.entries).toHaveLength(8);
  expect(log.entries.slice(-4)).toEqual([
    {
      id: "m4",
      kind: "edit",
      label: "ticket-workspace.tsx",
      detail: "planning/tickets",
      status: "running",
    },
    { id: "m4b", kind: "edit", label: "Write README.md", status: "done" },
    { id: "m5", kind: "command", label: "bun test", status: "error" },
    { id: "m6", kind: "milestone", label: "Updated the workspace layout.", status: "done" },
  ]);
});

test("suppresses premature disabled Build action and incomplete banner while actively interviewing", () => {
  expect(
    statusOf({
      workspace: makeWs({ latestRevision: undefined, interviewActive: true }),
    }).banner,
  ).toBeUndefined();
  expect(
    statusOf({
      workspace: makeWs({
        change: ch({ implementationState: "committed" }),
        delivery: {
          verificationState: "running",
          actionRunUrl: "https://git.example/runs/42",
        },
      }),
    }).buildStatus?.actionRunUrl,
  ).toBeTruthy();
  createRoot((dispose) => {
    const actions = createTicketWorkspaceActions({
      props: makeWs({ latestRevision: undefined, interviewActive: true }),
      proposal: undef,
      currentDocument: undef,
      hasChanges: falsy,
      saving: falsy,
      technical: undef,
      technicalDirty: falsy,
      openReviewThreads: undef,
      reviewActions: undef,
      onConfirmProposal: async () => {},
    });
    expect(actions.headerActions().some((a) => a.id === "implement")).toBe(false);
    dispose();
  });

  createRoot((dispose) => {
    const actions = createTicketWorkspaceActions({
      props: makeWs({
        change: ch({ implementationState: "committed", headSha: SHA }),
        delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 1 },
      }),
      proposal: undef,
      currentDocument: undef,
      hasChanges: falsy,
      saving: falsy,
      technical: undef,
      technicalDirty: falsy,
      openReviewThreads: () => 1,
      reviewActions: () => ({
        revision: { count: 1, disabled: false, sending: false, request: noop },
        reload: noop,
      }),
      onConfirmProposal: async () => {},
    });
    expect(actions.chromeUtilityActions().map((a) => a.id)).toEqual(["ide"]);
    expect(actions.chromePrimaryAction()?.id).toBe("revision");
    expect(actions.secondaryMenuActions().some((a) => a.id === "revision" || a.id === "ide")).toBe(
      false,
    );
    dispose();
  });
});
