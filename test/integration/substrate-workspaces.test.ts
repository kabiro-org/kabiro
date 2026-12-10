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
import { createChangeWriterController } from "../../apps/kabiro/src/coding/writer/writer-controller";
import { claimAgentWriterIn } from "../../apps/kabiro/src/platform/access/change-writer";
import { computeAllocationIn } from "../../apps/kabiro/src/platform/usage/api";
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
const starterSourceFile = (path: string) => !path.split(/[\\/]/).includes("node_modules");
const testCA = "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n";
const defaultImage = `registry.test/native@sha256:${"a".repeat(64)}`;

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>) {
  const prev = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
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

async function writeCA(dir: string, content = testCA) {
  const ca = join(dir, "ca.pem");
  await writeFile(ca, content);
  return ca;
}

async function initGitRepo(repo: string, files: Record<string, string>, message = "initial") {
  await Bun.$`git init -b main ${repo}`.quiet();
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(repo, rel)), { recursive: true });
    await writeFile(join(repo, rel), content);
  }
  await Bun.$`git -C ${repo} add .`.quiet();
  await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m ${message}`.quiet();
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
    onCreate?: (kind: string) => Promise<void>;
    shouldLose?: (method: string, kind: string) => string | undefined;
  } = {},
) {
  const objects = new Map<string, Record<string, unknown>>();
  const creates = new Map<string, number>();
  let nativeCalls = 0;
  const call: SubstrateCall = async (method, input) => {
    nativeCalls++;
    const req = input as Record<string, Record<string, unknown>>;
    const kind = method.replace(/^(Get|Create)/, "");
    if (method.startsWith("Get")) {
      const obj = objects.get(kind);
      if (!obj) throw new SubstrateRPCError("NotFound", "absent");
      return structuredClone(obj);
    }
    if (method.startsWith("Create")) {
      creates.set(kind, (creates.get(kind) ?? 0) + 1);
      await opts.onCreate?.(kind);
      const spec =
        req[
          kind === "AtespaceAccessPolicy"
            ? "accessPolicy"
            : kind === "ActorEgressPolicy"
              ? "egressPolicy"
              : `${kind[0]?.toLowerCase()}${kind.slice(1)}`
        ];
      if (!spec) throw new Error(`Missing ${kind}`);
      const [clock] = await f.database.client<{ at: string }[]>`
        SELECT clock_timestamp()::text AS at`;
      if (!clock) throw new Error("Owned native creation clock is unavailable");
      const value = {
        ...spec,
        metadata: {
          ...(spec["metadata"] as object),
          uid: uid(),
          version: "1",
          createTime: new Date(clock.at).toISOString(),
        },
      };
      if (kind === "Actor") Object.assign(value, { status: { state: "ACTOR_STATE_SUSPENDED" } });
      objects.set(kind, value);
      const lostMsg = opts.shouldLose?.(method, kind);
      if (lostMsg) throw new SubstrateRPCError("Unavailable", lostMsg);
      return structuredClone(value);
    }
    if (method === "ResumeActor") {
      const actor = nativeActor.parse(objects.get("Actor"));
      actor.metadata.version = "2";
      actor.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      objects.set("Actor", actor);
      return { actor };
    }
    throw new Error(`Unexpected ${method}`);
  };
  return { objects, creates, call, calls: () => nativeCalls };
}

async function setPendingConfiguration(f: SubFixture) {
  await f.database.client`UPDATE kabiro.project
    SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', ${JSON.stringify({
      id: uid(),
      state: "pending",
      payload: { task: "configuration", commandId: uid() },
      result: null,
      error: null,
      createdBy: f.userID,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedAt: null,
    })}::jsonb)
    WHERE id=${f.projectID}`;
}

async function admitTicketTurn(f: SubFixture, claimWriter: boolean) {
  const [approval] = await f.database.client<{ revision: string }[]>`
    SELECT approved_requirement_revision_id AS revision FROM kabiro.ticket WHERE id=${f.ticketID} AND requirement_approval_id IS NOT NULL`;
  if (!approval) throw new Error("Owned approval fixture missing");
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
    claimWriter ? (sql, rec) => claimAgentWriterIn(sql, f.changeID, rec.id, f.userID) : undefined,
  );
  return { turns, turn, revision: approval.revision };
}

function emptyWriterController(f: SubFixture) {
  return createChangeWriterController({
    database: f.database,
    agentUsername: "owned-agent",
    protect: async () => {},
    stopAgent: async () => {
      throw new Error("No earlier Agent exists");
    },
    runtime: {
      stop: async () => {
        throw new Error("No earlier runtime exists");
      },
      get: async () => null,
    },
  });
}

async function expectNoLegacyTables(f: SubFixture) {
  expect([
    ...(await f.database.client`SELECT to_regclass('kabiro.workspace_source') AS source,
      to_regclass('kabiro.kabirobox_worker') AS worker`),
  ]).toEqual([{ source: null, worker: null }]);
}

test("native Workspace bootstrap carries installation registry CA without changing Project Environment", async () => {
  const f = await nativeRuntimeFixture();
  try {
    const registryCA =
      "-----BEGIN CERTIFICATE-----\nowned-extra-registry-ca\n-----END CERTIFICATE-----\n";
    const registryCAFile = resolve(f.repository, "../registry-ca.pem");
    await writeFile(registryCAFile, registryCA);
    await withEnv({ KABIRO_REGISTRY_CA_FILE: registryCAFile }, async () => {
      const environment = await f.database
        .client`SELECT * FROM kabiro.project_environment WHERE project_id=${f.projectID}`;
      await writeFile(registryCAFile, `${registryCA}-----BEGIN PRIVATE KEY-----\nowned-invalid`);
      await expect(f.controller().start(f.projectID, f.userID)).rejects.toThrow(
        "public certificates only",
      );
      expect(f.calls.some((call) => call.method.startsWith("Create"))).toBe(false);
      await writeFile(registryCAFile, registryCA);
      const started = await f.controller().start(f.projectID, f.userID);
      if (!started) throw new Error("Owned native Workspace was not admitted");
      const template = f.resources
        .get(`fa-${started.id.replaceAll("-", "")}`)
        ?.get("ActorTemplate") as { containers: { env: { value: string }[] }[] } | undefined;
      if (!template) throw new Error("Owned native template missing");
      const bootstrap = JSON.parse(template.containers[0]?.env[0]?.value ?? "null");
      const kabiroCA = await Bun.file(f.configuration.kabiroCAFile ?? "").text();
      expect(bootstrap.kabiroCA).toBe(`${kabiroCA.trimEnd()}\n${registryCA}`);
      expect(
        await f.database
          .client`SELECT * FROM kabiro.project_environment WHERE project_id=${f.projectID}`,
      ).toEqual(environment);
      const originalTemplate = structuredClone(template);
      const creates = f.calls.filter((call) => call.method.startsWith("Create")).length;
      await writeFile(registryCAFile, `${registryCA}-----BEGIN PRIVATE KEY-----\nowned-invalid`);
      expect((await f.controller().start(f.projectID, f.userID))?.id).toBe(started.id);
      expect(template).toEqual(originalTemplate);
      expect(f.calls.filter((call) => call.method.startsWith("Create"))).toHaveLength(creates);
    });
  } finally {
    await f.dispose();
  }
}, 60_000);

test("native bootstrap trust preserves no-extra template hashes and refuses private keys", () =>
  withTempDir("kabiro-bootstrap-trust-", (dir) =>
    withEnv({ KABIRO_REGISTRY_CA_FILE: undefined }, async () => {
      const kabiroCA =
        "\n-----BEGIN CERTIFICATE-----\nowned-kabiro-ca\n-----END CERTIFICATE-----\n\n";
      const ca = await writeCA(dir, kabiroCA);
      const extra = join(dir, "registry-ca.pem");
      await writeFile(extra, kabiroCA.trim());
      const config = {
        workloadImage: defaultImage,
        workerSelector: { "kabiro.dev/deployment": "owned" },
      };
      const hash = (trust: string) =>
        substrateTemplateSHA256(
          renderSubstrateTemplate(
            "owned",
            config,
            nativeProjectBootstrap({ kabiroCA: trust }),
            nativeProjectDefinition,
          ),
        );
      const originalHash = hash(kabiroCA);
      for (const file of [undefined, "/etc/ssl/certs/ca-certificates.crt", ca, extra]) {
        if (file === undefined) delete process.env["KABIRO_REGISTRY_CA_FILE"];
        else process.env["KABIRO_REGISTRY_CA_FILE"] = file;
        const trust = substrateBootstrapCA(ca);
        expect(trust).toBe(kabiroCA);
        expect(hash(trust)).toBe(originalHash);
      }
      process.env["KABIRO_REGISTRY_CA_FILE"] = extra;
      for (const kind of [
        "PRIVATE KEY",
        "RSA PRIVATE KEY",
        "EC PRIVATE KEY",
        "ENCRYPTED PRIVATE KEY",
        "OPENSSH PRIVATE KEY",
      ]) {
        await writeFile(extra, `${kabiroCA}-----BEGIN ${kind}-----\nowned-invalid`);
        expect(() => substrateBootstrapCA(ca)).toThrow("public certificates only");
      }
      await writeFile(extra, "not a public certificate");
      expect(() => substrateBootstrapCA(ca)).toThrow("public certificates only");
      process.env["KABIRO_REGISTRY_CA_FILE"] = join(dir, "missing.pem");
      expect(() => substrateBootstrapCA(ca)).toThrow();
      delete process.env["KABIRO_REGISTRY_CA_FILE"];
      await writeFile(ca, `${kabiroCA}-----BEGIN PRIVATE KEY-----\nowned-invalid`);
      expect(() => substrateBootstrapCA(ca)).toThrow("public certificates only");
    }),
  ));

test("Starter fixture copies source without local installed dependencies", () =>
  withTempDir("kabiro-starter-copy-", async (dir) => {
    const source = join(dir, "source");
    const target = join(dir, "target");
    await mkdir(join(source, "node_modules", "installed-package"), { recursive: true });
    await mkdir(join(source, "src"));
    await writeFile(join(source, "src", "app.ts"), "export const source = true;\n");
    await writeFile(join(source, "node_modules", "installed-package", "index.js"), "ignored");
    await cp(source, target, { recursive: true, filter: starterSourceFile });
    expect(await Bun.file(join(target, "src", "app.ts")).text()).toBe(
      "export const source = true;\n",
    );
    expect(
      await Bun.file(join(target, "node_modules", "installed-package", "index.js")).exists(),
    ).toBe(false);
  }));

test(
  "native template Start needs no setup confirmation; lost replies keep the same native intent",
  () =>
    withTempDir("substrate-provision-", async (dir) => {
      const f = await substrateFixture();
      const sql = f.database.client;
      const ca = await writeCA(dir);
      await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
      const config = installConfig(f, ca);
      await sql`UPDATE kabiro.project SET repository_url='file:///not-dispatched',default_branch='main' WHERE id=${f.projectID}`;
      const repo = join(dir, "repository");
      const revision = await initGitRepo(repo, {
        README: "owned source\n",
        [nativeProjectTemplate.path]: nativeProjectTemplate.content,
      });
      await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
      await setPendingConfiguration(f);
      let extraAttemptID: string | undefined;
      let lose = "CreateAtespace";
      const store = createNativeStore(f, {
        onCreate: async (kind) => {
          const [intent] = await sql`
          SELECT resources#>>'{atespace,attemptedAt}' AS atespace_attempted_at,
            resources#>>'{policy,attemptedAt}' AS policy_attempted_at,
            resources#>>'{template,attemptedAt}' AS template_attempted_at
          FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
          expect(
            intent?.[
              kind === "Atespace"
                ? "atespace_attempted_at"
                : kind === "AtespaceAccessPolicy"
                  ? "policy_attempted_at"
                  : "template_attempted_at"
            ],
          ).not.toBeNull();
        },
        shouldLose: (method) => {
          if (method !== lose) return undefined;
          lose = "";
          return "lost provisioning reply";
        },
      });
      const { objects, creates, call } = store;
      const expectTemplateImages = (controlImage: string) => {
        const template = objects.get("ActorTemplate") as {
          containers: { name: string; image: string }[];
        };
        expect(template.containers.map(({ name, image }) => ({ name, image }))).toEqual([
          { name: "kabiro-control", image: controlImage },
          ...nativeProjectDefinition.containers.map(({ name, image }) => ({ name, image })),
        ]);
      };
      const controller = (provisioner: SubstrateCall = call) =>
        createRuntimeController(f.database, f.hub, "owned-native-secret", {
          configuration: config,
          call,
          provisionerCall: provisioner,
          forge: envForgejoClient(),
        });
      try {
        const c = controller();
        await expect(c.start(f.projectID, uid())).rejects.toThrow();
        expect(creates.size).toBe(0);
        await expect(c.ensureStaging(f.projectID, f.userID)).rejects.toThrow(
          "Confirm this Project's configuration",
        );
        expect(creates.size).toBe(0);
        await sql`UPDATE kabiro.project
        SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', (setup_readiness->'configuration') || jsonb_build_object('state', 'ready', 'completedAt', now()::text, 'updatedAt', now()::text))
        WHERE id=${f.projectID}`;
        await expect(c.ensureStaging(f.projectID, f.userID)).rejects.toThrow(
          ".kabiro/system.json is required for Staging",
        );
        expect(
          await sql`SELECT id FROM kabiro.project WHERE staging_preview IS NOT NULL`,
        ).toHaveLength(0);
        expect(creates.size).toBe(0);
        await sql`UPDATE kabiro.project
        SET setup_readiness = jsonb_set(setup_readiness, '{configuration}', (setup_readiness->'configuration') || jsonb_build_object('state', 'pending', 'completedAt', NULL, 'updatedAt', now()::text))
        WHERE id=${f.projectID}`;
        for (const method of [
          "CreateAtespace",
          "CreateAtespaceAccessPolicy",
          "CreateActorTemplate",
        ]) {
          lose = method;
          await expect(c.start(f.projectID, f.userID)).rejects.toThrow("lost provisioning reply");
        }
        const started = await controller().start(f.projectID, f.userID);
        expect(started?.native?.state).toBe("ACTOR_STATE_RUNNING");
        expect(started?.state).not.toBe("ready");
        expect(started?.native?.portable).toBe(false);
        for (const k of ["Atespace", "AtespaceAccessPolicy", "ActorTemplate", "Actor"])
          expect(creates.get(k)).toBe(1);
        const collaborator = uid();
        await sql`INSERT INTO auth."user"(id,name,email) VALUES(${collaborator},'Native collaborator',${`${collaborator}@kabiro.local`})`;
        await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${collaborator},'developer',${f.userID})`;
        await sql`INSERT INTO kabiro.workspace_share(workspace_id,user_id,permission,granted_by) VALUES(${f.workspaceID},${collaborator},'observe',${f.userID})`;
        await expect(controller().start(f.projectID, collaborator, f.workspaceID)).rejects.toThrow(
          "observation",
        );
        await sql`UPDATE kabiro.workspace_share SET permission='collaborate',version=version+1 WHERE workspace_id=${f.workspaceID} AND user_id=${collaborator}`;
        expect((await controller().start(f.projectID, collaborator, f.workspaceID))?.id).toBe(
          f.attemptID,
        );
        expect(creates.get("Actor")).toBe(1);
        const [shared] = await sql`
        SELECT workspace.owner_user_id AS owner,attempt.created_by AS creator
        FROM kabiro.development_workspace workspace JOIN kabiro.runtime_attempt attempt ON attempt.workspace_id=workspace.id
        WHERE attempt.id=${f.attemptID}`;
        expect(shared).toEqual({ owner: f.userID, creator: f.userID });
        await sql`UPDATE kabiro.workspace_share SET revoked_at=now(),version=version+1 WHERE workspace_id=${f.workspaceID} AND user_id=${collaborator}`;
        await expect(
          controller().start(f.projectID, collaborator, f.workspaceID),
        ).rejects.toThrow();
        await expectNoLegacyTables(f);
        const [saved] = await sql`
        SELECT intent,resources->'template'->'value' AS template
        FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
        expect(saved?.["intent"].systemContract).toBeNull();
        expect(saved?.["intent"].revision).toBe(revision);
        expect(saved?.["intent"].projectTemplate).toEqual(nativeProjectTemplate);
        const bootstrap = JSON.parse(
          (objects.get("ActorTemplate") as { containers: { env: { value: string }[] }[] })
            .containers[0]?.env[0]?.value ?? "null",
        );
        expect(bootstrap.assignment.channels).toEqual([
          { name: "ide", kind: "ide", target: "", healthPath: "" },
          {
            name: "agent",
            kind: "agent",
            target: "http://127.0.0.1:4096",
            healthPath: "/api/info",
          },
        ]);
        expect(bootstrap.assignment.processes).toMatchObject([{ name: "agent" }]);
        expect(bootstrap.assignment.actorTemplatePath).toBe(".kabiro/actor-template.json");
        expect(bootstrap.projectTemplate).toEqual({
          path: nativeProjectTemplate.path,
          sha256: nativeProjectTemplate.sha256,
        });
        expect(
          (
            await sql`SELECT declared_apps FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`
          )[0]?.["declared_apps"],
        ).toEqual([]);
        expect(JSON.stringify(saved)).not.toContain("parentToken");
        const spec = objects.get("ActorTemplate");
        expect(JSON.stringify(spec)).toContain("native-parent");
        expect(JSON.stringify(spec)).not.toContain("file://");
        let retainedOwnerCalls = 0;
        const expiredProvisioner: SubstrateCall = async () => {
          retainedOwnerCalls++;
          throw new SubstrateRPCError("Unauthenticated", "expired provisioner");
        };
        expect((await controller(expiredProvisioner).start(f.projectID, f.userID))?.id).toBe(
          f.attemptID,
        );
        expect(retainedOwnerCalls).toBe(0);
        const policy = objects.get("AtespaceAccessPolicy");
        if (!policy) throw new Error("Native policy fixture missing");
        objects.set("AtespaceAccessPolicy", { ...policy, bindings: [] });
        await expect(controller(expiredProvisioner).start(f.projectID, f.userID)).rejects.toThrow(
          "grant differs",
        );
        expect(retainedOwnerCalls).toBe(0);
        objects.set("AtespaceAccessPolicy", policy);
        const template = objects.get("ActorTemplate");
        if (!template) throw new Error("Native template fixture missing");
        const original = structuredClone(template);
        (template["metadata"] as { uid: string }).uid = uid();
        await expect(controller().start(f.projectID, f.userID)).rejects.toThrow(
          "original identity",
        );
        objects.set("ActorTemplate", {
          ...original,
          resources: { limits: { memoryBytes: "4096" } },
        });
        await expect(controller().start(f.projectID, f.userID)).rejects.toThrow(
          "differs from its frozen intent",
        );
        objects.set("ActorTemplate", original);
        const space = objects.get("Atespace");
        if (!space) throw new Error("Native space fixture missing");
        objects.delete("Atespace");
        await expect(controller().start(f.projectID, f.userID)).rejects.toThrow("absent");
        expect(creates.get("Atespace")).toBe(1);
        objects.set("Atespace", space);
        const originalImage = config.workloadImage;
        config.workloadImage = `registry.test/native@sha256:${"b".repeat(64)}`;
        config.resources = { cpuMilli: 2000, memoryMiB: 4096 };
        expect((await controller().start(f.projectID, f.userID))?.id).toBe(f.attemptID);
        expectTemplateImages(originalImage);
        expect(creates.get("Actor")).toBe(1);
        expect(await computeAllocationIn(sql, null)).toEqual({
          sandboxes: 1,
          cpuMilli: 1500,
          memoryMiB: 3072,
        });
        expect(objects.get("ActorTemplate")).toMatchObject({
          resources: { limits: { cpuMillicores: "1500", memoryBytes: "3221225472" } },
        });
        expect(
          (
            await sql`SELECT intent#>>'{configuration,workloadImage}' AS image FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`
          )[0]?.["image"],
        ).toBe(originalImage);
        const originalObjects = new Map(objects);
        objects.clear();
        const [other, otherProjectID] = [uid(), uid()];
        await sql`INSERT INTO auth."user"(id,name,email) VALUES(${other},'Fresh image developer',${`${other}@kabiro.local`})`;
        await sql`INSERT INTO kabiro.project(id,name,slug,repository_url,default_branch,actor_template_path,created_by)
        VALUES(${otherProjectID},'Second native Project',${`second-native-${otherProjectID}`},${`file://${repo}`},'main','.kabiro/actor-template.json',${other})`;
        await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${otherProjectID},${other},'developer',${other})`;
        for (const [cpuMilli, memoryMiB] of [
          [3500, 7167],
          [3499, 7168],
        ]) {
          await sql`INSERT INTO kabiro.execution_policy(scope,version,policy,updated_by)
          VALUES('kabiro',1,${JSON.stringify({ ...defaultExecutionPolicy(), cpuMilli, memoryMiB })}::jsonb,${f.userID})
          ON CONFLICT(scope) DO UPDATE SET policy=EXCLUDED.policy`;
          await expect(controller().start(otherProjectID, other)).rejects.toMatchObject({
            code: "conflict",
          });
          expect(creates.get("Actor")).toBe(1);
        }
        await sql`UPDATE kabiro.execution_policy SET policy=${JSON.stringify({ ...defaultExecutionPolicy(), cpuMilli: 3500, memoryMiB: 7168 })}::jsonb WHERE scope='kabiro'`;
        const installation = controller();
        extraAttemptID = (await installation.start(otherProjectID, other))?.id;
        expect(extraAttemptID).toBeDefined();
        expect(extraAttemptID).not.toBe(f.attemptID);
        expectTemplateImages(config.workloadImage);
        expect(objects.get("ActorTemplate")).toMatchObject({
          resources: { limits: { cpuMillicores: "2000", memoryBytes: "4294967296" } },
        });
        expect(await computeAllocationIn(sql, null)).toEqual({
          sandboxes: 2,
          cpuMilli: 3500,
          memoryMiB: 7168,
        });
        expect(creates.get("Actor")).toBe(2);
        const [second] = await sql`
        SELECT w.project_id AS "projectID",p.intent#>>'{configuration,projectID}' AS binding
        FROM kabiro.runtime_attempt a JOIN kabiro.development_workspace w ON w.id=a.workspace_id
        JOIN kabiro.substrate_provision p ON p.owner_id=w.id AND p.kind='workspace' WHERE a.id=${extraAttemptID ?? ""}`;
        expect(second).toEqual({ projectID: otherProjectID, binding: otherProjectID });
        objects.clear();
        for (const [kind, value] of originalObjects) objects.set(kind, value);
        const originalUID = nativeActor.parse(originalObjects.get("Actor")).metadata.uid;
        expect((await installation.get(f.attemptID))?.native?.actorUID).toBe(originalUID);
        expectTemplateImages(originalImage);
        const connectorURL = config.connectorURL;
        config.connectorURL = "wss://foreign.test/internal/runtime-connect";
        await expect(controller().start(f.projectID, f.userID)).rejects.toThrow("immutable");
        await expect(controller().get(f.attemptID)).rejects.toThrow("immutable");
        config.connectorURL = connectorURL;
        const callsBefore = store.calls();
        let ownerCalls = 0;
        for (const state of ["pausing", "failed"]) {
          await sql`UPDATE kabiro.runtime_attempt SET state=${state}::kabiro.runtime_attempt_state WHERE id=${f.attemptID}`;
          await expect(
            controller(async () => {
              ownerCalls++;
              throw new SubstrateRPCError("Unauthenticated", "expired provisioner");
            }).start(f.projectID, f.userID),
          ).rejects.toThrow("Reconcile the startup outcome");
        }
        expect(ownerCalls).toBe(0);
        expect(store.calls()).toBe(callsBefore);
      } finally {
        await removeRuntimeRepository(f.attemptID);
        if (extraAttemptID) await removeRuntimeRepository(extraAttemptID);
        await f.dispose();
      }
    }),
  60_000,
);

test("native-template-only startPersisted retains commissioned Contributor, lost Actor create and native Source role fences", async () => {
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
      const ca = await writeCA(dir);
      const config = installConfig(f, ca, "owned-test");
      let loseActor = true;
      const { objects, creates, call } = createNativeStore(f, {
        shouldLose: (_method, kind) => {
          if (kind !== "Actor" || !loseActor) return undefined;
          loseActor = false;
          return "lost Actor create reply";
        },
      });
      const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
        configuration: config,
        forge: envForgejoClient(),
        call,
        provisionerCall: call,
      });
      try {
        await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
        await setPendingConfiguration(f);
        await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID}`;
        await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          "commissioned Ticket writer",
        );
        expect(creates.size).toBe(0);
        const { turns, turn, revision: approvedID } = await admitTicketTurn(f, true);
        expect(await emptyWriterController(f).prepareAgent(f.changeID, turn.id)).toBe(true);
        await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          "current admitted turn",
        );
        expect(creates.size).toBe(0);
        if (!(await turns.claimPending(turn.id, 60_000))?.ownerToken)
          throw new Error("Admitted turn lease missing");
        await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          "lost Actor create reply",
        );
        const started = await runtime.startPersisted(f.changeID, f.userID);
        expect(started?.id).toBe(f.attemptID);
        expect(started?.native?.state).toBe("ACTOR_STATE_RUNNING");
        expect(creates.get("Actor")).toBe(1);
        const readTicketSource = () =>
          sql.begin((tx) => substrateWorkspaceSourceIn(f.database, tx, f.attemptID));
        expect(await readTicketSource()).toBe(`file://${repo}`);
        const [binding] = await sql`
          SELECT w.kind,w.owner_user_id,a.change_id FROM kabiro.development_workspace w
          JOIN kabiro.runtime_attempt a ON a.workspace_id=w.id WHERE a.id=${f.attemptID}`;
        expect(binding).toMatchObject({
          kind: "ticket",
          owner_user_id: null,
          change_id: f.changeID,
        });
        await expectNoLegacyTables(f);
        const template = objects.get("ActorTemplate") as {
          containers: { env: { value: string }[] }[];
        };
        const bootstrap = JSON.parse(template.containers[0]?.env[0]?.value ?? "null");
        expect(bootstrap.assignment.channels).toContainEqual({
          name: "agent",
          kind: "agent",
          target: "http://127.0.0.1:4096",
          healthPath: "/api/info",
        });
        expect(bootstrap.assignment.channels.map((c: { kind: string }) => c.kind)).toEqual([
          "ide",
          "agent",
        ]);
        expect(bootstrap.assignment.processes.map((p: { name: string }) => p.name)).toEqual([
          "agent",
        ]);
        const [provision] = await sql`
          SELECT intent->'systemContract' AS contract,intent->'projectTemplate' AS template,
            intent->>'revision' AS revision
          FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
        expect(provision?.["contract"]).toBeNull();
        expect(provision?.["template"]).toEqual(nativeProjectTemplate);
        expect(provision?.["revision"]).toBe(revision);
        expect(bootstrap.assignment.actorTemplatePath).toBe(nativeProjectTemplate.path);
        expect(bootstrap.assignment.revision).toBe(revision);
        expect(bootstrap.projectTemplate).toEqual({
          path: nativeProjectTemplate.path,
          sha256: nativeProjectTemplate.sha256,
        });
        const agentEnv = bootstrap.assignment.processes.find(
          (p: { name: string }) => p.name === "agent",
        ).env;
        expect(agentEnv.KABIRO_OPENCODE_TOKEN).toBeTruthy();
        expect(JSON.parse(agentEnv.KABIRO_OPENCODE_CONFIG).providers.kabiro.settings.baseURL).toBe(
          `https://kabiro.test/internal/model/${f.attemptID}/v1`,
        );
        expect(agentEnv.KABIRO_BUILD_BROWSER_URL).toBe(
          `https://kabiro.test/internal/build-browser/${f.attemptID}`,
        );
        await sql`UPDATE kabiro.agent_turn SET owner_expires_at=clock_timestamp()-interval '1 second' WHERE id=${turn.id}`;
        await expect(readTicketSource()).rejects.toThrow("current admitted turn");
        await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          "current admitted turn",
        );
        expect(creates.get("Actor")).toBe(1);
        const completed = await turns.claimPending(turn.id, 60_000);
        if (!completed?.ownerToken) throw new Error("Owned completed Build lease missing");
        await turns.beginDispatch(turn.id, completed.ownerToken);
        await turns.settle(turn.id, completed.ownerToken, "completed", "Owned Build completed");
        await runtime.status(f.attemptID, "ready");
        expect(
          (
            await sql<{ state: string }[]>`SELECT state FROM kabiro.change WHERE id=${f.changeID}`
          )[0]?.state,
        ).toBe("starting");
        f.hub.ready = () => true;
        await runtime.status(f.attemptID, "ready");
        expect(
          (
            await sql<{ state: string }[]>`SELECT state FROM kabiro.change WHERE id=${f.changeID}`
          )[0]?.state,
        ).toBe("active");
        await expect(readTicketSource()).rejects.toThrow("Workspace Source grant required");
        const sessionID = `ses_owned_${turn.id.replaceAll("-", "")}`;
        await sql.begin(async (tx) => {
          await tx`UPDATE kabiro.agent_turn SET coding_session_id=${sessionID},coding_prompt_id=${`msg_owned_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText','Owned Build','codingBootstrap',true,'codingSessionTitle','Owned native Build','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text)) WHERE id=${turn.id} AND change_id=${f.changeID}`;
          await tx`UPDATE kabiro.change SET session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='committed',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},meta=meta || jsonb_build_object('sessionCreatedAt', now()::text, 'sessionNativeSessionConfirmedAt', now()::text) WHERE id=${f.changeID}`;
          await tx`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,commit_sha,idempotency_key,state,created_by,completed_at,meta) SELECT ${turn.id},id,runtime_attempt_id,1,${"d".repeat(40)},${`owned:${turn.id}`},'succeeded',created_by,now(),jsonb_build_object('branchName',branch_name,'expectedParentSha',base_sha,'observedRemoteSha',${"d".repeat(40)}::text,'commitMessage','Owned Build') FROM kabiro.change WHERE id=${f.changeID}`;
        });
        await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          "current admitted turn",
        );
        expect(await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID)).toBe(
          true,
        );
        await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          "current admitted turn",
        );
        let integrationFrames = 0;
        f.hub.parentOperation = async (_id, operation, beforeSend) => {
          await beforeSend?.(() => integrationFrames++);
          expect(operation["repositoryURL"]).toBe(`file://${repo}`);
          return { commitSHA: "f".repeat(40), remoteSHA: "f".repeat(40) };
        };
        const integration = createChangeIntegration(
          f.database,
          f.hub,
          {
            prompt: async () => {
              throw new Error("Integration cannot start inference");
            },
          },
          runtime,
        );
        expect(await integration.reconcile(f.changeID, "e".repeat(40))).toBe(false);
        expect(integrationFrames).toBe(0);
        expect((await runtime.startPersisted(f.changeID, f.userID))?.id).toBe(f.attemptID);
        const [integrationIntent] = await sql<{ state: string; error: string | null }[]>`
          SELECT state,meta->>'lastError' AS error FROM kabiro.change_commit_operation
          WHERE change_id=${f.changeID} AND source='integration'`;
        expect(integrationIntent?.state).toBe("commit-intended");
        expect(integrationIntent?.error).toBeTruthy();
        expect(creates.get("Actor")).toBe(1);
        await createDeliveryCoordination(f.database).release(f.changeID);
        await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          "current admitted turn",
        );
        expect(await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID)).toBe(
          true,
        );
        expect((await runtime.startPersisted(f.changeID, f.userID))?.id).toBe(f.attemptID);
        await sql.begin(async (tx) => {
          const refusals = [
            () =>
              tx`UPDATE kabiro.project SET delivery_queue_change_id=NULL, updated_at=now() WHERE id=${f.projectID}`,
            () =>
              tx`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=true,meta=meta || jsonb_build_object('sessionStopId', ${uid()}::text) WHERE id=${f.changeID}`,
            () =>
              tx`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${f.attemptID}`,
            () =>
              tx`UPDATE kabiro.change_commit_operation SET state='failed',completed_at=now() WHERE change_id=${f.changeID} AND source='integration'`,
            () => tx`INSERT INTO kabiro.requirement_revision(id,ticket_id,ordinal,canonical_content,content_digest,created_by)
              SELECT ${uid()},ticket_id,ordinal+1,canonical_content,content_digest,created_by
              FROM kabiro.requirement_revision WHERE id=${approvedID}`,
            () =>
              tx`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`,
          ];
          for (const refuse of refusals) {
            await tx`SAVEPOINT native_integration_grant`;
            await refuse();
            await expect(
              substrateWorkspaceGrantIn(f.database, tx, f.workspaceID, f.userID, true),
            ).rejects.toThrow();
            await tx`ROLLBACK TO SAVEPOINT native_integration_grant`;
          }
        });
        await sql`UPDATE kabiro.change_commit_operation SET state='failed',completed_at=now()
          WHERE change_id=${f.changeID} AND source='integration' AND state='commit-intended'`;
        await expect(runtime.startPersisted(f.changeID, f.userID)).rejects.toThrow(
          "current admitted turn",
        );
        const developer = uid();
        await sql.begin(async (tx) => {
          await tx`INSERT INTO auth."user"(id,name,email,email_verified) VALUES(${developer},'Next native writer',${`${developer}@kabiro.local`},true)`;
          await tx`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${developer},'developer',${f.userID})`;
          await tx`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${f.attemptID}`;
          await tx`UPDATE kabiro.change SET writer_state='human',writer_epoch=writer_epoch+1,meta=meta || jsonb_build_object('writerTurnId', NULL::text),writer_user_id=${developer} WHERE id=${f.changeID}`;
        });
        const currentGrant = () =>
          sql.begin((tx) =>
            substrateWorkspaceGrantIn(f.database, tx, f.workspaceID, developer, true),
          );
        expect(await currentGrant()).toMatchObject({
          projectID: f.projectID,
          changeID: f.changeID,
        });
        expect(
          (await sql`SELECT created_by FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`)[0]?.[
            "created_by"
          ],
        ).toBe(f.userID);
        await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${developer}`;
        await expect(currentGrant()).rejects.toThrow("Developer access required");
      } finally {
        await removeRuntimeRepository(f.attemptID);
        await f.dispose();
      }
    },
    resolve(".kabiro/test-results"),
  );
}, 60_000);

test.each([
  "repository configuration",
  "missing repository contract",
  "invalid repository contract",
  "missing repository template",
  "invalid repository template",
  "oversized repository template",
  "unavailable revision",
  "unavailable repository",
] as const)(
  "Workspace Start reads authoritative repository configuration: %s",
  (scenario) =>
    withTempDir("kabiro-source-before-setup-", async (dir) => {
      const repo = join(dir, "repository");
      const contract = {
        version: 1 as const,
        primaryApp: "python",
        apps: [
          {
            id: "python",
            label: "Python",
            command: ["python", "app.py"],
            port: 9000,
            healthPath: "/",
          },
        ],
      };
      const files: Record<string, string> = { README: "Saved before setup\n" };
      if (scenario !== "missing repository template") {
        files[nativeProjectTemplate.path] =
          scenario === "invalid repository template"
            ? "{invalid JSON"
            : scenario === "oversized repository template"
              ? " ".repeat(65537)
              : nativeProjectTemplate.content;
      }
      if (scenario !== "missing repository contract") {
        files[".kabiro/system.json"] =
          scenario === "invalid repository contract" ? "{invalid JSON" : JSON.stringify(contract);
      }
      const head = await initGitRepo(repo, files, "source");
      const revision = scenario === "unavailable revision" ? "e".repeat(40) : head;
      const f = await substrateFixture(revision);
      const sql = f.database.client;
      await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
      const ca = await writeCA(dir);
      const call: SubstrateCall = async (method) => {
        if (method.startsWith("Get")) throw new SubstrateRPCError("NotFound", "absent");
        throw new Error("owned-provisioning-boundary");
      };
      const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
        configuration: installConfig(f, ca),
        call,
        provisionerCall: call,
        forge: envForgejoClient(),
      });
      try {
        if (scenario === "unavailable repository") await rm(repo, { recursive: true, force: true });
        const failures: Partial<Record<typeof scenario, string | RegExp>> = {
          "invalid repository contract": ".kabiro/system.json is not valid JSON",
          "missing repository template": "is required for Workspace Start",
          "invalid repository template": "Project ActorTemplate must be valid JSON",
          "oversized repository template": "Project ActorTemplate exceeds 64 KiB",
          "unavailable revision": /Cannot read \.kabiro\/(system|actor-template)\.json/,
          "unavailable repository": /Cannot read \.kabiro\/(system|actor-template)\.json/,
        };
        const failure = failures[scenario] ?? null;
        await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
          failure ?? "owned-provisioning-boundary",
        );
        const [provision] = await sql<
          { intent: { systemContract: unknown; revision: string; projectTemplate: unknown } }[]
        >`SELECT intent FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
        if (failure) expect(provision).toBeUndefined();
        else {
          expect(provision?.intent.systemContract).toEqual(
            scenario === "missing repository contract" ? null : contract,
          );
          expect(provision?.intent.revision).toBe(revision);
          expect(provision?.intent.projectTemplate).toEqual(nativeProjectTemplate);
        }
        expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
      } finally {
        await f.dispose();
      }
    }),
  60_000,
);

