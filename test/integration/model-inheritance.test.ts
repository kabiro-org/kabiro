import { expect, test } from "bun:test";
import { inheritedModelSettingsView } from "#domain/conversation/model-inheritance";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import { createProjectAgentController } from "../../apps/kabiro/src/agents/project-agent/controller";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { fixture } from "../fixtures/change-agent-turns";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  callKabiroFunction,
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";

const uid = () => crypto.randomUUID();
const administrator = "01994a7d-0000-7000-8000-000000000001";
const systemModel = "system-model";
const models = [systemModel, "project-model", "personal-model"];
const environment = {
  planningModelId: systemModel,
  buildModelId: systemModel,
  models,
  baseURL: undefined,
  apiKey: undefined,
};

test("scoped model commands enforce hierarchy, roles, Reset and CAS across restart", async () => {
  const process = await kabiroProcess(undefined, {
    KABIRO_PROJECT_AGENT_MODEL: systemModel,
    KABIRO_AGENT_MODEL_ID: systemModel,
    KABIRO_MODEL_IDS: models.join(","),
  });
  const database = process.connect();
  let owned: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    const firstProcess = await process.start();
    owned = await fixture(undefined, undefined, database);
    const settings = createModelSettingsController(database, environment);
    const adminCookie = await process.signIn();
    const email = `model-manager-${uid()}@kabiro.local`;
    await database.client`UPDATE auth."user" SET email = ${email} WHERE id = ${owned.userID}`;
    await database.client`INSERT INTO auth.account(id, account_id, provider_id, user_id, password)
      SELECT ${uid()}, ${owned.userID}, 'credential', ${owned.userID}, password FROM auth.account WHERE user_id = ${administrator} AND provider_id = 'credential'`;
    const login = await fetch(`${process.base}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { origin: process.base, "content-type": "application/json" },
      body: JSON.stringify({ email, password: "owned-process-password-not-a-secret" }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((i) => i.split(";")[0])
      .join("; ");
    const headers = { cookie, origin: process.base, "content-type": "application/json" };
    const projectID = owned.projectID;
    const read = async () =>
      inheritedModelSettingsView.parse(
        await serverCall(
          callKabiroFunction(process.base, "getProjectModels", [projectID], headers),
        ),
      );
    const write = async (scope: "project" | "personal", body: unknown) => {
      const result = await decodeResponse<ServerResult<unknown>>(
        await fetch(
          await kabiroFunctionRequest(
            process.base,
            scope === "personal" ? "savePersonalModels" : "saveProjectModels",
            [projectID, body],
            headers,
          ),
        ),
      );
      if (!result) throw new Error("Scoped model command returned no result");
      return result.ok ? 200 : result.status;
    };

    const initial = await read();
    expect(initial.canManageProject).toBe(false);
    expect(initial.effective.build.source).toBe("system");
    expect(await write("project", initial.project)).toBe(403);
    expect(await callKabiroFunction(process.base, "getModelSettings", [], headers)).toMatchObject({
      ok: false,
      status: 403,
    });
    expect(
      await callKabiroFunction(process.base, "getProjectModels", [uid()], headers),
    ).toMatchObject({ ok: false, status: 404 });

    await database.client`UPDATE kabiro.project_membership SET manage_project = true WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
    const roleRule = {
      modelId: "project-model",
      models: ["project-model", "personal-model"],
      allowOverride: true,
    };
    const project = { ...initial.project, planning: roleRule, build: roleRule };
    expect(await write("project", project)).toBe(200);
    expect(await write("project", project)).toBe(409);
    expect((await read()).effective.build.source).toBe("project");

    const personal = {
      version: 0,
      planningModelId: "personal-model",
      buildModelId: "personal-model",
    };
    expect(await write("personal", { ...personal, userId: administrator })).toBe(400);
    expect(await write("personal", { ...personal, buildModelId: "system-model" })).toBe(409);
    expect(
      (await Promise.all([write("personal", personal), write("personal", personal)])).sort(),
    ).toEqual([200, 409]);
    const selected = await read();
    expect(selected.effective.build).toMatchObject({
      modelId: "personal-model",
      source: "personal",
    });
    expect(await settings.getInherited(owned.projectID, administrator)).toMatchObject({
      personal: { version: 0 },
      effective: { build: { modelId: "project-model" } },
    });

    await process.kill(firstProcess);
    await process.start();
    expect(await read()).toEqual(selected);
    expect(
      await write("personal", { ...selected.personal, planningModelId: null, buildModelId: null }),
    ).toBe(200);
    expect((await read()).effective.build.source).toBe("project");

    expect(
      await write("project", {
        ...(await read()).project,
        build: { ...roleRule, allowOverride: false },
      }),
    ).toBe(200);
    expect(
      await write("personal", { ...(await read()).personal, buildModelId: "personal-model" }),
    ).toBe(409);
    expect((await read()).effective.build.lockedReason).toBe("Locked by Project Manager");

    expect(
      (
        await callKabiroFunction(
          process.base,
          "saveModelSettings",
          [
            {
              version: 0,
              planningModelId: "system-model",
              buildModelId: "system-model",
              rules: {
                planning: { models, allowOverride: true },
                build: { models: ["system-model"], allowOverride: false },
              },
            },
          ],
          { ...headers, cookie: adminCookie },
        )
      ).ok,
    ).toBe(true);
    const locked = await read();
    expect(locked.effective.build).toMatchObject({
      allowOverride: false,
      lockedReason: "Locked by System Manager",
      available: false,
    });
    expect(
      await write("project", {
        ...locked.project,
        build: { modelId: "personal-model", models, allowOverride: true },
      }),
    ).toBe(409);
    expect(
      await write("project", {
        ...locked.project,
        build: { modelId: null, models: null, allowOverride: null },
      }),
    ).toBe(200);
    const reset = await read();
    expect(reset.effective.build).toMatchObject({ modelId: "system-model", available: true });

    await database.client`DELETE FROM kabiro.project_membership WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
    expect(
      await callKabiroFunction(process.base, "getProjectModels", [projectID], headers),
    ).toMatchObject({ ok: false, status: 404 });
    expect(
      await write("personal", { ...reset.personal, planningModelId: null, buildModelId: null }),
    ).toBe(404);
  } finally {
    try {
      if (owned) {
        const fixtureEmail = `build-turn-${owned.projectID.replaceAll("-", "").slice(0, 12)}@kabiro.local`;
        await database.client`UPDATE auth."user" SET email = ${fixtureEmail} WHERE id = ${owned.userID}`;
        await owned.dispose();
      } else await database.client.end();
    } finally {
      await process.dispose();
    }
  }
}, 60_000);

test("Build resolves the initiating human's model once; other viewers and settings cannot replace it", async () => {
  const processFixture = await kabiroProcess();
  const database = processFixture.connect();
  let owned: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    await processFixture.start();
    owned = await fixture(undefined, undefined, database);
    const settings = createModelSettingsController(database, environment);
    await settings.setProject(owned.projectID, administrator, {
      version: 0,
      planning: { modelId: "project-model", models: null, allowOverride: null },
      build: { modelId: "project-model", models: null, allowOverride: null },
    });
    await settings.setPersonal(owned.projectID, owned.userID, {
      version: 0,
      planningModelId: "personal-model",
      buildModelId: "personal-model",
    });
    const requestedModels: string[] = [];
    const provider = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const body = (await request.json()) as { model: string; stream?: boolean };
        requestedModels.push(body.model);
        const content = JSON.stringify({
          output: { kind: "answer", message: "Controlled planning response", citations: [] },
        });
        const common = { id: "chatcmpl-inherited-planning", created: 1, model: body.model };
        const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
        if (!body.stream)
          return Response.json({
            ...common,
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            usage,
          });
        const chunk = (delta: object, finish_reason: string | null, u?: object) =>
          `data: ${JSON.stringify({ ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }], ...(u ? { usage: u } : {}) })}\n\n`;
        return new Response(
          `${chunk({ role: "assistant", content }, null)}${chunk({}, "stop", usage)}data: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    const controlled = {
      KABIRO_PROJECT_AGENT_MODEL: systemModel,
      KABIRO_AGENT_MODEL_ID: systemModel,
      KABIRO_MODEL_IDS: models.join(","),
      KABIRO_MODEL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
      KABIRO_MODEL_API_KEY: "owned-inheritance-test-key",
      KABIRO_PLANNING_MODEL_BASE_URL: `http://127.0.0.1:${provider.port}/v1`,
      KABIRO_PLANNING_MODEL_API_KEY: "owned-inheritance-test-key",
    };
    const previous = Object.keys(controlled).map((k) => [k, process.env[k]] as const);
    try {
      Object.assign(process.env, controlled);
      const commandId = uid();
      await createProjectAgentController(database).message(
        owned.projectID,
        undefined,
        "Investigate inherited models",
        owned.userID,
        commandId,
      );
      expect(requestedModels).toEqual(["personal-model"]);
      expect(await createAgentTurnStore(database).getByCommand(commandId)).toMatchObject({
        state: "completed",
        authority: { modelId: "personal-model" },
      });
    } finally {
      await provider.stop(true);
      for (const [k, v] of previous) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const admission = createChangeAdmission(database, (sql, ctx) =>
      settings.resolve("build", sql, ctx),
    );
    const turns = createAgentTurnStore(database);
    const failTurn = async (id: string, reason: string) => {
      const owner = await turns.claimPending(id);
      if (!owner?.ownerToken) throw new Error("Owned turn not claimed");
      await turns.failPending(owner.id, owner.ownerToken, reason);
    };
    const first = await admission.admit(owned.changeID, owned.userID, {
      kind: "change-start",
      commandId: uid(),
    });
    expect(first.turn.authority.modelId).toBe("personal-model");
    await failTurn(first.turn.id, "Owned model admission");
    await settings.setPersonal(owned.projectID, owned.userID, {
      version: 1,
      planningModelId: null,
      buildModelId: null,
    });
    await settings.set(
      {
        version: 0,
        planningModelId: "system-model",
        buildModelId: "system-model",
        rules: {
          planning: { models, allowOverride: false },
          build: { models, allowOverride: false },
        },
      },
      administrator,
    );
    const next = await admission.admit(owned.changeID, administrator, {
      kind: "change-prompt",
      commandId: uid(),
      text: "Continue shared work",
    });
    expect(next.turn.authority.modelId).toBe("personal-model");
    await failTurn(next.turn.id, "Owned shared admission");
    expect(
      await database.client.begin((sql) =>
        settings.resolve("planning", sql, {
          projectID: owned?.projectID ?? "",
          userID: owned?.userID ?? "",
        }),
      ),
    ).toBe("system-model");
    await database.client`DELETE FROM kabiro.project_membership WHERE project_id = ${owned.projectID} AND user_id = ${owned.userID}`;
    await expect(
      admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: first.turn.commandId,
      }),
    ).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      admission.admit(owned.changeID, owned.userID, {
        kind: "change-prompt",
        commandId: uid(),
        text: "No revoked admission",
      }),
    ).rejects.toMatchObject({
      code: "not-found",
    });
    await expect(
      createProjectAgentController(database).message(
        owned.projectID,
        undefined,
        "No revoked planning",
        owned.userID,
        uid(),
      ),
    ).rejects.toMatchObject({ code: "not-found" });
  } finally {
    try {
      if (owned) {
        await database.client`DELETE FROM kabiro.ticket_conversation WHERE project_id = ${owned.projectID} AND created_by = ${owned.userID}`;
        await owned.dispose();
      } else await database.client.end();
    } finally {
      await processFixture.dispose();
    }
  }
}, 60_000);
