import { describe, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement";
import type { TicketDocumentRevision } from "../../coding/change/contracts";
import {
  formatTechnicalDesignHTML,
  type TechnicalDesignEditorState,
  validateTechnicalDesignForSave,
} from "./ticket-planning-state";
import {
  approvedDocument,
  documentChangedSinceImplementation,
  effectiveOpenReviewThreads,
  isActiveTurnState,
  resolveBuildStatus,
  resolveTicketRecoveryAction,
  resolveTicketSaveError,
  resolveTicketStatusView,
  technicalDesignStale,
} from "./ticket-section-state";
import {
  canShowReviewFeedback,
  createTicketWorkspaceActions,
  selectPrimaryHeaderActionId,
} from "./ticket-workspace-actions";
import {
  createTicketDraft,
  formatRequirementMarkdown,
  parseRequirementMarkdown,
  resolveTicketWorkflowSteps,
} from "./ticket-workspace-draft";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

const noop = () => {};
const BASE_SHA = "a".repeat(40);

const withRoot = <T>(fn: () => T): T =>
  createRoot((dispose) => {
    try {
      return fn();
    } finally {
      dispose();
    }
  });

const makeChange = (
  overrides: Partial<NonNullable<TicketWorkspaceProps["change"]>> = {},
): NonNullable<TicketWorkspaceProps["change"]> => ({
  id: "c-1",
  state: "active",
  baseSha: BASE_SHA,
  branchName: "kabiro/t-1",
  ...overrides,
});

const makeWorkspaceProps = (
  overrides: Partial<TicketWorkspaceProps> = {},
): TicketWorkspaceProps => ({
  current: {
    ticket: {
      id: "t-1",
      title: "Export invoices",
      description: "Customers need CSV exports.",
      state: "ready",
      version: 1,
    },
    revisions: [],
    documentRevisions: [],
    origin: null,
    followUps: [],
    technicalDesigns: [],
    technicalDesignPresent: false,
    technicalPlanningPending: false,
  },
  ticketReference: "BILL-1",
  latestRevision: { id: "rev-1", ordinal: 1, canonicalContent: "{}", contentDigest: "digest-1" },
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
  onAssignEpic: noop,
  drafts: new Map(),
  onInterview: noop,
  onFullPlanning: noop,
  onTechnicalPlanning: noop,
  onSaveDocument: async () => undefined,
  onConfirmRequirements: async () => undefined,
  clarificationAction: { label: "Ask AI to clarify", status: false },
  onFollowUp: noop,
  onOpenTicket: noop,
  onOpenEpic: noop,
  onTrash: noop,
  onRestore: noop,
  onImplement: noop,
  codingOptionsOpen: false,
  implementationAvailable: true,
  onStopImplementation: noop,
  onOpenIDE: noop,
  onOpenPreview: noop,
  onApproveDelivery: noop,
  onRetryReview: noop,
  onRetryPromotion: noop,
  onResumeChecks: noop,
  canDevelop: true,
  ...overrides,
});

const withTicket = (
  ticketOverrides: Partial<TicketWorkspaceProps["current"]["ticket"]>,
  extra: Partial<TicketWorkspaceProps> = {},
): Partial<TicketWorkspaceProps> => {
  const base = makeWorkspaceProps().current;
  return { ...extra, current: { ...base, ticket: { ...base.ticket, ...ticketOverrides } } };
};

const makeActions = (
  propOverrides: Partial<TicketWorkspaceProps> = {},
  ctrlOverrides: Partial<Parameters<typeof createTicketWorkspaceActions>[0]> = {},
) =>
  createTicketWorkspaceActions({
    props: makeWorkspaceProps(propOverrides),
    proposal: () => undefined,
    currentDocument: () => undefined,
    hasChanges: () => false,
    saving: () => false,
    technical: () => undefined,
    technicalDirty: () => false,
    openReviewThreads: () => undefined,
    reviewActions: () => undefined,
    onConfirmProposal: async () => {},
    ...ctrlOverrides,
  });

describe("ticket workspace actions", () => {
  test("selectPrimaryHeaderActionId enforces strict priority and state promotions", () => {
    const base = {
      ticketState: "ready" as const,
      continueTechnical: false,
      technicalPlanningPending: false,
    };
    const priority = ["restore", "confirm", "revision", "deliver", "follow-up"];
    let pool = [
      "epic",
      "interview",
      "implement",
      "follow-up",
      "deliver",
      "revision",
      "confirm",
      "restore",
    ].map((id) => ({ id }));
    for (const expected of priority) {
      expect(selectPrimaryHeaderActionId(pool, base)).toBe(expected);
      pool = pool.filter((a) => a.id !== expected);
    }
    expect(selectPrimaryHeaderActionId(pool, base)).toBe("implement");
    const withoutImplement = pool.filter((a) => a.id !== "implement");
    expect(
      selectPrimaryHeaderActionId(withoutImplement, {
        ...base,
        continueTechnical: true,
        technicalPlanningPending: true,
      }),
    ).toBe("interview");
    expect(selectPrimaryHeaderActionId(withoutImplement, base)).toBe("epic");
  });

  test.each<[string, Partial<TicketWorkspaceProps>, string[], boolean]>([
    ["ready ticket offers interview, plan, implement", {}, ["interview", "implement"], false],
    [
      "delivered change offers follow-up",
      { change: makeChange({ state: "delivered" }) },
      ["follow-up"],
      false,
    ],
    [
      "trashed ticket offers restore only",
      withTicket({ trashedAt: "2026-01-01T00:00:00Z" }),
      ["restore"],
      false,
    ],
    [
      "verified + passed review offers deliver",
      {
        change: makeChange({ implementationState: "committed" }),
        delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 0 },
      },
      ["deliver"],
      true,
    ],
  ])("header actions: %s", (_label, overrides, expectedIds, canDeliver) => {
    const actions = withRoot(() => makeActions(overrides));
    const ids = actions.headerActions().map((a) => a.id);
    for (const id of expectedIds) expect(ids).toContain(id);
    expect(actions.canDeliver()).toBe(canDeliver);
  });

  test("canShowReviewFeedback gates on candidate evidence", () => {
    expect(canShowReviewFeedback({ change: makeChange({ headSha: BASE_SHA }) })).toBe(true);
    expect(canShowReviewFeedback({ change: makeChange() })).toBe(false);
    expect(canShowReviewFeedback({ change: undefined })).toBe(false);
    expect(
      canShowReviewFeedback({ change: makeChange(), delivery: { openReviewThreads: 1 } }),
    ).toBe(true);
  });
});

