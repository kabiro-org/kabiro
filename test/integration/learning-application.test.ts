import { expect, test } from "bun:test";
import type { createDatabase } from "#db/client";
import type { LearningCase, LearningEdit, LearningResult } from "#domain/learning";
import { createLearningService } from "../../apps/kabiro/src/agents/learning/service";
import { learningEditDigest } from "../../apps/kabiro/src/agents/learning/targets";
import { createLearningWorker } from "../../apps/kabiro/src/agents/learning/worker";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { editKnowledgeIn } from "../../apps/kabiro/src/planning/knowledge/edit";
import { fixture } from "../fixtures/change-agent-turns";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { retainedEditProposal, sampleWorkCases } from "../fixtures/learning";
import { fixtureValue } from "../fixtures/value";

const before = "Ask for a hostname before looking at repository sources.";
const after = "Inspect repository sources before asking for a hostname.";
const instructions = `${before}\nNever change approvals or execution permissions.`;
const uid = () => crypto.randomUUID();
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
type Db = ReturnType<typeof createDatabase>;
type Service = ReturnType<typeof createLearningService>;
type Worker = ReturnType<typeof createLearningWorker>;

async function withDb<T>(
  run: (ctx: {
    db: Db;
    makeWorker: (
      review: NonNullable<NonNullable<Parameters<typeof createLearningWorker>[1]>["review"]>,
    ) => Worker;
  }) => Promise<T>,
  modelEnv = false,
) {
  const host = await kabiroProcess(),
    db = host.connect();
  const prev = {
    url: process.env["KABIRO_MODEL_BASE_URL"],
    key: process.env["KABIRO_MODEL_API_KEY"],
  };
  const workers: Worker[] = [];
  if (modelEnv) {
    process.env["KABIRO_MODEL_BASE_URL"] = "https://owned.invalid/v1";
    process.env["KABIRO_MODEL_API_KEY"] = "owned-not-a-real-key";
  }
  try {
    return await run({
      db,
      makeWorker: (review) => {
        const w = createLearningWorker(db, { signingKey: "owned", review });
        workers.push(w);
        return w;
      },
    });
  } finally {
    for (const w of workers) w.close();
    if (prev.url === undefined) delete process.env["KABIRO_MODEL_BASE_URL"];
    else process.env["KABIRO_MODEL_BASE_URL"] = prev.url;
    if (prev.key === undefined) delete process.env["KABIRO_MODEL_API_KEY"];
    else process.env["KABIRO_MODEL_API_KEY"] = prev.key;
    await db.client.end({ timeout: 2 });
    await host.dispose();
  }
}

const undo = (
  svc: Service,
  userId: string,
  app: { applicationId: string; revisionId: string },
  commandId = uid(),
) =>
  svc.rollback(userId, {
    commandId,
    applicationId: app.applicationId,
    expectedRevisionId: app.revisionId,
  });

const applyCmd = (proposalId: string, edit: LearningEdit, extra: Record<string, unknown> = {}) => ({
  commandId: uid(),
  proposalId,
  decision: "apply" as const,
  editDigest: learningEditDigest(edit),
  ...extra,
});

async function latestRev(
  skills: ReturnType<typeof createSkillController>,
  userId: string,
  projectId: string,
  libraryId: string,
) {
  const library = await skills.getLibrary(userId, projectId);
  const entry = must(library.entries.find((e) => e.id === libraryId));
  return { library, revision: must(entry.revisions[0]) };
}

const unknownResult = (cases: LearningCase[], explanation: string): LearningResult => ({
  cases: cases.map((c) => ({
    caseId: c.id,
    fulfillment: "unknown",
    rework: "unknown",
    verification: "unknown",
    explanation,
    evidenceIds: [],
  })),
  findings: [],
  proposals: [],
});

