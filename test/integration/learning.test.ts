import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { LearningCase, LearningResult } from "#conversation-domain/learning";
import {
  LearningResultRejected,
  learningCase,
  sampleLearningCase,
} from "#conversation-domain/learning";
import { retainLearningArtifactsIn } from "../../apps/kabiro/src/learning/artifacts";
import { learningEnabledIn } from "../../apps/kabiro/src/learning/authority";
import { calibrationCases } from "../../apps/kabiro/src/learning/calibration";
import { pendingReviewRequests } from "../../apps/kabiro/src/learning/requests";
import { createLearningService } from "../../apps/kabiro/src/learning/service";
import { collectLearningCases } from "../../apps/kabiro/src/learning/sources";
import { createLearningWorker } from "../../apps/kabiro/src/learning/worker";
import { fixture } from "../fixtures/change-agent-turns";
import { factoryProcess } from "../fixtures/factory-process";
import { calibratedResult } from "../fixtures/learning";
import { fixtureValue } from "../fixtures/value";
import { verificationReceipt } from "../fixtures/verification";

test("Input learning uses published outcomes and saved instructions, never raw webhook or private admission context", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const hook = crypto.randomUUID(),
      policy = crypto.randomUUID();
    const explanation = `Missing Project context. ${"Published observation. ".repeat(320)}`;
    let incident = crypto.randomUUID();
    while (!sampleLearningCase(`monitoring:${incident}`, "completed"))
      incident = crypto.randomUUID();
    await database.client.begin(async (sql) => {
      await sql`INSERT INTO kabiro.monitoring_hook(id,project_id,name,version,enabled,secret_digest,policy_id)
        VALUES(${hook},${owned.projectID},'Owned Input privacy',1,false,${"a".repeat(64)},${policy})`;
      await sql`INSERT INTO kabiro.monitoring_policy(id,hook_id,delegated_by,delegation,instructions)
        VALUES(${policy},${hook},${owned.userID},'prepare-ticket','Inspect the connected source and prepare requirements.')`;
      await sql`INSERT INTO kabiro.monitoring_incident(id,hook_id,project_id,policy_id,hook_version,fingerprint,payload_digest,
        title,context,state,reason,diagnosis,skill_assignment,settled_at)
        VALUES(${incident},${hook},${owned.projectID},${policy},1,${"b".repeat(64)},${"c".repeat(64)},
        'Owned request without Project context','RAW-WEBHOOK-CREDENTIAL-DO-NOT-SHARE','insufficient-context','Missing Project context.',
        ${JSON.stringify({ outcome: "insufficient-context", explanation, title: "Owned request", requirements: null, code: [] })}::jsonb,
        ${JSON.stringify({ revisionIds: [], requiredRevisionIds: [], codeAccess: false, projectContext: { private: "PRIVATE-ADMISSION-CONTEXT-DO-NOT-SHARE" } })}::jsonb,now())`;
      await sql`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
        VALUES(${`monitoring:${incident}`},${owned.projectID},${owned.userID},'research','mastra','owned','owned',now(),'completed')`;
    });
    await collectLearningCases(database);
    const [saved] = await database.client<{ snapshot: LearningCase; selected: boolean }[]>`
      SELECT snapshot,selected FROM kabiro.learning_case WHERE id=${`monitoring:${incident}`}`;
    expect(saved?.selected).toBe(true);
    expect(saved?.snapshot.ownerId).toBeNull();
    const packet = JSON.stringify(saved?.snapshot);
    expect(packet).toContain("Inspect the connected source");
    expect(packet).toContain("Missing Project context");
    expect(packet).not.toContain("RAW-WEBHOOK-CREDENTIAL");
    expect(packet).not.toContain("PRIVATE-ADMISSION-CONTEXT");
    const outcome = saved?.snapshot.evidence.find(
      (item) => item.id === `input:${incident}:outcome`,
    );
    expect(outcome?.body).toContain(explanation);
    expect(outcome?.truncated).toBe(false);
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("setup evidence requires current management, independently of Developer status", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client`UPDATE kabiro.project_membership SET role='product-contributor',manage_project=true
      WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const review = crypto.randomUUID(),
      proposal = crypto.randomUUID();
    const source: LearningCase = {
      ...fixtureValue(calibrationCases[0], "calibrationCases[0]"),
      id: "owned:setup-review",
      projectId: owned.projectID,
      ownerId: owned.userID,
      activity: "setup",
      settledAt: new Date().toISOString(),
    };
    const content = {
      title: "Owned setup improvement",
      target: "instructions",
      caseIds: [source.id],
      evidenceIds: ["healthy:answer"],
      change: "Use the inspected configuration.",
      expectedEffect: "Avoid a repeated setup check.",
      validation: "Compare against the exact inspected source.",
    };
    const result = {
      cases: [
        {
          caseId: source.id,
          fulfillment: "unknown",
          rework: "unknown",
          verification: "unknown",
          explanation: "Owned setup evidence.",
          evidenceIds: [],
        },
      ],
      findings: [],
      proposals: [content],
    };
    await database.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,judge_key,state,
      input,input_digest,result,owner_token,owner_expires_at,completed_at)
      VALUES(${review},${owned.projectID},${owned.userID},false,${owned.userID},'work','work-review/v1','owned','owned-setup','completed',
        ${JSON.stringify([source])}::jsonb,${"a".repeat(64)},${JSON.stringify(result)}::jsonb,${crypto.randomUUID()},now(),now())`;
    await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected,batch_id)
      VALUES(${source.id},${owned.projectID},${owned.userID},${owned.userID},false,'setup','completed',${source.settledAt},${JSON.stringify(source)}::jsonb,true,${review})`;
    await database.client`INSERT INTO kabiro.learning_proposal(id,review_id,ordinal,content) VALUES(${proposal},${review},0,${JSON.stringify(content)}::jsonb)`;
    const service = createLearningService(database);
    expect((await service.get(owned.userID, owned.projectID, true)).reviews).toHaveLength(1);
    await database.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const revoked = await service.get(owned.userID, owned.projectID, true);
    expect(revoked.reviews).toHaveLength(0);
    expect(revoked.proposals).toHaveLength(0);
    expect(revoked.days.reduce((sum, day) => sum + day.observed, 0)).toBe(0);
    await expect(
      service.decide(owned.userID, {
        commandId: crypto.randomUUID(),
        proposalId: proposal,
        decision: "dismiss",
      }),
    ).rejects.toThrow("Project Manager");
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("Build learning binds exact Verification and keeps loaded personal guidance private", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const library = crypto.randomUUID(),
      skill = crypto.randomUUID();
    const content = {
      key: "private-guidance",
      name: "Private guidance",
      description: "Owned privacy fixture",
      roles: ["build"],
      instructions: "Private synthetic implementation preference",
      references: [],
    };
    await database.client`INSERT INTO kabiro.skill_library(id,storage_key,scope,owner_id)
      VALUES(${library},'owned-private-guidance','personal',${owned.userID})`;
    await database.client`INSERT INTO kabiro.skill_revision(id,skill_key,revision,content,content_digest,created_by,library_id)
      VALUES(${skill},'owned-private-guidance',1,${JSON.stringify(content)}::jsonb,${"a".repeat(64)},${owned.userID},${library})`;
    const turns: string[] = [];
    for (const scope of ["shared-risk", "personal", "clean"] as const) {
      const personal = scope === "personal";
      let id = crypto.randomUUID();
      while (sampleLearningCase(`turn:${id}`, "completed") !== personal) id = crypto.randomUUID();
      turns.push(id);
      const command = crypto.randomUUID();
      const input = {
        kind: "change-start",
        commandId: command,
        projectId: owned.projectID,
        ticketId: owned.ticketID,
        changeId: owned.changeID,
        conversationId: null,
        createdBy: owned.userID,
      };
      const authority = {
        mode: "build",
        requirementRevisionId: owned.revisionID,
        modelId: "owned",
        skillRevisionIds: personal ? [skill] : [],
      };
      await database.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,input_digest,authority,state,owner_token,owner_expires_at)
        VALUES(${id},${command},${owned.projectID},${owned.ticketID},${owned.changeID},${owned.userID},
          ${JSON.stringify(input)}::jsonb,${"b".repeat(64)},${JSON.stringify(authority)}::jsonb,'running',${crypto.randomUUID()},now()+interval '1 minute')`;
      if (personal)
        await database.client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload)
          VALUES(${crypto.randomUUID()},'coding.turn_skill','agent_turn',${id},${`coding.turn_skill:${id}:${skill}`},NULL,'loaded',
            ${JSON.stringify({ turnId: id, revisionId: skill, loadedAt: new Date().toISOString() })}::jsonb)`;
      await database.client`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL,
        outcome_summary=${personal ? null : "Owned completed Build summary"},updated_at=now() WHERE id=${id}`;
      await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
        VALUES(${`turn:${id}`},${owned.projectID},${owned.userID},'coding','opencode','owned','owned',now(),'completed')`;
    }
    const publicTurn = fixtureValue(turns[0], "turns[0]"),
      privateTurn = fixtureValue(turns[1], "turns[1]"),
      cleanTurn = fixtureValue(turns[2], "turns[2]"),
      verification = crypto.randomUUID();
    const branch = `factory/change-${owned.projectID.replaceAll("-", "").slice(0, 12)}`;
    await database.client`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,branch_name,
      expected_parent_sha,commit_sha,observed_remote_sha,commit_message,idempotency_key,state,created_by,completed_at)
      VALUES(${publicTurn},${owned.changeID},${owned.attemptID},1,${branch},${"a".repeat(40)},${"b".repeat(40)},${"b".repeat(40)},
      'Owned source-evidence check',${`owned:${publicTurn}`},'succeeded',${owned.userID},now())`;
    const receipt = verificationReceipt("b".repeat(40));
    fixtureValue(receipt.jobs[0], "receipt.jobs[0]").attempt = 2;
    fixtureValue(receipt.jobs[0]?.steps[0], "receipt.jobs[0]?.steps[0]").status = "skipped";
    fixtureValue(receipt.changes, "receipt.changes").tests = true;
    await database.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,
      summary,diagnosis,created_by,completed_at) VALUES(${verification},${owned.changeID},${"b".repeat(40)},1,1,'succeeded',
      'Owned exact-commit workflow passed',${JSON.stringify({ receipt })}::jsonb,${owned.userID},now())`;
    await database.client`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,branch_name,
      expected_parent_sha,commit_sha,observed_remote_sha,commit_message,idempotency_key,state,created_by,completed_at)
      VALUES(${cleanTurn},${owned.changeID},${owned.attemptID},2,${branch},${"a".repeat(40)},${"c".repeat(40)},${"c".repeat(40)},
      'Owned clean check',${`owned:${cleanTurn}`},'succeeded',${owned.userID},now())`;
    await database.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,
      diagnosis,created_by,completed_at) VALUES(${crypto.randomUUID()},${owned.changeID},${"c".repeat(40)},1,2,'succeeded',
      ${JSON.stringify({ receipt: verificationReceipt("c".repeat(40), { runId: 2 }) })}::jsonb,${owned.userID},now())`;
    await collectLearningCases(database);
    const rows = await database.client<
      { id: string; owner: string | null; snapshot: LearningCase; selected: boolean }[]
    >`
      SELECT id,owner_id AS owner,snapshot,selected FROM kabiro.learning_case ORDER BY id`;
    const shared = fixtureValue(
      rows.find((row) => row.id === `turn:${publicTurn}`),
      `rows.find((row) => row.id === \`turn:\${publicTurn}\`)`,
    );
    expect(shared.owner).toBeNull();
    expect(shared.snapshot.developerOnly).toBe(true);
    expect(shared.selected).toBe(true);
    expect(shared.snapshot.reviewReasons).toEqual([
      "skipped-checks",
      "retried-checks",
      "test-changes",
    ]);
    expect(
      shared.snapshot.evidence.some(
        (item) => item.id === `verification:${verification}` && item.body.includes("b".repeat(40)),
      ),
    ).toBe(true);
    const personal = fixtureValue(
      rows.find((row) => row.id === `turn:${privateTurn}`),
      `rows.find((row) => row.id === \`turn:\${privateTurn}\`)`,
    );
    expect(personal.owner).toBe(owned.userID);
    expect(personal.selected).toBe(true);
    expect(personal.snapshot.reviewReasons).toEqual(["missing-verification-evidence"]);
    expect(JSON.stringify(personal.snapshot)).toContain(content.instructions);
    const clean = fixtureValue(
      rows.find((row) => row.id === `turn:${cleanTurn}`),
      "clean case",
    );
    expect(clean.selected).toBe(false);
    expect(clean.snapshot.evidence).toEqual([]);
    expect(clean.snapshot.reviewReasons).toBeUndefined();
    await database.client`UPDATE kabiro.project_membership SET role='product-contributor',manage_project=true
      WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const restricted = await createLearningService(database).get(owned.userID, owned.projectID);
    expect(restricted.days.reduce((count, day) => count + day.observed, 0)).toBe(0);
    expect(JSON.stringify(restricted)).not.toContain(content.instructions);
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("long source excerpts cannot starve approved scope, Verification or editable guidance in a bounded Learning case", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const turn = "00000000-0000-4000-8000-000000000002",
      command = crypto.randomUUID(),
      verification = crypto.randomUUID(),
      commit = "b".repeat(40);
    const input = {
      kind: "change-prompt",
      commandId: command,
      projectId: owned.projectID,
      ticketId: owned.ticketID,
      changeId: owned.changeID,
      conversationId: null,
      createdBy: owned.userID,
      text: `Correct only the approved behavior. ${"Context. ".repeat(1_500)}`.slice(0, 12_000),
    };
    const skills = Array.from({ length: 6 }, (_, index) => ({
      id: `00000000-0000-4000-8001-${String(index).padStart(12, "0")}`,
      library: crypto.randomUUID(),
      content: {
        key: `owned-guidance-${index}`,
        name: `Owned guidance ${index}`,
        description: `Explain observed failures. ${"Description. ".repeat(30)}`,
        roles: ["build"],
        instructions: `Check the exact approved criterion before editing. ${"Guidance. ".repeat(500)}`,
        references: [{ path: "private.txt", content: "PRIVATE-BUNDLED-REFERENCE" }],
      },
    }));
    await database.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,
      input,input_digest,authority,state,owner_token,owner_expires_at,outcome_summary,created_at,updated_at)
      VALUES(${turn},${command},${owned.projectID},${owned.ticketID},${owned.changeID},${owned.userID},
        ${JSON.stringify(input)}::jsonb,${"a".repeat(64)},
        ${JSON.stringify({ mode: "build", requirementRevisionId: owned.revisionID, modelId: "owned", skillRevisionIds: skills.map((skill) => skill.id) })}::jsonb,
        'running',${crypto.randomUUID()},now()+interval '1 minute',
        ${"An implementation claim is not Verification. ".repeat(45).slice(0, 2_000)},now()-interval '11 minutes',now()-interval '10 minutes')`;
    await database.client`INSERT INTO kabiro.change_agent_turn_intent(
      turn_id,change_id,session_id,prompt_id,prompt_text,bootstrap,session_title,runtime_attempt_id)
      VALUES(${turn},${owned.changeID},'ses_owned_budget','msg_owned_budget','Owned retained intent',false,'Owned budget',${owned.attemptID})`;
    for (const [index, skill] of skills.entries()) {
      await database.client`INSERT INTO kabiro.skill_library(id,storage_key,scope,owner_id,project_id)
        VALUES(${skill.library},${`owned-guidance-${index}`},${index === 5 ? "personal" : "project"},
          ${index === 5 ? owned.userID : null},${index === 5 ? null : owned.projectID})`;
      await database.client`INSERT INTO kabiro.skill_revision(id,skill_key,revision,content,content_digest,created_by,library_id)
        VALUES(${skill.id},${`owned-guidance-${index}`},1,${JSON.stringify(skill.content)}::jsonb,${"a".repeat(64)},${owned.userID},${skill.library})`;
      await database.client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,payload)
        VALUES(${crypto.randomUUID()},'coding.turn_skill','agent_turn',${turn},${`coding.turn_skill:${turn}:${skill.id}`},NULL,'loaded',
          ${JSON.stringify({ turnId: turn, revisionId: skill.id, loadedAt: new Date().toISOString() })}::jsonb)`;
    }
    await database.client.begin((sql) =>
      retainLearningArtifactsIn(sql, { id: turn, command: input }, [
        { reference: "code:first:src/a.ts", body: "ログ".repeat(1_500), truncated: false },
        { reference: "code:second:src/b.ts", body: "ログ".repeat(1_500), truncated: false },
        { reference: "code:third:src/c.ts", body: "ログ".repeat(1_500), truncated: false },
      ]),
    );
    await database.client`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL
      WHERE id=${turn}`;
    const branch = `factory/change-${owned.projectID.replaceAll("-", "").slice(0, 12)}`;
    await database.client`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,branch_name,
      expected_parent_sha,commit_sha,observed_remote_sha,commit_message,idempotency_key,state,created_by,completed_at)
      VALUES(${turn},${owned.changeID},${owned.attemptID},1,${branch},${"a".repeat(40)},${commit},${commit},
        'Owned exact candidate',${`owned:${turn}`},'succeeded',${owned.userID},now())`;
    await database.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,
      summary,diagnosis,created_by,completed_at)
      VALUES(${verification},${owned.changeID},${commit},1,1,'failed',
        'The exact candidate failed its approved check.',
        ${JSON.stringify({
          kind: "check-failed",
          summary: "The approved check failed.",
          jobs: [
            {
              id: 1,
              attempt: 1,
              name: "Approved check",
              output: "Expected the approved behavior. ".repeat(60),
            },
          ],
        })}::jsonb,${owned.userID},now())`;
    await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at,settled_at,outcome)
      VALUES(${`turn:${turn}`},${owned.projectID},${owned.userID},'coding','opencode','owned','owned',
        now()-interval '11 minutes',now()-interval '10 minutes','completed')`;
    await collectLearningCases(database);
    const [saved] = await database.client<{ snapshot: LearningCase; selected: boolean }[]>`
      SELECT snapshot,selected FROM kabiro.learning_case WHERE id=${`turn:${turn}`}`;
    expect(saved?.selected).toBe(true);
    const snapshot = learningCase.parse(saved?.snapshot);
    expect(snapshot.ownerId).toBe(owned.userID);
    expect(snapshot.developerOnly).toBe(true);
    expect(snapshot.reviewReasons).toEqual(["verification-not-successful"]);
    expect(
      snapshot.evidence.find((item) => item.id === `requirements:${owned.revisionID}`)?.body,
    ).toContain("A bounded local check passes");
    const checks = snapshot.evidence.find((item) => item.id === `verification:${verification}`);
    expect(checks?.body).toContain(commit);
    expect(checks?.body).toContain("The exact candidate failed its approved check.");
    expect(snapshot.evidence.some((item) => item.id === `commit:${turn}`)).toBe(true);
    for (const skill of skills)
      expect(snapshot.evidence.some((item) => item.id === `skill:${skill.id}`)).toBe(true);
    expect(snapshot.targets).toHaveLength(8);
    expect(
      snapshot.targets.some(
        (item) =>
          item.target.kind === "skill" &&
          item.target.field === "instructions" &&
          item.text.startsWith("Check the exact approved criterion before editing."),
      ),
    ).toBe(true);
    for (const target of snapshot.targets)
      expect(snapshot.evidence.some((item) => item.id === target.evidenceId)).toBe(true);
    expect(snapshot.evidence.some((item) => item.id.endsWith(":source:0") && item.truncated)).toBe(
      true,
    );
    const native = fixtureValue(
      snapshot.evidence.find((item) => item.id === `turn:${turn}:native-tools`),
      "reserved native evidence",
    );
    expect(JSON.parse(native.body)).toMatchObject({
      status: "unknown",
      reason: "no-saved-checkpoint",
    });
    const bytes =
      snapshot.evidence
        .filter((item) => item !== native)
        .reduce((sum, item) => sum + Buffer.byteLength(item.body), 0) +
      snapshot.targets.reduce((sum, item) => sum + Buffer.byteLength(item.text) + 256, 0);
    expect(bytes).toBeLessThanOrEqual(16_000);
    expect(Buffer.byteLength(native.body)).toBeLessThanOrEqual(4_000);
    expect(bytes + Buffer.byteLength(native.body)).toBeLessThanOrEqual(20_000);
    expect(snapshot.evidence.length).toBeLessThanOrEqual(24);
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE-BUNDLED-REFERENCE");
    expect(
      (await createLearningService(database).get(owned.userID, owned.projectID)).days.reduce(
        (sum, day) => sum + day.observed,
        0,
      ),
    ).toBe(0);
    await collectLearningCases(database);
    const [again] = await database.client<{ snapshot: LearningCase }[]>`
      SELECT snapshot FROM kabiro.learning_case WHERE id=${`turn:${turn}`}`;
    expect(again?.snapshot).toEqual(snapshot);
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("retrospective review is calibrated, batched, private, immutable and never inferred by Settings reads", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  const previous = {
    url: process.env["KABIRO_MODEL_BASE_URL"],
    key: process.env["KABIRO_MODEL_API_KEY"],
  };
  const workers: ReturnType<typeof createLearningWorker>[] = [];
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const other = crypto.randomUUID();
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${other},'Other manager',${`${other}@test.invalid`},true)`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${owned.projectID},${other},'developer',true,${owned.userID})`;
    const source: LearningCase = {
      ...fixtureValue(calibrationCases[0], "calibrationCases[0]"),
      id: "owned:case",
      projectId: owned.projectID,
      ownerId: null,
      settledAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
    };
    await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
      VALUES(${source.id},${owned.projectID},NULL,${owned.userID},false,'research','completed',${source.settledAt},${JSON.stringify(source)}::jsonb,true)`;
    const service = createLearningService(database);
    expect((await service.get(owned.userID, owned.projectID)).days).toHaveLength(28);
    expect((await service.get(owned.userID, owned.projectID)).reviews).toHaveLength(0);
    expect(
      await database.client`SELECT id FROM kabiro.usage_operation WHERE purpose='learning'`,
    ).toHaveLength(0);
    process.env["KABIRO_MODEL_BASE_URL"] = "https://owned.invalid/v1";
    process.env["KABIRO_MODEL_API_KEY"] = "owned-not-a-real-key";
    let calls = 0;
    const worker = createLearningWorker(database, {
      signingKey: "owned-signing-key",
      review: async (input) => {
        calls++;
        const [intent] =
          await database.client`SELECT id FROM kabiro.learning_review WHERE state='running'`;
        expect(intent).toBeDefined();
        await input.authorize();
        await input.usage.begin();
        await input.usage.settle("completed");
        if (fixtureValue(input.cases[0], "input.cases[0]").id.startsWith("calibration:"))
          return calibratedResult();
        return {
          cases: input.cases.map((item) => ({
            caseId: item.id,
            fulfillment: "supported",
            rework: "necessary",
            verification: "unknown",
            explanation: "The answer agrees with the exact source.",
            evidenceIds: item.evidence.map((value) => value.id),
          })),
          findings: [],
          proposals: [
            {
              title: "Keep the exact retry limit in Project knowledge",
              target: "knowledge",
              caseIds: [source.id],
              evidenceIds: ["healthy:source"],
              change: "Record the exact retry limit and its source commit.",
              expectedEffect: "Avoid repeatedly searching for the same settled fact.",
              validation:
                "Check against the exact source; a conflicting revision must not retain a stale limit.",
            },
          ],
        } satisfies LearningResult;
      },
    });
    workers.push(worker);
    await Promise.all([worker.sweep(), worker.sweep()]);
    expect(calls).toBe(1);
    expect((await service.get(owned.userID, owned.projectID)).reviews[0]?.calibrated).toBe(true);
    await worker.sweep();
    expect(calls).toBe(2);
    await worker.sweep();
    expect(calls).toBe(2);
    const view = await service.get(owned.userID, owned.projectID);
    expect(view.proposals).toHaveLength(1);
    const proposal = fixtureValue(view.proposals[0], "view.proposals[0]");
    const command = {
      commandId: crypto.randomUUID(),
      proposalId: proposal.id,
      decision: "create-ticket" as const,
    };
    const created = (await service.decide(owned.userID, command)) as { ticketId: string };
    expect(await service.decide(owned.userID, command)).toEqual(created);
    expect(
      await database.client`SELECT id FROM kabiro.requirement_approval WHERE ticket_id=${created.ticketId}`,
    ).toHaveLength(0);
    expect(
      await database.client`SELECT id FROM kabiro.change WHERE ticket_id=${created.ticketId}`,
    ).toHaveLength(0);
    expect(
      await database.client`SELECT id FROM kabiro.audit_event WHERE dedupe_key=${`learning.command:${command.commandId}`}`,
    ).toHaveLength(1);
    const [document] =
      await database.client`SELECT author_kind FROM kabiro.ticket_document_revision WHERE ticket_id=${created.ticketId}`;
    expect(document?.["author_kind"]).toBe("ai");
    for (let index = 0; index < 13; index++)
      await database.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,
        judge_key,state,input,input_digest,owner_token,owner_expires_at,completed_at)
        VALUES(${crypto.randomUUID()},${owned.projectID},NULL,false,${owned.userID},'calibration','work-review/v1','owned',
          ${`owned:recent:${index}`},'failed','[]'::jsonb,${"c".repeat(64)},${crypto.randomUUID()},now(),now())`;
    expect(
      (await service.get(owned.userID, owned.projectID)).reviews.some(
        (review) => review.id === proposal.reviewId,
      ),
    ).toBe(true);
    await expect(
      (async () => {
        await database.client`UPDATE kabiro.learning_review SET result='{}'::jsonb WHERE id=${fixtureValue(view.reviews[0], "view.reviews[0]").id}`;
      })(),
    ).rejects.toThrow("immutable");
    const pause = {
      commandId: crypto.randomUUID(),
      projectId: owned.projectID,
      scope: "project",
      expectedVersion: 0,
      enabled: false,
    };
    await service.set(owned.userID, pause);
    await service.set(owned.userID, pause);
    expect((await service.get(owned.userID, owned.projectID, true)).enabled).toBe(false);
    await expect(service.set(owned.userID, { ...pause, enabled: true })).rejects.toThrow(
      "identity",
    );
    // A private proposal cannot leak even to another Project manager.
    const privateSource = { ...source, id: "owned:private", ownerId: owned.userID };
    await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
      VALUES(${privateSource.id},${owned.projectID},${owned.userID},${owned.userID},false,'research','completed',${source.settledAt},${JSON.stringify(privateSource)}::jsonb,true)`;
    const privateView = await service.get(other, owned.projectID, true);
    expect(privateView.days.reduce((sum, day) => sum + day.observed, 0)).toBe(0);
    expect(JSON.stringify(await service.get(other, owned.projectID))).not.toContain(
      "owned:private",
    );
  } finally {
    for (const worker of workers) worker.close();
    if (previous.url === undefined) delete process.env["KABIRO_MODEL_BASE_URL"];
    else process.env["KABIRO_MODEL_BASE_URL"] = previous.url;
    if (previous.key === undefined) delete process.env["KABIRO_MODEL_API_KEY"];
    else process.env["KABIRO_MODEL_API_KEY"] = previous.key;
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("source collection retains real personal scope and never treats an unsupported activity as observed success", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const conversation = crypto.randomUUID(),
      command = crypto.randomUUID();
    let turn = crypto.randomUUID();
    while (!sampleLearningCase(`turn:${turn}`, "completed")) turn = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,mode,created_by)
      VALUES(${conversation},${owned.projectID},NULL,'investigate',${owned.userID})`;
    const input = {
      kind: "project-message",
      commandId: command,
      projectId: owned.projectID,
      createdBy: owned.userID,
      conversationId: conversation,
      ticketId: null,
      text: "Private customer research",
    };
    await database.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,conversation_id,created_by,input,input_digest,authority,state,outcome_summary)
      VALUES(${turn},${command},${owned.projectID},${conversation},${owned.userID},${JSON.stringify(input)}::jsonb,${"a".repeat(64)},
      ${JSON.stringify({ mode: "investigate", conversationVersion: 1, modelId: "owned" })}::jsonb,'completed','Private observation')`;
    const artifacts = [
      { reference: "knowledge:empty:v1", body: " \n ", truncated: false },
      {
        reference: "knowledge:owned:v1",
        body: "Actual source read. MAX_RETRIES = 3.",
        truncated: false,
      },
      { reference: "knowledge:bounded:v1", body: "x".repeat(2_100), truncated: false },
      { reference: "r".repeat(410), body: "Retained excerpt.", truncated: true },
      { reference: "knowledge:ignored:v1", body: "Outside the artifact count.", truncated: false },
    ];
    await expect(
      database.client.begin(async (sql) => {
        await retainLearningArtifactsIn(sql, { id: turn, command: input }, artifacts);
        throw new Error("Owned retention rollback");
      }),
    ).rejects.toThrow("Owned retention rollback");
    expect(
      await database.client`SELECT (payload->>'ordinal')::int AS ordinal FROM kabiro.operation
        WHERE kind='learning.source_artifact' AND scope_type='agent_turn' AND scope_id=${turn}`,
    ).toHaveLength(0);
    await database.client.begin((sql) =>
      retainLearningArtifactsIn(sql, { id: turn, command: input }, artifacts),
    );
    expect([
      ...(await database.client`SELECT (payload->>'ordinal')::int AS ordinal,
          payload->>'reference' AS reference,
          payload->>'body' AS body,
          (payload->>'truncated')::boolean AS truncated
          FROM kabiro.operation
          WHERE kind='learning.source_artifact' AND scope_type='agent_turn' AND scope_id=${turn}
          ORDER BY (payload->>'ordinal')::int`),
    ]).toEqual(
      artifacts.slice(1, 4).map((artifact, ordinal) => ({
        ordinal,
        reference: artifact.reference.slice(0, 400),
        body: artifact.body.slice(0, 2_000),
        truncated: artifact.truncated || artifact.body.length > 2_000,
      })),
    );
    const policy = createLearningService(database);
    await policy.set(owned.userID, {
      commandId: crypto.randomUUID(),
      projectId: owned.projectID,
      scope: "personal",
      expectedVersion: 0,
      enabled: false,
    });
    await database.client.begin(async (sql) => {
      expect(await learningEnabledIn(sql, owned.projectID, owned.userID)).toBe(false);
      expect(await learningEnabledIn(sql, owned.projectID, null)).toBe(true);
      expect(await learningEnabledIn(sql, owned.projectID, crypto.randomUUID())).toBe(true);
    });
    await expect(
      database.client.begin(async (sql) => {
        await sql`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,created_by,payload)
          VALUES(${crypto.randomUUID()},'learning.policy','project',${owned.projectID},${`learning.policy:${owned.projectID}:project`},NULL,'disabled',${owned.userID},
            ${JSON.stringify({ scopeKey: `${owned.projectID}:project`, projectId: owned.projectID, ownerId: null, enabled: false, automaticSkills: false, version: 1, updatedBy: owned.userID })}::jsonb)`;
        expect(await learningEnabledIn(sql, owned.projectID, null)).toBe(false);
        expect(await learningEnabledIn(sql, owned.projectID, crypto.randomUUID())).toBe(false);
        throw new Error("Owned policy rollback");
      }),
    ).rejects.toThrow("Owned policy rollback");
    await database.client.begin(async (sql) => {
      expect(await learningEnabledIn(sql, owned.projectID, null)).toBe(true);
    });
    // Pausing fences new retention even if called from an already admitted Turn.
    await database.client.begin((sql) =>
      retainLearningArtifactsIn(sql, { id: turn, command: input }, [
        { reference: "knowledge:paused:v1", body: "Must not be retained.", truncated: false },
      ]),
    );
    expect(
      await database.client`SELECT (payload->>'ordinal')::int AS ordinal FROM kabiro.operation
        WHERE kind='learning.source_artifact' AND scope_type='agent_turn' AND scope_id=${turn}`,
    ).toHaveLength(3);
    await policy.set(owned.userID, {
      commandId: crypto.randomUUID(),
      projectId: owned.projectID,
      scope: "personal",
      expectedVersion: 1,
      enabled: true,
    });
    await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
      VALUES(${`turn:${turn}`},${owned.projectID},${owned.userID},'research','mastra','owned','owned',now(),'completed'),
      ('unsupported:owned',${owned.projectID},${owned.userID},'research','mastra','owned','owned',now(),'completed')`;
    await collectLearningCases(database);
    await collectLearningCases(database);
    const rows =
      await database.client`SELECT id,owner_id,snapshot FROM kabiro.learning_case ORDER BY id`;
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row["id"] === `turn:${turn}`)?.["owner_id"]).toBe(owned.userID);
    const saved = learningCase.parse(
      rows.find((row) => row["id"] === `turn:${turn}`)?.["snapshot"],
    );
    expect(saved.activity).toBe("research");
    expect(saved.evidence.find((item) => item.id.endsWith(":source:0"))).toMatchObject({
      body: "knowledge:owned:v1\nActual source read. MAX_RETRIES = 3.",
      truncated: false,
    });
    expect(saved.evidence.find((item) => item.id.endsWith(":source:1"))?.truncated).toBe(true);
    expect(JSON.stringify(rows.find((row) => row["id"] === "unsupported:owned"))).not.toContain(
      '"kind":"outcome"',
    );
    const view = await createLearningService(database).get(owned.userID, owned.projectID);
    expect(view.days.reduce((sum, day) => sum + day.observed, 0)).toBe(0);
    expect(JSON.stringify(view)).not.toContain("Private observation");
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("a full page of deferred source records does not starve later settled work", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at,settled_at,outcome)
      SELECT 'turn:00000000-0000-4000-8000-'||lpad(n::text,12,'0'),${owned.projectID}::uuid,${owned.userID}::uuid,
        'research','mastra','owned','owned',now()-interval '2 days',now()-interval '1 day','completed'
      FROM generate_series(1,100) AS n`;
    await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
      VALUES('owned:later-settlement',${owned.projectID},${owned.userID},'research','mastra','owned','owned',now(),'completed')`;
    const cursor = await collectLearningCases(database);
    expect(cursor).not.toBeNull();
    expect(await database.client`SELECT id FROM kabiro.learning_case`).toHaveLength(0);
    await collectLearningCases(database, cursor);
    expect(
      await database.client`SELECT id FROM kabiro.learning_case WHERE id='owned:later-settlement'`,
    ).toHaveLength(1);
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("a Wiki generation is one reviewed case with the generation outcome, even after its calls were scanned", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const commit = "a".repeat(40);
    async function calls(generation: string, failedCall: number) {
      await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,created_at,settled_at,outcome)
        SELECT 'wiki:'||${generation}::text||':'||gen_random_uuid()::text||':'||gen_random_uuid()::text,
          ${owned.projectID}::uuid,${owned.userID}::uuid,'wiki','mastra','owned','owned',
          now()-interval '1 minute',now()-interval '30 seconds',
          CASE WHEN n=${failedCall} THEN 'failed' ELSE 'completed' END
        FROM generate_series(1,12) AS n`;
    }
    async function wikiCases(generation: string) {
      return database.client<{ id: string; outcome: string; snapshot: LearningCase }[]>`
        SELECT id,outcome,snapshot FROM kabiro.learning_case WHERE id=${`wiki:${generation}`}`;
    }
    const succeeded = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,created_by,payload)
      VALUES(${succeeded},'knowledge.generation','project',${owned.projectID},${`knowledge.generation:${succeeded}`},${`knowledge.generation:${owned.projectID}`},'running',${owned.userID},
        ${JSON.stringify({ id: succeeded, projectId: owned.projectID, sourceCommitSha: commit, pageCount: null, conflictCount: null, failure: null, createdBy: owned.userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::jsonb)`;
    await calls(succeeded, 4);
    // The calls settle before the generation does. A scan in between must not lose it.
    let cursor = await collectLearningCases(database);
    expect(await wikiCases(succeeded)).toHaveLength(0);
    await database.client`UPDATE kabiro.operation SET state='succeeded',active_key=NULL,
      payload=payload || '{"pageCount":5,"conflictCount":0}'::jsonb,completed_at=now()
      WHERE id=${succeeded} AND kind='knowledge.generation'`;
    cursor = await collectLearningCases(database, cursor);
    cursor = await collectLearningCases(database, cursor);
    const [first, ...others] = await wikiCases(succeeded);
    expect(others).toHaveLength(0);
    expect(first?.id).toBe(`wiki:${succeeded}`);
    // One failed model call inside a succeeded generation is not a failed piece of work.
    expect(first?.outcome).toBe("completed");
    const evidence = fixtureValue(first, "first").snapshot.evidence;
    expect(evidence.length === 0 || evidence[0]?.body.includes('"state":"succeeded"')).toBe(true);
    expect(JSON.stringify(first?.snapshot)).not.toContain("completedAt");

    const failed = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.operation(id,kind,scope_type,scope_id,idempotency_key,active_key,state,error,created_by,completed_at,payload)
      VALUES(${failed},'knowledge.generation','project',${owned.projectID},${`knowledge.generation:${failed}`},NULL,'failed','The result did not match the required format.',${owned.userID},now(),
        ${JSON.stringify({ id: failed, projectId: owned.projectID, sourceCommitSha: commit, pageCount: null, conflictCount: null, failure: "The result did not match the required format.", createdBy: owned.userID, modelId: null, attemptId: null, modelConnectionId: null, modelConnectionVersion: null, progress: null })}::jsonb)`;
    await calls(failed, 0);
    await collectLearningCases(database, cursor);
    const [lost, ...rest] = await wikiCases(failed);
    expect(rest).toHaveLength(0);
    expect(lost?.outcome).toBe("failed");
    expect(JSON.stringify(lost?.snapshot)).toContain("required format");
    const [counted] = await database.client<{ cases: number }[]>`
      SELECT count(*)::int AS cases FROM kabiro.learning_case WHERE activity='wiki'`;
    expect(counted?.cases).toBe(2);
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

async function calibrationSweeps(wrongGrades: number, lostCall = false) {
  const host = await factoryProcess();
  const database = host.connect();
  const previous = {
    url: process.env["KABIRO_MODEL_BASE_URL"],
    key: process.env["KABIRO_MODEL_API_KEY"],
  };
  const workers: ReturnType<typeof createLearningWorker>[] = [];
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    const source: LearningCase = {
      ...fixtureValue(calibrationCases[0], "calibrationCases[0]"),
      id: "owned:calibration-retry",
      projectId: owned.projectID,
      ownerId: null,
      settledAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
    };
    await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
      VALUES(${source.id},${owned.projectID},NULL,${owned.userID},false,'research','completed',${source.settledAt},${JSON.stringify(source)}::jsonb,true)`;
    process.env["KABIRO_MODEL_BASE_URL"] = "https://owned.invalid/v1";
    process.env["KABIRO_MODEL_API_KEY"] = "owned-not-a-real-key";
    const calls: string[] = [];
    let remaining = wrongGrades;
    const worker = createLearningWorker(database, {
      signingKey: "owned-signing-key",
      review: async (input) => {
        await input.authorize();
        await input.usage.begin();
        await input.usage.settle("completed");
        if (fixtureValue(input.cases[0], "input.cases[0]").id.startsWith("calibration:")) {
          calls.push("calibration");
          if (lostCall) throw new Error("The connection was lost after the request was sent");
          const result = calibratedResult();
          if (remaining-- > 0)
            fixtureValue(
              result.cases.find((item) => item.caseId === "calibration:defect"),
              "defect verdict",
            ).fulfillment = "supported";
          return result;
        }
        calls.push("work");
        return {
          cases: input.cases.map((item) => ({
            caseId: item.id,
            fulfillment: "supported",
            rework: "necessary",
            verification: "unknown",
            explanation: "The answer agrees with the exact source.",
            evidenceIds: item.evidence.map((value) => value.id),
          })),
          findings: [],
          proposals: [],
        } satisfies LearningResult;
      },
    });
    workers.push(worker);
    for (let sweep = 0; sweep < 6; sweep++) await worker.sweep();
    const reviews = await database.client<
      { kind: string; state: string; calibrated: boolean | null }[]
    >`
      SELECT kind,state,calibrated FROM kabiro.learning_review ORDER BY created_at`;
    return { calls, reviews };
  } finally {
    for (const worker of workers) worker.close();
    if (previous.url === undefined) delete process.env["KABIRO_MODEL_BASE_URL"];
    else process.env["KABIRO_MODEL_BASE_URL"] = previous.url;
    if (previous.key === undefined) delete process.env["KABIRO_MODEL_API_KEY"];
    else process.env["KABIRO_MODEL_API_KEY"] = previous.key;
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}

test("one unlucky calibration grade is repeated, then work review proceeds", async () => {
  const { calls, reviews } = await calibrationSweeps(2);
  expect(calls).toEqual(["calibration", "calibration", "calibration", "work"]);
  expect(reviews.map((item) => item.calibrated)).toEqual([false, false, true, null]);
}, 60_000);

test("a judge that keeps grading the fixed cases wrongly stops after three paid calibrations", async () => {
  const { calls, reviews } = await calibrationSweeps(10);
  expect(calls).toEqual(["calibration", "calibration", "calibration"]);
  expect(reviews.every((item) => item.kind === "calibration" && item.calibrated === false)).toBe(
    true,
  );
}, 60_000);

test("a calibration call with an unknown outcome is never repeated", async () => {
  const { calls, reviews } = await calibrationSweeps(0, true);
  expect(calls).toEqual(["calibration"]);
  expect(reviews.map((item) => item.state)).toEqual(["uncertain"]);
}, 60_000);

async function reviewNowFixture<T>(
  run: (context: {
    database: ReturnType<Awaited<ReturnType<typeof factoryProcess>>["connect"]>;
    owned: Awaited<ReturnType<typeof fixture>>;
    service: ReturnType<typeof createLearningService>;
    calls: string[];
    batches: number[];
    worker: ReturnType<typeof createLearningWorker>;
    fresh(id: string, ownerId?: string | null): Promise<void>;
  }) => Promise<T>,
  workResult?: (cases: LearningCase[]) => LearningResult,
) {
  const host = await factoryProcess();
  const database = host.connect();
  const previous = {
    url: process.env["KABIRO_MODEL_BASE_URL"],
    key: process.env["KABIRO_MODEL_API_KEY"],
  };
  const workers: ReturnType<typeof createLearningWorker>[] = [];
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    process.env["KABIRO_MODEL_BASE_URL"] = "https://owned.invalid/v1";
    process.env["KABIRO_MODEL_API_KEY"] = "owned-not-a-real-key";
    const calls: string[] = [];
    const batches: number[] = [];
    const worker = createLearningWorker(database, {
      signingKey: "owned-signing-key",
      review: async (input) => {
        await input.authorize();
        await input.usage.begin();
        await input.usage.settle("completed");
        if (fixtureValue(input.cases[0], "input.cases[0]").id.startsWith("calibration:")) {
          calls.push("calibration");
          return calibratedResult();
        }
        calls.push("work");
        batches.push(input.cases.length);
        if (workResult) return workResult(input.cases);
        return {
          cases: input.cases.map((item) => ({
            caseId: item.id,
            fulfillment: "supported",
            rework: "necessary",
            verification: "unknown",
            explanation: "The answer agrees with the exact source.",
            evidenceIds: item.evidence.map((value) => value.id),
          })),
          findings: [],
          proposals: [],
        } satisfies LearningResult;
      },
    });
    workers.push(worker);
    return await run({
      database,
      owned,
      service: createLearningService(database),
      calls,
      batches,
      worker,
      fresh: async (id, ownerId = null) => {
        const source: LearningCase = {
          ...fixtureValue(calibrationCases[0], "calibrationCases[0]"),
          id,
          projectId: owned.projectID,
          ownerId,
          settledAt: new Date(Date.now() - 60_000).toISOString(),
        };
        await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
          VALUES(${source.id},${owned.projectID},${ownerId},${owned.userID},false,'research','completed',${source.settledAt},${JSON.stringify(source)}::jsonb,true)`;
      },
    });
  } finally {
    for (const worker of workers) worker.close();
    if (previous.url === undefined) delete process.env["KABIRO_MODEL_BASE_URL"];
    else process.env["KABIRO_MODEL_BASE_URL"] = previous.url;
    if (previous.key === undefined) delete process.env["KABIRO_MODEL_API_KEY"];
    else process.env["KABIRO_MODEL_API_KEY"] = previous.key;
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}
const reviewNow = (projectId: string, cases: number, developerOnly = false) => ({
  commandId: crypto.randomUUID(),
  projectId,
  scope: "project" as const,
  developerOnly,
  cases,
});

