import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { defaultExecutionPolicy } from "#domain/conversation/execution-policy";
import { runtimeConnectorTokens } from "#domain/runtime/identity";
import {
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { claimAgentWriterIn } from "../../apps/kabiro/src/access/change-writer";
import { createAgentCommitTransport } from "../../apps/kabiro/src/agent/commit-transport";
import { createChangeAgentStop } from "../../apps/kabiro/src/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agent/turn-store";
import { createDeliveryCoordination } from "../../apps/kabiro/src/delivery/coordination";
import { createChangeIntegration } from "../../apps/kabiro/src/delivery/integration";
import { admitInitialSourceSeedIn } from "../../apps/kabiro/src/runtime/api";
import { createRuntimeController } from "../../apps/kabiro/src/runtime/controller";
import { removeRuntimeRepository } from "../../apps/kabiro/src/runtime/git-http";
import { substrateTemplateSHA256 } from "../../apps/kabiro/src/runtime/substrate";
import {
  substrateWorkspaceGrantIn,
  substrateWorkspaceSourceIn,
} from "../../apps/kabiro/src/runtime/substrate-grant";
import {
  renderSubstrateTemplate,
  substrateBootstrapCA,
} from "../../apps/kabiro/src/runtime/substrate-template";
import {
  createSubstrateWorkspaces,
  type SubstrateInstallationConfiguration,
} from "../../apps/kabiro/src/runtime/substrate-workspaces";
import type { RuntimeAttemptView } from "../../apps/kabiro/src/runtime/types";
import { objectDigest } from "../../apps/kabiro/src/storage/objects";
import { computeAllocationIn } from "../../apps/kabiro/src/usage/api";
import { createWorkspaceSourceController } from "../../apps/kabiro/src/workspace/source-controller";
import { admitInitialSource } from "../../apps/kabiro/src/workspace/source-initialization";
import { createSubstrateSources } from "../../apps/kabiro/src/workspace/substrate-source";
import { createChangeWriterController } from "../../apps/kabiro/src/writer/writer-controller";
import { envForgejoClient } from "../fixtures/env-forge-client";
import {
  nativeProjectBootstrap,
  nativeProjectDefinition,
  nativeProjectTemplate,
} from "../fixtures/native-project";
import { nativeRuntimeFixture } from "../fixtures/native-runtime";
import { memoryPrivateObjects } from "../fixtures/private-objects";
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

const sourceHeaders = (attemptID: string, actorUID: string) => ({
  authorization: `Bearer ${runtimeConnectorTokens("owned-native-secret", attemptID, 1).parent}`,
  "X-Kabiro-Runtime-Actor-UID": actorUID,
  "X-Kabiro-Runtime-Generation": "1",
  "X-Kabiro-Source-Protocol": "2",
});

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
      const kabiroCA = await Bun.file(f.configuration.kabiroCAFile).text();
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
        await sql`UPDATE kabiro.development_workspace SET source_owner='actor',source_actor_uid=${originalUID} WHERE id=${f.workspaceID} AND source_owner IS NULL`;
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

test.each(["personal", "ticket"] as const)(
  "direct %s Start admits its exact Source seed before native effects without opening Source",
  (kind) =>
    withTempDir("kabiro-start-seed-", async (dir) => {
      const f = await substrateFixture("a".repeat(40), kind);
      const sql = f.database.client;
      const ca = await writeCA(dir);
      const sources = createSubstrateSources(f.database, f.hub);
      let effects = 0;
      try {
        if (kind === "ticket") {
          await sql`UPDATE kabiro.project_membership SET role='product-contributor' WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
          const { turns, turn } = await admitTicketTurn(f, true);
          expect(await emptyWriterController(f).prepareAgent(f.changeID, turn.id)).toBe(true);
          expect((await turns.claimPending(turn.id, 60_000))?.ownerToken).toBeTruthy();
          await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
        }
        const branch =
          kind === "ticket"
            ? (
                await sql<
                  { branch: string }[]
                >`SELECT branch_name AS branch FROM kabiro.change WHERE id=${f.changeID}`
              )[0]?.branch
            : "main";
        const call: SubstrateCall = async (method) => {
          if (method.startsWith("Get")) throw new SubstrateRPCError("NotFound", "absent");
          effects++;
          const [source] = await sql`
            SELECT source_actor_uid AS actor_uid,source_owner AS owner,source_seed AS seed,source_seed_confirmed_at AS seed_confirmed_at
            FROM kabiro.development_workspace
            WHERE id=${f.workspaceID} AND source_owner IS NOT NULL`;
          expect(source).toMatchObject({
            actor_uid: null,
            owner: "service",
            seed_confirmed_at: null,
            seed: {
              workspaceID: f.workspaceID,
              projectID: f.projectID,
              repositoryURL: "https://example.invalid/fixture.git",
              revision: "a".repeat(40),
              branch,
            },
          });
          expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
          throw new Error("owned-seeded-provisioning-boundary");
        };
        sources.startupConfiguration = async () => undefined;
        const runtime = createSubstrateWorkspaces(
          f.database,
          f.hub,
          "owned-native-secret",
          {
            ...installConfig(f, ca, f.config.deployment),
            projectID: f.projectID,
            provisioner: f.config.connection,
          },
          call,
          call,
          async () => ({ systemContract: null, actorTemplate: nativeProjectTemplate }),
          sources,
        );
        const changeArg = kind === "ticket" ? f.changeID : undefined;
        await expect(runtime.start(f.userID, changeArg)).rejects.toThrow(
          "owned-seeded-provisioning-boundary",
        );
        expect(effects).toBe(1);
        const retained = [
          ...(await sql`SELECT source_seed FROM kabiro.development_workspace WHERE id=${f.workspaceID}`),
        ];
        await expect(runtime.start(f.userID, changeArg)).rejects.toThrow("absent");
        expect([
          ...(await sql`SELECT source_seed FROM kabiro.development_workspace WHERE id=${f.workspaceID}`),
        ]).toEqual(retained);
        expect(effects).toBe(1);
      } finally {
        await sources.close();
        await f.dispose();
      }
    }),
  60_000,
);

test("initial Source seed admission refuses missing history after any Runtime Attempt", async () => {
  const f = await substrateFixture();
  const sql = f.database.client;
  try {
    await sql.begin(async (tx) => {
      await tx`INSERT INTO kabiro.substrate_provision(owner_id,kind,intent) VALUES(${f.workspaceID},'workspace','{}')`;
      await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,generation,revision,state,
        parent_connector_token_hash,create_intended_at,created_by,atespace,actor_name,binding_intent)
        VALUES(${f.attemptID},${f.projectID},${f.workspaceID},1,${"a".repeat(40)},
          'create-intended',${"b".repeat(64)},now(),${f.userID},
          ${f.atespace},${`runtime-${f.attemptID.replaceAll("-", "")}`},'{}')`;
    });
    for (const state of ["create-intended", "stopped"]) {
      await sql`UPDATE kabiro.runtime_attempt SET state=${state}::kabiro.runtime_attempt_state WHERE id=${f.attemptID}`;
      await expect(
        sql.begin(async (tx) => {
          await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
          const grant = await substrateWorkspaceGrantIn(
            f.database,
            tx,
            f.workspaceID,
            f.userID,
            true,
          );
          await admitInitialSourceSeedIn(tx, {
            workspaceID: f.workspaceID,
            projectID: grant.projectID,
            repositoryURL: "https://example.invalid/fixture.git",
            revision: "a".repeat(40),
            branch: "main",
          });
        }),
      ).rejects.toThrow("Retained Source is missing; reinitialization refused");
      await expect(
        admitInitialSource(f.database, f.userID, { projectID: f.projectID }),
      ).rejects.toThrow("Retained Source is missing; reinitialization refused");
    }
    expect(
      await sql`SELECT id FROM kabiro.development_workspace WHERE source_owner IS NOT NULL`,
    ).toHaveLength(0);
  } finally {
    await f.dispose();
  }
}, 60_000);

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
      const blobs = memoryPrivateObjects();
      const sources = createSubstrateSources(f.database, f.hub, blobs);
      let sourceResumes = 0;
      const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
        configuration: config,
        forge: envForgejoClient(),
        sources: {
          ...sources,
          async resume(workspaceID, attemptID, tx) {
            expect(workspaceID).toBe(f.workspaceID);
            expect(attemptID).toBe(f.attemptID);
            expect(await sources.lease(workspaceID, tx)).toMatchObject({
              actorUID: null,
              owner: "service",
              writable: true,
              seedConfirmedAt: null,
              seed: { workspaceID, projectID: f.projectID, revision },
            });
            sourceResumes++;
          },
        },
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
        expect(sourceResumes).toBe(1);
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
        expect(bootstrap.sourceHandoff).toBe(true);
        expect(JSON.parse(agentEnv.KABIRO_OPENCODE_CONFIG).providers.kabiro.settings.baseURL).toBe(
          `https://kabiro.test/internal/model/${f.attemptID}/v1`,
        );
        expect(agentEnv.KABIRO_BUILD_BROWSER_URL).toBe(
          `https://kabiro.test/internal/build-browser/${f.attemptID}`,
        );
        const seeded = await sources.lease(f.workspaceID);
        expect(seeded).toMatchObject({
          actorUID: null,
          owner: "service",
          writable: true,
          writerEpoch: 1,
          seedConfirmedAt: null,
        });
        if (!seeded?.seed) throw new Error("Owned initial Ticket Source seed is missing");
        const checkpointID = uid();
        const bytes = new TextEncoder().encode("Owned imported Ticket Source fixture");
        const checkpoint = {
          id: checkpointID,
          workspaceID: f.workspaceID,
          actorUID: null,
          seedID: seeded.seed.id,
          writerEpoch: 2,
          generation: 1,
          bundle: {
            version: 1,
            bytes: bytes.length,
            sha256: objectDigest(bytes),
            chunks: [objectDigest(bytes)],
          },
        };
        await sql`UPDATE kabiro.development_workspace SET source_seed_confirmed_at=now(),source_writable=false,source_writer_epoch=2,source_checkpoint_id=${checkpointID} WHERE id=${f.workspaceID}`;
        await blobs.put(
          `workspace-source/v1/${f.workspaceID}/${checkpointID}/manifest.json`,
          new TextEncoder().encode(JSON.stringify(checkpoint)),
          "application/json",
        );
        await blobs.put(
          `workspace-source/v1/${f.workspaceID}/${checkpointID}/chunk-0`,
          bytes,
          "application/octet-stream",
        );
        await sql`UPDATE kabiro.development_workspace SET source_generation=1,source_checkpoint=${JSON.stringify(checkpoint)}::jsonb WHERE id=${f.workspaceID}`;
        const headers = sourceHeaders(f.attemptID, started?.native?.actorUID ?? "");
        const restoreURL = `https://kabiro.test/internal/substrate-source/${f.attemptID}`;
        const restore = await sources.restoreEndpoint(
          new Request(restoreURL, { headers }),
          f.attemptID,
        );
        expect(restore.status).toBe(200);
        expect(await restore.json()).toMatchObject({
          version: 2,
          writerEpoch: 3,
          changeWriterEpoch: 2,
          readOnly: true,
          checkpoint,
        });
        expect((await sources.lease(f.workspaceID))?.owner).toBe("service");
        const committed = await sources.restoreEndpoint(
          new Request(restoreURL, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify({ checkpointID, writerEpoch: 3 }),
          }),
          f.attemptID,
        );
        expect(committed.status).toBe(200);
        expect(await sources.lease(f.workspaceID)).toMatchObject({
          actorUID: started?.native?.actorUID,
          owner: "actor",
          writable: true,
          writerEpoch: 3,
        });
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
          await tx`UPDATE kabiro.agent_turn SET coding_session_id=${sessionID},coding_prompt_id=${`msg_owned_${turn.id.replaceAll("-", "")}`},coding_prompt_text='Owned Build',coding_bootstrap=true,coding_session_title='Owned native Build',coding_runtime_attempt_id=${f.attemptID},coding_intent_created_at=COALESCE(coding_intent_created_at,now()) WHERE id=${turn.id} AND change_id=${f.changeID}`;
          await tx`UPDATE kabiro.change SET session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='committed',session_created_by=${f.userID},session_created_at=now(),session_updated_at=now(),session_active_turn_id=${turn.id},session_native_session_confirmed_at=now() WHERE id=${f.changeID}`;
          await tx`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,branch_name,expected_parent_sha,commit_sha,observed_remote_sha,commit_message,idempotency_key,state,created_by,completed_at) SELECT ${turn.id},id,runtime_attempt_id,1,branch_name,base_sha,${"d".repeat(40)},${"d".repeat(40)},'Owned Build',${`owned:${turn.id}`},'succeeded',created_by,now() FROM kabiro.change WHERE id=${f.changeID}`;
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
          SELECT state,last_error AS error FROM kabiro.change_commit_operation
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
              tx`UPDATE kabiro.change SET session_state='stopped',session_stop_pending=true,session_stop_id=${uid()} WHERE id=${f.changeID}`,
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
          await tx`UPDATE kabiro.change SET writer_state='human',writer_epoch=writer_epoch+1,writer_turn_id=NULL,writer_user_id=${developer} WHERE id=${f.changeID}`;
        });
        const currentRestore = () =>
          sources.restoreEndpoint(new Request(restoreURL, { headers }), f.attemptID);
        const sourceBefore = await sources.lease(f.workspaceID);
        if (!sourceBefore) throw new Error("Owned retained Ticket Source is missing");
        expect(sourceBefore).toMatchObject({
          actorUID: started?.native?.actorUID,
          owner: "actor",
          writable: true,
          checkpointID: null,
        });
        const currentIdentity = () => sql`
          SELECT w.writer_epoch::integer AS epoch,w.writer_state AS state,w.writer_user_id AS user_id,a.generation,a.actor_uid
          FROM kabiro.change w JOIN kabiro.runtime_attempt a ON a.change_id=w.id
          WHERE a.id=${f.attemptID}`;
        const [writerBefore] = await currentIdentity();
        if (!writerBefore) throw new Error("Owned current Ticket writer is missing");
        expect(writerBefore).toMatchObject({ state: "human", user_id: developer });
        const handed = await currentRestore();
        expect(handed.status).toBe(200);
        expect(await handed.json()).toEqual({
          version: 2,
          retained: true,
          actorUID: sourceBefore.actorUID,
          writerEpoch: sourceBefore.writerEpoch,
          changeWriterEpoch: writerBefore["epoch"],
          readOnly: false,
          checkpoint: null,
        });
        expect(await sources.lease(f.workspaceID)).toEqual(sourceBefore);
        expect([...(await currentIdentity())]).toEqual([writerBefore]);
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
        await expect(currentRestore()).rejects.toThrow("Developer access required");
      } finally {
        await sources.close();
        await removeRuntimeRepository(f.attemptID);
        await f.dispose();
      }
    },
    resolve(".kabiro/test-results"),
  );
}, 60_000);

