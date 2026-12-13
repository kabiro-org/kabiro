import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { drizzleTransaction } from "#db/client";
import { change as changeModel } from "#db/schema";
import { createPlanningTicketIn, insertInitialTicketIn } from "#db/ticket-authoring";
import { changeIdentity } from "#domain/change";
import { canonicalRequirementContent } from "#domain/requirement";
import type { createForgejoClient } from "#forge/forge";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { requireDeliveredPrerequisites } from "../../apps/kabiro/src/coding/change/api";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { createTicketTrashController } from "../../apps/kabiro/src/coding/change/trash";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/service";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { envForgejoClient } from "../fixtures/forge";
import {
  type SqlExecutor,
  seedMember,
  seedProjectGraph,
  seedUser,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeJobsFixture } from "../fixtures/native-jobs";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const admin = "01994a7d-0000-7000-8000-000000000001";
type Db = ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;

function withTicketDb<T>(
  run: (ctx: {
    db: Db;
    owned: Awaited<ReturnType<typeof fixture>>;
    documents: ReturnType<typeof createTicketDocumentController>;
    trackTrash: (
      c: ReturnType<typeof createTicketTrashController>,
    ) => ReturnType<typeof createTicketTrashController>;
    onCleanup: (fn: () => Promise<void> | void) => void;
  }) => Promise<T>,
) {
  return withOwnedResource(kabiroProcess, async (host) => {
    const db = host.connect();
    let scope: Awaited<ReturnType<typeof fixture>> | undefined;
    const controllers: ReturnType<typeof createTicketTrashController>[] = [];
    const cleanups: Array<() => Promise<void> | void> = [];
    try {
      scope = await fixture(undefined, undefined, db);
      return await run({
        db,
        owned: scope,
        documents: createTicketDocumentController(db),
        trackTrash: (c) => {
          controllers.push(c);
          return c;
        },
        onCleanup: (fn) => cleanups.push(fn),
      });
    } finally {
      for (const fn of cleanups.reverse()) await fn();
      for (const c of controllers) c.close();
      try {
        await db.client.end();
      } finally {
        scope?.restoreEnvironment();
      }
    }
  });
}

function changeController(
  db: Parameters<typeof createChangeController>[0],
  apiURL = "http://127.0.0.1:9/api/v1/",
) {
  const cfg = {
    KABIRO_FORGEJO_API_URL: apiURL,
    KABIRO_FORGEJO_TOKEN: "owned-unused-dependency-token",
    KABIRO_FORGEJO_OWNER: "owned-process-fixture",
  };
  const prev = Object.fromEntries(Object.keys(cfg).map((k) => [k, process.env[k]]));
  try {
    Object.assign(process.env, cfg);
    return createChangeController(
      db,
      { stop: async () => null },
      undefined,
      undefined,
      apiURL === "http://127.0.0.1:9/api/v1/"
        ? ({
            getDefaultBranch: async () => ({ name: "main", headSha: "a".repeat(40) }),
            ensureBranch: async () => {
              throw new Error("Undelivered dependency proof cannot create a branch");
            },
          } as unknown as ReturnType<typeof createForgejoClient>)
        : envForgejoClient(),
    );
  } finally {
    for (const [k, v] of Object.entries(prev))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

const seedRequirement = (
  sql: SqlExecutor,
  ticketId: string,
  userId: string,
  content: string,
  ordinal = 1,
  revisionId = uid(),
) =>
  sql`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,created_by)
    VALUES(${revisionId},${ticketId},'requirement',${ordinal},${content},${sha256(content)},${userId})`.then(
    () => revisionId,
  );

async function holdTxLock(db: Db, lockWork: (sql: SqlExecutor) => Promise<void>) {
  const [held, release] = [Promise.withResolvers<number>(), Promise.withResolvers<void>()];
  const writer = db.client.begin(async (sql) => {
    await lockWork(sql);
    held.resolve((await sql<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0]?.pid ?? 0);
    await release.promise;
  });
  const pid = await held.promise;
  return {
    waitBlocked: (label: string) =>
      eventually(
        () => db.client`SELECT pid FROM pg_stat_activity WHERE ${pid} = ANY(pg_blocking_pids(pid))`,
        (rows) => rows.length > 0,
        label,
      ),
    release: async () => {
      release.resolve();
      await writer;
    },
    abort: () => {
      release.resolve();
      return writer.catch(() => {});
    },
  };
}

const docInput = (
  title: string,
  description: string,
  acceptanceCriteria: string[],
  o: Partial<
    Omit<Parameters<ReturnType<typeof createTicketDocumentController>["save"]>[2], "requirement">
  > & {
    requirement?: { summary: string; acceptanceCriteria: string[]; nonGoals: string[] };
  } = {},
) => {
  const { requirement, ...rest } = o;
  return {
    commandId: uid(),
    expectedVersion: 1,
    expectedDocumentId: null as string | null,
    requirementRevisionId: null as string | null,
    title,
    description,
    requirement: requirement ?? {
      summary: description,
      acceptanceCriteria,
      nonGoals: [] as string[],
    },
    ...rest,
  };
};

const insertDep = (sql: SqlExecutor, pid: string, tid: string, prereq: string, by: string) =>
  sql`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${tid},${prereq},${by})`;

async function createDependencyFixture() {
  const proc = await kabiroProcess();
  const db = proc.connect();
  try {
    const [pid, otherPid] = [uid(), uid()];
    const u = await seedUser(db.client, { name: "Owned Dependency Developer" });
    for (const id of [pid, otherPid])
      await seedProjectGraph(db.client, {
        existingUserId: admin,
        projectId: id,
        projectSlug: `dependency-${id}`,
        projectName: "Owned Dependency Project",
        repositoryUrl: "http://127.0.0.1:9/owned-process-fixture/dependencies.git",
        membership: false,
      });
    await seedMember(db.client, pid, u, { updatedBy: admin });
    const planning = createPlanningService(db);
    return {
      db,
      planning,
      ctx: { userId: u },
      pid,
      otherPid,
      async ticket(title: string, project = pid) {
        const id = uid();
        await db.client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${id},${project},${title},${u})`;
        return id;
      },
      edge: (
        kind: "add" | "remove",
        ticketId: string,
        prerequisiteId: string,
        expectedVersion = 1,
      ) =>
        kind === "add"
          ? planning.addTicketDependency(u, {
              projectId: pid,
              ticketId,
              prerequisiteId,
              expectedVersion,
            })
          : planning.removeTicketDependency(u, {
              projectId: pid,
              ticketId,
              prerequisiteId,
              expectedVersion,
            }),
      edges: async () => (await planning.getProjectBoard(u, pid)).dependencies,
      async approved(ticketId: string) {
        const content = JSON.stringify({
          summary: "Exact dependent intent",
          acceptanceCriteria: ["Deliver it"],
          nonGoals: [],
        });
        const revisionId = await seedRequirement(db.client, ticketId, u, content);
        await db.client`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionId},requirement_approved_by=${u},requirement_approved_at=now() WHERE id=${ticketId}`;
        return {
          ticketId,
          revisionId,
          commission: { commandID: uid(), revisionID: revisionId, admitBuild: async () => {} },
          ...changeIdentity(ticketId, revisionId),
        };
      },
      async change(a: {
        ticketId: string;
        revisionId: string;
        changeID: string;
        branchName: string;
      }) {
        await db.client`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
          VALUES(${a.changeID},${pid},${a.ticketId},${a.revisionId},${a.branchName},${"a".repeat(40)},'active',${u})`;
        return a.changeID;
      },
      async green(cid: string) {
        const id = uid();
        await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,state,completed_at,created_by) VALUES(${id},${cid},${"d".repeat(40)},1,1,'succeeded',now(),${u})`;
        return id;
      },
      async delivered(tid: string, cid: string, vid: string) {
        const appId = uid(),
          now = new Date().toISOString();
        await db.client.begin(async (sql) => {
          await sql`UPDATE kabiro.change
            SET state='delivered',
              delivery_approvals = delivery_approvals || ${JSON.stringify([{ id: appId, verificationId: vid, commitSha: "d".repeat(40), approvedBy: u, approvedAt: now, candidateReviewId: null }])}::jsonb,
              meta = meta || jsonb_build_object('merge', jsonb_build_object(
                'id', ${uid()}::text, 'state', 'succeeded', 'approvalId', ${appId}::text,
                'commitSha', ${"d".repeat(40)}::text, 'baseSha', ${"a".repeat(40)}::text, 'pullRequestNumber', 1,
                'mergeSha', ${"d".repeat(40)}::text, 'error', NULL::text, 'createdBy', ${u}::text,
                'createdAt', now()::text, 'updatedAt', now()::text, 'completedAt', now()::text
              )),
              staging_promotions = staging_promotions || ${JSON.stringify([
                {
                  id: uid(),
                  ordinal: 1,
                  commitSha: "d".repeat(40),
                  previousRuntimeAttemptId: null,
                  replacementRuntimeAttemptId: null,
                  supersedesId: null,
                  retryCommandId: null,
                  state: "succeeded",
                  lastError: null,
                  activeKey: null,
                  idempotencyKey: `delivery.promotion:${cid}:1`,
                  createdBy: u,
                  requestedAt: now,
                  updatedAt: now,
                  completedAt: now,
                },
              ])}::jsonb
            WHERE id=${cid}`;
          await sql`UPDATE kabiro.ticket SET state='done' WHERE id=${tid}`;
        });
      },
      dispose: async () => {
        await db.client.end();
        await proc.dispose();
      },
    };
  } catch (cause) {
    await db.client.end();
    await proc.dispose();
    throw cause;
  }
}

