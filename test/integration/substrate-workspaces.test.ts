import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import { notifyPersonalWorkspaceInvalidation } from "#db/invalidation";
import {
  runtimeBuildBrowserToken,
  runtimeConnectorTokens,
  runtimeIdentity,
  runtimeModelToken,
  runtimeProjectEntryTokenV2,
  runtimeProjectParentBootstrapToken,
} from "#domain/runtime";
import { defaultExecutionPolicy } from "#domain/usage";
import {
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentCommitTransport } from "../../apps/kabiro/src/agents/agent/transport";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import {
  createChangeIntegration,
  createDeliveryCoordination,
} from "../../apps/kabiro/src/coding/delivery/integration";
import { createEnvironmentController } from "../../apps/kabiro/src/coding/environments/controller";
import type { StoredEnvironment } from "../../apps/kabiro/src/coding/environments/openbao";
import { createRuntimeEnvironmentByActorEndpoint } from "../../apps/kabiro/src/coding/environments/runtime";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { removeRuntimeRepository } from "../../apps/kabiro/src/coding/runtime/git-http";
import type { RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { substrateTemplateSHA256 } from "../../apps/kabiro/src/coding/runtime/substrate";
import {
  authorizeRuntimeSourceIn,
  substrateWorkspaceGrantIn,
} from "../../apps/kabiro/src/coding/runtime/substrate-authority";
import { createRuntimeBootstrapEndpoint } from "../../apps/kabiro/src/coding/runtime/substrate-bootstrap";
import {
  baseTagName,
  clearVerifiedSubstrateMetadataCache,
} from "../../apps/kabiro/src/coding/runtime/substrate-configuration";
import {
  renderSubstrateTemplate,
  substrateBootstrapCA,
} from "../../apps/kabiro/src/coding/runtime/substrate-template";
import {
  retireCrashedBootstrapAttempt,
  type SubstrateInstallationConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import type { RuntimeAttemptView } from "../../apps/kabiro/src/coding/runtime/types";
import { createPersonalCoding } from "../../apps/kabiro/src/coding/workspace/personal-coding";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { computeAllocationIn } from "../../apps/kabiro/src/platform/usage/api";
import { createUsagePolicy } from "../../apps/kabiro/src/platform/usage/policy";
import { envForgejoClient } from "../fixtures/forge";
import {
  type SqlExecutor,
  seedProjectGraph,
  withOwnedResource,
} from "../fixtures/integration-helpers";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
  nativeProjectTemplate,
} from "../fixtures/native-project";
import { nativeRuntimeFixture } from "../fixtures/native-runtime";
import { createMockSubstrateStore, substrateFixture, withEnv } from "../fixtures/substrate";

type SubFixture = Awaited<ReturnType<typeof substrateFixture>>;

const uid = () => crypto.randomUUID();
const starterSourceFile = (p: string) => !p.split(/[\\/]/).includes("node_modules");
const testCA = "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n";
const defaultImage = `registry.test/native@sha256:${"a".repeat(64)}`;
const secret = "owned-native-secret";

const webSystemJson = (
  apps: Array<Record<string, unknown>> = [
    { id: "web", label: "Web", command: ["node", "server.mjs"], port: 4300, healthPath: "/" },
  ],
) => JSON.stringify({ version: 1, primaryApp: "web", apps });

async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>, parent = tmpdir()) {
  const dir = await mkdtemp(join(parent, prefix));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function initGitRepo(repo: string, files: Record<string, string>) {
  await Bun.$`git init -b main ${repo}`.quiet();
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), content);
  }
  await Bun.$`git -C ${repo} add .`.quiet();
  await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m initial`.quiet();
  return (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
}

function installConfig(
  f: SubFixture,
  kabiroCAFile: string,
  deployment: SubstrateInstallationConfiguration["deployment"] = "fresh-workspaces",
): SubstrateInstallationConfiguration {
  return {
    deployment,
    database: f.config.database,
    connection: f.config.connection,
    provisioner: { ...f.config.connection, tokenFile: "/owner-token" },
    editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
    connectorURL: f.config.connectorURL,
    kabiroCAFile,
    workloadImage: defaultImage,
    profile: f.config.profile,
    runtime: f.config.runtime,
    workerSelector: {
      "kabiro.runtime/profile": f.config.profile,
      "kabiro.dev/deployment": "owned",
    },
    egressHosts: [],
  };
}

const makeRuntime = (
  f: SubFixture,
  configuration: SubstrateInstallationConfiguration,
  call: SubstrateCall,
) =>
  createRuntimeController(f.database, f.hub, secret, {
    configuration,
    call,
    provisionerCall: call,
    forge: envForgejoClient(),
  });

async function addDeveloper(
  sql: SubFixture["database"]["client"],
  projectID: string,
  updatedBy: string,
  name = "Dev",
) {
  const id = uid();
  await sql`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${id},${name},${`${id}@kabiro.local`},true)`;
  await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${projectID},${id},'developer',${updatedBy})`;
  return id;
}

const makeSocket = (
  data: Record<string, unknown>,
  send: (raw: string | Buffer | Uint8Array) => number = () => 1,
) =>
  ({
    data,
    send,
    close() {},
    getBufferedAmount: () => 0,
  }) as unknown as ServerWebSocket<RuntimeSocketData>;

const bootReq = (projectID: string, actorUID: string, overrides: Record<string, string> = {}) =>
  new Request("https://kabiro.test/internal/runtime-bootstrap", {
    headers: {
      authorization: `Bearer ${runtimeProjectParentBootstrapToken(secret, projectID)}`,
      "X-Kabiro-Project-ID": projectID,
      "X-Kabiro-Runtime-Actor-UID": actorUID,
      ...overrides,
    },
  });

const markHubReady = (f: SubFixture, apps: string[] = ["app"]) => {
  f.hub.ready = () => true;
  f.hub.appChannels = () => apps;
  f.hub.processes = () => [{ name: "app", state: "running", output: "" }];
};

