import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  like,
  lte,
  notExists,
  notInArray,
  notLike,
  or,
  sql as typedSQL,
} from "drizzle-orm";
import { type createDatabase, drizzleTransaction } from "#db/client";
import {
  agentTurn,
  candidateReview,
  conversationEntry,
  knowledgePage,
  libraryItem,
  monitoringHook,
  monitoringIncident,
  project,
  reviewFeedback,
  learningCase as savedCase,
  ticketRevision,
  usageOperation,
  verification,
} from "#db/schema";
import { verificationReviewReasons } from "#domain/agent-execution";
import {
  type LearningCase,
  type LearningTarget,
  learningCase,
  sampleLearningCase,
} from "#domain/learning";
import {
  objectStorageConfigured,
  type PrivateObjects,
  readJsonBlob,
} from "../../platform/storage/objects";
import {
  learningEnabledIn,
  notifyLearningInvalidation,
  storeLearningCaseSnapshot,
} from "./support";

export type LearningSourceCursor = { at: string; id: string };
type LearningDatabase = ReturnType<typeof createDatabase>;
type LearningDrizzle = ReturnType<typeof drizzleTransaction>;
type SourceOp = {
  id: string;
  projectId: string;
  userId: string;
  purpose: string;
  outcome: LearningCase["outcome"];
  settledAt: Date;
  cursorAt: string;
};
type Meta = { activity: string; outcome: LearningCase["outcome"]; settledAt: Date };
type TurnRow = typeof agentTurn.$inferSelect;
type Rec = Record<string, unknown>;

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const asStr = (v: unknown, fb = "") => (typeof v === "string" ? v : fb);
const asOptStr = (v: unknown) => (typeof v === "string" ? v : null);
const asRec = (v: unknown): Rec =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
const pick = (r: Rec, keys: readonly string[]): Rec =>
  Object.fromEntries(keys.map((k) => [k, r[k]]));
const meta = (op: SourceOp, patch: Partial<Meta> = {}): Meta => ({
  activity: op.purpose,
  outcome: op.outcome,
  settledAt: op.settledAt,
  ...patch,
});

function capUtf8(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value) <= maxBytes) return value;
  let out = value.slice(0, maxBytes);
  while (Buffer.byteLength(out) > maxBytes) out = out.slice(0, Math.floor(out.length * 0.75));
  return out;
}

function createCollector() {
  const evidence: LearningCase["evidence"] = [];
  const targets: LearningCase["targets"] = [];
  const reasons: string[] = [];
  return {
    add(
      id: string,
      kind: LearningCase["evidence"][number]["kind"],
      value: unknown,
      limit = 4_000,
      pre = false,
    ) {
      if (value == null) return;
      const body = typeof value === "string" ? value : JSON.stringify(value);
      const excerpt = body?.slice(0, limit);
      if (excerpt?.trim())
        evidence.push({ id, kind, body: excerpt, truncated: pre || body.length > excerpt.length });
    },
    editable(target: LearningTarget, evidenceId: string, value: unknown) {
      if (typeof value !== "string" || targets.length >= 8) return;
      const text = value.slice(0, 4_000);
      if (text.trim())
        targets.push({ target, evidenceId, text, truncated: text.length < value.length });
    },
    reason(...list: string[]) {
      for (const r of list) if (r && !reasons.includes(r)) reasons.push(r);
    },
    finalize(op: SourceOp, m: Meta) {
      evidence.splice(24);
      const active = targets.filter((t) => evidence.some((e) => e.id === t.evidenceId));
      const budget = Math.max(0, 20_000 - active.length * 256);
      const total =
        evidence.reduce((s, e) => s + Buffer.byteLength(e.body), 0) +
        active.reduce((s, t) => s + Buffer.byteLength(t.text), 0);
      if (total > budget) {
        const cap = Math.floor(budget / Math.max(1, evidence.length + active.length));
        for (const item of evidence) {
          const c = capUtf8(item.body, cap);
          item.truncated ||= c.length < item.body.length;
          item.body = c;
        }
        for (const item of active) {
          const c = capUtf8(item.text, cap);
          item.truncated ||= c.length < item.text.length;
          item.text = c;
        }
      }
      const retained = evidence.filter((i) => i.body.trim());
      return learningCase.parse({
        id: op.id,
        projectId: op.projectId,
        ...m,
        settledAt: new Date(m.settledAt).toISOString(),
        evidence: retained,
        targets: active.filter((t) => t.text.trim() && retained.some((i) => i.id === t.evidenceId)),
        ...(reasons.length ? { reviewReasons: reasons } : {}),
      });
    },
  };
}
type Collector = ReturnType<typeof createCollector>;

