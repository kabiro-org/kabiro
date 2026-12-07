import { expect, test } from "bun:test";
import { createForgejoClient } from "#forge/forge";
import { createProjectAppPreviews } from "../../apps/kabiro/src/access/previews";
import { createKnowledgeController } from "../../apps/kabiro/src/knowledge/controller";
import { createProjectService } from "../../apps/kabiro/src/projects/service";
import { kabiroProcess } from "../fixtures/kabiro-process";

test("Project public Forge source is admitted and read through its private API without runtime or inference", async () => {
  const host = await kabiroProcess();
  const database = host.connect();
  const userID = crypto.randomUUID();
  const projectID = crypto.randomUUID();
  const registrationSlug = `public-${projectID}`;
  const revision = "a".repeat(40);
  const publicURL = "https://git.owned-source.invalid";
  const calls: string[] = [];
  let knowledge: ReturnType<typeof createKnowledgeController> | undefined;
  const forge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      expect(request.method).toBe("GET");
      expect(request.headers.get("authorization")).toBe("Bearer owned-source-reader-token");
      const url = new URL(request.url);
      calls.push(url.pathname);
      if (url.pathname === `/api/v1/repos/owned/${registrationSlug}`)
        return Response.json({
          name: registrationSlug,
          owner: { login: "owned" },
          default_branch: "main",
        });
      if (url.pathname === `/api/v1/repos/owned/${registrationSlug}/branches/main`)
        return Response.json({ name: "main", commit: { id: revision } });
      if (url.pathname === "/api/v1/repos/owned/app/branches/main")
        return Response.json({ name: "main", commit: { id: revision } });
      expect(url.pathname).toBe("/api/v1/repos/owned/app/contents/.kabiro/system.json");
      expect(url.searchParams.get("ref")).toBe(revision);
      return Response.json({
        encoding: "base64",
        sha: "b".repeat(40),
        content: Buffer.from(
          JSON.stringify({
            version: 1,
            primaryApp: "web",
            apps: [
              {
                id: "web",
                label: "Owned website",
                command: ["node", "server.mjs"],
                port: 4300,
                healthPath: "/",
              },
            ],
          }),
        ).toString("base64"),
      });
    },
  });
  const configuration = {
    KABIRO_FORGEJO_API_URL: `${forge.url}api/v1/`,
    KABIRO_FORGEJO_PUBLIC_URL: publicURL,
    KABIRO_FORGEJO_TOKEN: "owned-source-reader-token",
    KABIRO_FORGEJO_OWNER: "owned",
  };
  const previous = new Map(Object.keys(configuration).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, configuration);
    await database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${userID},'Owned source reader',${`${userID}@kabiro.invalid`})`;
    await database.client`INSERT INTO kabiro.project(
      id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`source-${projectID}`},'Owned source',
        ${`${publicURL}/owned/app.git`},'main','.kabiro/actor-template.json',${userID})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${projectID},${userID},'product-contributor',${userID})`;
    await database.client`UPDATE kabiro.project
      SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({
        id: crypto.randomUUID(),
        state: "ready",
        payload: { task: "configuration", commandId: crypto.randomUUID() },
        result: null,
        error: null,
        createdBy: userID,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      })}::jsonb)
      WHERE id=${projectID}`;
    const previews = createProjectAppPreviews(database, () => {
      throw Error("Source discovery cannot require or commission a Connector");
    });
    expect(await previews(projectID, userID)).toEqual([
      {
        projectID,
        channel: "app",
        label: "Staging · Owned website",
        port: 4300,
        state: "not-started",
      },
    ]);
    expect(calls).toEqual([
      "/api/v1/repos/owned/app/branches/main",
      "/api/v1/repos/owned/app/contents/.kabiro/system.json",
    ]);
    const knowledgeReads: string[] = [];
    knowledge = createKnowledgeController(
      database,
      {
        getDefaultBranch: async (repository) => {
          expect(repository).toEqual({ owner: "owned", name: "app" });
          knowledgeReads.push("branch");
          return { name: "main", headSha: revision };
        },
        listFiles: async (repository, ref) => {
          expect(repository).toEqual({ owner: "owned", name: "app" });
          expect(ref).toBe(revision);
          knowledgeReads.push("tree");
          return [{ path: "README.md", sha: "c".repeat(40), size: 12 }];
        },
        getFileInfo: async (repository, path, ref) => {
          expect(repository).toEqual({ owner: "owned", name: "app" });
          expect(path).toBe("README.md");
          expect(ref).toBe(revision);
          knowledgeReads.push("file");
          return { sha: "c".repeat(40), content: "Owned source" };
        },
      },
      async () => {
        throw Error("Source reads cannot commission Wiki inference");
      },
    );
    expect(await knowledge.documents(projectID)).toMatchObject({
      commitSha: revision,
      documents: [{ path: "README.md", title: "README" }],
    });
    expect(await knowledge.document(projectID, "README.md")).toMatchObject({
      commitSha: revision,
      body: "Owned source",
    });
    for (const source of [
      "https://foreign.invalid/owned/app.git",
      `${publicURL}/foreign/app.git`,
      `${publicURL}/owned/app.git?ref=other`,
      `${publicURL}/owned/app.git#source`,
      `${publicURL}/owned/app.git/`,
    ]) {
      await database.client`UPDATE kabiro.project SET repository_url=${source} WHERE id=${projectID}`;
      await expect(previews(projectID, userID)).rejects.toThrow("configured Kabiro Forgejo");
      await expect(knowledge.documents(projectID)).rejects.toThrow("configured Kabiro Forgejo");
    }
    expect(calls).toHaveLength(2);
    expect(knowledgeReads).toEqual(["branch", "tree", "branch", "file"]);
    const administrator = crypto.randomUUID();
    await database.client`INSERT INTO auth."user"(id,name,email)
      VALUES(${administrator},'Owned registration authority',${`${administrator}@kabiro.invalid`})`;
    await database.client`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${administrator}`;
    let registrations = 0;
    const registrationForge = createForgejoClient({
      apiURL: configuration.KABIRO_FORGEJO_API_URL,
      token: configuration.KABIRO_FORGEJO_TOKEN,
    });
    const projects = createProjectService({
      database,
      localRepositoryOrigin: forge.url.origin,
      publicRepositoryOrigin: publicURL,
      forgeOwner: "owned",
      readDefaultBranch: async (repository) =>
        (await registrationForge.getDefaultBranch(repository)).name,
      onRegistered: async () => {
        registrations++;
      },
    });
    const registration = {
      name: "Owned public source",
      slug: registrationSlug,
      repositoryUrl: `${publicURL}/owned/${registrationSlug}.git`,
      defaultBranch: "main",
      actorTemplatePath: ".kabiro/actor-template.json",
    };
    await expect(projects.register(userID, registration)).rejects.toMatchObject({
      code: "forbidden",
    });
    expect(registrations).toBe(0);
    expect(calls).toHaveLength(2);
    expect(await projects.register(administrator, registration)).toMatchObject({
      repositoryUrl: registration.repositoryUrl,
    });
    expect(registrations).toBe(1);
    expect(calls.slice(2)).toEqual([
      `/api/v1/repos/owned/${registrationSlug}`,
      `/api/v1/repos/owned/${registrationSlug}/branches/main`,
    ]);
    await expect(
      projects.register(administrator, {
        ...registration,
        slug: `foreign-${projectID}`,
        repositoryUrl: "https://foreign.invalid/owned/registered.git",
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(registrations).toBe(1);
    expect(calls).toHaveLength(4);
    expect(
      await database.client`SELECT id FROM kabiro.runtime_attempt
      WHERE project_id=${projectID}`,
    ).toHaveLength(0);
    expect(
      await database.client`SELECT id FROM kabiro.agent_turn
      WHERE project_id=${projectID}`,
    ).toHaveLength(0);
    expect(
      await database.client`SELECT id FROM kabiro.project
      WHERE id=${projectID} AND staging_preview IS NOT NULL`,
    ).toHaveLength(0);
  } finally {
    await knowledge?.close();
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await forge.stop(true);
    await database.client.end({ timeout: 0 });
    await host.dispose();
  }
});