async function seedNativeTicketAttempt(
  tx: SqlExecutor,
  f: SubFixture,
  opts: {
    actorUID: string;
    attemptState: "paused" | "ready";
    sessionID: string;
    sessionState: "starting" | "waiting";
    turnID: string;
    confirmed?: boolean;
    bootstrap?: boolean;
    promptText: string;
    bindingIntent?: Record<string, unknown>;
    completeTurn?: boolean;
  },
) {
  await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_uid,meta,provision_intent)
    VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${f.userID},${f.atespace},${opts.actorUID},
      jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${f.attemptID.replaceAll("-", "")}`}::text,'bindingIntent',${JSON.stringify(opts.bindingIntent ?? {})}::jsonb,'createAttemptedAt',now()::text),'{}'::jsonb)`;
  await tx`UPDATE kabiro.runtime_attempt SET state=${opts.attemptState} WHERE id=${f.attemptID}`;
  await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${opts.sessionID},session_state=${opts.sessionState},session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${opts.turnID},meta=meta || jsonb_build_object('sessionCreatedAt',now()::text,'sessionNativeSessionConfirmedAt',CASE WHEN ${opts.confirmed ?? true} THEN now()::text ELSE NULL::text END) WHERE id=${f.changeID}`;
  if (opts.completeTurn) {
    await tx`UPDATE kabiro.agent_turn SET state='dispatching' WHERE id=${opts.turnID}`;
    await tx`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL,coding_session_id=${opts.sessionID},coding_prompt_id=${`msg_${opts.turnID.replaceAll("-", "")}`},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText',${opts.promptText}::text,'codingBootstrap',${opts.bootstrap ?? true}::boolean,'codingSessionTitle',${opts.promptText}::text,'codingIntentCreatedAt',now()::text) WHERE id=${opts.turnID}`;
  } else {
    await tx`UPDATE kabiro.agent_turn SET coding_session_id=${opts.sessionID},coding_prompt_id=${`msg_${opts.turnID.replaceAll("-", "")}`},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText',${opts.promptText}::text,'codingBootstrap',${opts.bootstrap ?? true}::boolean,'codingSessionTitle',${opts.promptText}::text,'codingIntentCreatedAt',now()::text) WHERE id=${opts.turnID}`;
  }
}

async function admitTicketTurn(f: SubFixture) {
  const [approval] = await f.database.client<{ revision: string }[]>`
    SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND approved_requirement_revision_id IS NOT NULL`;
  if (!approval) throw new Error("Approval fixture missing");
  const turns = createAgentTurnStore(f.database);
  const { turn } = await turns.admit(
    {
      kind: "change-start",
      commandId: uid(),
      projectId: f.projectID,
      ticketId: f.ticketID,
      changeId: f.changeID,
      createdBy: f.userID,
      conversationId: null,
    },
    {
      mode: "build",
      modelId: "kabiro-coding-model",
      skillRevisionIds: [],
      requiredSkillRevisionIds: [],
      conversationVersion: null,
      requirementRevisionId: approval.revision,
    },
  );
  return { turns, turn };
}

async function withRepoWorkspace<T>(
  opts: {
    prefix: string;
    files: Record<string, string>;
    kind?: "personal" | "ticket";
    revision?: string;
    deployment?: SubstrateInstallationConfiguration["deployment"];
    resources?: { cpuMilli: number; memoryMiB: number };
    clearCache?: boolean;
  },
  run: (ctx: {
    f: SubFixture;
    sql: SubFixture["database"]["client"];
    dir: string;
    repo: string;
    revision: string;
    ca: string;
    config: SubstrateInstallationConfiguration;
    track: (id: string | undefined) => void;
  }) => Promise<T>,
) {
  return withTempDir(opts.prefix, async (dir) => {
    if (opts.clearCache) clearVerifiedSubstrateMetadataCache();
    const repo = join(dir, "repository");
    const revision = await initGitRepo(repo, opts.files);
    const ca = join(dir, "ca.pem");
    await writeFile(ca, testCA);
    return withOwnedResource(
      () => substrateFixture(opts.revision ?? revision, opts.kind ?? "personal"),
      async (f) => {
        const sql = f.database.client;
        const config = installConfig(f, ca, opts.deployment);
        if (opts.resources) config.resources = opts.resources;
        const tracked: string[] = [];
        try {
          await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
          return await run({
            f,
            sql,
            dir,
            repo,
            revision,
            ca,
            config,
            track: (id) => {
              if (id) tracked.push(id);
            },
          });
        } finally {
          if (opts.clearCache) clearVerifiedSubstrateMetadataCache();
          for (const id of tracked) {
            f.hub.revoke(id);
            await removeRuntimeRepository(id);
          }
        }
      },
    );
  });
}

test("Workspace bootstrap carries installation registry CA without changing Project Environment and refuses private keys", async () => {
  await withOwnedResource(nativeRuntimeFixture, async (f) => {
    const registryCA =
      "-----BEGIN CERTIFICATE-----\nowned-extra-registry-ca\n-----END CERTIFICATE-----\n";
    const registryCAFile = resolve(f.repository, "../registry-ca.pem");
    await writeFile(registryCAFile, registryCA);
    await withEnv({ KABIRO_REGISTRY_CA_FILE: registryCAFile }, async () => {
      const envBefore = await f.database
        .client`SELECT environments FROM kabiro.project WHERE id=${f.projectID}`;
      await writeFile(registryCAFile, `${registryCA}-----BEGIN PRIVATE KEY-----\nowned-invalid`);
      await expect(f.controller().start(f.projectID, f.userID)).rejects.toThrow(
        "public certificates only",
      );
      await writeFile(registryCAFile, registryCA);
      const started = await f.controller().start(f.projectID, f.userID);
      if (!started) throw new Error("Workspace was not admitted");
      const projectBucket = f.resources.get(`proj-${f.projectID.replaceAll("-", "")}`);
      const tpl = [...(projectBucket?.entries() ?? [])].find(([k]) =>
        k.startsWith("ActorTemplate:tpl-"),
      )?.[1] as { containers: { env: { value: string }[] }[] };
      const kabiroCA = await Bun.file(f.configuration.kabiroCAFile ?? "").text();
      expect(JSON.parse(tpl.containers[0]?.env[0]?.value ?? "null").kabiroCA).toBe(
        `${kabiroCA.trimEnd()}\n${registryCA}`,
      );
      expect(
        await f.database.client`SELECT environments FROM kabiro.project WHERE id=${f.projectID}`,
      ).toEqual(envBefore);
    });
  });
  await withTempDir("kabiro-ca-", (dir) =>
    withEnv({ KABIRO_REGISTRY_CA_FILE: undefined }, async () => {
      const ca = join(dir, "ca.pem");
      await writeFile(ca, testCA);
      expect(
        substrateTemplateSHA256(
          renderSubstrateTemplate(
            "owned",
            { workloadImage: defaultImage, workerSelector: { "kabiro.dev/deployment": "owned" } },
            nativeProjectBootstrap({ kabiroCA: testCA }),
            nativeProjectDefinition,
          ),
        ),
      ).toMatch(/^[a-f0-9]{64}$/);
      expect(substrateBootstrapCA(ca)).toBe(testCA);
      await writeFile(ca, `${testCA}-----BEGIN PRIVATE KEY-----\ninvalid`);
      expect(() => substrateBootstrapCA(ca)).toThrow("public certificates only");
    }),
  );
}, 60_000);

