import type { LearningView } from "#domain/conversation/learning";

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

type LearningProposal = LearningView["proposals"][number];
type LearningReview = LearningView["reviews"][number];
type LearningApplication = LearningView["applications"][number];

const learningTargetLabels = {
  skill: "Skill",
  knowledge: "Wiki",
  input: "Project Input",
  tests: "Tests",
  ci: "Project CI",
  instructions: "Repository instructions",
  "kabiro-defect": "Kabiro defect",
};

const newest = <T extends { createdAt: string }>(items: T[]) =>
  items.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];

function applicationDescription(application: LearningApplication, reverted: boolean): string {
  if (reverted) {
    return "Reverted by an explicit decision. The accepted edit and original revision remain in the record.";
  }
  return `Applied by an explicit human decision. Later use: ${application.subsequent.reviewed} of ${application.subsequent.sampled} sampled cases reviewed, ${application.subsequent.problems} with problems. These observations are not causal proof.`;
}

function applicationFlowRecord(id: string, application: LearningApplication): LearningFlowRecord {
  const reverted = application.state === "reverted";
  const targetLabel = application.targetLabel ?? learningTargetLabels[application.target.kind];
  return {
    id: `proposal:${id}`,
    title: application.title,
    at: application.revertedAt ?? application.createdAt,
    dateLabel: application.revertedAt ? "Reverted" : "Applied",
    target: `${targetLabel} · v${application.appliedVersion}`,
    status: reverted ? "Reverted" : `Applied v${application.appliedVersion}`,
    tone: reverted ? "quiet" : "applied",
    mark: reverted ? "square" : "filled",
    description: applicationDescription(application, reverted),
    detailId: `work-application-${application.id}`,
  };
}

function closedProposalFlowRecord(
  id: string,
  proposal: LearningProposal,
  review: LearningReview,
): LearningFlowRecord {
  const dismissed = proposal.state === "dismissed";
  return {
    id: `proposal:${id}`,
    title: proposal.content.title,
    at: review.completedAt ?? review.createdAt,
    dateLabel: "Source review",
    target: learningTargetLabels[proposal.content.target],
    status: dismissed ? "Dismissed" : "Ticket created",
    tone: "quiet",
    mark: dismissed ? "diamond" : "square",
    description: dismissed
      ? "The proposal was dismissed. Its source review and evidence are retained."
      : "An improvement Ticket was prepared. Implementation and Delivery still need their normal approvals.",
    detailId: `work-review-${review.id}`,
  };
}

function openProposalStatus(proposal: LearningProposal): string {
  if (proposal.state === "applied") return "Revision unavailable";
  return "Proposed";
}

function openProposalFlowRecord(
  id: string,
  proposal: LearningProposal,
  review: LearningReview,
): LearningFlowRecord {
  const applied = proposal.state === "applied";
  return {
    id: `proposal:${id}`,
    title: proposal.content.title,
    at: review.completedAt ?? review.createdAt,
    dateLabel: "Source review",
    target: proposal.targetLabel ?? learningTargetLabels[proposal.content.target],
    status: openProposalStatus(proposal),
    tone: applied ? "attention" : "pending",
    mark: "circle",
    description: applied
      ? "The proposal records an applied decision, but its exact applied revision is not included in this view."
      : `Proposed change, not applied: ${proposal.content.change}`,
    detailId: applied ? `work-review-${review.id}` : `work-proposal-${proposal.id}`,
  };
}

function proposalFlowRecord(
  id: string,
  view: LearningView,
  proposals: ReadonlyMap<string, LearningProposal>,
): LearningFlowRecord | undefined {
  const proposal = proposals.get(id);
  const review = view.reviews.find((item) => item.id === proposal?.reviewId);
  const application = newest(view.applications.filter((item) => item.proposalId === id));
  if (application) return applicationFlowRecord(id, application);
  if (proposal?.state === "dismissed" || proposal?.state === "ticket-created") {
    return review ? closedProposalFlowRecord(id, proposal, review) : undefined;
  }
  if (proposal && review) return openProposalFlowRecord(id, proposal, review);
  return undefined;
}

function reviewStatus(
  review: LearningReview,
  settled: boolean,
  running: boolean,
  omitted: number,
): string {
  if (settled) return omitted ? "Proposals recorded" : "No change proposed";
  if (running) return "Review running";
  if (review.state === "failed") return "Review failed";
  return "Review unconfirmed";
}

