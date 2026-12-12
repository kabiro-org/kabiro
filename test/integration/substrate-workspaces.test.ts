import { expect, test } from "bun:test";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ServerWebSocket } from "bun";
import { runtimeIdentity } from "#domain/runtime";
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
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { removeRuntimeRepository } from "../../apps/kabiro/src/coding/runtime/git-http";
import type { RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import { substrateTemplateSHA256 } from "../../apps/kabiro/src/coding/runtime/substrate";
import {
  retireCrashedBootstrapAttempt,
  substrateWorkspaceGrantIn,
  substrateWorkspaceSourceIn,
} from "../../apps/kabiro/src/coding/runtime/substrate-grant";
import {
  renderSubstrateTemplate,
  substrateBootstrapCA,
} from "../../apps/kabiro/src/coding/runtime/substrate-template";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import type { RuntimeAttemptView } from "../../apps/kabiro/src/coding/runtime/types";
import { createPersonalCoding } from "../../apps/kabiro/src/coding/workspace/personal-coding";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/coding/workspace/source-controller";
import { computeAllocationIn } from "../../apps/kabiro/src/platform/usage/api";
import { createUsagePolicy } from "../../apps/kabiro/src/platform/usage/policy";
import { envForgejoClient } from "../fixtures/forge";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
  nativeProjectTemplate,
} from "../fixtures/native-project";
import { nativeRuntimeFixture } from "../fixtures/native-runtime";
import { substrateFixture } from "../fixtures/substrate";

type SubFixture = Awaited<ReturnType<typeof substrateFixture>>;

const uid = () => crypto.randomUUID();
const starterSourceFile = (p: string) => !p.split(/[\\/]/).includes("node_modules");
const testCA = "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n";
const defaultImage = `registry.test/native@sha256:${"a".repeat(64)}`;

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars))
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
}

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

function createNativeStore(
  f: SubFixture,
  opts: {
    shouldLose?: (method: string, kind: string) => string | undefined;
    crashAtespace?: string;
    deletedActors?: Array<{ atespace: string; name: string; uid: string; version: string }>;
  } = {},
) {
  const spaces = new Map<string, Map<string, Record<string, unknown>>>();
  const creates = new Map<string, number>();
  const bucket = (space: string) => {
    let map = spaces.get(space);
    if (!map) {
      map = new Map();
      spaces.set(space, map);
    }
    return map;
  };
  const call: SubstrateCall = async (method, input) => {
    const req = (input ?? {}) as Record<string, Record<string, unknown>>;
    const space = String(
      req["atespace"]?.["name"] ??
        (req["atespace"]?.["metadata"] as { name?: string } | undefined)?.name ??
        req["actorTemplate"]?.["atespace"] ??
        (req["actorTemplate"]?.["metadata"] as { atespace?: string } | undefined)?.atespace ??
        req["actor"]?.["atespace"] ??
        (req["actor"]?.["metadata"] as { atespace?: string } | undefined)?.atespace ??
        "default",
    );
    const objects = bucket(space);
    const kind = method.replace(/^(Get|Create|Delete)/, "");
    if (method.startsWith("Get")) {
      const obj = objects.get(kind);
      if (!obj) throw new SubstrateRPCError("NotFound", "absent");
      return structuredClone(obj);
    }
    if (method.startsWith("Create")) {
      creates.set(kind, (creates.get(kind) ?? 0) + 1);
      const spec =
        req[
          kind === "AtespaceAccessPolicy"
            ? "accessPolicy"
            : kind === "ActorEgressPolicy"
              ? "egressPolicy"
              : `${kind[0]?.toLowerCase()}${kind.slice(1)}`
        ];
      if (!spec) throw new Error(`Missing ${kind}`);
      const value = {
        ...spec,
        metadata: {
          ...(spec["metadata"] as object),
          uid: uid(),
          version: "1",
          createTime: new Date().toISOString(),
        },
        ...(kind === "Actor" ? { status: { state: "ACTOR_STATE_SUSPENDED" } } : {}),
      };
      objects.set(kind, value);
      const lostMsg = opts.shouldLose?.(method, kind);
      if (lostMsg) throw new SubstrateRPCError("Unavailable", lostMsg);
      return structuredClone(value);
    }
    if (method === "ResumeActor") {
      const actor = nativeActor.parse(objects.get("Actor"));
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      if (opts.crashAtespace && space === opts.crashAtespace) {
        actor.status = {
          state: "ACTOR_STATE_CRASHED",
          crash: { message: 'wakeup probe for "kabiro-control" never returned 200 within 5m0s' },
        };
        objects.set("Actor", actor);
        throw new SubstrateRPCError(
          "Internal",
          'wakeup probe for "kabiro-control" never returned 200',
        );
      }
      actor.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      objects.set("Actor", actor);
      return { actor: structuredClone(actor) };
    }
    if (method === "DeleteActor") {
      const current = nativeActor.parse(objects.get("Actor"));
      const o = req["options"] as { uid?: string; version?: string } | undefined;
      if (o?.uid !== current.metadata.uid || o?.version !== current.metadata.version)
        throw new Error("Strict DeleteActor preconditions failed");
      opts.deletedActors?.push({
        atespace: space,
        name: current.metadata.name,
        uid: o.uid,
        version: o.version,
      });
      objects.delete("Actor");
      return {};
    }
    throw new Error(`Unexpected ${method}`);
  };
  return { bucket, creates, call };
}

