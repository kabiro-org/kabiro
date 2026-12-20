import { expect, test } from "bun:test";
import { createRoot } from "solid-js";
import type { TicketDocumentRevision } from "../../coding/change/contracts";
import { formatTechnicalDesignHTML } from "./technical-design-html";
import * as state from "./ticket-section-state";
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

const [noop, falsy, undef, SHA] = [() => {}, () => false, () => undefined, "a".repeat(40)];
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

const withActions = (
  props: TicketWorkspaceProps,
  extra: Partial<Parameters<typeof createTicketWorkspaceActions>[0]> = {},
  fn?: (a: ReturnType<typeof createTicketWorkspaceActions>) => void,
) =>
  createRoot((dispose) => {
    fn?.(
      createTicketWorkspaceActions({
        props,
        proposal: undef,
        currentDocument: undef,
        hasChanges: falsy,
        saving: falsy,
        technical: undef,
        technicalDirty: falsy,
        openReviewThreads: undef,
        reviewActions: undef,
        onConfirmProposal: async () => {},
        ...extra,
      }),
    );
    dispose();
  });

test("ticket actions, status, recovery, markdown, stages, and drafts", () => {
  const ids = ["restore", "confirm", "revision", "deliver", "follow-up", "implement"];
  let pool = ["epic", "interview", ...ids].reverse().map((id) => ({ id }));
  for (const id of ids) {
    expect(
      selectPrimaryHeaderActionId(pool, { ticketState: "ready", continueTechnical: false }),
    ).toBe(id);
    pool = pool.filter((a) => a.id !== id);
  }
  expect([
    selectPrimaryHeaderActionId(pool, { ticketState: "ready", continueTechnical: true }),
    canShowReviewFeedback({ change: ch({ headSha: SHA }) }),
    canShowReviewFeedback({ change: ch() }),
    canShowReviewFeedback({ change: ch(), delivery: { openReviewThreads: 1 } }),
  ]).toEqual(["interview", true, false, true]);

  for (const [over, exp, canDeliver, primary] of [
    [{}, ["interview", "implement"], false, "implement"],
    [{ latestRevision: undefined }, ["interview"], false, "interview"],
    [{ change: ch({ state: "delivered" }) }, ["follow-up"], false, "follow-up"],
    [
      {
        change: ch({ implementationState: "committed" }),
        delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 0 },
      },
      ["deliver"],
      true,
      "deliver",
    ],
  ] as Array<[Partial<TicketWorkspaceProps>, string[], boolean, string]>)
    withActions(makeWs(over), {}, (a) => {
      const all = [a.chromePrimaryAction()?.id, ...a.secondaryMenuActions().map((x) => x.id)];
      expect([
        exp.every((id) => all.includes(id)),
        a.canDeliver(),
        a.chromePrimaryAction()?.id,
      ]).toEqual([true, canDeliver, primary]);
    });

  withActions(
    makeWs({
      change: ch({ implementationState: "committed", headSha: SHA }),
      delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 2 },
    }),
    {
      openReviewThreads: () => 2,
      reviewActions: () => ({
        revision: { count: 2, disabled: false, sending: false, request: noop },
        reload: noop,
      }),
    },
    (a) =>
      expect([a.chromeUtilityActions().map((x) => x.id), a.chromePrimaryAction()?.id]).toEqual([
        ["ide"],
        "revision",
      ]),
  );
  withActions(
    makeWs({
      canDevelop: false,
      change: ch({ implementationState: "committed" }),
      delivery: { verificationState: "succeeded", reviewState: "passed", openReviewThreads: 0 },
    }),
    { openReviewThreads: () => 0 },
    (a) =>
      expect([a.chromePrimaryAction(), a.waitingForDeveloperPublish()]).toEqual([undefined, true]),
  );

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
  const doc = (over: Partial<TicketDocumentRevision>): TicketDocumentRevision => ({
    id: "d1",
    ordinal: 1,
    title: "T",
    description: "D",
    canonicalContent: "{}",
    contentDigest: "x",
    requirementRevisionId: "rev-1",
    createdAt: "2026-01-01T10:00:00Z",
    ...over,
  });
  expect([
    statusOf({ hasProposal: true, editing: true, hasChanges: true }).saveFeedback,
    statusOf({ saving: true }).saveFeedback,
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
      [doc({ id: "d2", title: "T2", createdAt: "2026-01-01T12:00:00Z" }), doc({})],
      { id: "rev-1", approvedAt: "2026-01-01T11:00:00Z" },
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
    const ctrl = createTicketDraft({ props: makeWs({ drafts }) });
    ctrl.beginEditing();
    ctrl.setTitle("Updated");
    expect([ctrl.editing(), ctrl.hasChanges()]).toEqual([true, true]);
    dispose();
  });
  expect(drafts.get("t-1")?.title).toBe("Updated");

  const parsed = { summary: "Intro.", acceptanceCriteria: ["Fast"], nonGoals: ["No PDF"] };
  expect(
    parseRequirementMarkdown(formatRequirementMarkdown(parsed), {
      includeStandaloneCheckboxes: false,
    }),
  ).toEqual(parsed);

  for (const [kind, over] of [
    ["resume-checks", { change: ch(), delivery: { checksStopId: "stop-1" } }],
    ["retry-review", { change: ch(), delivery: { reviewState: "incomplete" } }],
    ["coding-failed", { change: ch({ state: "failed", failure: "Err" }) }],
    [
      "checks-failed",
      { change: ch(), delivery: { verificationState: "failed", verificationSummary: "Fail" } },
    ],
  ] as Array<[string, Partial<TicketWorkspaceProps>]>)
    expect<string | undefined>(statusOf({ workspace: makeWs(over) }).recovery?.kind).toBe(kind);
});
