import {
  and,
  asc,
  desc,
  eq,
  exists,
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
import { drizzleTransaction } from "#db/client";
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
  type LearningDatabase,
  type LearningDrizzle,
  learningEnabledIn,
  notifyLearningInvalidation,
} from "./support";

export type LearningSourceCursor = { at: string; id: string };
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
const asStr = (v: unknown) => (typeof v === "string" ? v : "");
const asOptStr = (v: unknown) => (typeof v === "string" ? v : null);
const asRec = (v: unknown): Rec =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
const strList = (v: unknown) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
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

async function collectBuildEvidence(
  db: LearningDrizzle,
  op: SourceOp,
  turn: TurnRow,
  authority: Rec,
  turnMeta: Rec,
  c: Collector,
) {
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
          id: chk.id,
          state: chk.state,
          summary: chk.summary,
          completedAt: chk.completedAt,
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
  const batchIds = Array.isArray(turnMeta["reviewFeedbackBatch"])
    ? (turnMeta["reviewFeedbackBatch"] as unknown[])
        .map((e) => asOptStr(asRec(e)["id"]))
        .filter((v): v is string => Boolean(v && uuidRe.test(v)))
    : [];
  const fbPreds = [
    ...(batchIds.length ? [inArray(reviewFeedback.id, batchIds)] : []),
    ...(sha && turn.changeId
      ? [and(eq(reviewFeedback.changeId, turn.changeId), eq(reviewFeedback.commitSha, sha))]
      : []),
  ];
  const [reqRows, fbRows] = await Promise.all([
    reqId && uuidRe.test(reqId)
      ? db
          .select({ content: ticketRevision.canonicalContent })
          .from(ticketRevision)
          .where(and(eq(ticketRevision.id, reqId), eq(ticketRevision.kind, "requirement")))
      : [],
    fbPreds.length
      ? db
          .select({ commit: reviewFeedback.commitSha, messages: reviewFeedback.messages })
          .from(reviewFeedback)
          .where(or(...fbPreds))
      : [],
  ]);
  if (reqRows[0]) c.add(`requirements:${reqId}`, "task", reqRows[0].content, 3_000);

  const msgs = fbRows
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
  return true;
}

