import { expect, test } from "bun:test";
import { z } from "zod";
import { personalWorkspaceIdentity } from "#domain/workspace/workspace";
import { createAccessController } from "../../apps/kabiro/src/platform/access/controller";
import { createMembershipCommands } from "../../apps/kabiro/src/platform/access/membership";
import { createProjectAppPreviews } from "../../apps/kabiro/src/platform/access/previews";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { serverCall } from "../../apps/kabiro/src/platform/server-functions/result";
import { kabiroProcess } from "../fixtures/kabiro-process";
import { authenticatedBootstrap, callKabiroFunction } from "../fixtures/server-functions";
import { recordUncreatedWorkspaceAttempt } from "../fixtures/uncreated-workspace-attempt";

test("Product leads manage without code, cannot self-upgrade, and serialize last-manager removal", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  try {
    await process.start();
    const cookie = await process.signIn();
    async function command(path: string, session = cookie, method = "GET", body?: unknown) {
      return fetch(`${process.base}${path}`, {
        method,
        headers: {
          cookie: session,
          origin: process.base,
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    }
    const account = async (name: string) => {
      const email = `${crypto.randomUUID()}@kabiro.local`;
      const password = "owned-access-password-not-a-secret";
      const result = await serverCall(
        callKabiroFunction(process.base, "createAccount", [{ name, email, password }], { cookie }),
      );
      const { id } = z.object({ id: z.uuid() }).parse(result);
      const login = await command("/api/auth/sign-in/email", "", "POST", { email, password });
      expect(login.status).toBe(200);
      return {
        id,
        email,
        cookie: login.headers
          .getSetCookie()
          .map((value) => value.split(";")[0])
          .join("; "),
      };
    };
    const lead = await account("Product lead");
    const developer = await account("Developer");
    const otherLead = await account("Other lead");
    const projectID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`enterprise-${projectID}`},'Enterprise access','https://example.invalid/repo.git','main','.kabiro/actor-template.json',${lead.id})`;
    // These are negative checks of retired adapters, not compatibility calls.
    for (const [path, method, body] of [
      ["/api/admin/users", "GET", undefined],
      [
        "/api/admin/users",
        "POST",
        {
          name: "Must not be created",
          email: "retired@fixture.test",
          password: "retired-transport-must-not-create",
        },
      ],
      ["/api/security/session", "GET", undefined],
      ["/api/security/authentication", "GET", undefined],
      ["/api/security/sessions/end", "POST", undefined],
      ["/api/security/configuration", "GET", undefined],
      [`/api/projects/${projectID}/members`, "GET", undefined],
      [`/api/projects/${projectID}/members`, "POST", { email: lead.email, role: "developer" }],
    ] as const)
      expect((await command(path, cookie, method, body)).status).toBe(404);
    expect(
      await callKabiroFunction(
        process.base,
        "saveProjectMember",
        [
          projectID,
          {
            email: lead.email,
            role: "product-contributor",
            manageProject: true,
          },
        ],
        { cookie },
      ),
    ).toMatchObject({ ok: true });
    expect(
      await callKabiroFunction(process.base, "getProjectMembers", [projectID], {
        cookie: lead.cookie,
      }),
    ).toMatchObject({ ok: true });
    await database.client`UPDATE auth.session SET authenticated_at=now()-interval '6 minutes' WHERE user_id=${lead.id}`;
    expect(
      await callKabiroFunction(
        process.base,
        "saveProjectMember",
        [
          projectID,
          {
            email: developer.email,
            role: "developer",
          },
        ],
        { cookie: lead.cookie },
      ),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await callKabiroFunction(process.base, "removeProjectMember", [projectID, developer.id], {
        cookie: lead.cookie,
      }),
    ).toMatchObject({ ok: false, status: 403 });
    await database.client`UPDATE auth.session SET authenticated_at=now() WHERE user_id=${lead.id}`;
    expect(
      await callKabiroFunction(
        process.base,
        "saveProjectMember",
        [
          projectID,
          {
            email: lead.email,
            role: "developer",
            manageProject: true,
          },
        ],
        { cookie: lead.cookie },
      ),
    ).toMatchObject({ ok: false, status: 403 });
    const access = createAccessController(database);
    expect(await access.canDevelop(lead.id, projectID)).toBe(false);
    await expect(access.requireDevelopment(lead.id, projectID)).rejects.toThrow(
      "Developer access required",
    );
    expect(
      await callKabiroFunction(process.base, "getRepositoryDocuments", [projectID], {
        cookie: lead.cookie,
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await callKabiroFunction(
        process.base,
        "saveProjectMember",
        [
          projectID,
          {
            email: developer.email,
            role: "developer",
          },
        ],
        { cookie: lead.cookie },
      ),
    ).toMatchObject({ ok: true });
    expect(await access.canDevelop(developer.id, projectID)).toBe(true);
    expect(
      await callKabiroFunction(process.base, "getProjectMembers", [projectID], {
        cookie: developer.cookie,
      }),
    ).toMatchObject({ ok: false, status: 403 });
    expect(
      await callKabiroFunction(process.base, "removeProjectMember", [projectID, lead.id], {
        cookie,
      }),
    ).toMatchObject({ ok: false, status: 409 });
    expect(
      await callKabiroFunction(
        process.base,
        "saveProjectMember",
        [
          projectID,
          {
            email: otherLead.email,
            role: "product-contributor",
            manageProject: true,
          },
        ],
        { cookie: lead.cookie },
      ),
    ).toMatchObject({ ok: true });
    const memberships = createMembershipCommands(database);
    const removed = await Promise.allSettled(
      [lead, otherLead].map((person) =>
        memberships.change({
          projectID,
          actorID: lead.id,
          target: { email: person.email, role: "product-contributor", manageProject: false },
        }),
      ),
    );
    expect(removed.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const remaining =
      await database.client`SELECT user_id FROM kabiro.project_membership WHERE project_id=${projectID} AND manage_project`;
    expect(remaining).toHaveLength(1);
    await database.client`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${developer.id}`;
    await expect(access.requireDevelopment(developer.id, projectID)).rejects.toThrow(
      "Account access is disabled",
    );
    expect(
      await serverCall(
        callKabiroFunction(process.base, "getBootstrap", [], { cookie: developer.cookie }),
      ),
    ).toMatchObject({ session: null });
  } finally {
    await database.client.end();
    await process.dispose();
  }
}, 60_000);

test("browser session termination leaves admitted work valid; account disablement fences work and new login", async () => {
  const fixture = await kabiroProcess();
  const database = fixture.connect();
  try {
    await fixture.start();
    const adminCookie = await fixture.signIn();
    const session = (await authenticatedBootstrap(fixture.base, { cookie: adminCookie })) as {
      session: { user: { id: string } };
    };
    const admin = session.session.user.id;
    const email = `${crypto.randomUUID()}@kabiro.local`;
    const password = "owned-session-password-value";
    const { id: userID } = await serverCall(
      callKabiroFunction(
        fixture.base,
        "createAccount",
        [{ name: "Owned session", email, password }],
        { cookie: adminCookie },
      ),
    );
    async function signIn() {
      return fetch(`${fixture.base}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: fixture.base, "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
    }
    const login = await signIn();
    expect(login.status).toBe(200);
    const cookie = login.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    const projectID = crypto.randomUUID();
    const conversationID = crypto.randomUUID();
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${projectID},${`sessions-${projectID}`},'Sessions','https://example.invalid/session.git','main','.kabiro/actor-template.json',${userID})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${userID},'developer',${admin})`;
    await database.client`INSERT INTO kabiro.ticket_conversation(id,project_id,created_by) VALUES(${conversationID},${projectID},${userID})`;
    const store = createAgentTurnStore(database);
    const { turn } = await store.admit(
      {
        kind: "project-message",
        commandId: crypto.randomUUID(),
        projectId: projectID,
        createdBy: userID,
        conversationId: conversationID,
        ticketId: null,
        text: "Owned background work",
      },
      { mode: "plan", conversationVersion: 1, modelId: "owned", skillRevisionIds: [] },
    );
    const owned = await store.claimPending(turn.id);
    if (!owned?.ownerToken) throw new Error("Turn not owned");
    expect(await store.beginDispatch(owned.id, owned.ownerToken)).not.toBeNull();
    await serverCall(
      callKabiroFunction(fixture.base, "endAccountSessions", [userID], { cookie: adminCookie }),
    );
    expect(await store.validateExecution(owned.id, owned.ownerToken)).toBe(true);
    expect(
      await (await fetch(`${fixture.base}/api/auth/get-session`, { headers: { cookie } })).json(),
    ).toBeNull();
    const another = await signIn();
    expect(another.status).toBe(200);
    const anotherCookie = another.headers
      .getSetCookie()
      .map((value) => value.split(";")[0])
      .join("; ");
    await serverCall(
      callKabiroFunction(fixture.base, "endOwnSessions", [], { cookie: anotherCookie }),
    );
    expect(await store.validateExecution(owned.id, owned.ownerToken)).toBe(true);
    await serverCall(
      callKabiroFunction(fixture.base, "setAccountAccess", [userID, true], {
        cookie: adminCookie,
      }),
    );
    expect(await store.validateExecution(owned.id, owned.ownerToken)).toBe(false);
    expect(await database.client`SELECT id FROM auth.session WHERE user_id=${userID}`).toHaveLength(
      0,
    );
    expect((await signIn()).status).toBe(403);
    await serverCall(
      callKabiroFunction(fixture.base, "setAccountAccess", [userID, false], {
        cookie: adminCookie,
      }),
    );
    expect((await signIn()).status).toBe(200);
    expect(
      await callKabiroFunction(fixture.base, "setAccountAccess", [admin, true], {
        cookie: adminCookie,
      }),
    ).toMatchObject({ ok: false, status: 409 });
    const [fresh] = await database.client<
      Array<{ id: string }>
    >`SELECT id FROM auth.session WHERE user_id=${admin}`;
    if (!fresh) throw new Error("Admin session missing");
    await database.client`UPDATE auth.session SET authenticated_at=now()-interval '10 minutes' WHERE id=${fresh.id}`;
    const stale = await callKabiroFunction(fixture.base, "setAccountAccess", [userID, true], {
      cookie: adminCookie,
    });
    expect(stale).toMatchObject({ ok: false, status: 403 });
  } finally {
    await database.client.end();
    await fixture.dispose();
  }
}, 60_000);

test("personal App previews stay private until shared and current Project development rights remain required", async () => {
  const process = await kabiroProcess();
  const database = process.connect();
  try {
    await process.start();
    const owner = crypto.randomUUID();
    const contributor = crypto.randomUUID();
    const stranger = crypto.randomUUID();
    const collaborator = crypto.randomUUID();
    for (const id of [owner, contributor, stranger, collaborator])
      await database.client`INSERT INTO auth."user"(id,name,email) VALUES(${id},'Preview member',${`${id}@kabiro.local`})`;
    const project = crypto.randomUUID();
    const workspace = personalWorkspaceIdentity(project, owner).workspaceID;
    await database.client`INSERT INTO kabiro.project(id,slug,name,repository_url,default_branch,actor_template_path,created_by)
      VALUES(${project},${`preview-${project}`},'Preview','https://example.invalid/repo.git','main','.kabiro/actor-template.json',${owner})`;
    await database.client`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by)
      VALUES(${project},${owner},'developer',${owner}),(${project},${contributor},'product-contributor',${owner}),(${project},${collaborator},'developer',${owner})`;
    await database.client`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,source_branch,source_revision,created_by)
      VALUES(${workspace},${project},'personal',${owner},'main',${"a".repeat(40)},${owner})`;
    const attempt = await recordUncreatedWorkspaceAttempt(database, {
      workspaceID: workspace,
      generation: 1,
      createdBy: owner,
      parentHash: "b".repeat(64),
      childHash: "c".repeat(64),
      connectorURL: "wss://owned-preview.kabiro.invalid/internal/runtime-connect",
    });
    const access = createAccessController(database);
    await expect(access.requireRuntime(contributor, attempt, "app")).rejects.toThrow(
      "Developer access required",
    );
    await expect(access.requireRuntime(collaborator, attempt, "app")).rejects.toThrow(
      "Workspace not found",
    );
    const previews = createProjectAppPreviews(database, (id) =>
      id === attempt ? ["app", "app-api"] : [],
    );
    expect(await previews(project, contributor)).toEqual([]);
    expect(await previews(project, collaborator)).toEqual([]);
    await database.client`INSERT INTO kabiro.workspace_share(workspace_id,user_id,permission,granted_by) VALUES(${workspace},${collaborator},'observe',${owner})`;
    await access.requireRuntime(collaborator, attempt, "app");
    const visible = await previews(project, collaborator);
    expect(visible).toHaveLength(2);
    expect(visible[0]).toMatchObject({ attemptID: attempt, projectID: project, channel: "app" });
    expect(Object.keys(visible[0] ?? {}).sort()).toEqual([
      "attemptID",
      "channel",
      "label",
      "projectID",
      "state",
    ]);
    await expect(previews(project, stranger)).rejects.toThrow("Project not found");
    await expect(access.requireRuntime(contributor, attempt, "ide")).rejects.toThrow(
      "Developer access required",
    );
    await expect(access.requireRuntime(contributor, attempt)).rejects.toThrow(
      "Developer access required",
    );
    await expect(access.requireRuntime(stranger, attempt, "app")).rejects.toThrow(
      "Project not found",
    );
    await access.requireRuntime(owner, attempt, "ide");
    await database.client`DELETE FROM kabiro.project_membership WHERE user_id=${contributor} AND project_id=${project}`;
    await expect(access.requireRuntime(contributor, attempt, "app")).rejects.toThrow(
      "Project not found",
    );
    await expect(previews(project, contributor)).rejects.toThrow("Project not found");
    await database.client`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${project} AND user_id=${collaborator}`;
    expect(await previews(project, collaborator)).toEqual([]);
    await expect(access.requireRuntime(collaborator, attempt, "app")).rejects.toThrow(
      "Developer access required",
    );
  } finally {
    await database.client.end();
    await process.dispose();
  }
}, 60_000);