test(
  "Personal Workspace enforces RBAC, compute quotas, upgrade safety across image/URL rotation, and resource integrity",
  () =>
    withRepoWorkspace(
      {
        prefix: "substrate-provision-",
        files: { README: "source\n", [nativeProjectTemplate.path]: nativeProjectTemplate.content },
      },
      async ({ f, sql, repo, config, track }) => {
        track(f.attemptID);
        await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
        let lose = "CreateAtespace";
        const store = createMockSubstrateStore(f.config.runtime, {
          shouldLose: (m) => {
            if (m !== lose) return undefined;
            lose = "";
            return "lost provisioning reply";
          },
        });
        const controller = () => makeRuntime(f, config, store.call);
        await expect(controller().start(f.projectID, uid())).rejects.toThrow();
        expect(store.creates.size).toBe(0);
        await expect(controller().start(f.projectID, f.userID)).rejects.toThrow(
          "lost provisioning reply",
        );
        expect((await controller().start(f.projectID, f.userID))?.native?.state).toBe(
          "ACTOR_STATE_RUNNING",
        );
        for (const k of ["Atespace", "AtespaceAccessPolicy", "ActorTemplate", "Actor"])
          expect(store.creates.get(k)).toBe(1);

        const collaborator = await addDeveloper(sql, f.projectID, f.userID, "Collaborator");
        await expect(
          controller().start(f.projectID, collaborator, f.workspaceID),
        ).rejects.toThrow();

        const objects = store.bucket(`proj-${f.projectID.replaceAll("-", "")}`);
        const policy = objects.get("AtespaceAccessPolicy");
        if (!policy) throw new Error("Policy missing");
        objects.set("AtespaceAccessPolicy", { ...policy, bindings: [] });
        await expect(controller().start(f.projectID, f.userID)).rejects.toThrow("grant differs");
        objects.set("AtespaceAccessPolicy", policy);

        // Upgrade safety: rotating image, resources, and connectorURL does not brick recovery/reuse of existing Actor.
        const originalImage = config.workloadImage;
        config.workloadImage = `registry.test/native@sha256:${"b".repeat(64)}`;
        config.resources = { cpuMilli: 2000, memoryMiB: 4096 };
        config.connectorURL = "wss://rotated.kabiro.test/internal/runtime-connect";
        expect((await controller().start(f.projectID, f.userID))?.id).toBe(f.attemptID);
        expect((await controller().get(f.attemptID))?.native?.actorUID).toBe(
          nativeActor.parse(objects.get(`Actor:runtime-${f.attemptID.replaceAll("-", "")}`))
            .metadata.uid,
        );
        expect(store.creates.get("Actor")).toBe(1);
        expect(await computeAllocationIn(sql, null)).toEqual({
          sandboxes: 1,
          cpuMilli: 1000,
          memoryMiB: 1536,
        });
        expect(
          (
            await sql`SELECT provision_intent#>>'{configuration,workloadImage}' AS image FROM kabiro.runtime_attempt WHERE workspace_id=${f.workspaceID} AND provision_intent IS NOT NULL`
          )[0]?.["image"],
        ).toBe(originalImage);

        // Compute quota admission blocks oversubscribed second Workspace and admits once ceiling allows it.
        const { userId: other, projectId: otherProjectID } = await seedProjectGraph(sql, {
          userName: "Dev",
          projectName: "Second",
          repositoryUrl: `file://${repo}`,
          membership: { role: "developer", manageProject: false },
        });
        await sql`UPDATE kabiro.account_access SET administrator_since=COALESCE(administrator_since,now()) WHERE user_id=${f.userID}`;
        const usagePolicy = createUsagePolicy(f.database);
        await usagePolicy.set(f.userID, null, {
          commandID: uid(),
          version: 0,
          policy: { ...defaultExecutionPolicy(), cpuMilli: 2999, memoryMiB: 5632 },
        });
        await expect(controller().start(otherProjectID, other)).rejects.toMatchObject({
          code: "conflict",
        });
        await usagePolicy.set(f.userID, null, {
          commandID: uid(),
          version: 1,
          policy: { ...defaultExecutionPolicy(), cpuMilli: 3000, memoryMiB: 5632 },
        });
        const extraAttemptID = (await controller().start(otherProjectID, other))?.id;
        track(extraAttemptID);
        expect(extraAttemptID).toBeDefined();
        expect(await computeAllocationIn(sql, null)).toEqual({
          sandboxes: 2,
          cpuMilli: 3000,
          memoryMiB: 5632,
        });
      },
    ),
  60_000,
);

test("Ticket Workspace startPersisted enforces admitted turn lease, Delivery queue grant, and Developer role fences", async () => {
  await mkdir(".kabiro/test-results", { recursive: true });
  await withTempDir(
    "native-ticket-controller-",
    async (dir) => {
      const repo = join(dir, "repository");
      await cp("templates/starter-app", repo, { recursive: true, filter: starterSourceFile });
      await rm(join(repo, ".kabiro/system.json"));
      await rm(join(repo, ".devcontainer"), { recursive: true, force: true });
      const revision = await initGitRepo(repo, {
        [nativeProjectTemplate.path]: nativeProjectTemplate.content,
      });
      const ca = join(dir, "ca.pem");
      await writeFile(ca, testCA);
      await withOwnedResource(
        () => substrateFixture(revision, "ticket"),
        async (f) => {
          const sql = f.database.client;
          let loseActor = true;
          const store = createMockSubstrateStore(f.config.runtime, {
            shouldLose: (_m, kind) => {
              if (kind !== "Actor" || !loseActor) return undefined;
              loseActor = false;
              return "lost Actor create reply";
            },
          });
          const runtime = makeRuntime(f, installConfig(f, ca, "owned-test"), store.call);
          try {
            await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
            await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID}`;
            await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow();
            const { turns, turn } = await admitTicketTurn(f);
            await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
              "current admitted turn",
            );
            if (!(await turns.claimPending(turn.id, 60_000))?.ownerToken)
              throw new Error("Lease missing");
            await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
              "lost Actor create reply",
            );
            expect((await runtime.startPersisted(f.changeID, f.userID))?.native?.state).toBe(
              "ACTOR_STATE_RUNNING",
            );
            expect(store.creates.get("Actor")).toBe(1);
            const readSource = () =>
              sql.begin((tx) => authorizeRuntimeSourceIn(f.database, tx, f.attemptID));
            expect(await readSource()).toBe(`file://${repo}`);
            await sql`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=${turn.id}`;
            await expect(readSource()).rejects.toThrow("current admitted turn");
            const completed = await turns.claimPending(turn.id, 60_000);
            if (!completed?.ownerToken) throw new Error("Lease missing");
            await turns.beginDispatch(turn.id, completed.ownerToken);
            await turns.settle(turn.id, completed.ownerToken, "completed", "Build completed");
            f.hub.ready = () => true;
            await runtime.status(f.attemptID, "ready");
            const sid = `ses_owned_${turn.id.replaceAll("-", "")}`;
            await sql.begin(async (tx) => {
              await tx`UPDATE kabiro.agent_turn SET coding_session_id=${sid},coding_prompt_id=${`msg_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText','Build','codingBootstrap',true,'codingSessionTitle','Build','codingIntentCreatedAt',now()::text,'committedSha',${"d".repeat(40)}::text,'parentSha',${"a".repeat(40)}::text,'committedAt',now()::text) WHERE id=${turn.id}`;
              await tx`UPDATE kabiro.change SET head_sha=${"d".repeat(40)},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sid},session_state='committed',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},meta=meta || jsonb_build_object('committedAt',now()::text,'commitSource','agent','sessionCreatedAt',now()::text,'sessionNativeSessionConfirmedAt',now()::text) WHERE id=${f.changeID}`;
            });
            await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
              "Developer access required",
            );
            expect(
              await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID),
            ).toBe(true);
            expect((await runtime.startPersisted(f.changeID, f.userID))?.id).toBe(f.attemptID);
            await createDeliveryCoordination(f.database).release(f.changeID);
            const developer = await addDeveloper(sql, f.projectID, f.userID);
            expect(
              await sql.begin((tx) =>
                substrateWorkspaceGrantIn(f.database, tx, f.workspaceID, developer, true),
              ),
            ).toMatchObject({ projectID: f.projectID, changeID: f.changeID });
          } finally {
            await removeRuntimeRepository(f.attemptID);
          }
        },
      );
    },
    resolve(".kabiro/test-results"),
  );
}, 60_000);

