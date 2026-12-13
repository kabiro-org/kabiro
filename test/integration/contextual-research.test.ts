import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendTicketAuthoringIn } from "#db/ticket-authoring";
import type { EpicProposal } from "#domain/conversation";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  buildKnowledgeContext,
  createChangeAdmission,
} from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createEpicConfirmation } from "../../apps/kabiro/src/agents/orchestrator/epic-confirmation";
import {
  projectResearchTools,
  readResearch,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { createKnowledgeController } from "../../apps/kabiro/src/planning/knowledge/controller";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { authenticatedBootstrap, callKabiroFunction } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const must = <T>(v: T | undefined, label = "fixture") => fixtureValue(v, label);
const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

async function withResearchDb<T>(
  run: (ctx: {
    proc: Awaited<ReturnType<typeof kabiroProcess>>;
    db: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    o: Awaited<ReturnType<typeof fixture>>;
  }) => Promise<T>,
) {
  return withOwnedResource(kabiroProcess, async (proc) => {
    const db = proc.connect();
    try {
      return await run({ proc, db, o: await fixture(undefined, undefined, db) });
    } finally {
      await db.client.end();
    }
  });
}

async function seedKnowledgePage(
  client: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>["client"],
  opts: {
    id?: string;
    projectId: string;
    userId: string;
    slug: string;
    title: string;
    body: string;
    generatedBody?: string;
    sha?: string;
    state?: "active" | "archived";
    parentId?: string | null;
  },
) {
  const id = opts.id ?? crypto.randomUUID();
  await client`INSERT INTO kabiro.knowledge_page(id,project_id,parent_id,slug,title,current_body,generated_body,source_commit_sha,state,created_by)
    VALUES(${id},${opts.projectId},${opts.parentId ?? null},${opts.slug},${opts.title},${opts.body},${opts.generatedBody ?? opts.body},${opts.sha ?? "a".repeat(40)},${opts.state ?? "active"},${opts.userId})`;
  return id;
}

test("Ticket detail hides unconfirmed code-derived proposals from Contributors after downgrade", async () => {
  await withResearchDb(async ({ proc, db, o }) => {
    const [convID, entryID] = [crypto.randomUUID(), crypto.randomUUID()];
    const payload = {
      visibility: "developer",
      ticket: { title: "Private code-derived proposal", description: "Code-derived finding" },
      base: { id: o.ticketID, version: 1, documentId: null, revisionId: o.revisionID },
      requirement: {
        summary: "Code-derived private finding",
        acceptanceCriteria: ["Private code detail"],
        nonGoals: [],
      },
    };
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode) VALUES(${convID},${o.projectID},${o.ticketID},${o.userID},'plan')`;
    await db.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload) VALUES(${entryID},${convID},1,'requirement','project-agent','plan','Proposal',${JSON.stringify(payload)}::jsonb)`;
    await proc.start();
    const cookie = await proc.signIn();
    const actor = (
      (await authenticatedBootstrap(proc.base, { cookie })) as { session: { user: { id: string } } }
    ).session.user.id;
    const read = () =>
      serverCall(callKabiroFunction(proc.base, "getTicketDetail", [o.ticketID], { cookie }));
    expect((await read()).proposal).toMatchObject({ id: entryID });
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${o.projectID},${actor},'product-contributor',${actor})`;
    await db.client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${actor}`;
    expect((await read()).proposal).toBeNull();
    await db.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${o.projectID} AND user_id=${actor}`;
    expect((await read()).proposal).toMatchObject({ id: entryID });
  });
}, 60_000);

test("weighted indexed research finds current specs, typos, references and relations without scope leakage", async () => {
  await withResearchDb(async ({ db, o }) => {
    const search = (q: string, src?: "ticket" | "knowledge" | "epic") =>
      searchResearch(db, o.projectID, o.userID, q, src);
    const read = (src: "ticket" | "knowledge" | "epic", id: string, off?: number, ver?: number) =>
      readResearch(db, o.projectID, o.userID, src, id, off, ver);
    const epic = crypto.randomUUID();
    expect((await search("bounded local check")).some((h) => h.id === o.ticketID)).toBe(true);
    expect((await read("ticket", o.ticketID)).body).toContain("bounded local check");
    await db.client`INSERT INTO kabiro.epic(id,project_id,title,description,created_by) VALUES(${epic},${o.projectID},'Invoice workflow','Rechnungen exportieren',${o.userID})`;
    await db.client`UPDATE kabiro.ticket SET title='Invoice export',description='Rechnungen exportieren',epic_id=${epic} WHERE id=${o.ticketID}`;
    const canonical = canonicalRequirementContent({
      summary: "CSV export supports Unicode customers",
      acceptanceCriteria: ["UTF8 exports preserve names"],
      nonGoals: [],
    });
    await db.client`INSERT INTO kabiro.ticket_revision(id,ticket_id,kind,ordinal,canonical_content,content_digest,requirement_revision_id,meta,created_by)
      VALUES(${crypto.randomUUID()},${o.ticketID},'document',1,${canonical},${sha256(canonical)},${o.revisionID},${JSON.stringify({ title: "Invoice export", description: "", inputDigest: "a".repeat(64) })}::jsonb,${o.userID})`;
    expect((await search("bounded local check")).some((h) => h.id === o.ticketID)).toBe(false);
    for (const query of [
      "Invoice export",
      "Invocie export",
      `TCK-${o.ticketID.replaceAll("-", "").slice(0, 6)}`,
      "Unicode",
      "Rechnungen",
    ]) {
      const start = performance.now();
      expect((await search(query)).some((h) => h.id === o.ticketID)).toBe(true);
      console.log(
        JSON.stringify({
          query,
          databaseMs: Math.round(performance.now() - start),
          source: o.ticketID,
        }),
      );
    }
    expect((await search("Invoice export"))[0]?.id).toBe(o.ticketID);
    const ticketRead = await read("ticket", o.ticketID);
    expect(ticketRead.body).toContain("Unicode");

    const longBody = `${"Background context. ".repeat(1100)}Unique late permission boundary.`;
    const wikiID = await seedKnowledgePage(db.client, {
      projectId: o.projectID,
      userId: o.userID,
      slug: "permissions",
      title: "Permissions",
      body: longBody,
      sha: "b".repeat(40),
    });
    expect((await search("Unique late permission"))[0]?.excerpt).toContain(
      "Unique late permission",
    );
    const first = await read("knowledge", wikiID);
    expect([first.body.length, first.nextOffset]).toEqual([16000, 16000]);
    const final = await read("knowledge", wikiID, first.nextOffset ?? 0, first.version);
    expect(first.body + final.body).toBe(longBody);
    expect(final.nextOffset).toBeNull();
    await db.client`UPDATE kabiro.knowledge_page SET version=version+1 WHERE id=${wikiID}`;
    await expect(read("knowledge", wikiID, 16000, first.version)).rejects.toThrow("changed");
    expect(ticketRead.relationships.find((i) => i.id === epic)?.relationship).toBe("parent-epic");

    const [prereq, dep] = [crypto.randomUUID(), crypto.randomUUID()];
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,description,created_by) VALUES(${prereq},${o.projectID},'Prepare export','',${o.userID}),(${dep},${o.projectID},'Deliver export','',${o.userID})`;
    await db.client`INSERT INTO kabiro.ticket_dependency(project_id,ticket_id,prerequisite_id,created_by) VALUES(${o.projectID},${dep},${prereq},${o.userID})`;
    expect((await read("ticket", dep)).relationships).toContainEqual({
      source: "ticket",
      id: prereq,
      label: "Prepare export",
      relationship: "prerequisite",
    });
    expect((await read("ticket", prereq)).relationships).toContainEqual({
      source: "ticket",
      id: dep,
      label: "Deliver export",
      relationship: "dependent",
    });
    expect((await read("epic", epic)).relationships[0]?.id).toBe(o.ticketID);

    for (const kind of ["requirement", "document"] as const) {
      for (const [ordinal, summary] of [
        [1, `Obsolete apricot ${kind} mandate`],
        [2, `Current blueberry ${kind} mandate`],
      ] as const)
        await appendTicketAuthoringIn(db.db, {
          ticketId: dep,
          createdBy: o.userID,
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
      expect((await search("apricot", "ticket")).some((h) => h.id === dep)).toBe(false);
      expect((await search("blueberry", "ticket")).filter((h) => h.id === dep)).toHaveLength(1);
      const cur = await read("ticket", dep);
      expect(cur.body).toContain(`Current blueberry ${kind} mandate`);
      expect(cur.body).not.toContain("apricot");
    }

    const childID = await seedKnowledgePage(db.client, {
      projectId: o.projectID,
      userId: o.userID,
      parentId: wikiID,
      slug: "child-permissions",
      title: "Child permissions",
      body: "Retained child",
      sha: "b".repeat(40),
    });
    expect((await read("knowledge", wikiID)).relationships).toContainEqual({
      source: "knowledge",
      id: childID,
      label: "Child permissions",
      relationship: "child-page",
    });
    expect((await read("knowledge", childID)).relationships).toContainEqual({
      source: "knowledge",
      id: wikiID,
      label: "Permissions",
      relationship: "parent-page",
    });
    expect(await search("' | & ! <script> ;")).toEqual([]);
    await db.client`UPDATE kabiro.ticket SET trashed_at=now() WHERE id=${o.ticketID}`;
    expect((await search("Unicode")).some((h) => h.id === o.ticketID)).toBe(false);
    await expect(read("ticket", o.ticketID)).rejects.toThrow("unavailable");
    const stranger = crypto.randomUUID();
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${stranger},'Stranger',${`${stranger}@test.local`})`;
    await expect(searchResearch(db, o.projectID, stranger, "Invoice")).rejects.toThrow(
      "Project not found",
    );
  });
}, 60_000);

test("exact-commit code reads share caches, reject secrets and recheck developer access", async () => {
  await withResearchDb(async ({ db, o }) => {
    const [sha, blob, contractBlob, lockBlob, dockerBlob, astroBlob] = [
      "b",
      "c",
      "d",
      "e",
      "f",
      "a",
    ].map((c) => c.repeat(40)) as [string, string, string, string, string, string];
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
    let inventories = 0;
    let reads = 0;
    const api = "https://forge.test/api/v1";
    const owner = "kabiro";
    await db.client`UPDATE kabiro.project SET repository_url=${`${new URL(api).origin}/${owner}/owned-code.git`} WHERE id=${o.projectID}`;
    const envKeys = [
      "KABIRO_FORGEJO_API_URL",
      "KABIRO_FORGEJO_OWNER",
      "KABIRO_FORGEJO_TOKEN",
    ] as const;
    const prev = envKeys.map((k) => [k, Bun.env[k]] as const);
    Bun.env["KABIRO_FORGEJO_API_URL"] = api;
    Bun.env["KABIRO_FORGEJO_OWNER"] = owner;
    Bun.env["KABIRO_FORGEJO_TOKEN"] = "owned-test-token";
    const byPath: Record<string, { sha: string; content: string }> = {
      ".kabiro/system.json": { sha: contractBlob, content: contract },
      "pnpm-lock.yaml": { sha: lockBlob, content: lockfile },
      ".devcontainer/Dockerfile": { sha: dockerBlob, content: dockerfile },
      [astroPath]: { sha: astroBlob, content: astro },
    };
    const ctrl = createKnowledgeController(db, {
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
      getFileInfo: async (_repo, path) => {
        reads++;
        return (
          byPath[path] ?? { sha: blob, content: "export const answer = 42;\nconsole.log(answer);" }
        );
      },
    });
    for (const [k, v] of prev)
      if (v === undefined) delete Bun.env[k];
      else Bun.env[k] = v;

    const readCode = (path: string, lineCount = 1, startLine = 1) =>
      ctrl.code(o.projectID, { commitSha: sha, path, startLine, lineCount }, o.userID);
    const readPaths = (q: string, ref?: string) => ctrl.codePaths(o.projectID, q, o.userID, ref);

    expect((await readPaths("src")).paths).toEqual(["src/index.ts", astroPath]);
    const [first, second] = await Promise.all([readCode("src/index.ts"), readCode("src/index.ts")]);
    expect(first).toEqual(second);
    expect(first.body).toContain("1: export");
    expect(first.truncated).toBe(true);
    expect([reads, inventories]).toEqual([1, 1]);

    expect(await readPaths("system.json", sha)).toMatchObject({
      commitSha: sha,
      paths: [".kabiro/system.json"],
    });
    const declared = await readCode(".kabiro/system.json", 160);
    for (const app of ["Website", "Forms API", "Forms editor", "Forms Web"])
      expect(declared.body).toContain(app);
    expect(declared.commitSha).toBe(sha);
    expect(declared.url).toContain(`/${sha}/.kabiro/system.json`);
    expect(reads).toBe(2);

    expect(await readPaths("pnpm-lock.yaml Dockerfile", sha)).toMatchObject({
      commitSha: sha,
      paths: ["pnpm-lock.yaml", ".devcontainer/Dockerfile"],
      truncated: false,
    });
    const locked = await readCode("pnpm-lock.yaml", 2);
    expect(locked.body).toBe("1: lockfileVersion: '9.0'\n2: astro: 7.0.6");
    expect(locked).toMatchObject({ truncated: true, nextStartLine: 3 });
    expect((await readCode("pnpm-lock.yaml", 1, 3)).body).toBe("3: package: dependency");
    expect((await readCode(".devcontainer/Dockerfile")).body).toBe("1: FROM node:24");
    expect(reads).toBe(4);

    expect(await readPaths("apps/web/src/pages", sha)).toEqual({
      commitSha: sha,
      paths: [astroPath],
      truncated: false,
    });
    const page = await readCode(astroPath, 80);
    expect(page.body).toContain("2: const version = Astro.params.version;");
    expect(page.commitSha).toBe(sha);
    expect(page.url).toContain(
      `/${sha}/apps/web/src/pages/forms-preview/drafts/%5Bversion%5D.astro`,
    );
    expect(page.truncated).toBe(false);
    expect([reads, inventories]).toEqual([5, 1]);

    for (const p of [
      ".env.local",
      "secrets.json",
      "../src/index.ts",
      ".kabiro/assignment.json",
      "nested/.kabiro/system.json",
      "nested/.kabiro/private.astro",
    ])
      await expect(readCode(p)).rejects.toThrow("unavailable");

    await db.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${o.projectID} AND user_id=${o.userID}`;
    for (const op of [
      () => readCode("src/index.ts"),
      () => readCode(".kabiro/system.json", 160),
      () => readPaths("system.json", sha),
      () => readPaths("pnpm-lock.yaml Dockerfile", sha),
      () => readCode("pnpm-lock.yaml"),
      () => readCode(astroPath, 80),
    ])
      await expect(op()).rejects.toThrow("Developer access required");
  });
}, 60_000);