async function admitTicketTurn(f: SubFixture) {
  const [approval] = await f.database.client<{ revision: string }[]>`
    SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND requirement_approval_id IS NOT NULL`;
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

test("Workspace bootstrap carries installation registry CA without changing Project Environment and refuses private keys", async () => {
  const f = await nativeRuntimeFixture();
  try {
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
      const tpl = f.resources.get(`fa-${started.id.replaceAll("-", "")}`)?.get("ActorTemplate") as {
        containers: { env: { value: string }[] }[];
      };
      const kabiroCA = await Bun.file(f.configuration.kabiroCAFile ?? "").text();
      expect(JSON.parse(tpl.containers[0]?.env[0]?.value ?? "null").kabiroCA).toBe(
        `${kabiroCA.trimEnd()}\n${registryCA}`,
      );
      expect(
        await f.database.client`SELECT environments FROM kabiro.project WHERE id=${f.projectID}`,
      ).toEqual(envBefore);
    });
  } finally {
    await f.dispose();
  }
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
    withTempDir("substrate-provision-", async (dir) => {
      const f = await substrateFixture();
      const sql = f.database.client;
      const ca = join(dir, "ca.pem");
      await writeFile(ca, testCA);
      await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
      const config = installConfig(f, ca);
      const repo = join(dir, "repository");
      await initGitRepo(repo, {
        README: "source\n",
        [nativeProjectTemplate.path]: nativeProjectTemplate.content,
      });
      await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
      let extraAttemptID: string | undefined;
      let lose = "CreateAtespace";
      const store = createNativeStore(f, {
        shouldLose: (m) => {
          if (m !== lose) return undefined;
          lose = "";
          return "lost provisioning reply";
        },
      });
      const controller = () =>
        createRuntimeController(f.database, f.hub, "owned-native-secret", {
          configuration: config,
          call: store.call,
          provisionerCall: store.call,
          forge: envForgejoClient(),
        });
      try {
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

        const collaborator = uid();
        await sql`INSERT INTO auth."user"(id,name,email) VALUES(${collaborator},'Collaborator',${`${collaborator}@kabiro.local`})`;
        await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${collaborator},'developer',${f.userID})`;
        await expect(
          controller().start(f.projectID, collaborator, f.workspaceID),
        ).rejects.toThrow();

        const objects = store.bucket(`fa-${f.attemptID.replaceAll("-", "")}`);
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
          nativeActor.parse(objects.get("Actor")).metadata.uid,
        );
        expect(store.creates.get("Actor")).toBe(1);
        expect(await computeAllocationIn(sql, null)).toEqual({
          sandboxes: 1,
          cpuMilli: 1000,
          memoryMiB: 1536,
        });
        expect(
          (
            await sql`SELECT intent#>>'{configuration,workloadImage}' AS image FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`
          )[0]?.["image"],
        ).toBe(originalImage);

        // Compute quota admission blocks oversubscribed second Workspace and admits once ceiling allows it.
        const [other, otherProjectID] = [uid(), uid()];
        await sql`INSERT INTO auth."user"(id,name,email) VALUES(${other},'Dev',${`${other}@kabiro.local`})`;
        await sql`INSERT INTO kabiro.project(id,name,slug,repository_url,default_branch,actor_template_path,created_by) VALUES(${otherProjectID},'Second',${`second-${otherProjectID}`},${`file://${repo}`},'main','.kabiro/actor-template.json',${other})`;
        await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${otherProjectID},${other},'developer',${other})`;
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
        extraAttemptID = (await controller().start(otherProjectID, other))?.id;
        expect(extraAttemptID).toBeDefined();
        expect(await computeAllocationIn(sql, null)).toEqual({
          sandboxes: 2,
          cpuMilli: 3000,
          memoryMiB: 5632,
        });
      } finally {
        await removeRuntimeRepository(f.attemptID);
        if (extraAttemptID) await removeRuntimeRepository(extraAttemptID);
        await f.dispose();
      }
    }),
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
      const f = await substrateFixture(revision, "ticket");
      const sql = f.database.client;
      const ca = join(dir, "ca.pem");
      await writeFile(ca, testCA);
      let loseActor = true;
      const store = createNativeStore(f, {
        shouldLose: (_m, kind) => {
          if (kind !== "Actor" || !loseActor) return undefined;
          loseActor = false;
          return "lost Actor create reply";
        },
      });
      const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
        configuration: installConfig(f, ca, "owned-test"),
        forge: envForgejoClient(),
        call: store.call,
        provisionerCall: store.call,
      });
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
          sql.begin((tx) => substrateWorkspaceSourceIn(f.database, tx, f.attemptID));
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
        expect(await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID)).toBe(
          true,
        );
        expect((await runtime.startPersisted(f.changeID, f.userID))?.id).toBe(f.attemptID);
        await createDeliveryCoordination(f.database).release(f.changeID);
        const developer = uid();
        await sql`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${developer},'Dev',${`${developer}@kabiro.local`},true)`;
        await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${developer},'developer',${f.userID})`;
        expect(
          await sql.begin((tx) =>
            substrateWorkspaceGrantIn(f.database, tx, f.workspaceID, developer, true),
          ),
        ).toMatchObject({ projectID: f.projectID, changeID: f.changeID });
      } finally {
        await removeRuntimeRepository(f.attemptID);
        await f.dispose();
      }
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
  (scenario, expectedFailure) =>
    withTempDir("kabiro-repo-cfg-", async (dir) => {
      const repo = join(dir, "repository");
      const contract = {
        version: 1 as const,
        primaryApp: "py",
        apps: [
          { id: "py", label: "Py", command: ["python", "app.py"], port: 9000, healthPath: "/" },
        ],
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
      const head = await initGitRepo(repo, files);
      const f = await substrateFixture(scenario === "unavailable revision" ? "e".repeat(40) : head);
      const ca = join(dir, "ca.pem");
      await writeFile(ca, testCA);
      await f.database
        .client`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
      const call: SubstrateCall = async (m) => {
        if (m.startsWith("Get")) throw new SubstrateRPCError("NotFound", "absent");
        throw new Error("owned-provisioning-boundary");
      };
      const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
        configuration: installConfig(f, ca),
        call,
        provisionerCall: call,
        forge: envForgejoClient(),
      });
      try {
        await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
          expectedFailure ?? "owned-provisioning-boundary",
        );
        const [provision] = await f.database.client<
          { intent: { systemContract: unknown } }[]
        >`SELECT intent FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
        if (expectedFailure) expect(provision).toBeUndefined();
        else
          expect(provision?.intent.systemContract).toEqual(
            scenario === "missing repository contract" ? null : contract,
          );
      } finally {
        await f.dispose();
      }
    }),
  60_000,
);