test.each([
  ["repository configuration", null],
  ["missing repository contract", null],
  ["invalid repository contract", ".kabiro/system.json is not valid JSON"],
  ["missing repository template", "is required for Workspace Start"],
  ["invalid repository template", "Project ActorTemplate must be valid JSON"],
  ["oversized repository template", "Project ActorTemplate exceeds 64 KiB"],
  ["unavailable revision", /Cannot read \.kabiro\/(system|actor-template)\.json/],
] as const)(
  "Workspace Start reads authoritative repository configuration: %s",
  (scenario, expectedFailure) => {
    const contract = {
      version: 1 as const,
      primaryApp: "py",
      apps: [{ id: "py", label: "Py", command: ["python", "app.py"], port: 9000, healthPath: "/" }],
    };
    const files: Record<string, string> = { README: "Saved\n" };
    if (scenario !== "missing repository template")
      files[nativeProjectTemplate.path] =
        scenario === "invalid repository template"
          ? "{invalid"
          : scenario === "oversized repository template"
            ? " ".repeat(65537)
            : nativeProjectTemplate.content;
    if (scenario !== "missing repository contract")
      files[".kabiro/system.json"] =
        scenario === "invalid repository contract" ? "{invalid" : JSON.stringify(contract);
    return withRepoWorkspace(
      {
        prefix: "kabiro-repo-cfg-",
        files,
        ...(scenario === "unavailable revision" ? { revision: "e".repeat(40) } : {}),
      },
      async ({ f, config }) => {
        const runtime = makeRuntime(f, config, async (m) => {
          if (m.startsWith("Get")) throw new SubstrateRPCError("NotFound", "absent");
          throw new Error("owned-provisioning-boundary");
        });
        await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
          expectedFailure ?? "owned-provisioning-boundary",
        );
        const [provision] = await f.database.client<
          { intent: { systemContract: unknown } }[]
        >`SELECT provision_intent AS intent FROM kabiro.runtime_attempt WHERE workspace_id=${f.workspaceID} AND provision_intent IS NOT NULL`;
        if (expectedFailure) expect(provision).toBeUndefined();
        else
          expect(provision?.intent.systemContract).toEqual(
            scenario === "missing repository contract" ? null : contract,
          );
      },
    );
  },
  60_000,
);

test(
  "first Source ensure creates personal Workspace without creating native compute and enforces disabled account",
  () =>
    withRepoWorkspace(
      { prefix: "kabiro-first-source-", files: { README: "Fresh Source\n" } },
      async ({ f, sql, revision }) => {
        await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
        const source = createWorkspaceSourceController(f.database, f.hub);
        try {
          expect(await source.ensurePersonal(f.projectID, f.userID)).toMatchObject({
            workspaceID: f.workspaceID,
            state: "paused",
            epoch: 1,
          });
          expect([
            ...(await sql`SELECT id,source_revision,source_branch FROM kabiro.development_workspace`),
          ]).toEqual([{ id: f.workspaceID, source_revision: revision, source_branch: "main" }]);
          expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
          await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${f.userID}`;
          await expect(source.ensurePersonal(f.projectID, f.userID)).rejects.toThrow(
            "Account access is disabled",
          );
          await sql`UPDATE kabiro.account_access SET disabled_at=NULL WHERE user_id=${f.userID}`;
          await expect(
            source.forward(
              f.workspaceID,
              f.userID,
              "read",
              new Request("https://kabiro.test/source", {
                method: "POST",
                body: '{"path":"README"}',
              }),
            ),
          ).rejects.toThrow("Resume this Workspace");
        } finally {
          await source.close();
        }
      },
    ),
  60_000,
);

test.each(["fresh", "confirmed", "reused", "running", "wake-race", "stop-race"] as const)(
  "paused Stop settles only an exact never-submitted bootstrap: %s",
  (condition) =>
    withOwnedResource(
      () => substrateFixture("a".repeat(40), "ticket"),
      async (f) => {
        const sql = f.database.client;
        f.hub.connected = () => false;
        const { turn } = await admitTicketTurn(f);
        const sid = `ses_owned_${uid().replaceAll("-", "")}`;
        const actorUID = uid();
        await sql.begin((tx) =>
          seedNativeTicketAttempt(tx, f, {
            actorUID,
            attemptState: "paused",
            sessionID: sid,
            sessionState: "starting",
            turnID: turn.id,
            confirmed: condition === "confirmed",
            bootstrap: condition !== "reused",
            promptText: "Bootstrap",
          }),
        );
        const view: RuntimeAttemptView = {
          id: f.attemptID,
          projectId: f.projectID,
          changeId: f.changeID,
          workspaceId: f.workspaceID,
          workspaceKind: "ticket",
          ownerUserId: null,
          generation: "1",
          revision: "a".repeat(40),
          runtimeKind: "ticket",
          state: "paused",
          failure: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          native: {
            engine: "substrate",
            actorUID,
            state: condition === "running" ? "ACTOR_STATE_RUNNING" : "ACTOR_STATE_SUSPENDED",
            coldRestart: true,
            portable: false,
          },
        };
        const stop = createChangeAgentStop(f.database, f.hub, async (id) => {
          if (condition === "wake-race")
            await sql`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${id}`;
          if (condition === "stop-race")
            await sql`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionStopId',${uid()}::text) WHERE id=${f.changeID}`;
          return view;
        });
        await stop.persist(f.changeID);
        expect(await stop.confirm(f.changeID, undefined, "observe")).toBe(condition === "fresh");
      },
    ),
  60_000,
);

