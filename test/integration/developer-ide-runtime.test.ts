import { expect, test } from "bun:test";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createDeveloperIDERuntime } from "../../apps/kabiro/src/coding/workspace/developer-ide-runtime";
import { createAccountRevocation } from "../../apps/kabiro/src/platform/access/revocation";
import {
  createProjectAppPreviews,
  createRuntimeAccess,
} from "../../apps/kabiro/src/platform/access/runtime";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";

const uid = () => crypto.randomUUID();

async function withProcess(
  fn: (ctx: {
    database: ReturnType<Awaited<ReturnType<typeof kabiroProcess>>["connect"]>;
    owned: Awaited<ReturnType<typeof fixture>>;
  }) => Promise<void>,
) {
  const proc = await kabiroProcess();
  const database = proc.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    await fn({ database, owned });
  } finally {
    await database.client.end({ timeout: 2 });
    await proc.dispose();
  }
}

test(
  "independent editor execution is exact-Workspace/Attempt-bound, explicitly prepared and role/session revocable",
  () =>
    withProcess(async ({ database, owned }) => {
      const sql = database.client;
      const sessionID = uid();
      let starts = 0;
      const closed: Array<[string, string]> = [];
      const actions: Array<[string, string, string]> = [];
      const access = createRuntimeAccess(database, (token) => owned.hub.revokeAccess(token));
      const runtime = createDeveloperIDERuntime(
        database,
        {
          start: async () => {
            starts++;
            return null;
          },
          startPersisted: async (changeID, userID) => {
            expect([changeID, userID]).toEqual([owned.changeID, owned.userID]);
            starts++;
            return null;
          },
          pause: async () => {
            throw new Error("Unexpected compute Pause");
          },
          get: async () => null,
          processOutput: async (attemptID) => ({
            processes: [{ name: "app", state: "running" as const, output: attemptID }],
          }),
          processAction: async (attemptID, name, action) => {
            actions.push([attemptID, name, action]);
            return { processes: [] };
          },
          closeTerminal: async (attemptID, terminalID) => {
            closed.push([attemptID, terminalID]);
            return { closed: true };
          },
        },
        owned.hub,
        access,
      );
      const [source] = await sql<{ id: string }[]>`
        SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`;
      if (!source) throw new Error("Missing owned Workspace");
      await sql`INSERT INTO auth.session(id,token,user_id,expires_at) VALUES(${sessionID},${uid()},${owned.userID},now()+interval '1 hour')`;
      const auth = {
        token: "owned-editor-token",
        grant: {
          userID: owned.userID,
          sessionID,
          epoch: 1,
          expires: Date.now() + 60_000,
          embedded: true,
        },
      };
      const prefix = `/__kabiro/workspaces/${source.id}/runtime`;
      const writerPath = `/__kabiro/workspaces/${source.id}/writer`;
      const call = (path: string, method = "GET") =>
        runtime.route(path, new Request("http://editor.invalid/", { method }), auth);
      expect(await (await call(prefix))?.json()).toEqual({
        workspaceID: source.id,
        kind: "ticket",
        attemptID: owned.attemptID,
        state: "ready",
        failure: null,
      });
      expect(await (await call(writerPath))?.json()).toEqual({
        state: "human",
        canWrite: true,
        yours: true,
      });
      expect((await call(writerPath, "POST"))?.status).toBe(405);
      expect(await call(`${writerPath}/activity`, "POST")).toBeUndefined();
      expect(await call(`${writerPath}/release`, "POST")).toBeUndefined();
      expect(await call(`${writerPath}/idle-takeover`, "POST")).toBeUndefined();
      expect(starts).toBe(0);
      const terminal = `${prefix}/${owned.attemptID}/terminal/terminal-a`;
      const language = `${prefix}/${owned.attemptID}/language/typescript`;
      const activeTurnID = uid();
      await sql`INSERT INTO kabiro.agent_turn(id,command_id,project_id,ticket_id,change_id,state,input,authority,created_by)
        VALUES(${activeTurnID},${uid()},${owned.projectID},${owned.ticketID},${owned.changeID},'pending','{"kind":"change-prompt"}'::jsonb,'{"mode":"build"}'::jsonb,${owned.userID})`;
      expect(await (await call(writerPath))?.json()).toEqual({
        state: "agent",
        canWrite: false,
        yours: false,
      });
      await expect(runtime.socketData(language, auth)).rejects.toThrow("Coding agent is working");
      await expect(runtime.socketData(terminal, auth)).rejects.toThrow("Coding agent is working");
      await expect(
        call(`${prefix}/${owned.attemptID}/processes/app/restart`, "POST"),
      ).rejects.toThrow("Coding agent is working");
      await expect(call(`${prefix}/activity`, "POST")).rejects.toThrow("Coding agent is working");
      expect(actions).toHaveLength(0);
      await sql`DELETE FROM kabiro.agent_turn WHERE id=${activeTurnID}`;
      expect((await call(`${prefix}/activity`, "POST"))?.status).toBe(204);
      expect(await call(`${prefix}/start-fresh`, "POST")).toBeUndefined();
      expect(await call(`${prefix}/start-fresh`, "GET")).toBeUndefined();
      expect(starts).toBe(0);
      const data = await runtime.socketData(terminal, auth);
      expect(data?.kind).toBe("browser");
      if (data?.kind !== "browser" || !data.accessToken)
        throw new Error("Expected bounded runtime grant");
      expect(data).toMatchObject({ attemptID: owned.attemptID, path: "/terminal-a" });
      expect(access.has(data.accessToken)).toBe(true);
      expect(await runtime.socketData(terminal, auth)).toEqual(data);
      expect(await runtime.socketData(language, auth)).toEqual({
        ...data,
        channel: "language",
        path: `/typescript/${source.id}`,
      });
      expect(
        await runtime.socketData(`${prefix}/${owned.attemptID}/language/shell`, auth),
      ).toBeUndefined();
      await expect(
        runtime.socketData(language.replace(owned.attemptID, uid()), auth),
      ).rejects.toThrow("not connected");
      expect(starts).toBe(0);
      const reader = (
        await call(`${prefix}/${owned.attemptID}/processes/events`)
      )?.body?.getReader();
      expect(reader).toBeDefined();
      await reader?.read();
      await call(`${prefix}/${owned.attemptID}/processes/app/restart`, "POST");
      await call(`${prefix}/${owned.attemptID}/terminals/terminal-a`, "DELETE");
      expect(actions).toEqual([[owned.attemptID, "app", "restart"]]);
      expect(closed).toEqual([[owned.attemptID, "terminal-a"]]);
      await expect(
        runtime.socketData(`${prefix}/${uid()}/terminal/terminal-a`, auth),
      ).rejects.toThrow("not connected");
      await expect(runtime.socketData(terminal.replace(source.id, uid()), auth)).rejects.toThrow(
        "Workspace not found",
      );
      expect(
        await call(`${prefix}/${owned.attemptID}/processes/opencode/stop`, "POST"),
      ).toBeUndefined();
      expect(
        await sql`SELECT id FROM kabiro.agent_turn WHERE project_id=${owned.projectID}`,
      ).toHaveLength(0);
      runtime.revokeEditor(auth.token);
      expect(access.has(data.accessToken)).toBe(false);
      expect((await reader?.read())?.done).toBe(true);
      await call(`${prefix}/ensure`, "POST");
      expect(starts).toBe(1);
      await sql`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
      await expect(call(`${prefix}/activity`, "POST")).rejects.toThrow("not running");
      await expect(runtime.socketData(terminal, auth)).rejects.toThrow("not connected");
      await expect(runtime.socketData(language, auth)).rejects.toThrow("not connected");
      await expect(
        call(`${prefix}/${owned.attemptID}/terminals/terminal-a`, "DELETE"),
      ).rejects.toThrow("not connected");
      expect(closed).toHaveLength(1);
      const replacement = uid();
      await sql.begin(async (tx) => {
        await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,change_id,workspace_id,generation,revision,state,
          created_by,atespace,meta)
          VALUES(${replacement},${owned.projectID},${owned.changeID},${source.id},2,${"a".repeat(40)},
            'create-intended',${owned.userID},${`fa-${replacement.replaceAll("-", "")}`},
            jsonb_build_object('parentConnectorTokenHash',${"d".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${replacement.replaceAll("-", "")}`}::text,'bindingIntent','{}'::jsonb))`;
        await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacement}`;
      });
      expect(await (await call(prefix))?.json()).toMatchObject({
        attemptID: owned.attemptID,
        state: "stopped",
      });
      await expect(
        runtime.socketData(terminal.replace(owned.attemptID, replacement), auth),
      ).rejects.toThrow("not connected");
      expect(starts).toBe(1);
      await sql`UPDATE kabiro.change SET state='cancelled',cancelled_at=now() WHERE id=${owned.changeID}`;
      expect(await (await call(writerPath))?.json()).toEqual({
        state: "unavailable",
        canWrite: false,
        yours: false,
      });
      await sql`UPDATE kabiro.change SET state='active',cancelled_at=NULL WHERE id=${owned.changeID}`;
      await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
      await expect(call(prefix)).rejects.toThrow("Developer access required");
      await expect(call(`${prefix}/ensure`, "POST")).rejects.toThrow("Developer access required");
      expect(starts).toBe(1);
    }),
  15_000,
);

