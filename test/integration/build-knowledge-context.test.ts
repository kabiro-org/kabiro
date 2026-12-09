import { describe, expect, test } from "bun:test";
import {
  buildKnowledgeContext,
  createChangeAdmission,
} from "../../apps/kabiro/src/agents/agent/change-admission";
import {
  projectResearchTools,
  readResearch,
  searchResearch,
} from "../../apps/kabiro/src/agents/orchestrator/research-service";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { fixtureValue } from "../fixtures/value";

test("Build freezes only authorized active Project Knowledge in its exact dispatch input", async () => {
  const owned = await fixture();
  const pageID = crypto.randomUUID();
  const revisionID = crypto.randomUUID();
  const archivedID = crypto.randomUUID();
  const otherProjectID = crypto.randomUUID();
  const otherPageID = crypto.randomUUID();
  const outsiderID = crypto.randomUUID();
  try {
    await owned.database.client`INSERT INTO auth."user"(id,name,email,email_verified)
      VALUES(${outsiderID},'Unrelated Project reader',${`knowledge-outsider-${outsiderID}@kabiro.local`},true)`;
    await owned.database.client`INSERT INTO kabiro.project(id, slug, name, repository_url,
      default_branch, actor_template_path, created_by) VALUES(${otherProjectID}, ${`knowledge-denial-${otherProjectID}`},
      'Other Project', 'https://example.invalid/other.git', 'main', '.kabiro/actor-template.json', ${owned.userID})`;
    for (const [id, projectID, state, body] of [
      [pageID, owned.projectID, "active", "The starter preview uses the declared web App."],
      [archivedID, owned.projectID, "archived", "ARCHIVED MUST NOT ENTER BUILD"],
      [otherPageID, otherProjectID, "active", "OTHER PROJECT MUST NOT ENTER BUILD"],
    ] as const) {
      await owned.database.client`INSERT INTO kabiro.knowledge_page(id, project_id, slug, title,
        current_body, generated_body, source_commit_sha, state, created_by)
        VALUES (${id}, ${projectID}, ${`page-${id}`}, 'Starter preview', ${body}, ${body}, ${"a".repeat(40)},
          ${state}::kabiro.knowledge_page_state, ${owned.userID})`;
    }
    await owned.database.client`INSERT INTO kabiro.knowledge_revision(id, page_id, ordinal, kind,
      title, body, source_commit_sha, created_by) VALUES(${revisionID}, ${pageID}, 1,
      'human', 'Starter preview', 'The starter preview uses the declared web App.',
      ${"a".repeat(40)}, ${owned.userID})`;
    await owned.database
      .client`UPDATE kabiro.knowledge_page SET current_revision_id = ${revisionID} WHERE id = ${pageID}`;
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
      admission.admit(owned.changeID, outsiderID, {
        ...request,
        commandId: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    await owned.database.client.begin(async (sql) => {
      await sql`SET LOCAL session_replication_role = 'replica'`;
      await sql`DELETE FROM kabiro.knowledge_revision WHERE page_id IN (${pageID}, ${archivedID}, ${otherPageID})`;
      await sql`DELETE FROM kabiro.knowledge_page WHERE id IN (${pageID}, ${archivedID}, ${otherPageID})`;
      await sql`DELETE FROM kabiro.project WHERE id = ${otherProjectID}`;
      await sql`DELETE FROM auth."user" WHERE id = ${outsiderID}`;
    });
    await owned.dispose();
  }
});

test("Build context excludes unmatched Knowledge without dropping approved scope or on-demand access", async () => {
  const owned = await fixture();
  try {
    for (let index = 0; index < 10; index++) {
      await owned.database.client`INSERT INTO kabiro.knowledge_page(
        id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
        VALUES(${crypto.randomUUID()},${owned.projectID},${`unrelated-${index}`},'Botanical inventory',
          ${"Orchids and ferns. ".repeat(200)},'Orchids',${"a".repeat(40)},${owned.userID})`;
    }
    const empty = await owned.database.client.begin((sql) =>
      buildKnowledgeContext(sql, owned.projectID, "invoice validation"),
    );
    expect(empty).not.toContain("Botanical");
    expect(empty).toContain("No matching");
    expect(empty).toContain("search/read");
    const noTerms = await owned.database.client.begin((sql) =>
      buildKnowledgeContext(sql, owned.projectID, ""),
    );
    expect(noTerms).not.toContain("Botanical");
    const pageID = crypto.randomUUID();
    await owned.database.client`INSERT INTO kabiro.knowledge_page(
      id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
      VALUES(${pageID},${owned.projectID},'invoice-validation','Invoice validation',
        'Reject a negative invoice amount.','Invoice validation',${"a".repeat(40)},${owned.userID})`;
    const selected = await owned.database.client.begin((sql) =>
      buildKnowledgeContext(sql, owned.projectID, "invoice validation"),
    );
    expect(selected).toContain(pageID);
    expect(selected).toContain("Reject a negative invoice amount.");
    expect(selected).not.toContain("Botanical");
    expect(Buffer.byteLength(selected)).toBeLessThan(2_000);
    await owned.database.client`INSERT INTO kabiro.knowledge_page(
      id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
      VALUES(${crypto.randomUUID()},${owned.projectID},'deep-rules','Rules',
        ${`${"Orchids and ferns. ".repeat(400)} Invoice validation rejects negative amounts.`},
        'Rules',${"a".repeat(40)},${owned.userID})`;
    const deep = await owned.database.client.begin((sql) =>
      buildKnowledgeContext(sql, owned.projectID, "invoice validation"),
    );
    expect(deep).toContain("negative amounts");
    await owned.database.client`INSERT INTO kabiro.knowledge_page(
      id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
      VALUES(${crypto.randomUUID()},${owned.projectID},'unrelated-operations','Kabiro infrastructure',
        'IRRELEVANT BOILERPLATE Kabiro commit push checkout','Operations',${"a".repeat(40)},${owned.userID})`;
    const admitted = await createChangeAdmission(owned.database, buildModelID).admit(
      owned.changeID,
      owned.userID,
      { kind: "change-start", commandId: crypto.randomUUID() },
    );
    const intent = await createChangeAdmission(owned.database, buildModelID).intent(
      admitted.turn.id,
    );
    expect(intent.text).toContain("Approved");
    expect(intent.text).toContain("Do not commit");
    expect(intent.text).not.toContain("Botanical");
    expect(intent.text).not.toContain("IRRELEVANT BOILERPLATE");
    const other = await owned.database.client.begin((sql) =>
      buildKnowledgeContext(sql, crypto.randomUUID(), "invoice validation"),
    );
    expect(other).not.toContain(pageID);
  } finally {
    await owned.database
      .client`DELETE FROM kabiro.knowledge_page WHERE project_id=${owned.projectID}`;
    await owned.dispose();
  }
});

describe("Coding project research sources", () => {
  test("Coding reads the same Project sources, pages exact versions and rejects changed scope or access", async () => {
    const owned = await fixture();
    const pageID = crypto.randomUUID();
    let allowed = true;
    const tools = projectResearchTools(owned.database, {
      projectID: owned.projectID,
      userID: owned.userID,
      signal: new AbortController().signal,
      authorize: async () => {
        if (!allowed) throw new Error("Owned execution was revoked");
      },
    });
    const search = fixtureValue(
      tools.find((t) => t.name === "search_project"),
      "search_project",
    );
    const read = fixtureValue(
      tools.find((t) => t.name === "read_project"),
      "read_project",
    );
    try {
      const body = `An exact research marker. ${"Authorized retained reference. ".repeat(1000)}`;
      await owned.database
        .client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by)
        VALUES(${pageID},${owned.projectID},'research-marker','Exact research marker',${body},${body},${"b".repeat(40)},${owned.userID})`;
      const results = JSON.parse((await search.run({ query: "Exact research marker" })).content);
      expect(results).toEqual(
        await searchResearch(
          owned.database,
          owned.projectID,
          owned.userID,
          "Exact research marker",
        ),
      );
      expect(results).toContainEqual(expect.objectContaining({ id: pageID, source: "knowledge" }));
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
      await owned.dispose();
    }
  });
});
