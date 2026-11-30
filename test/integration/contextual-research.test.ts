import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { EpicProposal } from "#conversation-domain/epic-proposal";
import { canonicalRequirementContent } from "#requirement-domain/requirement";
import { appendTicketAuthoringIn } from "#ticket-authoring/authoring";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import { createKnowledgeController } from "../../apps/kabiro/src/knowledge/controller";
import {
  createEpicConfirmation,
  proposalIdentity,
} from "../../apps/kabiro/src/project-agent/epic-confirmation";
import { readResearch, searchResearch } from "../../apps/kabiro/src/project-agent/research";
import { serverCall } from "../../apps/kabiro/src/server-functions/result";
import { fixture } from "../fixtures/change-agent-turns";
import { factoryProcess } from "../fixtures/factory-process";
import { authenticatedBootstrap, callFactoryFunction } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

test("Ticket detail hides unconfirmed code-derived proposals from Contributors after downgrade", async () => {
  const process = await factoryProcess();
  const db = process.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const conversationID = crypto.randomUUID(),
      entryID = crypto.randomUUID();
    const payload = {
      visibility: "developer",
      ticket: { title: "Private code-derived proposal", description: "Code-derived finding" },
      base: { id: owned.ticketID, version: 1, documentId: null, revisionId: owned.revisionID },
      requirement: {
        summary: "Code-derived private finding",
        acceptanceCriteria: ["Private code detail"],
        nonGoals: [],
      },
    };
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode) VALUES(${conversationID},${owned.projectID},${owned.ticketID},${owned.userID},'plan')`;
    await db.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload) VALUES(${entryID},${conversationID},1,'requirement','project-agent','plan','Proposal',${JSON.stringify(payload)}::jsonb)`;
    await process.start();
    const cookie = await process.signIn();
    const session = (await authenticatedBootstrap(process.base, { cookie })) as {
      session: { user: { id: string } };
    };
    const actor = session.session.user.id;
    const read = () =>
      serverCall(
        callFactoryFunction(process.base, "getTicketDetail", [owned.ticketID], { cookie }),
      );
    expect((await read()).proposal).toMatchObject({ id: entryID });
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${actor},'product-contributor',${actor})`;
    await db.client`DELETE FROM kabiro.administrator WHERE user_id=${actor}`;
    expect((await read()).proposal).toBeNull();
    await db.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${owned.projectID} AND user_id=${actor}`;
    expect((await read()).proposal).toMatchObject({ id: entryID });
  } finally {
    await db.client.end();
    await process.dispose();
  }
}, 60000);

