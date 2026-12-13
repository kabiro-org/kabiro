import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { accountAccess, projectMembership } from "#db/schema";
import {
  searchProjectKnowledge,
  searchProjectTickets,
} from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
import { projectDevelopmentAuthorityIn } from "../../apps/kabiro/src/platform/access/authority";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { createRuntimeAccess } from "../../apps/kabiro/src/platform/access/runtime";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { fixture } from "../fixtures/change-agent-turns";
import { seedProjectGraph, withOwnedResource } from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { authenticatedBootstrap, callKabiroFunction } from "../fixtures/server-functions";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

type KabiroHost = Awaited<ReturnType<typeof kabiroProcess>>;
type KabiroDb = ReturnType<KabiroHost["connect"]>;

const uid = () => crypto.randomUUID();
const administrator = "01994a7d-0000-7000-8000-000000000001";

async function withProcessDb<T>(run: (host: KabiroHost, database: KabiroDb) => Promise<T>) {
  return withOwnedResource(kabiroProcess, async (host) => {
    const database = host.connect();
    try {
      return await run(host, database);
    } finally {
      await database.client.end();
    }
  });
}

async function signInEmail(base: string, email: string, password: string) {
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: base, "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  expect(res.status).toBe(200);
  return res.headers
    .getSetCookie()
    .map((i) => i.split(";")[0])
    .join("; ");
}

const makeFn =
  (base: string, defaultHeaders: Record<string, string>) =>
  <N extends Parameters<typeof callKabiroFunction>[1]>(
    name: N,
    args: unknown[],
    headers = defaultHeaders,
  ) =>
    callKabiroFunction(base, name, args as never, headers);

