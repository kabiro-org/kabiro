import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { drizzleTransaction } from "#db/client";
import { createPlanningTicketIn, insertInitialTicketIn } from "#db/ticket-authoring";
import { canonicalRequirementContent } from "#domain/requirement";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

async function withDocDb<T>(
  run: (ctx: {
    db: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    owned: Awaited<ReturnType<typeof fixture>>;
    documents: ReturnType<typeof createTicketDocumentController>;
  }) => Promise<T>,
) {
  const host = await kabiroProcess();
  const db = host.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    return await run({ db, owned, documents: createTicketDocumentController(db) });
  } finally {
    await db.client.end();
    await host.dispose();
  }
}

test("initial Ticket authoring uses the caller transaction and keeps planning replay checks", async () => {
  await withDocDb(async ({ db, owned }) => {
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
  });
}, 60_000);

test("complete manual requirements move an Idea without approval or inference", async () => {
  await withDocDb(async ({ db, owned, documents }) => {
    const ticketID = uid();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
      VALUES(${ticketID},${owned.projectID},'Inline requirements','Existing product intent.','inbox',${owned.userID})`;
    const input = {
      commandId: uid(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      title: "Inline requirements",
      description: "Existing product intent.",
      requirement: { summary: "Existing product intent.", acceptanceCriteria: [], nonGoals: [] },
    };
    const partial = await documents.save(ticketID, owned.userID, input);
    expect(
      (
        await db.client<{ state: string }[]>`SELECT state FROM kabiro.ticket WHERE id=${ticketID}`
      )[0]?.state,
    ).toBe("inbox");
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
    expect(
      (
        await db.client<{ state: string }[]>`SELECT state FROM kabiro.ticket WHERE id=${ticketID}`
      )[0]?.state,
    ).toBe("ready");
    expect(
      await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id IS NOT NULL`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE ticket_id=${ticketID}`,
    ).toHaveLength(0);
    expect(await db.client`SELECT id FROM kabiro.change WHERE ticket_id=${ticketID}`).toHaveLength(
      0,
    );
  });
}, 60_000);

test("partial manual drafts acknowledge the next write base without making incomplete requirements implementable", async () => {
  await withDocDb(async ({ db, owned, documents }) => {
    const ticketID = uid();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,state,created_by)
      VALUES(${ticketID},${owned.projectID},'Manual draft','A manual specification.','ready',${owned.userID})`;
    const firstInput = {
      commandId: uid(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: null,
      title: "Manual draft",
      description: "A manual specification.",
      requirement: {
        summary: "A manual specification.",
        acceptanceCriteria: ["The checklist counts checked items."],
        nonGoals: [],
      },
    };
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
  });
}, 60_000);

test("post-start human edits are immutable documents, never new Build scope or inference", async () => {
  await withDocDb(async ({ db, owned, documents }) => {
    const input = {
      commandId: uid(),
      expectedVersion: 1,
      expectedDocumentId: null,
      requirementRevisionId: owned.revisionID,
      title: "Reworded ticket",
      description: "Readable human context",
      requirement: {
        summary: "A human edit after implementation",
        acceptanceCriteria: ["A clearer description"],
        nonGoals: ["Do not automatically build"],
      },
    };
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
    >`SELECT (SELECT count(*)::integer FROM kabiro.ticket_revision WHERE ticket_id = ${owned.ticketID} AND kind = 'document') AS documents,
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
    const strangerID = uid();
    await db.client`INSERT INTO auth."user"(id, name, email) VALUES (${strangerID}, 'Not a member', ${`${strangerID}@kabiro.local`})`;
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
    const [recorded] = await db.client<Array<{ revisionID: string }>>`
      SELECT authority->>'requirementRevisionId' AS "revisionID" FROM kabiro.agent_turn WHERE id = ${turn.turn.id}`;
    expect(recorded?.revisionID).toBe(owned.revisionID);
    const canonical = canonicalRequirementContent({
      summary: "Unapproved scope",
      acceptanceCriteria: ["Additional work"],
      nonGoals: [],
    });
    await db.client`INSERT INTO kabiro.ticket_revision(id, ticket_id, kind, ordinal, canonical_content, content_digest, created_by)
      VALUES (${uid()}, ${owned.ticketID}, 'requirement', 2, ${canonical}, ${createHash("sha256").update(canonical).digest("hex")}, ${owned.userID})`;
    await expect(
      admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Old scope",
      }),
    ).rejects.toThrow("latest approved");
  });
}, 60_000);

test.each([false, true])(
  "delivered follow-up is linked, retry-safe and unapproved with document=%s",
  async (withDocument) => {
    await withDocDb(async ({ db, owned, documents }) => {
      const revised = {
        summary: "Saved follow-up intent",
        acceptanceCriteria: ["Retain the revised document, not the delivered scope."],
        nonGoals: ["Do not restart the delivered Build."],
      };
      const document = withDocument
        ? await documents.save(owned.ticketID, owned.userID, {
            commandId: uid(),
            expectedVersion: 1,
            expectedDocumentId: null,
            requirementRevisionId: owned.revisionID,
            title: "Revised wording",
            description: "Saved document for subsequent work.",
            requirement: revised,
          })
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
      const [original] = await db.client<{ canonical: string }[]>`
        SELECT canonical_content AS canonical FROM kabiro.ticket_revision WHERE id=${owned.revisionID} AND kind='requirement'`;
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
        digest: createHash("sha256").update(canonical).digest("hex"),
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
    });
  },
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
  async (_label, state, description, expectedReqs, expectedDocs) => {
    await withDocDb(async ({ db, owned }) => {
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
      const reqs = await db.client<Array<{ id: string; ordinal: number }>>`
        SELECT id, ordinal FROM kabiro.ticket_revision WHERE ticket_id=${id} AND kind='requirement'`;
      const docs = await db.client<
        Array<{ id: string; ordinal: number; requirementRevisionId: string | null }>
      >`
        SELECT id, ordinal, requirement_revision_id AS "requirementRevisionId"
        FROM kabiro.ticket_revision WHERE ticket_id=${id} AND kind='document'`;
      expect(reqs).toHaveLength(expectedReqs);
      expect(docs).toHaveLength(expectedDocs);
      if (expectedReqs > 0) {
        expect(reqs[0]?.ordinal).toBe(1);
        expect(docs[0]?.ordinal).toBe(1);
        expect(docs[0]?.id).not.toBe(reqs[0]?.id);
        expect(docs[0]?.requirementRevisionId).toBe(reqs[0]?.id);
      }
    });
  },
  60_000,
);