test(
  "first Source ensure creates personal Workspace without creating native compute and enforces disabled account",
  () =>
    withTempDir("kabiro-first-source-", async (dir) => {
      const f = await substrateFixture();
      const sql = f.database.client;
      const repo = join(dir, "repository");
      const revision = await initGitRepo(repo, { README: "Fresh Source\n" });
      await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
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
        await f.dispose();
      }
    }),
  60_000,
);

test.each(["fresh", "confirmed", "reused", "running", "wake-race", "stop-race"] as const)(
  "paused Stop settles only an exact never-submitted bootstrap: %s",
  async (condition) => {
    const f = await substrateFixture("a".repeat(40), "ticket");
    const sql = f.database.client;
    f.hub.connected = () => false;
    try {
      const { turn } = await admitTicketTurn(f);
      const sid = `ses_owned_${uid().replaceAll("-", "")}`;
      const actorUID = uid();
      await sql.begin(async (tx) => {
        await tx`INSERT INTO kabiro.substrate_provision(owner_id,kind,intent) VALUES(${f.workspaceID},'workspace','{}')`;
        await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_uid,meta) VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${f.userID},${f.atespace},${actorUID},jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${f.attemptID.replaceAll("-", "")}`}::text,'bindingIntent','{}'::jsonb,'createAttemptedAt',now()::text))`;
        await tx`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${f.attemptID}`;
        await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sid},session_state='starting',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},meta=meta || jsonb_build_object('sessionCreatedAt',now()::text,'sessionNativeSessionConfirmedAt',CASE WHEN ${condition === "confirmed"} THEN now()::text ELSE NULL::text END) WHERE id=${f.changeID}`;
        await tx`UPDATE kabiro.agent_turn SET coding_session_id=${sid},coding_prompt_id=${`msg_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText','Bootstrap','codingBootstrap',${condition !== "reused"}::boolean,'codingSessionTitle','Bootstrap','codingIntentCreatedAt',now()::text) WHERE id=${turn.id}`;
      });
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
    } finally {
      await f.dispose();
    }
  },
  60_000,
);