async function skillExample(db: Db) {
  const o = await fixture(undefined, undefined, db);
  await db.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
  const skills = createSkillController(db);
  const libraryId = uid(),
    revisionId = uid();
  const content = {
    key: "owned-research-method",
    name: "Owned research method",
    description: "Use for source-backed investigation.",
    roles: ["planning", "build"] as Array<"planning" | "build">,
    instructions,
    references: [],
  };
  await skills.library.save(
    {
      libraryId,
      revisionId,
      expectedRevision: 0,
      scope: "project",
      projectId: o.projectID,
      content,
    },
    o.userID,
  );
  for (const role of content.roles)
    await skills.chooseLibrary(
      {
        libraryId,
        scope: "project",
        projectId: o.projectID,
        role,
        state: "enable",
        revisionId,
        expectedVersion: 0,
      },
      o.userID,
      o.projectID,
    );
  const edit: LearningEdit = {
    target: { kind: "skill", id: libraryId, revisionId, version: 1, field: "instructions" },
    before,
    after,
  };
  const proposal = await retainedEditProposal(db, {
    projectId: o.projectID,
    userId: o.userID,
    edit,
    text: instructions,
  });
  const svc = createLearningService(db);
  return {
    ...o,
    skills,
    libraryId,
    revisionId,
    content,
    edit,
    proposal,
    svc,
    apply: applyCmd(proposal.id, edit),
  };
}

test("personal guidance adoption changes only its Project activation and stays private", async () => {
  await withDb(async ({ db }) => {
    const first = await fixture(undefined, undefined, db),
      second = await fixture(undefined, undefined, db);
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${second.projectID},${first.userID},'developer',${second.userID})`;
    const skills = createSkillController(db),
      libraryId = uid(),
      revisionId = uid();
    await skills.library.save(
      {
        libraryId,
        revisionId,
        scope: "personal",
        expectedRevision: 0,
        content: {
          key: "owned-private-method",
          name: "Private method",
          description: "Use for source-backed work.",
          roles: ["planning"],
          instructions,
          references: [],
        },
      },
      first.userID,
    );
    for (const projectId of [first.projectID, second.projectID])
      await skills.chooseLibrary(
        {
          libraryId,
          scope: "personal",
          projectId,
          role: "planning",
          state: "enable",
          revisionId,
          expectedVersion: 0,
        },
        first.userID,
        projectId,
      );
    const edit: LearningEdit = {
      target: { kind: "skill", id: libraryId, revisionId, version: 1, field: "instructions" },
      before,
      after,
    };
    const proposal = await retainedEditProposal(db, {
      projectId: first.projectID,
      userId: first.userID,
      edit,
      text: instructions,
      private: true,
    });
    const svc = createLearningService(db);
    expect(
      (await svc.get(first.userID, first.projectID, true)).proposals[0]?.requiresPrivateRelease,
    ).toBe(false);
    const applied = (await svc.decide(first.userID, applyCmd(proposal.id, edit))) as {
      revisionId: string;
    };
    const [item] = await db.client<
      Array<{
        choices: Record<
          string,
          { scope: string; contextId: string; revisionId: string; version: number }
        >;
      }>
    >`SELECT choices FROM kabiro.library_item WHERE kind='skill' AND id=${libraryId}`;
    const choiceList = Object.values(item?.choices ?? {});
    const own = choiceList.find((c) => c.scope === "personal" && c.contextId === first.projectID);
    const other = choiceList.find(
      (c) => c.scope === "personal" && c.contextId === second.projectID,
    );
    expect(own?.revisionId).toBe(applied.revisionId);
    expect(other).toMatchObject({ revisionId, version: 1 });
    expect(
      (await skills.getLibrary(second.userID, second.projectID)).entries.some(
        (e) => e.id === libraryId,
      ),
    ).toBe(false);
  });
}, 60_000);

test("Monitoring refuses a result whose development permission was revoked during its read", async () => {
  await withDb(async ({ db }) => {
    const v = await skillExample(db);
    await retainedEditProposal(db, {
      projectId: v.projectID,
      userId: v.userID,
      edit: v.edit,
      text: instructions,
      developerOnly: true,
      title: "Owned development-only finding",
    });
    let changed = false;
    const client = new Proxy(db.client, {
      get(target, prop, recv) {
        if (prop !== "unsafe") return Reflect.get(target, prop, recv);
        return (...args: Parameters<typeof target.unsafe>) => {
          const result = target.unsafe(...args);
          if (!args[0].includes('"kabiro"."learning_proposal"."application" is not null'))
            return result;
          const values = result.values.bind(result);
          result.values = () =>
            (async () => {
              const rows = await values();
              if (!changed) {
                changed = true;
                await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${v.projectID} AND user_id=${v.userID}`;
              }
              return rows;
            })() as ReturnType<typeof result.values>;
          return result;
        };
      },
    });
    await expect(
      createLearningService({ ...db, client }).get(v.userID, v.projectID),
    ).rejects.toThrow("permissions changed");
    expect(JSON.stringify(await v.svc.get(v.userID, v.projectID))).not.toContain(
      "Owned development-only finding",
    );
  });
}, 60_000);

