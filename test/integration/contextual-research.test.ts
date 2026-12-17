import { expect, test } from "bun:test";
import type { EpicProposal } from "#domain/conversation";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  buildKnowledgeContext,
  createChangeAdmission,
} from "../../apps/kabiro/src/agents/agent/change-admission";
import { createEpicConfirmation } from "../../apps/kabiro/src/agents/orchestrator/epic-confirmation";
import {
  projectResearchTools,
  readResearch,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createKnowledgeController } from "../../apps/kabiro/src/planning/knowledge/controller";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  seedKnowledgePage,
  seedMember,
  seedUser,
  type TestDb,
  uid,
  withEnv,
  withOwnedResource,
  withTestDb,
} from "../fixtures/integration-helpers";
import { fixtureValue } from "../fixtures/value";

type Fixture = Awaited<ReturnType<typeof fixture>>;
const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const uuidRe = /^[0-9a-f-]{36}$/;

const researchTest = (name: string, fn: (ctx: { db: TestDb; o: Fixture }) => Promise<void>) =>
  test(
    name,
    () => withTestDb(async (db) => fn({ db, o: await fixture(undefined, undefined, db) })),
    60_000,
  );

async function seedProposal(o: Fixture, payload: Record<string, unknown>, ticketId: string | null) {
  const [convID, entryID] = [uid(), uid()];
  await o.database
    .client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode) VALUES(${convID},${o.projectID},${ticketId},${o.userID},'plan')`;
  await o.database
    .client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload) VALUES(${entryID},${convID},1,'requirement','project-agent','plan','Review',${JSON.stringify(payload)}::text::jsonb)`;
  return { convID, entryID };
}

researchTest(
  "indexed research finds tickets/wiki/relations, pages by version, and enforces project scope",
  async ({ db, o }) => {
    const epic = uid();
    await db.client`INSERT INTO kabiro.epic(id,project_id,title,description,created_by) VALUES(${epic},${o.projectID},'Invoice workflow','Rechnungen',${o.userID})`;
    await db.client`UPDATE kabiro.ticket SET title='Invoice export',description='Rechnungen exportieren',epic_id=${epic} WHERE id=${o.ticketID}`;

    expect((await searchResearch(db, o.projectID, o.userID, "Invoice export"))[0]?.id).toBe(
      o.ticketID,
    );
    expect(
      (await searchResearch(db, o.projectID, o.userID, "Invocie export")).some(
        (h) => h.id === o.ticketID,
      ),
    ).toBe(true);
    expect(await searchResearch(db, o.projectID, o.userID, "' | & ! ;")).toEqual([]);

    const ticketDoc = await readResearch(db, o.projectID, o.userID, "ticket", o.ticketID);
    expect(ticketDoc.relationships.find((r) => r.id === epic)?.relationship).toBe("parent-epic");

    const longBody = `${"Background context. ".repeat(1100)}Unique late permission boundary.`;
    const wikiID = await seedKnowledgePage(
      db.client,
      o.projectID,
      o.userID,
      "permissions",
      "Permissions",
      longBody,
      {
        commitSha: "b".repeat(40),
      },
    );
    const first = await readResearch(db, o.projectID, o.userID, "knowledge", wikiID);
    expect([first.body.length, first.nextOffset]).toEqual([16000, 16000]);
    const second = await readResearch(
      db,
      o.projectID,
      o.userID,
      "knowledge",
      wikiID,
      16000,
      first.version,
    );
    expect(first.body + second.body).toBe(longBody);
    await db.client`UPDATE kabiro.knowledge_page SET version=version+1 WHERE id=${wikiID}`;
    await expect(
      readResearch(db, o.projectID, o.userID, "knowledge", wikiID, 16000, first.version),
    ).rejects.toThrow("changed");

    const stranger = await seedUser(db.client, { name: "Stranger", email: `${uid()}@test.local` });
    await expect(searchResearch(db, o.projectID, stranger, "Invoice")).rejects.toThrow(
      "Project not found",
    );
  },
);

researchTest(
  "code reads cache blobs, block secrets, and enforce developer role",
  async ({ db, o }) => {
    const sha = "b".repeat(40);
    const blob = "c".repeat(40);
    let [inventories, reads] = [0, 0];
    await db.client`UPDATE kabiro.project SET repository_url='https://forge.test/kabiro/owned-code.git' WHERE id=${o.projectID}`;
    const ctrl = await withEnv(
      {
        KABIRO_FORGEJO_API_URL: "https://forge.test/api/v1",
        KABIRO_FORGEJO_OWNER: "kabiro",
        KABIRO_FORGEJO_TOKEN: "t",
      },
      () =>
        createKnowledgeController(db, {
          getDefaultBranch: async () => ({ name: "main", headSha: sha }),
          listFiles: async () => {
            inventories++;
            return [
              { path: "src/index.ts", sha: blob, size: 45 },
              { path: ".env.local", sha: blob, size: 45 },
              { path: ".kabiro/system.json", sha: blob, size: 45 },
            ];
          },
          getFileInfo: async () => {
            reads++;
            return { sha: blob, content: "export const answer = 42;\nconsole.log(answer);" };
          },
        }),
    );
    expect((await ctrl.codePaths(o.projectID, "src", o.userID)).paths).toEqual(["src/index.ts"]);
    const [r1, r2] = await Promise.all([
      ctrl.code(
        o.projectID,
        { commitSha: sha, path: "src/index.ts", startLine: 1, lineCount: 1 },
        o.userID,
      ),
      ctrl.code(
        o.projectID,
        { commitSha: sha, path: "src/index.ts", startLine: 1, lineCount: 1 },
        o.userID,
      ),
    ]);
    expect(r1).toEqual(r2);
    expect([reads, inventories]).toEqual([1, 1]);
    await expect(
      ctrl.code(
        o.projectID,
        { commitSha: sha, path: ".env.local", startLine: 1, lineCount: 1 },
        o.userID,
      ),
    ).rejects.toThrow("unavailable");

    await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
    await expect(
      ctrl.code(
        o.projectID,
        { commitSha: sha, path: "src/index.ts", startLine: 1, lineCount: 1 },
        o.userID,
      ),
    ).rejects.toThrow("Developer access required");
  },
);

