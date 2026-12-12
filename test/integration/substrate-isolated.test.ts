import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashConnectorToken, runtimeConnectorTokens, runtimeIdentity } from "#domain/runtime";
import { parseSystemContract } from "#domain/system-contract";
import {
  type NativeActor,
  nativeActor,
  nativeSnapshot,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import {
  createDeliveryPromotion,
  retryPromotion,
} from "../../apps/kabiro/src/coding/delivery/promotion";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import {
  readRepositoryFileAtRevision,
  removeRuntimeRepository,
} from "../../apps/kabiro/src/coding/runtime/git-http";
import {
  substrateIsolatedPrincipalIn,
  substrateIsolatedSourceIn,
  substrateStagingOwner,
} from "../../apps/kabiro/src/coding/runtime/substrate-isolated-grant";
import type { SubstrateInstallationConfiguration } from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { envForgejoClient } from "../fixtures/forge";
import { nativeProjectTemplate } from "../fixtures/native-project";
import { substrateFixture } from "../fixtures/substrate";

type IsolatedFixture = Awaited<ReturnType<typeof isolatedFixture>>;

const uid = () => crypto.randomUUID();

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

async function isolatedFixture() {
  const f = await substrateFixture("a".repeat(40), "ticket");
  const sql = f.database.client;
  const directory = await mkdtemp(join(tmpdir(), "native-isolated-"));
  const repo = join(directory, "repository");
  const ca = join(directory, "ca.pem");
  await writeFile(ca, "-----BEGIN CERTIFICATE-----\nowned-test\n-----END CERTIFICATE-----\n");
  await Bun.$`git init -b main ${repo}`.quiet();
  await mkdir(join(repo, ".kabiro"));
  await writeFile(join(repo, nativeProjectTemplate.path), nativeProjectTemplate.content);
  await writeFile(join(repo, "README"), "owned Staging source\n");
  await writeFile(
    join(repo, ".kabiro/system.json"),
    JSON.stringify({
      version: 1,
      primaryApp: "web",
      apps: [
        {
          id: "web",
          label: "Owned Web",
          command: ["node", "server.mjs"],
          port: 4300,
          healthPath: "/",
        },
      ],
    }),
  );
  await Bun.$`git -C ${repo} add .`.quiet();
  await Bun.$`git -C ${repo} -c user.name=Owned -c user.email=owned@example.invalid commit -m initial`.quiet();
  const revision = (await Bun.$`git -C ${repo} rev-parse HEAD`.text()).trim();
  const readProject = async (requestedRevision: string) => {
    expect(requestedRevision).toBe(revision);
    const repository = `file://${repo}`;
    const content = await readRepositoryFileAtRevision(
      repository,
      requestedRevision,
      nativeProjectTemplate.path,
    );
    return {
      systemContract: parseSystemContract(
        await readRepositoryFileAtRevision(repository, requestedRevision, ".kabiro/system.json"),
      ),
      actorTemplate: {
        path: nativeProjectTemplate.path,
        content,
        sha256: createHash("sha256").update(content).digest("hex"),
      },
    };
  };
  const forge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      expect(request.method).toBe("GET");
      const prefix = `/api/v1/repos/${process.env["KABIRO_FORGEJO_OWNER"]}/publication/contents/`;
      expect(url.pathname.startsWith(prefix)).toBe(true);
      const path = url.pathname.slice(prefix.length);
      expect([".kabiro/system.json", nativeProjectTemplate.path]).toContain(path);
      const project = await readProject(url.searchParams.get("ref") ?? "");
      const content =
        path === nativeProjectTemplate.path
          ? project.actorTemplate.content
          : JSON.stringify(project.systemContract);
      return Response.json({
        content: Buffer.from(content).toString("base64"),
        encoding: "base64",
        sha: (await Bun.$`git -C ${repo} rev-parse ${`${revision}:${path}`}`.text()).trim(),
      });
    },
  });
  await sql`UPDATE kabiro.project SET repository_url=${`file://${repo}`} WHERE id=${f.projectID}`;
  const config: SubstrateInstallationConfiguration = {
    deployment: "owned-test",
    database: f.config.database,
    connection: f.config.connection,
    provisioner: { ...f.config.connection, tokenFile: "/owned-provisioner" },
    editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
    connectorURL: f.config.connectorURL,
    kabiroCAFile: ca,
    workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
    resources: { cpuMilli: 2000, memoryMiB: 4096 },
    profile: f.config.profile,
    runtime: f.config.runtime,
    workerSelector: {
      "kabiro.runtime/profile": f.config.profile,
      "kabiro.dev/deployment": "owned-isolated",
    },
    egressHosts: ["git.native.test"],
  };
  const spaces = new Map<string, Map<string, Record<string, unknown>>>();
  const creates = new Map<string, number>();
  const calls: string[] = [];
  let lose: string | undefined;
  let rejected: string | undefined;
  let resumes = 0;
  let deletes = 0;
  let resumeFailure: Error | undefined;
  let beforeResumeFailure: ((actor: NativeActor) => void | Promise<void>) | undefined;
  let pauseResume: { entered: () => void; released: Promise<void> } | undefined;
  const call: SubstrateCall = async (method, input) => {
    calls.push(method);
    const request = input as Record<string, Record<string, unknown>>;
    const kind = method.replace(/^(Get|Create|Delete)/, "");
    const space =
      request["atespace"]?.["name"] ??
      (request["atespace"]?.["metadata"] as { name?: string } | undefined)?.name ??
      request["actorTemplate"]?.["atespace"] ??
      (request["actorTemplate"]?.["metadata"] as { atespace?: string } | undefined)?.atespace ??
      request["actor"]?.["atespace"] ??
      (request["actor"]?.["metadata"] as { atespace?: string } | undefined)?.atespace;
    if (typeof space !== "string") throw new Error("Missing owned native resource scope");
    let objects = spaces.get(space);
    if (!objects) {
      objects = new Map();
      spaces.set(space, objects);
    }
    if (method.startsWith("Get")) {
      if (method === lose) {
        lose = undefined;
        throw new SubstrateRPCError("Unavailable", "owned lost native observation");
      }
      const value = objects.get(kind);
      if (!value) throw new SubstrateRPCError("NotFound", "original resource absent");
      return structuredClone(value);
    }
    if (method.startsWith("Create")) {
      creates.set(kind, (creates.get(kind) ?? 0) + 1);
      const s = space.slice("fa-".length);
      const attemptID = `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
      if (["Atespace", "AtespaceAccessPolicy", "ActorTemplate"].includes(kind)) {
        const [saved] = await sql`
          SELECT resources#>>'{atespace,attemptedAt}' AS atespace_attempted_at,
            resources#>>'{policy,attemptedAt}' AS policy_attempted_at,
            resources#>>'{template,attemptedAt}' AS template_attempted_at
          FROM kabiro.substrate_provision WHERE runtime_attempt_id=${attemptID}`;
        const key =
          kind === "Atespace"
            ? "atespace_attempted_at"
            : kind === "AtespaceAccessPolicy"
              ? "policy_attempted_at"
              : "template_attempted_at";
        expect(saved?.[key]).not.toBeNull();
      } else if (kind === "Actor") {
        const [saved] = await sql`
          SELECT attempt.meta->>'createAttemptedAt' AS attempted_at,attempt.workspace_id,attempt.change_id,attempt.verification_id,
            attempt.isolated_kind::text=isolated.kind AS exact_kind,
            CASE WHEN isolated.kind='publication' THEN EXISTS(
              SELECT 1 FROM kabiro.project_release WHERE attempt->>'id'=isolated.owner_id::text
                AND attempt->>'runtimeAttemptId'=attempt.id::text)
            WHEN attempt.meta#>>'{bindingIntent,promotionID}' IS NOT NULL THEN EXISTS(
              SELECT 1 FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el
              WHERE el->>'id'=(attempt.meta#>>'{bindingIntent,promotionID}')
                AND el->>'replacementRuntimeAttemptId'=attempt.id::text AND el->>'state'='starting')
            ELSE EXISTS(SELECT 1 FROM kabiro.project
              WHERE id=attempt.project_id AND (staging_preview->>'runtimeAttemptId')::uuid=attempt.id) END AS linked
          FROM kabiro.runtime_attempt attempt
          JOIN kabiro.substrate_provision isolated ON isolated.runtime_attempt_id=attempt.id
            AND isolated.kind IN ('staging','publication')
          WHERE attempt.id=${attemptID} AND attempt.atespace IS NOT NULL`;
        expect(saved?.["attempted_at"]).not.toBeNull();
        expect(saved).toMatchObject({
          workspace_id: null,
          change_id: null,
          verification_id: null,
          exact_kind: true,
          linked: true,
        });
      }
      if (method === rejected)
        throw new SubstrateRPCError("PermissionDenied", "owned rejected Create");
      const spec =
        kind === "AtespaceAccessPolicy"
          ? request["accessPolicy"]
          : kind === "ActorEgressPolicy"
            ? request["egressPolicy"]
            : request[`${kind[0]?.toLowerCase()}${kind.slice(1)}`];
      if (!spec) throw new Error("Missing owned native resource");
      const [clock] = await sql<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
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
      if (method === lose) {
        lose = undefined;
        throw new SubstrateRPCError("Unavailable", "owned lost native reply");
      }
      return structuredClone(value);
    }
    if (method === "ResumeActor") {
      resumes++;
      const actor = nativeActor.parse(objects.get("Actor"));
      if (resumeFailure) {
        await beforeResumeFailure?.(actor);
        objects.set("Actor", actor);
        throw resumeFailure;
      }
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      if (pauseResume) {
        actor.status = {
          state: "ACTOR_STATE_RESUMING",
          workerAssignment: { sandboxRuntime: f.config.runtime },
        };
        objects.set("Actor", actor);
        pauseResume.entered();
        await pauseResume.released;
        pauseResume = undefined;
      }
      actor.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      objects.set("Actor", actor);
      return { actor };
    }
    if (method === "DeleteActor") {
      const actor = nativeActor.parse(objects.get("Actor"));
      expect(request["options"]).toEqual({
        uid: actor.metadata.uid,
        version: actor.metadata.version,
      });
      deletes++;
      objects.delete("Actor");
      return {};
    }
    throw new Error(`Unexpected owned native RPC ${method}`);
  };
  const editor: SubstrateCall = async (method, request) => {
    expect(method).not.toMatch(/^CreateAtespace/);
    return call(method, request);
  };
  const controller = (provisioner = call) =>
    createRuntimeController(f.database, f.hub, "owned-native-secret", {
      configuration: config,
      call: editor,
      provisionerCall: provisioner,
      forge: envForgejoClient(),
    });
  return {
    f,
    sql,
    config,
    revision,
    repo,
    forgeURL: forge.url.origin,
    spaces,
    creates,
    calls,
    controller,
    lose(method: string) {
      lose = method;
    },
    reject(method: string) {
      rejected = method;
    },
    failResume(error: Error, beforeThrow?: (actor: NativeActor) => void | Promise<void>) {
      resumeFailure = error;
      beforeResumeFailure = beforeThrow;
    },
    allowResume() {
      resumeFailure = undefined;
      beforeResumeFailure = undefined;
    },
    counts: () => ({ resumes, deletes }),
    holdResume() {
      const reached = Promise.withResolvers<void>();
      const released = Promise.withResolvers<void>();
      pauseResume = { entered: () => reached.resolve(), released: released.promise };
      return { reached: reached.promise, release: () => released.resolve() };
    },
    objects(attemptID: string) {
      const value = spaces.get(`fa-${attemptID.replaceAll("-", "")}`);
      if (!value) throw new Error("Missing owned Actor scope");
      return value;
    },
    async dispose() {
      await forge.stop(true);
      const attempts = await sql<{ id: string }[]>`
        SELECT runtime_attempt_id AS id FROM kabiro.substrate_provision WHERE project_id=${f.projectID} AND kind IN ('staging','publication')`;
      for (const attempt of attempts) {
        f.hub.revoke(attempt.id);
        await removeRuntimeRepository(attempt.id);
      }
      await f.dispose();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function withIsolated<T>(fn: (owned: IsolatedFixture) => Promise<T>) {
  const owned = await isolatedFixture();
  try {
    return await fn(owned);
  } finally {
    await owned.dispose();
  }
}

const rpcFacts = (owned: IsolatedFixture, attemptID: string) =>
  owned.sql`SELECT id AS scope_id, v->>'state' AS state, NULLIF(v->'outcome', 'null'::jsonb) AS result,
    v->>'completedAt' AS completed_at, v AS payload
    FROM kabiro.runtime_attempt, jsonb_each(COALESCE(meta->'actorRpcs', '{}'::jsonb)) AS rpc(k, v)
    WHERE id=${attemptID}
    ORDER BY v->>'action', v->>'originKey'`;

const provisions = (owned: IsolatedFixture, attemptID: string) =>
  owned.sql`SELECT * FROM kabiro.substrate_provision WHERE runtime_attempt_id=${attemptID}`;

const previewAttemptID = async (owned: IsolatedFixture) =>
  (
    await owned.sql`SELECT (staging_preview->>'runtimeAttemptId')::uuid AS runtime_attempt_id FROM kabiro.project WHERE id=${owned.f.projectID}`
  )[0]?.["runtime_attempt_id"];

const expectNoLegacyTables = async (owned: IsolatedFixture) =>
  expect([
    ...(await owned.sql`SELECT to_regclass('kabiro.workspace_source') AS source, to_regclass('kabiro.kabirobox_worker') AS worker`),
  ]).toEqual([{ source: null, worker: null }]);

const parentConnectReq = (attemptID: string, actorUID: string) =>
  new Request("https://kabiro.test/internal/runtime-connect", {
    headers: {
      authorization: `Bearer ${runtimeConnectorTokens("owned-native-secret", attemptID, 1).parent}`,
      "x-kabiro-runtime-attempt": attemptID,
      "x-kabiro-runtime-generation": "1",
      "x-kabiro-connector-role": "parent",
      "x-kabiro-runtime-actor-uid": actorUID,
    },
  });

test(
  "native Staging initial Resume capacity refusal projects failure without replay or replacing its Actor",
  () =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const runtime = owned.controller();
      const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      const refusal = new SubstrateRPCError("ResourceExhausted", "owned worker capacity exhausted");
      owned.failResume(refusal);
      await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toBe(refusal);
      expect(await runtime.get(attemptID)).toMatchObject({
        id: attemptID,
        state: "failed",
        failure: expect.stringContaining("capacity"),
      });
      const actor = nativeActor.parse(owned.objects(attemptID).get("Actor"));
      expect(actor.status).toEqual({ state: "ACTOR_STATE_SUSPENDED" });
      expect(actor.metadata.version).toBe("1");
      const intent = await provisions(owned, attemptID);
      const facts = await rpcFacts(owned, attemptID);
      expect(facts).toHaveLength(1);
      expect(facts[0]).toMatchObject({
        scope_id: attemptID,
        state: "attempted",
        result: null,
        payload: {
          action: "resume",
          originKey: "initial",
          actorUid: actor.metadata.uid,
          nativeVersion: "1",
          originCheckpoint: null,
        },
      });
      expect(facts[0]?.["payload"]?.["attemptedAt"]).toBeTruthy();
      expect(await runtime.ensureStaging(f.projectID, f.userID)).toMatchObject({
        id: attemptID,
        state: "failed",
      });
      expect(await provisions(owned, attemptID)).toEqual(intent);
      expect(await rpcFacts(owned, attemptID)).toEqual(facts);
      expect(
        await sql`SELECT * FROM kabiro.runtime_attempt WHERE (meta->>'computeWaitReason') IS NOT NULL`,
      ).toHaveLength(0);
      expect(owned.creates.get("Actor")).toBe(1);
      expect(owned.counts()).toEqual({ resumes: 1, deletes: 0 });
      expect((await runtime.stop(attemptID))?.state).toBe("stopped");
      owned.allowResume();
      const successor = await runtime.ensureStaging(f.projectID, f.userID);
      expect(successor).toMatchObject({
        id: runtimeIdentity(substrateStagingOwner(f.projectID), 2).attemptID,
        state: "starting",
      });
      expect(successor?.native?.actorUID).not.toBe(actor.metadata.uid);
      expect(owned.counts()).toEqual({ resumes: 2, deletes: 1 });
      expect(await provisions(owned, attemptID)).toEqual(intent);
      expect(await rpcFacts(owned, attemptID)).toEqual(facts);
    }),
  60_000,
);

test.each([
  "transport",
  "unavailable",
  "capacity message without status",
  "lost independent observation",
  "foreign Actor",
  "advanced version",
  "newer retained observation",
  "worker assignment",
  "assigned node",
  "assigned generation",
  "snapshot",
  "Source tag",
  "revoked Project authority",
  "Stop intent",
  "ready",
] as const)(
  "native Staging does not infer a confirmed capacity refusal from %s",
  (scenario) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const runtime = owned.controller();
      const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      const failure =
        scenario === "transport"
          ? new Error("owned lost Resume reply")
          : scenario === "unavailable"
            ? new SubstrateRPCError("Unavailable", "owned lost Resume reply")
            : scenario === "capacity message without status"
              ? new Error("ResourceExhausted: owned worker capacity exhausted")
              : new SubstrateRPCError("ResourceExhausted", "owned worker capacity exhausted");
      owned.failResume(failure, async (actor) => {
        if (scenario === "lost independent observation") owned.lose("GetActor");
        if (scenario === "foreign Actor") actor.metadata.uid = uid();
        if (scenario === "advanced version") actor.metadata.version = "2";
        if (scenario === "newer retained observation") {
          const observed = structuredClone(actor);
          observed.metadata.version = "2";
          observed.status = {
            state: "ACTOR_STATE_RESUMING",
            workerAssignment: { sandboxRuntime: f.config.runtime },
          };
          await sql`UPDATE kabiro.runtime_attempt SET observation=${JSON.stringify(observed)}::jsonb WHERE id=${attemptID}`;
        }
        if (scenario === "worker assignment")
          actor.status.workerAssignment = { sandboxRuntime: f.config.runtime };
        if (scenario === "assigned node") actor.status.assignedNode = "owned-node";
        if (scenario === "assigned generation") actor.status.lastAssignedGeneration = 1;
        if (scenario === "snapshot") actor.status.snapshots = [{ uuid: uid() }];
        if (scenario === "Source tag") actor.sourceTag = { snapshot: uid() };
        if (scenario === "revoked Project authority")
          await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        if (scenario === "Stop intent")
          await sql`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now() WHERE id=${attemptID}`;
        if (scenario === "ready")
          await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${attemptID}`;
      });
      await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toBe(failure);
      const state =
        scenario === "Stop intent" ? "stopping" : scenario === "ready" ? "ready" : "starting";
      const [attempt] =
        await sql`SELECT state,failure FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
      expect(attempt).toEqual({ state, failure: null });
      const facts = await rpcFacts(owned, attemptID);
      expect(facts).toHaveLength(1);
      expect(facts[0]?.["result"]).toBeNull();
      expect(facts[0]?.["payload"]?.["attemptedAt"]).toBeTruthy();
      if (
        ![
          "foreign Actor",
          "newer retained observation",
          "Source tag",
          "revoked Project authority",
          "Stop intent",
        ].includes(scenario)
      ) {
        expect(await runtime.ensureStaging(f.projectID, f.userID)).toMatchObject({
          id: attemptID,
          state,
          failure: null,
        });
        expect(await rpcFacts(owned, attemptID)).toEqual(facts);
      }
      expect(
        await sql`SELECT * FROM kabiro.runtime_attempt WHERE (meta->>'computeWaitReason') IS NOT NULL`,
      ).toHaveLength(0);
      expect(owned.creates.get("Actor")).toBe(1);
      expect(owned.counts()).toEqual({ resumes: 1, deletes: 0 });
    }),
  60_000,
);

test("native cold Parent handshake is admitted while its original Resume waits for the control wakeup", () =>
  withIsolated(async (owned) => {
    const { f } = owned;
    const runtime = owned.controller();
    const held = owned.holdResume();
    const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
    const started = runtime.ensureStaging(f.projectID, f.userID);
    let authorization: Promise<boolean> | undefined;
    try {
      await held.reached;
      const actor = nativeActor.parse(owned.objects(attemptID).get("Actor"));
      const request = parentConnectReq(attemptID, actor.metadata.uid);
      expect(f.hub.authorize(request, hashConnectorToken)).not.toBeNull();
      authorization = runtime.authorizeConnector(request);
      expect(
        await Promise.race([
          authorization,
          Bun.sleep(300).then(() => "blocked-by-resume" as const),
        ]),
      ).toBe(true);
    } finally {
      held.release();
      await started;
      await authorization;
    }
  }));

test.each([
  "foreign Actor UID",
  "revoked Project authority",
  "new Stop intent",
  "checkpoint without original Resume dispatch",
  "foreign checkpoint without matching Resume",
] as const)(
  "native cold Parent handshake rejects %s without waiting for its held Resume or replaying RPCs",
  (scenario) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const runtime = owned.controller();
      const held = owned.holdResume();
      const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      const started = runtime.ensureStaging(f.projectID, f.userID);
      let originalActor: ReturnType<typeof nativeActor.parse> | undefined;
      let authorization: Promise<boolean> | undefined;
      let restoreCheckpoint = false;
      const authorize = (req: Request) => {
        authorization = runtime.authorizeConnector(req);
        return Promise.race([
          authorization,
          Bun.sleep(300).then(() => "blocked-by-resume" as const),
        ]);
      };
      const binding = () =>
        sql`SELECT atespace,meta->>'actorName' AS actor,NULLIF(meta->'bindingIntent', 'null'::jsonb) AS intent,actor_uid,meta->>'createAttemptedAt' AS attempted_at,COALESCE((meta->>'createRejected')::boolean, false) AS rejected,delete_intended_at,deleted_at,observation,NULLIF(meta->'checkpoint', 'null'::jsonb) AS checkpoint FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
      const facts = () =>
        sql`SELECT id AS scope_id, v->>'state' AS state, NULLIF(v->'outcome', 'null'::jsonb) AS result,
          v->>'completedAt' AS completed_at, v AS payload
          FROM kabiro.runtime_attempt, jsonb_each(COALESCE(meta->'actorRpcs', '{}'::jsonb)) AS rpc(k, v)
          WHERE id=${attemptID} ORDER BY v->>'action', v->>'originKey'`;
      const source = () => sql.begin((tx) => substrateIsolatedSourceIn(tx, attemptID));
      const mutations = () => owned.calls.filter((m) => !m.startsWith("Get"));
      try {
        await held.reached;
        originalActor = nativeActor.parse(owned.objects(attemptID).get("Actor"));
        expect(originalActor.status.state).toBe("ACTOR_STATE_RESUMING");
        expect(originalActor.metadata.version).toBe("2");
        const request = parentConnectReq(attemptID, originalActor.metadata.uid);
        expect(await source()).toBe(`file://${owned.repo}`);
        expect(await sql.begin((tx) => substrateIsolatedPrincipalIn(tx, attemptID))).toBe(f.userID);
        expect(f.hub.authorize(request, hashConnectorToken)).not.toBeNull();
        expect(await authorize(request)).toBe(true);
        const originalBinding = await binding();
        expect(originalBinding).toHaveLength(1);
        const expectedBinding = [...originalBinding];
        expect(originalBinding[0]).toMatchObject({
          actor_uid: originalActor.metadata.uid,
          checkpoint: null,
          observation: originalActor,
        });
        const originalFacts = await facts();
        expect(originalFacts).toHaveLength(1);
        expect(originalFacts[0]).toMatchObject({
          scope_id: attemptID,
          state: "attempted",
          result: null,
          completed_at: null,
          payload: {
            action: "resume",
            originKey: "initial",
            actorUid: originalActor.metadata.uid,
            nativeVersion: "1",
            originCheckpoint: null,
          },
        });
        expect(originalFacts[0]?.["payload"]?.["attemptedAt"]).toBeTruthy();
        const originalCreates = new Map(owned.creates);
        const originalMutations = mutations();
        expect(owned.creates.get("Actor")).toBe(1);
        expect(owned.counts()).toEqual({ resumes: 1, deletes: 0 });
        const actor = structuredClone(originalActor);
        if (scenario === "foreign Actor UID") {
          const unbound = new Request(request);
          unbound.headers.set("x-kabiro-runtime-actor-uid", uid());
          expect(f.hub.authorize(unbound, hashConnectorToken)).toBeNull();
          expect(await authorize(unbound)).toBe(false);
          actor.metadata.uid = uid();
          owned.objects(attemptID).set("Actor", actor);
        } else if (scenario === "revoked Project authority") {
          await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
          await expect(source()).rejects.toThrow("Project not found");
        } else if (scenario === "new Stop intent") {
          await sql`UPDATE kabiro.runtime_attempt SET state='stopping',stop_intended_at=now(),updated_at=now() WHERE id=${attemptID} AND stop_intended_at IS NULL`;
          await expect(source()).rejects.toThrow("Current native isolated Source grant");
        } else {
          const uuid = uid();
          const checkpoint = nativeSnapshot.parse({
            uuid,
            generation: 1,
            owner: "SNAPSHOT_OWNER_ACTOR",
            fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
            actorTemplateUid: originalBinding[0]?.["intent"].templateUID,
            sandboxRuntime: f.config.runtime,
            durableSnapshot: {
              state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
              object: {
                snapshotUri: `s3://owned/atespaces/${actor.metadata.atespace}/actors/${actor.metadata.uid}/snapshots/${uuid}`,
              },
            },
          });
          actor.metadata.version = String(BigInt(actor.metadata.version) + 1n);
          actor.status.lastAssignedGeneration = checkpoint.generation;
          actor.status.snapshots = [checkpoint];
          owned.objects(attemptID).set("Actor", actor);
          if (scenario === "checkpoint without original Resume dispatch") {
            await sql`UPDATE kabiro.runtime_attempt SET meta=meta || jsonb_build_object('checkpoint',${JSON.stringify(checkpoint)}::jsonb) WHERE id=${attemptID}`;
            restoreCheckpoint = true;
            expectedBinding[0] = { ...originalBinding[0], checkpoint };
            expect(await source()).toBe(`file://${owned.repo}`);
          }
          expect(
            await sql`SELECT v->>'originKey' AS origin_key
              FROM kabiro.runtime_attempt, jsonb_each(COALESCE(meta->'actorRpcs', '{}'::jsonb)) AS rpc(k, v)
              WHERE id=${attemptID}
                AND v->>'action'='resume' AND v->>'originKey'=${checkpoint.uuid}`,
          ).toHaveLength(0);
        }
        const attemptBefore = await sql`SELECT * FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
        const nativeBefore = structuredClone(owned.objects(attemptID));
        expect(f.hub.authorize(request, hashConnectorToken)).not.toBeNull();
        expect(await authorize(request)).toBe(false);
        expect([...(await binding())]).toEqual(expectedBinding);
        expect(await facts()).toEqual(originalFacts);
        expect(await sql`SELECT * FROM kabiro.runtime_attempt WHERE id=${attemptID}`).toEqual(
          attemptBefore,
        );
        expect(owned.objects(attemptID)).toEqual(nativeBefore);
        expect(owned.creates).toEqual(originalCreates);
        expect(mutations()).toEqual(originalMutations);
        expect(owned.counts()).toEqual({ resumes: 1, deletes: 0 });
        if (scenario === "new Stop intent") {
          expect(attemptBefore[0]?.["state"]).toBe("stopping");
          expect(attemptBefore[0]?.["stop_intended_at"]).not.toBeNull();
        }
      } finally {
        if (originalActor) owned.objects(attemptID).set("Actor", originalActor);
        try {
          if (restoreCheckpoint)
            await sql`UPDATE kabiro.runtime_attempt SET meta=meta - 'checkpoint' WHERE id=${attemptID}`;
        } finally {
          held.release();
          await Promise.all([started, authorization]);
        }
      }
    }),
  60_000,
);

test(
  "native initial Staging retains original creates, serves only its bootstrap Source and starts a new generation only after UID-confirmed Stop",
  () =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const runtime = owned.controller();
      const attemptID = runtimeIdentity(substrateStagingOwner(f.projectID), 1).attemptID;
      const workspaces = await sql`SELECT * FROM kabiro.development_workspace`;
      const registryCA =
        "-----BEGIN CERTIFICATE-----\nowned-extra-registry-ca\n-----END CERTIFICATE-----\n";
      const registryCAFile = join(owned.repo, "../registry-ca.pem");
      await writeFile(registryCAFile, registryCA);
      await withEnv({ KABIRO_REGISTRY_CA_FILE: registryCAFile }, async () => {
        await expect(runtime.ensureStaging(f.projectID, uid())).rejects.toThrow();
        expect(owned.creates.size).toBe(0);
        owned.lose("CreateAtespace");
        await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toThrow(
          "owned lost native reply",
        );
        await writeFile(
          join(owned.repo, nativeProjectTemplate.path),
          "{uncommitted invalid template",
        );
        owned.lose("CreateActor");
        await expect(runtime.ensureStaging(f.projectID, f.userID)).rejects.toThrow(
          "owned lost native reply",
        );
        const started = await runtime.ensureStaging(f.projectID, f.userID);
        expect(started).toMatchObject({
          id: attemptID,
          revision: owned.revision,
          state: "starting",
          runtimeKind: "staging",
          workspaceId: null,
          changeId: null,
        });
        expect(started?.native?.state).toBe("ACTOR_STATE_RUNNING");
        expect(await sql.begin((tx) => substrateIsolatedPrincipalIn(tx, attemptID))).toBe(f.userID);
        await expect(
          sql.begin((tx) => substrateIsolatedPrincipalIn(tx, f.attemptID)),
        ).rejects.toThrow("isolated execution principal is unavailable");
        expect(owned.creates.get("Actor")).toBe(1);
        expect(owned.creates.get("Atespace")).toBe(1);
        expect(owned.counts().resumes).toBe(1);
        const source = () => sql.begin((tx) => substrateIsolatedSourceIn(tx, attemptID));
        expect(await source()).toBe(`file://${owned.repo}`);
        await sql`DELETE FROM kabiro.project_membership WHERE project_id=${f.projectID} AND user_id=${f.userID}`;
        await expect(source()).rejects.toThrow();
        await sql`INSERT INTO kabiro.project_membership(project_id,user_id,role,updated_by) VALUES(${f.projectID},${f.userID},'developer',${f.userID})`;
        const [intent] =
          await sql`SELECT intent FROM kabiro.substrate_provision WHERE runtime_attempt_id=${attemptID}`;
        expect(intent?.["intent"].projectTemplate).toEqual(nativeProjectTemplate);
        const objects = owned.objects(attemptID);
        const originalImage = owned.config.workloadImage;
        owned.config.workloadImage = `registry.test/native@sha256:${"b".repeat(64)}`;
        expect((await owned.controller().get(attemptID))?.native?.actorUID).toBe(
          nativeActor.parse(objects.get("Actor")).metadata.uid,
        );
        const originalTemplate = objects.get("ActorTemplate");
        if (!originalTemplate) throw new Error("Original native template is missing");
        const bootstrap = JSON.parse(
          (originalTemplate["containers"] as { env: { value: string }[] }[])[0]?.env[0]?.value ??
            "null",
        );
        const kabiroCA = await Bun.file(owned.config.kabiroCAFile ?? "").text();
        expect(bootstrap.kabiroCA).toBe(`${kabiroCA.trimEnd()}\n${registryCA}`);
        expect((originalTemplate["containers"] as { image: string }[])[0]?.image).toBe(
          originalImage,
        );
        expect((await runtime.ensureStaging(f.projectID, f.userID))?.id).toBe(attemptID);
        expect(owned.counts().resumes).toBe(1);
        expect((await runtime.stop(attemptID))?.state).toBe("stopped");
        await expect(
          sql.begin((tx) => substrateIsolatedPrincipalIn(tx, attemptID)),
        ).rejects.toThrow("isolated execution principal is unavailable");
        expect(owned.counts().deletes).toBe(1);
        const successorID = runtimeIdentity(substrateStagingOwner(f.projectID), 2).attemptID;
        expect((await owned.controller().ensureStaging(f.projectID, f.userID))?.id).toBe(
          successorID,
        );
        expect(owned.creates.get("Actor")).toBe(2);
        expect(
          (
            await sql`SELECT intent FROM kabiro.substrate_provision WHERE runtime_attempt_id=${attemptID}`
          )[0],
        ).toEqual(intent);
        expect(await sql`SELECT * FROM kabiro.development_workspace`).toEqual(workspaces);
        await expectNoLegacyTables(owned);
      });
    }),
  60_000,
);

