import { expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import {
  buildKnowledgeContext,
  prepareBuildRun,
} from "../../apps/kabiro/src/agents/agent/prepare-run";
import { createModelsController } from "../../apps/kabiro/src/agents/models/api";
import {
  readResearch,
  registerProjectResearchTools,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createKnowledgeController } from "../../apps/kabiro/src/planning/knowledge/controller";
import {
  seedKnowledgePage,
  seedTicketWorkspace,
  seedUser,
  sha,
  uid,
  withEnv,
  withTestDb,
} from "../fixtures/integration-helpers";

test(
  "indexed research, code reads, Epic confirmation, and Build Knowledge freezing enforce roles & scope",
  () =>
    withTestDb(async (db) => {
      const o = await seedTicketWorkspace(db);
      const sql = db.client;

      // 1. Indexed & fuzzy search, relations, offset paging, and outsider 404.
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
        {
          commitSha: sha("b"),
        },
      );
      const first = await readResearch(db, o.projectID, o.userID, "knowledge", wikiID);
      expect([first.body.length, first.nextOffset]).toEqual([16000, 16000]);
      expect(
        first.body +
          (await readResearch(db, o.projectID, o.userID, "knowledge", wikiID, 16000)).body,
      ).toBe(longBody);
      const stranger = await seedUser(sql, { name: "Stranger", email: `${uid()}@test.local` });
      await expect(searchResearch(db, o.projectID, stranger, "Invoice")).rejects.toThrow(
        "Project not found",
      );

      // 2. Build freezes active Knowledge & research tools honor live authorization.
      const activePageID = await seedKnowledgePage(
        sql,
        o.projectID,
        o.userID,
        `active-${uid()}`,
        "Starter preview",
        "Declared web App details.",
      );
      const { intent } = await prepareBuildRun(
        db,
        o.changeID,
        o.userID,
        {
          kind: "change-prompt",
          commandId: uid(),
          text: "Explain the starter preview",
        },
        { model: (tx, ctx) => createModelsController(db).resolveRole("build", tx, ctx) },
      );
      expect(intent.text).toContain("Declared web App details.");
      expect(
        await db.db.transaction((tx) => buildKnowledgeContext(tx, o.projectID, "unmatched query")),
      ).toContain("No matching");

      let allowed = true;
      const server = new McpServer({ name: "research-test", version: "1" });
      registerProjectResearchTools(server, db, {
        projectID: o.projectID,
        userID: o.userID,
        signal: new AbortController().signal,
        authorize: async () => {
          if (!allowed) throw new Error("revoked");
        },
      });
      const handler = createMcpHandler(() => server, { responseMode: "json" });
      const client = new Client({ name: "research-test", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL("https://research.invalid/mcp"), {
          fetch: (input, init) => handler.fetch(new Request(input, init)),
        }),
      );
      const result = await client.callTool({
        name: "search_project",
        arguments: { query: "Starter preview" },
      });
      const text = result.content.find((p) => p.type === "text");
      expect(JSON.parse(text?.type === "text" ? text.text : "null")).toContainEqual(
        expect.objectContaining({ id: activePageID, source: "knowledge" }),
      );
      allowed = false;
      expect(
        await client.callTool({ name: "search_project", arguments: { query: "Starter preview" } }),
      ).toMatchObject({ isError: true });
      await client.close();

      // 3. Code reads cache blobs, block secrets, and enforce developer role.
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
