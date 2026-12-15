import { describe, expect, test } from "bun:test";
import {
  type LearningCase,
  type LearningEdit,
  learningCase,
  learningRepoAuditMergeThreshold,
} from "#domain/learning";
import {
  collectRepoAuditContext,
  loadRepoAuditSummary,
  queryDueRepoAuditProjects,
} from "../../apps/kabiro/src/agents/learning/runner";
import { createLearningService } from "../../apps/kabiro/src/agents/learning/service";
import { collectLearningCases } from "../../apps/kabiro/src/agents/learning/sources";
import {
  learningEnabledIn,
  pendingReviewRequests,
  retainLearningArtifactsIn,
} from "../../apps/kabiro/src/agents/learning/support";
import { learningEditDigest } from "../../apps/kabiro/src/agents/learning/targets";
import { createLearningWorker } from "../../apps/kabiro/src/agents/learning/worker";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { listRuntimeAttempts } from "../../apps/kabiro/src/coding/runtime/controller-views";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/edit";
import { ComputeCapacityError } from "../../apps/kabiro/src/platform/usage/api";
import { fixture } from "../fixtures/change-agent-turns";
import { seedDeveloper, type TestDb, uid, withTestDb } from "../fixtures/integration-helpers";
import { retainedEditProposal, sampleWorkCases } from "../fixtures/learning";
import { fixtureValue } from "../fixtures/value";

type Db = TestDb;
type Owned = Awaited<ReturnType<typeof fixture>>;

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const HEAD_SHA = "1111111111111111111111111111111111111111";
const ownedFixture = (db: Db) => fixture(undefined, HEAD_SHA, db);

const caseVerdicts = (cases: LearningCase[], kind: "supported" | "problem" = "supported") =>
  cases.map((c) => ({
    caseId: c.id,
    fulfillment: kind,
    rework: kind === "problem" ? ("avoidable" as const) : ("necessary" as const),
    verification: kind,
    explanation: "Observed in integration test.",
    evidenceIds: c.evidence
      .filter((e) => e.kind === "outcome" || e.kind === "artifact" || e.kind === "feedback")
      .map((e) => e.id),
  }));

async function seedPendingCases(db: Db, o: Owned, count = 6) {
  const sample = sampleWorkCases(o.projectID);
  const template = must(sample[1]);
  for (let i = 0; i < count; i++) {
    const item: LearningCase = {
      ...template,
      id: `turn:${uid()}`,
      settledAt: new Date(Date.now() - (count - i) * 60_000).toISOString(),
    };
    await db.client`INSERT INTO kabiro.learning_case(id,project_id,reviewer_id,activity,outcome,settled_at,snapshot,selected)
      VALUES(${item.id},${o.projectID},${o.userID},${item.activity},${item.outcome},${item.settledAt}::timestamptz,${JSON.stringify(item)}::jsonb,true)`;
  }
}

