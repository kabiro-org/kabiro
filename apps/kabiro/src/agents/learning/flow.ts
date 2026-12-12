import type { LearningView } from "#domain/learning";

export type LearningFlowRecord = {
  id: string;
  title: string;
  at: string;
  dateLabel: string;
  target: string;
  status: string;
  tone: "quiet" | "pending" | "applied" | "attention";
  mark: "circle" | "diamond" | "square" | "filled";
  description: string;
  detailId: string;
};

export type LearningFlowPipelineItem =
  | { kind: "event"; record: LearningFlowRecord }
  | {
      kind: "anchor";
      id: "anchor:observed" | "anchor:live";
      title: string;
      status: string;
      target: string;
      tone: "quiet" | "pending" | "applied" | "attention";
      mark: "circle" | "diamond" | "square" | "filled";
      description: string;
      livePulse?: boolean | undefined;
      action?: "review-now" | "resume" | "history" | undefined;
    };

const targetLabels = {
  skill: "Skill",
  knowledge: "Wiki",
  input: "Project Input",
  tests: "Tests",
  ci: "Project CI",
  instructions: "Repository instructions",
  "kabiro-defect": "Kabiro defect",
};

const openStatusLabels: Record<string, string> = {
  running: "Comparing",
  unconfirmed: "Unconfirmed",
  "not-demonstrated": "Not demonstrated",
};

const comparisonStateLabels: Record<string, string> = {
  running: "Comparing",
  uncertain: "Unconfirmed",
  failed: "Comparison failed",
};

const newest = <T extends { createdAt: string }>(items: T[]) =>
  items.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];

function applicationRecord(
  id: string,
  app: LearningView["applications"][number],
): LearningFlowRecord {
  const reverted = app.state === "reverted";
  const label = app.targetLabel ?? targetLabels[app.target.kind];
  const lead = app.automatic
    ? "Adopted under saved permission after a matched text comparison."
    : "Applied by an explicit human decision.";
  const description = reverted
    ? app.automaticRecovery
      ? "Reverted after a matched recovery comparison. The accepted edit and original revision remain in the record."
      : "Reverted by an explicit decision. The accepted edit and original revision remain in the record."
    : `${lead} Later use: ${app.subsequent.reviewed} of ${app.subsequent.sampled} sampled cases reviewed, ${app.subsequent.problems} with problems. These observations are not causal proof.`;
  return {
    id: `proposal:${id}`,
    title: app.title,
    at: app.revertedAt ?? app.createdAt,
    dateLabel: app.revertedAt ? "Reverted" : "Applied",
    target: `${label} · v${app.appliedVersion}`,
    status: reverted
      ? "Reverted"
      : `${app.automatic ? "Adopted" : "Applied"} v${app.appliedVersion}`,
    tone: reverted ? "quiet" : "applied",
    mark: reverted ? "square" : "filled",
    description,
    detailId: `work-application-${app.id}`,
  };
}

function comparisonRecord(
  id: string,
  comp: LearningView["comparisons"][number],
): LearningFlowRecord {
  const kept = comp.state === "completed" && comp.result?.decision === "kept";
  const blocked = comp.result?.decision === "blocked";
  const passed = comp.state === "completed" && Boolean(comp.result?.passed) && !kept && !blocked;
  const status =
    comparisonStateLabels[comp.state] ??
    (kept
      ? "Kept current"
      : blocked
        ? "Adoption blocked"
        : passed
          ? "Comparison passed"
          : "Not demonstrated");
  const fallbackDesc = kept
    ? "The comparison kept the current revision. The actual responses and verdicts are retained."
    : passed
      ? "The comparison recorded a passing result. No applied revision is included in this view; inspect the exact result before assuming a change is active."
      : "A comparison alone is not an adopted change. Inspect its retained responses and decision.";
  return {
    id: `proposal:${id}`,
    title: comp.title,
    at: comp.createdAt,
    dateLabel: "Comparison started",
    target: `${comp.phase === "recover" ? "Recovery" : "Adoption"} comparison`,
    status,
    tone: comp.state === "running" ? "pending" : kept || passed ? "quiet" : "attention",
    mark: kept ? "diamond" : "circle",
    description: comp.reason ?? fallbackDesc,
    detailId: `work-comparison-${comp.id}`,
  };
}