test(
  "native publication binds one exact Forgejo job, publishes through admitted HTTPS and receives no Project environment or Source writer",
  () =>
    withIsolated(async (owned) => {
      const { f, sql, revision } = owned;
      const [publicationID, releaseID, runnerUUID] = [uid(), uid(), uid()];
      const attemptID = runtimeIdentity(publicationID, 1).attemptID;
      const repository = `${owned.forgeURL}/${process.env["KABIRO_FORGEJO_OWNER"]}/publication.git`;
      await withEnv(
        {
          KABIRO_FORGEJO_API_URL: `${owned.forgeURL}/api/v1/`,
          KABIRO_FORGEJO_PUBLIC_URL: "https://git.native.test",
        },
        async () => {
          await sql`UPDATE kabiro.project SET repository_url=${repository} WHERE id=${f.projectID}`;
          const publicationCommandID = uid();
          await sql`INSERT INTO kabiro.project_release(id,project_id,command_id,version,commit_sha,notes,state,attempt,created_by)
          VALUES(${releaseID},${f.projectID},${uid()},'1.2.3',${revision},'Owned controller fixture','running',
            ${JSON.stringify({
              id: publicationID,
              releaseId: releaseID,
              commandId: publicationCommandID,
              ordinal: 1,
              state: "running",
              dispatchIntendedAt: new Date().toISOString(),
              runId: 1,
              runnerId: null,
              runnerUuid: runnerUUID,
              runnerToken: "owned-private-publication-token",
              jobHandle: "owned-original-publication-job",
              runtimeAttemptId: null,
              cleanedAt: null,
              completedAt: null,
              updatedAt: new Date().toISOString(),
            })}::jsonb,${f.userID})`;
          const runtime = owned.controller();
          await expect(runtime.startPublication(publicationID, uid())).rejects.toThrow();
          expect(owned.creates.size).toBe(0);
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "http://git.native.test";
          await expect(runtime.startPublication(publicationID, f.userID)).rejects.toThrow("TLS");
          expect(owned.creates.size).toBe(0);
          process.env["KABIRO_FORGEJO_PUBLIC_URL"] = "https://git.native.test";
          owned.lose("CreateActor");
          await expect(runtime.startPublication(publicationID, f.userID)).rejects.toThrow(
            "owned lost native reply",
          );
          expect(await runtime.startPublication(publicationID, f.userID)).toMatchObject({
            id: attemptID,
            revision,
            state: "starting",
            runtimeKind: "publication",
            workspaceId: null,
            changeId: null,
          });
          expect(await sql.begin((tx) => substrateIsolatedPrincipalIn(tx, attemptID))).toBe(
            f.userID,
          );
          expect(owned.creates.get("Actor")).toBe(1);
          expect(owned.counts().resumes).toBe(1);
          const template = owned.objects(attemptID).get("ActorTemplate");
          if (!template) throw new Error("Original publication template is missing");
          const bootstrap = JSON.parse(
            (template["containers"] as { env: { name: string; value: string }[] }[])[0]?.env[0]
              ?.value ?? "null",
          );
          expect(bootstrap.assignment.processes).toHaveLength(1);
          expect(bootstrap.assignment.processes[0].env).toMatchObject({
            KABIRO_RUNNER_HANDLE: "owned-original-publication-job",
            KABIRO_RELEASE_CREDENTIAL_URL: `https://kabiro.test/internal/releases/${publicationID}/credentials`,
            KABIRO_RELEASE_REGISTRY_URL: "https://git.native.test",
          });
          expect(bootstrap.assignment.processes[0].env.KABIRO_RUNNER_CONFIG).toContain(runnerUUID);
          const [environment] = await sql`
          SELECT meta#>>'{environmentIntent,environment}' AS environment,
            (meta#>>'{environmentIntent,version}')::float8 AS version,meta#>>'{environmentIntent,secretKey}' AS "secretKey"
          FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
          expect(environment).toEqual({ environment: "development", version: 0, secretKey: null });
          const [provision] =
            await sql`SELECT intent FROM kabiro.substrate_provision WHERE runtime_attempt_id=${attemptID}`;
          expect(provision?.["intent"].projectTemplate).toEqual(nativeProjectTemplate);
          expect(JSON.stringify(provision)).not.toContain("owned-private-publication-token");
          expect(JSON.stringify(provision)).not.toContain("parentToken");
          expect(await sql.begin((tx) => substrateIsolatedSourceIn(tx, attemptID))).toBe(
            repository,
          );
          const expired = owned.controller(async () => {
            throw new SubstrateRPCError("Unauthenticated", "expired provisioner");
          });
          expect((await expired.startPublication(publicationID, f.userID))?.id).toBe(attemptID);
          expect(owned.counts().resumes).toBe(1);
          await sql`UPDATE kabiro.project_release SET attempt = attempt || '{"state":"succeeded"}'::jsonb WHERE attempt->>'id'=${publicationID}`;
          await expect(
            sql.begin((tx) => substrateIsolatedSourceIn(tx, attemptID)),
          ).rejects.toThrow();
          expect((await runtime.stop(attemptID))?.state).toBe("stopped");
          expect(owned.counts().deletes).toBe(1);
          await expectNoLegacyTables(owned);
        },
      );
    }),
  60_000,
);

test.each(["missing", "pending", "passed", "capacity-refused", "unknown-resume"] as const)(
  "native promotion rechecks independent review %s and retains the previous Preview until Connector readiness",
  (scenario) =>
    withIsolated(async (owned) => {
      const { f, sql } = owned;
      const reviewState =
        scenario === "capacity-refused" || scenario === "unknown-resume" ? "passed" : scenario;
      const runtime = owned.controller();
      const original = await runtime.ensureStaging(f.projectID, f.userID);
      if (!original) throw new Error("Original owned Staging is missing");
      const [promotionID, verificationID, approvalID, reviewID] = [uid(), uid(), uid(), uid()];
      await sql`UPDATE kabiro.change SET state='delivering' WHERE id=${f.changeID}`;
      await sql`INSERT INTO kabiro.verification(id,change_id,commit_sha,pull_request_number,state,action_run_id,created_by,completed_at)
        VALUES(${verificationID},${f.changeID},${owned.revision},1,'succeeded',1,${f.userID},now())`;
      if (reviewState !== "missing") {
        await sql`INSERT INTO kabiro.candidate_review(id,verification_id,change_id,commit_sha,base_sha,created_by,state,result,completed_at)
          VALUES(${reviewID},${verificationID},${f.changeID},${owned.revision},${"a".repeat(40)},${f.userID},${reviewState},
            ${reviewState === "passed" ? '{"verdict":"passed"}' : null}::jsonb,
            CASE WHEN ${reviewState === "passed"} THEN now() ELSE NULL END)`;
      }
      await sql`UPDATE kabiro.change
        SET delivery_approvals = delivery_approvals || ${JSON.stringify([
          {
            id: approvalID,
            verificationId: verificationID,
            commitSha: owned.revision,
            approvedBy: f.userID,
            approvedAt: new Date().toISOString(),
            candidateReviewId: reviewState === "missing" ? null : reviewID,
            monitoringIncidentId: null,
            monitoringPolicyId: null,
          },
        ])}::jsonb,
          meta = meta || jsonb_build_object(
            'merge',
            jsonb_build_object(
              'id', ${uid()}::text,
              'state', 'succeeded',
              'approvalId', ${approvalID}::text,
              'commitSha', ${owned.revision}::text,
              'baseSha', ${"a".repeat(40)}::text,
              'pullRequestNumber', 1,
              'mergeSha', ${owned.revision}::text,
              'error', NULL::text,
              'createdBy', ${f.userID}::text,
              'createdAt', now()::text,
              'updatedAt', now()::text,
              'completedAt', now()::text
            )
          )
        WHERE id=${f.changeID}`;
      const now = new Date().toISOString();
      await sql`UPDATE kabiro.change
        SET staging_promotions = staging_promotions || ${JSON.stringify([
          {
            id: promotionID,
            ordinal: 1,
            commitSha: owned.revision,
            previousRuntimeAttemptId: original.id,
            replacementRuntimeAttemptId: null,
            supersedesId: null,
            retryCommandId: null,
            state: "pending",
            lastError: null,
            activeKey: `delivery.promotion:${f.projectID}`,
            idempotencyKey: `delivery.promotion:${f.changeID}:1`,
            createdBy: f.userID,
            requestedAt: now,
            updatedAt: now,
            completedAt: null,
          },
        ])}::jsonb
        WHERE id=${f.changeID}`;
      const before = owned.creates.get("Actor");
      if (reviewState !== "passed") {
        await expect(runtime.startStagingReplacement(promotionID, f.userID)).rejects.toThrow(
          "approved exact-commit",
        );
        expect(owned.creates.get("Actor")).toBe(before);
        expect(await previewAttemptID(owned)).toBe(original.id);
        return;
      }
      let retiredBranches = 0;
      let replacementStarts = 0;
      const promote = createDeliveryPromotion(
        f.database,
        {
          ...runtime,
          async startStagingReplacement(id, userID) {
            replacementStarts++;
            return runtime.startStagingReplacement(id, userID);
          },
        },
        { deleteRunner: async () => {} },
        async () => {
          retiredBranches++;
        },
      );
      const change = {
        id: f.changeID,
        projectID: f.projectID,
        ticketID: f.ticketID,
        userID: f.userID,
        runtimeAttemptID: null,
      };
      if (scenario === "capacity-refused" || scenario === "unknown-resume") {
        const failure = new SubstrateRPCError(
          scenario === "capacity-refused" ? "ResourceExhausted" : "Unavailable",
          "owned Staging Resume failure",
        );
        owned.failResume(failure);
        await expect(promote(change, { owner: "owned", name: "staging" })).rejects.toBe(failure);
        const replacementID = runtimeIdentity(promotionID, 1).attemptID;
        const facts = await rpcFacts(owned, replacementID);
        const intent = await provisions(owned, replacementID);
        expect(await runtime.get(replacementID)).toMatchObject({
          state: scenario === "capacity-refused" ? "failed" : "starting",
          failure: scenario === "capacity-refused" ? expect.stringContaining("capacity") : null,
        });
        await promote(change, { owner: "owned", name: "staging" });
        const [promotion] = await sql`
          SELECT el->>'state' AS state, el->>'lastError' AS last_error,
            el->>'replacementRuntimeAttemptId' AS replacement_runtime_attempt_id
          FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el
          WHERE el->>'id'=${promotionID}`;
        expect(promotion).toEqual({
          state: scenario === "capacity-refused" ? "failed" : "starting",
          last_error:
            scenario === "capacity-refused" ? "Replacement Staging failed before readiness" : null,
          replacement_runtime_attempt_id: replacementID,
        });
        expect(await previewAttemptID(owned)).toBe(original.id);
        expect((await runtime.get(original.id))?.state).toBe("starting");
        expect(await rpcFacts(owned, replacementID)).toEqual(facts);
        expect(await provisions(owned, replacementID)).toEqual(intent);
        expect(replacementStarts).toBe(1);
        expect(retiredBranches).toBe(0);
        expect(owned.creates.get("Actor")).toBe(2);
        expect(owned.counts()).toEqual({ resumes: 2, deletes: 0 });
        const commandID = uid();
        const retry = () =>
          retryPromotion(
            f.database,
            f.changeID,
            f.userID,
            commandID,
            promotionID,
            async () => owned.revision,
          );
        await expect(retry()).rejects.toThrow("cleanup are confirmed");
        if (scenario === "capacity-refused") {
          const merge = await sql`
            SELECT meta->'merge' AS merge FROM kabiro.change WHERE id=${f.changeID}`;
          expect((await runtime.stop(replacementID))?.state).toBe("stopped");
          owned.allowResume();
          expect(await retry()).toBe(true);
          await promote(change, { owner: "owned", name: "staging" });
          const successor = await runtime.get(runtimeIdentity(commandID, 1).attemptID);
          expect(successor?.state).toBe("starting");
          expect(successor?.native?.actorUID).not.toBe(facts[0]?.["payload"]?.["actorUid"]);
          expect(replacementStarts).toBe(2);
          expect(owned.counts()).toEqual({ resumes: 3, deletes: 1 });
          expect(await rpcFacts(owned, replacementID)).toEqual(facts);
          expect(await provisions(owned, replacementID)).toEqual(intent);
          expect(
            await sql`SELECT meta->'merge' AS merge FROM kabiro.change WHERE id=${f.changeID}`,
          ).toEqual(merge);
        }
        return;
      }
      const replacement = await runtime.startStagingReplacement(promotionID, f.userID);
      if (!replacement) throw new Error("Native replacement is missing");
      expect(replacement.id).toBe(runtimeIdentity(promotionID, 1).attemptID);
      expect(replacement.state).toBe("starting");
      await promote(change, { owner: "owned", name: "staging" });
      expect(await previewAttemptID(owned)).toBe(original.id);
      await runtime.status(replacement.id, "ready");
      expect((await runtime.get(replacement.id))?.state).toBe("starting");
      f.hub.ready = () => true;
      f.hub.appChannels = () => ["app"];
      f.hub.processes = () => [{ name: "app", state: "running", output: "" }];
      await runtime.status(replacement.id, "ready");
      await promote(change, { owner: "owned", name: "staging" });
      expect(await previewAttemptID(owned)).toBe(replacement.id);
      expect(
        (
          await sql`SELECT el->>'state' AS state FROM kabiro.change, jsonb_array_elements(staging_promotions) AS el WHERE el->>'id'=${promotionID}`
        )[0]?.["state"],
      ).toBe("succeeded");
      expect(
        (await sql`SELECT state FROM kabiro.change WHERE id=${f.changeID}`)[0]?.["state"],
      ).toBe("delivered");
      expect((await runtime.get(original.id))?.state).toBe("stopped");
      expect(owned.counts().deletes).toBe(1);
      expect(retiredBranches).toBe(1);
      await expectNoLegacyTables(owned);
    }),
  60_000,
);