function recordTurnSkills(skills: (typeof libraryItem.$inferSelect)[], c: Collector) {
  for (const s of skills) {
    if (!s.currentRevisionId || s.scope === "personal") continue;
    const content: Rec = {
      ...pick(asRec(s.currentContent), ["key", "name", "description", "roles", "instructions"]),
      omitted: "Bundled references and executable resources are not copied into this review.",
    };
    const evId = `skill:${s.currentRevisionId}`;
    c.add(
      evId,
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
        evId,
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

  if (
    authority["mode"] === "build" &&
    !(await collectBuildEvidence(db, op, turn, authority, turnMeta, c))
  )
    return null;

  const qId = asOptStr(input["questionEntryId"]);
  const sha = asOptStr(turnMeta["committedSha"]);
  const skillIds = strList(turnMeta["loadedSkillRevisionIds"]);

  const [qRows, convEntries, [design], reviews, skills] = await Promise.all([
    turn.conversationId && qId && uuidRe.test(qId)
      ? db
          .select({ body: conversationEntry.body, payload: conversationEntry.payload })
          .from(conversationEntry)
          .where(
            and(
              eq(conversationEntry.id, qId),
              eq(conversationEntry.conversationId, turn.conversationId),
            ),
          )
      : [],
    turn.conversationId
      ? db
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
          .limit(3)
      : [],
    db
      .select()
      .from(ticketRevision)
      .where(and(eq(ticketRevision.kind, "technical_design"), eq(ticketRevision.turnId, turn.id)))
      .orderBy(asc(ticketRevision.ordinal))
      .limit(1),
    db
      .select()
      .from(candidateReview)
      .where(
        and(
          or(
            eq(candidateReview.turnId, turn.id),
            ...(sha && turn.changeId
              ? [
                  and(
                    eq(candidateReview.changeId, turn.changeId),
                    eq(candidateReview.commitSha, sha),
                  ),
                ]
              : []),
          ),
          isNotNull(candidateReview.completedAt),
        ),
      )
      .orderBy(asc(candidateReview.ordinal))
      .limit(2),
    skillIds.length
      ? db
          .select()
          .from(libraryItem)
          .where(
            and(eq(libraryItem.kind, "skill"), inArray(libraryItem.currentRevisionId, skillIds)),
          )
          .orderBy(asc(libraryItem.currentRevisionId))
          .limit(6)
      : [],
  ]);

  if (qRows[0]) c.add(`question:${qId}`, "task", qRows[0], 3_000);
  for (const e of convEntries)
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
  for (const r of reviews) {
    const findings = asRec(r.result)["findings"];
    if (
      r.state === "changes-requested" ||
      (Array.isArray(findings) && findings.some((e) => asRec(e)["severity"] === "blocking"))
    )
      c.reason("candidate-review-changes-requested");
    c.add(
      `candidate-review:${r.id}`,
      "artifact",
      {
        id: r.id,
        result: r.result,
        evidence: r.evidence,
        commit: r.commitSha,
        base: r.baseSha,
        state: r.state,
      },
      6_000,
    );
  }
  recordTurnSkills(skills, c);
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
  const instructions = asOptStr(asRec(m["policySnapshot"])["instructions"]) ?? hook.instructions;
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
  const found = asRec(proj?.knowledgeState?.["generation"]);
  const completedAt = asOptStr(found["completedAt"]);
  if (found["id"] !== generationId || !completedAt) return null;
  const gen = {
    state: asStr(found["state"]),
    commit: asStr(found["sourceCommitSha"]),
    failure: asOptStr(found["failure"]),
    pages: typeof found["pageCount"] === "number" ? found["pageCount"] : null,
    conflicts: typeof found["conflictCount"] === "number" ? found["conflictCount"] : null,
  };
  if (gen.state !== "succeeded") c.reason("wiki-generation-failed");
  c.add(`wiki:${generationId}:outcome`, "outcome", gen);

  const revIds = strList(found["revisionIds"]);
  const filter = revIds.length
    ? inArray(knowledgePage.currentRevisionId, revIds)
    : gen.commit
      ? eq(knowledgePage.sourceCommitSha, gen.commit)
      : undefined;
  const revs = await db
    .select()
    .from(knowledgePage)
    .where(
      and(
        eq(knowledgePage.projectId, op.projectId),
        isNotNull(knowledgePage.currentRevisionId),
        filter,
      ),
    )
    .orderBy(asc(knowledgePage.currentRevisionId))
    .limit(3);
  for (const r of revs) {
    if (!r.currentRevisionId) continue;
    const evId = `knowledge:${r.currentRevisionId}`;
    c.add(
      evId,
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
        evId,
        r.currentBody,
      );
  }
  return meta(op, {
    outcome: gen.state === "succeeded" ? "completed" : "failed",
    settledAt: new Date(completedAt),
  });
}

async function queryDueOps(db: LearningDrizzle, cursor: LearningSourceCursor | null) {
  const baseId = (col: typeof savedCase.id | typeof usageOperation.id) =>
    typedSQL<string>`split_part(${col}, ':', 1) || ':' || split_part(${col}, ':', 2)`;
  const wikiBase = typedSQL<string>`'wiki:' || (${project.knowledgeState}->'generation'->>'id')`;
  const wikiAt = typedSQL<Date>`(${project.knowledgeState}->'generation'->>'completedAt')::timestamptz`;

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
    db
      .select({
        id: wikiBase.as("id"),
        projectId: project.id,
        userId: typedSQL<string | null>`${project.knowledgeState}->'generation'->>'createdBy'`.as(
          "userId",
        ),
        settledAt: wikiAt.as("settledAt"),
        cursorAt: typedSQL<string>`${project.knowledgeState}->'generation'->>'completedAt'`.as(
          "cursorAt",
        ),
      })
      .from(project)
      .where(
        and(
          typedSQL`COALESCE((${project.learningPolicy}->'project'->>'enabled')::boolean, true) <> false`,
          typedSQL`jsonb_typeof(${project.knowledgeState}->'generation')='object' AND (${project.knowledgeState}->'generation'->>'id') IS NOT NULL AND (${project.knowledgeState}->'generation'->>'completedAt')::timestamptz > now()-interval '3 days'`,
          notExists(
            db
              .select({ id: savedCase.id })
              .from(savedCase)
              .where(and(like(savedCase.id, "wiki:%"), eq(baseId(savedCase.id), wikiBase))),
          ),
          exists(
            db
              .select({ id: usageOperation.id })
              .from(usageOperation)
              .where(
                and(
                  eq(usageOperation.purpose, "wiki"),
                  eq(usageOperation.projectId, project.id),
                  isNotNull(usageOperation.settledAt),
                  like(usageOperation.id, "wiki:%:%"),
                  eq(baseId(usageOperation.id), wikiBase),
                ),
              ),
          ),
        ),
      )
      .orderBy(asc(wikiAt), asc(wikiBase))
      .limit(20),
  ]);

  const mappedWiki = wikiRows.map((c) => ({
    ...c,
    settledAt: new Date(c.settledAt),
    purpose: "wiki",
    outcome: "completed" as SourceOp["outcome"],
    wiki: true,
  }));
  return [...usageRows, ...mappedWiki].sort(
    (a, b) =>
      (a.settledAt?.getTime() ?? 0) - (b.settledAt?.getTime() ?? 0) || a.id.localeCompare(b.id),
  );
}

const collectors = {
  turn: collectTurnEvidence,
  monitoring: collectMonitoringEvidence,
  wiki: collectWikiEvidence,
} as const;

async function processOperation(database: LearningDatabase, op: SourceOp) {
  const c = createCollector();
  const [prefix = "", sourceId = ""] = op.id.includes(":") ? op.id.split(":") : [];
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
        snapshot,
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
      (await processOperation(database, { ...op, projectId, userId, settledAt, outcome }))
    )
      notified.add(projectId);
  }
  for (const projectId of notified) await notifyLearningInvalidation(database.db, projectId);
  const nonWiki = ops.filter((op) => !op.wiki);
  const last = nonWiki.at(-1);
  return last && nonWiki.length === 100 ? { at: last.cursorAt, id: last.id } : null;
}