test("a private owner can release an exact edit request without publishing its case packet or granting implementation", async () => {
  await withDb(async ({ db }) => {
    const v = await skillExample(db);
    const proposal = await retainedEditProposal(db, {
      projectId: v.projectID,
      userId: v.userID,
      edit: v.edit,
      text: instructions,
      private: true,
    });
    await db.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${v.projectID} AND user_id=${v.userID}`;
    const req = {
      commandId: uid(),
      proposalId: proposal.id,
      decision: "create-ticket",
      releasePrivate: true,
    };
    await expect(v.svc.decide(v.userID, req)).rejects.toThrow("exact proposed edit");
    const cmd = { ...req, editDigest: learningEditDigest(v.edit) };
    const result = (await v.svc.decide(v.userID, cmd)) as { ticketId: string };
    await expect(v.svc.decide(v.userID, cmd)).rejects.toThrow("already has a decision");
    const [ticket] = await db.client<
      { description: string }[]
    >`SELECT description FROM kabiro.ticket WHERE id=${result.ticketId}`;
    expect(ticket?.description).toContain(before);
    expect(ticket?.description).toContain(after);
    expect(ticket?.description).toContain(v.revisionId);
    expect(ticket?.description).not.toContain("AI work-review proposal");
    expect(ticket?.description).not.toContain(proposal.source.id);
    expect(ticket?.description).not.toContain("Owned fixture observed");
    expect(
      await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${result.ticketId} AND approved_requirement_revision_id IS NOT NULL`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT id FROM kabiro.learning_proposal WHERE id=${proposal.id} AND application IS NOT NULL`,
    ).toHaveLength(0);
  });
}, 60_000);

test("private setup lessons do not flow into a later non-manager research review", async () => {
  await withDb(async ({ db, makeWorker }) => {
    const v = await skillExample(db);
    await retainedEditProposal(db, {
      projectId: v.projectID,
      userId: v.userID,
      edit: v.edit,
      text: instructions,
      private: true,
      activity: "setup",
      title: "PRIVATE-SETUP-NOTE-CONTENT",
    });
    await db.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${v.projectID} AND user_id=${v.userID}`;
    const src = {
      ...must(sampleWorkCases(v.projectID)[0]),
      id: "owned:later-private-research",
      projectId: v.projectID,
      ownerId: v.userID,
      settledAt: new Date(Date.now() - 25 * 60 * 60_000).toISOString(),
    };
    await db.client`INSERT INTO kabiro.learning_case(id,project_id,owner_id,reviewer_id,developer_only,activity,outcome,settled_at,snapshot,selected)
      VALUES(${src.id},${v.projectID},${v.userID},${v.userID},false,'research','completed',${src.settledAt},${JSON.stringify(src)}::jsonb,true)`;
    const packets: string[] = [];
    const worker = makeWorker(async (input) => {
      packets.push(JSON.stringify(input.cases));
      return unknownResult(input.cases, "Owned observation.");
    });
    await worker.sweep();
    expect(packets).toHaveLength(1);
    expect(packets[0]).not.toContain("PRIVATE-SETUP-NOTE-CONTENT");
  }, true);
}, 60_000);