test(
  "Forge contract absence requires an available exact tree and never masks invalid or failed reads",
  () =>
    withTempDir("kabiro-optional-forge-contract-", async (dir) => {
      const f = await substrateFixture();
      const sql = f.database.client;
      const ca = await writeCA(dir);
      let mode = "invalid";
      const reads: string[] = [];
      const server = Bun.serve({
        port: 0,
        fetch(request) {
          const url = new URL(request.url);
          reads.push(url.pathname);
          if (url.pathname.endsWith("/contents/.kabiro/actor-template.json")) {
            return Response.json({
              content: Buffer.from(nativeProjectTemplate.content).toString("base64"),
              encoding: "base64",
              sha: "c".repeat(40),
            });
          }
          if (url.pathname.endsWith("/contents/.kabiro/system.json")) {
            expect(url.searchParams.get("ref")).toBe("a".repeat(40));
            if (mode === "access") return new Response(null, { status: 403 });
            if (mode === "transport") return new Response(null, { status: 503 });
            if (mode === "invalid") {
              return Response.json({
                content: Buffer.from("{invalid JSON").toString("base64"),
                encoding: "base64",
                sha: "b".repeat(40),
              });
            }
            return new Response(null, { status: 404 });
          }
          if (url.pathname.endsWith(`/git/trees/${"a".repeat(40)}`)) {
            if (mode === "missing revision") return new Response(null, { status: 404 });
            return Response.json({
              tree:
                mode === "inconsistent"
                  ? [{ path: ".kabiro/system.json", type: "blob", sha: "b".repeat(40) }]
                  : [],
            });
          }
          throw new Error("Unexpected owned Forge request");
        },
      });
      let nativeCalls = 0;
      const call: SubstrateCall = async (method) => {
        nativeCalls++;
        if (method.startsWith("Get")) throw new SubstrateRPCError("NotFound", "absent");
        throw new Error("owned-provisioning-boundary");
      };
      try {
        await withEnv({ KABIRO_FORGEJO_API_URL: `${server.url.origin}/api/v1` }, async () => {
          const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
            configuration: installConfig(f, ca),
            call,
            provisionerCall: call,
            forge: envForgejoClient(),
          });
          await sql`UPDATE kabiro.project SET repository_url=${`${server.url.origin}/owned-runtime-fixture/fixture.git`} WHERE id=${f.projectID}`;
          for (mode of ["invalid", "access", "transport", "missing revision", "inconsistent"]) {
            await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
              mode === "invalid" ? "not valid JSON" : "Cannot read .kabiro/system.json",
            );
            expect(nativeCalls).toBe(0);
            expect(
              await sql`SELECT owner_id FROM kabiro.substrate_provision WHERE kind='workspace'`,
            ).toHaveLength(0);
          }
          mode = "absent";
          await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
            "owned-provisioning-boundary",
          );
          const [provision] = await sql`
          SELECT intent->'systemContract' AS contract FROM kabiro.substrate_provision
          WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
          expect(provision?.["contract"]).toBeNull();
          const recentReads = reads.slice(-3);
          expect(recentReads.some((entry) => entry.endsWith(`/git/trees/${"a".repeat(40)}`))).toBe(
            true,
          );
          expect(
            recentReads.some((entry) => entry.endsWith("/contents/.kabiro/actor-template.json")),
          ).toBe(true);
          expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
        });
      } finally {
        await server.stop(true);
        await f.dispose();
      }
    }),
  60_000,
);

test(
  "first Source ensure creates a personal Workspace record without creating native compute",
  () =>
    withTempDir("kabiro-first-source-", async (dir) => {
      const f = await substrateFixture();
      const sql = f.database.client;
      const repo = join(dir, "repository");
      const revision = await initGitRepo(repo, { README: "Fresh Source before compute\n" });
      await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
      await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
      const source = createWorkspaceSourceController(f.database, f.hub);
      try {
        expect(await source.ensurePersonal(f.projectID, f.userID)).toMatchObject({
          workspaceID: f.workspaceID,
          state: "paused",
          epoch: 1,
          failure: null,
        });
        expect([
          ...(await sql`SELECT id,source_revision,source_branch FROM kabiro.development_workspace`),
        ]).toEqual([{ id: f.workspaceID, source_revision: revision, source_branch: "main" }]);
        expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
        expect(
          await sql`SELECT owner_id FROM kabiro.substrate_provision WHERE kind='workspace'`,
        ).toHaveLength(0);
        const resume = f.database.coordination();
        let repeated: ReturnType<typeof source.ensurePersonal> | undefined;
        try {
          await resume`SELECT pg_advisory_lock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
          repeated = source.ensurePersonal(f.projectID, f.userID);
          expect(
            await Promise.race([
              repeated,
              Bun.sleep(1000).then(() => {
                throw new Error("Existing Workspace ensure waited behind native Resume");
              }),
            ]),
          ).toMatchObject({ workspaceID: f.workspaceID, state: "paused", epoch: 1 });
        } finally {
          await resume`SELECT pg_advisory_unlock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
          await resume.end({ timeout: 1 });
          await repeated;
        }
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
        expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
        await expectNoLegacyTables(f);
      } finally {
        await source.close();
        await f.dispose();
      }
    }),
  60_000,
);

test.each([
  "fresh",
  "confirmed",
  "reused",
  "running",
  "wrong-attempt",
  "no-observer",
  "wake-race",
  "confirmation-race",
  "implementation-race",
  "stop-race",
] as const)(
  "native paused Stop settles only an exact never-submitted bootstrap: %s",
  async (condition) => {
    const f = await substrateFixture("a".repeat(40), "ticket");
    const sql = f.database.client;
    let observations = 0;
    let requests = 0;
    f.hub.connected = () => false;
    f.hub.request = async () => {
      requests++;
      throw new Error("Paused bootstrap must not send native input or wake compute");
    };
    try {
      const { turn } = await admitTicketTurn(f, false);
      const sessionID = `ses_owned_${uid().replaceAll("-", "")}`;
      const actorUID = uid();
      await sql.begin(async (tx) => {
        await tx`INSERT INTO kabiro.substrate_provision(owner_id,kind,intent) VALUES(${f.workspaceID},'workspace','{}')`;
        await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_uid,meta) VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${f.userID},${f.atespace},${actorUID},jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${f.attemptID.replaceAll("-", "")}`}::text,'bindingIntent','{}'::jsonb,'createAttemptedAt',now()::text))`;
        await tx`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${f.attemptID}`;
        await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='starting',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},meta=meta || jsonb_build_object('sessionCreatedAt', now()::text, 'sessionNativeSessionConfirmedAt', CASE WHEN ${condition === "confirmed"} THEN now()::text ELSE NULL::text END) WHERE id=${f.changeID}`;
        await tx`UPDATE kabiro.agent_turn SET coding_session_id=${sessionID},coding_prompt_id=${`msg_owned_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText','Owned bootstrap','codingBootstrap',${condition !== "reused"}::boolean,'codingSessionTitle','Owned native bootstrap','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text)) WHERE id=${turn.id} AND change_id=${f.changeID}`;
      });
      const view: RuntimeAttemptView = {
        id: condition === "wrong-attempt" ? uid() : f.attemptID,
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
      const observe = async (attemptID: string) => {
        observations++;
        expect(attemptID).toBe(f.attemptID);
        if (condition === "wake-race")
          await sql`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${attemptID}`;
        if (condition === "confirmation-race")
          await sql`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionNativeSessionConfirmedAt', now()::text) WHERE id=${f.changeID}`;
        if (condition === "implementation-race")
          await sql`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionImplementationSessionId', ${sessionID}::text, 'sessionImplementationSessionConfirmedAt', now()::text) WHERE id=${f.changeID}`;
        if (condition === "stop-race")
          await sql`UPDATE kabiro.change SET meta=meta || jsonb_build_object('sessionStopId', ${uid()}::text) WHERE id=${f.changeID}`;
        return view;
      };
      const stop = createChangeAgentStop(
        f.database,
        f.hub,
        condition === "no-observer" ? undefined : observe,
      );
      await stop.persist(f.changeID);
      expect(await stop.confirm(f.changeID, undefined, "observe")).toBe(condition === "fresh");
      const [saved] = await sql<{ pending: boolean }[]>`
        SELECT session_stop_pending AS pending FROM kabiro.change WHERE id=${f.changeID}`;
      expect(saved?.pending).toBe(condition !== "fresh");
      expect(observations).toBe(["confirmed", "reused", "no-observer"].includes(condition) ? 0 : 1);
      expect(requests).toBe(0);
    } finally {
      await f.dispose();
    }
  },
  60_000,
);

