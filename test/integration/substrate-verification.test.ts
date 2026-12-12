import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runtimeIdentity, runtimeProjectParentBootstrapToken } from "#domain/runtime";
import {
  nativeActor,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { readRepositoryFileAtRevision } from "../../apps/kabiro/src/coding/runtime/git-http";
import {
  authorizeRuntimeSourceIn,
  substrateVerificationGrantIn,
  substrateVerificationPrincipalIn,
} from "../../apps/kabiro/src/coding/runtime/substrate-authority";
import { createRuntimeBootstrapEndpoint } from "../../apps/kabiro/src/coding/runtime/substrate-bootstrap";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { envForgejoClient } from "../fixtures/forge";
import { nativeProjectDefinition, nativeProjectTemplate } from "../fixtures/native-project";
import { substrateFixture } from "../fixtures/substrate";

const uid = () => crypto.randomUUID();

test("native Verification provisions isolated Actor, handles capacity retry, preserves workloadImage on upgrade, and cleans up on stop", async () => {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const directory = await mkdtemp(join(tmpdir(), "native-verification-"));
  const repo = join(directory, "repository");
  await Bun.$`git init -b main ${repo}`.quiet();
  await mkdir(join(repo, ".kabiro"));
  const commitTemplate = async (content: string, message: string) => {
    await writeFile(join(repo, nativeProjectTemplate.path), content);
    await Bun.$`git -C ${repo} add .`.quiet();
    await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m ${message}`.quiet();
    return (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
  };
  const revision = await commitTemplate(nativeProjectTemplate.content, "initial");
  const distinctContent = `${nativeProjectTemplate.content}\n`;
  const distinctTemplate = {
    ...nativeProjectTemplate,
    content: distinctContent,
    sha256: createHash("sha256").update(distinctContent).digest("hex"),
  };
  const distinctRevision = await commitTemplate(distinctContent, "distinct");

  const forge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname.slice("/api/v1/repos/owned/native-verification/".length);
      const tree = path.startsWith("git/trees/");
      const ref = tree ? path.slice("git/trees/".length) : (url.searchParams.get("ref") ?? "");
      if (path === "contents/.kabiro/system.json") return new Response(null, { status: 404 });
      const sha = (
        await Bun.$`git -C ${repo} rev-parse ${`${ref}:${nativeProjectTemplate.path}`}`.text()
      ).trim();
      if (tree)
        return Response.json({ tree: [{ path: nativeProjectTemplate.path, type: "blob", sha }] });
      const content = await readRepositoryFileAtRevision(
        `file://${repo}`,
        ref,
        nativeProjectTemplate.path,
      );
      return Response.json({
        content: Buffer.from(content).toString("base64"),
        encoding: "base64",
        sha,
      });
    },
  });
  const repository = `${forge.url.origin}/owned/native-verification.git`;
  const ca = join(directory, "ca.pem");
  await writeFile(ca, "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n");
  const registryCA =
    "-----BEGIN CERTIFICATE-----\nowned-extra-registry-ca\n-----END CERTIFICATE-----\n";
  const registryCAFile = join(directory, "registry-ca.pem");
  await writeFile(registryCAFile, registryCA);
  const envPatch = {
    KABIRO_FORGEJO_API_URL: `${forge.url.origin}/api/v1/`,
    KABIRO_FORGEJO_PUBLIC_URL: "https://git.native.test",
    KABIRO_FORGEJO_OWNER: "owned",
    KABIRO_REGISTRY_CA_FILE: registryCAFile,
  };
  const previous = Object.fromEntries(Object.keys(envPatch).map((k) => [k, process.env[k]]));
  Object.assign(process.env, envPatch);

  let verificationID = uid();
  const attemptID = runtimeIdentity(verificationID, 1).attemptID;
  let provisioningAttemptID = attemptID;
  const configuration: SubstrateInstallationConfiguration = {
    deployment: "owned-test",
    database: f.config.database,
    connection: f.config.connection,
    provisioner: { ...f.config.connection, tokenFile: "/owner-token" },
    editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
    connectorURL: f.config.connectorURL,
    kabiroCAFile: ca,
    workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
    resources: { cpuMilli: 2000, memoryMiB: 4096 },
    profile: f.config.profile,
    runtime: f.config.runtime,
    workerSelector: {
      "kabiro.runtime/profile": f.config.profile,
      "kabiro.dev/deployment": "owned",
    },
    egressHosts: ["git.native.test"],
  };

  const spaces = new Map<string, Map<string, Record<string, unknown>>>();
  const creates = new Map<string, number>();
  let rejectInitialResume = true;
  let deletes = 0;

  const call: SubstrateCall = async (method, input) => {
    const request = input as Record<string, Record<string, unknown>>;
    const kind = method.replace(/^(Get|Create|Resume|Delete)/, "");
    const name =
      request["atespace"]?.["name"] ??
      (request["atespace"]?.["metadata"] as { name?: string } | undefined)?.name ??
      request["actorTemplate"]?.["atespace"] ??
      (request["actorTemplate"]?.["metadata"] as { atespace?: string } | undefined)?.atespace ??
      request["actor"]?.["atespace"] ??
      (request["actor"]?.["metadata"] as { atespace?: string } | undefined)?.atespace;
    if (typeof name !== "string") throw new Error("Missing namespace");
    const objectName =
      kind === "ActorTemplate"
        ? String(
            request["actorTemplate"]?.["name"] ??
              (request["actorTemplate"]?.["metadata"] as { name?: string } | undefined)?.name ??
              "",
          )
        : kind === "Actor" || kind === "ActorEgressPolicy"
          ? String(
              request["actor"]?.["name"] ??
                (request["actor"]?.["metadata"] as { name?: string } | undefined)?.name ??
                "",
            )
          : "";
    const key = objectName ? `${kind}:${objectName}` : kind;
    let activeObjects = spaces.get(name);
    if (!activeObjects) {
      activeObjects = new Map();
      spaces.set(name, activeObjects);
    }
    if (method.startsWith("Get")) {
      const value = activeObjects.get(key);
      if (!value) throw new SubstrateRPCError("NotFound", "absent");
      return structuredClone(value);
    }
    if (method.startsWith("Create")) {
      creates.set(kind, (creates.get(kind) ?? 0) + 1);
      const spec =
        kind === "AtespaceAccessPolicy"
          ? request["accessPolicy"]
          : kind === "ActorEgressPolicy"
            ? request["egressPolicy"]
            : request[`${kind[0]?.toLowerCase()}${kind.slice(1)}`];
      if (!spec) throw new Error(`Missing ${kind} declaration`);
      const [clock] = await sql<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
      const value = {
        ...spec,
        metadata: {
          ...(spec["metadata"] as object),
          uid: uid(),
          version: "1",
          createTime: new Date(clock?.at ?? Date.now()).toISOString(),
        },
      };
      if (kind === "Actor") Object.assign(value, { status: { state: "ACTOR_STATE_SUSPENDED" } });
      activeObjects.set(key, value);
      return structuredClone(value);
    }
    if (method === "ResumeActor") {
      if (rejectInitialResume) {
        rejectInitialResume = false;
        throw new SubstrateRPCError("ResourceExhausted", "no worker has room for the actor");
      }
      const actor = nativeActor.parse(activeObjects.get(key));
      actor.metadata.version = "2";
      actor.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      activeObjects.set(key, actor);
      return { actor };
    }
    if (method === "DeleteActor") {
      deletes++;
      activeObjects.delete(key);
      return {};
    }
    throw new Error(`Unexpected native method ${method}`);
  };

  const controller = (selected: SubstrateInstallationConfiguration) =>
    createRuntimeController(f.database, f.hub, "owned-native-secret", {
      configuration: selected,
      call,
      provisionerCall: call,
      forge: envForgejoClient(),
    });

  let runtime = controller(configuration);
  try {
    await sql`UPDATE kabiro.change SET state='active',head_sha=${revision} WHERE id=${f.changeID}`;
    await sql`UPDATE kabiro.project SET repository_url=${repository} WHERE id=${f.projectID}`;
    await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
      VALUES(${verificationID},${f.changeID},${revision},1,1,${f.userID},
        ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-private-runner-token", runnerJobHandle: "owned-exact-job" })}::jsonb)`;

    // Rejects unauthorized user without creating any resources.
    await expect(runtime.startVerification(verificationID, uid())).rejects.toThrow();
    expect(creates.size).toBe(0);

    // Initial ResourceExhausted pauses for capacity; subsequent start coalesces and runs.
    await expect(runtime.startVerification(verificationID, f.userID)).rejects.toThrow(
      "no worker has room for the actor",
    );
    const [started, coalesced] = await Promise.all([
      runtime.startVerification(verificationID, f.userID),
      runtime.startVerification(verificationID, f.userID),
    ]);
    expect(coalesced?.id).toBe(attemptID);
    expect(started).toMatchObject({
      id: attemptID,
      state: "starting",
      revision,
      workspaceId: null,
      changeId: null,
      native: { state: "ACTOR_STATE_RUNNING", portable: false },
    });

    // Principal & bootstrap source grant work while starting, and revoke after ready/stop.
    const readSource = (id = attemptID) =>
      sql.begin((tx) => authorizeRuntimeSourceIn(f.database, tx, id));
    expect(await sql.begin((tx) => substrateVerificationPrincipalIn(tx, attemptID))).toBe(f.userID);
    expect(await readSource()).toBe(repository);
    for (const kind of ["Atespace", "AtespaceAccessPolicy", "ActorTemplate", "Actor"])
      expect(creates.get(kind)).toBe(1);

    // Bootstrap template carries custom registry CA and zero per-attempt secrets;
    // dynamic bootstrap serves verification process, revision, and runner handle.
    const projectSpace = spaces.get(`proj-${f.projectID.replaceAll("-", "")}`);
    const [gen1Row] = await sql<{ actorUID: string; templateName: string }[]>`
      SELECT actor_uid AS "actorUID", provision_resources#>>'{template,value,metadata,name}' AS "templateName"
      FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
    const template = projectSpace?.get(`ActorTemplate:${gen1Row?.templateName}`) as {
      containers: { env: { value: string }[] }[];
    };
    const templateBootstrap = JSON.parse(template.containers[0]?.env[0]?.value ?? "null");
    const kabiroCA = await Bun.file(configuration.kabiroCAFile ?? "").text();
    expect(templateBootstrap.version).toBe(2);
    expect(templateBootstrap.kabiroCA).toBe(`${kabiroCA.trimEnd()}\n${registryCA}`);
    expect(JSON.stringify(template)).not.toContain("owned-private-runner-token");
    const bootstrapEndpoint = createRuntimeBootstrapEndpoint(f.database, "owned-native-secret");
    const bootstrapRes = await bootstrapEndpoint(
      new Request("https://kabiro.test/internal/runtime-bootstrap", {
        headers: {
          authorization: `Bearer ${runtimeProjectParentBootstrapToken("owned-native-secret", f.projectID)}`,
          "X-Kabiro-Project-ID": f.projectID,
          "X-Kabiro-Runtime-Actor-UID": gen1Row?.actorUID ?? "",
        },
      }),
    );
    expect(bootstrapRes.status).toBe(200);
    const bootstrap = await bootstrapRes.json();
    expect(bootstrap.assignment.revision).toBe(revision);
    expect(bootstrap.assignment.processes[0].env.KABIRO_RUNNER_HANDLE).toBe("owned-exact-job");
    const [persisted] =
      await sql`SELECT provision_intent AS intent FROM kabiro.runtime_attempt WHERE verification_id=${verificationID} AND isolated_kind='verification'`;
    expect(JSON.stringify(persisted)).not.toContain("owned-private-runner-token");

    // Ready revokes bootstrap source grant; upgrading installation workloadImage does not brick running Actor.
    f.hub.ready = () => true;
    await runtime.status(attemptID, "ready");
    expect((await runtime.get(attemptID))?.state).toBe("ready");
    await expect(readSource()).rejects.toThrow("Verification Source grant required");

    const upgradedImage = `registry.test/native@sha256:${"b".repeat(64)}`;
    runtime = controller({
      ...configuration,
      workloadImage: upgradedImage,
      resources: { cpuMilli: 3000, memoryMiB: 6144 },
    });
    expect((await runtime.startVerification(verificationID, f.userID))?.id).toBe(attemptID);
    expect(creates.get("Actor")).toBe(1);

    // Stop deletes Actor and clears principal; explicit bootstrap retry bumps generation with new image.
    expect((await runtime.stop(attemptID))?.state).toBe("stopped");
    expect(deletes).toBe(1);
    await expect(
      sql.begin((tx) => substrateVerificationPrincipalIn(tx, attemptID)),
    ).rejects.toThrow("Verification principal is unavailable");

    await sql`UPDATE kabiro.verification SET state='pending',runtime_attempt_id=NULL,meta=meta||jsonb_build_object('runnerUuid',${uid()}::text,'runnerToken','owned-successor-token','retryablePredecessorAttemptId',${attemptID}::text) WHERE id=${verificationID}`;
    const successorID = runtimeIdentity(verificationID, 2).attemptID;
    provisioningAttemptID = successorID;
    expect(await runtime.startVerification(verificationID, f.userID)).toMatchObject({
      id: successorID,
      state: "starting",
      generation: "2",
      revision,
    });
    const [gen2Row] = await sql<{ templateName: string }[]>`
      SELECT provision_resources#>>'{template,value,metadata,name}' AS "templateName"
      FROM kabiro.runtime_attempt WHERE id=${successorID}`;
    const successorTemplate = projectSpace?.get(`ActorTemplate:${gen2Row?.templateName}`) as {
      containers: { name: string; image: string }[];
    };
    expect(successorTemplate.containers.map(({ name, image }) => ({ name, image }))).toEqual([
      { name: "kabiro-control", image: upgradedImage },
      ...nativeProjectDefinition.containers.map(({ name, image }) => ({ name, image })),
    ]);
    expect((await runtime.stop(successorID))?.state).toBe("stopped");
    expect(deletes).toBe(2);

    // Distinct verification on a new commit freezes its own template revision.
    await sql`UPDATE kabiro.verification SET state='cancelled',completed_at=now() WHERE id=${verificationID}`;
    await sql`UPDATE kabiro.change SET head_sha=${distinctRevision} WHERE id=${f.changeID}`;
    verificationID = uid();
    provisioningAttemptID = runtimeIdentity(verificationID, 1).attemptID;
    await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,action_run_id,created_by,meta)
      VALUES(${verificationID},${f.changeID},${distinctRevision},2,102,${f.userID},
        ${JSON.stringify({ runnerUuid: uid(), runnerToken: "owned-distinct-runner-token", runnerJobHandle: "owned-distinct-job" })}::jsonb)`;
    runtime = controller(configuration);
    expect((await runtime.startVerification(verificationID, f.userID))?.id).toBe(
      provisioningAttemptID,
    );
    const [distinctProvision] =
      await sql`SELECT provision_intent AS intent FROM kabiro.runtime_attempt WHERE id=${provisioningAttemptID}`;
    expect(distinctProvision?.["intent"].projectTemplate).toEqual(distinctTemplate);
    // Verification Actors NEVER pass sourceTag!
    expect(distinctProvision?.["intent"].sourceTag).toBeUndefined();

    // Restored substrateVerificationGrantIn rejects tampered provision_intent or rejected provision_resources!
    await sql.begin((tx) =>
      substrateVerificationGrantIn(
        tx,
        f.projectID,
        verificationID,
        provisioningAttemptID,
        f.userID,
      ),
    );
    for (const [label, patch] of [
      [
        "rejected-template",
        () =>
          sql`UPDATE kabiro.runtime_attempt SET provision_resources = jsonb_set(provision_resources, '{template,rejected}', 'true'::jsonb) WHERE id=${provisioningAttemptID}`,
      ],
      [
        "mismatched-jobHandle",
        () =>
          sql`UPDATE kabiro.runtime_attempt SET provision_intent = jsonb_set(provision_intent, '{jobHandle}', '"tampered-job"'::jsonb) WHERE id=${provisioningAttemptID}`,
      ],
      [
        "mismatched-projectID",
        () =>
          sql`UPDATE kabiro.runtime_attempt SET provision_intent = jsonb_set(provision_intent, '{configuration,projectID}', ${JSON.stringify(uid())}::jsonb) WHERE id=${provisioningAttemptID}`,
      ],
    ] as const) {
      const [snapshot] = await sql<{ intent: unknown; resources: unknown }[]>`
        SELECT provision_intent AS intent, provision_resources AS resources
        FROM kabiro.runtime_attempt WHERE id=${provisioningAttemptID}`;
      await patch();
      await expect(
        sql.begin((tx) =>
          substrateVerificationGrantIn(
            tx,
            f.projectID,
            verificationID,
            provisioningAttemptID,
            f.userID,
          ),
        ),
        label,
      ).rejects.toThrow("Confirmed native Verification provisioning is required");
      await sql`UPDATE kabiro.runtime_attempt
        SET provision_intent=${JSON.stringify(snapshot?.intent)}::jsonb,
            provision_resources=${JSON.stringify(snapshot?.resources)}::jsonb
        WHERE id=${provisioningAttemptID}`;
    }

    expect((await runtime.stop(provisioningAttemptID))?.state).toBe("stopped");
  } finally {
    await forge.stop(true);
    f.hub.revoke(attemptID);
    f.hub.revoke(provisioningAttemptID);
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await f.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
