import { describe, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import { parseInitialRequirementMarkdown } from "#db/ticket-authoring";
import type { TechnicalDesignContent } from "#domain/requirement";
import type { TicketDocumentRevision } from "../../coding/change/contracts";
import { filterDocumentBlocks } from "../editor/document-model";
import {
  activeTechnicalDesignState,
  appendEmptyDiagram,
  formatTechnicalDesignHTML,
  initialTechnicalDesignEditorState,
  isTechnicalDesignEditing,
  isTechnicalDesignSaving,
  removeDiagramAt,
  type TechnicalDesignEditorState,
  technicalDesignError,
  updateDiagramAt,
  updateValidationCheck,
  validateTechnicalDesignForSave,
} from "./ticket-planning-state";
import {
  approvedDocument,
  documentChangedSinceImplementation,
  effectiveOpenReviewThreads,
  formatAgentEvalGateLine,
  hasSuppressedTicketCheckAlert,
  isActiveTurnState,
  localizePromotionState,
  resolveBuildStatus,
  resolveHeaderPlanningBadges,
  resolveTicketActivityNotice,
  resolveTicketProgressBanner,
  resolveTicketRecoveryAction,
  resolveTicketSaveError,
  resolveTicketSaveFeedback,
  resolveTicketTechnicalBadge,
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
import { getTicketSlashItems } from "./ticket-workspace-slash";
import type { TicketWorkspaceProps } from "./ticket-workspace-types";

const noop = () => {};

function makeWorkspaceProps(overrides: Partial<TicketWorkspaceProps> = {}): TicketWorkspaceProps {
  return {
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
    onCodingOptions: noop,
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
  };
}

function makeActions(
  propOverrides: Partial<TicketWorkspaceProps> = {},
  ctrlOverrides: Partial<Parameters<typeof createTicketWorkspaceActions>[0]> = {},
) {
  return createTicketWorkspaceActions({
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
}

describe("ticket workspace actions", () => {
  test("selectPrimaryHeaderActionId enforces strict priority and state-specific promotions", () => {
    const ctx = {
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
      expect(selectPrimaryHeaderActionId(pool, ctx)).toBe(expected);
      pool = pool.filter((a) => a.id !== expected);
    }

    expect(
      selectPrimaryHeaderActionId([{ id: "interview" }, { id: "implement" }], {
        ...ctx,
        continueTechnical: true,
        technicalPlanningPending: true,
      }),
    ).toBe("implement");
    expect(
      selectPrimaryHeaderActionId([{ id: "interview" }, { id: "implement" }], {
        ...ctx,
        technicalPlanningPending: true,
      }),
    ).toBe("implement");
    expect(
      selectPrimaryHeaderActionId([{ id: "interview" }], {
        ...ctx,
        continueTechnical: true,
        technicalPlanningPending: true,
      }),
    ).toBe("interview");
    expect(
      selectPrimaryHeaderActionId([{ id: "interview" }], { ...ctx, ticketState: "inbox" }),
    ).toBe("interview");
    expect(
      selectPrimaryHeaderActionId([{ id: "interview" }], { ...ctx, ticketState: "backlog" }),
    ).toBe("interview");
    expect(selectPrimaryHeaderActionId([{ id: "epic" }], ctx)).toBe("epic");
  });

  test("createTicketWorkspaceActions keeps header bar clean of stop/retry buttons while preserving IDE visibility, single primary, and non-blocking technical planning", () => {
    createRoot((dispose) => {
      try {
        const busy = makeActions({
          change: {
            id: "chg-1",
            state: "active",
            baseSha: "a".repeat(40),
            branchName: "kabiro/t-1",
            implementationState: "working",
            buildTurnState: "running",
          },
        }).headerActions();
        expect(busy.some((a) => a.id === "stop")).toBe(false);
        expect(busy.filter((a) => a.primary)).toHaveLength(0);
        expect(busy.some((a) => a.id === "ide")).toBe(true);

        const delivering = makeActions({
          change: {
            id: "chg-2",
            state: "delivering",
            baseSha: "a".repeat(40),
            branchName: "kabiro/t-1",
            implementationState: "committed",
          },
        }).headerActions();
        expect(delivering.some((a) => a.id === "ide")).toBe(false);

        const multiRecovery = makeActions(
          {
            change: {
              id: "chg-3",
              state: "active",
              baseSha: "a".repeat(40),
              branchName: "kabiro/t-1",
              implementationState: "committed",
            },
            delivery: {
              verificationState: "failed",
              checksStopId: "stop-1",
              reviewState: "incomplete",
            },
          },
          {
            openReviewThreads: () => 2,
            reviewActions: () => ({
              addFeedback: noop,
              reload: noop,
              revision: { count: 2, sending: false, disabled: false, request: noop },
            }),
          },
        ).headerActions();
        expect(multiRecovery.some((a) => a.id === "resume-checks")).toBe(false);
        expect(multiRecovery.some((a) => a.id === "retry-review")).toBe(false);
        expect(multiRecovery.filter((a) => a.primary).map((a) => a.id)).toEqual(["revision"]);

        const pendingTechCurrent = {
          ...makeWorkspaceProps().current,
          technicalPlanningPending: true,
        };
        const nonBlocking = makeActions({ current: pendingTechCurrent }).headerActions();
        expect(nonBlocking.find((a) => a.id === "implement")).toMatchObject({
          primary: true,
          disabled: false,
        });
        const continueTech = nonBlocking.find((a) => a.id === "interview");
        expect(continueTech).toMatchObject({
          label: "Continue technical planning",
          disabled: false,
        });
        expect(continueTech?.primary).toBeUndefined();

        const dirty = makeActions({ current: pendingTechCurrent }, { technicalDirty: () => true });
        expect(dirty.implementationDisabled()).toBe(true);
        expect(dirty.visibleDisabledReason()).toBe("Save or discard your technical design edits.");

        const activePlan = makeActions({ current: pendingTechCurrent, planningBusy: true });
        expect(activePlan.implementationDisabled()).toBe(true);
        expect(activePlan.visibleDisabledReason()).toBe("Wait for planning to finish.");
      } finally {
        dispose();
      }
    });
  });

  test.each([
    ["hidden when idle without change", { implementationBusy: false }, undefined],
    [
      "hidden when trashed",
      {
        implementationBusy: true,
        trashed: true,
        change: {
          id: "c-1",
          state: "starting",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      undefined,
    ],
    [
      "hidden for delivered change",
      {
        implementationBusy: false,
        change: {
          id: "c-1",
          state: "delivered",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      undefined,
    ],
    [
      "workspace phase with compute wait",
      {
        implementationBusy: true,
        computeWait: "waiting-for-capacity",
        change: {
          id: "c-1",
          state: "starting",
          runtimeState: "starting",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      { activePhase: "workspace", activityKey: "tickets.buildActivityComputeWait" },
    ],
    [
      "code phase during implementation",
      {
        implementationBusy: true,
        change: {
          id: "c-1",
          state: "active",
          implementationState: "working",
          buildTurnState: "running",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      { activePhase: "code", activityKey: "tickets.buildActivityWritingCode" },
    ],
    [
      "code phase addressing review feedback",
      {
        implementationBusy: true,
        change: {
          id: "c-1",
          state: "active",
          implementationState: "working",
          buildTurnState: "running",
          buildTurnPurpose: "review",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      { activePhase: "code", activityKey: "tickets.buildActivityAddressingReview" },
    ],
    [
      "checks phase while verifying",
      {
        implementationBusy: false,
        change: {
          id: "c-1",
          state: "verifying",
          implementationState: "committed",
          verificationState: "running",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: {
          verificationState: "running",
          verificationSummary: "Running unit tests (3/5)",
        },
      },
      {
        activePhase: "checks",
        activityKey: "tickets.buildActivityRunningChecks",
        verificationSummary: "Running unit tests (3/5)",
      },
    ],
    [
      "review phase with criteria progress",
      {
        implementationBusy: false,
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: {
          verificationState: "succeeded",
          reviewState: "running",
          reviewCriteria: [
            { criterion: 1, status: "passed" as const, evidence: "Verified" },
            { criterion: 2, status: "unverified" as const, evidence: "Checking" },
          ],
        },
      },
      {
        activePhase: "review",
        activityKey: "tickets.buildActivityRunningReview",
        criteriaPassed: 1,
        criteriaTotal: 2,
      },
    ],
    [
      "code phase surfaces live tool activity and todo plan steps",
      {
        implementationBusy: true,
        change: {
          id: "c-1",
          state: "active",
          implementationState: "working",
          buildTurnState: "running",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        buildActivity: "  Updated src/auth.ts  ",
        buildTodos: [
          { id: "1", content: "Update auth handler", status: "completed" as const },
          { id: "2", content: "Run unit tests", status: "in_progress" as const },
        ],
      },
      {
        activePhase: "code",
        activityKey: "tickets.buildActivityWritingCode",
        buildActivity: "Updated src/auth.ts",
        todos: [
          { id: "1", content: "Update auth handler", status: "completed" },
          { id: "2", content: "Run unit tests", status: "in_progress" },
        ],
      },
    ],
    [
      "empty todos and blank activity normalize to undefined",
      {
        implementationBusy: true,
        change: {
          id: "c-1",
          state: "active",
          implementationState: "working",
          buildTurnState: "running",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        buildActivity: "   ",
        buildTodos: [],
      },
      {
        activePhase: "code",
        activityKey: "tickets.buildActivityWritingCode",
        buildActivity: undefined,
        todos: undefined,
      },
    ],
  ])("resolveBuildStatus: %s", (_label, input, expected) => {
    const result = resolveBuildStatus(input);
    if (!expected) {
      expect(result).toBeUndefined();
      return;
    }
    expect(result).toMatchObject(expected);
  });

  test.each<
    [
      string,
      Partial<TicketWorkspaceProps>,
      boolean,
      boolean,
      (
        | "retry-promotion"
        | "resume-checks"
        | "retry-review"
        | "coding-failed"
        | "checks-failed"
        | "changes-requested"
        | undefined
      ),
    ]
  >([
    [
      "none when healthy",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: { verificationState: "succeeded", reviewState: "passed" },
      },
      false,
      false,
      undefined,
    ],
    [
      "promotion failure offers retry-promotion",
      {
        change: {
          id: "c-1",
          state: "delivering",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: {
          mergeState: "succeeded",
          promotionState: "failed",
          promotionId: "promo-1",
          promotionFailure: "Healthcheck timed out",
        },
      },
      false,
      false,
      "retry-promotion",
    ],
    [
      "paused checks offer resume-checks",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: { verificationState: "failed", checksStopId: "stop-1" },
      },
      false,
      false,
      "resume-checks",
    ],
    [
      "interrupted review offers retry-review",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: { verificationState: "succeeded", reviewState: "failed" },
      },
      false,
      false,
      "retry-review",
    ],
    [
      "coding turn failure offers coding-failed recovery banner",
      {
        change: {
          id: "c-1",
          state: "active",
          buildTurnState: "failed",
          failure: "Model exited with error",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      false,
      false,
      "coding-failed",
    ],
    [
      "coding turn stopped offers coding-failed recovery banner",
      {
        change: {
          id: "c-1",
          state: "active",
          buildTurnState: "stopped",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      false,
      false,
      "coding-failed",
    ],
    [
      "failed CI verification offers checks-failed recovery banner",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: {
          verificationState: "failed",
          verificationSummary: "Unit tests failed",
          actionRunUrl: "https://git.kabiro.test/org/repo/actions/runs/42",
        },
      },
      false,
      false,
      "checks-failed",
    ],
    [
      "review changes-requested offers changes-requested recovery banner",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: {
          verificationState: "succeeded",
          reviewState: "changes-requested",
          reviewSummary: "Missing error boundary on empty state",
        },
      },
      false,
      false,
      "changes-requested",
    ],
    [
      "suppressed during active correction turn",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: {
          verificationState: "failed",
          correctionState: "running",
        },
      },
      false,
      false,
      undefined,
    ],
    [
      "suppressed during active build",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "working",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: { verificationState: "failed", checksStopId: "stop-1" },
      },
      true,
      false,
      undefined,
    ],
  ])(
    "resolveTicketRecoveryAction: %s",
    (_label, overrides, implementationBusy, canDeliver, expectedKind) => {
      const recovery = resolveTicketRecoveryAction({
        workspace: makeWorkspaceProps(overrides),
        implementationBusy,
        canDeliver,
      });
      expect(recovery?.kind).toBe(expectedKind);
    },
  );
});

describe("ticket section state, header planning badges, and check alerts", () => {
  test("resolves activity notices, save feedback, save error banners, progress banners, and technical badge", () => {
    expect(resolveTicketActivityNotice({ computeWait: undefined })).toEqual({ kind: "none" });
    expect(resolveTicketActivityNotice({ computeWait: "waiting-for-capacity" })).toEqual({
      kind: "compute-wait",
    });

    const fbBase = {
      hasProposal: true,
      editing: true,
      hasChanges: true,
      saving: false,
      editorError: undefined,
      savedDocument: false,
    };
    expect(resolveTicketSaveFeedback(fbBase)).toEqual({ kind: "proposal-private" });
    expect(resolveTicketSaveFeedback({ ...fbBase, saving: true })).toEqual({
      kind: "standard",
      state: "saving",
    });
    expect(
      resolveTicketSaveFeedback({
        ...fbBase,
        hasProposal: false,
        editing: false,
        hasChanges: false,
        savedDocument: true,
      }),
    ).toEqual({ kind: "standard", state: "saved" });

    const errBase = {
      editorError: undefined as string | undefined,
      conflict: false,
      saving: false,
      hasChanges: true,
      hasProposal: false,
      title: "Ticket",
    };
    expect(resolveTicketSaveError(errBase)).toEqual({ kind: "hidden" });
    expect(
      resolveTicketSaveError({ ...errBase, editorError: "Changed elsewhere", conflict: true }),
    ).toEqual({
      kind: "conflict",
      message: "Changed elsewhere",
      saving: false,
    });
    expect(resolveTicketSaveError({ ...errBase, editorError: "Network error" })).toEqual({
      kind: "retryable",
      message: "Network error",
      saving: false,
    });
    expect(
      resolveTicketSaveError({ ...errBase, editorError: "Title required", title: "   " }),
    ).toEqual({
      kind: "error",
      message: "Title required",
    });

    const ws = makeWorkspaceProps({ planningBusy: false, awaitingAnswer: false });
    const bannerBase = {
      workspace: ws,
      hasProposal: false,
      technicalDirty: false,
      requirementsIncomplete: false,
      incompleteReason: "Incomplete",
      description: "Details",
      summary: "Summary",
      implementationBusy: false,
      implementationPreparing: false,
      openThreads: undefined,
    };
    expect(resolveTicketProgressBanner({ ...bannerBase, technicalDirty: true })).toMatchObject({
      kind: "technical-dirty",
      hasActionReasonId: true,
    });
    const pendingTechWs = { ...ws, current: { ...ws.current, technicalPlanningPending: true } };
    const techBanner = resolveTicketProgressBanner({ ...bannerBase, workspace: pendingTechWs });
    expect(techBanner.kind).toBe("progress");
    if (techBanner.kind !== "hidden") {
      expect(techBanner.hasActionReasonId).toBe(false);
      expect(techBanner.message).toContain("Technical design isn't finished yet");
      expect(techBanner.message).toContain("start building from the saved spec");
    }
    expect(
      resolveTicketTechnicalBadge({
        workspace: pendingTechWs,
        hasProposal: false,
        technical: undefined,
        technicalDirty: false,
      }),
    ).toEqual({ kind: "planning-required", label: "Technical design pending" });
    expect(
      resolveTicketProgressBanner({
        ...bannerBase,
        requirementsIncomplete: true,
        incompleteReason:
          "Add a summary and at least one acceptance criterion to enable Implement.",
        summary: "",
      }),
    ).toMatchObject({ kind: "incomplete", hasActionReasonId: true });
  });

  test.each([
    [
      "planningBusy during pending technical planning",
      {
        planningBusy: true,
        clarificationAction: { label: "Clarification in progress", status: true },
      },
      {
        technicalBadge: { label: "Technical planning in progress", live: true },
        clarificationStatus: undefined,
      },
    ],
    [
      "assistantPending status during pending technical planning",
      {
        planningBusy: false,
        clarificationAction: { label: "Clarification in progress", status: true },
      },
      {
        technicalBadge: { label: "Technical planning in progress", live: true },
        clarificationStatus: undefined,
      },
    ],
    [
      "idle pending technical planning",
      { planningBusy: false, clarificationAction: { label: "Ask AI to clarify", status: false } },
      {
        technicalBadge: { label: "Technical design pending", live: false },
        clarificationStatus: undefined,
      },
    ],
    [
      "localized working flag suppresses clarification",
      {
        planningBusy: false,
        clarificationAction: { label: "Klärung läuft", status: true, working: true },
      },
      {
        technicalBadge: { label: "Technical planning in progress", live: true },
        clarificationStatus: undefined,
      },
    ],
    [
      "product requirements interview preserves clarification status",
      {
        technicalBadge: { kind: "hidden" as const },
        technicalPlanningPending: false,
        planningBusy: true,
        clarificationAction: { label: "Clarification in progress", status: true },
      },
      { technicalBadge: undefined, clarificationStatus: "Clarification in progress" },
    ],
  ])("resolveHeaderPlanningBadges: %s", (_label, overrides, expected) => {
    const base: Parameters<typeof resolveHeaderPlanningBadges>[0] = {
      technicalBadge: { kind: "planning-required", label: "Technical design pending" },
      hasChange: false,
      hasProposal: false,
      technicalPlanningPending: true,
      planningBusy: false,
      canInterview: true,
      clarificationAction: { label: "Ask AI to clarify", status: false },
    };
    expect(resolveHeaderPlanningBadges({ ...base, ...overrides })).toEqual(expected);
  });

  test("hasSuppressedTicketCheckAlert, localizePromotionState, and formatAgentEvalGateLine", () => {
    const alertCases: Array<[Parameters<typeof hasSuppressedTicketCheckAlert>[0], boolean]> = [
      [{ checksStopId: "stop-1" }, true],
      [{ verificationState: "pending", verificationComputeWait: true }, true],
      [
        {
          verificationState: "runner-starting",
          verificationPreparationFailure: "runner image error",
        },
        true,
      ],
      [
        { promotionState: "failed", promotionFailure: "healthcheck failed" } as Parameters<
          typeof hasSuppressedTicketCheckAlert
        >[0],
        true,
      ],
      [
        { promotionState: "succeeded", cleanupError: "volume retained" } as Parameters<
          typeof hasSuppressedTicketCheckAlert
        >[0],
        true,
      ],
      [{ verificationState: "succeeded", reviewState: "passed" }, false],
      [{ verificationState: "running" }, false],
    ];
    for (const [details, expected] of alertCases) {
      expect(hasSuppressedTicketCheckAlert(details, { building: false })).toBe(expected);
    }

    expect(localizePromotionState("starting")).toBe("starting");
    expect(localizePromotionState("succeeded")).toBe("live");
    expect(localizePromotionState("unexpected-backend-state")).toBe("in progress");

    for (const [summary, expected] of [
      [undefined, undefined],
      [{ total: 0, passed: 0, failed: 0, pending: 0 }, undefined],
      [
        { total: 4, passed: 4, failed: 0, pending: 0 },
        { tone: "pass", text: "Agent tests: 4/4 passed" },
      ],
      [
        { total: 4, passed: 2, failed: 1, pending: 1 },
        { tone: "fail", text: "Agent tests: 1 of 4 failed" },
      ],
      [
        { total: 3, passed: 1, failed: 0, pending: 2 },
        { tone: "pending", text: "Agent tests: 2 of 3 not run yet" },
      ],
    ] as const) {
      expect(formatAgentEvalGateLine(summary)).toEqual(expected);
    }
  });
});

describe("planning state, document notice, markdown, HTML citations, and state helpers", () => {
  test("technical design editor state machine, validation, immutable edits, and chapters", () => {
    const draft: TechnicalDesignContent = {
      context: "Existing service handles tickets.",
      proposedChanges: "Split UI state into explicit discriminated unions.",
      decisions: ["Use pure state transitions"],
      assumptions: ["Existing selectors remain stable"],
      risks: ["Focus drift on modal close"],
      validation: [{ criterion: 1, check: "Run bun test" }],
      diagrams: [
        { title: "Flow", description: "State transitions", source: "@startuml\nA -> B\n@enduml" },
      ],
    };

    const viewing = initialTechnicalDesignEditorState();
    expect(isTechnicalDesignEditing(viewing)).toBe(false);
    expect(isTechnicalDesignSaving(viewing)).toBe(false);
    expect(activeTechnicalDesignState(viewing)).toBeUndefined();

    const editing: Extract<TechnicalDesignEditorState, { kind: "editing" }> = {
      kind: "editing",
      baseID: "rev-1",
      draft,
      error: "Fix field",
    };
    expect(isTechnicalDesignEditing(editing)).toBe(true);
    expect(isTechnicalDesignSaving(editing)).toBe(false);
    expect(technicalDesignError(editing)).toBe("Fix field");

    const saving: TechnicalDesignEditorState = { kind: "saving", baseID: "rev-1", draft };
    expect(isTechnicalDesignEditing(saving)).toBe(true);
    expect(isTechnicalDesignSaving(saving)).toBe(true);
    expect(technicalDesignError(saving)).toBeUndefined();

    expect(validateTechnicalDesignForSave(editing, "rev-1").ok).toBe(true);
    expect(validateTechnicalDesignForSave(editing, "rev-2")).toEqual({
      ok: false,
      error: "The technical design changed elsewhere. Your draft is retained.",
    });
    expect(updateValidationCheck(draft, 0, "Run biome and tsc").validation[0]?.check).toBe(
      "Run biome and tsc",
    );
    const appended = appendEmptyDiagram(draft);
    expect(appended.diagrams).toHaveLength(2);
    const patched = updateDiagramAt(appended, 1, { title: "Second" });
    expect(patched.diagrams[1]?.title).toBe("Second");
    expect(removeDiagramAt(patched, 0).diagrams).toHaveLength(1);
  });

  test("documentChangedSinceImplementation and approvedDocument baseline selection", () => {
    const impl = {
      id: "11111111-1111-4111-8111-111111111111",
      approvedAt: "2026-01-02T10:00:00.000Z",
    };
    const doc = (
      id: string,
      createdAt: string,
      ordinal: number,
      fields: Partial<TicketDocumentRevision> = {},
    ): TicketDocumentRevision => ({
      id,
      ordinal,
      createdAt,
      title: "Invoices",
      description: "Export invoices",
      canonicalContent: '{"summary":"Export"}',
      contentDigest: "digest",
      requirementRevisionId: impl.id,
      ...fields,
    });
    const approved = doc("approved", "2026-01-02T09:00:00.000Z", 1);
    const edited = doc("edited", "2026-01-02T11:00:00.000Z", 2, {
      canonicalContent: '{"summary":"Export more"}',
    });
    const retitled = doc("retitled", "2026-01-02T11:00:00.000Z", 2, { title: "Billing" });
    const reverted = doc("reverted", "2026-01-02T12:00:00.000Z", 3);
    const later = doc("later", "2026-01-02T11:00:00.000Z", 1);
    const unlinked = doc("unlinked", "2026-01-02T09:30:00.000Z", 2, {
      requirementRevisionId: null,
    });

    expect(documentChangedSinceImplementation([edited, approved], impl)).toBe(true);
    expect(documentChangedSinceImplementation([retitled, approved], impl)).toBe(true);
    expect(documentChangedSinceImplementation([reverted, edited, approved], impl)).toBe(false);
    expect(documentChangedSinceImplementation([approved], impl)).toBe(false);
    expect(documentChangedSinceImplementation([later], impl)).toBe(true);
    expect(documentChangedSinceImplementation([approved], { id: impl.id })).toBe(false);
    expect(documentChangedSinceImplementation([], impl)).toBe(false);
    expect(approvedDocument([unlinked, approved], impl)?.id).toBe("approved");
  });

  test("parseRequirementMarkdown parses structured headings and standalone checkboxes", () => {
    const md = [
      "Apply a warm palette across the header and cards.",
      "",
      "## Acceptance criteria",
      "- [ ] All buttons meet WCAG AA contrast.",
      "- [ ] Dark mode preserves muted warm borders.",
      "",
      "## Out of scope",
      "- Do not redesign the settings drawer.",
    ].join("\n");
    expect(parseRequirementMarkdown(md)).toEqual({
      summary: "Apply a warm palette across the header and cards.",
      acceptanceCriteria: [
        "All buttons meet WCAG AA contrast.",
        "Dark mode preserves muted warm borders.",
      ],
      nonGoals: ["Do not redesign the settings drawer."],
    });
    expect(parseRequirementMarkdown("Just a plain ticket summary.")).toEqual({
      summary: "Just a plain ticket summary.",
      acceptanceCriteria: [],
      nonGoals: [],
    });
    const standalone = parseRequirementMarkdown(
      "Add health endpoint.\n\n- [ ] GET /api/health returns 200 JSON\n- [x] Footer shows version badge",
    );
    expect(standalone.acceptanceCriteria).toEqual([
      "GET /api/health returns 200 JSON",
      "Footer shows version badge",
    ]);
    expect(standalone.summary).toContain("Add health endpoint.");
  });

  test.each([
    ["empty unchecked checkbox", "Summary\n\n## Acceptance criteria\n- [ ] \n- [ ]", []],
    ["empty checked checkbox", "Summary\n\n## Acceptance criteria\n- [x]\n- [X] ", []],
    ["bare brackets and bullets", "Summary\n\n## Acceptance criteria\n[ ]\n-\n*\n1.", []],
    [
      "mixed empty and valid items",
      "Summary\n\n## Acceptance criteria\n- [ ] \n- [ ] Real criterion\n- [x]   \n- Second criterion",
      ["Real criterion", "Second criterion"],
    ],
    ["standalone empty checkboxes in summary", "Summary\n\n- [ ] \n- [x]   ", []],
  ])("parseRequirementMarkdown never turns %s into valid criteria", (_label, md, expected) => {
    expect(parseRequirementMarkdown(md).acceptanceCriteria).toEqual(expected);
  });

  test("createTicketDraft hydrates body and criteria independently and handles save + conflict recovery", async () => {
    await createRoot(async (dispose) => {
      try {
        let saveCalls = 0;
        const draft = createTicketDraft({
          props: makeWorkspaceProps({
            latestRequirement: {
              summary: "Customers need CSV exports.\n\n- [ ] Personal checklist item",
              acceptanceCriteria: ["CSV downloads in under 2s"],
              nonGoals: ["PDF generation"],
            },
            onSaveDocument: async (input) => {
              saveCalls++;
              return {
                id: `doc-${saveCalls}`,
                ticketVersion: (input.expectedVersion ?? 1) + 1,
                requirementRevisionId: "rev-2",
              };
            },
          }),
        });

        expect(draft.bodyMarkdown()).toBe(
          [
            "Customers need CSV exports.",
            "",
            "- [ ] Personal checklist item",
            "",
            "## Acceptance criteria",
            "",
            "- [ ] CSV downloads in under 2s",
            "",
            "## Out of scope",
            "",
            "- PDF generation",
          ].join("\n"),
        );
        expect(draft.summary()).toBe(
          "Customers need CSV exports.\n\n- [ ] Personal checklist item",
        );
        expect(draft.acceptance().map((b) => b.value())).toEqual(["CSV downloads in under 2s"]);
        expect(draft.nonGoals().map((b) => b.value())).toEqual(["PDF generation"]);
        expect(draft.hasChanges()).toBe(false);

        draft.beginEditing();
        draft.setTitle("Export invoices (CSV)");
        expect(draft.hasChanges()).toBe(true);
        await draft.saveChanges();
        expect(saveCalls).toBe(1);
        expect(draft.savedDocument()).toBe(true);
        expect(draft.editing()).toBe(false);
      } finally {
        dispose();
      }
    });
  });

  test.each([
    ["summary only", { summary: "Add dark mode toggle.", acceptanceCriteria: [], nonGoals: [] }],
    [
      "summary with personal checklist and no acceptance criteria",
      {
        summary: "Notes:\n- [ ] Check design tokens",
        acceptanceCriteria: [],
        nonGoals: [],
      },
    ],
    [
      "summary with personal checklist plus structured acceptance criteria and out of scope",
      {
        summary: "Export invoices.\n\n- [ ] Confirm column order",
        acceptanceCriteria: ["CSV includes tax", "Downloads under 2s"],
        nonGoals: ["PDF layout"],
      },
    ],
    [
      "multi-line acceptance criterion",
      {
        summary: "Improve search.",
        acceptanceCriteria: ["Matches title\nHighlights matching substring"],
        nonGoals: ["Full-text PDF indexing"],
      },
    ],
    [
      "criteria without summary",
      {
        summary: "",
        acceptanceCriteria: ["Returns HTTP 200"],
        nonGoals: [],
      },
    ],
  ])("unified requirement markdown round-trips %s without data loss", (_label, requirement) => {
    const markdown = formatRequirementMarkdown(requirement);
    expect(parseRequirementMarkdown(markdown, { includeStandaloneCheckboxes: false })).toEqual(
      requirement,
    );
  });

  test.each([
    [
      "prose after an acceptance criteria block stays in summary",
      "Intro.\n\n## Acceptance criteria\n\n- [ ] Fast load\n- [ ] Keyboard accessible\n\nFollow-up notes.",
      {
        summary: "Intro.\n\nFollow-up notes.",
        acceptanceCriteria: ["Fast load", "Keyboard accessible"],
        nonGoals: [],
      },
    ],
    [
      "German spec headings map cleanly to structured fields",
      "Beschreibung.\n\n## Akzeptanzkriterien\n\n- [ ] Läuft unter 200ms\n\n## Nicht im Umfang\n\n- Kein PDF-Export",
      {
        summary: "Beschreibung.",
        acceptanceCriteria: ["Läuft unter 200ms"],
        nonGoals: ["Kein PDF-Export"],
      },
    ],
    [
      "empty acceptance placeholder stays empty",
      "Beschreibung.\n\n## Acceptance criteria\n\n- [ ] ",
      {
        summary: "Beschreibung.",
        acceptanceCriteria: [],
        nonGoals: [],
      },
    ],
  ])("unified parser handles %s", (_label, markdown, expected) => {
    expect(parseRequirementMarkdown(markdown, { includeStandaloneCheckboxes: false })).toEqual(
      expected,
    );
  });

  type WorkflowStepId = "ideas" | "requirements" | "implementation" | "review" | "delivered";
  test.each<
    [
      string,
      Partial<TicketWorkspaceProps>,
      boolean,
      (
        | { currentId: WorkflowStepId; doneIds: readonly WorkflowStepId[]; complete?: boolean }
        | undefined
      ),
    ]
  >([
    [
      "inbox idea without revision maps to ideas",
      {
        current: {
          ...makeWorkspaceProps().current,
          ticket: { ...makeWorkspaceProps().current.ticket, state: "inbox" },
        },
        latestRevision: undefined,
      },
      false,
      { currentId: "ideas", doneIds: [] },
    ],
    [
      "backlog idea without revision maps to ideas",
      {
        current: {
          ...makeWorkspaceProps().current,
          ticket: { ...makeWorkspaceProps().current.ticket, state: "backlog" },
        },
        latestRevision: undefined,
      },
      false,
      { currentId: "ideas", doneIds: [] },
    ],
    [
      "inbox ticket with elaborated revision maps to requirements",
      {
        current: {
          ...makeWorkspaceProps().current,
          ticket: { ...makeWorkspaceProps().current.ticket, state: "inbox" },
        },
      },
      false,
      { currentId: "requirements", doneIds: ["ideas"] },
    ],
    [
      "ready ticket maps to requirements",
      {
        current: {
          ...makeWorkspaceProps().current,
          ticket: { ...makeWorkspaceProps().current.ticket, state: "ready" },
        },
        latestRevision: undefined,
      },
      false,
      { currentId: "requirements", doneIds: ["ideas"] },
    ],
    [
      "in-progress ticket without change maps to implementation",
      {
        current: {
          ...makeWorkspaceProps().current,
          ticket: { ...makeWorkspaceProps().current.ticket, state: "in-progress" },
        },
      },
      false,
      { currentId: "implementation", doneIds: ["ideas", "requirements"] },
    ],
    [
      "active change building maps to implementation",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "working",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      true,
      { currentId: "implementation", doneIds: ["ideas", "requirements"] },
    ],
    [
      "committed change maps to review",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      false,
      { currentId: "review", doneIds: ["ideas", "requirements", "implementation"] },
    ],
    [
      "committed change running correction maps back to implementation",
      {
        change: {
          id: "c-1",
          state: "active",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
        delivery: { correctionState: "running" },
      },
      false,
      { currentId: "implementation", doneIds: ["ideas", "requirements"] },
    ],
    [
      "delivering change maps to delivered",
      {
        change: {
          id: "c-1",
          state: "delivering",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      false,
      {
        currentId: "delivered",
        doneIds: ["ideas", "requirements", "implementation", "review"],
      },
    ],
    [
      "delivered change marks delivered complete",
      {
        change: {
          id: "c-1",
          state: "delivered",
          implementationState: "committed",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
        },
      },
      false,
      {
        currentId: "delivered",
        doneIds: ["ideas", "requirements", "implementation", "review"],
        complete: true,
      },
    ],
    [
      "done ticket marks delivered complete",
      {
        current: {
          ...makeWorkspaceProps().current,
          ticket: { ...makeWorkspaceProps().current.ticket, state: "done" },
        },
      },
      false,
      {
        currentId: "delivered",
        doneIds: ["ideas", "requirements", "implementation", "review"],
        complete: true,
      },
    ],
    [
      "cancelled ticket hides stepper",
      {
        current: {
          ...makeWorkspaceProps().current,
          ticket: { ...makeWorkspaceProps().current.ticket, state: "cancelled" },
        },
      },
      false,
      undefined,
    ],
    [
      "trashed ticket hides stepper",
      {
        current: {
          ...makeWorkspaceProps().current,
          ticket: { ...makeWorkspaceProps().current.ticket, trashedAt: "2026-01-01T00:00:00Z" },
        },
      },
      false,
      undefined,
    ],
  ])(
    "resolveTicketWorkflowSteps aligns with board columns: %s",
    (_label, overrides, implementationBusy, expected) => {
      const steps = resolveTicketWorkflowSteps({
        workspace: makeWorkspaceProps(overrides),
        implementationBusy,
      });
      if (!expected) {
        expect(steps).toBeUndefined();
        return;
      }
      expect(steps?.map((step) => step.id)).toEqual([
        "ideas",
        "requirements",
        "implementation",
        "review",
        "delivered",
      ]);
      expect(steps?.map((step) => step.labelKey)).toEqual([
        "tickets.workflowIdeas",
        "tickets.workflowRequirements",
        "tickets.workflowImplementation",
        "tickets.workflowReview",
        "tickets.workflowDelivered",
      ]);
      expect(steps?.find((step) => step.state === "current")?.id).toBe(expected.currentId);
      expect(steps?.filter((step) => step.state === "done").map((step) => step.id)).toEqual([
        ...expected.doneIds,
      ]);
      if (expected.complete) {
        expect(steps?.every((step) => step.complete)).toBe(true);
      }
    },
  );

  test("formatTechnicalDesignHTML renders citations, skips code spans, and escapes raw HTML", () => {
    const cited = formatTechnicalDesignHTML("Update the handler[^1] and keep the schema[^2].", [
      {
        source: "code",
        id: "10000000-0000-4000-8000-000000000001",
        label: "Server handler",
        path: "src/server.ts",
        commitSha: "3b576055abcdef0123456789abcdef0123456789",
        reference: 1,
      },
      {
        source: "knowledge",
        id: "10000000-0000-4000-8000-000000000002",
        label: "Architecture guide",
        reference: 2,
      },
    ]);
    for (const expected of [
      'class="inline-citation" data-citation="1"',
      'title="src/server.ts · 3b576055"',
      "<sup>1</sup>",
      'class="inline-citation" data-citation="2"',
      'title="Architecture guide"',
    ])
      expect(cited).toContain(expected);
    expect(cited).not.toContain("[^1]");
    expect(cited).not.toContain("[^2]");

    const unref = formatTechnicalDesignHTML(
      "Uses existing auth flow[^1] and preserves `[^2]` plus:\n\n```md\nKeep [^3] verbatim\n```",
    );
    expect(unref).toContain('<sup class="ticket-citation-ref" aria-label="Reference 1">1</sup>');
    expect(unref).not.toContain("flow[^1]");
    expect(unref).toContain("<code>[^2]</code>");
    expect(unref).toContain("Keep [^3] verbatim");

    const xss = formatTechnicalDesignHTML("Safe <script>alert(1)</script> reference[^4].");
    expect(xss).not.toContain("<script>");
    expect(xss).toContain("&lt;script&gt;");
    expect(xss).toContain('<sup class="ticket-citation-ref" aria-label="Reference 4">4</sup>');
  });

  test("ticket state helpers cover turn states, review thread counts, and stale technical design", () => {
    for (const s of ["pending", "dispatching", "running"] as const)
      expect(isActiveTurnState(s)).toBe(true);
    for (const s of ["completed", "failed", "stopped", "uncertain", undefined] as const)
      expect(isActiveTurnState(s)).toBe(false);
    expect(effectiveOpenReviewThreads(0, 3)).toBe(0);
    expect(effectiveOpenReviewThreads(2, 5)).toBe(2);
    expect(effectiveOpenReviewThreads(undefined, 4)).toBe(4);
    expect(effectiveOpenReviewThreads(undefined, undefined)).toBeUndefined();
    expect(technicalDesignStale({ requirementRevisionId: "rev-1" }, "rev-2")).toBe(true);
    expect(technicalDesignStale({ requirementRevisionId: "rev-1" }, "rev-1")).toBe(false);
    expect(technicalDesignStale({ requirementRevisionId: "rev-1" }, undefined)).toBe(true);
    expect(technicalDesignStale(undefined, "rev-1")).toBe(false);
  });

  test.each([
    ["acceptance", ["acceptance"]],
    ["akzeptanz", ["acceptance"]],
    ["out-of-scope", ["non-goal"]],
    ["ausschluss", ["non-goal"]],
    ["", ["acceptance", "non-goal"]],
  ] as const)("ticket slash items match query %j", (query, expectedIds) => {
    const items = getTicketSlashItems();
    expect(items.every((item) => item.section === "ticket")).toBe(true);
    expect(filterDocumentBlocks(items, query).map((item) => item.id)).toEqual([...expectedIds]);
  });

  test.each([
    [
      "English sections with task checkboxes and out of scope",
      "Export invoices as CSV.\n\n## Acceptance criteria\n\n- [ ] Exports UTF-8 CSV\n- [ ] Includes totals row\n\n## Out of scope\n\n- Excel formatting",
      {
        summary: "Export invoices as CSV.",
        acceptanceCriteria: ["Exports UTF-8 CSV", "Includes totals row"],
        nonGoals: ["Excel formatting"],
      },
    ],
    [
      "German headings with plain bullets",
      "Rechnungen als CSV exportieren.\n\n## Akzeptanzkriterien\n- Exportiert UTF-8 CSV\n- Enthält Summenzeile\n\n## Nicht im Umfang\n- Excel-Export",
      {
        summary: "Rechnungen als CSV exportieren.",
        acceptanceCriteria: ["Exportiert UTF-8 CSV", "Enthält Summenzeile"],
        nonGoals: ["Excel-Export"],
      },
    ],
    [
      "standalone checkboxes without heading",
      "Add keyboard shortcuts.\n\n- [ ] Cmd+K opens palette\n- [ ] Esc closes palette",
      {
        summary: "Add keyboard shortcuts.",
        acceptanceCriteria: ["Cmd+K opens palette", "Esc closes palette"],
        nonGoals: [],
      },
    ],
    ["plain prose without criteria yields undefined", "Just an idea without criteria.", undefined],
    [
      "duplicate criteria safely yield undefined",
      "Summary.\n\n## Acceptance criteria\n- Same\n- Same",
      undefined,
    ],
  ])("parseInitialRequirementMarkdown: %s", (_label, markdown, expected) => {
    expect(parseInitialRequirementMarkdown(markdown)?.requirement).toEqual(expected);
  });

  test.each([
    [
      "explicit disabledReason from canSendCorrections=false",
      {
        count: 2,
        disabled: true,
        disabledReason:
          "Wait for the current build or revision run to finish before requesting more changes.",
        sending: false,
        request: noop,
      },
      "Wait for the current build or revision run to finish before requesting more changes.",
    ],
    [
      "disabled without explicit reason falls back to busy tooltip",
      { count: 1, disabled: true, sending: false, request: noop },
      "Wait for the current build or revision run to finish before requesting more changes.",
    ],
    [
      "enabled revision action shows standard thread tooltip",
      { count: 1, disabled: false, sending: false, request: noop },
      "Send 1 open thread back for changes. General notes and threads awaiting a recheck aren't included.",
    ],
  ])("buildRevisionAction tooltip: %s", (_label, revision, expectedTitle) => {
    createRoot((dispose) => {
      try {
        const actions = makeActions(
          {
            change: {
              id: "c-1",
              state: "active",
              implementationState: "committed",
              baseSha: "a".repeat(40),
              branchName: "kabiro/t-1",
            },
          },
          {
            reviewActions: () => ({ revision, addFeedback: noop, reload: noop }),
          },
        );
        const button = actions.headerActions().find((item) => item.id === "revision");
        expect(button?.disabled).toBe(revision.disabled);
        expect(button?.title).toBe(expectedTitle);
      } finally {
        dispose();
      }
    });
  });

  test.each([
    [
      "hidden during initial cold boot when headSha is null and no review/feedback exists",
      {
        change: {
          id: "c-boot",
          state: "starting",
          baseSha: "a".repeat(40),
          headSha: null,
          branchName: "kabiro/t-1",
          implementationState: "starting",
          buildTurnState: "pending",
        },
      },
      undefined,
      false,
    ],
    [
      "hidden during first build before any commit exists when headSha is undefined",
      {
        change: {
          id: "c-first-build",
          state: "active",
          baseSha: "a".repeat(40),
          branchName: "kabiro/t-1",
          implementationState: "working",
          buildTurnState: "running",
        },
      },
      undefined,
      false,
    ],
    [
      "visible once change.headSha is set after first commit",
      {
        change: {
          id: "c-committed",
          state: "active",
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
          branchName: "kabiro/t-1",
          implementationState: "committed",
        },
      },
      undefined,
      true,
    ],
    [
      "visible when headSha is null if an existing open review thread exists",
      {
        change: {
          id: "c-thread",
          state: "active",
          baseSha: "a".repeat(40),
          headSha: null,
          branchName: "kabiro/t-1",
          implementationState: "working",
        },
        delivery: { openReviewThreads: 1 },
      },
      undefined,
      true,
    ],
    [
      "visible when headSha is null if an existing review state is recorded",
      {
        change: {
          id: "c-review",
          state: "active",
          baseSha: "a".repeat(40),
          headSha: null,
          branchName: "kabiro/t-1",
        },
        delivery: { reviewState: "passed" },
      },
      undefined,
      true,
    ],
    [
      "visible when headSha is null if deep-linked to an existing feedback thread",
      {
        change: {
          id: "c-feedback-link",
          state: "active",
          baseSha: "a".repeat(40),
          headSha: null,
          branchName: "kabiro/t-1",
        },
        feedbackID: "fb-1",
      },
      undefined,
      true,
    ],
    [
      "visible when headSha is null if reviewActions reports open revision threads",
      {
        change: {
          id: "c-rev-thread",
          state: "active",
          baseSha: "a".repeat(40),
          headSha: null,
          branchName: "kabiro/t-1",
        },
      },
      { count: 1, disabled: false, sending: false, request: noop },
      true,
    ],
  ] as const)(
    "feedback action & review panel gating: %s",
    (_label, propOverrides, revision, expectedVisible) => {
      createRoot((dispose) => {
        try {
          const actions = makeActions(propOverrides, {
            reviewActions: () => ({
              revision,
              addFeedback: noop,
              reload: noop,
            }),
          });
          expect(actions.headerActions().some((item) => item.id === "feedback")).toBe(
            expectedVisible,
          );
          expect(
            canShowReviewFeedback({
              change: propOverrides.change,
              delivery: "delivery" in propOverrides ? propOverrides.delivery : undefined,
              feedbackID: "feedbackID" in propOverrides ? propOverrides.feedbackID : undefined,
              hasRevisionThreads: Boolean(revision),
            }),
          ).toBe(expectedVisible);
        } finally {
          dispose();
        }
      });
    },
  );
});
