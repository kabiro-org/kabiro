import { expect, test } from "bun:test";
import { createAccountRevocation } from "../../apps/kabiro/src/access/account-revocation";
import { createProjectAppPreviews } from "../../apps/kabiro/src/access/previews";
import { createRuntimeAccess } from "../../apps/kabiro/src/access/runtime";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import { createDeveloperIDERuntime } from "../../apps/kabiro/src/workspace/developer-ide-runtime";
import { fixture } from "../fixtures/change-agent-turns";
import { factoryProcess } from "../fixtures/factory-process";

test("independent editor execution is exact-Workspace/Attempt-bound, explicitly prepared and role/session revocable", async () => {
  const process = await factoryProcess();
  const database = process.connect();
  const owned = await fixture(undefined, undefined, database);
  const sessionID = crypto.randomUUID();
  let starts = 0;
  const closed: Array<[string, string]> = [];
  const actions: Array<[string, string, string]> = [];
  const access = createRuntimeAccess(database, (token) => owned.hub.revokeAccess(token));
  const runtime = createDeveloperIDERuntime(
    database,
    {
      async start() {
        starts++;
        return null;
      },
      async startPersisted(changeID, userID) {
        expect(changeID).toBe(owned.changeID);
        expect(userID).toBe(owned.userID);
        starts++;
        return null;
      },
      async pause() {
        throw new Error("Unexpected compute Pause");
      },
      async get() {
        return null;
      },
      async processOutput(attemptID) {
        return { processes: [{ name: "app", state: "running" as const, output: attemptID }] };
      },
      async processAction(attemptID, name, action) {
        actions.push([attemptID, name, action]);
        return { processes: [] };
      },
      async closeTerminal(attemptID, terminalID) {
        closed.push([attemptID, terminalID]);
        return { closed: true };
      },
    },
    owned.hub,
    access,
  );
  try {
    const [source] = await database.client<
      Array<{ id: string }>
    >`SELECT id FROM kabiro.development_workspace WHERE change_id=${owned.changeID}`;
    if (!source) throw new Error("Missing owned Workspace");
    await database.client`INSERT INTO auth.session(id,token,user_id,expires_at) VALUES(${sessionID},${crypto.randomUUID()},${owned.userID},now()+interval '1 hour')`;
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
    const prefix = `/__factory/workspaces/${source.id}/runtime`;
    const request = (method = "GET") => new Request("http://editor.invalid/", { method });
    const current = await runtime.route(prefix, request(), auth);
    expect(await current?.json()).toEqual({
      workspaceID: source.id,
      kind: "ticket",
      attemptID: owned.attemptID,
      state: "ready",
      failure: null,
    });
    expect(starts).toBe(0);
    const terminal = `${prefix}/${owned.attemptID}/terminal/terminal-a`;
    const language = `${prefix}/${owned.attemptID}/language/typescript`;
    await expect(runtime.socketData(language, auth)).rejects.toThrow("observation-only");
    await expect(runtime.socketData(terminal, auth)).rejects.toThrow("observation-only");
    await expect(
      runtime.route(`${prefix}/${owned.attemptID}/processes/app/restart`, request("POST"), auth),
    ).rejects.toThrow("observation-only");
    await expect(runtime.route(`${prefix}/activity`, request("POST"), auth)).rejects.toThrow(
      "observation-only",
    );
    expect(actions).toHaveLength(0);
    await database.client`UPDATE kabiro.change_writer SET state='human',user_id=${owned.userID} WHERE change_id=${owned.changeID}`;
    expect((await runtime.route(`${prefix}/activity`, request("POST"), auth))?.status).toBe(204);
    expect(starts).toBe(0);
    // Removed recovery routes must not fall through to ordinary compute Start.
    expect(await runtime.route(`${prefix}/start-fresh`, request("POST"), auth)).toBeUndefined();
    expect(await runtime.route(`${prefix}/start-fresh`, request("GET"), auth)).toBeUndefined();
    expect(starts).toBe(0);
    const data = await runtime.socketData(terminal, auth);
    expect(data?.kind).toBe("browser");
    if (data?.kind !== "browser" || !data.accessToken)
      throw new Error("Expected bounded runtime grant");
    expect(data.attemptID).toBe(owned.attemptID);
    expect(data.path).toBe("/terminal-a");
    expect(access.has(data.accessToken)).toBe(true);
    expect(await runtime.socketData(terminal, auth)).toEqual(data);
    const tools = await runtime.socketData(language, auth);
    expect(tools).toEqual({ ...data, channel: "language", path: `/typescript/${source.id}` });
    expect(
      await runtime.socketData(`${prefix}/${owned.attemptID}/language/shell`, auth),
    ).toBeUndefined();
    await expect(
      runtime.socketData(language.replace(owned.attemptID, crypto.randomUUID()), auth),
    ).rejects.toThrow("not connected");
    expect(starts).toBe(0);
    const stream = await runtime.route(
      `${prefix}/${owned.attemptID}/processes/events`,
      request(),
      auth,
    );
    const reader = stream?.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.read();
    await runtime.route(
      `${prefix}/${owned.attemptID}/processes/app/restart`,
      request("POST"),
      auth,
    );
    await runtime.route(
      `${prefix}/${owned.attemptID}/terminals/terminal-a`,
      request("DELETE"),
      auth,
    );
    expect(actions).toEqual([[owned.attemptID, "app", "restart"]]);
    expect(closed).toEqual([[owned.attemptID, "terminal-a"]]);
    await expect(
      runtime.socketData(`${prefix}/${crypto.randomUUID()}/terminal/terminal-a`, auth),
    ).rejects.toThrow("not connected");
    await expect(
      runtime.socketData(terminal.replace(source.id, crypto.randomUUID()), auth),
    ).rejects.toThrow("Workspace not found");
    expect(
      await runtime.route(
        `${prefix}/${owned.attemptID}/processes/opencode/stop`,
        request("POST"),
        auth,
      ),
    ).toBeUndefined();
    expect(
      await database.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${owned.projectID}`,
    ).toHaveLength(0);
    runtime.revokeEditor(auth.token);
    expect(access.has(data.accessToken)).toBe(false);
    expect((await reader?.read())?.done).toBe(true);
    await runtime.route(`${prefix}/ensure`, request("POST"), auth);
    expect(starts).toBe(1);
    await database.client`UPDATE kabiro.runtime_attempt SET state='stopped' WHERE id=${owned.attemptID}`;
    await expect(runtime.route(`${prefix}/activity`, request("POST"), auth)).rejects.toThrow(
      "not running",
    );
    await expect(runtime.socketData(terminal, auth)).rejects.toThrow("not connected");
    await expect(runtime.socketData(language, auth)).rejects.toThrow("not connected");
    await expect(
      runtime.route(`${prefix}/${owned.attemptID}/terminals/terminal-a`, request("DELETE"), auth),
    ).rejects.toThrow("not connected");
    expect(closed).toHaveLength(1);
    const replacement = crypto.randomUUID();
    await database.client.begin(async (sql) => {
      await sql`INSERT INTO kabiro.runtime_attempt(id,project_id,change_id,workspace_id,generation,revision,state,
        parent_connector_token_hash,create_intended_at,created_by,atespace,actor_name,binding_intent)
        VALUES(${replacement},${owned.projectID},${owned.changeID},${source.id},2,${"a".repeat(40)},
          'create-intended',${"d".repeat(64)},now(),${owned.userID},
          ${`fa-${replacement.replaceAll("-", "")}`},${`runtime-${replacement.replaceAll("-", "")}`},'{}')`;
      await sql`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${replacement}`;
    });
    // A newer generation is not this Ticket's selected Attempt until its owner links it.
    expect(await (await runtime.route(prefix, request(), auth))?.json()).toMatchObject({
      attemptID: owned.attemptID,
      state: "stopped",
    });
    await expect(
      runtime.socketData(terminal.replace(owned.attemptID, replacement), auth),
    ).rejects.toThrow("not connected");
    expect(starts).toBe(1);
    await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    await expect(runtime.route(prefix, request(), auth)).rejects.toThrow(
      "Developer access required",
    );
    await expect(runtime.route(`${prefix}/ensure`, request("POST"), auth)).rejects.toThrow(
      "Developer access required",
    );
    expect(starts).toBe(1);
  } finally {
    await database.client.end({ timeout: 2 });
    await process.dispose();
  }
}, 15_000);

test("paused App projections retain declared channels without waking execution or reading a live Connector", async () => {
  const process = await factoryProcess();
  const database = process.connect();
  try {
    const owned = await fixture(undefined, undefined, database);
    await database.client`UPDATE kabiro.runtime_attempt SET
      declared_apps=${JSON.stringify(["app", "app-worker"])}::text::jsonb,state='paused'
      WHERE id=${owned.attemptID}`;
    const previews = createProjectAppPreviews(database, () => {
      throw new Error("Retained App routes must not depend on live processes");
    });
    expect((await previews(owned.projectID, owned.userID)).map((app) => app.channel)).toEqual([
      "app",
      "app-worker",
    ]);
    await expect(
      (async () => {
        await database.client`UPDATE kabiro.runtime_attempt SET declared_apps='["app-other"]'::jsonb
        WHERE id=${owned.attemptID}`;
      })(),
    ).rejects.toThrow("immutable");
    const { turn } = await createAgentTurnStore(database).admit(
      {
        kind: "change-start",
        commandId: crypto.randomUUID(),
        projectId: owned.projectID,
        ticketId: owned.ticketID,
        changeId: owned.changeID,
        conversationId: null,
        createdBy: owned.userID,
      },
      { mode: "build", modelId: "owned-no-inference", requirementRevisionId: owned.revisionID },
    );
    await database.client`UPDATE kabiro.change_writer SET state='human',user_id=${owned.userID}
      WHERE change_id=${owned.changeID}`;
    const stoppedRuntime: string[] = [];
    const stoppedAgent: string[] = [];
    let loseForgeReply = false;
    const revoke = createAccountRevocation({
      database,
      sweepRuntime: async () => {},
      reconcileEditor: async () => {},
      reconcileSources: async () => {},
      stopRuntime: async (id) => {
        stoppedRuntime.push(id);
      },
      stopAgent: async (id) => {
        stoppedAgent.push(id);
      },
      reconcileForge: async () => {
        if (loseForgeReply) throw new Error("Owned lost Forge reconciliation reply");
      },
    });
    await revoke(owned.userID, false);
    expect(stoppedRuntime).toEqual([]);
    expect(stoppedAgent).toEqual([]);
    await database.client`UPDATE kabiro.project_membership SET role='product-contributor'
      WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
    expect(await previews(owned.projectID, owned.userID)).toHaveLength(2);
    await revoke(owned.userID, false);
    expect(stoppedRuntime).toEqual([owned.attemptID]);
    expect(stoppedAgent).toEqual([]);
    expect(
      await database.client`SELECT id FROM kabiro.agent_turn WHERE project_id=${owned.projectID}`,
    ).toHaveLength(1);
    const [attempt] = await database.client<Array<{ state: string }>>`
      SELECT state FROM kabiro.runtime_attempt WHERE id=${owned.attemptID}`;
    expect(attempt?.state).toBe("paused");
    await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${owned.userID}`;
    loseForgeReply = true;
    await expect(revoke(owned.userID, true)).rejects.toThrow("lost Forge reconciliation");
    expect(stoppedRuntime).toEqual([owned.attemptID, owned.attemptID]);
    expect(stoppedAgent).toEqual([owned.changeID]);
    expect(
      (await database.client`SELECT state FROM kabiro.agent_turn WHERE id=${turn.id}`)[0]?.[
        "state"
      ],
    ).toBe("pending");
  } finally {
    await database.client.end({ timeout: 2 });
    await process.dispose();
  }
}, 15_000);