describe("flat TicketStatusView, build status, and recovery actions", () => {
  const statusBase = (overrides: Partial<Parameters<typeof resolveTicketStatusView>[0]> = {}) =>
    resolveTicketStatusView({
      workspace: makeWorkspaceProps(),
      hasProposal: false,
      editing: false,
      hasChanges: false,
      saving: false,
      editorError: undefined,
      savedDocument: false,
      technical: undefined,
      technicalDirty: false,
      canInterview: true,
      implementationBusy: false,
      canDeliver: false,
      requirementsIncomplete: false,
      incompleteReason: "Incomplete",
      visibleDisabledReason: undefined,
      ...overrides,
    });

  test("derives saveFeedback, save errors, technical badge, and banners from flat status", () => {
    expect(statusBase({ hasProposal: true, editing: true, hasChanges: true }).saveFeedback).toBe(
      "proposal-private",
    );
    expect(statusBase({ saving: true }).saveFeedback).toBe("saving");
    expect(statusBase({ savedDocument: true }).saveFeedback).toBe("saved");

    expect(
      resolveTicketSaveError({
        editorError: undefined,
        conflict: false,
        saving: false,
        hasChanges: true,
        hasProposal: false,
        title: "T",
      }),
    ).toBeUndefined();
    expect(
      resolveTicketSaveError({
        editorError: "Changed elsewhere",
        conflict: true,
        saving: false,
        hasChanges: true,
        hasProposal: false,
        title: "T",
      }),
    ).toEqual({ kind: "conflict", message: "Changed elsewhere", saving: false });
    expect(
      resolveTicketSaveError({
        editorError: "Network error",
        conflict: false,
        saving: false,
        hasChanges: true,
        hasProposal: false,
        title: "T",
      }),
    ).toEqual({ kind: "retryable", message: "Network error", saving: false });

    expect(statusBase({ technicalDirty: true })).toMatchObject({
      technicalBadge: { labelKey: "tickets.badgeEditingDesign", live: false },
      banner: { actionable: true, hasActionReasonId: true },
    });

    const pendingWs = makeWorkspaceProps({
      planningBusy: false,
      clarificationAction: { label: "Klärung läuft", status: true, working: true },
    });
    pendingWs.current.technicalPlanningPending = true;
    const pendingStatus = statusBase({ workspace: pendingWs });
    expect(pendingStatus.technicalBadge).toEqual({
      labelKey: "tickets.badgeTechPlanningInProgress",
      live: true,
    });
    expect(pendingStatus.clarificationStatus).toBeUndefined();

    const idlePendingWs = makeWorkspaceProps();
    idlePendingWs.current.technicalPlanningPending = true;
    expect(statusBase({ workspace: idlePendingWs }).technicalBadge).toEqual({
      labelKey: "tickets.badgeDesignPending",
      live: false,
    });
  });

  test.each([
    [
      "starting workspace",
      {
        change: makeChange({ state: "starting", runtimeState: "starting" }),
        implementationBusy: true,
      },
      "workspace",
      "tickets.buildActivityStartingWorkspace",
    ],
    [
      "writing code",
      {
        change: makeChange({ implementationState: "working", buildTurnState: "running" }),
        implementationBusy: true,
      },
      "code",
      "tickets.buildActivityWritingCode",
    ],
    [
      "running checks",
      {
        change: makeChange({ implementationState: "committed" }),
        delivery: { verificationState: "running" },
        implementationBusy: false,
      },
      "checks",
      "tickets.buildActivityRunningChecks",
    ],
    [
      "running review",
      {
        change: makeChange({ implementationState: "committed" }),
        delivery: { verificationState: "succeeded", reviewState: "running" },
        implementationBusy: false,
      },
      "review",
      "tickets.buildActivityRunningReview",
    ],
  ] as const)("resolveBuildStatus: %s", (_label, opts, activePhase, activityKey) => {
    expect(resolveBuildStatus(opts)).toMatchObject({ activePhase, activityKey });
  });

  test.each([
    [
      "retry-promotion",
      {
        change: makeChange({ state: "delivering" }),
        delivery: { mergeState: "succeeded", promotionState: "failed", promotionId: "p-1" },
      },
      "retry-promotion",
    ],
    [
      "resume-checks",
      {
        change: makeChange(),
        delivery: { checksStopId: "stop-1" },
      },
      "resume-checks",
    ],
    [
      "retry-review",
      {
        change: makeChange(),
        delivery: { reviewState: "incomplete" },
      },
      "retry-review",
    ],
    [
      "coding-failed",
      { change: makeChange({ state: "failed", failure: "Branch error" }) },
      "coding-failed",
    ],
    [
      "checks-failed",
      {
        change: makeChange(),
        delivery: { verificationState: "failed", verificationSummary: "Tests failed" },
      },
      "checks-failed",
    ],
  ] as const)("resolveTicketRecoveryAction: %s", (_label, overrides, expectedKind) => {
    const recovery = resolveTicketRecoveryAction({
      workspace: makeWorkspaceProps(overrides),
      implementationBusy: false,
      canDeliver: false,
    });
    expect(recovery?.kind).toBe(expectedKind);
  });
});