test("pending Review now requests preserve exact visibility, strict timestamps and the eight-request bound", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const other = await fixture(undefined, undefined, database);
    await database.client.begin(async (sql) => {
      async function request(
        projectId: string,
        ownerId: string | null,
        developerOnly: boolean,
        age: number,
        kind = "review-now",
      ) {
        const id = crypto.randomUUID();
        const input = {
          ...reviewNow(projectId, 2, developerOnly),
          commandId: id,
          kind,
          scope: ownerId ? "personal" : "project",
        };
        const [saved] = await sql<{ requestedAt: Date }[]>`
          INSERT INTO kabiro.audit_event(id,kind,scope_type,scope_id,dedupe_key,actor_id,payload,created_at)
          VALUES(${id},'learning.command','learning',${projectId},${`learning.command:${id}`},${ownerId ?? owned.userID},${JSON.stringify({ input, result: {} })}::jsonb,
            now()-make_interval(secs=>${age})) RETURNING created_at AS "requestedAt"`;
        return {
          id,
          actorId: ownerId ?? owned.userID,
          projectId,
          ownerId,
          developerOnly,
          cases: 2,
          requestedAt: new Date(fixtureValue(saved, "saved request").requestedAt),
        };
      }
      const shared = await request(owned.projectID, null, false, 60);
      const developer = await request(owned.projectID, null, true, 59);
      const personal = await request(owned.projectID, owned.userID, false, 58);
      const otherPersonal = await request(owned.projectID, other.userID, false, 57);
      const otherProject = await request(other.projectID, null, false, 56);
      await request(owned.projectID, null, false, 3_600);
      await request(owned.projectID, null, false, 3_601);
      await request(owned.projectID, null, false, 55, "set-policy");
      expect(await pendingReviewRequests(sql)).toEqual([
        shared,
        developer,
        personal,
        otherPersonal,
        otherProject,
      ]);
      expect(
        await pendingReviewRequests(sql, { projectId: owned.projectID, ownerId: null }),
      ).toEqual([shared, developer]);
      expect(
        await pendingReviewRequests(sql, { projectId: owned.projectID, ownerId: owned.userID }),
      ).toEqual([personal]);
      async function review(
        scope: typeof shared,
        kind: "work" | "calibration",
        equalToRequest = false,
      ) {
        await sql`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,
          rubric,model_id,judge_key,state,input,input_digest,owner_token,owner_expires_at,created_at)
          VALUES(${crypto.randomUUID()},${scope.projectId},${scope.ownerId},${scope.developerOnly},${owned.userID},
            ${kind},'work-review/v1','owned','owned-request-selector','uncertain','[]'::jsonb,
            ${"a".repeat(64)},${crypto.randomUUID()},now(),
            CASE WHEN ${equalToRequest} THEN
              (SELECT created_at FROM kabiro.audit_event WHERE id=${scope.id})
              ELSE now()-interval '1 second' END)`;
      }
      await review(shared, "calibration");
      await review(shared, "work", true);
      await review(developer, "work");
      await review(otherPersonal, "work");
      await review(otherProject, "work");
      expect(await pendingReviewRequests(sql)).toEqual([shared, personal]);
      await review(shared, "work");
      expect(await pendingReviewRequests(sql)).toEqual([personal]);
      const fresh = [];
      for (let index = 0; index < 10; index++)
        fresh.push(await request(owned.projectID, null, false, 0.9 - index / 100));
      expect(
        await pendingReviewRequests(sql, { projectId: owned.projectID, ownerId: null }),
      ).toEqual(fresh.slice(0, 8));
    });
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test.each(["allowlisted", "unknown", "proposal-link"] as const)(
  "a %s semantic rejection persists a safe reason without proposals, trials or paid retry",
  async (kind) => {
    const generic =
      "The model's review did not match the evidence it was given, so it was discarded. It will not be repeated automatically.";
    const reason =
      kind === "allowlisted"
        ? `${generic} Diagnostic: Work review cited unobserved evidence.`
        : generic;
    await reviewNowFixture(
      async ({ database, owned, service, calls, worker, fresh }) => {
        await fresh("rejection:owned-original");
        await service.reviewNow(owned.userID, reviewNow(owned.projectID, 1));
        await worker.sweep(); // The existing calibration gate is unchanged.
        await worker.sweep();
        const view = await service.get(owned.userID, owned.projectID);
        const failed = fixtureValue(
          view.reviews.find((item) => item.kind === "work"),
          "failed review",
        );
        expect(failed.state).toBe("failed");
        expect(failed.result).toBeNull();
        expect(failed.reason).toBe(reason);
        expect(failed.reason).not.toContain("PRIVATE");
        const [persisted] = await database.client<
          { state: string; reason: string; result: unknown }[]
        >`SELECT state,reason,result FROM kabiro.learning_review WHERE id=${failed.id}`;
        expect(persisted).toEqual({ state: "failed", reason, result: null });
        const [usage] = await database.client<{ outcome: string }[]>`
          SELECT outcome FROM kabiro.usage_operation WHERE id=${`learning:${failed.id}`}`;
        expect(usage?.outcome).toBe("completed");
        expect(view.waiting).toBe(0);
        expect(view.proposals).toHaveLength(0);
        expect(view.comparisons).toHaveLength(0);
        expect(view.applications).toHaveLength(0);
        expect(await database.client`SELECT id FROM kabiro.learning_proposal`).toHaveLength(0);
        expect(
          await database.client`SELECT id FROM kabiro.operation WHERE kind='learning.trial'`,
        ).toHaveLength(0);
        for (let sweep = 0; sweep < 3; sweep++) await worker.sweep();
        expect(calls).toEqual(["calibration", "work"]);
        expect(
          await database.client`SELECT id FROM kabiro.learning_review WHERE kind='work'`,
        ).toHaveLength(1);
      },
      (cases) => {
        if (kind === "unknown")
          throw new LearningResultRejected("PRIVATE-MODEL-PROSE", {
            cause: new Error("PRIVATE-CAUSE"),
          });
        if (kind === "proposal-link") {
          const source = fixtureValue(cases[0], "source");
          return {
            cases: cases.map((item) => ({
              caseId: item.id,
              fulfillment: "unknown",
              rework: "unknown",
              verification: "unknown",
              explanation: "Observed work.",
              evidenceIds: [],
            })),
            findings: [
              {
                caseIds: [source.id],
                evidenceIds: ["healthy:source"],
                dimension: "method",
                cause: "Untrusted association.",
                observation: "Observed work.",
                relatedProposalId: crypto.randomUUID(),
              },
            ],
            proposals: [],
          };
        }
        return {
          cases: cases.map((source) => ({
            caseId: source.id,
            fulfillment: "unknown",
            rework: "unknown",
            verification: "unknown",
            explanation: "PRIVATE-REJECTED-PROSE",
            evidenceIds: ["PRIVATE-UNOBSERVED-REFERENCE"],
          })),
          findings: [],
          proposals: [],
        };
      },
    );
  },
  60_000,
);

test("a new Review now command cannot re-review retained completed cases", async () => {
  await reviewNowFixture(async ({ database, owned, service, worker, calls, fresh }) => {
    await fresh("reviewed:original");
    await service.reviewNow(owned.userID, reviewNow(owned.projectID, 1));
    for (let sweep = 0; sweep < 4; sweep++) await worker.sweep();
    const original =
      await database.client`SELECT id,input,result FROM kabiro.learning_review WHERE kind='work'`;
    expect(original).toHaveLength(1);
    await expect(service.reviewNow(owned.userID, reviewNow(owned.projectID, 1))).rejects.toThrow(
      "No selected case is waiting for a review.",
    );
    expect(calls).toEqual(["calibration", "work"]);
    expect(
      await database.client`SELECT id,input,result FROM kabiro.learning_review WHERE kind='work'`,
    ).toEqual(original);
  });
}, 60_000);

test("Review now starts the calibrated batch for fresh cases once, idempotently, within the confirmed size", async () => {
  await reviewNowFixture(async ({ database, owned, service, calls, batches, worker, fresh }) => {
    for (const id of ["now:1", "now:2", "now:3"]) await fresh(id);
    for (let sweep = 0; sweep < 3; sweep++) await worker.sweep();
    expect(calls).toEqual([]); // Three young cases are neither six cases nor 24 hours old.
    const before = await service.get(owned.userID, owned.projectID);
    expect(before.waiting).toBe(3);
    expect(before.reviewRequestedAt).toBeNull();
    expect(before.calibration.state).toBe("none");

    const command = reviewNow(owned.projectID, 2);
    expect(await service.reviewNow(owned.userID, command)).toEqual({ cases: 2 });
    expect(await service.reviewNow(owned.userID, command)).toEqual({ cases: 2 });
    await expect(service.reviewNow(owned.userID, { ...command, cases: 3 })).rejects.toThrow(
      "identity was reused",
    );
    await expect(service.reviewNow(owned.userID, reviewNow(owned.projectID, 3))).rejects.toThrow(
      "already requested",
    );
    expect(
      await database.client`SELECT id FROM kabiro.audit_event WHERE kind='learning.command' AND payload->'input'->>'kind'='review-now'`,
    ).toHaveLength(1);
    const requested = await service.get(owned.userID, owned.projectID);
    expect(requested.reviewRequestedAt).not.toBeNull();

    // The request survives the judge's first calibration, then reviews only the confirmed cases.
    for (let sweep = 0; sweep < 4; sweep++) await worker.sweep();
    expect(calls).toEqual(["calibration", "work"]);
    expect(batches).toEqual([2]);
    const after = await service.get(owned.userID, owned.projectID);
    expect(after.reviewRequestedAt).toBeNull();
    expect(after.waiting).toBe(1);
    expect(after.calibration).toMatchObject({ state: "passed", attempts: 0 });
    // A consumed request never starts another review for the remaining young case.
    for (let sweep = 0; sweep < 3; sweep++) await worker.sweep();
    expect(calls).toEqual(["calibration", "work"]);
    expect(
      await database.client`SELECT id FROM kabiro.learning_case WHERE batch_id IS NOT NULL`,
    ).toHaveLength(2);
    // Retrying the same receipt after settlement still answers, without another request.
    expect(await service.reviewNow(owned.userID, command)).toEqual({ cases: 2 });
    await worker.sweep();
    expect(calls).toEqual(["calibration", "work"]);
  });
}, 90_000);

test("Review now keeps authority, pause and eligibility rules of the automatic batch", async () => {
  await reviewNowFixture(async ({ database, owned, service, calls, worker, fresh }) => {
    await expect(service.reviewNow(owned.userID, reviewNow(owned.projectID, 1))).rejects.toThrow(
      "No selected case",
    );
    await fresh("rules:1");
    // A Project-wide review spends shared model budget, so it needs a current manager.
    await database.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    await expect(service.reviewNow(owned.userID, reviewNow(owned.projectID, 1))).rejects.toThrow(
      "Project Manager",
    );
    await database.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    // Developer-only work needs development authority even for a manager.
    await expect(
      service.reviewNow(owned.userID, reviewNow(owned.projectID, 1, true)),
    ).rejects.toThrow();

    const policy = {
      commandId: crypto.randomUUID(),
      projectId: owned.projectID,
      scope: "project" as const,
      expectedVersion: 0,
      enabled: false,
      automaticSkills: false,
    };
    await service.set(owned.userID, policy);
    await expect(service.reviewNow(owned.userID, reviewNow(owned.projectID, 1))).rejects.toThrow(
      "paused",
    );
    await service.set(owned.userID, {
      ...policy,
      commandId: crypto.randomUUID(),
      expectedVersion: 1,
      enabled: true,
    });

    // Pausing after the request fences the paid call the request would have started.
    await service.reviewNow(owned.userID, reviewNow(owned.projectID, 1));
    await service.set(owned.userID, {
      ...policy,
      commandId: crypto.randomUUID(),
      expectedVersion: 2,
      enabled: false,
    });
    for (let sweep = 0; sweep < 3; sweep++) await worker.sweep();
    expect(calls).toEqual([]);
    expect(await database.client`SELECT id FROM kabiro.learning_review`).toHaveLength(0);
  });
}, 90_000);

test("Review now of private work needs only its owner and never reviews shared cases", async () => {
  await reviewNowFixture(async ({ database, owned, service, calls, batches, worker, fresh }) => {
    await fresh("private:1", owned.userID);
    await fresh("shared:1");
    await expect(
      service.reviewNow(owned.userID, { ...reviewNow(owned.projectID, 1), scope: "personal" }),
    ).resolves.toEqual({ cases: 1 });
    for (let sweep = 0; sweep < 4; sweep++) await worker.sweep();
    expect(calls).toEqual(["calibration", "work"]);
    expect(batches).toEqual([1]);
    const reviews = await database.client<{ ownerId: string | null; reviewerId: string }[]>`
      SELECT owner_id AS "ownerId",reviewer_id AS "reviewerId" FROM kabiro.learning_review WHERE kind='work'`;
    expect([...reviews]).toEqual([{ ownerId: owned.userID, reviewerId: owned.userID }]);
    expect(
      await database.client`SELECT id FROM kabiro.learning_case WHERE id='shared:1' AND batch_id IS NULL`,
    ).toHaveLength(1);
  });
}, 90_000);

test("proposal persistence failure rolls back review settlement without releasing retained cases for another call", async () => {
  await reviewNowFixture(
    async ({ database, owned, service, calls, worker, fresh }) => {
      await fresh("rollback:work-review");
      await service.reviewNow(owned.userID, reviewNow(owned.projectID, 1));
      await worker.sweep();
      await database.client`CREATE FUNCTION factory.reject_owned_learning_proposal() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Owned proposal persistence failed'; END $$`;
      await database.client`CREATE TRIGGER reject_owned_learning_proposal BEFORE INSERT
        ON kabiro.learning_proposal FOR EACH ROW EXECUTE FUNCTION factory.reject_owned_learning_proposal()`;
      await worker.sweep();
      const [review] = await database.client<{ id: string; state: string; result: unknown }[]>`
        SELECT id,state,result FROM kabiro.learning_review WHERE kind='work'`;
      expect(review).toMatchObject({ state: "uncertain", result: null });
      const [source] = await database.client<{ batch: string; snapshot: LearningCase }[]>`
        SELECT batch_id AS batch,snapshot FROM kabiro.learning_case WHERE id='rollback:work-review'`;
      expect(source?.batch).toBe(review?.id);
      expect(source?.snapshot.id).toBe("rollback:work-review");
      expect(await database.client`SELECT id FROM kabiro.learning_proposal`).toHaveLength(0);
      await database.client`DROP TRIGGER reject_owned_learning_proposal ON kabiro.learning_proposal`;
      await database.client`DROP FUNCTION factory.reject_owned_learning_proposal()`;
      const retained =
        await database.client`SELECT * FROM kabiro.learning_review WHERE kind='work'`;
      for (let sweep = 0; sweep < 3; sweep++) await worker.sweep();
      expect(calls).toEqual(["calibration", "work"]);
      expect(await database.client`SELECT * FROM kabiro.learning_review WHERE kind='work'`).toEqual(
        retained,
      );
    },
    (cases) => ({
      cases: cases.map((source) => ({
        caseId: source.id,
        fulfillment: "supported",
        verification: "unknown",
        rework: "necessary",
        explanation: "The answer agrees with the retained source.",
        evidenceIds: source.evidence.map((item) => item.id),
      })),
      findings: [],
      proposals: [
        {
          title: "Retain the exact source limit",
          target: "knowledge",
          caseIds: cases.map((source) => source.id),
          evidenceIds: ["healthy:source"],
          change: "Record the exact retry limit.",
          expectedEffect: "Avoid repeating the lookup.",
          validation: "Compare the saved limit to the cited source.",
        },
      ],
    }),
  );
}, 60_000);

test("legacy per-call Wiki cases stay retained but no longer count toward metrics or selection", async () => {
  await reviewNowFixture(async ({ database, owned, service, calls, worker, fresh }) => {
    const generation = crypto.randomUUID();
    const legacy = `wiki:${generation}:${crypto.randomUUID()}`;
    const settled = new Date(Date.now() - 26 * 60 * 60_000).toISOString();
    const snapshot = {
      ...fixtureValue(calibrationCases[0], "calibrationCases[0]"),
      id: legacy,
      projectId: owned.projectID,
      ownerId: null,
      activity: "wiki",
      settledAt: settled,
    };
    // Old and old enough to trigger the 24 hour rule, were it not excluded.
    await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
      VALUES(${legacy},${owned.projectID},NULL,${owned.userID},false,'wiki','completed',${settled},${JSON.stringify(snapshot)}::jsonb,true)`;
    const reviewed = crypto.randomUUID();
    const result = {
      cases: [
        {
          caseId: "wiki:reviewed",
          fulfillment: "problem",
          rework: "avoidable",
          verification: "unknown",
          explanation: "Legacy per-call review.",
          evidenceIds: [],
        },
      ],
      findings: [],
      proposals: [],
    };
    const old = { ...snapshot, id: `wiki:${generation}:${crypto.randomUUID()}` };
    await database.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,judge_key,state,
      input,input_digest,result,owner_token,owner_expires_at,completed_at)
      VALUES(${reviewed},${owned.projectID},NULL,false,${owned.userID},'work','work-review/v1','owned','owned-legacy','completed',
        ${JSON.stringify([old])}::jsonb,${"a".repeat(64)},${JSON.stringify({ ...result, cases: [{ ...result.cases[0], caseId: old.id }] })}::jsonb,
        ${crypto.randomUUID()},now(),now())`;
    await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected,batch_id)
      VALUES(${old.id},${owned.projectID},NULL,${owned.userID},false,'wiki','completed',${settled},${JSON.stringify(old)}::jsonb,true,${reviewed})`;
    await fresh("current:wiki-generation");

    const view = await service.get(owned.userID, owned.projectID);
    const total = (key: "observed" | "selected" | "reviewed" | "avoidable" | "reworkKnown") =>
      view.days.reduce((sum, day) => sum + day[key], 0);
    expect(total("observed")).toBe(1);
    expect(total("reviewed")).toBe(0);
    expect(total("avoidable")).toBe(0);
    expect(total("reworkKnown")).toBe(0);
    expect(view.waiting).toBe(1);
    expect(view.reviews).toHaveLength(1); // The retained history is intact.
    await expect(service.reviewNow(owned.userID, reviewNow(owned.projectID, 6))).resolves.toEqual({
      cases: 1,
    });
    for (let sweep = 0; sweep < 4; sweep++) await worker.sweep();
    expect(calls).toEqual(["calibration", "work"]);
    expect(
      await database.client`SELECT id FROM kabiro.learning_case WHERE id=${legacy} AND batch_id IS NOT NULL`,
    ).toHaveLength(0);
  });
}, 90_000);

test("pausing private learning fences new retained evidence without changing shared Project authority", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    const service = createLearningService(database);
    await service.set(owned.userID, {
      commandId: crypto.randomUUID(),
      projectId: owned.projectID,
      scope: "personal",
      expectedVersion: 0,
      enabled: false,
    });
    await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
      VALUES('owned:paused-private',${owned.projectID},${owned.userID},'research','mastra','owned','owned',now(),'completed')`;
    await collectLearningCases(database);
    expect(await database.client`SELECT id FROM kabiro.learning_case`).toHaveLength(0);
    await service.set(owned.userID, {
      commandId: crypto.randomUUID(),
      projectId: owned.projectID,
      scope: "personal",
      expectedVersion: 1,
      enabled: true,
    });
    await collectLearningCases(database);
    expect(await database.client`SELECT id FROM kabiro.learning_case`).toHaveLength(1);
    await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    await database.client`INSERT INTO kabiro.usage_operation(id,project_id,user_id,purpose,engine,provider,model,settled_at,outcome)
      VALUES('owned:revoked-private',${owned.projectID},${owned.userID},'research','mastra','owned','owned',now(),'completed')`;
    await collectLearningCases(database);
    expect(await database.client`SELECT id FROM kabiro.learning_case`).toHaveLength(1);
  } finally {
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);

test("an uncertain paid review is never replayed, and private proposals require release of the displayed content", async () => {
  const host = await factoryProcess();
  const database = host.connect();
  const previous = {
    url: process.env["KABIRO_MODEL_BASE_URL"],
    key: process.env["KABIRO_MODEL_API_KEY"],
  };
  let worker: ReturnType<typeof createLearningWorker> | undefined;
  try {
    const owned = await fixture(undefined, undefined, database);
    process.env["KABIRO_MODEL_BASE_URL"] = "https://owned.invalid/v1";
    process.env["KABIRO_MODEL_API_KEY"] = "owned-not-a-real-key";
    const source: LearningCase = {
      ...fixtureValue(calibrationCases[0], "calibrationCases[0]"),
      id: "owned:uncertain",
      projectId: owned.projectID,
      ownerId: owned.userID,
      settledAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
    };
    await database.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
      VALUES(${source.id},${owned.projectID},${owned.userID},${owned.userID},false,'research','completed',${source.settledAt},${JSON.stringify(source)}::jsonb,true)`;
    let calls = 0;
    worker = createLearningWorker(database, {
      signingKey: "owned",
      review: async (input) => {
        calls++;
        await input.usage.begin();
        if (calls === 1) {
          await input.usage.settle("completed");
          return calibratedResult();
        }
        throw new Error("Response lost after paid acceptance");
      },
    });
    await worker.sweep();
    await worker.sweep();
    await worker.sweep();
    await worker.sweep();
    expect(calls).toBe(2);
    const [uncertain] = await database.client<
      { id: string; state: string }[]
    >`SELECT id,state FROM kabiro.learning_review WHERE kind='work'`;
    expect(uncertain?.state).toBe("uncertain");
    expect(await database.client`SELECT id FROM kabiro.learning_proposal`).toHaveLength(0);
    const [usage] =
      await database.client`SELECT outcome FROM kabiro.usage_operation WHERE id=${`learning:${fixtureValue(uncertain, "uncertain").id}`}`;
    expect(usage?.["outcome"]).toBe("unknown");
    // An exact, retained private proposal is deliberately separate from source evidence.
    const review = crypto.randomUUID(),
      proposal = crypto.randomUUID();
    const content = {
      title: "Private improvement to share",
      target: "skill",
      caseIds: [source.id],
      evidenceIds: ["healthy:answer"],
      change: "Use the exact source before answering.",
      expectedEffect: "Avoid a repeated lookup.",
      validation: "Compare an answer against the cited source.",
    };
    await database.client`INSERT INTO kabiro.learning_review(id,project_id,owner_id,developer_only,reviewer_id,kind,rubric,model_id,judge_key,state,input,input_digest,result,owner_token,owner_expires_at,completed_at)
      VALUES(${review},${owned.projectID},${owned.userID},false,${owned.userID},'work','work-review/v1','owned','owned-private','completed',
        ${JSON.stringify([source])}::jsonb,${"a".repeat(64)},${JSON.stringify({
          cases: [
            {
              caseId: source.id,
              fulfillment: "unknown",
              verification: "unknown",
              rework: "unknown",
              explanation: "Original task needs checking.",
              evidenceIds: ["healthy:answer"],
            },
          ],
          findings: [],
          proposals: [content],
        })}::jsonb,${crypto.randomUUID()},now(),now())`;
    await database.client`INSERT INTO kabiro.learning_proposal(id,review_id,ordinal,content) VALUES(${proposal},${review},0,${JSON.stringify(content)}::jsonb)`;
    const service = createLearningService(database);
    expect((await service.get(owned.userID, owned.projectID)).proposals).toHaveLength(0);
    expect((await service.get(owned.userID, owned.projectID, true)).proposals).toHaveLength(1);
    const command = {
      commandId: crypto.randomUUID(),
      proposalId: proposal,
      decision: "create-ticket",
    };
    await expect(service.decide(owned.userID, command)).rejects.toThrow("Explicitly share");
    const released = (await service.decide(owned.userID, { ...command, releasePrivate: true })) as {
      ticketId: string;
    };
    expect(await service.decide(owned.userID, { ...command, releasePrivate: true })).toEqual(
      released,
    );
    await expect(
      service.decide(owned.userID, { ...command, releasePrivate: false }),
    ).rejects.toThrow("identity was reused");
    const [ticket] =
      await database.client`SELECT description FROM kabiro.ticket WHERE id=${released.ticketId}`;
    expect(ticket?.["description"]).toContain(content.change);
    expect(ticket?.["description"]).not.toContain(source.id);
    expect(
      await database.client`SELECT id FROM kabiro.requirement_approval WHERE ticket_id=${released.ticketId}`,
    ).toHaveLength(0);
    const [authored] = await database.client`
      SELECT revision.ordinal AS "revisionOrdinal",revision.canonical_content AS canonical,
        revision.content_digest AS digest,revision.created_by AS "revisionAuthor",
        document.ordinal AS "documentOrdinal",document.title,document.description,
        document.canonical_content AS "documentCanonical",document.content_digest AS "documentDigest",
        document.input_digest AS "inputDigest",document.created_by AS "documentAuthor",
        document.author_kind AS "authorKind",document.proposal_entry_id AS "proposalEntryID"
      FROM kabiro.requirement_revision revision JOIN kabiro.ticket_document_revision document
        ON document.requirement_revision_id=revision.id WHERE revision.ticket_id=${released.ticketId}`;
    const canonical = JSON.stringify({
      acceptanceCriteria: [content.validation],
      nonGoals: [
        "Do not weaken security, confirmed requirements, independent review or protected Verification gates.",
        "Keep .forgejo/workflows/kabiro-verification.yml unchanged. Optimize project checks, tests or auxiliary CI instead.",
      ],
      summary: content.change,
    });
    const digest = createHash("sha256").update(canonical).digest("hex");
    expect(authored).toEqual({
      revisionOrdinal: 1,
      canonical,
      digest,
      revisionAuthor: owned.userID,
      documentOrdinal: 1,
      title: content.title,
      description: ticket?.["description"],
      documentCanonical: canonical,
      documentDigest: digest,
      inputDigest: digest,
      documentAuthor: owned.userID,
      authorKind: "ai",
      proposalEntryID: null,
    });
    expect(JSON.stringify(authored)).not.toContain(source.id);
    expect(
      await database.client`SELECT id FROM kabiro.ticket_conversation WHERE ticket_id=${released.ticketId} AND mode='plan'`,
    ).toHaveLength(1);
    expect(
      await database.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${released.ticketId}`,
    ).toHaveLength(0);
    expect(
      await database.client`SELECT id FROM kabiro.change WHERE ticket_id=${released.ticketId}`,
    ).toHaveLength(0);
    const [decision] = await database.client`
      SELECT decision_id,decided_by,ticket_id,state FROM kabiro.learning_proposal WHERE id=${proposal}`;
    expect(decision).toEqual({
      decision_id: command.commandId,
      decided_by: owned.userID,
      ticket_id: released.ticketId,
      state: "ticket-created",
    });
  } finally {
    worker?.close();
    if (previous.url === undefined) delete process.env["KABIRO_MODEL_BASE_URL"];
    else process.env["KABIRO_MODEL_BASE_URL"] = previous.url;
    if (previous.key === undefined) delete process.env["KABIRO_MODEL_API_KEY"];
    else process.env["KABIRO_MODEL_API_KEY"] = previous.key;
    await database.client.end({ timeout: 2 });
    await host.dispose();
  }
}, 60_000);