test("native Build push and Delivery integration validate their admitted TLS destination before the actual Parent frame", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const repository = "http://forgejo.cluster.svc:3000/team/project.git";
  const nativeIntent = {
    connectorURL: "wss://kabiro.example/internal/runtime-connect",
    egressHosts: ["git.example"],
  };
  const frames: unknown[] = [];
  f.hub.parentOperation = async (_id, operation, beforeSend) => {
    await beforeSend?.(() => {
      frames.push(operation);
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
        const { turns, turn } = await admitTicketTurn(f, false);
        const branch = `kabiro/change-${f.changeID.replaceAll("-", "").slice(0, 12)}`;
        const sessionID = `ses_owned_${turn.id.replaceAll("-", "")}`;
        if (!(await turns.claimPending(turn.id))?.ownerToken)
          throw new Error("Owned Build lease missing");
        await sql.begin(async (tx) => {
          await tx`UPDATE kabiro.project SET repository_url=${repository} WHERE id=${f.projectID}`;
          await tx`INSERT INTO kabiro.substrate_provision(owner_id,kind,intent) VALUES(${f.workspaceID},'workspace','{}')`;
          await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,created_by,atespace,actor_uid,meta) VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${f.userID},${f.atespace},${uid()},jsonb_build_object('parentConnectorTokenHash',${"b".repeat(64)}::text,'createIntendedAt',now()::text,'actorName',${`runtime-${f.attemptID.replaceAll("-", "")}`}::text,'bindingIntent',${JSON.stringify(nativeIntent)}::jsonb,'createAttemptedAt',now()::text))`;
          await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
          await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},writer_state='agent',writer_user_id=NULL,writer_epoch=writer_epoch+1,session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='waiting',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},meta=meta || jsonb_build_object('writerTurnId', ${turn.id}::text, 'sessionCreatedAt', now()::text, 'sessionNativeSessionConfirmedAt', now()::text) WHERE id=${f.changeID}`;
          await tx`UPDATE kabiro.agent_turn SET state='dispatching' WHERE id=${turn.id}`;
          await tx`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL WHERE id=${turn.id}`;
          await tx`UPDATE kabiro.agent_turn SET coding_session_id=${sessionID},coding_prompt_id=${`msg_owned_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${f.attemptID},meta=meta || jsonb_build_object('codingPromptText','Owned Build','codingBootstrap',true,'codingSessionTitle','Owned native Build','codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text)) WHERE id=${turn.id} AND change_id=${f.changeID}`;
          await tx`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,commit_sha,idempotency_key,state,created_by,meta) VALUES(${turn.id},${f.changeID},${f.attemptID},1,${"d".repeat(40)},${`owned:${turn.id}`},'push-intended',${f.userID},${JSON.stringify({ branchName: branch, expectedParentSha: "a".repeat(40), commitMessage: "Owned Build" })}::jsonb)`;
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
        ).toEqual({ remoteSHA: "d".repeat(40) });
        expect(frames).toHaveLength(1);
        process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://not-admitted.example";
        await expect(
          transport(f.attemptID, {
            ...push,
            repositoryURL: "https://not-admitted.example/team/project.git",
          }),
        ).rejects.toThrow("admitted Forge TLS origin");
        expect(frames).toHaveLength(1);
        expect([...(await sql`SELECT to_regclass('kabiro.kabirobox_worker') AS worker`)]).toEqual([
          { worker: null },
        ]);
        process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.example";
        await sql.begin(async (tx) => {
          await tx`UPDATE kabiro.change_commit_operation SET state='succeeded',meta=meta||jsonb_build_object('observedRemoteSha',commit_sha),completed_at=now() WHERE id=${turn.id}`;
          await tx`UPDATE kabiro.change SET session_state='committed' WHERE id=${f.changeID}`;
        });
        expect(await createDeliveryCoordination(f.database).claim(f.projectID, f.changeID)).toBe(
          true,
        );
        let changeDestination = false;
        f.hub.parentOperation = async (_id, operation, beforeSend) => {
          expect(operation["repositoryURL"]).toBe("https://git.example/team/project.git");
          if (changeDestination) {
            await sql`UPDATE kabiro.project SET repository_url='http://forgejo.cluster.svc:3000/team/changed.git' WHERE id=${f.projectID}`;
          }
          await beforeSend?.(() => {
            frames.push(operation);
          });
          return { commitSHA: "f".repeat(40), remoteSHA: "f".repeat(40) };
        };
        const integration = createChangeIntegration(
          f.database,
          f.hub,
          {
            prompt: async () => {
              throw new Error("Git integration cannot dispatch inference");
            },
          },
          { startPersisted: async () => null },
        );
        expect(await integration.reconcile(f.changeID, "e".repeat(40))).toBe(true);
        expect(frames).toHaveLength(3);
        changeDestination = true;
        expect(await integration.reconcile(f.changeID, "b".repeat(40))).toBe(false);
        expect(frames).toHaveLength(3);
        const [rejected] = await sql<{ state: string; error: string }[]>`
          SELECT state,meta->>'lastError' AS error FROM kabiro.change_commit_operation
          WHERE change_id=${f.changeID} AND source='integration' ORDER BY sequence DESC LIMIT 1`;
        expect(rejected).toEqual({
          state: "failed",
          error: "Integration destination changed before dispatch.",
        });
      },
    );
  } finally {
    await f.dispose();
  }
}, 60_000);

