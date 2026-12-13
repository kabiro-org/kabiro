import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { canonicalRequirementContent } from "#domain/requirement";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { createAgentController } from "../../apps/kabiro/src/agents/agent/controller";
import { createChangeController } from "../../apps/kabiro/src/coding/change/controller";
import { createTicketDocumentController } from "../../apps/kabiro/src/coding/change/document";
import { RuntimeHub } from "../../apps/kabiro/src/coding/runtime/hub";
import { createSubstrateWorkspaces } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { envForgejoClient } from "../fixtures/forge";
import {
  type SqlExecutor,
  seedProjectGraph,
  withMockHttpServer,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import { eventually, kabiroProcess } from "../fixtures/kabiro-process";
import { nativeInstallationFixture } from "../fixtures/native-project";
import { callKabiroFunction } from "../fixtures/server-functions";
import { fixtureValue } from "../fixtures/value";

async function withEnv<T>(overrides: Record<string, string>, run: () => Promise<T>): Promise<T> {
  const previous = Object.keys(overrides).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, overrides);
  try {
    return await run();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function seedCommissionTicket(
  sql: SqlExecutor,
  options: {
    userName: string;
    emailPrefix: string;
    projectSlugPrefix: string;
    projectName: string;
    repositoryUrl: string;
    role: "developer" | "product-contributor";
    ticketTitle: string;
    requirement: { summary: string; acceptanceCriteria: string[]; nonGoals: string[] };
  },
) {
  const userId = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const seeded = await seedProjectGraph(sql, {
    userId,
    userName: options.userName,
    email: `${options.emailPrefix}-${userId}@kabiro.local`,
    projectId,
    projectSlug: `${options.projectSlugPrefix}-${projectId}`,
    projectName: options.projectName,
    repositoryUrl: options.repositoryUrl,
    membership: { role: options.role, manageProject: false },
    ticket: { title: options.ticketTitle, state: "ready" },
  });
  const ticketId = fixtureValue(seeded.ticketId, "seeded ticketId");
  const revisionId = crypto.randomUUID();
  const canonical = canonicalRequirementContent(options.requirement);
  await sql`INSERT INTO kabiro.ticket_revision(id, ticket_id, kind, ordinal, canonical_content, content_digest, created_by)
    VALUES (${revisionId}, ${ticketId}, 'requirement', 1, ${canonical}, ${createHash("sha256").update(canonical).digest("hex")}, ${seeded.userId})`;
  return { ...seeded, ticketId, revisionId, canonical };
}

function starterForgeHandler(
  sha: string,
  branches: Set<string>,
  onCreateBranch?: (name: string) => Promise<Response>,
) {
  return async (request: Request) => {
    const path = new URL(request.url).pathname;
    if (path === "/api/v1/repos/owned/starter")
      return Response.json({
        owner: { login: "owned" },
        name: "starter",
        default_branch: "main",
      });
    if (path.endsWith("/branches") && request.method === "POST") {
      const input = (await request.json()) as { new_branch_name: string };
      if (onCreateBranch) return onCreateBranch(input.new_branch_name);
      branches.add(input.new_branch_name);
      return Response.json({ name: input.new_branch_name, commit: { id: sha } }, { status: 201 });
    }
    const branch = decodeURIComponent(path.split("/branches/")[1] ?? "");
    if (branch === "main" || branches.has(branch))
      return Response.json({ name: branch, commit: { id: sha } });
    return new Response(null, { status: 404 });
  };
}

describe("implementation admission", () => {
  test("Implement atomically freezes requirements and Build before branch create; duplicates and lost outcome never re-admit", async () => {
    const branches = new Set<string>();
    const reachedCreate = Promise.withResolvers<void>();
    const releaseCreate = Promise.withResolvers<void>();
    let branchCreates = 0;
    let protectionAttempts = 0;
    let protectionConfirmed = false;
    const ready: string[] = [];
    const sha = "a".repeat(40);
    await withOwnedResource(kabiroProcess, async (proc) => {
      const database = proc.connect();
      try {
        await withMockHttpServer(
          starterForgeHandler(sha, branches, async (branchName) => {
            expect(protectionConfirmed).toBe(true);
            const recorded = await database.client<
              Array<{ revisionID: string; turnState: string }>
            >`
              SELECT ticket.approved_requirement_revision_id AS "revisionID", turn.state AS "turnState"
              FROM kabiro.change change JOIN kabiro.ticket ticket ON ticket.id = change.ticket_id AND ticket.approved_requirement_revision_id = change.approved_requirement_revision_id
              JOIN kabiro.agent_turn turn ON turn.change_id = change.id
              WHERE change.branch_name = ${branchName} AND turn.coding_prompt_id IS NOT NULL AND (turn.meta->>'codingBootstrap')::boolean`;
            expect(recorded).toHaveLength(1);
            expect(recorded[0]?.turnState).toBe("pending");
            branchCreates += 1;
            branches.add(branchName);
            reachedCreate.resolve();
            await releaseCreate.promise;
            // The create succeeded but its acknowledgement was lost. Only observation is allowed.
            return new Response(null, { status: 502 });
          }),
          async ({ url }) => {
            await proc.start();
            const {
              userId: userID,
              ticketId: ticketID,
              revisionId: revisionID,
              canonical,
            } = await seedCommissionTicket(database.client, {
              userName: "Owned Contributor",
              emailPrefix: "commission",
              projectSlugPrefix: "commission",
              projectName: "Commission",
              repositoryUrl: `${url}/owned/starter.git`,
              role: "product-contributor",
              ticketTitle: "Commission",
              requirement: {
                summary: "Commissioned work",
                acceptanceCriteria: ["Use the exact scope"],
                nonGoals: [],
              },
            });
            await withEnv(
              {
                KABIRO_FORGEJO_API_URL: `${url}/api/v1/`,
                KABIRO_FORGEJO_TOKEN: "owned-test-token",
                KABIRO_FORGEJO_OWNER: "owned",
              },
              async () => {
                const admission = createChangeAdmission(database, "kabiro-coding-model");
                const changes = createChangeController(
                  database,
                  { stop: async () => null },
                  async (id) => {
                    ready.push(id);
                  },
                  async (id) => {
                    protectionAttempts++;
                    const [change] = await database.client<{ branch: string }[]>`
                      SELECT branch_name AS branch FROM kabiro.change WHERE id=${id}`;
                    expect(branches.has(fixtureValue(change, "change").branch)).toBe(false);
                    if (protectionAttempts === 1)
                      throw new Error("Owned lost protection confirmation");
                    protectionConfirmed = true;
                  },
                  envForgejoClient(),
                );
                try {
                  const commandID = crypto.randomUUID();
                  const commission = {
                    commandID,
                    revisionID,
                    admitBuild: (sql: Parameters<typeof admission.admitIn>[0], changeID: string) =>
                      admission.admitIn(sql, changeID, userID, {
                        kind: "change-start",
                        commandId: commandID,
                      }),
                  };
                  const documents = createTicketDocumentController(database);
                  const partialDocumentID = crypto.randomUUID();
                  await documents.save(ticketID, userID, {
                    commandId: partialDocumentID,
                    expectedVersion: 1,
                    expectedDocumentId: null,
                    requirementRevisionId: revisionID,
                    title: "Commission",
                    description: "Human refinement in progress",
                    requirement: { summary: "", acceptanceCriteria: [], nonGoals: [] },
                  });
                  await expect(changes.start(ticketID, userID, commission)).rejects.toThrow(
                    "Finish the current specification",
                  );
                  expect(branchCreates).toBe(0);
                  expect(
                    await database.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${ticketID} AND approved_requirement_revision_id IS NOT NULL`,
                  ).toHaveLength(0);
                  expect(
                    await database.client`SELECT id FROM kabiro.change WHERE ticket_id=${ticketID}`,
                  ).toHaveLength(0);
                  await documents.save(ticketID, userID, {
                    commandId: crypto.randomUUID(),
                    expectedVersion: 2,
                    expectedDocumentId: partialDocumentID,
                    requirementRevisionId: revisionID,
                    title: "Commission",
                    description: "Human refinement complete",
                    requirement: JSON.parse(canonical),
                  });
                  await expect(
                    changes.start(ticketID, userID, {
                      ...commission,
                      admitBuild: async () => {
                        throw new Error("Injected admission failure");
                      },
                    }),
                  ).rejects.toThrow("Injected admission failure");
                  expect(
                    await database.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id = ${ticketID} AND approved_requirement_revision_id IS NOT NULL`,
                  ).toHaveLength(0);
                  expect(
                    await database.client`SELECT id FROM kabiro.change WHERE ticket_id = ${ticketID}`,
                  ).toHaveLength(0);
                  expect(branchCreates).toBe(0);
                  const first = await changes.start(ticketID, userID, commission);
                  if (!first) throw new Error("Owned Change missing");
                  expect((await changes.get(first.id))?.state).toBe("starting");
                  expect(branchCreates).toBe(0);
                  expect(ready).toHaveLength(0);
                  await changes.recover();
                  await reachedCreate.promise;
                  const replay = await changes.start(ticketID, userID, commission);
                  expect(replay?.id).toBe(first.id);
                  // A stale second viewer must reuse admitted work rather than initiate a new Build.
                  const secondCommand = crypto.randomUUID();
                  await changes.start(ticketID, userID, {
                    ...commission,
                    commandID: secondCommand,
                    admitBuild: (sql) =>
                      admission.admitIn(sql, first.id, userID, {
                        kind: "change-start",
                        commandId: secondCommand,
                      }),
                  });
                  expect(
                    await database.client`SELECT id FROM kabiro.agent_turn WHERE change_id = ${first.id}`,
                  ).toHaveLength(1);
                  releaseCreate.resolve();
                  await eventually(
                    () => changes.get(first.id),
                    (change) => change?.state === "active" && ready.includes(first.id),
                    "Owned branch outcome not recovered",
                    30_000,
                  );
                  expect(branchCreates).toBe(1);
                  expect(protectionAttempts).toBe(2);
                  expect(
                    await database.client`SELECT id FROM kabiro.runtime_attempt WHERE change_id=${first.id}`,
                  ).toHaveLength(0);
                  expect(ready).toContain(first.id);
                  const [intent] = await database.client<
                    Array<{ scope: string; commandID: string; state: string; prompt: string }>
                  >`
                    SELECT turn.authority->>'requirementRevisionId' AS scope, turn.command_id AS "commandID", turn.state, turn.meta->>'codingPromptText' AS prompt
                    FROM kabiro.agent_turn turn WHERE turn.change_id = ${first.id} AND turn.coding_prompt_id IS NOT NULL`;
                  expect(intent?.scope).toBe(revisionID);
                  expect(intent?.commandID).toBe(commandID);
                  expect(intent?.state).toBe("pending");
                  expect(intent?.prompt).toContain(canonical);
                  await expect(
                    changes.start(ticketID, userID, {
                      ...commission,
                      revisionID: crypto.randomUUID(),
                    }),
                  ).rejects.toMatchObject({ code: "conflict" });
                } finally {
                  changes.close();
                }
              },
            );
          },
        );
      } finally {
        releaseCreate.resolve();
        await database.client.end();
      }
    });
  }, 60_000);

  test("starting Change gates coding/workspace startup and auto-retries transient branch failures", async () => {
    const branches = new Set<string>();
    const sha = "b".repeat(40);
    let protectionAttempts = 0;
    let allowProtection = false;
    const ready: string[] = [];
    let runtimeStarts = 0;
    await withOwnedResource(kabiroProcess, async (proc) => {
      const database = proc.connect();
      try {
        await withMockHttpServer(starterForgeHandler(sha, branches), async ({ url }) => {
          await proc.start();
          const {
            userId: userID,
            projectId: projectID,
            ticketId: ticketID,
            revisionId: revisionID,
          } = await seedCommissionTicket(database.client, {
            userName: "Owned Developer",
            emailPrefix: "starting-gate",
            projectSlugPrefix: "starting-gate",
            projectName: "Gate",
            repositoryUrl: `${url}/owned/starter.git`,
            role: "developer",
            ticketTitle: "Gate",
            requirement: {
              summary: "Gate starting change until branch exists",
              acceptanceCriteria: ["Wait for branch creation before starting compute"],
              nonGoals: [],
            },
          });
          await withEnv(
            {
              KABIRO_FORGEJO_API_URL: `${url}/api/v1/`,
              KABIRO_FORGEJO_TOKEN: "owned-test-token",
              KABIRO_FORGEJO_OWNER: "owned",
            },
            async () => {
              const admission = createChangeAdmission(database, "kabiro-coding-model");
              const hub = new RuntimeHub(async () => {});
              const agent = createAgentController(database, hub, {
                startPersisted: async () => {
                  runtimeStarts++;
                  return null;
                },
              });
              const source = createWorkspaceSourceController(database, hub);
              const [dbNameRow] = await database.client<
                Array<{ name: string }>
              >`SELECT current_database() AS name`;
              const workspaces = createSubstrateWorkspaces(
                database,
                hub,
                "owned-secret",
                {
                  ...nativeInstallationFixture(),
                  database: fixtureValue(dbNameRow, "database").name,
                  projectID,
                },
                async () => {
                  throw new Error("Substrate editor must not be called while Change is starting");
                },
                async () => {
                  throw new Error(
                    "Substrate provisioner must not be called while Change is starting",
                  );
                },
              );
              const changes = createChangeController(
                database,
                { stop: async () => null },
                async (id) => {
                  ready.push(id);
                },
                async () => {
                  protectionAttempts++;
                  if (!allowProtection) throw new Error("Transient Forgejo protection timeout");
                },
                envForgejoClient(),
                { retryDelaysMS: [150, 150, 150] },
              );
              try {
                const commandID = crypto.randomUUID();
                const first = await changes.start(ticketID, userID, {
                  commandID,
                  revisionID,
                  admitBuild: (sql, changeID) =>
                    admission.admitIn(sql, changeID, userID, {
                      kind: "change-start",
                      commandId: commandID,
                    }),
                });
                if (!first) throw new Error("Owned Change missing");
                expect(first.state).toBe("starting");
                expect(ready).toEqual([]);

                // 1. Standalone admission rejects while branch creation is still pending.
                await expect(
                  admission.admit(first.id, userID, {
                    kind: "change-start",
                    commandId: crypto.randomUUID(),
                  }),
                ).rejects.toMatchObject({ code: "conflict" });
                await expect(
                  admission.admit(first.id, userID, {
                    kind: "change-prompt",
                    commandId: crypto.randomUUID(),
                    text: "Premature prompt",
                  }),
                ).rejects.toMatchObject({ code: "conflict" });

                // 2. Source controller rejects workspace creation while Change is starting.
                await expect(source.ensureChange(first.id, userID)).rejects.toMatchObject({
                  code: "unavailable",
                });

                // 3. Substrate workspace provisioning rejects while Change is starting.
                await expect(workspaces.start(userID, first.id)).rejects.toMatchObject({
                  code: "conflict",
                });

                // 4. Dispatcher does not start runtime while Change is starting and keeps turn pending.
                await agent.dispatchPending(first.id);
                await Bun.sleep(50);
                expect(runtimeStarts).toBe(0);
                const [pendingTurn] = await database.client<
                  Array<{ state: string; ownerToken: string | null }>
                >`
                    SELECT state, owner_token AS "ownerToken" FROM kabiro.agent_turn WHERE change_id = ${first.id}`;
                expect(pendingTurn).toEqual({ state: "pending", ownerToken: null });

                // Allow protection to succeed: bounded auto-retry activates Change and calls onReady without recover().
                allowProtection = true;
                await eventually(
                  () => changes.get(first.id),
                  (view) => view?.state === "active" && ready.includes(first.id),
                  "Bounded branch retry did not activate Change",
                  10_000,
                );
                expect(protectionAttempts).toBeGreaterThanOrEqual(2);
                expect(ready).toEqual([first.id]);
              } finally {
                changes.close();
                await source.close();
                await agent.shutdown();
              }
            },
          );
        });
      } finally {
        await database.client.end();
      }
    });
  }, 60_000);
});

describe("implementation options", () => {
  test("Implement freezes developer reasoning atomically, rejects changed replays and keeps contributor defaults", async () => {
    let modelCalls = 0;
    await withMockHttpServer(
      () => {
        modelCalls++;
        return new Response(null, { status: 500 });
      },
      ({ url: providerUrl }) =>
        withMockHttpServer(
          (request) => {
            const path = new URL(request.url).pathname;
            if (request.method === "GET" && path === "/api/v1/repos/owned/starter")
              return Response.json({
                owner: { login: "owned" },
                name: "starter",
                default_branch: "main",
              });
            if (request.method === "GET" && path.endsWith("/branches/main"))
              return Response.json({ name: "main", commit: { id: "a".repeat(40) } });
            // Reading the base is real; branch admission cannot reach model execution.
            return new Response(null, { status: 503 });
          },
          ({ url: forgeUrl }) =>
            withOwnedResource(
              () =>
                kabiroProcess(undefined, {
                  KABIRO_FORGEJO_API_URL: `${forgeUrl}/api/v1/`,
                  KABIRO_FORGEJO_OWNER: "owned",
                  KABIRO_MODEL_BASE_URL: `${providerUrl}/v1`,
                }),
              async (proc) => {
                const database = proc.connect();
                try {
                  await proc.start();
                  async function ownedTicket(role: "developer" | "product-contributor") {
                    const seeded = await seedCommissionTicket(database.client, {
                      userName: "Owned reasoning user",
                      emailPrefix: "implementation-reasoning",
                      projectSlugPrefix: "reasoning",
                      projectName: "Reasoning",
                      repositoryUrl: `${forgeUrl}/owned/starter.git`,
                      role,
                      ticketTitle: "Choose reasoning",
                      requirement: {
                        summary: "Choose reasoning before implementation",
                        acceptanceCriteria: ["Freeze the selected effort with the first Build"],
                        nonGoals: [],
                      },
                    });
                    await database.client`INSERT INTO auth.account(id,account_id,provider_id,user_id,password)
                      SELECT ${crypto.randomUUID()},${seeded.userId},'credential',${seeded.userId},password
                      FROM auth.account WHERE user_id='01994a7d-0000-7000-8000-000000000001' AND provider_id='credential'`;
                    const login = await fetch(`${proc.base}/api/auth/sign-in/email`, {
                      method: "POST",
                      headers: { origin: proc.base, "content-type": "application/json" },
                      body: JSON.stringify({
                        email: seeded.email,
                        password: "owned-process-password-not-a-secret",
                      }),
                    });
                    expect(login.status).toBe(200);
                    const cookie = login.headers
                      .getSetCookie()
                      .map((value) => value.split(";")[0])
                      .join("; ");
                    return {
                      userID: seeded.userId,
                      projectID: seeded.projectId,
                      ticketID: seeded.ticketId,
                      revisionID: seeded.revisionId,
                      headers: { cookie, origin: proc.base, "content-type": "application/json" },
                    };
                  }
                  const developer = await ownedTicket("developer");
                  const command = {
                    commandId: crypto.randomUUID(),
                    revisionId: developer.revisionID,
                    codingReasoning: "high" as const,
                  };
                  const send = (
                    ticket: typeof developer,
                    body: NonNullable<
                      Parameters<
                        typeof import("../../apps/kabiro/src/platform/server-functions/planning").implementTicket
                      >[0]
                    >["data"][1],
                  ) =>
                    callKabiroFunction(
                      proc.base,
                      "implementTicket",
                      [ticket.ticketID, body],
                      ticket.headers,
                    );
                  expect(await send(developer, command)).toMatchObject({ ok: true });
                  expect(await send(developer, command)).toMatchObject({ ok: true });
                  expect(
                    await send(developer, { ...command, codingReasoning: "medium" }),
                  ).toMatchObject({
                    ok: false,
                    status: 409,
                  });
                  expect(
                    await send(developer, {
                      ...command,
                      commandId: crypto.randomUUID(),
                      codingReasoning: "medium",
                    }),
                  ).toMatchObject({ ok: true });
                  const turns =
                    await database.client`SELECT state,authority,input FROM kabiro.agent_turn WHERE ticket_id=${developer.ticketID}`;
                  expect(turns).toHaveLength(1);
                  expect(turns[0]?.["authority"]).toMatchObject({
                    codingReasoning: "high",
                    requirementRevisionId: developer.revisionID,
                  });
                  expect(turns[0]?.["input"]).toMatchObject({ codingReasoning: "high" });
                  expect(
                    await database.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${developer.ticketID} AND approved_requirement_revision_id IS NOT NULL`,
                  ).toHaveLength(1);
                  await database.client`UPDATE kabiro.project_membership SET role='product-contributor'
                    WHERE project_id=${developer.projectID} AND user_id=${developer.userID}`;
                  expect(
                    await send(developer, { ...command, commandId: crypto.randomUUID() }),
                  ).toMatchObject({
                    ok: false,
                    status: 403,
                  });
                  const contributor = await ownedTicket("product-contributor");
                  const contributorCommand = {
                    commandId: crypto.randomUUID(),
                    revisionId: contributor.revisionID,
                  };
                  expect(
                    await send(contributor, { ...contributorCommand, codingReasoning: "high" }),
                  ).toMatchObject({ ok: false, status: 403 });
                  expect(
                    await database.client`SELECT approved_requirement_revision_id AS id FROM kabiro.ticket WHERE id=${contributor.ticketID} AND approved_requirement_revision_id IS NOT NULL`,
                  ).toHaveLength(0);
                  expect(
                    await database.client`SELECT id FROM kabiro.change WHERE ticket_id=${contributor.ticketID}`,
                  ).toHaveLength(0);
                  expect(await send(contributor, contributorCommand)).toMatchObject({ ok: true });
                  const defaults =
                    await database.client`SELECT authority FROM kabiro.agent_turn WHERE ticket_id=${contributor.ticketID}`;
                  expect(defaults).toHaveLength(1);
                  expect(defaults[0]?.["authority"]).toMatchObject({ codingReasoning: "medium" });
                  expect(modelCalls).toBe(0);
                } finally {
                  await database.client.end();
                }
              },
            ),
        ),
    );
  }, 60_000);
});