test("weighted indexed research finds current specs, typos, references and relations without scope leakage", async () => {
  const process = await factoryProcess();
  const db = process.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const epic = crypto.randomUUID();
    expect(
      (await searchResearch(db, owned.projectID, owned.userID, "bounded local check")).some(
        (hit) => hit.id === owned.ticketID,
      ),
    ).toBe(true);
    expect(
      (await readResearch(db, owned.projectID, owned.userID, "ticket", owned.ticketID)).body,
    ).toContain("bounded local check");
    await db.client`INSERT INTO kabiro.epic(id,project_id,title,description,created_by) VALUES(${epic},${owned.projectID},'Invoice workflow','Rechnungen exportieren',${owned.userID})`;
    await db.client`UPDATE kabiro.ticket SET title='Invoice export',description='Rechnungen exportieren',epic_id=${epic} WHERE id=${owned.ticketID}`;
    const canonical = canonicalRequirementContent({
      summary: "CSV export supports Unicode customers",
      acceptanceCriteria: ["UTF8 exports preserve names"],
      nonGoals: [],
    });
    const document = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket_document_revision(id,ticket_id,ordinal,title,description,canonical_content,content_digest,requirement_revision_id,input_digest,created_by)
      VALUES(${document},${owned.ticketID},1,'Invoice export','',${canonical},${createHash("sha256").update(canonical).digest("hex")},${owned.revisionID},${"a".repeat(64)},${owned.userID})`;
    expect(
      (await searchResearch(db, owned.projectID, owned.userID, "bounded local check")).some(
        (hit) => hit.id === owned.ticketID,
      ),
    ).toBe(false);
    for (const query of [
      "Invoice export",
      "Invocie export",
      `TCK-${owned.ticketID.replaceAll("-", "").slice(0, 6)}`,
      "Unicode",
      "Rechnungen",
    ]) {
      const start = performance.now();
      const hits = await searchResearch(db, owned.projectID, owned.userID, query);
      expect(hits.some((hit) => hit.id === owned.ticketID)).toBe(true);
      console.log(
        JSON.stringify({
          query,
          databaseMs: Math.round(performance.now() - start),
          source: owned.ticketID,
        }),
      );
    }
    expect((await searchResearch(db, owned.projectID, owned.userID, "Invoice export"))[0]?.id).toBe(
      owned.ticketID,
    );
    const read = await readResearch(db, owned.projectID, owned.userID, "ticket", owned.ticketID);
    expect(read.body).toContain("Unicode");
    const wikiID = crypto.randomUUID();
    const longBody = `${"Background context. ".repeat(1100)}Unique late permission boundary.`;
    await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by) VALUES(${wikiID},${owned.projectID},'permissions','Permissions',${longBody},${longBody},${"b".repeat(40)},${owned.userID})`;
    const longHit = (
      await searchResearch(db, owned.projectID, owned.userID, "Unique late permission")
    )[0];
    expect(longHit?.excerpt).toContain("Unique late permission");
    const firstPage = await readResearch(db, owned.projectID, owned.userID, "knowledge", wikiID);
    expect(firstPage.body.length).toBe(16000);
    expect(firstPage.nextOffset).toBe(16000);
    const finalPage = await readResearch(
      db,
      owned.projectID,
      owned.userID,
      "knowledge",
      wikiID,
      firstPage.nextOffset ?? 0,
      firstPage.version,
    );
    expect(firstPage.body + finalPage.body).toBe(longBody);
    expect(finalPage.nextOffset).toBeNull();
    await db.client`UPDATE kabiro.knowledge_page SET version=version+1 WHERE id=${wikiID}`;
    await expect(
      readResearch(
        db,
        owned.projectID,
        owned.userID,
        "knowledge",
        wikiID,
        16000,
        firstPage.version,
      ),
    ).rejects.toThrow("changed");
    expect(read.relationships.find((item) => item.id === epic)?.relationship).toBe("parent-epic");
    const prerequisite = crypto.randomUUID(),
      dependent = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by)
      VALUES(${prerequisite},${owned.projectID},'Prepare export','',${owned.userID}),
        (${dependent},${owned.projectID},'Deliver export','',${owned.userID})`;
    await db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by)
      VALUES(${owned.projectID},${dependent},${prerequisite},${owned.userID})`;
    expect(
      (await readResearch(db, owned.projectID, owned.userID, "ticket", dependent)).relationships,
    ).toContainEqual({
      source: "ticket",
      id: prerequisite,
      label: "Prepare export",
      relationship: "prerequisite",
    });
    expect(
      (await readResearch(db, owned.projectID, owned.userID, "ticket", prerequisite)).relationships,
    ).toContainEqual({
      source: "ticket",
      id: dependent,
      label: "Deliver export",
      relationship: "dependent",
    });
    expect(
      (await readResearch(db, owned.projectID, owned.userID, "epic", epic)).relationships[0]?.id,
    ).toBe(owned.ticketID);
    for (const kind of ["requirement", "document"] as const) {
      for (const [ordinal, summary] of [
        [1, `Obsolete apricot ${kind} mandate`],
        [2, `Current blueberry ${kind} mandate`],
      ] as const) {
        await appendTicketAuthoringIn(db.db, {
          ticketId: dependent,
          createdBy: owned.userID,
          title: "Deliver export",
          description: "",
          canonicalContent: canonicalRequirementContent({
            summary,
            acceptanceCriteria: ["Preserve the saved authoring"],
            nonGoals: [],
          }),
          ...(kind === "requirement"
            ? { requirement: { id: crypto.randomUUID(), ordinal } }
            : {
                document: {
                  id: crypto.randomUUID(),
                  ordinal,
                  requirementRevisionId: null,
                  inputDigest: "c".repeat(64),
                  authorKind: "human" as const,
                },
              }),
        });
      }
      expect(
        (await searchResearch(db, owned.projectID, owned.userID, "apricot", "ticket")).some(
          (hit) => hit.id === dependent,
        ),
      ).toBe(false);
      expect(
        (await searchResearch(db, owned.projectID, owned.userID, "blueberry", "ticket")).filter(
          (hit) => hit.id === dependent,
        ),
      ).toHaveLength(1);
      const current = await readResearch(db, owned.projectID, owned.userID, "ticket", dependent);
      expect(current.body).toContain(`Current blueberry ${kind} mandate`);
      expect(current.body).not.toContain("apricot");
    }
    const childID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.knowledge_page(id,project_id,parent_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
      VALUES(${childID},${owned.projectID},${wikiID},'child-permissions','Child permissions','Retained child','Retained child',${"b".repeat(40)},${owned.userID})`;
    expect(
      (await readResearch(db, owned.projectID, owned.userID, "knowledge", wikiID)).relationships,
    ).toContainEqual({
      source: "knowledge",
      id: childID,
      label: "Child permissions",
      relationship: "child-page",
    });
    expect(
      (await readResearch(db, owned.projectID, owned.userID, "knowledge", childID)).relationships,
    ).toContainEqual({
      source: "knowledge",
      id: wikiID,
      label: "Permissions",
      relationship: "parent-page",
    });
    expect(await searchResearch(db, owned.projectID, owned.userID, "' | & ! <script> ;")).toEqual(
      [],
    );
    await db.client`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${owned.ticketID}`;
    expect(
      (await searchResearch(db, owned.projectID, owned.userID, "Unicode")).some(
        (hit) => hit.id === owned.ticketID,
      ),
    ).toBe(false);
    await expect(
      readResearch(db, owned.projectID, owned.userID, "ticket", owned.ticketID),
    ).rejects.toThrow("unavailable");
    const stranger = crypto.randomUUID();
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${stranger},'Stranger',${`${stranger}@test.local`})`;
    await expect(searchResearch(db, owned.projectID, stranger, "Invoice")).rejects.toThrow(
      "Project not found",
    );
  } finally {
    await db.client.end();
    await process.dispose();
  }
}, 60000);

