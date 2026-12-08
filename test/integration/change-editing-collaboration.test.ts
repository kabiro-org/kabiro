import { expect, test } from "bun:test";
import { workspaceWriteAuthorityIn } from "../../apps/kabiro/src/platform/access/change-writer";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import {
  WriterActivity,
  writerIdleMilliseconds,
} from "../../apps/kabiro/src/platform/access/writer-activity";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { writerViewSchema } from "../../apps/kabiro/src/agents/agent/contracts";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { createChangeWriterController } from "../../apps/kabiro/src/coding/writer/writer-controller";
import { createWriterService } from "../../apps/kabiro/src/coding/writer/writer-service";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  compiledKabiroEndpoint,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();

test("shared editing requires a decision, fences the old writer, and never transfers unsaved buffers", async () => {
  const owned = await fixture();
  const sql = owned.database.client;
  const ben = uid();
  let now = 0;
  let stopped = true;
  const effects: string[] = [];
  const writers = createChangeWriterController({
    database: owned.database,
    agentUsername: "owned-agent",
    activity: new WriterActivity(() => now),
    stopDeadlineMs: 1,
    runtime: {
      stop: async () => void effects.push("stop"),
      get: async () => ({ state: stopped ? "stopped" : "stopping" }),
    },
    stopAgent: async () => void effects.push("stop-agent"),
    fenceSource: async (_id, _epoch, writable) => void effects.push(`source:${writable}`),
    protect: async (_id, users) => void effects.push(`git:${users.join(",")}`),
  });
  const origin = "https://owned-editing.test";
  const endpoint = await compiledKabiroEndpoint({
    origin,
    services: {
      writer: createWriterService(writers, createAccessController(owned.database)),
    } as KabiroServices,
    session: async (request) => {
      const actor = request.headers.get("x-owned-actor");
      return actor === owned.userID || actor === ben ? { user: { id: actor } } : null;
    },
    maintenance: async () => false,
    requireFresh: async () => {},
  });
  async function native(userID: string, name: string, args: unknown[]) {
    const result = await decodeResponse<ServerResult<unknown>>(
      await endpoint(await kabiroFunctionRequest(origin, name, args, { "x-owned-actor": userID })),
    );
    if (!result) throw new Error("Owned native editing command returned no result");
    return serverCall(Promise.resolve(result as ServerResult<unknown>));
  }
  const status = async (userID: string) =>
    writerViewSchema.parse(await native(userID, "getChangeWriterStatus", [owned.changeID]));
  const recordActivity = (userID: string, epoch: number, kind: "edit" | "heartbeat") =>
    native(userID, "recordChangeEditingActivity", [owned.changeID, { epoch, kind }]);
  const idleTakeover = (userID: string, epoch: number) =>
    native(userID, "takeOverIdleEditing", [owned.changeID, { commandID: uid(), epoch }]);
  const release = (userID: string, commandID: string, epoch: number) =>
    native(userID, "releaseChangeEditing", [owned.changeID, { commandID, epoch }]);
  try {
    await sql.begin(async (tx) => {
      await tx`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${ben},'Ben',${`editing-${ben}@kabiro.local`},true)`;
      await tx`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${owned.projectID},${ben},'developer',${owned.userID})`;
      await tx`UPDATE kabiro.change SET writer_state='human',writer_user_id=${owned.userID},meta=meta || jsonb_build_object('writerTurnId', NULL::text) WHERE id=${owned.changeID}`;
    });
    const first = await status(owned.userID);
    await recordActivity(owned.userID, first.epoch, "edit");
    await expect(
      createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, ben, {
        kind: "change-prompt",
        commandId: uid(),
        text: "Do not take another person's editing through the Agent",
      }),
    ).rejects.toThrow("holds editing");
    expect((await status(owned.userID)).epoch).toBe(first.epoch);
    await expect(writers.takeOver(owned.changeID, ben, uid())).rejects.toThrow("Another developer");
    await expect(idleTakeover(ben, first.epoch)).rejects.toThrow("active or changed");
    expect(effects).toEqual([]);
    now += writerIdleMilliseconds;
    await recordActivity(owned.userID, first.epoch, "heartbeat");
    expect((await status(ben)).presence?.idle).toBe(true);
    expect((await status(owned.userID)).canWrite).toBe(true);
    expect(writerViewSchema.parse(await idleTakeover(ben, first.epoch)).canWrite).toBe(true);
    expect((await status(owned.userID)).canWrite).toBe(false);
    expect(effects).toEqual(["source:false", "git:", "stop", expect.stringContaining("git:")]);
    const [workspace] = await sql<{ id: string }[]>`
      SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`;
    if (!workspace) throw new Error("Owned Workspace missing");
    await expect(
      sql.begin((tx) => workspaceWriteAuthorityIn(tx, workspace.id, owned.userID)),
    ).rejects.toThrow("observation-only");
    await expect(recordActivity(owned.userID, first.epoch, "edit")).rejects.toThrow("changed");
    const current = await status(ben);
    await recordActivity(ben, current.epoch, "edit");
    now += writerIdleMilliseconds;
    await recordActivity(ben, current.epoch, "heartbeat");
    expect((await status(owned.userID)).presence?.idle).toBe(true);
    expect((await status(ben)).canWrite).toBe(true);
    const taken = writerViewSchema.parse(await idleTakeover(owned.userID, current.epoch));
    expect(taken.canWrite).toBe(true);
    await expect(idleTakeover(ben, current.epoch)).rejects.toThrow();
    const releaseID = uid();
    stopped = false;
    await expect(release(owned.userID, releaseID, taken.epoch)).rejects.toThrow("Release saved");
    expect(await status(ben)).toMatchObject({
      state: "handoff",
      handoffKind: "release",
      canWrite: false,
    });
    await expect(writers.takeOver(owned.changeID, ben, uid())).rejects.toThrow(
      "already in progress",
    );
    stopped = true;
    expect(writerViewSchema.parse(await release(owned.userID, releaseID, taken.epoch)).state).toBe(
      "unassigned",
    );
    expect(writerViewSchema.parse(await release(owned.userID, releaseID, taken.epoch)).state).toBe(
      "unassigned",
    );
    const available = await status(ben);
    expect(
      writerViewSchema.parse(
        await native(ben, "takeOverChangeEditing", [
          owned.changeID,
          { commandID: uid(), epoch: available.epoch },
        ]),
      ).canWrite,
    ).toBe(true);
    expect(owned.requests()).toBe(0);
    const decisions = await sql<{ kind: string }[]>`
      SELECT payload->>'kind' AS kind FROM kabiro.audit_event
      WHERE kind='access.change_editing_decision' AND scope_type='change' AND scope_id=${owned.changeID}
      ORDER BY created_at`;
    expect(decisions.map((r) => r.kind)).toEqual([
      "idle-takeover",
      "idle-takeover",
      "release",
      "takeover",
    ]);
    const beforeAgent = await status(ben);
    await createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, ben, {
      kind: "change-start",
      commandId: uid(),
    });
    const effectsBeforeStale = effects.length;
    now += 24 * 60 * 60_000;
    expect((await status(owned.userID)).presence).toBeNull();
    await expect(idleTakeover(owned.userID, beforeAgent.epoch)).rejects.toThrow("only");
    await expect(
      writers.takeOver(
        owned.changeID,
        owned.userID,
        uid(),
        undefined,
        undefined,
        beforeAgent.epoch,
      ),
    ).rejects.toThrow("writer changed");
    expect(effects.length).toBe(effectsBeforeStale);
  } finally {
    await owned.dispose();
  }
});