function proposalFlowRecord(
  id: string,
  view: LearningView,
  proposals: ReadonlyMap<string, LearningView["proposals"][number]>,
): LearningFlowRecord | undefined {
  const app = newest(view.applications.filter((a) => a.proposalId === id));
  if (app) return applicationRecord(id, app);
  const proposal = proposals.get(id);
  const review = view.reviews.find((r) => r.id === proposal?.reviewId);
  if (
    proposal &&
    review &&
    (proposal.state === "dismissed" || proposal.state === "ticket-created")
  ) {
    const dismissed = proposal.state === "dismissed";
    return {
      id: `proposal:${id}`,
      title: proposal.content.title,
      at: review.completedAt ?? review.createdAt,
      dateLabel: "Source review",
      target: targetLabels[proposal.content.target],
      status: dismissed ? "Dismissed" : "Ticket created",
      tone: "quiet",
      mark: dismissed ? "diamond" : "square",
      description: dismissed
        ? "The proposal was dismissed. Its source review and evidence are retained."
        : "An improvement Ticket was prepared. Implementation and Delivery still need their normal approvals.",
      detailId: `work-review-${review.id}`,
    };
  }
  const comp = newest(view.comparisons.filter((c) => c.proposalId === id));
  if (comp) return comparisonRecord(id, comp);
  if (!proposal || !review) return undefined;
  const applied = proposal.state === "applied";
  return {
    id: `proposal:${id}`,
    title: proposal.content.title,
    at: review.completedAt ?? review.createdAt,
    dateLabel: "Source review",
    target: proposal.targetLabel ?? targetLabels[proposal.content.target],
    status: applied
      ? "Revision unavailable"
      : (openStatusLabels[proposal.comparisonState] ?? "Proposed"),
    tone: proposal.comparisonState === "unconfirmed" || applied ? "attention" : "pending",
    mark: "circle",
    description: applied
      ? "The proposal records an applied decision, but its exact applied revision is not included in this view."
      : `Proposed change, not applied: ${proposal.content.change}`,
    detailId: applied ? `work-review-${review.id}` : `work-proposal-${proposal.id}`,
  };
}

function workReviewRecord(review: LearningView["reviews"][number]): LearningFlowRecord {
  const settled = review.state === "completed" && review.result !== null;
  const omitted = review.result?.proposals.length ?? 0;
  const stateMap: Record<string, string> = { running: "Review running", failed: "Review failed" };
  const status = settled
    ? omitted
      ? "Proposals recorded"
      : "No change proposed"
    : (stateMap[review.state] ?? "Review unconfirmed");
  const fallbackDesc = !settled
    ? "No settled review decision is available. Missing or uncertain evidence does not establish an improvement."
    : omitted
      ? `This review recorded ${omitted} improvement ${omitted === 1 ? "proposal" : "proposals"}. Their current decisions are outside this view.`
      : "This review produced no retained improvement proposal. Keeping the current approach is a valid outcome.";
  return {
    id: `review:${review.id}`,
    title: `Review of ${review.cases.length} work ${review.cases.length === 1 ? "case" : "cases"}`,
    at: review.completedAt ?? review.createdAt,
    dateLabel: review.completedAt ? "Reviewed" : "Review started",
    target: "Work review",
    status,
    tone: settled ? "quiet" : review.state === "running" ? "pending" : "attention",
    mark: settled ? "diamond" : "circle",
    description: review.reason ?? fallbackDesc,
    detailId: `work-review-${review.id}`,
  };
}