test("exact-commit code reads share caches, reject secrets and recheck developer access", async () => {
  const process = await factoryProcess();
  const db = process.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const sha = "b".repeat(40),
      blob = "c".repeat(40),
      contractBlob = "d".repeat(40),
      lockBlob = "e".repeat(40),
      dockerBlob = "f".repeat(40),
      astroBlob = "a".repeat(40);
    const astroPath = "apps/web/src/pages/forms-preview/drafts/[version].astro";
    const astro = "---\nconst version = Astro.params.version;\n---\n<h1>{version}</h1>";
    const lockfile = `lockfileVersion: '9.0'\nastro: 7.0.6\n${"package: dependency\n".repeat(24000)}`;
    const dockerfile = "FROM node:24\nWORKDIR /workspace/project\nRUN corepack enable\n";
    const contract = JSON.stringify(
      {
        version: 1,
        primaryApp: "website",
        apps: [
          {
            id: "website",
            label: "Website",
            command: ["pnpm", "dev"],
            port: 4321,
            healthPath: "/health",
          },
          {
            id: "forms-api",
            label: "Forms API",
            command: ["pnpm", "forms:api"],
            port: 3001,
            healthPath: "/ready",
          },
          {
            id: "forms-admin",
            label: "Forms editor",
            command: ["pnpm", "forms:admin"],
            port: 3002,
            healthPath: "/",
          },
          {
            id: "forms-web",
            label: "Forms Web",
            command: ["pnpm", "forms:web"],
            port: 4323,
            healthPath: "/health",
          },
        ],
      },
      null,
      2,
    );
    let inventories = 0,
      reads = 0;
    const api = "https://forge.test/api/v1";
    const owner = "factory";
    await db.client`UPDATE kabiro.project SET repository_url=${`${new URL(api).origin}/${owner}/owned-code.git`} WHERE id=${owned.projectID}`;
    const previous = ["KABIRO_FORGEJO_API_URL", "KABIRO_FORGEJO_OWNER", "KABIRO_FORGEJO_TOKEN"].map(
      (key) => [key, Bun.env[key]] as const,
    );
    Bun.env["KABIRO_FORGEJO_API_URL"] = api;
    Bun.env["KABIRO_FORGEJO_OWNER"] = owner;
    Bun.env["KABIRO_FORGEJO_TOKEN"] = "owned-test-token";
    const controller = createKnowledgeController(db, {
      getDefaultBranch: async () => ({ name: "main", headSha: sha }),
      listFiles: async () => {
        inventories++;
        return [
          { path: "src/index.ts", sha: blob, size: 45 },
          { path: ".env.local", sha: blob, size: 45 },
          { path: "secrets.json", sha: blob, size: 45 },
          { path: ".kabiro/system.json", sha: contractBlob, size: contract.length },
          { path: ".kabiro/assignment.json", sha: blob, size: 45 },
          { path: "nested/.kabiro/system.json", sha: blob, size: 45 },
          { path: "pnpm-lock.yaml", sha: lockBlob, size: Buffer.byteLength(lockfile) },
          { path: ".devcontainer/Dockerfile", sha: dockerBlob, size: dockerfile.length },
          { path: astroPath, sha: astroBlob, size: astro.length },
          { path: "nested/.kabiro/private.astro", sha: astroBlob, size: astro.length },
        ];
      },
      getFileInfo: async (_repository, path) => {
        reads++;
        if (path === ".kabiro/system.json") return { sha: contractBlob, content: contract };
        if (path === "pnpm-lock.yaml") return { sha: lockBlob, content: lockfile };
        if (path === ".devcontainer/Dockerfile") return { sha: dockerBlob, content: dockerfile };
        if (path === astroPath) return { sha: astroBlob, content: astro };
        return { sha: blob, content: "export const answer = 42;\nconsole.log(answer);" };
      },
    });
    for (const [key, value] of previous) {
      if (value === undefined) delete Bun.env[key];
      else Bun.env[key] = value;
    }
    const paths = await controller.codePaths(owned.projectID, "src", owned.userID);
    expect(paths.paths).toEqual(["src/index.ts", astroPath]);
    const value = { commitSha: sha, path: "src/index.ts", startLine: 1, lineCount: 1 };
    const [first, second] = await Promise.all([
      controller.code(owned.projectID, value, owned.userID),
      controller.code(owned.projectID, value, owned.userID),
    ]);
    expect(first).toEqual(second);
    expect(first.body).toContain("1: export");
    expect(first.truncated).toBe(true);
    expect(reads).toBe(1);
    expect(inventories).toBe(1);
    expect(
      await controller.codePaths(owned.projectID, "system.json", owned.userID, sha),
    ).toMatchObject({
      commitSha: sha,
      paths: [".kabiro/system.json"],
    });
    const contractInput = { ...value, path: ".kabiro/system.json", lineCount: 160 };
    const declared = await controller.code(owned.projectID, contractInput, owned.userID);
    for (const app of ["Website", "Forms API", "Forms editor", "Forms Web"])
      expect(declared.body).toContain(app);
    expect(declared.commitSha).toBe(sha);
    expect(declared.url).toContain(`/${sha}/.kabiro/system.json`);
    expect(reads).toBe(2);
    expect(
      await controller.codePaths(owned.projectID, "pnpm-lock.yaml Dockerfile", owned.userID, sha),
    ).toMatchObject({
      commitSha: sha,
      paths: ["pnpm-lock.yaml", ".devcontainer/Dockerfile"],
      truncated: false,
    });
    const locked = await controller.code(
      owned.projectID,
      { ...value, path: "pnpm-lock.yaml", lineCount: 2 },
      owned.userID,
    );
    expect(locked.body).toBe("1: lockfileVersion: '9.0'\n2: astro: 7.0.6");
    expect(locked).toMatchObject({ truncated: true, nextStartLine: 3 });
    const lockPage = await controller.code(
      owned.projectID,
      { ...value, path: "pnpm-lock.yaml", startLine: 3 },
      owned.userID,
    );
    expect(lockPage.body).toBe("3: package: dependency");
    expect(
      (
        await controller.code(
          owned.projectID,
          { ...value, path: ".devcontainer/Dockerfile" },
          owned.userID,
        )
      ).body,
    ).toBe("1: FROM node:24");
    expect(reads).toBe(4);
    expect(
      await controller.codePaths(owned.projectID, "apps/web/src/pages", owned.userID, sha),
    ).toEqual({ commitSha: sha, paths: [astroPath], truncated: false });
    const astroInput = { ...value, path: astroPath, lineCount: 80 };
    const page = await controller.code(owned.projectID, astroInput, owned.userID);
    expect(page.body).toContain("2: const version = Astro.params.version;");
    expect(page.commitSha).toBe(sha);
    expect(page.url).toContain(
      `/${sha}/apps/web/src/pages/forms-preview/drafts/%5Bversion%5D.astro`,
    );
    expect(page.truncated).toBe(false);
    expect(reads).toBe(5);
    expect(inventories).toBe(1);
    for (const path of [
      ".env.local",
      "secrets.json",
      "../src/index.ts",
      ".kabiro/assignment.json",
      "nested/.kabiro/system.json",
      "nested/.kabiro/private.astro",
    ])
      await expect(
        controller.code(owned.projectID, { ...value, path }, owned.userID),
      ).rejects.toThrow("unavailable");
    await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    await expect(controller.code(owned.projectID, value, owned.userID)).rejects.toThrow(
      "Developer access required",
    );
    await expect(controller.code(owned.projectID, contractInput, owned.userID)).rejects.toThrow(
      "Developer access required",
    );
    await expect(
      controller.codePaths(owned.projectID, "system.json", owned.userID, sha),
    ).rejects.toThrow("Developer access required");
    await expect(
      controller.codePaths(owned.projectID, "pnpm-lock.yaml Dockerfile", owned.userID, sha),
    ).rejects.toThrow("Developer access required");
    await expect(
      controller.code(owned.projectID, { ...value, path: "pnpm-lock.yaml" }, owned.userID),
    ).rejects.toThrow("Developer access required");
    await expect(controller.code(owned.projectID, astroInput, owned.userID)).rejects.toThrow(
      "Developer access required",
    );
  } finally {
    await db.client.end();
    await process.dispose();
  }
}, 60000);