test("concurrent Learning policy saves retain one version and exact immutable command input", async () => {
  await withDb(async ({ db }) => {
    const o = await fixture(undefined, undefined, db);
    await db.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
    const svc = createLearningService(db);
    const cmds = [false, true].map((enabled) => ({
      commandId: uid(),
      projectId: o.projectID,
      scope: "project",
      expectedVersion: 0,
      enabled,
    }));
    const results = await Promise.allSettled(cmds.map((c) => svc.set(o.userID, c)));
    const winner = must(cmds[results.findIndex((r) => r.status === "fulfilled")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const [policy] = await db.client<{ enabled: boolean; version: number }[]>`
      SELECT (learning_policy->'project'->>'enabled')::boolean AS enabled,(learning_policy->'project'->>'version')::int AS version
      FROM kabiro.project WHERE id=${o.projectID}`;
    expect(policy).toEqual({
      enabled: winner.enabled,
      version: 1,
    });
    expect(
      await db.client`SELECT id FROM kabiro.usage_operation WHERE purpose='learning'`,
    ).toHaveLength(0);
  });
}, 60_000);

test("contended Drizzle decisions replay one exact command without duplicating the applied revision", async () => {
  await withDb(async ({ db }) => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let locker: Promise<unknown> | undefined;
    let decisions: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      const v = await skillExample(db);
      locker = db.client.begin(async (sql) => {
        await sql`SELECT id FROM kabiro.learning_proposal WHERE id=${v.proposal.id} FOR UPDATE`;
        entered.resolve();
        await release.promise;
      });
      void locker.catch(entered.reject);
      await entered.promise;
      decisions = Promise.allSettled([
        v.svc.decide(v.userID, v.apply),
        v.svc.decide(v.userID, v.apply),
      ]);
      await eventually(
        async () =>
          (
            await db.client<
              { count: number }[]
            >`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE ${'%for update of "proposal"%'}`
          )[0]?.count ?? 0,
        (n) => n === 2,
        "Both Learning decisions did not contend on the proposal row",
        3_000,
      );
      release.resolve();
      await locker;
      const results = await decisions;
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect(
        await db.client`SELECT id FROM kabiro.learning_proposal WHERE id=${v.proposal.id} AND application IS NOT NULL`,
      ).toHaveLength(1);
      expect(
        (
          await db.client<
            { count: number }[]
          >`SELECT jsonb_array_length(revisions)::int AS count FROM kabiro.library_item WHERE kind='skill' AND id=${v.libraryId}`
        )[0]?.count,
      ).toBe(2);
      expect(
        (
          await db.client<
            { content: unknown }[]
          >`SELECT content FROM kabiro.learning_proposal WHERE id=${v.proposal.id}`
        )[0]?.content,
      ).toEqual(v.proposal.content);
    } finally {
      release.resolve();
      await locker;
      await decisions;
    }
  });
}, 60_000);