test("Build push and Delivery integration enforce admitted TLS egress destination before Parent frame", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const repository = "http://forgejo.cluster.svc:3000/team/project.git";
  const frames: unknown[] = [];
  f.hub.parentOperation = async (_id, op, beforeSend) => {
    await beforeSend?.(() => {
      frames.push(op);
    });
    return { remoteSHA: "d".repeat(40) };
  };
  try {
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
          await tx`INSERT INTO kabiro.substrate_provision(owner_id,kind,intent) VALUES(${f.workspaceID},'workspace','{}')`;
          await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_uid,meta) VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${f.userID},${f.atespace},${uid()},jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${f.attemptID.replaceAll("-", "")}`}::text,'bindingIntent',${JSON.stringify({ connectorURL: "wss://kabiro.example/internal/runtime-connect", egressHosts: ["git.example"] })}::jsonb,'createAttemptedAt',now()::text))`;
          await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
          await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sid},session_state='waiting',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},meta=meta || jsonb_build_object('sessionCreatedAt',now()::text,'sessionNativeSessionConfirmedAt',now()::text) WHERE id=${f.changeID}`;
          await tx`UPDATE kabiro.agent_turn SET state='dispatching' WHERE id=${turn.id}`;
          await tx`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL,coding_session_id=${sid},coding_prompt_id=${`msg_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText','Build','codingBootstrap',true,'codingSessionTitle','Build','codingIntentCreatedAt',now()::text) WHERE id=${turn.id}`;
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
        expect(await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID)).toBe(
          true,
        );
        f.hub.parentOperation = async (_id, op, beforeSend) => {
          await beforeSend?.(() => {
            frames.push(op);
          });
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
  } finally {
    await f.dispose();
  }
}, 60_000);

test(
  "crashed wakeup-probe bootstrap self-heals to generation 2 on retry and bridges Hub connectivity to personal-coding SSE",
  () =>
    withTempDir("substrate-crashed-bootstrap-", async (dir) => {
      const repo = join(dir, "repository");
      const revision = await initGitRepo(repo, {
        README: "source\n",
        [nativeProjectTemplate.path]: nativeProjectTemplate.content,
      });
      const f = await substrateFixture(revision);
      const sql = f.database.client;
      const ca = join(dir, "ca.pem");
      await writeFile(ca, testCA);
      const gen1AttemptID = runtimeIdentity(f.workspaceID, 1).attemptID;
      const gen2AttemptID = runtimeIdentity(f.workspaceID, 2).attemptID;
      const gen1Atespace = `fa-${gen1AttemptID.replaceAll("-", "")}`;
      const deletedActors: Array<{ atespace: string; name: string; uid: string; version: string }> =
        [];
      const store = createNativeStore(f, { crashAtespace: gen1Atespace, deletedActors });
      const listener = f.database.coordination();
      let listenMeta: { unlisten(): Promise<void> } | undefined;
      let unsub: (() => void) | undefined;
      try {
        await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
        const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
          configuration: installConfig(f, ca),
          call: store.call,
          provisionerCall: store.call,
          forge: envForgejoClient(),
        });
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
            atespace: gen1Atespace,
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
          writes.push(
            sql`SELECT kabiro.notify_read_invalidation(w.project_id,'personal-coding',w.id,w.owner_user_id::text) FROM kabiro.runtime_attempt a JOIN kabiro.development_workspace w ON w.id=a.workspace_id WHERE a.id=${id}::uuid AND w.kind='personal' AND w.owner_user_id IS NOT NULL`,
          );
        });
        const parentSocket = {
          data: { kind: "connector", role: "parent", attemptID: gen2AttemptID, generation: 2 },
          send(raw: string | Buffer | Uint8Array) {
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
          close() {},
          getBufferedAmount: () => 0,
        } as unknown as ServerWebSocket<RuntimeSocketData>;
        const childSocket = {
          data: { kind: "connector", role: "child", attemptID: gen2AttemptID, generation: 2 },
          send: () => 1,
          close() {},
          getBufferedAmount: () => 0,
        } as unknown as ServerWebSocket<RuntimeSocketData>;
        f.hub.open(parentSocket);
        f.hub.open(childSocket);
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
        f.hub.revoke(gen2AttemptID);
        await listenMeta?.unlisten();
        await listener.end({ timeout: 1 });
        await removeRuntimeRepository(gen1AttemptID);
        await removeRuntimeRepository(gen2AttemptID);
        await f.dispose();
      }
    }),
  60_000,
);