describe("planning state, markdown, HTML citations, workflow steps, and drafts", () => {
  test("technical design validation, HTML citations, and staleness helpers", () => {
    const draft: TechnicalDesignContent = {
      context: "Service handles tickets.",
      proposedChanges: "Flatten ticket status view.",
      decisions: ["Pure status derivation"],
      assumptions: ["Selectors remain stable"],
      risks: ["Focus drift"],
      validation: [{ criterion: 1, check: "Run bun test" }],
      diagrams: [
        { title: "Flow", description: "Transitions", source: "@startuml\nA -> B\n@enduml" },
      ],
    };
    const editing: Extract<TechnicalDesignEditorState, { kind: "editing" }> = {
      kind: "editing",
      baseID: "rev-1",
      draft,
      error: "Fix field",
    };
    expect(validateTechnicalDesignForSave(editing, "rev-1").ok).toBe(true);
    expect(validateTechnicalDesignForSave(editing, "rev-2").ok).toBe(false);

    const html = formatTechnicalDesignHTML(
      "Update handler[^1] and keep `[^2]` plus <script>x</script>.",
      [
        {
          source: "code",
          id: "10000000-0000-4000-8000-000000000001",
          label: "Handler",
          path: "src/server.ts",
          commitSha: "3b576055abcdef0123456789abcdef0123456789",
          reference: 1,
        },
      ],
    );
    expect(html).toContain('class="inline-citation" data-citation="1"');
    expect(html).toContain("[^2]");
    expect(html).not.toContain("<script>");

    expect(technicalDesignStale({ requirementRevisionId: "r-1" }, "r-2")).toBe(true);
    expect(technicalDesignStale({ requirementRevisionId: "r-1" }, "r-1")).toBe(false);
    expect(effectiveOpenReviewThreads(undefined, 2)).toBe(2);
    expect(effectiveOpenReviewThreads(0, 2)).toBe(0);
    expect(isActiveTurnState("running")).toBe(true);
    expect(isActiveTurnState("completed")).toBe(false);
  });

  test("documentChangedSinceImplementation detects post-approval edits", () => {
    const doc = (overrides: Partial<TicketDocumentRevision>): TicketDocumentRevision => ({
      id: "doc-1",
      ordinal: 1,
      title: "T",
      description: "D",
      canonicalContent: "{}",
      contentDigest: "digest-1",
      requirementRevisionId: "rev-1",
      createdAt: "2026-01-01T10:00:00Z",
      ...overrides,
    });
    const d1 = doc({ id: "doc-1", ordinal: 1, createdAt: "2026-01-01T10:00:00Z" });
    const d2 = doc({ id: "doc-2", ordinal: 2, title: "T2", createdAt: "2026-01-01T12:00:00Z" });
    expect(
      approvedDocument([d2, d1], { id: "rev-1", approvedAt: "2026-01-01T11:00:00Z" })?.id,
    ).toBe("doc-1");
    expect(
      documentChangedSinceImplementation([d2, d1], {
        id: "rev-1",
        approvedAt: "2026-01-01T11:00:00Z",
      }),
    ).toBe(true);
    expect(
      documentChangedSinceImplementation([d1], { id: "rev-1", approvedAt: "2026-01-01T11:00:00Z" }),
    ).toBe(false);
  });

  test.each([
    [
      "English spec headings",
      "Intro.\n\n## Acceptance criteria\n\n- [ ] Fast load\n\n## Out of scope\n\n- No PDF",
      { summary: "Intro.", acceptanceCriteria: ["Fast load"], nonGoals: ["No PDF"] },
    ],
    [
      "German spec headings",
      "Beschreibung.\n\n## Akzeptanzkriterien\n\n- [ ] Schnell\n\n## Nicht im Umfang\n\n- Kein PDF",
      { summary: "Beschreibung.", acceptanceCriteria: ["Schnell"], nonGoals: ["Kein PDF"] },
    ],
  ])("requirement markdown round-trip: %s", (_label, md, expected) => {
    expect(parseRequirementMarkdown(md, { includeStandaloneCheckboxes: false })).toEqual(expected);
    const formatted = formatRequirementMarkdown(expected);
    expect(parseRequirementMarkdown(formatted, { includeStandaloneCheckboxes: false })).toEqual(
      expected,
    );
  });

  test.each<
    [
      string,
      Partial<TicketWorkspaceProps>,
      boolean,
      "ideas" | "requirements" | "implementation" | "review" | "delivered" | undefined,
    ]
  >([
    [
      "inbox without revision -> ideas",
      withTicket({ state: "inbox" }, { latestRevision: undefined }),
      false,
      "ideas",
    ],
    ["ready ticket -> requirements", withTicket({ state: "ready" }), false, "requirements"],
    [
      "active build -> implementation",
      { change: makeChange({ implementationState: "working" }) },
      true,
      "implementation",
    ],
    [
      "committed change -> review",
      { change: makeChange({ implementationState: "committed" }) },
      false,
      "review",
    ],
    [
      "delivered change -> delivered",
      { change: makeChange({ state: "delivered" }) },
      false,
      "delivered",
    ],
    ["cancelled ticket -> hidden", withTicket({ state: "cancelled" }), false, undefined],
  ])("resolveTicketWorkflowSteps: %s", (_label, overrides, busy, currentId) => {
    const steps = resolveTicketWorkflowSteps({
      workspace: makeWorkspaceProps(overrides),
      implementationBusy: busy,
    });
    expect(steps?.find((s) => s.state === "current")?.id).toBe(currentId);
  });

  test("createTicketDraft tracks dirty state and retains edits on cleanup", () => {
    const drafts = new Map();
    createRoot((dispose) => {
      const ctrl = createTicketDraft({ props: makeWorkspaceProps({ drafts }) });
      expect(ctrl.editing()).toBe(false);
      ctrl.beginEditing();
      ctrl.setTitle("Updated title");
      expect(ctrl.editing()).toBe(true);
      expect(ctrl.hasChanges()).toBe(true);
      dispose();
    });
    expect(drafts.get("t-1")?.title).toBe("Updated title");
  });
});