async function seedDeliveredChanges(db: Db, o: Owned, total: number) {
  for (let i = 0; i < total; i++) {
    const ticketId = uid();
    const revId = uid();
    const changeId = uid();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
      VALUES(${ticketId},${o.projectID},${`Ticket ${i}`},'Desc','done',${o.userID})`;
    await db.client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
      VALUES(${revId},${ticketId},'requirement',1,'{"summary":"S","acceptanceCriteria":["A"],"nonGoals":[]}','0000000000000000000000000000000000000000000000000000000000000001',${o.userID})`;
    await db.client`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revId} WHERE id=${ticketId}`;
    await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,base_sha,head_sha,branch_name,state,created_by,session_updated_at)
      VALUES(${changeId},${o.projectID},${ticketId},${revId},${HEAD_SHA},${HEAD_SHA},${`kabiro/change-${changeId.replaceAll("-", "").slice(0, 12)}`},'delivered',${o.userID},now())`;
  }
}

describe("OpenCode learning & polyglot guardrails", () => {
  test("access boundaries, policy toggle, runtime-not-ready gate, and review/audit requests", () =>
    withTestDb(async (db) => {
      const o = await ownedFixture(db);
      const service = createLearningService(db);

      // Non-developer contributor without manage permission is forbidden
      const contributor = await seedDeveloper(db.client, o.projectID, o.userID, {
        role: "product-contributor",
        manageProject: false,
      });
      await expect(service.get(contributor, o.projectID)).rejects.toThrow(/developer or manager/i);

      // Project developer/manager sees project learning view with runtimeReady=true
      const initial = await service.get(o.userID, o.projectID);
      expect(initial.detailScope).toBe("project");
      expect(initial.canManage).toBe(true);
      expect(initial.enabled).toBe(true);
      expect(initial.runtimeReady).toBe(true);

      // Pause & resume policy with optimistic concurrency
      const paused = await service.set(o.userID, {
        commandId: uid(),
        projectId: o.projectID,
        expectedVersion: 0,
        enabled: false,
      });
      expect(paused.version).toBe(1);
      expect(await learningEnabledIn(db.client, o.projectID, false)).toBe(false);
      await expect(
        service.set(o.userID, {
          commandId: uid(),
          projectId: o.projectID,
          expectedVersion: 0,
          enabled: true,
        }),
      ).rejects.toThrow("Learning settings changed");
      await service.set(o.userID, {
        commandId: uid(),
        projectId: o.projectID,
        expectedVersion: 1,
        enabled: true,
      });

      // When project runtime setup is not ready, view reports runtimeReady=false and reviewNow blocks cleanly (no blind fallback)
      await db.client`UPDATE kabiro.project
        SET setup_readiness = jsonb_build_object('configuration', jsonb_build_object('state', 'pending'))
        WHERE id = ${o.projectID}`;
      const blockedView = await service.get(o.userID, o.projectID);
      expect(blockedView.runtimeReady).toBe(false);
      await expect(
        service.reviewNow(o.userID, {
          commandId: uid(),
          projectId: o.projectID,
          kind: "repo-audit",
        }),
      ).rejects.toThrow(/configuration/i);

      // Once runtime setup is ready, manual repo-audit request queues cleanly
      await db.client`UPDATE kabiro.project
        SET setup_readiness = jsonb_build_object('configuration', jsonb_build_object('state', 'ready'))
        WHERE id = ${o.projectID}`;
      const queued = await service.reviewNow(o.userID, {
        commandId: uid(),
        projectId: o.projectID,
        kind: "repo-audit",
      });
      expect(queued).toEqual({ kind: "repo-audit", cases: 0 });
      const pending = await pendingReviewRequests(db.client, o.projectID);
      expect(pending).toHaveLength(1);
      expect(pending[0]?.kind).toBe("repo-audit");
    }));

  test("worker runs OpenCode work-review batches, stores commitSha, and supports multi-select Guardrail Ticket bundling", () =>
    withTestDb(async (db) => {
      const o = await ownedFixture(db);
      const service = createLearningService(db);
      await seedPendingCases(db, o, 6);

      const seenInputs: Array<{ kind: string; commitSha: string; caseCount: number }> = [];
      const worker = createLearningWorker(db, {
        signingKey: "test-signing-key",
        resolveHeadCommit: async () => HEAD_SHA,
        runLearning: async (input) => {
          seenInputs.push({
            kind: input.kind,
            commitSha: input.commitSha,
            caseCount: input.cases.length,
          });
          const first = must(input.cases[0]);
          const firstObs = must(
            first.evidence.find((e) => e.kind === "artifact" || e.kind === "outcome"),
          );
          return {
            cases: caseVerdicts(input.cases, "problem"),
            findings: [],
            proposals: [
              {
                title: "Enforce CA2016 CancellationToken rule in .editorconfig",
                target: "guardrail",
                caseIds: [first.id],
                evidenceIds: [firstObs.id],
                change: "Enable dotnet_diagnostic.CA2016.severity = error in .editorconfig.",
                expectedEffect: "Catches missing CancellationToken forwarding at compile time.",
                validation: "Run dotnet build --warnaserror with positive and negative test cases.",
                edit: null,
              },
              {
                title: "Enforce layer boundary test in ArchitectureTests.cs",
                target: "guardrail",
                caseIds: [first.id],
                evidenceIds: [firstObs.id],
                change: "Add NetArchTest rule forbidding Domain -> Infrastructure references.",
                expectedEffect: "Prevents domain layer leakage.",
                validation: "Run dotnet test --filter ArchitectureTests.",
                edit: null,
              },
            ],
          };
        },
      });

      expect(await worker.sweep()).toBe(true);
      expect(seenInputs).toEqual([{ kind: "work", commitSha: HEAD_SHA, caseCount: 6 }]);

      const view = await service.get(o.userID, o.projectID);
      expect(view.reviews).toHaveLength(1);
      expect(view.reviews[0]?.commitSha).toBe(HEAD_SHA);
      expect(view.proposals).toHaveLength(2);
      const ids = view.proposals.map((p) => p.id);

      // Bundle BOTH guardrail proposals into ONE Ticket using a single commandId
      const created = await service.decide(o.userID, {
        commandId: uid(),
        decision: "create-ticket",
        proposalIds: ids,
      });
      expect("ticketId" in created && created.ticketId).toBeTruthy();
      const ticketId = "ticketId" in created ? created.ticketId : null;
      expect(ticketId).toBeString();

      // Verify both proposals point to the same Ticket and Ticket contains the Guardrail Blueprint
      const after = await service.get(o.userID, o.projectID);
      expect(
        after.proposals.every((p) => p.state === "ticket-created" && p.ticketId === ticketId),
      ).toBe(true);
      const [ticketRow] = await db.client<{ title: string; canonical: string }[]>`
        SELECT t.title, r.canonical_content AS canonical
        FROM kabiro.ticket t
        JOIN kabiro.ticket_revision r ON r.ticket_id = t.id AND r.kind = 'requirement'
        WHERE t.id = ${ticketId}`;
      expect(ticketRow?.title).toContain("Enforce 2 repository guardrails");
      expect(ticketRow?.canonical).toContain("true positive");
      expect(ticketRow?.canonical).toContain("stale-entry check");
      expect(ticketRow?.canonical).toContain("kabiro-verification.yml unchanged");
    }));

  test("automatic periodic repo-audit triggers after 10 merged changes and respects 24h cooldown", () =>
    withTestDb(async (db) => {
      const o = await ownedFixture(db);
      await seedDeliveredChanges(db, o, learningRepoAuditMergeThreshold - 1);
      expect(await queryDueRepoAuditProjects(db.db)).toEqual([]);

      await seedDeliveredChanges(db, o, 1);
      expect(await queryDueRepoAuditProjects(db.db)).toEqual([o.projectID]);

      let auditCalls = 0;
      const worker = createLearningWorker(db, {
        signingKey: "test-signing-key",
        resolveHeadCommit: async () => HEAD_SHA,
        runLearning: async (input) => {
          auditCalls += 1;
          expect(input.kind).toBe("repo-audit");
          expect(input.cases).toEqual([]);
          expect(input.auditContext?.mergedSinceLastAudit).toBe(learningRepoAuditMergeThreshold);
          return {
            cases: [],
            findings: [],
            proposals: [
              {
                title: "Ban raw setInterval polling in frontend lint",
                target: "guardrail",
                caseIds: [],
                evidenceIds: ["repo:src/client.ts:12"],
                change: "Add lint rule rejecting browser setInterval polling.",
                expectedEffect: "Prevents background polling storms.",
                validation: "Run npm run check with negative fixture.",
                edit: null,
              },
            ],
          };
        },
      });

      expect(await worker.sweep()).toBe(true);
      expect(auditCalls).toBe(1);

      // Immediately after completion: cooldown blocks a second automatic audit
      const ctxAfter = await collectRepoAuditContext(db.db, o.projectID);
      expect(ctxAfter.lastAuditCommitSha).toBe(HEAD_SHA);
      expect(ctxAfter.mergedSinceLastAudit).toBe(0);
      expect(ctxAfter.priorProposals[0]?.title).toBe(
        "Ban raw setInterval polling in frontend lint",
      );
      expect(await queryDueRepoAuditProjects(db.db)).toEqual([]);

      // Backdate completed audit's createdAt by 10m while keeping completedAt at now():
      // changes & signals arriving between createdAt and completedAt must be counted/included,
      // while historical signals older than createdAt must be filtered out.
      const auditStart = new Date(Date.now() - 10 * 60_000);
      const beforeAudit = new Date(Date.now() - 20 * 60_000);
      const duringAudit = new Date(Date.now() - 5 * 60_000);
      await db.client`UPDATE kabiro.learning_review
        SET created_at = ${auditStart.toISOString()}::timestamptz, completed_at = now()
        WHERE project_id = ${o.projectID} AND kind = 'repo-audit'`;
      // Backdate previously seeded 10 delivered changes to beforeAudit
      await db.client`UPDATE kabiro.change
        SET session_updated_at = ${beforeAudit.toISOString()}::timestamptz, created_at = ${beforeAudit.toISOString()}::timestamptz
        WHERE project_id = ${o.projectID} AND state = 'delivered'`;
      // Add 1 change delivered DURING the audit window (between createdAt and completedAt)
      await seedDeliveredChanges(db, o, 1);
      await db.client`UPDATE kabiro.change
        SET session_updated_at = ${duringAudit.toISOString()}::timestamptz
        WHERE project_id = ${o.projectID} AND state = 'delivered' AND session_updated_at > ${auditStart.toISOString()}::timestamptz`;

      const summary = await loadRepoAuditSummary(db.db, o.projectID);
      expect(summary.mergedSinceLastAudit).toBe(1);

      // Seed one stale candidate review & feedback (before auditStart) and one fresh pair (during audit)
      const staleSha = "2222222222222222222222222222222222222222";
      const freshSha = "3333333333333333333333333333333333333333";
      const staleVerificationId = uid();
      const freshVerificationId = uid();
      const staleReviewId = uid();
      const freshReviewId = uid();
      const staleFeedbackId = uid();
      const freshFeedbackId = uid();
      await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,state,summary,created_by,completed_at)
        VALUES
          (${staleVerificationId},${o.changeID},${staleSha},1,'succeeded','OK',${o.userID},${beforeAudit.toISOString()}::timestamptz),
          (${freshVerificationId},${o.changeID},${freshSha},2,'succeeded','OK',${o.userID},${duringAudit.toISOString()}::timestamptz)`;
      await db.client`INSERT INTO kabiro.candidate_review(id,verification_id,ordinal,change_id,commit_sha,base_sha,state,result,evidence,created_by,completed_at)
        VALUES
          (${staleReviewId},${staleVerificationId},1,${o.changeID},${staleSha},${HEAD_SHA},'changes-requested','{"summary":"Stale blocker"}'::jsonb,'[]'::jsonb,${o.userID},${beforeAudit.toISOString()}::timestamptz),
          (${freshReviewId},${freshVerificationId},2,${o.changeID},${freshSha},${HEAD_SHA},'changes-requested','{"summary":"Fresh blocker"}'::jsonb,'[]'::jsonb,${o.userID},${duringAudit.toISOString()}::timestamptz)`;
      await db.client`INSERT INTO kabiro.review_feedback(id,change_id,commit_sha,kind,state,author_id,messages,created_at)
        VALUES
          (${staleFeedbackId},${o.changeID},${staleSha},'thread','open',${o.userID},${JSON.stringify([{ id: "stale-msg", authorId: o.userID, author: "Dev", body: "Old feedback", createdAt: beforeAudit.toISOString() }])}::jsonb,${beforeAudit.toISOString()}::timestamptz),
          (${freshFeedbackId},${o.changeID},${freshSha},'thread','open',${o.userID},${JSON.stringify([{ id: "fresh-msg", authorId: o.userID, author: "Dev", body: "New feedback", createdAt: duringAudit.toISOString() }])}::jsonb,${duringAudit.toISOString()}::timestamptz)`;

      const filteredCtx = await collectRepoAuditContext(db.db, o.projectID);
      expect(filteredCtx.mergedSinceLastAudit).toBe(1);
      expect(filteredCtx.signals.map((s) => s.id).sort()).toEqual(
        [`feedback:fresh-msg`, `review:${freshReviewId}`].sort(),
      );
    }));

  test("friction triggers capture candidate-review changes-requested and human review feedback regardless of 5% sampling", () =>
    withTestDb(async (db) => {
      const o = await ownedFixture(db);
      const turnId = uid();
      const reviewId = uid();
      const feedbackId = uid();
      const commitSha = "2222222222222222222222222222222222222222";
      const verificationId = uid();

      await db.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,state,input,authority,meta,outcome_summary)
        VALUES(${turnId},${uid()},${o.projectID},${o.ticketID},${o.changeID},${o.userID},'completed',
          '{"kind":"change-start","text":"Implement feature"}'::jsonb,
          ${JSON.stringify({ mode: "build", modelId: "m1", requirementRevisionId: o.revisionID })}::jsonb,
          ${JSON.stringify({ committedSha: commitSha, parentSha: HEAD_SHA })}::jsonb,
          'Implemented feature')`;
      await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,state,summary,created_by,completed_at)
        VALUES(${verificationId},${o.changeID},${commitSha},1,'succeeded','OK',${o.userID},now())`;
      await db.client`INSERT INTO kabiro.candidate_review(id,verification_id,ordinal,change_id,commit_sha,base_sha,state,result,evidence,created_by,turn_id,completed_at)
        VALUES(${reviewId},${verificationId},1,${o.changeID},${commitSha},${HEAD_SHA},'changes-requested',
          '{"verdict":"changes-requested","summary":"Missing auth check","criteria":[],"findings":[{"severity":"blocking","title":"Missing auth","explanation":"Unauthenticated endpoint","reproduction":"curl /api"}],"ui":"not-applicable"}'::jsonb,
          '[]'::jsonb,${o.userID},${turnId},now())`;
      await db.client`INSERT INTO kabiro.review_feedback(id,change_id,commit_sha,kind,state,author_id,messages)
        VALUES(${feedbackId},${o.changeID},${commitSha},'thread','open',${o.userID},
          ${JSON.stringify([{ id: uid(), authorId: o.userID, author: "Dev", body: "Please use timingSafeEqual here", createdAt: new Date().toISOString() }])}::jsonb)`;
      await db.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,outcome,steps,settled_at)
        VALUES(${`turn:${turnId}`},${o.projectID},${o.userID},'coding','opencode','openai','m1','completed',2,now())`;

      await collectLearningCases(db);
      const [row] = await db.client<{ selected: boolean; snapshot: unknown }[]>`
        SELECT selected, snapshot FROM kabiro.learning_case WHERE id = ${`turn:${turnId}`}`;
      expect(row?.selected).toBe(true);
      const parsed = learningCase.parse(row?.snapshot);
      expect(parsed.reviewReasons).toContain("candidate-review-changes-requested");
      expect(parsed.reviewReasons).toContain("human-review-feedback");

      // Artifact retention still respects project policy
      await db.client.begin((sql) =>
        retainLearningArtifactsIn(
          sql,
          {
            id: turnId,
            command: { projectId: o.projectID, createdBy: o.userID, ticketId: o.ticketID },
          },
          [{ reference: "code:src/app.ts", body: "const ok = true;", truncated: false }],
        ),
      );
    }));

  test("1-click exact prose edit apply and rollback still work cleanly for skills and wiki", () =>
    withTestDb(async (db) => {
      const o = await ownedFixture(db);
      await db.client`UPDATE kabiro.project_membership SET manage_project = true WHERE project_id = ${o.projectID} AND user_id = ${o.userID}`;
      const service = createLearningService(db);
      const skills = createSkillController(db);
      const saved = await skills.library.save(
        {
          libraryId: uid(),
          revisionId: uid(),
          expectedRevision: 0,
          scope: "project",
          projectId: o.projectID,
          content: {
            key: "concise-research",
            name: "Concise research",
            description: "Read sources first.",
            roles: ["planning"],
            instructions: "Start\n  old guidance\nEnd",
            references: [],
            files: [],
          },
        },
        o.userID,
      );
      const edit: LearningEdit = {
        target: {
          kind: "skill",
          id: saved.libraryId,
          revisionId: saved.revisionId,
          version: 1,
          field: "instructions",
        },
        before: "  old guidance",
        after: "  new guidance",
      };
      const seeded = await retainedEditProposal(db, {
        projectId: o.projectID,
        userId: o.userID,
        edit,
        text: "Start\n  old guidance\nEnd",
      });

      const applied = await service.decide(o.userID, {
        commandId: uid(),
        decision: "apply",
        proposalId: seeded.id,
        editDigest: learningEditDigest(edit),
      });
      expect("applicationId" in applied).toBe(true);
      if (!("applicationId" in applied)) return;

      const afterApply = await service.get(o.userID, o.projectID);
      expect(afterApply.applications).toHaveLength(1);
      expect(afterApply.applications[0]?.state).toBe("applied");

      const reverted = await service.rollback(o.userID, {
        commandId: uid(),
        applicationId: applied.applicationId,
        expectedRevisionId: applied.revisionId,
      });
      expect(reverted.version).toBe(3);

      // Wiki edit target also works via editKnowledgeIn
      const pageId = uid();
      const pageRev = uid();
      await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,state,version,current_revision_id,current_body,generated_body,source_commit_sha,citations,created_by)
        VALUES(${pageId},${o.projectID},'arch','Architecture','active',1,${pageRev},'Old wiki line','Old wiki line',${HEAD_SHA},'[]'::jsonb,${o.userID})`;
      const editedWiki = await db.client.begin((sql) =>
        editKnowledgeIn(
          sql,
          pageId,
          { expectedVersion: 1, title: "Architecture", body: "Updated wiki line" },
          o.userID,
        ),
      );
      expect(editedWiki.version).toBe(2);
    }));

  test("isolatedKind=learning satisfies DB CHECK constraint, stays hidden from runtime list, and capacity exhaustion releases cases cleanly", () =>
    withTestDb(async (db) => {
      const o = await ownedFixture(db);
      await seedPendingCases(db, o, 6);

      // 1. Insert isolated_kind='learning' runtime_attempt row (proves runtime_attempt_native_owner CHECK passes)
      const attemptId = uid();
      const reviewOwnerId = uid();
      await db.client`INSERT INTO kabiro.runtime_attempt(id,project_id,isolated_kind,isolated_owner_id,generation,revision,state,created_by)
        VALUES(${attemptId},${o.projectID},'learning',${reviewOwnerId},1,${HEAD_SHA},'ready',${o.userID})`;
      const visible = await listRuntimeAttempts(db, o.projectID, o.userID);
      expect(visible.some((a) => a.id === attemptId)).toBe(false);

      // 2. ComputeCapacityError during learning start releases batchId=null and deletes unstarted review
      const worker = createLearningWorker(db, {
        signingKey: "test-signing-key",
        resolveHeadCommit: async () => HEAD_SHA,
        runLearning: async () => {
          throw new ComputeCapacityError("cluster busy");
        },
      });
      await worker.sweep();
      const [released] = await db.client<{ count: string }[]>`
        SELECT count(*)::text FROM kabiro.learning_case WHERE project_id = ${o.projectID} AND batch_id IS NULL`;
      const [reviews] = await db.client<{ count: string }[]>`
        SELECT count(*)::text FROM kabiro.learning_review WHERE project_id = ${o.projectID}`;
      expect(Number(released?.count)).toBe(6);
      expect(Number(reviews?.count)).toBe(0);

      // 3. Failed automatic repo-audit respects 24h cooldown (no infinite 1-minute retry storm)
      await seedDeliveredChanges(db, o, learningRepoAuditMergeThreshold);
      expect(await queryDueRepoAuditProjects(db.db)).toEqual([o.projectID]);
      await db.client`INSERT INTO kabiro.learning_review(id,project_id,kind,commit_sha,reviewer_id,rubric,model_id,state,input,reason,owner_token,owner_expires_at,completed_at)
        VALUES(${uid()},${o.projectID},'repo-audit',${HEAD_SHA},${o.userID},'repo-audit/v1','m1','failed','[]'::jsonb,'timeout',${uid()},now(),now())`;
      expect(await queryDueRepoAuditProjects(db.db)).toEqual([]);
    }));
});