const hasBlockingFinding = (result: unknown) =>
  Array.isArray(asRec(result)["findings"]) &&
  (asRec(result)["findings"] as unknown[]).some((e) => asRec(e)["severity"] === "blocking");

async function collectBuildFeedback(
  db: LearningDrizzle,
  turn: TurnRow,
  turnMeta: Rec,
  sha: string | null,
  c: Collector,
) {
  const batchIds = Array.isArray(turnMeta["reviewFeedbackBatch"])
    ? (turnMeta["reviewFeedbackBatch"] as unknown[])
        .map((e) => asOptStr(asRec(e)["id"]))
        .filter((v): v is string => Boolean(v && uuidRe.test(v)))
    : [];
  const preds = [
    ...(batchIds.length ? [inArray(reviewFeedback.id, batchIds)] : []),
    ...(sha && turn.changeId
      ? [and(eq(reviewFeedback.changeId, turn.changeId), eq(reviewFeedback.commitSha, sha))]
      : []),
  ];
  if (!preds.length) return;
  const rows = await db
    .select({ commit: reviewFeedback.commitSha, messages: reviewFeedback.messages })
    .from(reviewFeedback)
    .where(or(...preds));
  const msgs = rows
    .flatMap((r) =>
      (Array.isArray(r.messages) ? r.messages : []).map((m) => ({
        id: asStr(asRec(m)["id"]),
        body: asStr(asRec(m)["body"]),
        commit: r.commit,
        at: asStr(asRec(m)["createdAt"]),
      })),
    )
    .filter((m) => Boolean(m.id))
    .sort((a, b) => a.at.localeCompare(b.at))
    .slice(0, 4);
  for (const item of msgs)
    c.add(
      `feedback:${item.id}`,
      "feedback",
      { id: item.id, body: item.body, commit: item.commit },
      2_000,
    );
  if (msgs.length) c.reason("human-review-feedback");
}

async function collectBuildEvidence(
  db: LearningDrizzle,
  op: SourceOp,
  turn: TurnRow,
  authority: Rec,
  c: Collector,
) {
  const turnMeta = asRec(turn.meta);
  const sha = asOptStr(turnMeta["committedSha"]);
  if (sha && turn.changeId) {
    const [chk] = await db
      .select()
      .from(verification)
      .where(and(eq(verification.changeId, turn.changeId), eq(verification.commitSha, sha)))
      .orderBy(desc(verification.createdAt))
      .limit(1);
    if (
      op.outcome === "completed" &&
      !chk?.completedAt &&
      Date.now() - new Date(op.settledAt).getTime() < 86_400_000
    )
      return false;
    c.add(
      `commit:${turn.id}`,
      "artifact",
      {
        id: turn.id,
        sha,
        parent: asOptStr(turnMeta["parentSha"]),
        state: turn.state,
        changeId: turn.changeId,
      },
      1_000,
    );
    if (chk) {
      const diag = asRec(chk.meta)["diagnosis"] ?? null;
      c.add(
        `verification:${chk.id}`,
        "artifact",
        {
          commit: sha,
          ...pick(chk as unknown as Rec, ["id", "state", "summary", "completedAt"]),
          diagnosis: diag,
        },
        12_000,
      );
      c.reason(
        ...(chk.state !== "succeeded"
          ? ["verification-not-successful"]
          : verificationReviewReasons(asRec(diag)["receipt"] ?? null, sha)),
      );
    } else c.reason(...verificationReviewReasons(null, sha));
  } else c.reason("missing-verification-evidence");

  const reqId = asOptStr(authority["requirementRevisionId"]);
  if (reqId && uuidRe.test(reqId)) {
    const [req] = await db
      .select({ content: ticketRevision.canonicalContent })
      .from(ticketRevision)
      .where(and(eq(ticketRevision.id, reqId), eq(ticketRevision.kind, "requirement")));
    if (req) c.add(`requirements:${reqId}`, "task", req.content, 3_000);
  }
  await collectBuildFeedback(db, turn, turnMeta, sha, c);
  return true;
}