test("a confirmed Skill edit atomically publishes, adopts for new work, and rolls back without rewriting admitted intent", async () => {
  await withDb(async ({ db }) => {
    const v = await skillExample(db);
    const turn = uid(),
      cmd = uid();
    const auth = {
      mode: "build",
      requirementRevisionId: v.revisionID,
      modelId: "owned",
      skillRevisionIds: [v.revisionId],
    };
    await db.client`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,created_by,input,authority,state,meta)
      VALUES(${turn},${cmd},${v.projectID},${v.ticketID},${v.changeID},${v.userID},
        ${JSON.stringify({ kind: "change-start", commandId: cmd, projectId: v.projectID, ticketId: v.ticketID, changeId: v.changeID, createdBy: v.userID, conversationId: null })}::jsonb,
        ${JSON.stringify(auth)}::jsonb,'completed',${JSON.stringify({ inputDigest: "a".repeat(64) })}::jsonb)`;
    await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${v.projectID} AND user_id=${v.userID}`;
    const applied = (await v.svc.decide(v.userID, v.apply)) as {
      applicationId: string;
      revisionId: string;
    };
    await expect(v.svc.decide(v.userID, v.apply)).rejects.toThrow("already has a decision");
    const { library, revision: cur } = await latestRev(
      v.skills,
      v.userID,
      v.projectID,
      v.libraryId,
    );
    expect(cur.id).toBe(applied.revisionId);
    expect(cur.content.instructions).toBe(instructions.replace(before, after));
    expect(cur.content.roles).toEqual(v.content.roles);
    expect(
      library.choices
        .filter((c) => c.libraryId === v.libraryId)
        .every((c) => c.revisionId === applied.revisionId),
    ).toBe(true);
    expect(
      (
        await db.client<
          { authority: unknown }[]
        >`SELECT authority FROM kabiro.agent_turn WHERE id=${turn}`
      )[0]?.authority,
    ).toEqual(auth);

    const undoId = uid();
    const reverted = (await undo(v.svc, v.userID, applied, undoId)) as {
      revisionId: string;
      version: number;
    };
    await expect(undo(v.svc, v.userID, applied, undoId)).rejects.toThrow(
      "not the current applied improvement",
    );
    expect(reverted.version).toBe(3);
    const restored = await latestRev(v.skills, v.userID, v.projectID, v.libraryId);
    expect(restored.revision.content.instructions).toBe(instructions);
    expect(
      restored.library.choices
        .filter((c) => c.libraryId === v.libraryId)
        .every((c) => c.revisionId === reverted.revisionId),
    ).toBe(true);
    expect(
      (
        await db.client`SELECT application->>'state' AS state FROM kabiro.learning_proposal WHERE application->>'id'=${applied.applicationId}`
      )[0]?.["state"],
    ).toBe("reverted");
    const repeatEdit = {
      ...v.edit,
      target: { ...v.edit.target, revisionId: reverted.revisionId, version: 3 },
    };
    const repeat = await retainedEditProposal(db, {
      projectId: v.projectID,
      userId: v.userID,
      edit: repeatEdit,
      text: instructions,
    });
    await expect(v.svc.decide(v.userID, applyCmd(repeat.id, repeatEdit))).rejects.toThrow(
      "already rolled back",
    );
  });
}, 60_000);

test("Skill application and rollback preserve newer human revisions, explicit choices and inherited authority", async () => {
  await withDb(async ({ db }) => {
    const v = await skillExample(db);
    await expect(
      v.svc.decide(v.userID, { ...v.apply, editDigest: "b".repeat(64) }),
    ).rejects.toThrow("exact proposed edit");
    const applied = (await v.svc.decide(v.userID, v.apply)) as {
      applicationId: string;
      revisionId: string;
    };
    await v.skills.chooseLibrary(
      {
        libraryId: v.libraryId,
        scope: "project",
        projectId: v.projectID,
        role: "planning",
        state: "disable",
        revisionId: applied.revisionId,
        expectedVersion: 2,
      },
      v.userID,
      v.projectID,
    );
    await expect(undo(v.svc, v.userID, applied)).rejects.toThrow("choices changed");
    const human = uid();
    await v.skills.library.save(
      {
        libraryId: v.libraryId,
        revisionId: human,
        expectedRevision: 2,
        scope: "project",
        projectId: v.projectID,
        content: { ...v.content, instructions: "A newer human method." },
      },
      v.userID,
    );
    await expect(undo(v.svc, v.userID, applied)).rejects.toThrow("newer or unavailable revision");
    await db.client`UPDATE kabiro.project_membership SET manage_project=false WHERE project_id=${v.projectID} AND user_id=${v.userID}`;
    await expect(undo(v.svc, v.userID, applied)).rejects.toThrow("Project Manager");
    expect((await latestRev(v.skills, v.userID, v.projectID, v.libraryId)).revision.id).toBe(human);
  });
}, 60_000);

test("private Knowledge edits require release of the exact edit, preserve human notes, and retain immutable history", async () => {
  await withDb(async ({ db }) => {
    const o = await fixture(undefined, undefined, db);
    const page = uid(),
      base = uid(),
      body = `${before}\n\nHuman note: preserve this paragraph.`;
    const initialRevisions = JSON.stringify([
      {
        id: base,
        ordinal: 1,
        kind: "human",
        title: "  Owned guide  ",
        body,
        sourceCommitSha: "a".repeat(40),
        citations: [],
        generationId: null,
        createdBy: o.userID,
        createdAt: new Date().toISOString(),
      },
    ]);
    await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_revision_id,current_body,generated_body,source_commit_sha,revisions,created_by)
      VALUES(${page},${o.projectID},'owned-guide','  Owned guide  ',${base},${body},${before},${"a".repeat(40)},${initialRevisions}::jsonb,${o.userID})`;
    const edit: LearningEdit = {
      target: { kind: "knowledge", id: page, revisionId: base, version: 1, field: "body" },
      before,
      after,
    };
    const proposal = await retainedEditProposal(db, {
      projectId: o.projectID,
      userId: o.userID,
      edit,
      text: body,
      private: true,
    });
    const svc = createLearningService(db);
    const cmd = applyCmd(proposal.id, edit);
    await expect(svc.decide(o.userID, cmd)).rejects.toThrow("release this exact private edit");
    const applied = (await svc.decide(o.userID, { ...cmd, releasePrivate: true })) as {
      applicationId: string;
      revisionId: string;
    };
    expect(
      (
        await db.client`SELECT title,current_body,generated_body,version FROM kabiro.knowledge_page WHERE id=${page}`
      )[0],
    ).toMatchObject({
      title: "  Owned guide  ",
      current_body: body.replace(before, after),
      generated_body: before,
    });
    expect(
      (
        await db.client`SELECT jsonb_array_length(revisions)::int AS count FROM kabiro.knowledge_page WHERE id=${page}`
      )[0]?.["count"],
    ).toBe(2);
    const rollback = (await undo(svc, o.userID, applied)) as { revisionId: string };
    expect(rollback.revisionId).not.toBe(base);
    expect(
      (
        await db.client`SELECT current_body,generated_body,version FROM kabiro.knowledge_page WHERE id=${page}`
      )[0],
    ).toMatchObject({ current_body: body, version: "3" });

    const secondEdit = {
      ...edit,
      target: { ...edit.target, revisionId: rollback.revisionId, version: 3 },
      after: "Check sources before asking a human.",
    };
    const second = await retainedEditProposal(db, {
      projectId: o.projectID,
      userId: o.userID,
      edit: secondEdit,
      text: body,
      private: true,
    });
    const appliedAgain = (await svc.decide(
      o.userID,
      applyCmd(second.id, secondEdit, { releasePrivate: true }),
    )) as { applicationId: string; revisionId: string };
    await db.client.begin((sql) =>
      editKnowledgeIn(
        sql,
        page,
        { expectedVersion: 4, title: "Owned guide", body: "A newer human document." },
        o.userID,
      ),
    );
    await expect(undo(svc, o.userID, appliedAgain)).rejects.toThrow("changed");
  });
}, 60_000);