researchTest(
  "Epic confirmation is atomic, idempotent, validates versions/cycles, and keeps personal drafts private",
  async ({ db, o }) => {
    const origin = uid();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by) VALUES(${origin},${o.projectID},'Invoice workflow','ready',${o.userID})`;
    const req = { summary: "Export invoices", acceptanceCriteria: ["Download CSV"], nonGoals: [] };
    const proposal: EpicProposal = {
      epic: { title: "Invoice workflow", description: "Manage invoicing" },
      members: [
        {
          key: "reuse",
          existingTicketId: o.ticketID,
          expectedVersion: 1,
          title: "Existing",
          description: "",
          requirement: req,
          dependsOn: [],
        },
        {
          key: "export",
          existingTicketId: null,
          expectedVersion: null,
          title: "Export",
          description: "CSV",
          requirement: req,
          dependsOn: ["reuse"],
        },
      ],
    };
    const { entryID } = await seedProposal(
      o,
      {
        epicProposal: proposal,
        base: { id: origin, version: 1, documentId: null, revisionId: null },
      },
      origin,
    );
    const confirm = createEpicConfirmation(db);
    const input = { commandId: uid(), proposal };
    await expect(
      confirm(o.projectID, entryID, o.userID, {
        ...input,
        proposal: {
          ...proposal,
          members: proposal.members.map((m) => ({
            ...m,
            dependsOn: [m.key === "reuse" ? "export" : "reuse"],
          })),
        },
      }),
    ).rejects.toThrow("cannot cycle");

    const [a, b] = await Promise.all([
      confirm(o.projectID, entryID, o.userID, input),
      confirm(o.projectID, entryID, o.userID, input),
    ]);
    expect(a).toEqual(b);
    expect(a.epicId).toMatch(uuidRe);
    expect(
      (await db.client`SELECT converted_to_epic_id FROM kabiro.ticket WHERE id=${origin}`)[0]?.[
        "converted_to_epic_id"
      ],
    ).toBe(a.epicId);
    expect(canonicalRequirementContent(req)).toBeTruthy();

    const otherID = await seedUser(db.client, { name: "Peer", email: `${uid()}@test.local` });
    await seedMember(db.client, o.projectID, otherID, { role: "developer", updatedBy: o.userID });
    const personal = await seedProposal(
      o,
      {
        epicProposal: {
          ...proposal,
          members: proposal.members.map((m) => ({
            ...m,
            existingTicketId: null,
            expectedVersion: null,
            dependsOn: [],
          })),
        },
      },
      null,
    );
    await expect(
      confirm(o.projectID, personal.entryID, otherID, {
        commandId: uid(),
        proposal: {
          ...proposal,
          members: proposal.members.map((m) => ({
            ...m,
            existingTicketId: null,
            expectedVersion: null,
            dependsOn: [],
          })),
        },
      }),
    ).rejects.toMatchObject({ code: "not-found" });
  },
);

test("Build freezes active Project Knowledge and research tools respect execution authorization", () =>
  withOwnedResource(fixture, async (owned) => {
    const sql = owned.database.client;
    const pageID = await seedKnowledgePage(
      sql,
      owned.projectID,
      owned.userID,
      `active-${uid()}`,
      "Starter preview",
      "Declared web App details.",
    );
    const archivedID = await seedKnowledgePage(
      sql,
      owned.projectID,
      owned.userID,
      `arch-${uid()}`,
      "Starter preview",
      "ARCHIVED_SECRET",
      { state: "archived" },
    );
    try {
      const admission = createChangeAdmission(owned.database, buildModelID);
      const { turn } = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Explain the starter preview",
      });
      const intent = await admission.intent(turn.id);
      expect(intent.text).toContain("Declared web App details.");
      expect(intent.text).not.toContain("ARCHIVED_SECRET");
      expect(
        await owned.database.db.transaction((tx) =>
          buildKnowledgeContext(tx, owned.projectID, "unmatched query"),
        ),
      ).toContain("No matching");

      let allowed = true;
      const tools = projectResearchTools(owned.database, {
        projectID: owned.projectID,
        userID: owned.userID,
        signal: new AbortController().signal,
        authorize: async () => {
          if (!allowed) throw new Error("revoked");
        },
      });
      const search = must(
        tools.find((t) => t.name === "search_project"),
        "search_project",
      );
      expect(JSON.parse((await search.run({ query: "Starter preview" })).content)).toContainEqual(
        expect.objectContaining({ id: pageID, source: "knowledge" }),
      );
      allowed = false;
      await expect(search.run({ query: "Starter preview" })).rejects.toThrow("revoked");
    } finally {
      await sql`DELETE FROM kabiro.knowledge_page WHERE id IN (${pageID}, ${archivedID})`;
    }
  }));