async function collectTurnConversation(
  db: LearningDrizzle,
  turn: TurnRow,
  input: Rec,
  c: Collector,
) {
  if (!turn.conversationId) return;
  const qId = asOptStr(input["questionEntryId"]);
  if (qId && uuidRe.test(qId)) {
    const [q] = await db
      .select({ body: conversationEntry.body, payload: conversationEntry.payload })
      .from(conversationEntry)
      .where(
        and(
          eq(conversationEntry.id, qId),
          eq(conversationEntry.conversationId, turn.conversationId),
        ),
      );
    if (q) c.add(`question:${qId}`, "task", q, 3_000);
  }
  const entries = await db
    .select()
    .from(conversationEntry)
    .where(
      and(
        eq(conversationEntry.conversationId, turn.conversationId),
        inArray(conversationEntry.actor, ["project-agent", "change-agent"]),
        gte(conversationEntry.createdAt, turn.createdAt),
        lte(conversationEntry.createdAt, turn.updatedAt),
        eq(
          typedSQL<string>`coalesce(${conversationEntry.payload}->>'contextId','')`,
          String(input["contextId"] ?? ""),
        ),
      ),
    )
    .orderBy(asc(conversationEntry.ordinal))
    .limit(3);
  for (const e of entries)
    c.add(
      `entry:${e.id}`,
      "outcome",
      {
        body: e.body,
        citations: e.citations,
        requirement: e.payload["requirement"],
        design: e.payload["technicalDesignRevisionId"],
      },
      2_000,
    );
}

async function collectTurnSkills(db: LearningDrizzle, rawIds: unknown, c: Collector) {
  const ids = Array.isArray(rawIds) ? rawIds.filter((v): v is string => typeof v === "string") : [];
  if (!ids.length) return;
  const skills = await db
    .select()
    .from(libraryItem)
    .where(and(eq(libraryItem.kind, "skill"), inArray(libraryItem.currentRevisionId, ids)))
    .orderBy(asc(libraryItem.currentRevisionId))
    .limit(6);
  for (const s of skills) {
    if (!s.currentRevisionId || s.scope === "personal") continue;
    const content: Rec = {
      ...pick(asRec(s.currentContent), ["key", "name", "description", "roles", "instructions"]),
      omitted: "Bundled references and executable resources are not copied into this review.",
    };
    c.add(
      `skill:${s.currentRevisionId}`,
      "configuration",
      {
        id: s.currentRevisionId,
        version: s.latestRevision,
        digest: s.currentContentDigest,
        scope: s.scope,
        libraryId: s.id,
        content,
      },
      2_000,
    );
    for (const field of ["instructions", "description"] as const)
      c.editable(
        {
          kind: "skill",
          id: s.id,
          revisionId: s.currentRevisionId,
          version: s.latestRevision,
          field,
        },
        `skill:${s.currentRevisionId}`,
        content[field],
      );
  }
}

