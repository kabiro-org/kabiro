import { expect, test } from "bun:test";
import { createAccessController } from "../../apps/kabiro/src/access/controller";
import {
  knowledgeHistorySchema,
  knowledgeSaveSchema,
} from "../../apps/kabiro/src/knowledge/contracts";
import { createKnowledgeController } from "../../apps/kabiro/src/knowledge/controller";
import { createKnowledgeService } from "../../apps/kabiro/src/knowledge/service";
import type { KabiroServices } from "../../apps/kabiro/src/server-functions/context";
import { type ServerResult, serverCall } from "../../apps/kabiro/src/server-functions/result";
import { envForgejoClient } from "../fixtures/env-forge-client";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

test("Wiki saves deduplicate retry, reject stale writes and restore immutably with current authority", async () => {
  const owned = await kabiroProcess();
  const database = owned.connect();
  const userId = crypto.randomUUID(),
    outsider = crypto.randomUUID(),
    projectId = crypto.randomUUID(),
    pageId = crypto.randomUUID();
  const previous = Object.fromEntries(
    ["KABIRO_FORGEJO_API_URL", "KABIRO_FORGEJO_TOKEN", "KABIRO_FORGEJO_OWNER"].map((key) => [
      key,
      process.env[key],
    ]),
  );
  process.env["KABIRO_FORGEJO_API_URL"] = "http://127.0.0.1:9/api/v1/";
  process.env["KABIRO_FORGEJO_TOKEN"] = "unused-test-token";
  process.env["KABIRO_FORGEJO_OWNER"] = "owned";
  const knowledge = createKnowledgeController(database, envForgejoClient());
  const origin = "https://owned-wiki-revisions.test";
  const endpoint = await compiledKabiroEndpoint({
    origin,
    services: {
      knowledge: createKnowledgeService({
        controller: knowledge,
        access: createAccessController(database),
        observeRetry: async () => {},
      }),
    } as unknown as KabiroServices,
    session: async (request) => ({
      user: { id: request.headers.get("x-owned-actor") === outsider ? outsider : userId },
    }),
    maintenance: async () => false,
    requireFresh: async () => {},
  });
  async function native(name: string, args: unknown[], actor = userId) {
    const result = await decodeResponse<ServerResult<unknown>>(
      await endpoint(await kabiroFunctionRequest(origin, name, args, { "x-owned-actor": actor })),
    );
    if (!result) throw new Error("Owned Wiki function returned no result");
    return serverCall(Promise.resolve(result));
  }
  try {
    for (const id of [userId, outsider])
      await database.client`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'Wiki author',${`wiki-revisions-${id}@kabiro.local`},true)`;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by) VALUES(${projectId},${`wiki-revisions-${projectId}`},'Revision fixture','https://example.invalid/owned/wiki.git','main','.kabiro/actor-template.json',${userId})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectId},${userId},'product-contributor',${userId})`;
    await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,current_body,generated_body,source_commit_sha,created_by) VALUES(${pageId},${projectId},'guide','Guide','Original.','Original.',${"a".repeat(40)},${userId})`;
    const saved = knowledgeSaveSchema.parse(
      await native("saveKnowledgePage", [
        pageId,
        { expectedVersion: 1, title: "Guide", body: "Human revision." },
      ]),
    );
    expect(saved.version).toBe(2);
    const repeated = knowledgeSaveSchema.parse(
      await native("saveKnowledgePage", [
        pageId,
        { expectedVersion: 1, title: "Guide", body: "Human revision." },
      ]),
    );
    expect(repeated.revisionId).toBe(saved.revisionId);
    await expect(
      native("saveKnowledgePage", [pageId, { expectedVersion: 1, title: "Guide", body: "Stale." }]),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      native(
        "saveKnowledgePage",
        [pageId, { expectedVersion: 2, title: "Guide", body: "Unauthorized." }],
        outsider,
      ),
    ).rejects.toMatchObject({ status: 404 });
    const latest = knowledgeSaveSchema.parse(
      await native("saveKnowledgePage", [
        pageId,
        { expectedVersion: 2, title: "Guide", body: "Newer revision." },
      ]),
    );
    if (!saved.revisionId) throw new Error("Missing immutable revision");
    const restored = knowledgeSaveSchema.parse(
      await native("restoreKnowledgePage", [pageId, saved.revisionId, latest.version]),
    );
    expect(restored.body).toBe("Human revision.");
    expect(restored.revisionId).not.toBe(saved.revisionId);
    const { revisions } = knowledgeHistorySchema.parse(
      await native("getKnowledgeHistory", [pageId]),
    );
    expect(revisions).toHaveLength(3);
    expect(revisions[0]).not.toHaveProperty("sourceCommitSha");
    expect(revisions[0]).not.toHaveProperty("generatedBody");
    expect(revisions[0]).not.toHaveProperty("citations");
    expect(typeof revisions[0]?.createdAt).toBe("string");
    const originalDate = (await knowledge.history(pageId, userId))[0]?.["createdAt"];
    if (typeof originalDate !== "string") throw new Error("Owned revision timestamp is missing");
    expect(fixtureValue(revisions[0], "revisions[0]").createdAt).toBe(originalDate);
    expect(
      Number.isFinite(new Date(fixtureValue(revisions[0], "revisions[0]").createdAt).getTime()),
    ).toBe(true);
    await expect(native("getKnowledgeSources", [pageId])).rejects.toMatchObject({ status: 403 });
    await expect(native("getKnowledgeHistory", [pageId], outsider)).rejects.toMatchObject({
      status: 404,
    });
    await database.client`UPDATE kabiro.project_membership SET role='developer' WHERE project_id=${projectId} AND user_id=${userId}`;
    expect(
      knowledgeHistorySchema.parse(await native("getKnowledgeHistory", [pageId])).revisions[0],
    ).toHaveProperty("sourceCommitSha");
    expect(await native("getKnowledgeSources", [pageId])).toEqual({ citations: [] });
    expect(revisions[1]?.["body"]).toBe("Newer revision.");
    const child = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.knowledge_page(id,project_id,slug,title,parent_id,current_body,generated_body,source_commit_sha,created_by) VALUES(${child},${projectId},'child','Child',${pageId},'Child.','Child.',${"a".repeat(40)},${userId})`;
    await native("archiveKnowledgePage", [pageId, restored.version]);
    const [activeChild] = await database.client<
      Array<{ parentId: string | null; state: string }>
    >`SELECT parent_id AS "parentId",state FROM kabiro.knowledge_page WHERE id=${child}`;
    expect(activeChild).toEqual({ parentId: null, state: "active" });
    await expect(
      native("saveKnowledgePage", [
        pageId,
        { expectedVersion: restored.version, title: "Guide", body: "Resurrect." },
      ]),
    ).rejects.toMatchObject({ status: 404 });
  } finally {
    await database.client.end();
    await owned.dispose();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}, 30_000);