const withDeps = <T>(run: (o: Awaited<ReturnType<typeof createDependencyFixture>>) => Promise<T>) =>
  withOwnedResource(createDependencyFixture, run);

describe("ticket document", () => {
  test(
    "initial Ticket authoring uses the caller transaction and keeps planning replay checks",
    () =>
      withTicketDb(async ({ db, owned }) => {
        const input = {
          id: uid(),
          projectId: owned.projectID,
          title: "Initial authoring",
          description: "Save requirements without starting work.",
          state: "ready" as const,
        };
        const authoring = {
          requirement: {
            id: uid(),
            canonicalContent: canonicalRequirementContent({
              summary: input.description,
              acceptanceCriteria: ["The text is retained."],
              nonGoals: [],
            }),
          },
          document: { id: uid(), inputDigest: "a".repeat(64), authorKind: "ai" as const },
        };
        await expect(
          db.client.begin(async (sql) => {
            await insertInitialTicketIn(drizzleTransaction(sql), {
              ...input,
              createdBy: owned.userID,
              authoring,
            });
            throw new Error("Caller rejected publication");
          }),
        ).rejects.toThrow("Caller rejected publication");
        for (const rows of [
          await db.client`SELECT id FROM kabiro.ticket WHERE id=${input.id}`,
          await db.client`SELECT id FROM kabiro.ticket_revision WHERE id=${authoring.requirement.id} AND kind='requirement'`,
          await db.client`SELECT id FROM kabiro.ticket_revision WHERE id=${authoring.document.id} AND kind='document'`,
        ])
          expect(rows).toHaveLength(0);

        const create = (value = input, userID = owned.userID) =>
          db.client.begin((sql) => createPlanningTicketIn(drizzleTransaction(sql), userID, value));
        const [first, second] = await Promise.all([create(), create()]);
        expect(first).toEqual(second);
        expect(first).toEqual({
          id: input.id,
          projectId: owned.projectID,
          title: input.title,
          state: "ready",
        });
        await expect(create({ ...input, title: "Conflicting intent" })).rejects.toThrow(
          "different content",
        );
        await expect(create(input, uid())).rejects.toThrow("Project not found");
        await expect(
          db.client.begin((sql) =>
            insertInitialTicketIn(drizzleTransaction(sql), {
              ...input,
              createdBy: owned.userID,
              authoring,
            }),
          ),
        ).rejects.toMatchObject({ cause: { code: "23505" } });
        expect(
          await db.client`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${input.id} AND kind='requirement'`,
        ).toHaveLength(0);
        expect(
          await db.client`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${input.id} AND kind='document'`,
        ).toHaveLength(0);
        expect(
          await db.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${input.id}`,
        ).toHaveLength(0);
      }),
    60_000,
  );

  test(
    "complete manual requirements move an Idea without approval or inference",
    () =>
      withTicketDb(async ({ db, owned, documents }) => {
        const ticketID = uid();
        await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
        VALUES(${ticketID},${owned.projectID},'Inline requirements','Existing product intent.','inbox',${owned.userID})`;
        const input = docInput("Inline requirements", "Existing product intent.", []);
        const partial = await documents.save(ticketID, owned.userID, input);
        const readState = async () =>
          (
            await db.client<
              { state: string }[]
            >`SELECT state FROM kabiro.ticket WHERE id=${ticketID}`
          )[0]?.state;
        expect(await readState()).toBe("inbox");
        const complete = await documents.save(ticketID, owned.userID, {
          ...input,
          commandId: uid(),
          expectedVersion: partial.ticketVersion,
          expectedDocumentId: partial.id,
          requirementRevisionId: partial.requirementRevisionId,
          requirement: {
            ...input.requirement,
            acceptanceCriteria: ["The user can edit requirements in place."],
          },
        });
        expect(complete.requirementRevisionId).toEqual(expect.any(String));
        expect(complete.requirementRevisionId).not.toBe(complete.id);
        expect(await readState()).toBe("ready");
        expect(
          await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id IS NOT NULL`,
        ).toHaveLength(0);
        expect(
          await db.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
        ).toHaveLength(0);
        expect(
          await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${ticketID}`,
        ).toHaveLength(0);
      }),
    60_000,
  );

  test(
    "partial manual drafts acknowledge the next write base without making incomplete requirements implementable",
    () =>
      withTicketDb(async ({ db, owned, documents }) => {
        const ticketID = uid();
        await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
        VALUES(${ticketID},${owned.projectID},'Manual draft','A manual specification.','ready',${owned.userID})`;
        const firstInput = docInput("Manual draft", "A manual specification.", [
          "The checklist counts checked items.",
        ]);
        const first = await documents.save(ticketID, owned.userID, firstInput);
        const partialInput = {
          ...firstInput,
          commandId: uid(),
          expectedVersion: first.ticketVersion,
          expectedDocumentId: first.id,
          requirementRevisionId: first.requirementRevisionId,
          requirement: { ...firstInput.requirement, acceptanceCriteria: [] },
        };
        const partial = await documents.save(ticketID, owned.userID, partialInput);
        expect(partial).toEqual({
          id: partialInput.commandId,
          ticketVersion: 3,
          requirementRevisionId: first.requirementRevisionId,
        });
        const [doc] = await db.client<{ revisionID: string | null }[]>`
        SELECT requirement_revision_id AS "revisionID" FROM kabiro.ticket_revision WHERE id=${partial.id} AND kind='document'`;
        expect(doc?.revisionID).toBeNull();
        const final = await documents.save(ticketID, owned.userID, {
          ...firstInput,
          commandId: uid(),
          expectedVersion: partial.ticketVersion,
          expectedDocumentId: partial.id,
          requirementRevisionId: partial.requirementRevisionId,
          requirement: {
            ...firstInput.requirement,
            acceptanceCriteria: ["The checklist counts checked items and Reset clears it."],
          },
        });
        expect(final.ticketVersion).toBe(4);
        expect(final.requirementRevisionId).toEqual(expect.any(String));
        expect(final.requirementRevisionId).not.toBe(final.id);
        expect(await documents.save(ticketID, owned.userID, partialInput)).toEqual(partial);
        expect(
          await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id IS NOT NULL`,
        ).toHaveLength(0);
      }),
    60_000,
  );

  test(
    "post-start human edits are immutable documents, never new Build scope or inference",
    () =>
      withTicketDb(async ({ db, owned, documents }) => {
        const input = docInput(
          "Reworded ticket",
          "Readable human context",
          ["A clearer description"],
          {
            requirementRevisionId: owned.revisionID,
            requirement: {
              summary: "A human edit after implementation",
              acceptanceCriteria: ["A clearer description"],
              nonGoals: ["Do not automatically build"],
            },
          },
        );
        const saved = await documents.save(owned.ticketID, owned.userID, input);
        expect(saved).toEqual({
          id: input.commandId,
          ticketVersion: 2,
          requirementRevisionId: owned.revisionID,
        });
        expect(await documents.save(owned.ticketID, owned.userID, input)).toEqual(saved);
        const [counts] = await db.client<
          Array<{
            documents: number;
            requirements: number;
            turns: number;
            revisionID: string;
            title: string;
          }>
        >`
        SELECT (SELECT count(*)::integer FROM kabiro.ticket_revision WHERE ticket_id = ${owned.ticketID} AND kind = 'document') AS documents,
          (SELECT count(*)::integer FROM kabiro.ticket_revision WHERE ticket_id = ${owned.ticketID} AND kind = 'requirement') AS requirements,
          (SELECT count(*)::integer FROM kabiro.agent_turn WHERE ticket_id = ${owned.ticketID}) AS turns,
          ticket.approved_requirement_revision_id AS "revisionID", ticket.title
        FROM kabiro.ticket ticket WHERE ticket.id = ${owned.ticketID} AND ticket.approved_requirement_revision_id IS NOT NULL`;
        expect(counts).toEqual({
          documents: 1,
          requirements: 1,
          turns: 0,
          revisionID: owned.revisionID,
          title: input.title,
        });
        await expect(
          documents.save(owned.ticketID, owned.userID, { ...input, commandId: uid() }),
        ).rejects.toThrow("changed elsewhere");
        await expect(
          documents.save(owned.ticketID, owned.userID, { ...input, title: "Command collision" }),
        ).rejects.toThrow("another document");
        const strangerID = await seedUser(db.client, { name: "Not a member" });
        await expect(documents.save(owned.ticketID, strangerID, input)).rejects.toThrow(
          "Project not found",
        );
        await db.client`UPDATE kabiro.ticket SET state = 'done' WHERE id = ${owned.ticketID}`;
        await documents.save(owned.ticketID, owned.userID, {
          ...input,
          commandId: uid(),
          expectedVersion: 2,
          expectedDocumentId: input.commandId,
          title: "Delivered wording",
        });
        expect(await documents.save(owned.ticketID, owned.userID, input)).toEqual(saved);
        const admission = createChangeAdmission(db, buildModelID);
        const turn = await admission.admit(owned.changeID, owned.userID, {
          kind: "change-prompt",
          commandId: uid(),
          text: "Correct only within the original scope",
        });
        const [recorded] = await db.client<
          Array<{ revisionID: string }>
        >`SELECT authority->>'requirementRevisionId' AS "revisionID" FROM kabiro.agent_turn WHERE id = ${turn.turn.id}`;
        expect(recorded?.revisionID).toBe(owned.revisionID);
        const canonical = canonicalRequirementContent({
          summary: "Unapproved scope",
          acceptanceCriteria: ["Additional work"],
          nonGoals: [],
        });
        await seedRequirement(db.client, owned.ticketID, owned.userID, canonical, 2);
        await expect(
          admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text: "Old scope",
          }),
        ).rejects.toThrow("latest approved");
      }),
    60_000,
  );

  test.each([false, true])(
    "delivered follow-up is linked, retry-safe and unapproved with document=%s",
    (withDocument) =>
      withTicketDb(async ({ db, owned, documents }) => {
        const revised = {
          summary: "Saved follow-up intent",
          acceptanceCriteria: ["Retain the revised document, not the delivered scope."],
          nonGoals: ["Do not restart the delivered Build."],
        };
        const document = withDocument
          ? await documents.save(
              owned.ticketID,
              owned.userID,
              docInput(
                "Revised wording",
                "Saved document for subsequent work.",
                revised.acceptanceCriteria,
                { requirementRevisionId: owned.revisionID, requirement: revised },
              ),
            )
          : null;
        const input = {
          commandId: uid(),
          expectedDocumentId: document?.id ?? null,
          requirementRevisionId: owned.revisionID,
        };
        await expect(documents.followUp(owned.ticketID, owned.userID, input)).rejects.toThrow(
          "delivered",
        );
        await db.client`UPDATE kabiro.change SET state = 'delivered' WHERE id = ${owned.changeID}`;
        const first = await documents.followUp(owned.ticketID, owned.userID, input);
        expect(await documents.followUp(owned.ticketID, owned.userID, input)).toEqual(first);
        const [result] = await db.client`
          SELECT ticket.source_ticket_id AS "sourceID", ticket.project_id AS "projectID",
            (ticket.follow_up_source->>'documentId')::uuid AS "sourceDocumentID",
            (ticket.follow_up_source->>'revisionId')::uuid AS "sourceRevisionID",
            ticket.title,ticket.description,revision.canonical_content AS canonical,revision.content_digest AS digest,
            revision.ordinal,revision.created_by AS "createdBy",
            (CASE WHEN ticket.approved_requirement_revision_id IS NOT NULL THEN 1 ELSE 0 END) AS approved,
            (SELECT count(*)::integer FROM kabiro.change WHERE ticket_id = ticket.id) AS changes,
            (SELECT count(*)::integer FROM kabiro.ticket_revision WHERE ticket_id = ticket.id AND kind = 'requirement') AS revisions,
            (SELECT count(*)::integer FROM kabiro.ticket_revision WHERE ticket_id = ticket.id AND kind = 'document') AS documents
          FROM kabiro.ticket ticket
          JOIN kabiro.ticket_revision revision ON revision.ticket_id=ticket.id AND revision.kind='requirement' WHERE ticket.id = ${first.ticketId}`;
        const [original] = await db.client<
          { canonical: string }[]
        >`SELECT canonical_content AS canonical FROM kabiro.ticket_revision WHERE id=${owned.revisionID} AND kind='requirement'`;
        if (!original) throw new Error("Owned original Requirements are missing");
        const canonical = withDocument ? canonicalRequirementContent(revised) : original.canonical;
        expect(result).toEqual({
          sourceID: owned.ticketID,
          projectID: owned.projectID,
          sourceDocumentID: document?.id ?? null,
          sourceRevisionID: owned.revisionID,
          title: withDocument ? "Follow-up: Revised wording" : "Follow-up: Owned Build regression",
          description: withDocument ? "Saved document for subsequent work." : "",
          canonical,
          digest: sha256(canonical),
          ordinal: 1,
          createdBy: owned.userID,
          approved: 0,
          changes: 0,
          revisions: 1,
          documents: 0,
        });
        await expect(
          documents.followUp(owned.ticketID, owned.userID, { ...input, expectedDocumentId: uid() }),
        ).rejects.toThrow("different work");
      }),
    60_000,
  );

  test.each([
    [
      "ready English spec creates linked requirement and document revision ordinal 1",
      "ready" as const,
      "Export invoices.\n\n## Acceptance criteria\n\n- [ ] Exports CSV\n- [ ] Includes totals\n\n## Out of scope\n\n- PDF",
      1,
      1,
    ],
    [
      "ready German spec creates linked requirement and document revision ordinal 1",
      "ready" as const,
      "Rechnungen exportieren.\n\n## Akzeptanzkriterien\n- Exportiert CSV\n\n## Nicht im Umfang\n- PDF",
      1,
      1,
    ],
    [
      "inbox idea with criteria does not prematurely create spec revisions",
      "inbox" as const,
      "Rough idea.\n\n## Acceptance criteria\n- [ ] Something",
      0,
      0,
    ],
  ])(
    "createPlanningTicketIn: %s",
    (_label, state, description, expectedReqs, expectedDocs) =>
      withTicketDb(async ({ db, owned }) => {
        const id = uid();
        await db.client.begin((sql) =>
          createPlanningTicketIn(drizzleTransaction(sql), owned.userID, {
            id,
            projectId: owned.projectID,
            title: "Spec creation check",
            description,
            state,
          }),
        );
        const reqs = await db.client<
          Array<{ id: string; ordinal: number }>
        >`SELECT id, ordinal FROM kabiro.ticket_revision WHERE ticket_id=${id} AND kind='requirement'`;
        const docs = await db.client<
          Array<{ id: string; ordinal: number; requirementRevisionId: string | null }>
        >`SELECT id, ordinal, requirement_revision_id AS "requirementRevisionId" FROM kabiro.ticket_revision WHERE ticket_id=${id} AND kind='document'`;
        expect([reqs.length, docs.length]).toEqual([expectedReqs, expectedDocs]);
        if (expectedReqs > 0) {
          expect([reqs[0]?.ordinal, docs[0]?.ordinal, docs[0]?.requirementRevisionId]).toEqual([
            1,
            1,
            reqs[0]?.id,
          ]);
          expect(docs[0]?.id).not.toBe(reqs[0]?.id);
        }
      }),
    60_000,
  );
});