test(
  "Build push and Delivery integration enforce admitted TLS egress destination before Parent frame",
  () =>
    withOwnedResource(
      () => substrateFixture("a".repeat(40), "ticket"),
      async (f) => {
        const sql = f.database.client;
        const repository = "http://forgejo.cluster.svc:3000/team/project.git";
        const frames: unknown[] = [];
        f.hub.parentOperation = async (_id, op, beforeSend) => {
          await beforeSend?.(() => frames.push(op));
          return { remoteSHA: "d".repeat(40) };
        };
        await withEnv(
          {
            KABIRO_FORGEJO_API_URL: "http://forgejo.cluster.svc:3000/api/v1/",
            KABIRO_FORGEJO_PUBLIC_URL: "https://git.example",
          },
          async () => {
            const { turns, turn } = await admitTicketTurn(f);
            const branch = `kabiro/change-${f.changeID.replaceAll("-", "").slice(0, 12)}`;
            const sid = `ses_owned_${turn.id.replaceAll("-", "")}`;
            if (!(await turns.claimPending(turn.id))?.ownerToken) throw new Error("Lease missing");
            await sql.begin(async (tx) => {
              await tx`UPDATE kabiro.project SET repository_url=${repository} WHERE id=${f.projectID}`;
              await seedNativeTicketAttempt(tx, f, {
                actorUID: uid(),
                attemptState: "ready",
                sessionID: sid,
                sessionState: "waiting",
                turnID: turn.id,
                promptText: "Build",
                bindingIntent: {
                  connectorURL: "wss://kabiro.example/internal/runtime-connect",
                  egressHosts: ["git.example"],
                },
                completeTurn: true,
              });
            });
            const transport = createAgentCommitTransport(f.database, f.hub);
            const push = {
              operationId: turn.id,
              action: "git-push" as const,
              expectedSha: "a".repeat(40),
              commitSha: "d".repeat(40),
              branch,
              repositoryURL: repository,
            };
            await expect(transport(f.attemptID, push)).rejects.toThrow("push destination");
            expect(frames).toHaveLength(0);
            expect(
              await transport(f.attemptID, {
                ...push,
                repositoryURL: "https://git.example/team/project.git",
              }),
            ).toMatchObject({ remoteSHA: "d".repeat(40) });
            process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://not-admitted.example";
            await expect(
              transport(f.attemptID, {
                ...push,
                repositoryURL: "https://not-admitted.example/team/project.git",
              }),
            ).rejects.toThrow("admitted Forge TLS origin");
            process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.example";
            await sql`UPDATE kabiro.change SET head_sha=${"d".repeat(40)}, session_state='committed' WHERE id=${f.changeID}`;
            expect(
              await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID),
            ).toBe(true);
            f.hub.parentOperation = async (_id, op, beforeSend) => {
              await beforeSend?.(() => frames.push(op));
              return { commitSHA: "f".repeat(40), remoteSHA: "f".repeat(40) };
            };
            const integration = createChangeIntegration(
              f.database,
              f.hub,
              {
                prompt: async () => {
                  throw new Error("no inference");
                },
              },
              { startPersisted: async () => null },
            );
            expect(await integration.reconcile(f.changeID, "e".repeat(40))).toBe(true);
          },
        );
      },
    ),
  60_000,
);

test(
  "crashed wakeup-probe bootstrap self-heals to generation 2 on retry and bridges Hub connectivity to personal-coding SSE",
  () =>
    withRepoWorkspace(
      {
        prefix: "substrate-crashed-bootstrap-",
        files: { README: "source\n", [nativeProjectTemplate.path]: nativeProjectTemplate.content },
      },
      async ({ f, sql, config, track }) => {
        const gen1AttemptID = runtimeIdentity(f.workspaceID, 1).attemptID;
        const gen2AttemptID = runtimeIdentity(f.workspaceID, 2).attemptID;
        track(gen1AttemptID);
        track(gen2AttemptID);
        const projectAtespace = `proj-${f.projectID.replaceAll("-", "")}`;
        const deletedActors: Array<{
          atespace: string;
          name: string;
          uid: string;
          version: string;
        }> = [];
        const store = createMockSubstrateStore(f.config.runtime, {
          crashActorName: `runtime-${gen1AttemptID.replaceAll("-", "")}`,
          deletedActors,
        });
        const listener = f.database.coordination();
        let listenMeta: { unlisten(): Promise<void> } | undefined;
        let unsub: (() => void) | undefined;
        try {
          const runtime = makeRuntime(f, config, store.call);
          await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
            'wakeup probe for "kabiro-control"',
          );
          const [gen1] = await sql<
            { state: string; actorUID: string | null }[]
          >`SELECT state, actor_uid AS "actorUID" FROM kabiro.runtime_attempt WHERE id=${gen1AttemptID}`;
          expect(gen1?.state).toBe("failed");
          expect(
            await retireCrashedBootstrapAttempt({
              database: f.database,
              deployment: "fresh-workspaces",
              workspaceID: f.workspaceID,
              userID: f.userID,
              sourceOnly: true,
              loadSaved: async () => {
                throw new Error("must not inspect");
              },
              stopProvision: async () => {
                throw new Error("must not stop");
              },
            }),
          ).toBe(false);
          expect(await runtime.start(f.projectID, f.userID, f.workspaceID)).toMatchObject({
            id: gen2AttemptID,
            generation: "2",
            state: "starting",
            failure: null,
            native: { state: "ACTOR_STATE_RUNNING" },
          });
          expect(deletedActors).toEqual([
            {
              atespace: projectAtespace,
              name: `runtime-${gen1AttemptID.replaceAll("-", "")}`,
              uid: gen1?.actorUID ?? "",
              version: "2",
            },
          ]);

          await sql`UPDATE kabiro.runtime_attempt SET state='ready', ready_at=now() WHERE id=${gen2AttemptID}`;
          const personalCoding = createPersonalCoding(f.database, f.hub);
          expect(await personalCoding.view(f.userID, f.workspaceID)).toMatchObject({
            available: false,
            workspaceState: "waking",
          });
          const invalidations: Array<{ scope: string; resourceId: string }> = [];
          listenMeta = await listener.listen("kabiro_read_invalidation", (p) =>
            invalidations.push(JSON.parse(p)),
          );
          const writes: Promise<unknown>[] = [];
          unsub = f.hub.onConnectivityChange((id) => {
            writes.push(notifyPersonalWorkspaceInvalidation(sql, { attemptId: id }));
          });
          const parentSocket = makeSocket(
            { kind: "connector", role: "parent", attemptID: gen2AttemptID, generation: 2 },
            (raw) => {
              const frame = JSON.parse(String(raw)) as {
                type?: string;
                operationId?: string;
                action?: string;
              };
              if (frame.type === "operation-request" && frame.operationId)
                queueMicrotask(() =>
                  f.hub.message(
                    parentSocket,
                    JSON.stringify({
                      type: "operation-response",
                      operationId: frame.operationId,
                      action: frame.action,
                      data: JSON.stringify({ branch: "main", ahead: 0, behind: 0, files: [] }),
                    }),
                  ),
                );
              return 1;
            },
          );
          f.hub.open(parentSocket);
          f.hub.open(
            makeSocket({
              kind: "connector",
              role: "child",
              attemptID: gen2AttemptID,
              generation: 2,
            }),
          );
          await Promise.all(writes);
          const deadline = Date.now() + 3_000;
          while (
            Date.now() < deadline &&
            !invalidations.some(
              (e) => e.scope === "personal-coding" && e.resourceId === f.workspaceID,
            )
          )
            await Bun.sleep(15);
          expect(await personalCoding.view(f.userID, f.workspaceID)).toMatchObject({
            available: true,
            workspaceState: "ready",
          });
        } finally {
          unsub?.();
          await listenMeta?.unlisten();
          await listener.end({ timeout: 1 });
        }
      },
    ),
  60_000,
);

