import { expect, test } from "bun:test";
import { createKnowledgeController } from "../../apps/kabiro/src/knowledge/controller";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("Wiki search combines active pages and source documents without repeating exact reads", async () => {
  const host = await kabiroProcess();
  const database = host.connect(1);
  const projectID = crypto.randomUUID();
  const userID = crypto.randomUUID();
  const configuration = {
    KABIRO_FORGEJO_OWNER: "owned-wiki",
    KABIRO_FORGEJO_API_URL: "https://forge.owned-wiki.invalid/api/v1/",
    KABIRO_FORGEJO_PUBLIC_URL: "https://forge.owned-wiki.invalid",
    KABIRO_FORGEJO_TOKEN: "controlled-read-only",
  };
  const owner = configuration.KABIRO_FORGEJO_OWNER;
  const previous = new Map(Object.keys(configuration).map((key) => [key, process.env[key]]));
  Object.assign(process.env, configuration);
  let commit = "a".repeat(40);
  const blob = "b".repeat(40);
  let treeReads = 0;
  let contentReads = 0;
  const knowledge = createKnowledgeController(database, {
    getDefaultBranch: async () => ({ name: "main", headSha: commit }),
    listFiles: async () => {
      treeReads += 1;
      return [{ path: "docs/nested/runbook.md", sha: blob, size: 30 }];
    },
    getFileInfo: async () => {
      contentReads += 1;
      return { sha: blob, content: "## Release\nRestart the web service safely." };
    },
  });
  try {
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified)
      VALUES(${userID},'Owned Wiki administrator',${`wiki-admin-${projectID}@kabiro.local`},true)`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${userID}`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`wiki-search-${projectID}`},'Wiki search',${`${configuration.KABIRO_FORGEJO_PUBLIC_URL}/${owner}/wiki.git`},'main','.kabiro/actor-template.json',${userID})`;
    for (const state of ["active", "archived"] as const) {
      await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,state,current_body,generated_body,source_commit_sha,created_by)
        VALUES(${crypto.randomUUID()},${projectID},${state},'Release overview',${state}::kabiro.knowledge_page_state,
        'Release safely with a rollback plan.','Release safely with a rollback plan.',${commit},${userID})`;
    }
    const contributor = crypto.randomUUID();
    await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${contributor},'Wiki reader',${`wiki-reader-${projectID}@kabiro.local`},true)`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${contributor},'product-contributor',${userID})`;
    expect(
      (await knowledge.search(projectID, "release", contributor)).map((result) => result.kind),
    ).toEqual(["page"]);
    expect(treeReads).toBe(0);
    const results = await knowledge.search(projectID, "release", userID);
    expect(results.map((result) => result.kind)).toEqual(["page", "document"]);
    expect(results.find((result) => result.kind === "document")?.path).toBe(
      "docs/nested/runbook.md",
    );
    expect(results.find((result) => result.kind === "page")?.snippet).toContain("rollback");
    await knowledge.documents(projectID);
    expect((await knowledge.document(projectID, "docs/nested/runbook.md")).body).toContain(
      "Restart",
    );
    await knowledge.search(projectID, "release", userID);
    expect(treeReads).toBe(1);
    expect(contentReads).toBe(1);
    commit = "c".repeat(40);
    await knowledge.search(projectID, "release", userID);
    expect(treeReads).toBe(2);
    expect(contentReads).toBe(1);
    await expect(knowledge.document(projectID, "../hidden.md")).rejects.toMatchObject({
      status: 404,
    });
    expect(contentReads).toBe(1);
  } finally {
    await database.client`DELETE FROM kabiro.knowledge_page WHERE project_id=${projectID}`;
    await database.client`DELETE FROM kabiro.project_membership WHERE project_id=${projectID}`;
    await database.client`DELETE FROM auth."user" WHERE email=${`wiki-reader-${projectID}@kabiro.local`}`;
    await database.client`DELETE FROM kabiro.project WHERE id=${projectID}`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=NULL WHERE user_id=${userID}`;
    await database.client`DELETE FROM auth."user" WHERE id=${userID}`;
    await database.client.end();
    await host.dispose();
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