test.each([
  "saved contract",
  "saved absence",
  "saved template",
  "saved missing template",
  "saved invalid template",
  "saved unconfirmed template",
  "no Source",
  "missing repository contract",
  "invalid repository contract",
  "missing repository template",
  "invalid repository template",
  "oversized repository template",
  "Source failure",
  "unavailable revision",
  "unavailable repository",
] as const)(
  "Workspace Start selects authoritative Source configuration: %s",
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
      if (!["saved contract", "missing repository contract"].includes(scenario)) {
        files[".kabiro/system.json"] =
          scenario === "invalid repository contract" ? "{invalid JSON" : JSON.stringify(contract);
      }
      const head = await initGitRepo(repo, files, "source");
      const revision = scenario === "unavailable revision" ? "e".repeat(40) : head;
      const f = await substrateFixture(revision);
      const sql = f.database.client;
      const sources = createSubstrateSources(f.database, f.hub);
      if (scenario === "saved contract") {
        await writeFile(join(repo, ".kabiro/system.json"), JSON.stringify(contract));
        await Bun.$`git -C ${repo} add .`.quiet();
        await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m setup`.quiet();
      }
      await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
      const ca = await writeCA(dir);
      let canonicalReads = 0;
      const savedTemplateContent = `${nativeProjectTemplate.content}\n`;
      const savedTemplate = {
        ...nativeProjectTemplate,
        content: savedTemplateContent,
        sha256: createHash("sha256").update(savedTemplateContent).digest("hex"),
      };
      const savedConfigs: Record<string, unknown> = {
        "saved contract": { systemContract: contract, actorTemplate: nativeProjectTemplate },
        "saved absence": { systemContract: null, actorTemplate: nativeProjectTemplate },
        "saved template": { systemContract: contract, actorTemplate: savedTemplate },
        "saved missing template": { systemContract: contract, actorTemplate: null },
        "saved invalid template": {
          systemContract: contract,
          actorTemplate: {
            ...nativeProjectTemplate,
            content: "{invalid JSON",
            sha256: createHash("sha256").update("{invalid JSON").digest("hex"),
          },
        },
        "saved unconfirmed template": {
          systemContract: contract,
          actorTemplate: { ...nativeProjectTemplate, sha256: "f".repeat(64) },
        },
      };
      Object.assign(sources, {
        async startupConfiguration(workspaceID: string, actorTemplatePath: string) {
          expect(workspaceID).toBe(f.workspaceID);
          expect(actorTemplatePath).toBe(nativeProjectTemplate.path);
          canonicalReads++;
          if (scenario === "Source failure") throw new Error("owned-source-read-failure");
          return savedConfigs[scenario];
        },
      });
      const call: SubstrateCall = async (method) => {
        if (method.startsWith("Get")) throw new SubstrateRPCError("NotFound", "absent");
        throw new Error("owned-provisioning-boundary");
      };
      const runtime = createRuntimeController(f.database, f.hub, "owned-native-secret", {
        configuration: installConfig(f, ca),
        sources,
        call,
        provisionerCall: call,
        forge: envForgejoClient(),
      });
      try {
        if (scenario === "unavailable repository") await rm(repo, { recursive: true, force: true });
        const failures: Partial<Record<typeof scenario, string | RegExp>> = {
          "Source failure": "owned-source-read-failure",
          "invalid repository contract": ".kabiro/system.json is not valid JSON",
          "saved missing template": "is required for Workspace Start",
          "missing repository template": "is required for Workspace Start",
          "saved invalid template": "Project ActorTemplate must be valid JSON",
          "invalid repository template": "Project ActorTemplate must be valid JSON",
          "oversized repository template": "Project ActorTemplate exceeds 64 KiB",
          "saved unconfirmed template": "Project ActorTemplate version is unconfirmed",
          "unavailable revision": /Cannot read \.kabiro\/(system|actor-template)\.json/,
          "unavailable repository": /Cannot read \.kabiro\/(system|actor-template)\.json/,
        };
        const failure = failures[scenario] ?? null;
        await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.toThrow(
          failure ?? "owned-provisioning-boundary",
        );
        expect(canonicalReads).toBe(1);
        const [provision] = await sql<
          { intent: { systemContract: unknown; revision: string; projectTemplate: unknown } }[]
        >`SELECT intent FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
        if (failure) expect(provision).toBeUndefined();
        else {
          expect(provision?.intent.systemContract).toEqual(
            scenario === "saved absence" || scenario === "missing repository contract"
              ? null
              : contract,
          );
          expect(provision?.intent.revision).toBe(revision);
          expect(provision?.intent.projectTemplate).toEqual(
            scenario === "saved template" ? savedTemplate : nativeProjectTemplate,
          );
          if (scenario === "saved template") {
            sources.startupConfiguration = async () => {
              throw new Error("must-not-recapture-source");
            };
            await expect(runtime.start(f.projectID, f.userID, f.workspaceID)).rejects.not.toThrow(
              "must-not-recapture-source",
            );
            expect(canonicalReads).toBe(1);
            const [retained] = await sql`
              SELECT intent FROM kabiro.substrate_provision WHERE owner_id=${f.workspaceID} AND kind='workspace'`;
            expect(retained?.["intent"]).toEqual(provision?.intent);
          }
        }
        expect(await sql`SELECT id FROM kabiro.runtime_attempt`).toHaveLength(0);
      } finally {
        await sources.close();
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
  "first Source access admits a personal Source owner without creating native compute",
  () =>
    withTempDir("kabiro-first-source-", async (dir) => {
      const f = await substrateFixture();
      const sql = f.database.client;
      const repo = join(dir, "repository");
      const revision = await initGitRepo(repo, { README: "Fresh Source before compute\n" });
      await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
      await sql`DELETE FROM kabiro.development_workspace WHERE id=${f.workspaceID}`;
      const sources = createSubstrateSources(f.database, f.hub);
      sources.available = async (workspaceID) => {
        const row = await sources.lease(workspaceID);
        return row?.owner === "service" && row.actorUID === null;
      };
      const forwarded: string[] = [];
      sources.forward = async (workspaceID, attemptID, operation, request) => {
        expect(workspaceID).toBe(f.workspaceID);
        expect(attemptID).toBeNull();
        if (operation === "write") expect(request.headers.get("X-Kabiro-Writer-Epoch")).toBe("1");
        forwarded.push(operation);
        return Response.json({ accepted: true });
      };
      const source = createWorkspaceSourceController(f.database, f.hub, sources);
      try {
        expect(await source.ensurePersonal(f.projectID, f.userID)).toMatchObject({
          workspaceID: f.workspaceID,
          state: "ready",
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
        expect(await source.ensurePersonal(f.projectID, f.userID)).toMatchObject({
          workspaceID: f.workspaceID,
          state: "ready",
          epoch: 1,
        });
        expect(
          await sql`SELECT id FROM kabiro.development_workspace WHERE source_owner IS NOT NULL`,
        ).toHaveLength(1);
        const resume = f.database.coordination();
        let admission: ReturnType<typeof admitInitialSource> | undefined;
        try {
          await resume`SELECT pg_advisory_lock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
          admission = admitInitialSource(f.database, f.userID, { projectID: f.projectID });
          expect(
            await Promise.race([
              admission,
              Bun.sleep(1000).then(() => {
                throw new Error("Existing Source admission waited behind native Resume");
              }),
            ]),
          ).toBe(f.workspaceID);
        } finally {
          await resume`SELECT pg_advisory_unlock(hashtextextended(${`runtime:${f.workspaceID}`}, 0))`;
          await resume.end({ timeout: 1 });
          await admission;
        }
        await sql`UPDATE kabiro.account_access SET disabled_at=now() WHERE user_id=${f.userID}`;
        await expect(
          admitInitialSource(f.database, f.userID, { projectID: f.projectID }),
        ).rejects.toThrow("Account access is disabled");
        await sql`UPDATE kabiro.account_access SET disabled_at=NULL WHERE user_id=${f.userID}`;
        for (const operation of ["read", "write"]) {
          expect(
            (
              await source.forward(
                f.workspaceID,
                f.userID,
                operation,
                new Request("https://kabiro.test/source", {
                  method: "POST",
                  body: '{"path":"README"}',
                }),
              )
            ).status,
          ).toBe(200);
        }
        expect(forwarded).toEqual(["read", "write"]);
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
  "pending-source",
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
        await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,parent_connector_token_hash,create_intended_at,created_by,atespace,actor_name,binding_intent,actor_uid,create_attempted_at) VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${"b".repeat(64)},now(),${f.userID},${f.atespace},${`runtime-${f.attemptID.replaceAll("-", "")}`},'{}',${actorUID},now())`;
        await tx`UPDATE kabiro.runtime_attempt SET state='paused' WHERE id=${f.attemptID}`;
        await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='starting',session_created_by=${f.userID},session_created_at=now(),session_updated_at=now(),session_active_turn_id=${turn.id},session_native_session_confirmed_at=CASE WHEN ${condition === "confirmed"} THEN now() ELSE NULL END WHERE id=${f.changeID}`;
        await tx`UPDATE kabiro.agent_turn SET coding_session_id=${sessionID},coding_prompt_id=${`msg_owned_${turn.id.replaceAll("-", "")}`},coding_prompt_text='Owned bootstrap',coding_bootstrap=${condition !== "reused"},coding_session_title='Owned native bootstrap',coding_runtime_attempt_id=${f.attemptID},coding_intent_created_at=COALESCE(coding_intent_created_at,now()) WHERE id=${turn.id} AND change_id=${f.changeID}`;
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
          sourceHandoff: condition === "pending-source" ? "pending" : "confirmed-same-node",
        },
      };
      const observe = async (attemptID: string) => {
        observations++;
        expect(attemptID).toBe(f.attemptID);
        if (condition === "wake-race")
          await sql`UPDATE kabiro.runtime_attempt SET state='starting' WHERE id=${attemptID}`;
        if (condition === "confirmation-race")
          await sql`UPDATE kabiro.change SET session_native_session_confirmed_at=now() WHERE id=${f.changeID}`;
        if (condition === "implementation-race")
          await sql`UPDATE kabiro.change SET session_implementation_session_id=${sessionID},session_implementation_session_confirmed_at=now() WHERE id=${f.changeID}`;
        if (condition === "stop-race")
          await sql`UPDATE kabiro.change SET session_stop_id=${uid()} WHERE id=${f.changeID}`;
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
          await tx`INSERT INTO kabiro.runtime_attempt(id,project_id,workspace_id,change_id,generation,revision,state,parent_connector_token_hash,create_intended_at,created_by,atespace,actor_name,binding_intent,actor_uid,create_attempted_at) VALUES(${f.attemptID},${f.projectID},${f.workspaceID},${f.changeID},1,${"a".repeat(40)},'create-intended',${"b".repeat(64)},now(),${f.userID},${f.atespace},${`runtime-${f.attemptID.replaceAll("-", "")}`},${JSON.stringify(nativeIntent)}::jsonb,${uid()},now())`;
          await tx`UPDATE kabiro.runtime_attempt SET state='ready' WHERE id=${f.attemptID}`;
          await tx`UPDATE kabiro.change SET runtime_attempt_id=${f.attemptID},writer_state='agent',writer_turn_id=${turn.id},writer_user_id=NULL,writer_epoch=writer_epoch+1,session_runtime_attempt_id=${f.attemptID},opencode_session_id=${sessionID},session_state='waiting',session_created_by=${f.userID},session_created_at=now(),session_updated_at=now(),session_active_turn_id=${turn.id},session_native_session_confirmed_at=now() WHERE id=${f.changeID}`;
          await tx`UPDATE kabiro.agent_turn SET state='dispatching' WHERE id=${turn.id}`;
          await tx`UPDATE kabiro.agent_turn SET state='completed',owner_token=NULL,owner_expires_at=NULL WHERE id=${turn.id}`;
          await tx`UPDATE kabiro.agent_turn SET coding_session_id=${sessionID},coding_prompt_id=${`msg_owned_${turn.id.replaceAll("-", "")}`},coding_prompt_text='Owned Build',coding_bootstrap=true,coding_session_title='Owned native Build',coding_runtime_attempt_id=${f.attemptID},coding_intent_created_at=COALESCE(coding_intent_created_at,now()) WHERE id=${turn.id} AND change_id=${f.changeID}`;
          await tx`INSERT INTO kabiro.change_commit_operation(id,change_id,runtime_attempt_id,sequence,branch_name,expected_parent_sha,commit_sha,commit_message,idempotency_key,state,created_by) VALUES(${turn.id},${f.changeID},${f.attemptID},1,${branch},${"a".repeat(40)},${"d".repeat(40)},'Owned Build',${`owned:${turn.id}`},'push-intended',${f.userID})`;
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
          await tx`UPDATE kabiro.change_commit_operation SET state='succeeded',observed_remote_sha=commit_sha,completed_at=now() WHERE id=${turn.id}`;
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
          SELECT state,last_error AS error FROM kabiro.change_commit_operation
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

test("product Stop without independent Source refuses deletion rather than reporting a Pause as Stop", async () => {
  const f = await substrateFixture();
  f.config.deployment = "fresh-workspaces";
  let actor: ReturnType<typeof f.actor> | undefined;
  let deletes = 0;
  const c = await f.controller(async (method) => {
    if (method === "GetAtespace") return f.space;
    if (method === "GetActorTemplate") return f.template;
    if (method === "GetActor") {
      if (!actor) throw new SubstrateRPCError("NotFound", "absent");
      return structuredClone(actor);
    }
    if (method === "CreateActor") {
      actor = await f.createdActor();
      return actor;
    }
    if (method === "ResumeActor" && actor) {
      actor.metadata.version = "2";
      actor.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      return { actor };
    }
    if (method === "SuspendActor" && actor) {
      const uuid = uid();
      actor.metadata.version = "2";
      actor.status = {
        state: "ACTOR_STATE_SUSPENDED",
        lastAssignedGeneration: 1,
        snapshots: [
          {
            uuid,
            generation: 1,
            owner: "SNAPSHOT_OWNER_ACTOR",
            fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
            actorTemplateUid: f.config.templateUID,
            sandboxRuntime: f.config.runtime,
            durableSnapshot: {
              state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
              object: {
                snapshotUri: `s3://owned/prefix/atespaces/${f.atespace}/actors/${actor.metadata.uid}/snapshots/${uuid}`,
              },
            },
          },
        ],
      };
      return { actor: structuredClone(actor) };
    }
    if (method === "DeleteActor") {
      deletes++;
      throw new Error("must not delete product Source");
    }
    throw new Error(`Unexpected ${method}`);
  });
  try {
    await c.start(f.projectID, f.userID);
    await c.status(f.attemptID, "failed", "owned parent preparation failure");
    expect((await c.get(f.attemptID))?.state).toBe("failed");
    await expect(c.stop(f.attemptID)).rejects.toThrow("confirmed Source owner");
    expect(deletes).toBe(0);
    const [saved] = await f.database
      .client`SELECT deleted_at,checkpoint FROM kabiro.runtime_attempt WHERE id=${f.attemptID}`;
    expect(saved?.["deleted_at"]).toBeNull();
    expect(saved?.["checkpoint"]).toBeNull();
    await expect(c.start(f.projectID, f.userID)).rejects.toThrow("retired");
    expect(deletes).toBe(0);
  } finally {
    await f.dispose();
  }
}, 60_000);
