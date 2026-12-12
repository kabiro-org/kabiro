import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { accountAccess, authUser, project, projectMembership } from "#db/schema";
import {
  searchProjectKnowledge,
  searchProjectTickets,
} from "../../apps/kabiro/src/agents/orchestrator/controller";
import { createPlanningService } from "../../apps/kabiro/src/planning/board/api";
import { projectDevelopmentAuthorityIn } from "../../apps/kabiro/src/platform/access/authority";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { fixture } from "../fixtures/change-agent-turns";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { authenticatedBootstrap, callKabiroFunction } from "../fixtures/server-functions";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();
const administrator = "01994a7d-0000-7000-8000-000000000001";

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

test("project authority retains share locks through concurrent account, directory, member and administrator revocation", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  let revocation: Promise<void> | undefined;
  try {
    const userID = uid(),
      projectID = uid(),
      now = new Date();
    await database.db
      .insert(authUser)
      .values({ id: userID, name: "Owned access authority", email: `${userID}@kabiro.local` });
    await database.db.insert(project).values({
      id: projectID,
      slug: `access-lock-${projectID}`,
      name: "Owned access locks",
      desktopBackgroundKey: "seaport-at-sunrise",
      repositoryUrl: "https://example.invalid/repo.git",
      defaultBranch: "main",
      actorTemplatePath: ".kabiro/actor-template.json",
      createdBy: userID,
      createdAt: now,
      updatedAt: now,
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
            const [backend] = await writer<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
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
    await database.client.end();
    await process.dispose();
  }
}, 60_000);

test("managed developers sign in, see only member Projects and cannot manage global settings", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  try {
    await process.start();
    const cookie = await process.signIn();
    const headers = { cookie, origin: process.base, "content-type": "application/json" };
    const projectID = uid(),
      otherProjectID = uid();
    for (const id of [projectID, otherProjectID])
      await database.client`INSERT INTO kabiro.project(id, slug, name, repository_url, default_branch, actor_template_path, created_by)
        VALUES (${id}, ${`access-${id}`}, 'Access Project', 'https://example.invalid/repo.git', 'main', '.kabiro/actor-template.json', ${administrator})`;
    const email = `developer-${uid()}@kabiro.local`,
      password = "owned-developer-password-not-a-secret";
    const fn = <N extends Parameters<typeof callKabiroFunction>[1]>(
      name: N,
      args: unknown[],
      h = headers,
    ) => callKabiroFunction(process.base, name, args as never, h);
    const userBody = await serverCall(
      fn("createAccount", [{ name: "Managed developer", email, password }]),
    );
    const user = z.object({ id: z.uuid() }).parse(userBody);
    expect(JSON.stringify(userBody)).not.toContain(password);
    expect((await fn("saveProjectMember", [projectID, { email, role: "developer" }])).ok).toBe(
      true,
    );
    const memberHeaders = { ...headers, cookie: await signInEmail(process.base, email, password) };
    const mfn = <N extends Parameters<typeof callKabiroFunction>[1]>(name: N, args: unknown[]) =>
      fn(name, args, memberHeaders);

    const session = z
      .object({
        session: z
          .object({ user: z.object({ id: z.uuid() }), systemManager: z.boolean() })
          .nullable(),
      })
      .parse(await authenticatedBootstrap(process.base, memberHeaders));
    expect(session.session).toMatchObject({ user: { id: user.id }, systemManager: false });
    const list = z
      .object({ projects: z.array(z.object({ id: z.uuid() })) })
      .parse(await serverCall(mfn("getProjects", [])));
    expect(list.projects.map((p) => p.id)).toEqual([projectID]);

    for (const [name, args] of [
      ["getAccounts", []],
      ["getModelSettings", []],
      [
        "registerProject",
        [
          {
            name: "Denied Project",
            slug: "denied-project",
            repositoryUrl: "https://example.invalid/denied.git",
            defaultBranch: "main",
            actorTemplatePath: ".kabiro/actor-template.json",
          },
        ],
      ],
      ["saveProjectMember", [projectID, { email, role: "developer", manageProject: true }]],
    ] as const)
      expect(await mfn(name, [...args])).toMatchObject({ ok: false, status: 403 });

    expect(
      await fn("saveProjectMember", [projectID, { email, role: "developer", manageProject: true }]),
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
      "getChanges",
      "getRuntimeAttempts",
    ] as const)
      expect(await mfn(name, [otherProjectID])).toMatchObject({ ok: false, status: 404 });

    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${projectID},${administrator},'developer',true,${administrator})`;
    expect((await fn("removeProjectMember", [projectID, user.id])).ok).toBe(true);
    expect(await mfn("getProjects", [])).toMatchObject({ ok: true, value: { projects: [] } });
    expect(await mfn("getConversation", [projectID])).toMatchObject({ ok: false, status: 404 });
    expect(
      (
        await fetch(`${process.base}/api/auth/sign-up/email`, {
          method: "POST",
          headers,
          body: JSON.stringify({ name: "Public", email: "public@example.invalid", password }),
        })
      ).status,
    ).not.toBe(200);
  } finally {
    await database.client.end();
    await process.dispose();
  }
}, 60_000);

test("membership scopes planning, entity commands and runtime grants including revocation and personal ownership", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  const fixtureDatabases: Array<ReturnType<typeof process.connect>> = [];
  const fixtures: Array<Awaited<ReturnType<typeof fixture>>> = [];
  try {
    await process.start();
    const adminCookie = await process.signIn();
    const http = (path: string, cookie: string, method = "GET", body?: unknown) =>
      fetch(`${process.base}${path}`, {
        method,
        redirect: "manual",
        headers: { cookie, origin: process.base, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const firstDb = process.connect(),
      secondDb = process.connect();
    fixtureDatabases.push(firstDb, secondDb);
    const first = await fixture(undefined, undefined, firstDb);
    fixtures.push(first);
    const second = await fixture(undefined, undefined, secondDb);
    fixtures.push(second);

    const email = `manager-${uid()}@kabiro.local`,
      password = "owned-manager-password-not-a-secret";
    const user = z
      .object({ id: z.uuid() })
      .parse(
        await serverCall(
          callKabiroFunction(
            process.base,
            "createAccount",
            [{ name: "Project manager", email, password }],
            { cookie: adminCookie },
          ),
        ),
      );
    expect(
      await callKabiroFunction(
        process.base,
        "saveProjectMember",
        [first.projectID, { email, role: "developer", manageProject: true }],
        { cookie: adminCookie },
      ),
    ).toMatchObject({ ok: true });
    const cookie = await signInEmail(process.base, email, password);
    const fn = <N extends Parameters<typeof callKabiroFunction>[1]>(name: N, args: unknown[]) =>
      callKabiroFunction(process.base, name, args as never, { cookie });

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
      ["implementTicket", [second.ticketID, { commandId: uid(), revisionId: second.revisionID }]],
      ["cancelChange", [second.changeID]],
      ["startCoding", [second.changeID, { commandId: uid() }]],
      ["stopRuntimeAttempt", [second.attemptID]],
    ] as const)
      expect(await fn(name, [...args])).toMatchObject({ ok: false, status: 404 });

    expect(
      (await http(`/api/runtime-access?path=/runtime/${second.attemptID}/app/`, cookie)).status,
    ).toBe(404);
    expect((await http(`/runtime/${first.attemptID}/app/`, "")).status).toBe(401);
    expect((await http(`/runtime/${uid()}/app/`, "")).status).toBe(401);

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
    await planning.updateTicket(user.id, {
      projectId: first.projectID,
      ticketId: ticketID,
      expectedVersion: 1,
      title: "Member planning updated",
    });
    await planning.moveTicket(user.id, {
      projectId: first.projectID,
      ticketId: ticketID,
      expectedVersion: 2,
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
      planning.updateTicket(user.id, {
        projectId: second.projectID,
        ticketId: second.ticketID,
        expectedVersion: 1,
        title: "Denied",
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
      (await http(`/api/runtime-access?path=/runtime/${personalAttemptID}/app/`, cookie)).status,
    ).toBe(404);
    const attempts = z
      .object({ attempts: z.array(z.object({ id: z.string() })) })
      .parse(await serverCall(fn("getRuntimeAttempts", [first.projectID])));
    expect(attempts.attempts.map((a) => a.id)).toContain(first.attemptID);
    expect(attempts.attempts.map((a) => a.id)).not.toContain(personalAttemptID);

    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,manage_project,updated_by)
      VALUES(${first.projectID},${administrator},'developer',true,${administrator})`;
    expect(
      await callKabiroFunction(process.base, "removeProjectMember", [first.projectID, user.id], {
        cookie: adminCookie,
      }),
    ).toMatchObject({ ok: true });
    expect(
      (await http(`/api/runtime-access?path=/runtime/${first.attemptID}/app/`, cookie)).status,
    ).toBe(404);
    expect((await http(`/runtime/${first.attemptID}/app/`, "")).status).toBe(401);
    for (const path of [
      `/runtime/${first.attemptID}/app/socket`,
      `/runtime/${first.attemptID}/preview/app/socket`,
    ]) {
      const deniedSocket = await fetch(`${process.base}${path}`, {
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
      planning.updateTicket(user.id, {
        projectId: first.projectID,
        ticketId: ticketID,
        expectedVersion: 3,
        title: "Revoked",
      }),
    ).rejects.toThrow("Project not found");
    await expect(
      planning.moveTicket(user.id, {
        projectId: first.projectID,
        ticketId: ticketID,
        expectedVersion: 3,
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
      await expect(planning.listProjects(user.id)).rejects.toThrow("Account access is disabled");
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
      await database.client.end();
      await process.dispose();
    } finally {
      for (const owned of fixtures.toReversed()) owned.restoreEnvironment();
    }
  }
}, 60_000);
