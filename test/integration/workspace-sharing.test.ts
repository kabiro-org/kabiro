import { expect, test } from "bun:test";
import { workspaceWriteAuthorityIn } from "../../apps/kabiro/src/platform/access/change-writer";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { workspaceAuthorityIn } from "../../apps/kabiro/src/platform/access/workspace";
import { createWorkspaceService } from "../../apps/kabiro/src/coding/workspace/service";
import { createWorkspaceSharing } from "../../apps/kabiro/src/coding/workspace/sharing";
import { startSubstrateFixtureWorkspace, substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();

async function withSharingFixture(
  fn: (f: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>,
) {
  const f = await makeFixture();
  try {
    await fn(f);
  } finally {
    await f.native.dispose();
  }
}

async function makeFixture() {
  const native = await substrateFixture();
  const { database, userID: owner, projectID: project, workspaceID: workspace } = native;
  const sql = database.client;
  const [editor, viewer, contributor] = [uid(), uid(), uid()];
  for (const id of [editor, viewer, contributor]) {
    await sql`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Sharing fixture',${`${id}@kabiro.invalid`})`;
    await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${project},${id},${id === contributor ? "product-contributor" : "developer"},${owner})`;
  }
  const revoked: { workspaceID: string; userID: string }[] = [];
  const sharing = createWorkspaceSharing(database, (workspaceID, userID) => {
    revoked.push({ workspaceID, userID });
  });
  const noPreparation = async () => {
    throw Error("Listing Workspaces must not prepare Source or compute");
  };
  const service = createWorkspaceService({
    database,
    sources: {
      get: noPreparation,
      ensure: noPreparation,
      ensurePersonal: noPreparation,
      ensureChange: noPreparation,
    },
    editors: { get: noPreparation, ensure: noPreparation, stop: noPreparation },
    revokeEditor: noPreparation,
  });
  return {
    native,
    database,
    sql,
    owner,
    editor,
    viewer,
    contributor,
    project,
    workspace,
    sharing,
    revoked,
    read: (userID: string) => sql.begin((tx) => workspaceAuthorityIn(tx, workspace, userID)),
    write: (userID: string) => sql.begin((tx) => workspaceWriteAuthorityIn(tx, workspace, userID)),
    grant: (
      userID: string,
      permission: "observe" | "collaborate" | null,
      expectedVersion = 0,
      commandID = uid(),
    ) =>
      sharing.decide(owner, {
        commandID,
        workspaceID: workspace,
        userID,
        permission,
        expectedVersion,
      }),
    available: (userID: string) => service.available(userID, project),
  };
}

const run = (name: string, fn: (f: Awaited<ReturnType<typeof makeFixture>>) => Promise<void>) =>
  test(name, () => withSharingFixture(fn), 30_000);

run(
  "personal source is private until shared and grants never elevate Project authority",
  async (f) => {
    expect((await f.read(f.owner)).permission).toBe("collaborate");
    expect(await f.available(f.owner)).toEqual([
      {
        workspaceID: f.workspace,
        ownerID: f.owner,
        name: "Native fixture",
        kind: "personal",
        collaborative: false,
      },
    ]);
    expect(await f.available(f.editor)).toEqual([]);
    await expect(f.read(f.editor)).rejects.toThrow("Workspace not found");
    await expect(f.grant(f.contributor, "collaborate")).rejects.toThrow(
      "Developer access required",
    );
    expect(
      (await f.sharing.view(f.owner, f.workspace)).members.map((m) => m.userID).sort(),
    ).toEqual([f.editor, f.viewer].sort());
    await f.grant(f.viewer, "observe");
    expect((await f.available(f.viewer)).map((r) => r.workspaceID)).toEqual([f.workspace]);
    expect((await f.read(f.viewer)).permission).toBe("observe");
    await expect(f.write(f.viewer)).rejects.toThrow("observation only");
    await f.grant(f.editor, "collaborate");
    expect((await f.write(f.editor)).ownerID).toBe(f.owner);
    await expect(f.sharing.view(f.editor, f.workspace)).rejects.toThrow("Only the Workspace owner");
    await f.sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.project} AND user_id=${f.editor}`;
    await expect(f.write(f.editor)).rejects.toThrow("Developer access required");
    await expect(f.available(f.editor)).rejects.toThrow("Developer access required");
    expect(await f.sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
    expect(await f.sql`SELECT id FROM kabiro.agent_turn`).toHaveLength(0);
  },
);

run("sharing retries observe the original decision, not newer permissions", async (f) => {
  const commandID = uid();
  const first = await f.grant(f.editor, "collaborate", 0, commandID);
  expect((await f.grant(f.editor, "observe", 1)).version).toBe(2);
  expect(await f.grant(f.editor, "collaborate", 0, commandID)).toEqual(first);
  expect((await f.read(f.editor)).permission).toBe("observe");
  await expect(f.grant(f.editor, "observe", 0, commandID)).rejects.toThrow("different decision");
  await expect(f.grant(f.editor, "collaborate", 1)).rejects.toThrow("sharing changed");
  const [count] = await f.sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM kabiro.operation WHERE kind='workspace.share_decision'`;
  expect(count?.count).toBe(2);
});

run(
  "a kick revokes only the member's access and preserves shared runtime identity and state",
  async (f) => {
    const { attemptID } = f.native;
    await f.grant(f.editor, "collaborate");
    await f.grant(f.viewer, "observe");
    await startSubstrateFixtureWorkspace(f.native);
    await f.sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${attemptID}`;
    const access = createAccessController(f.database);
    await access.requireRuntime(f.editor, attemptID, "ide");
    const [before] = await f.sql`SELECT * FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
    expect((await f.grant(f.editor, null, 1)).permission).toBeNull();
    expect(await f.available(f.editor)).toEqual([]);
    expect(f.revoked.at(-1)).toEqual({ workspaceID: f.workspace, userID: f.editor });
    await expect(f.read(f.editor)).rejects.toThrow("Workspace not found");
    await expect(access.requireRuntime(f.editor, attemptID, "app")).rejects.toThrow(
      "Workspace not found",
    );
    await access.requireRuntime(f.viewer, attemptID, "app");
    expect((await f.read(f.owner)).ownerID).toBe(f.owner);
    expect((await f.sql`SELECT * FROM kabiro.runtime_attempt WHERE id=${attemptID}`)[0]).toEqual(
      before,
    );
  },
);

run(
  "pending access revocation is recovered without undoing a later sharing decision",
  async (f) => {
    await f.grant(f.editor, "collaborate");
    let loseReply = true;
    let calls = 0;
    const sharing = createWorkspaceSharing(f.database, () => {
      calls++;
      if (loseReply) throw new Error("lost access revocation acknowledgement");
    });
    await expect(
      sharing.decide(f.owner, {
        commandID: uid(),
        workspaceID: f.workspace,
        userID: f.editor,
        permission: null,
        expectedVersion: 1,
      }),
    ).rejects.toThrow("lost access revocation");
    await expect(f.read(f.editor)).rejects.toThrow("Workspace not found");
    await f.grant(f.editor, "collaborate", 2);
    loseReply = false;
    await sharing.recover();
    expect(calls).toBe(1);
    expect((await f.read(f.editor)).permission).toBe("collaborate");
    const [pending] = await f.sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM kabiro.operation WHERE kind='workspace.share_decision' AND completed_at IS NULL`;
    expect(pending?.count).toBe(0);
  },
);

run(
  "an invited collaborator connects to the owner's native compute, not a second personal Workspace",
  async (f) => {
    const { attemptID } = f.native;
    await f.grant(f.editor, "collaborate");
    await f.grant(f.viewer, "observe");
    const controller = await startSubstrateFixtureWorkspace(f.native);
    await f.sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${attemptID}`;
    const [original] =
      await f.sql`SELECT meta->>'parentConnectorTokenHash' AS parent_hash FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
    expect((await controller.start(f.project, f.editor, f.workspace))?.id).toBe(attemptID);
    expect((await controller.start(f.project, f.owner, f.workspace))?.id).toBe(attemptID);
    await expect(controller.start(f.project, f.viewer, f.workspace)).rejects.toThrow(
      "observation only",
    );
    expect(
      await f.sql`SELECT id FROM kabiro.development_workspace WHERE project_id=${f.project}`,
    ).toHaveLength(1);
    expect(
      await f.sql`SELECT id FROM kabiro.runtime_attempt WHERE project_id=${f.project}`,
    ).toHaveLength(1);
    const [retained] =
      await f.sql`SELECT generation,created_by,meta->>'parentConnectorTokenHash' AS parent_hash,state FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
    expect(retained).toMatchObject({
      generation: "1",
      created_by: f.owner,
      parent_hash: original?.["parent_hash"],
      state: "ready",
    });
  },
);
