import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { monitoringView } from "#domain/monitoring";
import { mcpLibraryView } from "#domain/skills-and-mcp";
import {
  createMCPConnections,
  createMCPService,
} from "../../apps/kabiro/src/integrations/mcp/connections";
import {
  createMonitoringController,
  createMonitoringService,
} from "../../apps/kabiro/src/integrations/monitoring/controller";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { kabiroBuildDirectory } from "../../apps/kabiro/src/platform/server/build-directory";
import type { KabiroServices } from "../../apps/kabiro/src/platform/server-functions/context";
import { createServerFunctionEndpoint } from "../../apps/kabiro/src/platform/server-functions/endpoint";
import {
  type ServerResult,
  serverCall,
} from "../../apps/kabiro/src/platform/server-functions/result";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { kabiroProcess } from "../fixtures/kabiro-process";
import {
  decodeKabiroResponse as decodeResponse,
  kabiroFunctionRequest,
} from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

const uid = () => crypto.randomUUID();

test(
  "compiled MCP and Input commands enforce current SQL authority, exact revisions, CAS and no inference on settings changes",
  () =>
    withOwnedResource(kabiroProcess, async (owned) => {
      const database = owned.connect();
      const sql = database.client;
      try {
        const [member, outsider, libraryID, revisionID, inputID, epoch] = [
          uid(),
          uid(),
          uid(),
          uid(),
          uid(),
          uid(),
        ];
        const { userId: manager, projectId: project } = await seedProjectGraph(sql, {
          userName: "Owned native SQL account",
          projectName: "Owned native SQL Project",
          membership: false,
        });
        await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${manager}`;
        for (const id of [member, outsider])
          await sql`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},'Owned native SQL account',${`${id}@owned-native.test`},true)`;
        await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
        VALUES(${project},${member},'product-contributor',false,${manager})`;

        const origin = "https://kabiro.test";
        const wake: string[] = [];
        const connections = createMCPConnections(
          database,
          {
            configured: false,
            read: async () => undefined,
            create: async () => {
              throw new Error("This SQL proof performs no credential exchange");
            },
          },
          "owned-native-sql-key",
          origin,
        );
        const monitoring = createMonitoringController(
          database,
          "owned-native-input-key",
          origin,
          (id) => wake.push(id),
        );
        const entry: typeof import("../../apps/kabiro/src/start-server") = await import(
          pathToFileURL(resolve(kabiroBuildDirectory(), "server/entry.js")).href
        );
        const actors: readonly string[] = [manager, member, outsider];
        const endpoint = createServerFunctionEndpoint({
          origin,
          services: {
            mcp: createMCPService(connections),
            monitoring: createMonitoringService(monitoring, createAccessController(database)),
          } as KabiroServices,
          session: async (request) => {
            const actor = request.headers.get("x-owned-sql-actor");
            return actor && actors.includes(actor) ? { user: { id: actor } } : null;
          },
          maintenance: async () => false,
          requireFresh: async () => {},
          handle: async (request, options) => entry.default.fetch(request, options),
        });
        const call = async (actor: string, name: string, args: unknown[]) =>
          fixtureValue(
            await decodeResponse<ServerResult<unknown>>(
              await endpoint(
                await kabiroFunctionRequest(origin, name, args, { "x-owned-sql-actor": actor }),
              ),
            ),
            "Compiled SQL command result",
          );
        const ok = (actor: string, name: string, args: unknown[]) =>
          serverCall(call(actor, name, args));
        const definition = {
          libraryId: libraryID,
          revisionId: revisionID,
          expectedRevision: 0,
          scope: "personal",
          content: {
            name: "Owned SQL source",
            description: "Read approved context",
            endpoint: "https://source.example/mcp",
            provider: "custom",
            authentication: "none",
            roles: ["planning", "build"],
          },
        };

        expect(await call(member, "saveMCPDefinition", [definition])).toMatchObject({ ok: true });
        expect(await call(member, "saveMCPDefinition", [definition])).toMatchObject({ ok: true });
        expect(
          await call(member, "saveMCPDefinition", [{ ...definition, scope: "system" }]),
        ).toMatchObject({ ok: false, status: 403 });
        expect(mcpLibraryView.parse(await ok(outsider, "getMCPLibrary", [])).entries).toEqual([]);
        expect(
          await call(member, "saveMCPDefinition", [
            { ...definition, content: { ...definition.content, name: "Changed exact command" } },
          ]),
        ).toMatchObject({ ok: false, status: 409 });

        const [sharedID, sharedRevision] = [uid(), uid()];
        await ok(manager, "saveMCPDefinition", [
          { ...definition, libraryId: sharedID, revisionId: sharedRevision, scope: "system" },
        ]);
        const tools = [
          {
            name: "read_issue",
            description: "Read context",
            inputSchema: { type: "object" },
            digest: "a".repeat(64),
            readOnlyHint: true,
          },
          {
            name: "delete_issue",
            description: "Never approved",
            inputSchema: { type: "object" },
            digest: "b".repeat(64),
            readOnlyHint: false,
          },
        ];
        await sql`UPDATE kabiro.library_item
        SET connection_revision_id=${sharedRevision},connection_state='ready',connection_version=1,
            credential_epoch=${epoch},tools=${JSON.stringify(tools)}::jsonb,authorized_by=${manager}
        WHERE kind='mcp' AND id=${sharedID}`;
        const review = {
          expectedVersion: 1,
          tools: [{ name: "read_issue", digest: fixtureValue(tools[0], "tools[0]").digest }],
        };
        expect(await call(member, "reviewMCPAccess", [sharedID, review])).toMatchObject({
          ok: false,
          status: 403,
        });
        expect(
          await call(manager, "reviewMCPAccess", [
            sharedID,
            { ...review, tools: [{ name: "read_issue", digest: "wrong" }] },
          ]),
        ).toMatchObject({ ok: false, status: 409 });
        await ok(manager, "reviewMCPAccess", [sharedID, review]);
        const grant = { projectId: project, enabled: true, expectedVersion: 2 };
        expect(await call(member, "grantMCPProject", [sharedID, grant])).toMatchObject({
          ok: false,
          status: 403,
        });
        await ok(manager, "grantMCPProject", [sharedID, grant]);
        const choices = {
          libraryId: sharedID,
          revisionId: sharedRevision,
          scope: "personal",
          projectId: project,
          role: "planning",
          state: "enable",
          expectedVersion: 0,
        };
        await ok(member, "saveMCPChoice", [choices]);
        expect(await call(member, "saveMCPChoice", [choices])).toMatchObject({
          ok: false,
          status: 409,
        });
        const save = {
          id: inputID,
          commandId: uid(),
          expectedVersion: 0,
          name: "Owned Input",
          enabled: true,
          connectionIds: [sharedID],
        };
        expect(await call(member, "saveProjectMonitoring", [project, save])).toMatchObject({
          ok: false,
          status: 403,
        });
        const created = z
          .object({ url: z.url() })
          .parse(await ok(manager, "saveProjectMonitoring", [project, save]));
        for (const payload of [save, { ...save, name: "Changed command" }])
          expect(await call(manager, "saveProjectMonitoring", [project, payload])).toMatchObject({
            ok: false,
            status: 409,
          });
        expect(await call(outsider, "getProjectMonitoring", [project])).toMatchObject({
          ok: false,
          status: 404,
        });
        const disable = { commandId: uid(), expectedVersion: 1 };
        await ok(manager, "disableProjectMonitoring", [project, inputID, disable]);
        expect(
          await call(manager, "disableProjectMonitoring", [project, inputID, disable]),
        ).toMatchObject({ ok: false, status: 409 });
        const rotation = { commandId: uid(), expectedVersion: 2 };
        const rotated = z
          .object({ url: z.url() })
          .parse(await ok(manager, "rotateProjectMonitoring", [project, inputID, rotation]));
        expect(rotated.url).not.toBe(created.url);
        expect(
          await call(manager, "rotateProjectMonitoring", [project, inputID, rotation]),
        ).toMatchObject({ ok: false, status: 409 });
        const view = monitoringView.parse(await ok(manager, "getProjectMonitoring", [project]));
        expect(view.hooks).toMatchObject([{ id: inputID, enabled: false, version: 3 }]);
        expect(JSON.stringify(view)).not.toContain(new URL(rotated.url).pathname.split("/").at(-1));
        await ok(manager, "disconnectMCP", [sharedID]);
        const current = mcpLibraryView.parse(await ok(manager, "getMCPLibrary", [project]));
        expect(current.entries.find((e) => e.id === sharedID)?.connection).toMatchObject({
          state: "revoked",
          allowedTools: [],
        });
        await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${member}`;
        expect(await call(member, "getMCPLibrary", [project])).toMatchObject({
          ok: false,
          status: 403,
        });
        const [counts] = await sql`SELECT
        (SELECT count(*)::int FROM kabiro.agent_turn WHERE project_id=${project}) AS turns`;
        expect(counts).toMatchObject({ turns: 0 });
        expect(wake).toEqual([]);
      } finally {
        await sql.end();
      }
    }),
  60_000,
);