test("Epic confirmation is atomic, versioned and replayable; converts intent and starts no work", async () => {
  const process = await factoryProcess();
  const db = process.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const origin = crypto.randomUUID(),
      entryID = crypto.randomUUID(),
      conversationID = crypto.randomUUID();
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by) VALUES(${origin},${owned.projectID},'Complete invoice workflow','ready',${owned.userID})`;
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode) VALUES(${conversationID},${owned.projectID},${origin},${owned.userID},'plan')`;
    const requirement = {
      summary: "Export invoices",
      acceptanceCriteria: ["A contributor downloads invoices"],
      nonGoals: [],
    };
    const proposal: EpicProposal = {
      epic: { title: "Invoice workflow", description: "Manage invoicing" },
      members: [
        {
          key: "reuse",
          existingTicketId: owned.ticketID,
          expectedVersion: 1,
          title: "Existing delivery",
          description: "Retained",
          requirement,
          dependsOn: [],
        },
        {
          key: "export",
          existingTicketId: null,
          expectedVersion: null,
          title: "Export invoice",
          description: "Create export",
          requirement,
          dependsOn: ["reuse"],
        },
      ],
    };
    await db.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload)
      VALUES(${entryID},${conversationID},1,'requirement','project-agent','plan','Review proposed work',${JSON.stringify({ epicProposal: proposal, base: { id: origin, version: 1, documentId: null, revisionId: null } })}::jsonb)`;
    const confirm = createEpicConfirmation(db);
    const input = { commandId: crypto.randomUUID(), proposal };
    const active = await createAgentTurnStore(db).admit(
      {
        kind: "project-message",
        commandId: crypto.randomUUID(),
        projectId: owned.projectID,
        ticketId: origin,
        conversationId: conversationID,
        createdBy: owned.userID,
        text: "Clarify",
      },
      { mode: "plan", conversationVersion: 1, modelId: "owned-model" },
    );
    await expect(confirm(owned.projectID, entryID, owned.userID, input)).rejects.toThrow(
      "current clarification",
    );
    await db.client`UPDATE kabiro.agent_turn SET state='failed' WHERE id=${active.turn.id}`;
    await expect(
      confirm(owned.projectID, entryID, owned.userID, {
        ...input,
        proposal: {
          ...proposal,
          members: proposal.members.map((member) => ({
            ...member,
            dependsOn: member.key === "reuse" ? ["export"] : ["reuse"],
          })),
        },
      }),
    ).rejects.toThrow("cannot cycle");
    await expect(confirm(crypto.randomUUID(), entryID, owned.userID, input)).rejects.toThrow(
      "Project not found",
    );
    await db.client`UPDATE kabiro.ticket SET version=2 WHERE id=${origin}`;
    await expect(confirm(owned.projectID, entryID, owned.userID, input)).rejects.toThrow(
      "originating Ticket changed",
    );
    await db.client`UPDATE kabiro.ticket SET version=1 WHERE id=${origin}`;
    await expect(
      confirm(owned.projectID, entryID, owned.userID, {
        ...input,
        proposal: {
          ...proposal,
          members: proposal.members.map((member) =>
            member.existingTicketId ? { ...member, expectedVersion: 99 } : member,
          ),
        },
      }),
    ).rejects.toThrow("changed");
    expect(
      (await db.client`SELECT id FROM kabiro.epic WHERE project_id=${owned.projectID}`).length,
    ).toBe(0);
    const [a, b] = await Promise.all([
      confirm(owned.projectID, entryID, owned.userID, input),
      confirm(owned.projectID, entryID, owned.userID, input),
    ]);
    expect(a).toEqual(b);
    expect(a).toEqual({
      epicId: proposalIdentity(entryID, "epic"),
      ticketIds: [owned.ticketID, proposalIdentity(entryID, "export")],
    });
    const [authored] = await db.client`
      SELECT revision.id AS "revisionID",revision.ordinal AS "revisionOrdinal",
        revision.canonical_content AS canonical,revision.content_digest AS "contentDigest",
        revision.created_by AS "revisionAuthor",document.id AS "documentID",
        document.ordinal AS "documentOrdinal",document.title,document.description,
        document.canonical_content AS "documentCanonical",document.content_digest AS "documentDigest",
        document.input_digest AS "inputDigest",document.created_by AS "documentAuthor",
        document.author_kind AS "authorKind",document.proposal_entry_id AS "proposalEntryID"
      FROM kabiro.requirement_revision revision JOIN kabiro.ticket_document_revision document
        ON document.requirement_revision_id=revision.id WHERE revision.ticket_id=${proposalIdentity(entryID, "export")}`;
    const canonical = canonicalRequirementContent(requirement);
    expect(authored).toEqual({
      revisionID: proposalIdentity(entryID, "export:revision"),
      revisionOrdinal: 1,
      canonical,
      contentDigest: createHash("sha256").update(canonical).digest("hex"),
      revisionAuthor: owned.userID,
      documentID: proposalIdentity(entryID, "export:document"),
      documentOrdinal: 1,
      title: "Export invoice",
      description: "Create export",
      documentCanonical: canonical,
      documentDigest: createHash("sha256").update(canonical).digest("hex"),
      inputDigest: createHash("sha256").update(JSON.stringify(proposal)).digest("hex"),
      documentAuthor: owned.userID,
      authorKind: "ai",
      proposalEntryID: null,
    });
    expect(
      await db.client`SELECT id FROM kabiro.requirement_approval WHERE ticket_id=${proposalIdentity(entryID, "export")}`,
    ).toHaveLength(0);
    const [state] =
      await db.client`SELECT converted_to_epic_id FROM kabiro.ticket WHERE id=${origin}`;
    expect(state?.["converted_to_epic_id"]).toBe(a.epicId);
    const [newTicket] =
      await db.client`SELECT state,title FROM kabiro.ticket WHERE id=${fixtureValue(a.ticketIds[1], "a.ticketIds[1]")}`;
    expect(newTicket).toMatchObject({ state: "ready", title: "Export invoice" });
    expect(
      (await db.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${owned.projectID}`)
        .length,
    ).toBe(1);
    expect(
      (await db.client`SELECT title FROM kabiro.ticket WHERE id=${owned.ticketID}`)[0]?.["title"],
    ).toBe("Owned Build regression");
    expect(
      (await db.client`SELECT id FROM kabiro.change WHERE project_id=${owned.projectID}`).length,
    ).toBe(1);
    await expect(
      confirm(owned.projectID, entryID, owned.userID, {
        ...input,
        proposal: { ...proposal, epic: { ...proposal.epic, title: "Collision" } },
      }),
    ).rejects.toThrow("another decision");
    await expect(
      (async () => {
        await db.client`UPDATE kabiro.audit_event SET payload='{}' WHERE id=${input.commandId} AND kind='tickets.epic_confirmation'`;
      })(),
    ).rejects.toThrow("immutable");
  } finally {
    await db.client.end();
    await process.dispose();
  }
}, 60000);

