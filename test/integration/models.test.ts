import { expect, test } from "bun:test";
import type { ModelProbeResult } from "#domain/models";
import { runtimeModelToken } from "#domain/runtime";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import {
  createModelConnections,
  type StoredModelConnection,
} from "../../apps/kabiro/src/agents/models/connections";
import { createModelSettingsController } from "../../apps/kabiro/src/agents/models/controller";
import { createModelRelay } from "../../apps/kabiro/src/agents/models/relay";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/turn-authority/api";
import { maximumHTTPRequestBytes } from "../../apps/kabiro/src/platform/server/http";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import {
  claimAndDispatchTurn,
  createMemorySecrets,
  seedUser,
  uid,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";

test(
  "model connections, scoped hierarchy, Build admission, and >4MB relay enforce authority, CAS, and bounds",
  () =>
    withOwnedResource(fixture, async (owned) => {
      const db = owned.database;
      const manager = await seedUser(db.client, { name: "Mgr", admin: true });
      const outsider = await seedUser(db.client, { name: "Outsider" });
      const stored = new Map<string, StoredModelConnection>();
      let status: ModelProbeResult["status"] = "ready";
      let discovered = ["discovered-alpha", "discovered-beta"];

      // 1. Model connections enforce System Manager authority, secret masking, CAS, origin allowlist, and probe gating.
      const ctrl = createModelConnections(
        db,
        createMemorySecrets(stored),
        [],
        async ({ modelId }) => ({
          status,
          modelId,
          toolCall: status === "ready",
          structuredOutput: status === "ready",
          limits: { requests: null, tokens: null, remainingRequests: null, remainingTokens: null },
        }),
        async () => discovered,
      );
      const settings = createModelSettingsController(db, {
        planningModelId: "system-model",
        buildModelId: "system-model",
        models: ["system-model", "project-model", "personal-model"],
        baseURL: undefined,
        apiKey: undefined,
      });
      const connectionID = uid();
      const base = {
        commandID: uid(),
        connectionID,
        version: 0,
        provider: "openai" as const,
        endpoint: null,
        apiKey: "secret-1",
      };
      await expect(ctrl.save(outsider, base)).rejects.toThrow("System Manager");
      const saved = await ctrl.save(manager, base);
      expect([saved.version, saved.configured, JSON.stringify(saved).includes("secret-1")]).toEqual(
        [1, true, false],
      );
      discovered = [];
      const next = { ...base, version: 1, commandID: uid(), apiKey: "secret-2" };
      const race = await Promise.allSettled([
        ctrl.save(manager, next),
        ctrl.save(manager, { ...next, commandID: uid() }),
      ]);
      expect(race.map((v) => v.status).sort()).toEqual(["fulfilled", "rejected"]);
      await expect(
        ctrl.save(manager, {
          ...next,
          commandID: uid(),
          version: 2,
          endpoint: "https://bad.test/v1",
        }),
      ).rejects.toThrow("modelAllowedOrigins");

      const select = (role: "planning" | "build", modelId: string, settingsVersion: number) =>
        ctrl.selectRole(
          manager,
          {
            commandID: uid(),
            settingsVersion,
            connectionID,
            version: 1,
            role,
            modelId,
            confirmInference: true,
          },
          new AbortController().signal,
        );
      expect((await select("planning", "fast", 0)).status).toBe("ready");
      expect((await select("build", "sol", 1)).status).toBe("ready");
      const cur = await settings.get();
      status = "unsupported";
      await select("build", "bad", cur.version);
      expect(await settings.get()).toEqual(cur);

      // 2. Scoped project & personal model hierarchy + idempotent Build admission.
      await expect(
        settings.setProject(owned.projectID, owned.userID, {
          version: 0,
          planningModelId: "project-model",
          buildModelId: "project-model",
        }),
      ).rejects.toThrow("Manager");
      await db.client`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${owned.projectID} AND user_id=${owned.userID}`;
      await settings.setProject(owned.projectID, owned.userID, {
        version: 0,
        planningModelId: "project-model",
        buildModelId: "project-model",
      });
      await expect(
        settings.setPersonal(owned.projectID, owned.userID, {
          version: 0,
          planningModelId: "personal-model",
          buildModelId: "unapproved-model",
        }),
      ).rejects.toThrow();
      await settings.setPersonal(owned.projectID, owned.userID, {
        version: 0,
        planningModelId: "personal-model",
        buildModelId: "personal-model",
      });
      const admission = createChangeAdmission(db, (sql, ctx) =>
        settings.resolve("build", sql, ctx),
      );
      const turns = createAgentTurnStore(db);
      const cmdId = uid();
      const turn1 = await admission.admit(owned.changeID, owned.userID, {
        kind: "change-start",
        commandId: cmdId,
      });
      expect(turn1.turn.authority.modelId).toBe("personal-model");
      expect(
        (
          await admission.admit(owned.changeID, owned.userID, {
            kind: "change-start",
            commandId: cmdId,
          })
        ).turn.id,
      ).toBe(turn1.turn.id);

      // 3. Model relay enforces auth/size/stop bounds and streams >4MB media payloads.
      await withMockHttpServer(
        async (req) => {
          expect(req.headers.get("authorization")).toBe("Bearer key");
          return new Response("data: ok\n\n", {
            headers: { "content-type": "text/event-stream", "x-secret-header": "never" },
          });
        },
        async ({ url }) => {
          const owner = await claimAndDispatchTurn(db, turn1.turn.id);
          await db.client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${owner.id}`;
          await db.client`UPDATE kabiro.change SET session_active_turn_id=${owner.id}, session_state='working', opencode_session_id=(SELECT coding_session_id FROM kabiro.agent_turn WHERE id=${owner.id}) WHERE id=${owned.changeID}`;
          const secret = "relay-secret";
          const relay = createModelRelay(db, secret, { baseURL: `${url}/v1`, apiKey: "key" });
          const req = (
            body: BodyInit = JSON.stringify({
              model: buildModelID,
              stream: true,
              reasoning: { effort: "medium" },
            }),
            token?: string,
          ) =>
            new Request("http://kabiro.invalid/internal/model", {
              method: "POST",
              headers: {
                authorization: `Bearer ${token ?? runtimeModelToken(secret, owned.attemptID, 1)}`,
                "content-type": "application/json",
              },
              body,
            });
          expect(
            (await relay(req(undefined, "invalid"), owned.attemptID, "responses")).status,
          ).toBe(401);
          const big = req();
          big.headers.set("content-length", String(maximumHTTPRequestBytes + 1));
          expect((await relay(big, owned.attemptID, "responses")).status).toBe(413);
          const media = JSON.stringify({
            model: buildModelID,
            stream: true,
            reasoning: { effort: "medium" },
            input: [
              {
                role: "user",
                content: [
                  {
                    type: "input_image",
                    image_url: `data:image/jpeg;base64,${Buffer.alloc(3_200_000, 0xab).toString("base64")}`,
                  },
                ],
              },
            ],
          });
          const ok = await relay(req(media), owned.attemptID, "responses");
          expect([ok.status, ok.headers.get("x-secret-header")]).toEqual([200, null]);
          await db.client`UPDATE kabiro.change SET session_state='stopped' WHERE id=${owned.changeID}`;
          expect((await relay(req(), owned.attemptID, "responses")).status).toBe(403);
          await turns.settle(owner.id, "stopped", "Done");
        },
      );
    }),
  45_000,
);
