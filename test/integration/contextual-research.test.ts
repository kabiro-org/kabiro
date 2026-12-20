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
  sha,
  uid,
  withEnv,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { fixtureValue } from "../fixtures/value";

const uuidRe = /^[0-9a-f-]{36}$/;

test(
  "indexed research, code reads, Epic confirmation, and Build Knowledge freezing enforce roles & scope",
  () =>
    withOwnedResource(fixture, async (o) => {
      const db = o.database;
      const sql = db.client;
      const seedProposal = async (payload: Record<string, unknown>, ticketId: string | null) => {
        const [convID, entryID] = [uid(), uid()];
        await sql`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode) VALUES(${convID},${o.projectID},${ticketId},${o.userID},'plan')`;
        await sql`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload) VALUES(${entryID},${convID},1,'requirement','project-agent','plan','Review',${JSON.stringify(payload)}::text::jsonb)`;
        return entryID;
      };

      // 1. Indexed search, fuzzy matching, relations, versioned paging, and outsider 404.
      const epic = uid();
      await sql`INSERT INTO kabiro.epic(id,project_id,title,description,created_by) VALUES(${epic},${o.projectID},'Invoice workflow','Rechnungen',${o.userID})`;
      await sql`UPDATE kabiro.ticket SET title='Invoice export',description='Rechnungen exportieren',epic_id=${epic} WHERE id=${o.ticketID}`;
      expect((await searchResearch(db, o.projectID, o.userID, "Invoice export"))[0]?.id).toBe(
        o.ticketID,
      );
      expect(
        (await searchResearch(db, o.projectID, o.userID, "Invocie export")).some(
          (h) => h.id === o.ticketID,
        ),
      ).toBe(true);
      expect(await searchResearch(db, o.projectID, o.userID, "' | & ! ;")).toEqual([]);
      expect(
        (await readResearch(db, o.projectID, o.userID, "ticket", o.ticketID)).relationships.find(
          (r) => r.id === epic,
        )?.relationship,
      ).toBe("parent-epic");

      const longBody = `${"Background context. ".repeat(1100)}Unique late permission boundary.`;
      const wikiID = await seedKnowledgePage(
        sql,
        o.projectID,
        o.userID,
        "permissions",
        "Permissions",
        longBody,
        { commitSha: sha("b") },
      );
      const first = await readResearch(db, o.projectID, o.userID, "knowledge", wikiID);
      expect([first.body.length, first.nextOffset]).toEqual([16000, 16000]);
      expect(
        first.body +
          (await readResearch(db, o.projectID, o.userID, "knowledge", wikiID, 16000, first.version))
            .body,
      ).toBe(longBody);
      await sql`UPDATE kabiro.knowledge_page SET version=version+1 WHERE id=${wikiID}`;
      await expect(
        readResearch(db, o.projectID, o.userID, "knowledge", wikiID, 16000, first.version),
      ).rejects.toThrow("changed");
      const stranger = await seedUser(sql, { name: "Stranger", email: `${uid()}@test.local` });
      await expect(searchResearch(db, o.projectID, stranger, "Invoice")).rejects.toThrow(
        "Project not found",
      );

      // 2. Build freezes active Knowledge & research tools honor live execution authorization.
      const activePageID = await seedKnowledgePage(
        sql,
        o.projectID,
        o.userID,
        `active-${uid()}`,
        "Starter preview",
        "Declared web App details.",
      );
      await seedKnowledgePage(
        sql,
        o.projectID,
        o.userID,
        `arch-${uid()}`,
        "Starter preview",
        "ARCHIVED_SECRET",
        { state: "archived" },
      );
      const admission = createChangeAdmission(db, buildModelID);
      const { turn } = await admission.admit(o.changeID, o.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Explain the starter preview",
      });
      const intent = await admission.intent(turn.id);
      expect(intent.text).toContain("Declared web App details.");
      expect(intent.text).not.toContain("ARCHIVED_SECRET");
      expect(
        await db.db.transaction((tx) => buildKnowledgeContext(tx, o.projectID, "unmatched query")),
      ).toContain("No matching");

      let allowed = true;
      const tools = projectResearchTools(db, {
        projectID: o.projectID,
        userID: o.userID,
        signal: new AbortController().signal,
        authorize: async () => {
          if (!allowed) throw new Error("revoked");
        },
      });
      const search = fixtureValue(
        tools.find((t) => t.name === "search_project"),
        "search_project",
      );
      expect(JSON.parse((await search.run({ query: "Starter preview" })).content)).toContainEqual(
        expect.objectContaining({ id: activePageID, source: "knowledge" }),
      );
      allowed = false;
      await expect(search.run({ query: "Starter preview" })).rejects.toThrow("revoked");

      // 3. Epic confirmation: atomic, idempotent, cycle-checked, and personal drafts stay private.
      const [origin, reusable] = [uid(), uid()];
      await sql`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by) VALUES(${origin},${o.projectID},'Invoice workflow','ready',${o.userID}),(${reusable},${o.projectID},'Existing','ready',${o.userID})`;
      const req = {
        summary: "Export invoices",
        acceptanceCriteria: ["Download CSV"],
        nonGoals: [],
      };
      const proposal: EpicProposal = {
        epic: { title: "Invoice workflow", description: "Manage invoicing" },
        members: [
          {
            key: "reuse",
            existingTicketId: reusable,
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
      const entryID = await seedProposal(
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
        (await sql`SELECT converted_to_epic_id FROM kabiro.ticket WHERE id=${origin}`)[0]?.[
          "converted_to_epic_id"
        ],
      ).toBe(a.epicId);
      expect(canonicalRequirementContent(req)).toBeTruthy();

      const otherID = await seedUser(sql, { name: "Peer", email: `${uid()}@test.local` });
      await seedMember(sql, o.projectID, otherID, { role: "developer", updatedBy: o.userID });
      const freshProposal: EpicProposal = {
        ...proposal,
        members: proposal.members.map((m) => ({
          ...m,
          existingTicketId: null,
          expectedVersion: null,
          dependsOn: [],
        })),
      };
      const personalEntry = await seedProposal({ epicProposal: freshProposal }, null);
      await expect(
        confirm(o.projectID, personalEntry, otherID, { commandId: uid(), proposal: freshProposal }),
      ).rejects.toMatchObject({ code: "not-found" });

      // 4. Code reads cache blobs, block secrets, and enforce developer role.
      let [inventories, reads] = [0, 0];
      await sql`UPDATE kabiro.project SET repository_url='https://forge.test/kabiro/owned-code.git' WHERE id=${o.projectID}`;
      const ctrl = await withEnv(
        {
          KABIRO_FORGEJO_API_URL: "https://forge.test/api/v1",
          KABIRO_FORGEJO_OWNER: "kabiro",
          KABIRO_FORGEJO_TOKEN: "t",
        },
        () =>
          createKnowledgeController(db, {
            getDefaultBranch: async () => ({ name: "main", headSha: sha("b") }),
            listFiles: async () => {
              inventories++;
              return [
                { path: "src/index.ts", sha: sha("c"), size: 45 },
                { path: ".env.local", sha: sha("c"), size: 45 },
                { path: ".kabiro/system.json", sha: sha("c"), size: 45 },
              ];
            },
            getFileInfo: async () => {
              reads++;
              return { sha: sha("c"), content: "export const answer = 42;\nconsole.log(answer);" };
            },
          }),
      );
      expect((await ctrl.codePaths(o.projectID, "src", o.userID)).paths).toEqual(["src/index.ts"]);
      const [r1, r2] = await Promise.all([
        ctrl.code(
          o.projectID,
          { commitSha: sha("b"), path: "src/index.ts", startLine: 1, lineCount: 1 },
          o.userID,
        ),
        ctrl.code(
          o.projectID,
          { commitSha: sha("b"), path: "src/index.ts", startLine: 1, lineCount: 1 },
          o.userID,
        ),
      ]);
      expect([r1, reads, inventories]).toEqual([r2, 1, 1]);
      await expect(
        ctrl.code(
          o.projectID,
          { commitSha: sha("b"), path: ".env.local", startLine: 1, lineCount: 1 },
          o.userID,
        ),
      ).rejects.toThrow("unavailable");
      await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
      await expect(
        ctrl.code(
          o.projectID,
          { commitSha: sha("b"), path: "src/index.ts", startLine: 1, lineCount: 1 },
          o.userID,
        ),
      ).rejects.toThrow("Developer access required");
    }),
  60_000,
);