test("Input edits preserve the delegation, sources, key and enabled state even while work is queued", async () => {
  await withDb(async ({ db }) => {
    const o = await fixture(undefined, undefined, db);
    await db.client`UPDATE kabiro.project_membership SET role='product-contributor',manage_project=true WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
    const hook = uid(),
      policy = uid(),
      incident = uid();
    await db.client`INSERT INTO kabiro.monitoring_hook(id,project_id,name,version,enabled,secret_digest,policy_id,delegated_by,instructions,source_assignments)
      VALUES(${hook},${o.projectID},'Owned task',1,true,${"a".repeat(64)},${policy},${o.userID},${instructions},'[]'::jsonb)`;
    await db.client`INSERT INTO kabiro.monitoring_incident(id,hook_id,project_id,policy_id,hook_version,fingerprint,title,state,meta)
      VALUES(${incident},${hook},${o.projectID},${policy},1,${"b".repeat(64)},'Owned event','queued',${JSON.stringify({ payloadDigest: "c".repeat(64), context: "Owned event" })}::jsonb)`;
    const edit: LearningEdit = {
      target: { kind: "input", id: hook, revisionId: policy, version: 1, field: "instructions" },
      before,
      after,
    };
    const proposal = await retainedEditProposal(db, {
      projectId: o.projectID,
      userId: o.userID,
      edit,
      text: instructions,
    });
    const svc = createLearningService(db);
    const cmd = applyCmd(proposal.id, edit);
    const applied = (await svc.decide(o.userID, cmd)) as {
      applicationId: string;
      revisionId: string;
    };
    expect(
      (
        await db.client`SELECT delegated_by,source_assignments,enabled,secret_digest,version,policy_id,instructions FROM kabiro.monitoring_hook WHERE id=${hook}`
      )[0],
    ).toMatchObject({
      delegated_by: o.userID,
      source_assignments: [],
      enabled: true,
      secret_digest: "a".repeat(64),
      version: "2",
      policy_id: applied.revisionId,
      instructions: instructions.replace(before, after),
    });
    await undo(svc, o.userID, applied);
    expect(
      (
        await db.client`SELECT instructions,enabled,version FROM kabiro.monitoring_hook WHERE id=${hook}`
      )[0],
    ).toMatchObject({ instructions, enabled: true, version: "3" });
    expect(
      await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id<>${o.ticketID} AND approved_requirement_revision_id IS NOT NULL`,
    ).toHaveLength(0);
  });
}, 60_000);