function reviewDescription(review: LearningReview, settled: boolean, omitted: number): string {
  if (review.reason) return review.reason;
  if (!settled) {
    return "No settled review decision is available. Missing or uncertain evidence does not establish an improvement.";
  }
  if (omitted) {
    return `This review recorded ${omitted} improvement ${omitted === 1 ? "proposal" : "proposals"}. Their current decisions are outside this view.`;
  }
  return "This review produced no retained improvement proposal. Keeping the current approach is a valid outcome.";
}

function workReviewFlowRecord(review: LearningReview): LearningFlowRecord {
  const settled = review.state === "completed" && review.result !== null;
  const running = review.state === "running";
  const omitted = review.result?.proposals.length ?? 0;
  return {
    id: `review:${review.id}`,
    title: `Review of ${review.cases.length} work ${review.cases.length === 1 ? "case" : "cases"}`,
    at: review.completedAt ?? review.createdAt,
    dateLabel: review.completedAt ? "Reviewed" : "Review started",
    target: "Work review",
    status: reviewStatus(review, settled, running, omitted),
    tone: settled ? "quiet" : running ? "pending" : "attention",
    mark: settled ? "diamond" : "circle",
    description: reviewDescription(review, settled, omitted),
    detailId: `work-review-${review.id}`,
  };
}

/** A bounded view of retained records, not an inference about improvement or causality. */
export function learningFlowRecords(view: LearningView): LearningFlowRecord[] {
  const records: LearningFlowRecord[] = [];
  const proposals = new Map(view.proposals.map((proposal) => [proposal.id, proposal]));
  const reviewIds = new Set(view.proposals.map((proposal) => proposal.reviewId));
  const ids = new Set([...proposals.keys(), ...view.applications.map((item) => item.proposalId)]);
  for (const id of ids) {
    const record = proposalFlowRecord(id, view, proposals);
    if (record) records.push(record);
  }
  for (const review of view.reviews) {
    // Calibration is about the judge, not the Project learning a new method.
    if (review.kind !== "work" || reviewIds.has(review.id)) continue;
    records.push(workReviewFlowRecord(review));
  }
  return records.toSorted(
    (a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id),
  );
}

export type LearningFlowPipelineItem =
  | {
      kind: "event";
      record: LearningFlowRecord;
    }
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
      action?: "review-now" | "history" | undefined;
    };