const makeHttp =
  (base: string) =>
  (path: string, headers: Record<string, string>, method = "GET", body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      redirect: "manual",
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

async function createMember(
  base: string,
  adminFn: ReturnType<typeof makeFn>,
  spec: {
    name: string;
    email: string;
    password: string;
    projectID: string;
    role?: "developer" | "product-contributor";
    manageProject?: boolean;
  },
) {
  const raw = await serverCall(
    adminFn("createAccount", [{ name: spec.name, email: spec.email, password: spec.password }]),
  );
  const user = z.object({ id: z.uuid() }).parse(raw);
  const memberPayload = {
    email: spec.email,
    role: spec.role ?? "developer",
    ...(spec.manageProject !== undefined ? { manageProject: spec.manageProject } : {}),
  };
  expect(await adminFn("saveProjectMember", [spec.projectID, memberPayload])).toMatchObject({
    ok: true,
  });
  const cookie = await signInEmail(base, spec.email, spec.password);
  return { user, raw, cookie };
}

test(
  "project authority retains share locks through concurrent account, directory, member and administrator revocation",
  () =>
    withProcessDb(async (_host, database) => {
      let revocation: Promise<void> | undefined;
      try {
        const now = new Date();
        const { userId: userID, projectId: projectID } = await seedProjectGraph(database.client, {
          userName: "Owned access authority",
          projectName: "Owned access locks",
          membership: false,
        });
        const access = createAccessController(database);
        for (const revoked of ["member", "administrator", "account", "directory"] as const) {
          await database.db
            .update(accountAccess)
            .set({ disabledAt: null, directoryDisabledAt: null })
            .where(eq(accountAccess.userId, userID));
          if (revoked === "administrator")
            await database.db
              .update(accountAccess)
              .set({ administratorSince: new Date() })
              .where(eq(accountAccess.userId, userID));
          else
            await database.db
              .insert(projectMembership)
              .values({
                projectId: projectID,
                userId: userID,
                role: "developer",
                manageProject: false,
                updatedBy: userID,
              })
              .onConflictDoNothing();
          const started = Promise.withResolvers<number>();
          let completed = false;
          let revocationError: unknown;
          await database.client.begin(async (tx) => {
            await projectDevelopmentAuthorityIn(tx, userID, projectID, true);
            const [owner] = await tx<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
            if (!owner) throw new Error("Missing access transaction backend");
            revocation = database.client
              .begin(async (writer) => {
                const [backend] = await writer<
                  Array<{ pid: number }>
                >`SELECT pg_backend_pid() AS pid`;
                if (!backend) throw new Error("Missing revocation transaction backend");
                started.resolve(backend.pid);
                const db = drizzleTransaction(writer);
                if (revoked === "member")
                  await db.delete(projectMembership).where(eq(projectMembership.userId, userID));
                else if (revoked === "administrator")
                  await db
                    .update(accountAccess)
                    .set({ administratorSince: null })
                    .where(eq(accountAccess.userId, userID));
                else
                  await db
                    .update(accountAccess)
                    .set(revoked === "account" ? { disabledAt: now } : { directoryDisabledAt: now })
                    .where(eq(accountAccess.userId, userID));
              })
              .then(
                () => {
                  completed = true;
                },
                (cause: unknown) => {
                  revocationError = cause;
                  started.reject(cause);
                },
              );
            const writerPID = await started.promise;
            await eventually(
              async () => {
                const [row] = await database.client<Array<{ blocked: boolean }>>`
                SELECT ${owner.pid} = ANY(pg_blocking_pids(${writerPID})) AS blocked`;
                return row?.blocked === true;
              },
              (b) => b,
              `${revoked} revocation did not wait for the access transaction`,
            );
            expect(completed).toBe(false);
            await projectDevelopmentAuthorityIn(tx, userID, projectID, true);
          });
          await revocation;
          if (revocationError) throw revocationError;
          expect(completed).toBe(true);
          const message =
            revoked === "account" || revoked === "directory"
              ? "Account access is disabled"
              : "Project not found";
          await expect(access.requireDevelopment(userID, projectID)).rejects.toThrow(message);
          await expect(access.canDevelop(userID, projectID)).rejects.toThrow(message);
        }
      } finally {
        await revocation;
      }
    }),
  60_000,
);

test(
  "managed developers sign in, see only member Projects and cannot manage global settings",
  () =>
    withProcessDb(async (host, database) => {
      await host.start();
      const cookie = await host.signIn();
      const headers = { cookie, origin: host.base, "content-type": "application/json" };
      const { projectId: projectID } = await seedProjectGraph(database.client, {
        existingUserId: administrator,
        projectName: "Access Project",
        membership: false,
      });
      const { projectId: otherProjectID } = await seedProjectGraph(database.client, {
        existingUserId: administrator,
        projectName: "Access Project",
        membership: false,
      });
      const email = `developer-${uid()}@kabiro.local`,
        password = "owned-developer-password-not-a-secret";
      const fn = makeFn(host.base, headers);
      const {
        user,
        raw: userBody,
        cookie: memberCookie,
      } = await createMember(host.base, fn, {
        name: "Managed developer",
        email,
        password,
        projectID,
      });
      expect(JSON.stringify(userBody)).not.toContain(password);
      const memberHeaders = { ...headers, cookie: memberCookie };
      const mfn = makeFn(host.base, memberHeaders);

      const session = z
        .object({
          session: z
            .object({ user: z.object({ id: z.uuid() }), systemManager: z.boolean() })
            .nullable(),
        })
        .parse(await authenticatedBootstrap(host.base, memberHeaders));
      expect(session.session).toMatchObject({ user: { id: user.id }, systemManager: false });
      const list = z
        .object({ projects: z.array(z.object({ id: z.uuid() })) })
        .parse(await serverCall(mfn("getPlanningProjects", [])));
      expect(list.projects.map((p) => p.id)).toEqual([projectID]);

      for (const [name, args] of [
        ["getAccounts", []],
        ["getModelSettings", []],
        ["saveProjectMember", [projectID, { email, role: "developer", manageProject: true }]],
      ] as const)
        expect(await mfn(name, [...args])).toMatchObject({ ok: false, status: 403 });

      expect(
        await fn("saveProjectMember", [
          projectID,
          { email, role: "developer", manageProject: true },
        ]),
      ).toMatchObject({ ok: true });
      expect(await mfn("getProjectMembers", [projectID])).toMatchObject({ ok: true });
      expect(
        await mfn("saveProjectMember", [
          projectID,
          { email, role: "developer", manageProject: false },
        ]),
      ).toMatchObject({ ok: false, status: 409 });
      expect(await mfn("getProjectMembers", [projectID])).toMatchObject({ ok: true });

      for (const name of [
        "getRepositoryDocuments",
        "getConversation",
        "getProjectLifecycle",
      ] as const)
        expect(await mfn(name, [otherProjectID])).toMatchObject({ ok: false, status: 404 });

      await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${projectID},${administrator},'developer',true,${administrator})`;
      expect((await fn("removeProjectMember", [projectID, user.id])).ok).toBe(true);
      expect(await mfn("getPlanningProjects", [])).toMatchObject({
        ok: true,
        value: { projects: [] },
      });
      expect(await mfn("getConversation", [projectID])).toMatchObject({ ok: false, status: 404 });
      expect(
        (
          await fetch(`${host.base}/api/auth/sign-up/email`, {
            method: "POST",
            headers,
            body: JSON.stringify({ name: "Public", email: "public@example.invalid", password }),
          })
        ).status,
      ).not.toBe(200);
    }),
  60_000,
);

test(
  "membership scopes planning, entity commands and runtime grants including revocation and personal ownership",
  () =>
    withProcessDb(async (host, database) => {
      const fixtureDatabases: KabiroDb[] = [];
      const fixtures: Array<Awaited<ReturnType<typeof fixture>>> = [];
      try {
        await host.start();
        const adminCookie = await host.signIn();
        const http = makeHttp(host.base);
        const req = (path: string, cookie: string) =>
          http(path, { cookie, origin: host.base, "content-type": "application/json" });
        const [firstDb, secondDb] = [host.connect(), host.connect()];
        fixtureDatabases.push(firstDb, secondDb);
        const first = await fixture(undefined, undefined, firstDb);
        fixtures.push(first);
        const second = await fixture(undefined, undefined, secondDb);
        fixtures.push(second);

        const email = `manager-${uid()}@kabiro.local`,
          password = "owned-manager-password-not-a-secret";
        const adminFn = makeFn(host.base, { cookie: adminCookie });
        const { user, cookie } = await createMember(host.base, adminFn, {
          name: "Project manager",
          email,
          password,
          projectID: first.projectID,
          manageProject: true,
        });
        const fn = makeFn(host.base, { cookie });

        expect(await fn("getProjectMembers", [first.projectID])).toMatchObject({ ok: true });
        expect(await fn("getTicketDetail", [second.ticketID.replaceAll("-", "")])).toMatchObject({
          ok: false,
          status: 400,
        });
        for (const [name, args] of [
          ["getProjectMembers", [second.projectID]],
          ["getTicketDetail", [second.ticketID]],
          ["getDelivery", [second.changeID]],
          ["approveDelivery", [second.changeID]],
          ["getAgentView", [second.changeID]],
          [
            "saveTicketDocument",
            [
              second.ticketID,
              {
                commandId: uid(),
                expectedVersion: 1,
                expectedDocumentId: null,
                requirementRevisionId: second.revisionID,
                title: "Denied requirements",
                description: "",
                requirement: {
                  summary: "Denied requirements",
                  acceptanceCriteria: ["Keep Project isolation"],
                  nonGoals: [],
                },
              },
            ],
          ],
          [
            "implementTicket",
            [second.ticketID, { commandId: uid(), revisionId: second.revisionID }],
          ],
          ["cancelChange", [second.changeID]],
          ["startCoding", [second.changeID, { commandId: uid() }]],
          ["stopRuntimeAttempt", [second.attemptID]],
        ] as const)
          expect(await fn(name, [...args])).toMatchObject({ ok: false, status: 404 });

        expect(
          (await req(`/api/runtime-access?path=/runtime/${second.attemptID}/app/`, cookie)).status,
        ).toBe(404);
        expect((await req(`/runtime/${first.attemptID}/app/`, "")).status).toBe(401);
        expect((await req(`/runtime/${uid()}/app/`, "")).status).toBe(401);

        const planning = createPlanningService(database);
        expect((await planning.listProjects(user.id)).projects.map((p) => p.id)).toEqual([
          first.projectID,
        ]);
        expect(
          (await planning.getProjectBoard(user.id, first.projectID)).activeTickets.map((t) => t.id),
        ).toContain(first.ticketID);
        await expect(planning.getProjectBoard(user.id, second.projectID)).rejects.toThrow(
          "Project not found",
        );
        expect(
          await searchProjectTickets(database, first.projectID, "regression", user.id),
        ).not.toEqual([]);
        await expect(
          searchProjectTickets(database, second.projectID, "regression", user.id),
        ).rejects.toThrow("Project not found");
        await expect(
          searchProjectKnowledge(database, second.projectID, "regression", user.id),
        ).rejects.toThrow("Project not found");

        const ticketID = uid();
        await planning.createTicket(user.id, {
          id: ticketID,
          projectId: first.projectID,
          title: "Member planning",
          description: "",
        });
        await planning.moveTicket(user.id, {
          projectId: first.projectID,
          ticketId: ticketID,
          expectedVersion: 1,
          state: "backlog",
        });
        await expect(
          planning.createTicket(user.id, {
            id: uid(),
            projectId: second.projectID,
            title: "Denied",
            description: "",
          }),
        ).rejects.toThrow("Project not found");
        await expect(
          planning.moveTicket(user.id, {
            projectId: second.projectID,
            ticketId: second.ticketID,
            expectedVersion: 1,
            state: "backlog",
          }),
        ).rejects.toThrow("Project not found");

        const personalWorkspaceID = uid();
        await database.client`INSERT INTO kabiro.development_workspace(id, project_id, kind, owner_user_id, source_branch, source_revision, created_by)
        VALUES (${personalWorkspaceID}, ${first.projectID}, 'personal', ${administrator}, 'main', ${"a".repeat(40)}, ${administrator})`;
        const personalAttemptID = await recordUncreatedWorkspaceAttempt(database, {
          workspaceID: personalWorkspaceID,
          generation: 1,
          createdBy: administrator,
          parentHash: "b".repeat(64),
          childHash: "c".repeat(64),
          connectorURL: "wss://owned-build.kabiro.invalid/internal/runtime-connect",
        });
        expect(
          (await req(`/api/runtime-access?path=/runtime/${personalAttemptID}/app/`, cookie)).status,
        ).toBe(404);
        const attempts = z
          .object({ attempts: z.array(z.object({ id: z.string() })) })
          .parse(await serverCall(fn("getProjectLifecycle", [first.projectID])));
        expect(attempts.attempts.map((a) => a.id)).toContain(first.attemptID);
        expect(attempts.attempts.map((a) => a.id)).not.toContain(personalAttemptID);

        await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
        VALUES(${first.projectID},${administrator},'developer',true,${administrator})`;
        expect(await adminFn("removeProjectMember", [first.projectID, user.id])).toMatchObject({
          ok: true,
        });
        expect(
          (await req(`/api/runtime-access?path=/runtime/${first.attemptID}/app/`, cookie)).status,
        ).toBe(404);
        expect((await req(`/runtime/${first.attemptID}/app/`, "")).status).toBe(401);
        for (const path of [
          `/runtime/${first.attemptID}/app/socket`,
          `/runtime/${first.attemptID}/preview/app/socket`,
        ]) {
          const deniedSocket = await fetch(`${host.base}${path}`, {
            headers: {
              connection: "upgrade",
              upgrade: "websocket",
              "sec-websocket-version": "13",
              "sec-websocket-key": Buffer.from("owned-socket-key").toString("base64"),
            },
          });
          expect(deniedSocket.status).toBe(401);
        }
        expect((await planning.listProjects(user.id)).projects).toEqual([]);
        await expect(planning.getProjectBoard(user.id, first.projectID)).rejects.toThrow(
          "Project not found",
        );
        await expect(
          searchProjectTickets(database, first.projectID, "regression", user.id),
        ).rejects.toThrow("Project not found");
        await expect(
          planning.moveTicket(user.id, {
            projectId: first.projectID,
            ticketId: ticketID,
            expectedVersion: 2,
            state: "ready",
          }),
        ).rejects.toThrow("Project not found");

        // Unknown and disabled accounts cannot list Projects or read/write planning boards.
        const unknownUserID = uid();
        await expect(planning.listProjects(unknownUserID)).rejects.toThrow(
          "Account access is disabled",
        );
        await expect(planning.getProjectBoard(unknownUserID, first.projectID)).rejects.toThrow(
          "Project not found",
        );
        for (const column of ["disabled_at", "directory_disabled_at"] as const) {
          await database.client.unsafe(
            `UPDATE kabiro.account_access SET ${column}=now() WHERE user_id=$1`,
            [user.id],
          );
          await expect(planning.listProjects(user.id)).rejects.toThrow(
            "Account access is disabled",
          );
          await expect(planning.getProjectBoard(user.id, first.projectID)).rejects.toThrow(
            "Project not found",
          );
          await expect(
            planning.createTicket(user.id, {
              id: uid(),
              projectId: first.projectID,
              title: "Disabled member",
              description: "",
            }),
          ).rejects.toThrow("Project not found");
          await database.client.unsafe(
            `UPDATE kabiro.account_access SET ${column}=NULL WHERE user_id=$1`,
            [user.id],
          );
        }
      } finally {
        try {
          for (const db of fixtureDatabases) await db.client.end();
        } finally {
          for (const owned of fixtures.toReversed()) owned.restoreEnvironment();
        }
      }
    }),
  60_000,
);