/** A bounded view of retained records, not an inference about improvement or causality. */
export function learningFlowRecords(view: LearningView): LearningFlowRecord[] {
  const records: LearningFlowRecord[] = [];
  const proposals = new Map(view.proposals.map((p) => [p.id, p]));
  const reviewIds = new Set(view.proposals.map((p) => p.reviewId));
  const ids = new Set([
    ...proposals.keys(),
    ...view.applications.map((a) => a.proposalId),
    ...view.comparisons.map((c) => c.proposalId),
  ]);
  for (const id of ids) {
    const rec = proposalFlowRecord(id, view, proposals);
    if (rec) records.push(rec);
  }
  for (const review of view.reviews)
    if (review.kind === "work" && !reviewIds.has(review.id)) records.push(workReviewRecord(review));
  return records.toSorted(
    (a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id),
  );
}

function liveAnchor(view: LearningView): LearningFlowPipelineItem {
  if (view.reviewRunning)
    return {
      kind: "anchor",
      id: "anchor:live",
      title: "Review running",
      target: "Active pass",
      status: "Analyzing cases",
      tone: "pending",
      mark: "filled",
      livePulse: true,
      description:
        "A batched review is currently grading retained evidence to identify grounded improvements.",
    };
  if (view.waiting > 0) {
    const phrase = view.waiting === 1 ? "case is" : "cases are";
    return {
      kind: "anchor",
      id: "anchor:live",
      title: "Next review batch",
      target: view.enabled ? "Queued" : "Paused",
      status: `${view.waiting} / 6 waiting`,
      tone: view.enabled ? "pending" : "quiet",
      mark: view.enabled ? "filled" : "square",
      livePulse: view.enabled,
      description: view.enabled
        ? `${view.waiting} selected ${phrase} queued. Starts automatically at 6 cases or after 24 hours.`
        : `${view.waiting} selected ${phrase} waiting, but learning is paused.`,
      action: view.canManage ? (view.enabled ? "review-now" : "resume") : undefined,
    };
  }
  if (!view.enabled) {
    const blockedByParent = !view.parentEnabled && view.scope === "personal";
    return {
      kind: "anchor",
      id: "anchor:live",
      title: "Learning paused",
      target: "Policy",
      status: "Paused",
      tone: "quiet",
      mark: "square",
      description: blockedByParent
        ? "Project learning is paused. Resume project learning to re-enable personal reviews."
        : "Automatic reviews are paused. Existing history and applied edits remain retained.",
      action: view.canManage && !blockedByParent ? "resume" : undefined,
    };
  }
  return {
    kind: "anchor",
    id: "anchor:live",
    title: "Listening",
    target: "Next batch",
    status: "0 / 6 queued",
    tone: "quiet",
    mark: "circle",
    description:
      "Ready for new work. One batched review runs automatically after 6 selected cases or 24 hours.",
  };
}

export function learningFlowPipelineItems(
  view: LearningView,
  visibleRecords: readonly LearningFlowRecord[],
): LearningFlowPipelineItem[] {
  const observed = view.days.reduce((s, d) => s + d.observed, 0);
  const selected = view.days.reduce((s, d) => s + d.selected, 0);
  const reviewed = view.days.reduce((s, d) => s + d.reviewed, 0);
  const observedAnchor: LearningFlowPipelineItem = {
    kind: "anchor",
    id: "anchor:observed",
    title: "Observed work",
    target: "Last 28 days",
    status: observed > 0 ? `${observed} observed · ${selected} selected` : "Waiting for work",
    tone: "quiet",
    mark: observed > 0 ? "circle" : "square",
    description:
      observed > 0
        ? `${observed} settled operations observed (${selected} selected, ${reviewed} reviewed). Failed work and a 1-in-5 sample feed the next review batch.`
        : "Completed work and failures are collected automatically in the background without extra AI calls.",
    action: view.reviews.length > 0 ? "history" : undefined,
  };
  return [
    observedAnchor,
    ...visibleRecords.map((record): LearningFlowPipelineItem => ({ kind: "event", record })),
    liveAnchor(view),
  ];
}