test(
  "paused App projections retain declared channels without waking execution or reading a live Connector",
  () =>
    withProcess(async ({ database, owned }) => {
      const sql = database.client;
      await sql`UPDATE kabiro.runtime_attempt SET declared_apps=${JSON.stringify(["app", "app-worker"])}::text::jsonb,state='paused' WHERE id=${owned.attemptID}`;
      const previews = createProjectAppPreviews(database, () => {
        throw new Error("Retained App routes must not depend on live processes");
      });
      expect((await previews(owned.projectID, owned.userID)).map((a) => a.channel)).toEqual([
        "app",
        "app-worker",
      ]);
      const { turn } = await createAgentTurnStore(database).admit(
        {
          kind: "change-start",
          commandId: uid(),
          projectId: owned.projectID,
          ticketId: owned.ticketID,
          changeId: owned.changeID,
          conversationId: null,
          createdBy: owned.userID,
        },
        { mode: "build", modelId: "owned-no-inference", requirementRevisionId: owned.revisionID },
      );
      const stoppedRuntime: string[] = [];
      const stoppedAgent: string[] = [];
      let loseForgeReply = false;
      const revoke = createAccountRevocation({
        database,
        sweepRuntime: async () => {},
        reconcileEditor: async () => {},
        reconcileSources: async () => {},
        stopRuntime: async (id) => void stoppedRuntime.push(id),
        stopAgent: async (id) => void stoppedAgent.push(id),
        reconcileForge: async () => {
          if (loseForgeReply) throw new Error("Owned lost Forge reconciliation reply");
        },
      });
      await revoke(owned.userID, false);
      expect([stoppedRuntime, stoppedAgent]).toEqual([[], []]);
      await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
      expect(await previews(owned.projectID, owned.userID)).toHaveLength(2);
      await revoke(owned.userID, false);
      expect([stoppedRuntime, stoppedAgent]).toEqual([[owned.attemptID], []]);
      expect(
        await sql`SELECT id FROM kabiro.agent_turn WHERE project_id=${owned.projectID}`,
      ).toHaveLength(1);
      expect(
        (
          await sql<
            { state: string }[]
          >`SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`
        )[0]?.state,
      ).toBe("paused");
      await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${owned.userID}`;
      loseForgeReply = true;
      await expect(revoke(owned.userID, true)).rejects.toThrow("lost Forge reconciliation");
      expect([stoppedRuntime, stoppedAgent]).toEqual([
        [owned.attemptID, owned.attemptID],
        [owned.changeID],
      ]);
      expect(
        (await sql`SELECT state FROM kabiro.agent_turn WHERE id=${turn.id}`)[0]?.["state"],
      ).toBe("pending");
    }),
  15_000,
);