async function collectTurnEvidence(
  db: LearningDrizzle,
  op: SourceOp,
  turnId: string,
  c: Collector,
): Promise<Meta | null> {
  const [turn] = await db
    .select()
    .from(agentTurn)
    .where(
      and(
        eq(agentTurn.id, turnId),
        eq(agentTurn.projectId, op.projectId),
        inArray(agentTurn.state, ["completed", "failed", "stopped"]),
      ),
    );
  if (!turn) return null;
  if (turn.state !== "completed") c.reason("turn-not-completed");
  const [input, authority, turnMeta] = [asRec(turn.input), asRec(turn.authority), asRec(turn.meta)];
  c.add(
    `turn:${turn.id}:task`,
    "task",
    pick(input, ["kind", "text", "answer", "intent", "sourceCommit"]),
  );
  c.add(
    `turn:${turn.id}:configuration`,
    "configuration",
    pick(authority, ["modelId", "mode", "requirementRevisionId", "skillRevisionIds"]),
    1_000,
  );
  c.add(`turn:${turn.id}:summary`, "outcome", turn.outcomeSummary);
  await collectTurnConversation(db, turn, input, c);

  const [design] = await db
    .select()
    .from(ticketRevision)
    .where(and(eq(ticketRevision.kind, "technical_design"), eq(ticketRevision.turnId, turn.id)))
    .orderBy(asc(ticketRevision.ordinal))
    .limit(1);
  if (design)
    c.add(
      `technical-design:${design.id}`,
      "artifact",
      {
        id: design.id,
        content: design.canonicalContent,
        commit: asStr(asRec(design.meta)["sourceCommit"]),
        citations: asRec(design.meta)["citations"] ?? [],
      },
      6_000,
    );
  if (authority["mode"] === "build" && !(await collectBuildEvidence(db, op, turn, authority, c)))
    return null;

  const sha = asOptStr(turnMeta["committedSha"]);
  const revFilter = or(
    eq(candidateReview.turnId, turn.id),
    ...(sha && turn.changeId
      ? [and(eq(candidateReview.changeId, turn.changeId), eq(candidateReview.commitSha, sha))]
      : []),
  );
  const reviews = await db
    .select()
    .from(candidateReview)
    .where(and(revFilter, isNotNull(candidateReview.completedAt)))
    .orderBy(asc(candidateReview.ordinal))
    .limit(2);
  for (const r of reviews) {
    if (r.state === "changes-requested" || hasBlockingFinding(r.result))
      c.reason("candidate-review-changes-requested");
    c.add(
      `candidate-review:${r.id}`,
      "artifact",
      {
        id: r.id,
        result: r.result,
        evidence: await readJsonBlob(r.evidence),
        commit: r.commitSha,
        base: r.baseSha,
        state: r.state,
      },
      6_000,
    );
  }
  await collectTurnSkills(db, turnMeta["loadedSkillRevisionIds"], c);
  const artifacts = (
    Array.isArray(turnMeta["learningArtifacts"]) ? turnMeta["learningArtifacts"] : []
  ) as Array<{ ordinal: number; reference: string; body: string; truncated: boolean }>;
  for (const a of artifacts.toSorted((x, y) => x.ordinal - y.ordinal))
    c.add(
      `turn:${turn.id}:source:${a.ordinal}`,
      "artifact",
      `${a.reference}\n${a.body}`,
      2_500,
      a.truncated,
    );
  return meta(op, { activity: String(input["kind"] ?? op.purpose) });
}

function extractGenerations(state: Rec | null | undefined) {
  const seen = new Set<string>();
  return [
    state?.["generation"],
    ...(Array.isArray(state?.["generations"]) ? state["generations"] : []),
  ].filter((item): item is Rec => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false;
    const id = asOptStr((item as Rec)["id"]);
    if (id && seen.has(id)) return false;
    if (id) seen.add(id);
    return true;
  });
}