test(
  "Contributor permissions and role downgrade cover commands and existing IDE grants",
  () =>
    withProcessDb(async (host, database) => {
      await host.start();
      const cookie = await host.signIn();
      const owned = await fixture(undefined, undefined, database);
      const adminHeaders = { cookie, origin: host.base, "content-type": "application/json" };
      const adminFn = makeFn(host.base, adminHeaders);
      const email = `contributor-${uid()}@kabiro.local`;
      const password = "owned-contributor-password-not-a-secret";
      const {
        user: { id: userID },
        cookie: memberCookie,
      } = await createMember(host.base, adminFn, {
        name: "Product contributor",
        email,
        password,
        projectID: owned.projectID,
      });
      const setRole = async (role: "developer" | "product-contributor") => {
        expect((await adminFn("saveProjectMember", [owned.projectID, { email, role }])).ok).toBe(
          true,
        );
      };
      const memberHeaders = { ...adminHeaders, cookie: memberCookie };
      const mfn = makeFn(host.base, memberHeaders);
      const http = makeHttp(host.base);
      const [session] = await database.client<
        Array<{ id: string }>
      >`SELECT id FROM auth.session WHERE user_id = ${userID}`;
      if (!session) throw new Error("Owned session missing");
      const revoked: string[] = [];
      const grants = createRuntimeAccess(database, (token) => revoked.push(token));
      const grant = {
        attemptID: owned.attemptID,
        userID,
        sessionID: session.id,
        expires: Date.now() + 60_000,
        mode: "top-level" as const,
      };
      const ide = await grants.issue({ ...grant, channel: "ide" });
      const preview = await grants.issue({ ...grant, channel: "app" });
      await setRole("product-contributor");

      for (const [name, args] of [
        ["getTicketDetail", [owned.ticketID]],
        ["getConversation", [owned.projectID]],
        ["getProjectLifecycle", [owned.projectID]],
      ] as const)
        expect(await mfn(name, [...args])).toMatchObject({ ok: true });

      for (const [name, args] of [
        ["approveDelivery", [owned.changeID]],
        ["startPersonalWorkspace", [owned.projectID]],
        ["startTicketWorkspace", [owned.changeID]],
        ["startCoding", [owned.changeID, { commandId: uid() }]],
        [
          "sendCodingPrompt",
          [owned.changeID, { commandId: uid(), text: "Denied direct Coding prompt" }],
        ],
        ["cancelChange", [owned.changeID]],
        ["stopRuntimeAttempt", [owned.attemptID]],
      ] as const)
        expect(await mfn(name, [...args])).toMatchObject({ ok: false, status: 403 });

      expect(
        (
          await http(
            `/api/developer-ide/access?workspaceId=${encodeURIComponent(owned.workspaceID)}`,
            memberHeaders,
          )
        ).status,
      ).toBe(403);
      await grants.sweep();
      expect(revoked).toEqual([ide]);
      expect(grants.has(preview)).toBe(true);
      await expect(grants.issue({ ...grant, channel: "ide" })).rejects.toThrow(
        "Runtime access required",
      );
      await expect(grants.issue({ ...grant, channel: "app" })).resolves.toBeString();
      const correctionID = uid();
      expect(
        await mfn("requestCodingChanges", [
          owned.changeID,
          {
            commandId: correctionID,
            text: "Correct the bounded check within the approved specification",
          },
        ]),
      ).toMatchObject({ ok: true });
      const [admitted] = await database.client<
        Array<{ kind: string; revisionID: string; sessionID: string }>
      >`
      SELECT turn.input->>'kind' AS kind, turn.authority->>'requirementRevisionId' AS "revisionID", turn.coding_session_id AS "sessionID"
      FROM kabiro.agent_turn turn
      WHERE turn.command_id = ${correctionID} AND turn.coding_prompt_id IS NOT NULL`;
      expect(admitted?.kind).toBe("change-prompt");
      expect(admitted?.revisionID).toBe(owned.revisionID);
      expect(admitted?.sessionID).toBe(owned.sessionID);
      expect(await mfn("stopCoding", [owned.changeID])).toMatchObject({ ok: true });
      await setRole("developer");
      await expect(grants.issue({ ...grant, channel: "ide" })).resolves.toBeString();
    }),
  60_000,
);
