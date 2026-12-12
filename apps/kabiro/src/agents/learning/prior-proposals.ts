import { createHash } from "node:crypto";
import { z } from "zod";
import {
  applyLearningEdit,
  type LearningCase,
  type LearningEdit,
  type LearningResult,
  LearningResultRejected,
  learningEdit,
  validateLearningResult,
} from "#domain/learning";

export type PriorProposal = {
  id: string;
  state: string;
  applicationState: string | null;
  content: Pick<LearningResult["proposals"][number], "title" | "target" | "change" | "edit">;
};

type PriorEdit =
  | LearningEdit
  | { target: LearningEdit["target"]; passagesOmitted: true; passagesDigest: string };

const historyEntry = z.object({
  id: z.uuid(),
  state: z.string(),
  applicationState: z.string().nullable(),
  target: z.string(),
  edit: z.unknown(),
});

const rejectLink = (): never => {
  throw new LearningResultRejected("A related proposal must match observed pending guidance");
};

export function relatedProposalEdit(
  finding: LearningResult["findings"][number],
  cases: LearningCase[],
): LearningEdit | null {
  if (!finding.relatedProposalId) return null;
  const scope = cases[0];
  if (
    !scope ||
    finding.dimension !== "method" ||
    cases.some(
      (c) =>
        c.projectId !== scope.projectId ||
        c.ownerId !== scope.ownerId ||
        c.developerOnly !== scope.developerOnly,
    )
  )
    return rejectLink();

  const history = cases.flatMap((c) =>
    c.evidence.filter(
      (s) => s.kind === "configuration" && s.id.startsWith("learning:prior-proposals:"),
    ),
  );
  if (history.length !== 1 || history[0]?.truncated) return rejectLink();

  let entries: z.infer<typeof historyEntry>[];
  try {
    entries = z
      .array(historyEntry)
      .max(12)
      .parse(JSON.parse(history[0]?.body ?? ""));
  } catch {
    return rejectLink();
  }

  const matches = entries.filter((item) => item.id === finding.relatedProposalId);
  const previous = matches[0];
  if (
    matches.length !== 1 ||
    !previous ||
    previous.state !== "proposed" ||
    previous.applicationState !== null
  )
    return rejectLink();

  const parsed = learningEdit.safeParse(previous.edit);
  if (!parsed.success || previous.target !== parsed.data.target.kind) return rejectLink();
  const edit = parsed.data;
  const { target } = edit;

  for (const id of finding.caseIds) {
    const source = cases.find((item) => item.id === id);
    const hasObservedWork = source?.evidence.some(
      (item) =>
        finding.evidenceIds.includes(item.id) &&
        (item.kind === "outcome" || item.kind === "artifact" || item.kind === "feedback"),
    );
    const observed = source?.targets.find(
      (item) =>
        item.target.kind === target.kind &&
        item.target.id === target.id &&
        item.target.revisionId === target.revisionId &&
        item.target.version === target.version &&
        item.target.field === target.field &&
        !item.truncated &&
        finding.evidenceIds.includes(item.evidenceId) &&
        source.evidence.some(
          (ev) => ev.id === item.evidenceId && ev.kind === "configuration" && !ev.truncated,
        ),
    );
    if (!hasObservedWork || !observed) return rejectLink();
    try {
      applyLearningEdit(observed.text, edit);
    } catch {
      return rejectLink();
    }
  }
  return edit;
}

export function validateWorkReviewResult(input: unknown, cases: LearningCase[]): LearningResult {
  const result = validateLearningResult(input, cases);
  for (const finding of result.findings) relatedProposalEdit(finding, cases);
  return result;
}

export function priorProposalEvidence(
  previous: PriorProposal[],
  judgeKey: string,
): LearningCase["evidence"][number] {
  let truncated = previous.some((item) => item.content.change.length > 400);
  const history = previous.map((item) => ({
    id: item.id,
    state: item.state,
    applicationState: item.applicationState,
    title: item.content.title,
    target: item.content.target,
    change: item.content.change.slice(0, 400),
    edit: (item.content.edit ?? null) as PriorEdit | null,
  }));

  let body = JSON.stringify(history);
  const byEditSize = [...history].sort(
    (a, b) => JSON.stringify(b.edit).length - JSON.stringify(a.edit).length,
  );
  for (const item of byEditSize) {
    if (body.length <= 12_000) break;
    if (!item.edit || !("before" in item.edit)) continue;
    truncated = true;
    const { target, before, after } = item.edit;
    item.edit = {
      target,
      passagesOmitted: true,
      passagesDigest: createHash("sha256").update(JSON.stringify({ before, after })).digest("hex"),
    };
    body = JSON.stringify(history);
  }
  while (body.length > 12_000 && history.some((item) => item.title.length || item.change.length)) {
    truncated = true;
    for (const item of history) {
      item.title = item.title.slice(0, Math.floor(item.title.length / 2));
      item.change = item.change.slice(0, Math.floor(item.change.length / 2));
    }
    body = JSON.stringify(history);
  }

  return { id: `learning:prior-proposals:${judgeKey}`, kind: "configuration", truncated, body };
}