async function queryDueWikiOps(db: LearningDrizzle) {
  const projects = await db
    .select({ id: project.id, knowledgeState: project.knowledgeState })
    .from(project)
    .where(
      and(
        typedSQL`COALESCE((${project.learningPolicy}->'project'->>'enabled')::boolean, true) <> false`,
        typedSQL`((jsonb_typeof(${project.knowledgeState}->'generation')='object' AND (${project.knowledgeState}->'generation'->>'completedAt')::timestamptz > now()-interval '3 days')
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${project.knowledgeState}->'generations')='array' THEN ${project.knowledgeState}->'generations' ELSE '[]'::jsonb END) AS gen WHERE (gen->>'completedAt')::timestamptz > now()-interval '3 days'))`,
      ),
    );
  const cutoff = Date.now() - 3 * 86_400_000;
  const cands = projects
    .flatMap((row) =>
      extractGenerations(row.knowledgeState).flatMap((e) => {
        const [genId, completedAt] = [asOptStr(e["id"]), asOptStr(e["completedAt"])];
        const ms = completedAt ? Date.parse(completedAt) : Number.NaN;
        return !genId || !completedAt || Number.isNaN(ms) || ms <= cutoff
          ? []
          : [
              {
                id: `wiki:${genId}`,
                projectId: row.id,
                userId: asOptStr(e["createdBy"]),
                settledAt: new Date(ms),
                cursorAt: completedAt,
              },
            ];
      }),
    )
    .sort((a, b) => a.settledAt.getTime() - b.settledAt.getTime() || a.id.localeCompare(b.id));
  if (!cands.length) return [];
  const ids = [...new Set(cands.map((c) => c.id))];
  const baseId = (col: typeof savedCase.id | typeof usageOperation.id) =>
    typedSQL<string>`split_part(${col}, ':', 1) || ':' || split_part(${col}, ':', 2)`;
  const [existing, usage] = await Promise.all([
    db
      .select({ baseId: baseId(savedCase.id) })
      .from(savedCase)
      .where(and(like(savedCase.id, "wiki:%"), inArray(baseId(savedCase.id), ids))),
    db
      .select({ projectId: usageOperation.projectId, baseId: baseId(usageOperation.id) })
      .from(usageOperation)
      .where(
        and(
          eq(usageOperation.purpose, "wiki"),
          inArray(usageOperation.projectId, [...new Set(cands.map((c) => c.projectId))]),
          isNotNull(usageOperation.settledAt),
          like(usageOperation.id, "wiki:%:%"),
          inArray(baseId(usageOperation.id), ids),
        ),
      ),
  ]);
  const [exSet, setSet] = [
    new Set(existing.map((r) => r.baseId)),
    new Set(usage.map((r) => `${r.projectId}:${r.baseId}`)),
  ];
  return cands
    .filter((c) => !exSet.has(c.id) && setSet.has(`${c.projectId}:${c.id}`))
    .slice(0, 20)
    .map((c) => ({
      ...c,
      purpose: "wiki",
      outcome: "completed" as SourceOp["outcome"],
      wiki: true,
    }));
}

async function queryDueOps(db: LearningDrizzle, cursor: LearningSourceCursor | null) {
  const [usageRows, wikiRows] = await Promise.all([
    db
      .select({
        id: usageOperation.id,
        projectId: usageOperation.projectId,
        userId: usageOperation.userId,
        purpose: usageOperation.purpose,
        outcome: usageOperation.outcome,
        settledAt: usageOperation.settledAt,
        cursorAt: typedSQL<string>`${usageOperation.settledAt}::text`.as("cursorAt"),
        wiki: typedSQL<boolean>`false`.as("wiki"),
      })
      .from(usageOperation)
      .where(
        and(
          isNotNull(usageOperation.settledAt),
          isNotNull(usageOperation.projectId),
          isNotNull(usageOperation.userId),
          notInArray(usageOperation.purpose, ["probe", "learning"]),
          notLike(usageOperation.id, "wiki:%"),
          notExists(
            db
              .select({ id: project.id })
              .from(project)
              .where(
                and(
                  eq(project.id, usageOperation.projectId),
                  typedSQL<boolean>`(${project.learningPolicy}->'project'->>'enabled')::boolean = false`,
                ),
              ),
          ),
          cursor
            ? typedSQL`(${usageOperation.settledAt},${usageOperation.id}) > (${cursor.at}::timestamptz,${cursor.id})`
            : undefined,
          notExists(
            db
              .select({ id: savedCase.id })
              .from(savedCase)
              .where(eq(savedCase.id, usageOperation.id)),
          ),
        ),
      )
      .orderBy(asc(usageOperation.settledAt), asc(usageOperation.id))
      .limit(100),
    queryDueWikiOps(db),
  ]);
  return [...usageRows, ...wikiRows].sort(
    (a, b) =>
      (a.settledAt?.getTime() ?? 0) - (b.settledAt?.getTime() ?? 0) || a.id.localeCompare(b.id),
  );
}

