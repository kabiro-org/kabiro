import { describe, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import type { TechnicalDesignContent } from "#domain/requirement/technical-design";
import type { TicketDocumentRevision } from "../../coding/change/contracts";
import {
  appendRequirementSectionMarkdown,
  composeRequirementMarkdown,
  parseRequirementMarkdown,
} from "./requirement-markdown";
import { approvedDocument, documentChangedSinceImplementation } from "./ticket-document-notice";
import { resolveHeaderPlanningBadges } from "./ticket-header-planning-badges";
import { formatTechnicalDesignHTML } from "./ticket-planning-markdown";
import {
  activeTechnicalDesignState,
  appendEmptyDiagram,
  buildTicketChapters,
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
  formatAgentEvalGateLine,
  hasSuppressedTicketCheckAlert,
  localizePromotionState,
  resolveTicketActivityNotice,
  resolveTicketProgressBanner,
  resolveTicketSaveError,
  resolveTicketSaveFeedback,
  resolveTicketTechnicalBadge,
} from "./ticket-section-state";
import {
  effectiveOpenReviewThreads,
  isActiveTurnState,
  technicalDesignStale,
} from "./ticket-state-helpers";
import {
  createTicketWorkspaceActions,
  selectPrimaryHeaderActionId,
} from "./ticket-workspace-actions";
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
    storageKey: "test:t-1",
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
    const priority = [
      "restore",
      "confirm",
      "retry-promotion",
      "resume-checks",
      "retry-review",
      "revision",
      "deliver",
      "follow-up",
    ];
    let pool = [
      "epic",
      "interview",
      "implement",
      "follow-up",
      "deliver",
      "revision",
      "retry-review",
      "resume-checks",
      "retry-promotion",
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

  test("createTicketWorkspaceActions governs stop, IDE visibility, single primary, and non-blocking technical planning", () => {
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
        const stop = busy.find((a) => a.id === "stop");
        expect(stop).toMatchObject({ label: "Stop implementation", danger: true });
        expect(stop?.primary).toBeUndefined();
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
        expect(multiRecovery.filter((a) => a.primary).map((a) => a.id)).toEqual(["resume-checks"]);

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

    expect(localizePromotionState("switching")).toBe("switching traffic");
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
    expect(
      buildTicketChapters({
        review: true,
        technical: true,
        architecture: false,
        validation: true,
      }).map((c) => c.id),
    ).toEqual(["ticket-review", "ticket-product", "ticket-technical", "ticket-validation"]);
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

  test("requirement-markdown round-trip, checkbox extraction, and section appending", () => {
    const initial = {
      summary: "Apply a warm palette across the header and cards.",
      acceptanceCriteria: [
        "All buttons meet WCAG AA contrast.",
        "Dark mode preserves muted warm borders.",
      ],
      nonGoals: ["Do not redesign the settings drawer."],
    };
    const md = composeRequirementMarkdown(initial);
    expect(md).toContain("## Acceptance criteria");
    expect(md).toContain("- [ ] All buttons meet WCAG AA contrast.");
    expect(md).toContain("## Out of scope");
    expect(parseRequirementMarkdown(md)).toEqual(initial);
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

    const first = appendRequirementSectionMarkdown("Build warm theme", "acceptance");
    expect(first).toBe("Build warm theme\n\n## Acceptance criteria\n- [ ] ");
    const second = appendRequirementSectionMarkdown(
      `${first}Buttons have warm accent`,
      "acceptance",
    );
    expect(second).toBe(
      "Build warm theme\n\n## Acceptance criteria\n- [ ] Buttons have warm accent\n- [ ] ",
    );
    const withOut = `${second.replace(/- \[ \] $/, "").trimEnd()}\n\n## Out of scope\n- Legacy drawer`;
    expect(appendRequirementSectionMarkdown(withOut, "acceptance")).toBe(
      "Build warm theme\n\n## Acceptance criteria\n- [ ] Buttons have warm accent\n- [ ] \n\n## Out of scope\n- Legacy drawer",
    );
  });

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
});