function observedPipelineAnchor(view: LearningView): LearningFlowPipelineItem {
  const observed = view.days.reduce((acc, day) => acc + day.observed, 0);
  const selected = view.days.reduce((acc, day) => acc + day.selected, 0);
  const reviewed = view.days.reduce((acc, day) => acc + day.reviewed, 0);
  return {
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
}

function waitingLiveAnchor(view: LearningView): LearningFlowPipelineItem {
  const casePhrase = view.waiting === 1 ? "case is" : "cases are";
  const action = view.canManage ? "review-now" : undefined;
  return {
    kind: "anchor",
    id: "anchor:live",
    title: "Next review batch",
    target: "Queued",
    status: `${view.waiting} / 6 waiting`,
    tone: "pending",
    mark: "filled",
    livePulse: true,
    description: `${view.waiting} selected ${casePhrase} queued. Starts automatically at 6 cases or after 24 hours.`,
    action,
  };
}

function livePipelineAnchor(view: LearningView): LearningFlowPipelineItem {
  if (view.reviewRunning) {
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
  }
  if (view.waiting > 0) return waitingLiveAnchor(view);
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
  return [
    observedPipelineAnchor(view),
    ...visibleRecords.map((record): LearningFlowPipelineItem => ({ kind: "event", record })),
    livePipelineAnchor(view),
  ];
}

type Point = { x: number; y: number };

const laneVerticalPositions = [0.51, 0.59, 0.43, 0.53] as const;

function layoutHeight(mobile: boolean, count: number): number {
  if (mobile) return Math.max(204, count * 116 + 40);
  if (count === 1) return 240;
  if (count === 2) return 288;
  return 320;
}

function layoutNodeLabelX(
  mobile: boolean,
  index: number,
  count: number,
  width: number,
  x: number,
  labelWidth: number,
): number {
  if (mobile) return 82;
  if (index === 0 && count > 1) return 12;
  if (index === count - 1 && count > 1) return width - labelWidth - 12;
  return x - labelWidth / 2;
}

function layoutNode(index: number, count: number, width: number, height: number, mobile: boolean) {
  const verticalPosition = laneVerticalPositions[index % 4] ?? 0.53;
  const x = mobile
    ? 34 + Math.sin(index * 1.7) * 10
    : count === 1
      ? width / 2
      : 62 + (index * (width - 124)) / (count - 1);
  const y = mobile
    ? count === 1
      ? height / 2
      : 52 + (index * (height - 104)) / (count - 1)
    : height * verticalPosition;
  const labelWidth = mobile ? width - 88 : Math.min(152, width / Math.max(1, count) - 8);
  return {
    x,
    y,
    label: {
      x: layoutNodeLabelX(mobile, index, count, width, x, labelWidth),
      y: mobile ? y - 34 : index % 2 === 0 ? 12 : height - 80,
      width: labelWidth,
    },
  };
}

function strandOffset(t: number, strand: number, fan: boolean, mobile: boolean): number {
  if (!fan) return strand * (mobile ? 0.65 : 0.9);
  const spread = Math.sin((t * Math.PI) / 2);
  const wave =
    Math.sin(t * Math.PI * 2 + strand * 0.18) *
    Math.sin(t * Math.PI) *
    (strand / 13) *
    (mobile ? 2 : 11);
  return strand * spread * (mobile ? 1 : 3.2) + wave;
}

function interpolateFlowPoint(
  anchors: readonly Point[],
  mobile: boolean,
  t: number,
  strand: number,
  fan = true,
): Point {
  const scaled = t * (anchors.length - 1);
  const segment = Math.min(anchors.length - 2, Math.floor(scaled));
  const u = scaled - segment;
  const from = anchors[segment];
  const to = anchors[segment + 1];
  if (!from || !to) throw new RangeError("The learning flow segment is outside its layout");
  const smooth = u * u * (3 - 2 * u);
  // The strands leave one inlet and fan out continuously, rather than
  // reconverging at every record. They are schematic, not separate runs.
  const offset = strandOffset(t, strand, fan, mobile);
  return mobile
    ? { x: from.x + (to.x - from.x) * smooth + offset, y: from.y + (to.y - from.y) * u }
    : { x: from.x + (to.x - from.x) * u, y: from.y + (to.y - from.y) * smooth + offset };
}

/** Schematic order only. Fiber count, distance and width do not encode measurements. */
export function learningFlowLayout(width: number, count: number) {
  const mobile = width < 520;
  const height = layoutHeight(mobile, count);
  const nodes = Array.from({ length: count }, (_, index) =>
    layoutNode(index, count, width, height, mobile),
  );
  const first = nodes[0];
  const last = nodes.at(-1);
  const anchors: Point[] =
    first && last
      ? [
          mobile ? { x: first.x, y: 8 } : { x: 8, y: first.y },
          ...nodes,
          mobile ? { x: last.x, y: height - 8 } : { x: width - 8, y: last.y },
        ]
      : [];
  const point = (t: number, strand: number, fan = true) =>
    interpolateFlowPoint(anchors, mobile, t, strand, fan);
  function path(strand: number, start = 0, end = 1, fan = true) {
    if (!count) return "";
    const steps = Math.ceil((end - start) * (count + 1) * 36);
    return Array.from({ length: steps + 1 }, (_, index) => {
      const p = point(start + ((end - start) * index) / steps, strand, fan);
      return `${index ? "L" : "M"}${p.x.toFixed(2)},${p.y.toFixed(2)}`;
    }).join(" ");
  }
  const threads = Array.from({ length: 27 }, (_, index) => path(index - 13));
  const selections = nodes.map((_, index) => {
    const start = (index + 0.35) / (count + 1);
    const end = (index + 1.65) / (count + 1);
    return {
      start: point(start, 0),
      end: point(end, 0),
      ribbon: path(0, start, end, false),
      paths: Array.from({ length: 13 }, (_, strand) => path(strand - 6, start, end, false)),
    };
  });
  return { width, height, mobile, nodes, threads, selections };
}