async function collectMonitoringEvidence(
  db: LearningDrizzle,
  op: SourceOp,
  incidentId: string,
  c: Collector,
): Promise<Meta | null> {
  const [row] = await db
    .select({ inc: monitoringIncident, hook: monitoringHook })
    .from(monitoringIncident)
    .innerJoin(monitoringHook, eq(monitoringHook.id, monitoringIncident.hookId))
    .where(
      and(
        eq(monitoringIncident.id, incidentId),
        eq(monitoringIncident.projectId, op.projectId),
        isNotNull(monitoringIncident.settledAt),
      ),
    );
  if (!row) return null;
  const { inc, hook } = row;
  const m = asRec(inc.meta);
  const instructions =
    typeof asRec(m["policySnapshot"])["instructions"] === "string"
      ? (asRec(m["policySnapshot"])["instructions"] as string)
      : hook.instructions;
  c.reason("monitoring-incident");
  c.add(`input:${incidentId}:task`, "task", { title: inc.title, instructions });
  c.add(
    `input:${incidentId}:outcome`,
    "outcome",
    { state: inc.state, diagnosis: m["diagnosis"] ?? null, reason: inc.reason },
    8_000,
  );
  c.add(`input:${incidentId}:configuration`, "configuration", {
    policyId: inc.policyId,
    payloadDigest: asOptStr(m["payloadDigest"]),
    ...pick(asRec(m["skillAssignment"]), ["revisionIds", "requiredRevisionIds", "codeAccess"]),
    omitted: "Raw webhook context and private admission context are not shared work evidence.",
  });
  if (hook.policyId === inc.policyId)
    c.editable(
      {
        kind: "input",
        id: hook.id,
        revisionId: inc.policyId,
        version: hook.version,
        field: "instructions",
      },
      `input:${incidentId}:task`,
      instructions,
    );
  return meta(op, { activity: "input" });
}

async function collectWikiEvidence(
  db: LearningDrizzle,
  op: SourceOp,
  generationId: string,
  c: Collector,
): Promise<Meta | null> {
  const [proj] = await db
    .select({ knowledgeState: project.knowledgeState })
    .from(project)
    .where(eq(project.id, op.projectId));
  const found = extractGenerations(proj?.knowledgeState).find(
    (e) => e["id"] === generationId && typeof e["completedAt"] === "string",
  );
  if (!found || typeof found["completedAt"] !== "string") return null;
  const gen = {
    state: asStr(found["state"]),
    commit: asStr(found["sourceCommitSha"]),
    failure: asOptStr(found["failure"]),
    pages: typeof found["pageCount"] === "number" ? found["pageCount"] : null,
    conflicts: typeof found["conflictCount"] === "number" ? found["conflictCount"] : null,
  };
  if (gen.state !== "succeeded") c.reason("wiki-generation-failed");
  c.add(`wiki:${generationId}:outcome`, "outcome", gen);
  const revIds = Array.isArray(found["revisionIds"])
    ? found["revisionIds"].filter((v): v is string => typeof v === "string")
    : [];
  const revSet = new Set(revIds);
  const filters = [
    ...(gen.commit ? [eq(knowledgePage.sourceCommitSha, gen.commit)] : []),
    ...(revIds.length ? [inArray(knowledgePage.currentRevisionId, revIds)] : []),
  ];
  const pages = await db
    .select()
    .from(knowledgePage)
    .where(
      and(eq(knowledgePage.projectId, op.projectId), filters.length ? or(...filters) : undefined),
    );
  const revs = pages
    .filter(
      (p): p is typeof p & { currentRevisionId: string } =>
        Boolean(p.currentRevisionId) &&
        (revSet.size > 0
          ? revSet.has(p.currentRevisionId as string)
          : p.sourceCommitSha === gen.commit),
    )
    .sort((a, b) => a.currentRevisionId.localeCompare(b.currentRevisionId))
    .slice(0, 3);
  for (const r of revs) {
    c.add(
      `knowledge:${r.currentRevisionId}`,
      "artifact",
      {
        id: r.currentRevisionId,
        title: r.title,
        body: r.currentBody,
        commit: r.sourceCommitSha,
        pageId: r.state === "active" ? r.id : null,
        version: r.state === "active" ? r.version : null,
      },
      5_000,
    );
    if (r.state === "active" && r.version)
      c.editable(
        {
          kind: "knowledge",
          id: r.id,
          revisionId: r.currentRevisionId,
          version: r.version,
          field: "body",
        },
        `knowledge:${r.currentRevisionId}`,
        r.currentBody,
      );
  }
  return meta(op, {
    outcome: gen.state === "succeeded" ? "completed" : "failed",
    settledAt: new Date(found["completedAt"]),
  });
}