test(
  "shared Project Atespace and tpl- ActorTemplate serve two workspaces with zero baked secrets, safe Stop, and v2 dynamic bootstrap/by-actor endpoints",
  () =>
    withRepoWorkspace(
      {
        prefix: "substrate-shared-project-v2-",
        files: {
          README: "source\n",
          [nativeProjectTemplate.path]: nativeProjectTemplate.content,
          ".kabiro/system.json": webSystemJson(),
        },
      },
      async ({ f, sql, revision, config, track }) => {
        track(f.attemptID);
        const deletedActors: Array<{
          atespace: string;
          name: string;
          uid: string;
          version: string;
        }> = [];
        const deletedTemplates: Array<{ atespace: string; name: string }> = [];
        const store = createMockSubstrateStore(f.config.runtime, {
          deletedActors,
          deletedTemplates,
        });
        const storedEnv = new Map<string, StoredEnvironment>();
        const secrets = {
          configured: true,
          read: async (key: string) => storedEnv.get(key),
          create: async (key: string, value: StoredEnvironment) => void storedEnv.set(key, value),
        };
        await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
        await sql`UPDATE kabiro.project_membership SET manage_project=true WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        const secondUser = await addDeveloper(sql, f.projectID, f.userID, "Second Dev");

        await createEnvironmentController(f.database, secrets, secret).save(
          f.projectID,
          f.userID,
          "development",
          {
            commandID: uid(),
            version: 0,
            variables: [
              { name: "APP_MODE", value: "dynamic-v2", runtime: true, verification: false },
            ],
          },
        );

        const runtime = makeRuntime(f, config, store.call);
        const [first, second] = await Promise.all([
          runtime.start(f.projectID, f.userID),
          runtime.start(f.projectID, secondUser),
        ]);
        if (!first || !second) throw new Error("Both workspaces must be admitted");
        track(second.id);
        expect(first.id).not.toBe(second.id);

        // Both workspaces share proj-<projectId> and the exact same tpl-<hash> template:
        expect(store.creates.get("Atespace")).toBe(1);
        expect(store.creates.get("AtespaceAccessPolicy")).toBe(1);
        expect(store.creates.get("ActorTemplate")).toBe(1);
        expect(store.creates.get("Actor")).toBe(2);

        const projectAtespace = `proj-${f.projectID.replaceAll("-", "")}`;
        const bucket = store.bucket(projectAtespace);
        const tplEntries = [...bucket.entries()].filter(([k]) => k.startsWith("ActorTemplate:"));
        expect(tplEntries).toHaveLength(1);
        const template = tplEntries[0]?.[1] as {
          metadata: { atespace: string; name: string };
          containers: { name: string; env: { name: string; value: string }[] }[];
        };
        expect(template.metadata.atespace).toBe(projectAtespace);
        expect(template.metadata.name).toMatch(/^tpl-[a-f0-9]{16}$/);

        const serializedTemplate = JSON.stringify(template);
        for (const attemptID of [first.id, second.id]) {
          const tokens = runtimeConnectorTokens(secret, attemptID, 1);
          for (const forbidden of [
            tokens.parent,
            tokens.child,
            runtimeModelToken(secret, attemptID, 1),
            runtimeBuildBrowserToken(secret, attemptID, 1),
            attemptID,
          ])
            expect(serializedTemplate).not.toContain(forbidden);
        }

        const [firstRow] = await sql<{ actorUID: string }[]>`
          SELECT actor_uid AS "actorUID" FROM kabiro.runtime_attempt WHERE id=${first.id}`;
        const actorUID = firstRow?.actorUID ?? "";
        expect(actorUID).toMatch(/^[0-9a-f-]{36}$/);

        const bootstrapEndpoint = createRuntimeBootstrapEndpoint(f.database, secret);
        const bootOk = await bootstrapEndpoint(bootReq(f.projectID, actorUID));
        expect(bootOk.status).toBe(200);
        const bootBody = await bootOk.json();
        const firstTokens = runtimeConnectorTokens(secret, first.id, 1);
        expect(Object.keys(bootBody).toSorted()).toEqual([
          "assignment",
          "attemptId",
          "generation",
          "parentToken",
          "projectTemplate",
          "source",
        ]);
        expect(bootBody).toMatchObject({
          attemptId: first.id,
          generation: 1,
          parentToken: firstTokens.parent,
          projectTemplate: {
            path: nativeProjectTemplate.path,
            sha256: nativeProjectTemplate.sha256,
          },
          source: { projectId: f.projectID, revision, branch: "main" },
          assignment: {
            version: 1,
            runtimeAttemptId: first.id,
            generation: 1,
            workspaceFolder: "/var/lib/kabiro/source/project",
            connectorStateDir: "/var/lib/kabiro/control",
            repositoryIdentity: f.projectID,
            revision,
            environmentVersion: 1,
          },
        });
        for (const [overrides, status] of [
          [{ authorization: "Bearer wrong-token" }, 401],
          [{ "X-Kabiro-Project-ID": uid() }, 401],
          [{ "X-Kabiro-Runtime-Actor-UID": uid() }, 404],
        ] as const)
          expect((await bootstrapEndpoint(bootReq(f.projectID, actorUID, overrides))).status).toBe(
            status,
          );

        const byActorEndpoint = createRuntimeEnvironmentByActorEndpoint(
          f.database,
          secrets,
          secret,
          f.hub,
        );
        const workEntryToken = runtimeProjectEntryTokenV2(secret, f.projectID, "work");
        const dbEntryToken = runtimeProjectEntryTokenV2(secret, f.projectID, "database");
        const byActorReq = (
          container: string,
          token: string,
          overrides: Record<string, string> = {},
        ) =>
          new Request("https://kabiro.test/internal/runtime-environment/by-actor", {
            headers: {
              authorization: `Bearer ${token}`,
              "X-Kabiro-Project-ID": f.projectID,
              "X-Kabiro-Runtime-Actor-UID": actorUID,
              "X-Kabiro-Runtime-Container": container,
              ...overrides,
            },
          });

        const pendingWorkRes = byActorEndpoint(byActorReq("work", workEntryToken));
        const parentSocket = makeSocket({
          kind: "connector",
          role: "parent",
          attemptID: first.id,
          generation: 1,
          actorUID,
        });
        setTimeout(() => {
          f.hub.open(parentSocket);
          f.hub.message(
            parentSocket,
            JSON.stringify({
              type: "hello",
              role: "parent",
              channels: [{ name: "source", kind: "source" }],
              sourceEpoch: 1,
            }),
          );
        }, 50);

        const workRes = await pendingWorkRes;
        expect(workRes.status).toBe(200);
        const workBody = await workRes.json();
        expect(Object.keys(workBody).toSorted()).toEqual([
          "assignment",
          "childToken",
          "environment",
        ]);
        expect(workBody.childToken).toBe(firstTokens.child);
        expect(workBody.environment).toEqual({
          version: 1,
          bundle: {
            variables: [
              { name: "APP_MODE", value: "dynamic-v2", runtime: true, verification: false },
            ],
          },
        });
        expect(workBody.assignment).toMatchObject({
          version: 1,
          runtimeAttemptId: first.id,
          generation: 1,
          workspaceFolder: "/workspaces/monorepo/project",
          connectorStateDir: "/tmp/kabiro-connector",
          repositoryIdentity: f.projectID,
          environmentVersion: 1,
        });
        const agentProc = workBody.assignment.processes.find(
          (p: { name: string }) => p.name === "agent",
        );
        expect(agentProc?.env?.["KABIRO_OPENCODE_TOKEN"]).toBe(
          runtimeModelToken(secret, first.id, 1),
        );
        expect(agentProc?.env?.["KABIRO_BUILD_BROWSER_TOKEN"]).toBe(
          runtimeBuildBrowserToken(secret, first.id, 1),
        );
        expect(
          workBody.assignment.processes.find((p: { name: string }) => p.name === "app")?.env?.[
            "KABIRO_APP_ORIGINS"
          ],
        ).toContain("4300");

        const dbRes = await byActorEndpoint(byActorReq("database", dbEntryToken));
        expect(dbRes.status).toBe(200);
        const dbBody = await dbRes.json();
        expect(Object.keys(dbBody).toSorted()).toEqual(["assignment", "environment"]);
        expect(dbBody).not.toHaveProperty("childToken");
        expect(dbBody.assignment).toEqual({
          version: 1,
          runtimeAttemptId: first.id,
          generation: 1,
          controlUrl: f.config.connectorURL,
          environmentVersion: 1,
        });

        for (const [container, token, overrides, status] of [
          ["work", dbEntryToken, {}, 401],
          ["work", workEntryToken, { "X-Kabiro-Project-ID": uid() }, 401],
          ["unknown", runtimeProjectEntryTokenV2(secret, f.projectID, "unknown"), {}, 403],
          ["work", workEntryToken, { "X-Kabiro-Runtime-Actor-UID": uid() }, 404],
        ] as const)
          expect((await byActorEndpoint(byActorReq(container, token, overrides))).status).toBe(
            status,
          );

        expect((await runtime.stop(first.id))?.state).toBe("stopped");
        expect(deletedActors).toHaveLength(1);
        expect(deletedActors[0]?.name).toBe(`runtime-${first.id.replaceAll("-", "")}`);
        expect(deletedTemplates).toHaveLength(0);
        expect(bucket.has("Atespace")).toBe(true);
        expect(bucket.has(`ActorTemplate:${template.metadata.name}`)).toBe(true);
        expect(bucket.has(`Actor:runtime-${second.id.replaceAll("-", "")}`)).toBe(true);
        expect((await bootstrapEndpoint(bootReq(f.projectID, actorUID))).status).toBe(404);
        expect((await byActorEndpoint(byActorReq("work", workEntryToken))).status).toBe(404);
        expect((await runtime.get(second.id))?.native?.state).toBe("ACTOR_STATE_RUNNING");
      },
    ),
  60_000,
);

test.each([
  "staging-never-tags",
  "personal-never-tags",
  "workspace-fork-from-base-tag",
  "env-version-rotates-tag",
  "pending-tag-ignored",
  "fallback-NotFound",
  "fallback-FailedPrecondition",
  "fallback-InvalidArgument",
] as const)(
  "Development-only env-versioned Project base tagging & Actor.SourceTag fallback (%s)",
  (scenario) =>
    withRepoWorkspace(
      {
        prefix: "substrate-base-tag-",
        kind: "ticket",
        clearCache: true,
        resources: { cpuMilli: 1000, memoryMiB: 1024 },
        files: {
          README: "base tag source\n",
          [nativeProjectTemplate.path]: nativeProjectTemplate.content,
          ".kabiro/system.json": webSystemJson(),
        },
      },
      async ({ f, sql, config, track }) => {
        const tagSnapshotState =
          scenario === "pending-tag-ignored"
            ? "SNAPSHOT_STORAGE_STATE_PENDING"
            : "SNAPSHOT_STORAGE_STATE_COMPLETED";
        const store = createMockSubstrateStore(f.config.runtime, {
          tagSnapshotState: () => tagSnapshotState,
        });
        const runtime = makeRuntime(f, config, store.call);
        markHubReady(f);

        if (scenario === "staging-never-tags" || scenario === "personal-never-tags") {
          const started =
            scenario === "staging-never-tags"
              ? await runtime.ensureStaging(f.projectID, f.userID)
              : await runtime.start(f.projectID, f.userID);
          if (!started) throw new Error("Attempt missing");
          track(started.id);
          await runtime.status(started.id, "ready");
          expect((await runtime.pause(started.id))?.state).toBe("paused");
          expect(store.creates.get("Tag") ?? 0).toBe(0);
          return;
        }

        const { turns, turn } = await admitTicketTurn(f);
        if (!(await turns.claimPending(turn.id, 60_000))?.ownerToken)
          throw new Error("Lease missing");
        const ws1 = await runtime.startPersisted(f.changeID, f.userID);
        if (!ws1) throw new Error("Ticket workspace missing");
        track(ws1.id);
        await runtime.status(ws1.id, "ready");
        await sql`UPDATE kabiro.agent_turn SET state='completed' WHERE id=${turn.id}`;
        expect((await runtime.pause(ws1.id))?.state).toBe("paused");

        const projectAtespace = `proj-${f.projectID.replaceAll("-", "")}`;
        const bucket = store.bucket(projectAtespace);
        const tplEntry = [...bucket.entries()].find(([k]) => k.startsWith("ActorTemplate:tpl-"));
        if (!tplEntry) throw new Error("Project template missing");
        const tagNameV0 = baseTagName(tplEntry[0].slice("ActorTemplate:".length), 0);
        if (!tagNameV0) throw new Error("Base tag name missing");
        expect(store.creates.get("Tag")).toBe(1);
        expect(bucket.has(`Tag:${tagNameV0}`)).toBe(true);

        const secondUserID = await addDeveloper(sql, f.projectID, f.userID, "Second dev");
        if (scenario === "env-version-rotates-tag") {
          await sql`UPDATE kabiro.project SET environments = jsonb_set(environments, '{development}', '{"version":1,"secretKey":"dev-k1"}'::jsonb, true) WHERE id=${f.projectID}`;
        } else if (scenario === "fallback-NotFound") {
          bucket.delete(`Tag:${tagNameV0}`);
        } else if (
          scenario === "fallback-FailedPrecondition" ||
          scenario === "fallback-InvalidArgument"
        ) {
          const rawTag = bucket.get(`Tag:${tagNameV0}`) as Record<string, unknown>;
          rawTag["status"] = {
            ...(rawTag["status"] as object),
            ...(scenario === "fallback-FailedPrecondition"
              ? { snapshot: { durableSnapshot: { state: "SNAPSHOT_STORAGE_STATE_PENDING" } } }
              : { actorTemplateUid: uid() }),
          };
        }

        const ws2 = await runtime.start(f.projectID, secondUserID);
        if (!ws2) throw new Error("Workspace 2 missing");
        track(ws2.id);
        const actor = nativeActor.parse(bucket.get(`Actor:runtime-${ws2.id.replaceAll("-", "")}`));
        if (scenario === "workspace-fork-from-base-tag") {
          expect(actor.sourceTag).toEqual({ atespace: projectAtespace, name: tagNameV0 });
        } else {
          expect(actor.sourceTag).toBeUndefined();
          expect((await runtime.get(ws2.id))?.native?.state).toBe("ACTOR_STATE_RUNNING");
          const [row] = await sql<{ rejected: boolean; intentTag: unknown; bindingTag: unknown }[]>`
            SELECT COALESCE((meta->>'createRejected')::boolean, false) AS rejected,
              provision_intent->'sourceTag' AS "intentTag",
              meta->'bindingIntent'->'sourceTag' AS "bindingTag"
            FROM kabiro.runtime_attempt WHERE id=${ws2.id}`;
          expect(row).toEqual({ rejected: false, intentTag: null, bindingTag: null });
        }
      },
    ),
  60_000,
);

test.each<
  [
    string,
    "personal" | "staging" | "ticket",
    "asynchronous" | undefined,
    string,
    string,
    boolean | undefined,
    number,
  ]
>([
  [
    "personal-async-pending",
    "personal",
    undefined,
    "DURABILITY_MODE_ASYNCHRONOUS",
    "SNAPSHOT_STORAGE_STATE_PENDING",
    undefined,
    0,
  ],
  [
    "staging-async-pending",
    "staging",
    undefined,
    "DURABILITY_MODE_ASYNCHRONOUS",
    "SNAPSHOT_STORAGE_STATE_PENDING",
    true,
    0,
  ],
  [
    "ticket-base-tag-sync",
    "ticket",
    undefined,
    "DURABILITY_MODE_SYNCHRONOUS",
    "SNAPSHOT_STORAGE_STATE_COMPLETED",
    undefined,
    1,
  ],
  [
    "ticket-preempt-async-pending",
    "ticket",
    "asynchronous",
    "DURABILITY_MODE_ASYNCHRONOUS",
    "SNAPSHOT_STORAGE_STATE_PENDING",
    undefined,
    0,
  ],
])(
  "SuspendActor durability mode, zero redundant post-suspend GetActor, shallow source & secondary autoStart (%s)",
  (
    _scenario,
    kind,
    explicitDurability,
    expectedMode,
    returnedState,
    expectedShallow,
    expectedTags,
  ) =>
    withRepoWorkspace(
      {
        prefix: "substrate-async-suspend-",
        kind: kind === "ticket" ? "ticket" : "personal",
        clearCache: true,
        resources: { cpuMilli: 1000, memoryMiB: 1024 },
        files: {
          README: "async suspend source\n",
          [nativeProjectTemplate.path]: nativeProjectTemplate.content,
          ".kabiro/system.json": webSystemJson([
            {
              id: "web",
              label: "Web",
              command: ["node", "server.mjs"],
              port: 4300,
              healthPath: "/",
              autoStart: false,
            },
            {
              id: "docs",
              label: "Docs",
              command: ["node", "docs.mjs"],
              port: 4301,
              healthPath: "/",
              autoStart: false,
            },
          ]),
        },
      },
      async ({ f, sql, config, track }) => {
        const store = createMockSubstrateStore(f.config.runtime);
        const rpcLog: Array<{ method: string; request: unknown }> = [];
        const wrappedCall: SubstrateCall = async (method, request) => {
          rpcLog.push({ method, request });
          const result = await store.call(method, request);
          if (method === "SuspendActor" && returnedState === "SNAPSHOT_STORAGE_STATE_PENDING") {
            const reply = result as {
              actor: {
                metadata: { atespace: string; name: string };
                status: { snapshots?: Array<{ durableSnapshot: { state: string } }> };
              };
            };
            const stored = store
              .bucket(reply.actor.metadata.atespace)
              .get(`Actor:${reply.actor.metadata.name}`) as
              | { status?: { snapshots?: Array<{ durableSnapshot: { state: string } }> } }
              | undefined;
            for (const snaps of [reply.actor.status.snapshots, stored?.status?.snapshots])
              for (const snap of snaps ?? [])
                snap.durableSnapshot.state = "SNAPSHOT_STORAGE_STATE_PENDING";
          }
          return result;
        };
        const runtime = makeRuntime(f, config, wrappedCall);
        markHubReady(f, ["app", "app-docs"]);

        let started: RuntimeAttemptView | null;
        if (kind === "staging") {
          started = await runtime.ensureStaging(f.projectID, f.userID);
        } else if (kind === "ticket") {
          const { turns, turn } = await admitTicketTurn(f);
          if (!(await turns.claimPending(turn.id, 60_000))?.ownerToken)
            throw new Error("Lease missing");
          started = await runtime.startPersisted(f.changeID, f.userID);
          await sql`UPDATE kabiro.agent_turn SET state='completed' WHERE id=${turn.id}`;
        } else {
          started = await runtime.start(f.projectID, f.userID);
        }
        if (!started) throw new Error("Attempt missing");
        const attemptID = started.id;
        track(attemptID);
        await runtime.status(attemptID, "ready");

        const [actorRow] = await sql<{ actorUID: string }[]>`
          SELECT actor_uid AS "actorUID" FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
        const bootRes = await createRuntimeBootstrapEndpoint(
          f.database,
          secret,
        )(bootReq(f.projectID, actorRow?.actorUID ?? ""));
        expect(bootRes.status).toBe(200);
        const bootBody = (await bootRes.json()) as {
          source: { shallow?: boolean };
          assignment: { processes: Array<{ name: string; autoStart?: boolean }> };
        };
        expect(bootBody.source.shallow).toBe(expectedShallow);
        expect(
          bootBody.assignment.processes.find((p) => p.name === "app")?.autoStart,
        ).toBeUndefined();
        expect(bootBody.assignment.processes.find((p) => p.name === "app-docs")?.autoStart).toBe(
          false,
        );

        rpcLog.length = 0;
        const paused = await runtime.pause(
          attemptID,
          explicitDurability ? { durability: explicitDurability } : undefined,
        );
        expect(paused?.state).toBe("paused");
        expect(rpcLog.find((entry) => entry.method === "SuspendActor")?.request).toMatchObject({
          options: { mode: expectedMode },
        });
        const suspendIdx = rpcLog.findIndex((entry) => entry.method === "SuspendActor");
        expect(
          rpcLog.slice(suspendIdx + 1).filter((entry) => entry.method === "GetActor"),
        ).toHaveLength(1);
        expect(store.creates.get("Tag") ?? 0).toBe(expectedTags);

        if (kind !== "staging") {
          const resumed = await runtime.resumeForApp(attemptID, f.userID);
          expect(resumed?.native?.state).toBe("ACTOR_STATE_RUNNING");
        }
      },
    ),
  60_000,
);