test("Epic confirmation keeps an implemented origin and its admitted scope without starting member work", async () => {
  const process = await factoryProcess();
  const db = process.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const conversationID = crypto.randomUUID(),
      entryID = crypto.randomUUID();
    const requirement = {
      summary: "Invoice work",
      acceptanceCriteria: ["Observable invoice outcome"],
      nonGoals: [],
    };
    const proposal: EpicProposal = {
      epic: { title: "Invoice workflow", description: "Follow-on invoice work" },
      members: [
        {
          key: "original",
          existingTicketId: owned.ticketID,
          expectedVersion: 1,
          title: "Proposed rename ignored",
          description: "Ignored reuse",
          requirement,
          dependsOn: [],
        },
        {
          key: "follow-on",
          existingTicketId: null,
          expectedVersion: null,
          title: "Download invoices",
          description: "New outcome",
          requirement,
          dependsOn: ["original"],
        },
      ],
    };
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode) VALUES(${conversationID},${owned.projectID},${owned.ticketID},${owned.userID},'plan')`;
    await db.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload) VALUES(${entryID},${conversationID},1,'requirement','project-agent','plan','Review proposed work',${JSON.stringify({ epicProposal: proposal, base: { id: owned.ticketID, version: 1, documentId: null, revisionId: owned.revisionID } })}::jsonb)`;
    const result = await createEpicConfirmation(db)(owned.projectID, entryID, owned.userID, {
      commandId: crypto.randomUUID(),
      proposal,
    });
    const [origin] =
      await db.client`SELECT title,epic_id,converted_to_epic_id FROM kabiro.ticket WHERE id=${owned.ticketID}`;
    expect(origin).toMatchObject({
      title: "Owned Build regression",
      epic_id: result.epicId,
      converted_to_epic_id: null,
    });
    expect(result.ticketIds[0]).toBe(owned.ticketID);
    expect(
      (
        await db.client`SELECT approval.requirement_revision_id FROM kabiro.change change JOIN kabiro.requirement_approval approval ON approval.id=change.requirement_approval_id WHERE change.id=${owned.changeID}`
      )[0]?.["requirement_revision_id"],
    ).toBe(owned.revisionID);
    expect(
      await db.client`SELECT id FROM kabiro.requirement_revision WHERE ticket_id=${owned.ticketID}`,
    ).toHaveLength(1);
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${owned.projectID}`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT id FROM kabiro.change WHERE project_id=${owned.projectID}`,
    ).toHaveLength(1);
  } finally {
    await db.client.end();
    await process.dispose();
  }
}, 60000);