test("Epic confirmation is atomic, versioned and replayable; converts intent and starts no work", async () => {
  await withResearchDb(async ({ db, o }) => {
    const [origin, entryID, convID] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    await db.client`INSERT INTO kabiro.ticket(id,project_id,title,state,created_by) VALUES(${origin},${o.projectID},'Complete invoice workflow','ready',${o.userID})`;
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode) VALUES(${convID},${o.projectID},${origin},${o.userID},'plan')`;
    const req = {
      summary: "Export invoices",
      acceptanceCriteria: ["A contributor downloads invoices"],
      nonGoals: [],
    };
    const proposal: EpicProposal = {
      epic: { title: "Invoice workflow", description: "Manage invoicing" },
      members: [
        {
          key: "reuse",
          existingTicketId: o.ticketID,
          expectedVersion: 1,
          title: "Existing delivery",
          description: "Retained",
          requirement: req,
          dependsOn: [],
        },
        {
          key: "export",
          existingTicketId: null,
          expectedVersion: null,
          title: "Export invoice",
          description: "Create export",
          requirement: req,
          dependsOn: ["reuse"],
        },
      ],
    };
    await db.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload)
      VALUES(${entryID},${convID},1,'requirement','project-agent','plan','Review proposed work',${JSON.stringify({ epicProposal: proposal, base: { id: origin, version: 1, documentId: null, revisionId: null } })}::jsonb)`;
    const confirm = createEpicConfirmation(db);
    const input = { commandId: crypto.randomUUID(), proposal };
    const active = await createAgentTurnStore(db).admit(
      {
        kind: "project-message",
        commandId: crypto.randomUUID(),
        projectId: o.projectID,
        ticketId: origin,
        conversationId: convID,
        createdBy: o.userID,
        text: "Clarify",
      },
      { mode: "plan", conversationVersion: 1, modelId: "owned-model" },
    );
    await expect(confirm(o.projectID, entryID, o.userID, input)).rejects.toThrow(
      "current clarification",
    );
    await db.client`UPDATE kabiro.agent_turn SET state='failed' WHERE id=${active.turn.id}`;
    await expect(
      confirm(o.projectID, entryID, o.userID, {
        ...input,
        proposal: {
          ...proposal,
          members: proposal.members.map((m) => ({
            ...m,
            dependsOn: m.key === "reuse" ? ["export"] : ["reuse"],
          })),
        },
      }),
    ).rejects.toThrow("cannot cycle");
    await expect(confirm(crypto.randomUUID(), entryID, o.userID, input)).rejects.toThrow(
      "Project not found",
    );
    await db.client`UPDATE kabiro.ticket SET version=2 WHERE id=${origin}`;
    await expect(confirm(o.projectID, entryID, o.userID, input)).rejects.toThrow(
      "originating Ticket changed",
    );
    await db.client`UPDATE kabiro.ticket SET version=1 WHERE id=${origin}`;
    await expect(
      confirm(o.projectID, entryID, o.userID, {
        ...input,
        proposal: {
          ...proposal,
          members: proposal.members.map((m) =>
            m.existingTicketId ? { ...m, expectedVersion: 99 } : m,
          ),
        },
      }),
    ).rejects.toThrow("changed");
    expect(
      await db.client`SELECT id FROM kabiro.epic WHERE project_id=${o.projectID}`,
    ).toHaveLength(0);

    const [a, b] = await Promise.all([
      confirm(o.projectID, entryID, o.userID, input),
      confirm(o.projectID, entryID, o.userID, input),
    ]);
    expect(a).toEqual(b);
    const exportTicketID = must(a.ticketIds[1]);
    expect(a.epicId).toMatch(/^[0-9a-f-]{36}$/);
    expect(a.ticketIds).toEqual([o.ticketID, expect.stringMatching(/^[0-9a-f-]{36}$/)]);
    const [authored] = await db.client`
      SELECT revision.id AS "revisionID",revision.ordinal AS "revisionOrdinal",revision.canonical_content AS canonical,revision.content_digest AS "contentDigest",
        revision.created_by AS "revisionAuthor",document.id AS "documentID",document.ordinal AS "documentOrdinal",document.meta->>'title' AS title,document.meta->>'description' AS description,
        document.canonical_content AS "documentCanonical",document.content_digest AS "documentDigest",document.meta->>'inputDigest' AS "inputDigest",
        document.created_by AS "documentAuthor",document.author_kind AS "authorKind",document.proposal_entry_id AS "proposalEntryID"
      FROM kabiro.ticket_revision revision JOIN kabiro.ticket_revision document ON document.requirement_revision_id=revision.id AND document.kind='document' WHERE revision.ticket_id=${exportTicketID} AND revision.kind='requirement'`;
    const canonical = canonicalRequirementContent(req);
    expect(authored).toEqual({
      revisionID: expect.stringMatching(/^[0-9a-f-]{36}$/),
      revisionOrdinal: 1,
      canonical,
      contentDigest: sha256(canonical),
      revisionAuthor: o.userID,
      documentID: expect.stringMatching(/^[0-9a-f-]{36}$/),
      documentOrdinal: 1,
      title: "Export invoice",
      description: "Create export",
      documentCanonical: canonical,
      documentDigest: sha256(canonical),
      inputDigest: sha256(JSON.stringify(proposal)),
      documentAuthor: o.userID,
      authorKind: "ai",
      proposalEntryID: null,
    });
    expect(
      await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${exportTicketID} AND approved_requirement_revision_id IS NOT NULL`,
    ).toHaveLength(0);
    expect(
      (await db.client`SELECT converted_to_epic_id FROM kabiro.ticket WHERE id=${origin}`)[0]?.[
        "converted_to_epic_id"
      ],
    ).toBe(a.epicId);
    expect(
      (await db.client`SELECT state,title FROM kabiro.ticket WHERE id=${must(a.ticketIds[1])}`)[0],
    ).toMatchObject({ state: "ready", title: "Export invoice" });
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${o.projectID}`,
    ).toHaveLength(1);
    expect(
      (await db.client`SELECT title FROM kabiro.ticket WHERE id=${o.ticketID}`)[0]?.["title"],
    ).toBe("Owned Build regression");
    expect(
      await db.client`SELECT id FROM kabiro.change WHERE project_id=${o.projectID}`,
    ).toHaveLength(1);
    await expect(
      confirm(o.projectID, entryID, o.userID, {
        ...input,
        proposal: { ...proposal, epic: { ...proposal.epic, title: "Collision" } },
      }),
    ).rejects.toThrow("another decision");
  });
}, 60_000);