describe("ticket trash", () => {
  test(
    "Trash fences admission before Stop, retains workspace and approval, and Restore dispatches nothing",
    () =>
      withTicketDb(async ({ db, owned, trackTrash: track, onCleanup }) => {
        const release = Promise.withResolvers<void>();
        onCleanup(() => release.resolve());
        const readSource = async () =>
          (
            await db.client<
              Array<{
                id: string;
                branch: string;
                revision: string;
                atespace: string;
                actor: string;
                intent: unknown;
              }>
            >`
            SELECT workspace.id,workspace.source_branch AS branch,workspace.source_revision AS revision,
              attempt.atespace,attempt.meta->>'actorName' AS actor,attempt.meta->'bindingIntent' AS intent
            FROM kabiro.development_workspace workspace
            JOIN kabiro.runtime_attempt attempt ON attempt.workspace_id=workspace.id AND attempt.id=${owned.attemptID}
            WHERE workspace.id=${owned.workspaceID} AND attempt.atespace IS NOT NULL`
          )[0];
        const originalWorkspace = await readSource();
        if (!originalWorkspace) throw new Error("Owned Workspace is missing");

        const admission = createChangeAdmission(db, buildModelID);
        const admitPrompt = (text: string) =>
          admission.admit(owned.changeID, owned.userID, {
            kind: "change-prompt",
            commandId: uid(),
            text,
          });
        const admitted = await admitPrompt("A bounded correction");
        const verificationID = uid();
        await db.client`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
        VALUES(${verificationID},${owned.changeID},${"d".repeat(40)},1,1,${owned.userID},
          ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-token", runnerJobHandle: "owned-trash-job" })}::jsonb)`;
        const jobs = await nativeJobsFixture(db, owned.projectID);
        onCleanup(() => jobs.close());
        const verificationAttemptID = await jobs.startVerification(verificationID, owned.userID);
        const stop = createChangeAgentStop(db, owned.hub);
        const stopped: string[] = [];
        const reached = Promise.withResolvers<void>();
        const controller = track(
          createTicketTrashController(
            db,
            {
              async stop(id) {
                stopped.push(id);
                if (id === verificationAttemptID) await jobs.stop(id);
                else {
                  expect(id).toBe(owned.attemptID);
                  await db.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${id}`;
                }
              },
            },
            {
              async stop(id) {
                const [ticket] = await db.client<
                  Array<{ trashed: boolean }>
                >`SELECT trashed_at IS NOT NULL AS trashed FROM kabiro.ticket WHERE id = ${owned.ticketID}`;
                expect(ticket?.trashed).toBe(true);
                await stop.persist(id);
                reached.resolve();
                await release.promise;
              },
            },
            { async stopForTrash() {} },
          ),
        );
        const waitStopSettled = (label: string) =>
          eventually(
            async () =>
              (
                await db.client<
                  Array<{ pending: boolean }>
                >`SELECT trash_stop_pending AS pending FROM kabiro.ticket WHERE id = ${owned.ticketID}`
              )[0],
            (t) => t?.pending === false,
            label,
          );

        await controller.trash(owned.ticketID, owned.userID);
        await reached.promise;
        await expect(controller.restore(owned.ticketID, owned.userID, 2)).rejects.toThrow(
          "stop confirmation",
        );
        await expect(admitPrompt("Cannot run from Trash")).rejects.toThrow("latest approved");
        expect(
          (
            await db.client<
              Array<{ state: string }>
            >`SELECT state FROM kabiro.agent_turn WHERE id = ${admitted.turn.id}`
          )[0]?.state,
        ).toBe("stopped");
        release.resolve();
        await waitStopSettled("Trash stop did not finish");
        expect(stopped.toSorted()).toEqual([owned.attemptID, verificationAttemptID].toSorted());
        expect(
          (
            await db.client`SELECT deleted_at IS NOT NULL AS confirmed FROM kabiro.runtime_attempt WHERE id=${verificationAttemptID}`
          )[0],
        ).toEqual({ confirmed: true });

        const afterStop = jobs.calls.length;
        await controller.restore(owned.ticketID, owned.userID, 2);
        await controller.trash(owned.ticketID, owned.userID);
        await expect(controller.restore(owned.ticketID, owned.userID, 2)).rejects.toThrow(
          "Refresh Trash",
        );
        await waitStopSettled("Repeated Trash stop did not finish");
        await controller.restore(owned.ticketID, owned.userID, 4);
        const [retained] = await db.client`
        SELECT ticket.trashed_at IS NOT NULL AS trashed, attempt.state AS "attemptState", workspace.id AS "workspaceID",
          ticket.approved_requirement_revision_id AS "revisionID", (SELECT count(*)::integer FROM kabiro.agent_turn WHERE change_id = ${owned.changeID}) AS "turnCount"
        FROM kabiro.ticket ticket
        JOIN kabiro.development_workspace workspace ON workspace.ticket_id = ticket.id
        JOIN kabiro.runtime_attempt attempt ON attempt.workspace_id = workspace.id WHERE ticket.id = ${owned.ticketID} AND ticket.approved_requirement_revision_id IS NOT NULL`;
        expect(retained).toEqual({
          trashed: false,
          attemptState: "stopped",
          workspaceID: originalWorkspace.id,
          revisionID: owned.revisionID,
          turnCount: 1,
        });
        expect(await readSource()).toEqual(originalWorkspace);
        expect(originalWorkspace.atespace).toBe(`proj-${owned.projectID.replaceAll("-", "")}`);
        expect(originalWorkspace.actor).toBe(`runtime-${owned.attemptID.replaceAll("-", "")}`);
        expect(jobs.calls).toHaveLength(afterStop);
        expect(jobs.calls.filter((c) => c.method === "CreateActor")).toHaveLength(1);
        expect(jobs.calls.filter((c) => c.method === "DeleteActor")).toHaveLength(1);
        expect(owned.requests()).toBe(0);
        await expect(admitPrompt("No implicit resume")).rejects.toThrow("Stop");
        await db.client`UPDATE kabiro.change SET state = 'delivering' WHERE id = ${owned.changeID}`;
        await expect(controller.trash(owned.ticketID, owned.userID)).rejects.toThrow("Delivery");
      }),
    60_000,
  );

  test(
    "Trash prevents an already dispatched Interview from publishing or retaining execution authority",
    () =>
      withTicketDb(async ({ db, owned, trackTrash: track }) => {
        const [ticketID, conversationID] = [uid(), uid()];
        await db.client`INSERT INTO kabiro.ticket(id, project_id, title, created_by) VALUES (${ticketID}, ${owned.projectID}, 'Owned Interview', ${owned.userID})`;
        await db.client`INSERT INTO kabiro.ticket_conversation(id, project_id, ticket_id, created_by) VALUES (${conversationID}, ${owned.projectID}, ${ticketID}, ${owned.userID})`;
        const turns = createAgentTurnStore(db);
        const project = await turns.admit(
          {
            kind: "project-message",
            commandId: uid(),
            projectId: owned.projectID,
            ticketId: ticketID,
            conversationId: conversationID,
            createdBy: owned.userID,
            text: "Investigate",
          },
          { mode: "plan", conversationVersion: 1, modelId: buildModelID, skillRevisionIds: [] },
        );
        const owner = await turns.claimPending(project.turn.id);
        if (!owner?.ownerToken) throw new Error("Project owner required");
        expect(await turns.beginDispatch(project.turn.id, owner.ownerToken)).toBeTruthy();
        const controller = track(
          createTicketTrashController(
            db,
            { async stop() {} },
            { async stop() {} },
            { async stopForTrash() {} },
          ),
        );
        await controller.trash(ticketID, owned.userID);
        expect(await turns.validateExecution(project.turn.id, owner.ownerToken)).toBe(false);
        await eventually(
          () => turns.get(project.turn.id),
          (t) => t?.state === "stopped",
          "Interview did not stop",
        );
        expect(await turns.renew(project.turn.id, owner.ownerToken)).toBe(false);
        let published = false;
        expect(
          await turns.settle(
            project.turn.id,
            owner.ownerToken,
            "completed",
            "Late proposal",
            async () => {
              published = true;
            },
          ),
        ).toBe(false);
        expect(published).toBe(false);
      }),
    60_000,
  );

  test(
    "Trash retains unknown Stop outcomes, rechecks access and recovers only its persisted attempts",
    () =>
      withTicketDb(async ({ db, owned, trackTrash: track }) => {
        let confirm = false;
        const stopped: string[] = [];
        const otherID = await seedUser(db.client, { name: "Unrelated author" });
        await db.client`UPDATE kabiro.runtime_attempt SET state='failed' WHERE id=${owned.attemptID}`;
        const controller = track(
          createTicketTrashController(
            db,
            {
              async stop(id) {
                stopped.push(id);
                expect(id).toBe(owned.attemptID);
                if (!confirm) throw new Error("Owned Stop acknowledgement unavailable");
                await db.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${id}`;
              },
            },
            { async stop() {} },
            { async stopForTrash() {} },
          ),
        );
        await expect(controller.trash(owned.ticketID, otherID)).rejects.toMatchObject({
          code: "not-found",
        });
        expect(stopped).toHaveLength(0);
        await controller.trash(owned.ticketID, owned.userID);
        const read = async () =>
          (
            await db.client`SELECT version::integer AS version,trashed_at AS at,trashed_by AS author,trash_stop_pending AS pending,trash_error AS error FROM kabiro.ticket WHERE id=${owned.ticketID}`
          )[0];
        const first = await eventually(
          read,
          (r) => typeof r?.["error"] === "string",
          "Unknown Stop was not retained",
        );
        expect(first).toMatchObject({ version: 2, author: owned.userID, pending: true });
        await expect(controller.restore(owned.ticketID, owned.userID, 2)).rejects.toThrow(
          "stop confirmation",
        );
        await controller.trash(owned.ticketID, owned.userID);
        expect(
          await eventually(
            read,
            (r) => typeof r?.["error"] === "string",
            "Repeated Stop was not observed",
          ),
        ).toEqual(first);
        await db.client`DELETE FROM kabiro.project_membership WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
        await expect(controller.restore(owned.ticketID, owned.userID, 2)).rejects.toMatchObject({
          code: "not-found",
        });
        await expect(controller.trash(owned.ticketID, owned.userID)).rejects.toMatchObject({
          code: "not-found",
        });
        await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${owned.userID},'product-contributor',${owned.userID})`;
        confirm = true;
        await controller.recover();
        await eventually(
          read,
          (r) => r?.["pending"] === false,
          "Persisted Stop recovery did not finish",
        );
        const stopCount = stopped.length;
        await controller.restore(owned.ticketID, owned.userID, 2);
        expect(await read()).toMatchObject({
          version: 3,
          at: null,
          author: null,
          pending: false,
          error: null,
        });
        controller.close();
        await controller.recover();
        expect(stopped).toHaveLength(stopCount);
        expect(stopped.every((id) => id === owned.attemptID)).toBe(true);
        expect(owned.requests()).toBe(0);
        expect(
          await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${owned.ticketID} AND approved_requirement_revision_id=${owned.revisionID}`,
        ).toHaveLength(1);
        expect(
          await db.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${owned.ticketID}`,
        ).toHaveLength(0);
      }),
    60_000,
  );
});

describe("ticket dependencies", () => {
  test(
    "Planning admitted Change lookup is Ticket-keyed and uses the same planning transaction",
    () =>
      withOwnedResource(
        () => substrateFixture("a".repeat(40), "ticket"),
        async (f) => {
          const planning = createPlanningService(f.database);
          const [prereqID, pendingID, revID] = [uid(), uid(), uid()];
          const pendingChange = changeIdentity(pendingID, revID);
          const args = (ticketId: string, prerequisiteId = prereqID) => ({
            projectId: f.projectID,
            ticketId,
            prerequisiteId,
            expectedVersion: 1,
          });
          const add = (tid: string, prereq = prereqID, actorId = f.userID) =>
            planning.addTicketDependency(actorId, args(tid, prereq));
          for (const id of [prereqID, pendingID])
            await f.database
              .client`INSERT INTO kabiro.ticket(id,project_id,title,created_by) VALUES(${id},${f.projectID},'Owned unadmitted prerequisite',${f.userID})`;
          await expect(add(f.ticketID)).rejects.toThrow("already been admitted");
          await f.database
            .client`UPDATE kabiro.change SET state='cancelled',cancelled_at=now() WHERE id=${f.changeID}`;
          await expect(add(f.ticketID)).rejects.toThrow("already been admitted");
          await add(prereqID, f.ticketID);
          await seedRequirement(
            f.database.client,
            pendingID,
            f.userID,
            JSON.stringify({
              summary: "Owned pending admission",
              acceptanceCriteria: ["Keep dependency edits bound to their planning transaction"],
              nonGoals: [],
            }),
            1,
            revID,
          );
          await f.database
            .client`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revID},requirement_approved_by=${f.userID},requirement_approved_at=now() WHERE id=${pendingID}`;
          await expect(
            f.database.db.transaction(async (tx) => {
              await tx.insert(changeModel).values({
                id: pendingChange.changeID,
                projectId: f.projectID,
                ticketId: pendingID,
                approvedRequirementRevisionId: revID,
                branchName: pendingChange.branchName,
                baseSha: "a".repeat(40),
                state: "active",
                createdBy: f.userID,
              });
              await createPlanningService({
                ...f.database,
                db: tx as typeof f.database.db,
              }).addTicketDependency(f.userID, args(pendingID));
            }),
          ).rejects.toThrow("already been admitted");
          expect(
            await f.database
              .client`SELECT id FROM kabiro.change WHERE id=${pendingChange.changeID}`,
          ).toHaveLength(0);
          expect(
            await f.database
              .client`SELECT ticket_id FROM kabiro.ticket_dependency WHERE ticket_id IN (${f.ticketID},${pendingID})`,
          ).toHaveLength(0);
          expect(
            (
              await f.database.client<
                { version: number }[]
              >`SELECT version::int AS version FROM kabiro.ticket WHERE id IN (${f.ticketID},${pendingID})`
            ).map((r) => r.version),
          ).toEqual([1, 1]);
          await expect(add(pendingID, prereqID, uid())).rejects.toThrow("Project not found");
        },
      ),
    30_000,
  );

  test(
    "dependency planning enforces directed edges, Project scope, membership and Ticket versions",
    () =>
      withDeps(async (o) => {
        const { db, ctx, pid, otherPid, planning } = o;
        const [first, second, third, foreign] = [
          await o.ticket("First delivery"),
          await o.ticket("Dependent implementation"),
          await o.ticket("Shared prerequisite"),
          await o.ticket("Private prerequisite", otherPid),
        ];
        await o.edge("add", second, first);
        expect((await o.edges()).map((e) => [e.ticketId, e.prerequisiteId])).toEqual([
          [second, first],
        ]);
        await expect(o.edge("add", second, third)).rejects.toThrow("version conflict");
        await expect(o.edge("add", second, first, 2)).rejects.toThrow("already linked");
        await expect(o.edge("add", first, first)).rejects.toThrow();
        await expect(o.edge("add", first, second)).rejects.toThrow("cycle");
        await expect(o.edge("add", second, foreign, 2)).rejects.toThrow("not found");
        await o.edge("add", second, third, 2);
        expect(await o.edges()).toHaveLength(2);
        await expect(o.edge("remove", second, first, 2)).rejects.toThrow("version conflict");
        await o.edge("remove", second, first, 3);
        expect((await o.edges()).map((e) => e.prerequisiteId)).toEqual([third]);
        await expect(o.edge("remove", second, first, 4)).rejects.toThrow("not found");
        expect(
          (
            await db.client<
              Array<{ version: number; state: string }>
            >`SELECT version::float8 AS version,state FROM kabiro.ticket WHERE id=${second}`
          )[0],
        ).toEqual({ version: 4, state: "inbox" });

        await db.client`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${third}`;
        expect(await o.edges()).toHaveLength(1);
        await expect(planning.getProjectBoard(ctx.userId, otherPid)).rejects.toThrow(
          "Project not found",
        );
        expect((await planning.getProjectBoard(admin, pid)).dependencies).toHaveLength(1);
        await db.client`DELETE FROM kabiro.project_membership WHERE project_id=${pid} AND user_id=${ctx.userId}`;
        await expect(o.edges()).rejects.toThrow("Project not found");
        await expect(o.edge("add", first, third)).rejects.toThrow("Project not found");
        await expect(o.edge("remove", second, third, 4)).rejects.toThrow("Project not found");
      }),
    30_000,
  );

  test(
    "Change and Build commands require exact delivered prerequisites, not cancelled, Done or green work",
    () =>
      withDeps(async (o) => {
        const { db, pid, ctx } = o;
        const ctrl = changeController(db);
        const [first, second] = [
          await o.ticket("First delivery"),
          await o.ticket("Dependent implementation"),
        ];
        const [appFirst, appSecond] = [await o.approved(first), await o.approved(second)];
        await o.edge("add", second, first);
        const startSecond = (actor = ctx.userId) => ctrl.start(second, actor, appSecond.commission);
        await expect(startSecond()).rejects.toMatchObject({
          code: "conflict",
          message: expect.stringContaining("Prerequisites must be delivered"),
        });
        const outsider = await seedUser(db.client, { name: "Owned non-member" });
        await expect(startSecond(outsider)).rejects.toMatchObject({ code: "not-found" });
        await expect(startSecond(uid())).rejects.toThrow("Account access is disabled");
        await expect(
          db.client.begin((sql) => requireDeliveredPrerequisites(sql, pid, second)),
        ).rejects.toThrow("Prerequisites must be delivered");
        await db.client`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${first}`;
        await expect(startSecond()).rejects.toThrow("Prerequisites must be delivered");
        expect(await o.edges()).toHaveLength(1);
        await db.client`UPDATE kabiro.ticket SET state='done' WHERE id=${first}`;
        await expect(startSecond()).rejects.toThrow("Prerequisites must be delivered");
        const cid = await o.change(appFirst);
        const vid = await o.green(cid);
        await expect(startSecond()).rejects.toThrow("Prerequisites must be delivered");
        await expect(
          db.client.begin((sql) => requireDeliveredPrerequisites(sql, pid, second)),
        ).rejects.toThrow("Prerequisites must be delivered");
        expect(
          await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${second}`,
        ).toHaveLength(0);

        await o.delivered(first, cid, vid);
        await o.change(appSecond);
        const adm = createChangeAdmission(db, "kabiro-coding-model");
        const admitted = await adm.admit(appSecond.changeID, ctx.userId, {
          kind: "change-start",
          commandId: uid(),
        });
        expect(admitted.turn.command).toMatchObject({
          ticketId: second,
          changeId: appSecond.changeID,
        });
        const third = await o.ticket("New prerequisite");
        await expect(o.edge("add", second, third, 2)).rejects.toThrow("already been admitted");
        await expect(
          insertDep(db.client, pid, second, third, ctx.userId).execute(),
        ).rejects.toThrow("already been admitted");
        await db.client`UPDATE kabiro.ticket SET state='cancelled' WHERE id=${first}`;
        await expect(
          adm.admit(appSecond.changeID, ctx.userId, { kind: "change-start", commandId: uid() }),
        ).rejects.toThrow("First delivery");
        expect(
          await db.client`SELECT id FROM kabiro.agent_turn WHERE change_id=${appSecond.changeID}`,
        ).toHaveLength(1);
        await o.edge("remove", second, first, 2);
        expect(await o.edges()).toHaveLength(0);
      }),
    30_000,
  );

  test(
    "dependency admission rereads after a planning write and late edges lose to an admitted Change",
    () =>
      withDeps(async (o) => {
        const { db, pid, ctx } = o;
        const ctrl = changeController(db);
        const [first, second] = [
          await o.ticket("Waiting delivery"),
          await o.ticket("Race-dependent"),
        ];
        const approved = await o.approved(second);
        const depLock = await holdTxLock(
          db,
          async (sql) => void (await insertDep(sql, pid, second, first, ctx.userId)),
        );
        let starting: Promise<unknown> | undefined;
        try {
          starting = ctrl.start(second, ctx.userId, approved.commission);
          void starting.catch(() => {});
          await depLock.waitBlocked("Change start did not wait for dependency edit");
          await depLock.release();
          await expect(starting).rejects.toMatchObject({
            code: "conflict",
            message: expect.stringContaining("Waiting delivery"),
          });
          await expect(
            db.client.begin((sql) => requireDeliveredPrerequisites(sql, pid, second)),
          ).rejects.toThrow("Waiting delivery");
          expect(
            await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${second}`,
          ).toHaveLength(0);

          const third = await o.ticket("Admission wins");
          const admitted = await o.approved(third);
          const admLock = await holdTxLock(db, async (sql) => {
            await sql`SELECT id FROM kabiro.ticket WHERE id=${third} FOR UPDATE`;
            await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
            VALUES(${admitted.changeID},${pid},${third},${admitted.revisionId},${admitted.branchName},${"a".repeat(40)},'active',${ctx.userId})`;
          });
          let editing: Promise<unknown> | undefined;
          let directEditing: Promise<unknown> | undefined;
          try {
            editing = o.edge("add", third, first);
            void editing.catch(() => {});
            directEditing = insertDep(db.client, pid, third, first, ctx.userId).execute();
            void directEditing.catch(() => {});
            await admLock.waitBlocked("Dependency edit did not wait for Change admission");
            await admLock.release();
            await expect(editing).rejects.toThrow("already been admitted");
            await expect(directEditing).rejects.toThrow("already been admitted");
            expect(
              await db.client`SELECT ticket_id FROM kabiro.ticket_dependency WHERE ticket_id=${third}`,
            ).toHaveLength(0);
          } finally {
            await admLock.abort();
            await Promise.allSettled([editing, directEditing]);
          }
        } finally {
          await depLock.abort();
          await Promise.allSettled([starting]);
        }
      }),
    30_000,
  );

  test(
    "concurrent and direct dependency writes cannot create cycles or bypass scope",
    () =>
      withDeps(async (o) => {
        const { db, pid, ctx } = o;
        const [first, second] = [await o.ticket("First"), await o.ticket("Second")];
        const settled = (ps: Promise<unknown>[]) =>
          Promise.allSettled(ps).then((rs) => rs.map((r) => r.status).sort());
        expect(await settled([o.edge("add", first, second), o.edge("add", second, first)])).toEqual(
          ["fulfilled", "rejected"],
        );
        expect(await o.edges()).toHaveLength(1);
        const [a, b] = [await o.ticket("Direct A"), await o.ticket("Direct B")];
        expect(
          await settled([
            insertDep(db.client, pid, a, b, ctx.userId),
            insertDep(db.client, pid, b, a, ctx.userId),
          ]),
        ).toEqual(["fulfilled", "rejected"]);
        const [c, d, e] = [
          await o.ticket("Multi-row C"),
          await o.ticket("Multi-row D"),
          await o.ticket("Multi-row E"),
        ];
        await expect(
          db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${pid},${c},${d},${ctx.userId}),(${pid},${d},${e},${ctx.userId}),(${pid},${e},${c},${ctx.userId})`.execute(),
        ).rejects.toThrow("cycle");
        const foreign = await o.ticket("Foreign", o.otherPid);
        for (const prereq of [foreign, c])
          await expect(
            insertDep(db.client, pid, c, prereq, ctx.userId).execute(),
          ).rejects.toThrow();
        await expect(
          db.client`UPDATE kabiro.ticket_dependency SET prerequisite_id=${c} WHERE ticket_id IN (${first},${second})`.execute(),
        ).rejects.toThrow("immutable");
        const shared = await o.ticket("Shared");
        expect(await settled([o.edge("add", shared, c), o.edge("add", shared, d)])).toEqual([
          "fulfilled",
          "rejected",
        ]);
        expect(
          (
            await db.client<
              Array<{ count: number }>
            >`SELECT count(*)::integer AS count FROM kabiro.ticket_dependency WHERE ticket_id=${shared}`
          )[0]?.count,
        ).toBe(1);
      }),
    30_000,
  );

  test(
    "a dependent Change resolves the current delivered default after waiting for planning",
    () =>
      withDeps(async (o) => {
        let defaultSHA = "a".repeat(40),
          forgeReads = 0;
        const branches = new Map<string, string>();
        await withMockHttpServer(
          async (req) => {
            forgeReads += 1;
            const path = decodeURIComponent(new URL(req.url).pathname);
            if (path === "/api/v1/repos/owned-process-fixture/dependencies")
              return Response.json({
                name: "dependencies",
                default_branch: "main",
                owner: { login: "owned-process-fixture" },
              });
            if (req.method === "POST" && path.endsWith("/branches")) {
              const input = (await req.json()) as { new_branch_name: string; old_ref_name: string };
              branches.set(input.new_branch_name, input.old_ref_name);
              return Response.json(
                { name: input.new_branch_name, commit: { id: input.old_ref_name } },
                { status: 201 },
              );
            }
            const name = path.split("/branches/")[1];
            const sha = name === "main" ? defaultSHA : name ? branches.get(name) : undefined;
            return sha
              ? Response.json({ name, commit: { id: sha } })
              : new Response(null, { status: 404 });
          },
          async ({ url }) => {
            const [first, second] = [
              await o.ticket("Delivered first"),
              await o.ticket("Build on first"),
            ];
            const [appFirst, appSecond] = [await o.approved(first), await o.approved(second)];
            await o.edge("add", second, first);
            const cid = await o.change(appFirst);
            await o.delivered(first, cid, await o.green(cid));
            await o.db
              .client`UPDATE kabiro.project SET repository_url=${`${url}/owned-process-fixture/dependencies.git`} WHERE id=${o.pid}`;
            const lock = await holdTxLock(
              o.db,
              async (sql) =>
                void (await sql`SELECT id FROM kabiro.ticket WHERE id=${second} FOR UPDATE`),
            );
            let starting: ReturnType<ReturnType<typeof changeController>["start"]> | undefined;
            try {
              const ctrl = changeController(o.db, `${url}/api/v1/`);
              starting = ctrl.start(second, o.ctx.userId, appSecond.commission);
              void starting.catch(() => {});
              await lock.waitBlocked("Change did not wait for planning");
              expect(forgeReads).toBe(0);
              defaultSHA = "d".repeat(40);
              await lock.release();
              const change = await starting;
              expect(change).toMatchObject({ baseSha: defaultSHA, ticketId: second });
              const cur = await eventually(
                () => ctrl.get(change?.id ?? ""),
                (v) => v?.state === "active",
                "Controlled branch reconciliation did not complete",
              );
              expect(cur?.baseSha).toBe(defaultSHA);
              expect(
                (
                  await o.db.client<
                    Array<{ baseSha: string }>
                  >`SELECT base_sha AS "baseSha" FROM kabiro.change WHERE id=${change?.id ?? ""}`
                )[0]?.baseSha,
              ).toBe(defaultSHA);
              expect((await ctrl.start(second, o.ctx.userId, appSecond.commission))?.id).toBe(
                change?.id,
              );
            } finally {
              await lock.abort();
              await Promise.allSettled([starting]);
            }
          },
        );
      }),
    30_000,
  );
});

async function withEpicFixture<T>(
  run: (f: {
    database: Db;
    planning: ReturnType<typeof createPlanningService>;
    userId: string;
    projectId: string;
    otherProjectId: string;
    create: (title: string, parentId?: string | null, targetProjectId?: string) => Promise<string>;
    move: (epicId: string, parentId: string | null, expectedVersion?: number) => Promise<unknown>;
    assign: (ticketId: string, epicId: string | null, expectedVersion: number) => Promise<unknown>;
  }) => Promise<T>,
) {
  return withOwnedResource(kabiroProcess, async (proc) => {
    const database = proc.connect();
    try {
      const { userId, projectId } = await seedProjectGraph(database.client, {
        userName: "Owned Epic Developer",
        projectName: "Owned Epic Project",
        membership: { role: "developer", manageProject: false, updatedBy: admin },
      });
      const { projectId: otherProjectId } = await seedProjectGraph(database.client, {
        existingUserId: admin,
        projectName: "Owned Epic Project",
        membership: false,
      });
      const planning = createPlanningService(database);
      return await run({
        database,
        planning,
        userId,
        projectId,
        otherProjectId,
        async create(title, parentId = null, targetProjectId = projectId) {
          const id = uid();
          await planning.createEpic(userId, {
            id,
            projectId: targetProjectId,
            title,
            description: "",
            parentId,
          });
          return id;
        },
        move: (epicId, parentId, expectedVersion = 1) =>
          planning.updateEpic(userId, { projectId, epicId, expectedVersion, parentId }),
        assign: (ticketId, epicId, expectedVersion) =>
          planning.assignTicketEpic(userId, { projectId, ticketId, epicId, expectedVersion }),
      });
    } finally {
      await database.client.end();
    }
  });
}

describe("ticket epics", () => {
  test(
    "Epic planning enforces Project scope, immutable approvals, membership and version conflicts",
    () =>
      withEpicFixture(
        async ({ planning, userId, database, projectId, otherProjectId, create, move, assign }) => {
          const root = await create("Release");
          const child = await create("Onboarding", root);
          const otherRoot = await create("Other group");
          const ticketId = uid();
          await planning.createTicket(userId, {
            id: ticketId,
            projectId,
            title: "Deliver onboarding",
            description: "",
          });
          const content = JSON.stringify({ summary: "Keep the approved onboarding intent" });
          const revisionId = await seedRequirement(database.client, ticketId, userId, content);
          await database.client`UPDATE kabiro.ticket SET approved_requirement_revision_id=${revisionId},requirement_approved_by=${userId},requirement_approved_at=now() WHERE id=${ticketId}`;
          await assign(ticketId, child, 1);
          await move(child, otherRoot);
          const [membership] = await database.client<
            Array<{ epicId: string; state: string; version: number }>
          >`SELECT epic_id AS "epicId",state,version::float8 AS version FROM kabiro.ticket WHERE id=${ticketId}`;
          expect(membership).toEqual({ epicId: child, state: "inbox", version: 2 });
          const [revision] = await database.client<Array<{ content: string; revisionId: string }>>`
          SELECT canonical_content AS content,ticket.approved_requirement_revision_id AS "revisionId"
          FROM kabiro.ticket_revision revision JOIN kabiro.ticket ticket ON ticket.approved_requirement_revision_id=revision.id
          WHERE revision.id=${revisionId} AND revision.kind='requirement'`;
          expect(revision).toEqual({ content, revisionId });
          expect(
            (await planning.getProjectBoard(userId, projectId)).epics.map((e) => e.id).sort(),
          ).toEqual([root, child, otherRoot].sort());

          await expect(move(child, null)).rejects.toThrow("Epic version conflict");
          await move(child, null, 2);
          await expect(assign(ticketId, null, 1)).rejects.toThrow("Ticket version conflict");
          await assign(ticketId, null, 2);
          const [unassigned] = await database.client<
            Array<{ epic_id: string | null; state: string }>
          >`SELECT epic_id,state FROM kabiro.ticket WHERE id=${ticketId}`;
          expect(unassigned).toEqual({ epic_id: null, state: "inbox" });

          const foreign = uid();
          await database.client`INSERT INTO kabiro.epic(id,project_id,title,created_by) VALUES (${foreign},${otherProjectId},'Private Epic',${admin})`;
          await expect(planning.getProjectBoard(userId, otherProjectId)).rejects.toThrow(
            "Project not found",
          );
          await expect(create("Cross-Project", foreign)).rejects.toThrow("Parent Epic not found");
          await expect(move(root, foreign)).rejects.toThrow("Parent Epic not found");
          await expect(assign(ticketId, foreign, 3)).rejects.toThrow("Epic not found");
          await expect(create("Denied", null, otherProjectId)).rejects.toThrow("Project not found");

          await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectId} AND user_id=${userId}`;
          for (const op of [
            () => planning.getProjectBoard(userId, projectId),
            () => create("Revoked"),
            () => move(root, null),
            () => assign(ticketId, root, 3),
          ])
            await expect(op()).rejects.toThrow("Project not found");
        },
      ),
    30_000,
  );

  test(
    "concurrent Epic moves and direct database writes cannot create hierarchy cycles",
    () =>
      withEpicFixture(async ({ database, projectId, otherProjectId, create, move }) => {
        const root = await create("Root");
        const child = await create("Child", root);
        const leaf = await create("Leaf", child);
        await expect(move(root, leaf)).rejects.toThrow();
        await expect(move(root, root)).rejects.toThrow();
        expect(
          (
            await database.client<
              Array<{ parent_id: string | null }>
            >`SELECT parent_id FROM kabiro.epic WHERE id=${root}`
          )[0]?.parent_id,
        ).toBeNull();

        const [first, second] = [await create("First"), await create("Second")];
        const simultaneous = await Promise.allSettled([move(first, second), move(second, first)]);
        expect(simultaneous.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
        const rows = await database.client<
          Array<{ id: string; parent: string | null }>
        >`SELECT id,parent_id AS parent FROM kabiro.epic WHERE id IN (${first},${second})`;
        expect(rows.filter((r) => r.parent !== null)).toHaveLength(1);

        const [directA, directB] = [await create("Direct A"), await create("Direct B")];
        const direct = await Promise.allSettled([
          database.client`UPDATE kabiro.epic SET parent_id=${directB} WHERE id=${directA}`,
          database.client`UPDATE kabiro.epic SET parent_id=${directA} WHERE id=${directB}`,
        ]);
        expect(direct.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
        await expect(
          database.client`UPDATE kabiro.epic SET project_id=${otherProjectId} WHERE id=${directA}`.execute(),
        ).rejects.toThrow("immutable");
        const other = uid();
        await database.client`INSERT INTO kabiro.epic(id,project_id,title,created_by) VALUES (${other},${otherProjectId},'Other',${admin})`;
        await expect(
          database.client`UPDATE kabiro.epic SET parent_id=${other} WHERE id=${root}`.execute(),
        ).rejects.toThrow();
        const [insertA, insertB] = [uid(), uid()];
        await expect(
          database.client`INSERT INTO kabiro.epic(id,project_id,parent_id,title,created_by)
          VALUES (${insertA},${projectId},${insertB},'Insert A',${admin}),(${insertB},${projectId},${insertA},'Insert B',${admin})`.execute(),
        ).rejects.toThrow("cycle");
      }),
    30_000,
  );
});