async function collectSetupEvidence(
  db: LearningDrizzle,
  op: SourceOp,
  inspectionId: string,
  c: Collector,
): Promise<Meta | null> {
  const [proj] = await db
    .select({ setupState: project.setupState })
    .from(project)
    .where(eq(project.id, op.projectId));
  const cand = proj?.setupState?.inspection;
  if (
    !cand ||
    cand.id !== inspectionId ||
    cand.state === "inspecting" ||
    cand.state === "confirming"
  )
    return null;
  if (cand.state === "failed") c.reason("setup-inspection-failed");
  c.add(
    `setup:${inspectionId}:outcome`,
    "outcome",
    {
      state: asStr(cand.state),
      source: asStr(cand.sourceCommit),
      output: cand.output ?? null,
      failure: asOptStr(cand.failure),
    },
    8_000,
  );
  return meta(op);
}

const collectors = {
  turn: collectTurnEvidence,
  monitoring: collectMonitoringEvidence,
  wiki: collectWikiEvidence,
  setup: collectSetupEvidence,
} as const;

async function processOperation(
  database: LearningDatabase,
  op: SourceOp,
  objects?: PrivateObjects,
) {
  const c = createCollector();
  const sep = op.id.indexOf(":");
  const [prefix, sourceId] =
    sep === -1 ? ["", ""] : [op.id.slice(0, sep), op.id.slice(sep + 1).split(":")[0] ?? ""];
  let m: Meta | null;
  if (uuidRe.test(sourceId) && prefix in collectors) {
    m = await collectors[prefix as keyof typeof collectors](
      drizzleTransaction(database.client),
      op,
      sourceId,
      c,
    );
  } else {
    c.add(
      `${op.id}:missing`,
      "configuration",
      "No supported retained work-evidence adapter is available.",
    );
    m = meta(op);
  }
  if (!m) return false;
  const snapshot = c.finalize(op, m);
  const selected =
    sampleLearningCase(snapshot.id, snapshot.outcome, snapshot.reviewReasons) &&
    ((snapshot.reviewReasons?.length ?? 0) > 0 ||
      snapshot.evidence.some(
        (i) => i.kind === "outcome" || i.kind === "artifact" || i.kind === "feedback",
      ));
  if (!selected) {
    snapshot.evidence = [];
    snapshot.targets = [];
  }
  let stored: unknown = snapshot;
  if (objects || objectStorageConfigured()) {
    if (!(await learningEnabledIn(database.client, snapshot.projectId, false))) return false;
    stored = await storeLearningCaseSnapshot(snapshot, objects ? { objects } : undefined);
  }
  return database.client.begin(async (sql) => {
    if (!(await learningEnabledIn(sql, snapshot.projectId))) return false;
    const rows = await drizzleTransaction(sql)
      .insert(savedCase)
      .values({
        id: snapshot.id,
        projectId: snapshot.projectId,
        reviewerId: op.userId,
        activity: snapshot.activity,
        outcome: snapshot.outcome,
        settledAt: new Date(snapshot.settledAt),
        snapshot: stored,
        selected,
      })
      .onConflictDoNothing()
      .returning({ id: savedCase.id });
    return rows.length > 0;
  });
}

export async function collectLearningCases(
  database: LearningDatabase,
  cursor: LearningSourceCursor | null = null,
  objects?: PrivateObjects,
) {
  const ops = await queryDueOps(drizzleTransaction(database.client), cursor);
  const notified = new Set<string>();
  for (const op of ops) {
    const { projectId, userId, settledAt, outcome } = op;
    if (
      projectId &&
      userId &&
      settledAt &&
      outcome &&
      (await processOperation(database, { ...op, projectId, userId, settledAt, outcome }, objects))
    )
      notified.add(projectId);
  }
  for (const projectId of notified) await notifyLearningInvalidation(database.db, projectId);
  const nonWiki = ops.filter((op) => !op.wiki);
  const last = nonWiki.at(-1);
  return last && nonWiki.length === 100 ? { at: last.cursorAt, id: last.id } : null;
}