test("Epic confirmation keeps an implemented origin and its admitted scope without starting member work", async () => {
  await withResearchDb(async ({ db, o }) => {
    const [convID, entryID] = [crypto.randomUUID(), crypto.randomUUID()];
    const req = {
      summary: "Invoice work",
      acceptanceCriteria: ["Observable invoice outcome"],
      nonGoals: [],
    };
    const proposal: EpicProposal = {
      epic: { title: "Invoice workflow", description: "Follow-on invoice work" },
      members: [
        {
          key: "original",
          existingTicketId: o.ticketID,
          expectedVersion: 1,
          title: "Proposed rename ignored",
          description: "Ignored reuse",
          requirement: req,
          dependsOn: [],
        },
        {
          key: "follow-on",
          existingTicketId: null,
          expectedVersion: null,
          title: "Download invoices",
          description: "New outcome",
          requirement: req,
          dependsOn: ["original"],
        },
      ],
    };
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,ticket_id,created_by,mode) VALUES(${convID},${o.projectID},${o.ticketID},${o.userID},'plan')`;
    await db.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload) VALUES(${entryID},${convID},1,'requirement','project-agent','plan','Review proposed work',${JSON.stringify({ epicProposal: proposal, base: { id: o.ticketID, version: 1, documentId: null, revisionId: o.revisionID } })}::jsonb)`;
    const res = await createEpicConfirmation(db)(o.projectID, entryID, o.userID, {
      commandId: crypto.randomUUID(),
      proposal,
    });
    expect(
      (
        await db.client`SELECT title,epic_id,converted_to_epic_id FROM kabiro.ticket WHERE id=${o.ticketID}`
      )[0],
    ).toMatchObject({
      title: "Owned Build regression",
      epic_id: res.epicId,
      converted_to_epic_id: null,
    });
    expect(res.ticketIds[0]).toBe(o.ticketID);
    expect(
      (
        await db.client`SELECT ticket.approved_requirement_revision_id AS requirement_revision_id FROM kabiro.change change JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id AND ticket.approved_requirement_revision_id=change.approved_requirement_revision_id WHERE change.id=${o.changeID}`
      )[0]?.["requirement_revision_id"],
    ).toBe(o.revisionID);
    expect(
      await db.client`SELECT id FROM kabiro.ticket_revision WHERE ticket_id=${o.ticketID} AND kind='requirement'`,
    ).toHaveLength(1);
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${o.projectID}`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT id FROM kabiro.change WHERE project_id=${o.projectID}`,
    ).toHaveLength(1);
  });
}, 60_000);