test("draft Epic confirmation remains personal and handles an empty reused-Ticket set", async () => {
  const process = await factoryProcess();
  const db = process.connect();
  try {
    const owned = await fixture(undefined, undefined, db);
    const otherID = crypto.randomUUID();
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${otherID},'Other contributor',${`${otherID}@test.local`})`;
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${owned.projectID},${otherID},'developer',${owned.userID})`;
    const conversationID = crypto.randomUUID();
    const entryID = crypto.randomUUID();
    const proposal: EpicProposal = {
      epic: { title: "Manual draft decision", description: "Retain explicit confirmation" },
      members: ["new", "followup"].map((key) => ({
        key,
        existingTicketId: null,
        expectedVersion: null,
        title: `New saved intent ${key}`,
        description: "No inference or approval",
        requirement: {
          summary: "Manual requirements",
          acceptanceCriteria: ["Retain the author"],
          nonGoals: [],
        },
        dependsOn: key === "followup" ? ["new"] : [],
      })),
    };
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by,mode)
      VALUES(${conversationID},${owned.projectID},${owned.userID},'plan')`;
    await db.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload)
      VALUES(${entryID},${conversationID},1,'requirement','project-agent','plan','Review',${JSON.stringify({ epicProposal: proposal })}::jsonb)`;
    const confirm = createEpicConfirmation(db);
    const input = { commandId: crypto.randomUUID(), proposal };
    await expect(confirm(owned.projectID, entryID, otherID, input)).rejects.toMatchObject({
      code: "not-found",
    });
    const saved = await confirm(owned.projectID, entryID, owned.userID, input);
    expect(saved).toEqual({
      epicId: proposalIdentity(entryID, "epic"),
      ticketIds: [proposalIdentity(entryID, "new"), proposalIdentity(entryID, "followup")],
    });
    expect(await confirm(owned.projectID, entryID, owned.userID, input)).toEqual(saved);
    await expect(confirm(owned.projectID, entryID, otherID, input)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE conversation_id=${conversationID}`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT id FROM kabiro.requirement_approval WHERE ticket_id=ANY(${saved.ticketIds}::uuid[])`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT id FROM kabiro.change WHERE ticket_id=ANY(${saved.ticketIds}::uuid[])`,
    ).toHaveLength(0);
  } finally {
    await db.client.end();
    await process.dispose();
  }
}, 60000);