test(
  "crashed wakeup-probe bootstrap marks attempt failed, self-heals to generation 2 on retry, and bridges Hub connectivity to personal-coding SSE",
  () =>
    withTempDir("substrate-crashed-bootstrap-", async (dir) => {
      const repo = join(dir, "repository");
      const revision = await initGitRepo(repo, {
        README: "owned self-healing source\n",
        [nativeProjectTemplate.path]: nativeProjectTemplate.content,
      });
      const f = await substrateFixture(revision);
      const sql = f.database.client;
      const ca = await writeCA(dir);
      const gen1AttemptID = runtimeIdentity(f.workspaceID, 1).attemptID;
      const gen2AttemptID = runtimeIdentity(f.workspaceID, 2).attemptID;
      const gen1Atespace = `fa-${gen1AttemptID.replaceAll("-", "")}`;
      const gen1ActorName = `runtime-${gen1AttemptID.replaceAll("-", "")}`;
      const resources = new Map<string, Record<string, unknown>>();
      const deletedActors: Array<{ atespace: string; name: string; uid: string; version: string }> =
        [];
      const clock = async () => {
        const [row] = await sql<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
        if (!row) throw new Error("Owned native creation clock is unavailable");
        return new Date(row.at).toISOString();
      };
      const call: SubstrateCall = async (method, rawInput) => {
        const input = (rawInput ?? {}) as Record<string, unknown>;
        if (method === "GetAtespace") {
          const ref = input["atespace"] as { name: string };
          const value = resources.get(`Atespace:${ref.name}`);
          if (!value) throw new SubstrateRPCError("NotFound", "absent");
          return structuredClone(value);
        }
        if (method === "CreateAtespace") {
          const spec = input["atespace"] as { metadata: { name: string } };
          const value = {
            ...spec,
            metadata: { ...spec.metadata, uid: uid(), version: "1", createTime: await clock() },
          };
          resources.set(`Atespace:${spec.metadata.name}`, value);
          return structuredClone(value);
        }
        if (method === "GetAtespaceAccessPolicy") {
          const space = (input["atespace"] as { name: string }).name;
          const name = String(input["name"] ?? "default");
          const value = resources.get(`AtespaceAccessPolicy:${space}:${name}`);
          if (!value) throw new SubstrateRPCError("NotFound", "absent");
          return structuredClone(value);
        }
        if (method === "CreateAtespaceAccessPolicy") {
          const space = (input["atespace"] as { name: string }).name;
          const spec = input["accessPolicy"] as { metadata: { name: string } };
          const value = {
            ...spec,
            metadata: { ...spec.metadata, uid: uid(), version: "1", createTime: await clock() },
          };
          resources.set(`AtespaceAccessPolicy:${space}:${spec.metadata.name}`, value);
          return structuredClone(value);
        }
        if (method === "GetActorTemplate") {
          const ref = input["actorTemplate"] as { atespace: string; name: string };
          const value = resources.get(`ActorTemplate:${ref.atespace}:${ref.name}`);
          if (!value) throw new SubstrateRPCError("NotFound", "absent");
          return structuredClone(value);
        }
        if (method === "CreateActorTemplate") {
          const spec = input["actorTemplate"] as { metadata: { atespace: string; name: string } };
          const value = {
            ...spec,
            metadata: { ...spec.metadata, uid: uid(), version: "1", createTime: await clock() },
          };
          resources.set(`ActorTemplate:${spec.metadata.atespace}:${spec.metadata.name}`, value);
          return structuredClone(value);
        }
        if (method === "GetActorEgressPolicy") {
          const ref = input["actor"] as { atespace: string };
          const name = String(input["name"] ?? "default");
          const value = resources.get(`ActorEgressPolicy:${ref.atespace}:${name}`);
          if (!value) throw new SubstrateRPCError("NotFound", "absent");
          return structuredClone(value);
        }
        if (method === "CreateActorEgressPolicy") {
          const spec = input["egressPolicy"] as { metadata: { atespace: string; name: string } };
          const value = {
            ...spec,
            metadata: { ...spec.metadata, uid: uid(), version: "1", createTime: await clock() },
          };
          resources.set(`ActorEgressPolicy:${spec.metadata.atespace}:${spec.metadata.name}`, value);
          return structuredClone(value);
        }
        if (method === "GetActor") {
          const ref = input["actor"] as { atespace: string; name: string };
          const value = resources.get(`Actor:${ref.atespace}:${ref.name}`);
          if (!value) throw new SubstrateRPCError("NotFound", "absent");
          return structuredClone(value);
        }
        if (method === "CreateActor") {
          const spec = input["actor"] as { metadata: { atespace: string; name: string } };
          const value = {
            ...spec,
            metadata: { ...spec.metadata, uid: uid(), version: "1", createTime: await clock() },
            status: { state: "ACTOR_STATE_SUSPENDED" },
          };
          resources.set(`Actor:${spec.metadata.atespace}:${spec.metadata.name}`, value);
          return structuredClone(value);
        }
        if (method === "ResumeActor") {
          const ref = input["actor"] as { atespace: string; name: string };
          const key = `Actor:${ref.atespace}:${ref.name}`;
          const actor = nativeActor.parse(resources.get(key));
          actor.metadata.version = String(Number(actor.metadata.version) + 1);
          if (ref.atespace === gen1Atespace) {
            actor.status = {
              state: "ACTOR_STATE_CRASHED",
              crash: {
                message: 'wakeup probe for "kabiro-control" never returned 200 within 5m0s',
              },
            };
            resources.set(key, actor);
            throw new SubstrateRPCError(
              "Internal",
              `rpc error: code = Internal desc = internal server error: workflow failed at step CallAteletRestore: actor ${ref.name} crashed: wakeup probe for "kabiro-control" never returned 200 within 5m0s`,
            );
          }
          actor.status = {
            state: "ACTOR_STATE_RUNNING",
            workerAssignment: { sandboxRuntime: f.config.runtime },
          };
          resources.set(key, actor);
          return { actor: structuredClone(actor) };
        }
        if (method === "DeleteActor") {
          const ref = input["actor"] as { atespace: string; name: string };
          const opts = input["options"] as { uid?: string; version?: string } | undefined;
          const key = `Actor:${ref.atespace}:${ref.name}`;
          const current = resources.get(key) as
            | { metadata: { uid: string; version: string } }
            | undefined;
          if (
            !current ||
            opts?.uid !== current.metadata.uid ||
            opts?.version !== current.metadata.version
          ) {
            throw new Error(`Strict DeleteActor preconditions failed for ${key}`);
          }
          deletedActors.push({
            atespace: ref.atespace,
            name: ref.name,
            uid: opts.uid,
            version: opts.version,
          });
          resources.delete(key);
          return {};
        }
        throw new Error(`Unexpected Substrate RPC: ${method}`);
      };
      const listener = f.database.coordination();
      let listenMeta: { unlisten(): Promise<void> } | undefined;
      let unsubConnectivity: (() => void) | undefined;
      try {
        await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
        const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
          configuration: installConfig(f, ca, "fresh-workspaces"),
          call,
          provisionerCall: call,
          forge: envForgejoClient(),
        });

        await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
          'wakeup probe for "kabiro-control" never returned 200 within 5m0s',
        );
        const [gen1AfterCrash] = await sql<
          {
            state: string;
            failure: string | null;
            actorUID: string | null;
            observed: string | null;
          }[]
        >`SELECT state, failure, actor_uid AS "actorUID", observation#>>'{status,state}' AS observed
          FROM kabiro.runtime_attempt WHERE id=${gen1AttemptID}`;
        expect(gen1AfterCrash?.state).toBe("failed");
        expect(gen1AfterCrash?.failure).toContain("Native execution crashed");
        expect(gen1AfterCrash?.observed).toBe("ACTOR_STATE_CRASHED");
        expect(gen1AfterCrash?.actorUID).toBeTruthy();

        expect(
          await retireCrashedBootstrapAttempt({
            database: f.database,
            deployment: "fresh-workspaces",
            workspaceID: f.workspaceID,
            userID: f.userID,
            sourceOnly: true,
            loadSaved: async () => {
              throw new Error("sourceOnly must never inspect or retire a crashed bootstrap Actor");
            },
            stopProvision: async () => {
              throw new Error("sourceOnly must never stop a crashed bootstrap Actor");
            },
          }),
        ).toBe(false);
        expect(deletedActors).toEqual([]);

        const restarted = await runtime.start(f.projectID, f.userID, f.workspaceID);
        expect(restarted?.id).toBe(gen2AttemptID);
        expect(restarted?.generation).toBe("2");
        expect(restarted?.state).toBe("starting");
        expect(restarted?.failure).toBeNull();
        expect(restarted?.native?.state).toBe("ACTOR_STATE_RUNNING");
        expect(deletedActors).toEqual([
          {
            atespace: gen1Atespace,
            name: gen1ActorName,
            uid: gen1AfterCrash?.actorUID ?? "",
            version: "2",
          },
        ]);
        const [gen1Retired] = await sql<{ state: string; deleted: boolean }[]>`
          SELECT state, deleted_at IS NOT NULL AS deleted
          FROM kabiro.runtime_attempt WHERE id=${gen1AttemptID}`;
        expect(gen1Retired).toEqual({ state: "stopped", deleted: true });

        // Hub -> SSE invalidation bridge: attempt is already 'ready' in Postgres while
        // RuntimeHub has no attached connector sockets yet.
        await sql`UPDATE kabiro.runtime_attempt SET state='ready', ready_at=now() WHERE id=${gen2AttemptID}`;
        const personalCoding = createPersonalCoding(f.database, f.hub);
        expect(f.hub.connected(gen2AttemptID)).toBe(false);
        expect(await personalCoding.view(f.userID, f.workspaceID)).toMatchObject({
          available: false,
          workspaceState: "waking",
        });

        const invalidations: Array<{
          projectId: string;
          scope: string;
          resourceId: string;
          audience: string;
        }> = [];
        listenMeta = await listener.listen("kabiro_read_invalidation", (payload) => {
          invalidations.push(JSON.parse(payload));
        });
        const connectivityEvents: Array<{ attemptID: string; event: string }> = [];
        const invalidationWrites: Promise<unknown>[] = [];
        unsubConnectivity = f.hub.onConnectivityChange((attemptID, event) => {
          connectivityEvents.push({ attemptID, event });
          if (!/^[0-9a-f-]{36}$/i.test(attemptID)) return;
          invalidationWrites.push(
            sql`
              SELECT kabiro.notify_read_invalidation(w.project_id, 'personal-coding', w.id, w.owner_user_id::text)
              FROM kabiro.runtime_attempt a
              JOIN kabiro.development_workspace w ON w.id = a.workspace_id
              WHERE a.id = ${attemptID}::uuid
                AND w.kind = 'personal'
                AND w.owner_user_id IS NOT NULL
            `,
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
            if (frame.type === "operation-request" && frame.operationId) {
              queueMicrotask(() => {
                f.hub.message(
                  parentSocket,
                  JSON.stringify({
                    type: "operation-response",
                    operationId: frame.operationId,
                    action: frame.action,
                    data: JSON.stringify({ branch: "main", ahead: 0, behind: 0, files: [] }),
                  }),
                );
              });
            }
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
        await Promise.all(invalidationWrites);

        const deadline = Date.now() + 3_000;
        while (
          Date.now() < deadline &&
          !invalidations.some(
            (event) =>
              event.scope === "personal-coding" &&
              event.resourceId === f.workspaceID &&
              event.projectId === f.projectID &&
              event.audience === f.userID,
          )
        ) {
          await Bun.sleep(15);
        }
        expect(connectivityEvents).toContainEqual({ attemptID: gen2AttemptID, event: "connected" });
        expect(invalidations).toContainEqual({
          projectId: f.projectID,
          scope: "personal-coding",
          resourceId: f.workspaceID,
          audience: f.userID,
        });
        expect(f.hub.connected(gen2AttemptID)).toBe(true);
        expect(await personalCoding.view(f.userID, f.workspaceID)).toMatchObject({
          available: true,
          workspaceState: "ready",
        });
      } finally {
        unsubConnectivity?.();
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
