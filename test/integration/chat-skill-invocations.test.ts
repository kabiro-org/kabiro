import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createSkillController } from "../../apps/kabiro/src/agents/skills/controller";
import { createSkillService } from "../../apps/kabiro/src/agents/skills/service";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { createServerFunctionEndpoint } from "../../apps/kabiro/src/platform/server-functions/endpoint";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();

test("chat Skill discovery follows eligible guidance and freezes an existing Change's exact revisions", async () => {
  const owned = await fixture();
  const skills = createSkillController(owned.database);
  const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
    pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
  );
  const endpoint = createServerFunctionEndpoint({
    origin: "http://kabiro.test",
    services: {
      skills: createSkillService(skills, createAccessController(owned.database)),
    } as KabiroServices,
    session: async () => ({ user: { id: owned.userID } }),
    maintenance: async () => false,
    requireFresh: async () => {},
    handle: async (request, options) => entry.default.fetch(request, options),
  });
  const revisionID = uid(),
    libraryID = uid();
  const [admin] = await owned.database.client<{ id: string }[]>`
    SELECT user_id AS id FROM kabiro.account_access WHERE administrator_since IS NOT NULL LIMIT 1`;
  if (!admin) throw new Error("Owned Skill administrator missing");
  const setRoles = async (state: "enable" | "disable", expectedVersion: number) => {
    for (const role of ["planning", "build"])
      await skills.chooseLibrary(
        {
          libraryId: libraryID,
          revisionId: revisionID,
          scope: "system",
          role,
          state,
          expectedVersion,
        },
        admin.id,
      );
  };
  try {
    await skills.library.save(
      {
        libraryId: libraryID,
        scope: "system",
        revisionId: revisionID,
        expectedRevision: 0,
        content: {
          key: "owned-chat-review",
          name: "Owned chat review",
          description: "Review the approved interface.",
          roles: ["planning", "build"],
          instructions: "This exact private instruction body is never part of discovery.",
          references: [],
          manualOnly: true,
        },
      },
      admin.id,
    );
    await setRoles("enable", 0);
    const planned = await skills.invocations(owned.projectID, owned.userID, "planning");
    expect(planned.skills).toEqual([
      {
        id: revisionID,
        key: "owned-chat-review",
        name: "Owned chat review",
        description: "Review the approved interface.",
      },
    ]);
    expect(JSON.stringify(planned)).not.toContain("private instruction body");

    await createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, owned.userID, {
      kind: "change-start",
      commandId: uid(),
    });
    await setRoles("disable", 1);
    expect((await skills.invocations(owned.projectID, owned.userID, "planning")).skills).toEqual(
      [],
    );
    expect(
      (await skills.invocations(owned.projectID, owned.userID, "build", owned.changeID)).skills,
    ).toEqual(planned.skills);
    await expect(skills.invocations(owned.projectID, owned.userID, "build", uid())).rejects.toThrow(
      "Change not found",
    );

    const invoke = async (args: unknown[]) =>
      decodeResponse(
        await endpoint(
          await kabiroFunctionRequest("http://kabiro.test", "getSkillInvocations", args),
        ),
      );
    expect(await invoke([owned.projectID, "unknown"])).toMatchObject({ ok: false, status: 400 });
    expect(await invoke([owned.projectID, "build", owned.changeID])).toEqual({
      ok: true,
      value: planned,
    });
  } finally {
    await owned.dispose();
  }
});