test("draft Epic confirmation remains personal and handles an empty reused-Ticket set", async () => {
  await withResearchDb(async ({ db, o }) => {
    const [otherID, convID, entryID] = [
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
    ];
    await db.client`INSERT INTO auth."user"(id,name,email) VALUES(${otherID},'Other contributor',${`${otherID}@test.local`})`;
    await db.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${o.projectID},${otherID},'developer',${o.userID})`;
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
    await db.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by,mode) VALUES(${convID},${o.projectID},${o.userID},'plan')`;
    await db.client`INSERT INTO kabiro.conversation_entry(id,conversation_id,ordinal,kind,actor,mode,body,payload) VALUES(${entryID},${convID},1,'requirement','project-agent','plan','Review',${JSON.stringify({ epicProposal: proposal })}::jsonb)`;
    const confirm = createEpicConfirmation(db);
    const input = { commandId: crypto.randomUUID(), proposal };
    await expect(confirm(o.projectID, entryID, otherID, input)).rejects.toMatchObject({
      code: "not-found",
    });
    const saved = await confirm(o.projectID, entryID, o.userID, input);
    expect(saved.epicId).toMatch(/^[0-9a-f-]{36}$/);
    expect(saved.ticketIds).toHaveLength(2);
    expect(new Set(saved.ticketIds).size).toBe(2);
    expect(await confirm(o.projectID, entryID, o.userID, input)).toEqual(saved);
    await expect(confirm(o.projectID, entryID, otherID, input)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      await db.client`SELECT id FROM kabiro.agent_turn WHERE conversation_id=${convID}`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=ANY(${saved.ticketIds}::uuid[]) AND approved_requirement_revision_id IS NOT NULL`,
    ).toHaveLength(0);
    expect(
      await db.client`SELECT id FROM kabiro.change WHERE ticket_id=ANY(${saved.ticketIds}::uuid[])`,
    ).toHaveLength(0);
  });
}, 60_000);

test("Build freezes only authorized active Project Knowledge in its exact dispatch input", async () => {
  await withOwnedResource(fixture, async (owned) => {
    const [revisionID, outsiderID] = [crypto.randomUUID(), crypto.randomUUID()];
    const { projectId: otherProjectID } = await seedProjectGraph(owned.database.client, {
      existingUserId: owned.userID,
      projectName: "Other Project",
      membership: false,
    });
    await owned.database.client`INSERT INTO auth."user"(id,name,email,email_verified)
      VALUES(${outsiderID},'Unrelated Project reader',${`knowledge-outsider-${outsiderID}@kabiro.local`},true)`;
    const pageID = await seedKnowledgePage(owned.database.client, {
      projectId: owned.projectID,
      userId: owned.userID,
      slug: `page-active-${crypto.randomUUID()}`,
      title: "Starter preview",
      body: "The starter preview uses the declared web App.",
    });
    const archivedID = await seedKnowledgePage(owned.database.client, {
      projectId: owned.projectID,
      userId: owned.userID,
      slug: `page-archived-${crypto.randomUUID()}`,
      title: "Starter preview",
      body: "ARCHIVED MUST NOT ENTER BUILD",
      state: "archived",
    });
    const otherPageID = await seedKnowledgePage(owned.database.client, {
      projectId: otherProjectID,
      userId: owned.userID,
      slug: `page-other-${crypto.randomUUID()}`,
      title: "Starter preview",
      body: "OTHER PROJECT MUST NOT ENTER BUILD",
    });
    try {
      const revisions = JSON.stringify([
        {
          id: revisionID,
          ordinal: 1,
          kind: "human",
          title: "Starter preview",
          body: "The starter preview uses the declared web App.",
          sourceCommitSha: "a".repeat(40),
          citations: [],
          generationId: null,
          createdBy: owned.userID,
          createdAt: new Date().toISOString(),
        },
      ]);
      await owned.database
        .client`UPDATE kabiro.knowledge_page SET current_revision_id = ${revisionID}, revisions = ${revisions}::jsonb WHERE id = ${pageID}`;
      const admission = createChangeAdmission(owned.database, buildModelID);
      const request = {
        kind: "change-prompt" as const,
        commandId: crypto.randomUUID(),
        text: "Explain the starter preview without changing files",
      };
      const turn = await admission.admit(owned.changeID, owned.userID, request);
      const intent = await admission.intent(turn.turn.id);
      expect(intent.text).toContain(pageID);
      expect(intent.text).toContain(revisionID);
      expect(intent.text).toContain("The starter preview uses the declared web App.");
      expect(intent.text).not.toContain("ARCHIVED MUST NOT ENTER BUILD");
      expect(intent.text).not.toContain("OTHER PROJECT MUST NOT ENTER BUILD");
      expect(intent.text).toContain("without editing files");
      await owned.database
        .client`UPDATE kabiro.knowledge_page SET current_body = 'Replaced knowledge' WHERE id = ${pageID}`;
      await admission.admit(owned.changeID, owned.userID, request);
      expect((await admission.intent(turn.turn.id)).text).toBe(intent.text);
      await expect(
        admission.admit(owned.changeID, outsiderID, { ...request, commandId: crypto.randomUUID() }),
      ).rejects.toMatchObject({ status: 404 });
    } finally {
      await owned.database.client.begin(async (sql) => {
        await sql`SET LOCAL session_replication_role = 'replica'`;
        await sql`DELETE FROM kabiro.knowledge_page WHERE id IN (${pageID}, ${archivedID}, ${otherPageID})`;
        await sql`DELETE FROM kabiro.project WHERE id = ${otherProjectID}`;
        await sql`DELETE FROM auth."user" WHERE id = ${outsiderID}`;
      });
    }
  });
});

test("Build context excludes unmatched Knowledge without dropping approved scope or on-demand access", async () => {
  await withOwnedResource(fixture, async (owned) => {
    const context = (projectId: string, query: string) =>
      owned.database.client.begin((sql) => buildKnowledgeContext(sql, projectId, query));
    try {
      for (let index = 0; index < 10; index++) {
        await seedKnowledgePage(owned.database.client, {
          projectId: owned.projectID,
          userId: owned.userID,
          slug: `unrelated-${index}`,
          title: "Botanical inventory",
          body: "Orchids and ferns. ".repeat(200),
          generatedBody: "Orchids",
        });
      }
      const empty = await context(owned.projectID, "invoice validation");
      expect(empty).not.toContain("Botanical");
      expect(empty).toContain("No matching");
      expect(empty).toContain("search/read");
      expect(await context(owned.projectID, "")).not.toContain("Botanical");

      const pageID = await seedKnowledgePage(owned.database.client, {
        projectId: owned.projectID,
        userId: owned.userID,
        slug: "invoice-validation",
        title: "Invoice validation",
        body: "Reject a negative invoice amount.",
        generatedBody: "Invoice validation",
      });
      const selected = await context(owned.projectID, "invoice validation");
      expect(selected).toContain(pageID);
      expect(selected).toContain("Reject a negative invoice amount.");
      expect(selected).not.toContain("Botanical");
      expect(Buffer.byteLength(selected)).toBeLessThan(2_000);

      await seedKnowledgePage(owned.database.client, {
        projectId: owned.projectID,
        userId: owned.userID,
        slug: "deep-rules",
        title: "Rules",
        body: `${"Orchids and ferns. ".repeat(400)} Invoice validation rejects negative amounts.`,
        generatedBody: "Rules",
      });
      expect(await context(owned.projectID, "invoice validation")).toContain("negative amounts");

      await seedKnowledgePage(owned.database.client, {
        projectId: owned.projectID,
        userId: owned.userID,
        slug: "unrelated-operations",
        title: "Kabiro infrastructure",
        body: "IRRELEVANT BOILERPLATE Kabiro commit push checkout",
        generatedBody: "Operations",
      });
      const adm = createChangeAdmission(owned.database, buildModelID);
      const admitted = await adm.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: crypto.randomUUID(),
      });
      const intent = await adm.intent(admitted.turn.id);
      expect(intent.text).toContain("Approved");
      expect(intent.text).toContain("Do not commit");
      expect(intent.text).not.toContain("Botanical");
      expect(intent.text).not.toContain("IRRELEVANT BOILERPLATE");
      expect(await context(crypto.randomUUID(), "invoice validation")).not.toContain(pageID);
    } finally {
      await owned.database
        .client`DELETE FROM kabiro.knowledge_page WHERE project_id=${owned.projectID}`;
    }
  });
});

describe("Coding project research sources", () => {
  test("Coding reads the same Project sources, pages exact versions and rejects changed scope or access", async () => {
    await withOwnedResource(fixture, async (owned) => {
      let allowed = true;
      const tools = projectResearchTools(owned.database, {
        projectID: owned.projectID,
        userID: owned.userID,
        signal: new AbortController().signal,
        authorize: async () => {
          if (!allowed) throw new Error("Owned execution was revoked");
        },
      });
      const search = must(
        tools.find((t) => t.name === "search_project"),
        "search_project",
      );
      const read = must(
        tools.find((t) => t.name === "read_project"),
        "read_project",
      );
      const pageID = await seedKnowledgePage(owned.database.client, {
        projectId: owned.projectID,
        userId: owned.userID,
        slug: "research-marker",
        title: "Exact research marker",
        body: `An exact research marker. ${"Authorized retained reference. ".repeat(1000)}`,
        sha: "b".repeat(40),
      });
      try {
        const results = JSON.parse((await search.run({ query: "Exact research marker" })).content);
        expect(results).toEqual(
          await searchResearch(
            owned.database,
            owned.projectID,
            owned.userID,
            "Exact research marker",
          ),
        );
        expect(results).toContainEqual(
          expect.objectContaining({ id: pageID, source: "knowledge" }),
        );
        const first = JSON.parse((await read.run({ source: "knowledge", id: pageID })).content);
        expect(first).toEqual(
          await readResearch(owned.database, owned.projectID, owned.userID, "knowledge", pageID),
        );
        expect(first.nextOffset).toBe(16000);
        await expect(read.run({ source: "knowledge", id: pageID, offset: 16000 })).rejects.toThrow(
          "expectedVersion",
        );
        await expect(
          read.run({ source: "knowledge", id: pageID, projectID: crypto.randomUUID() }),
        ).rejects.toThrow();
        await expect(read.run({ source: "knowledge", id: crypto.randomUUID() })).rejects.toThrow(
          "unavailable",
        );
        await owned.database
          .client`UPDATE kabiro.knowledge_page SET version=version+1 WHERE id=${pageID}`;
        await expect(
          read.run({
            source: "knowledge",
            id: pageID,
            offset: 16000,
            expectedVersion: first.version,
          }),
        ).rejects.toThrow("changed");
        allowed = false;
        await expect(search.run({ query: "Exact research marker" })).rejects.toThrow("revoked");
        allowed = true;
        await owned.database
          .client`DELETE FROM kabiro.project_membership WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
        await expect(read.run({ source: "knowledge", id: pageID })).rejects.toThrow();
      } finally {
        await owned.database
          .client`DELETE FROM kabiro.knowledge_page WHERE id=${pageID} AND project_id=${owned.projectID}`;
      }
    });
  });
});
