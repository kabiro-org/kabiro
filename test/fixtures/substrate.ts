import { createHash } from "node:crypto";
import { chmod, lstat, rm } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import type { ServerWebSocket } from "bun";
import { and, eq, sql as expression } from "drizzle-orm";
import { z } from "zod";
import { createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { project, runtimeAttempt } from "#db/schema";
import { personalWorkspaceIdentity, ticketWorkspaceIdentity } from "#domain/digests";
import type { ProjectEnvironment } from "#domain/project";
import { canonicalRequirementContent } from "#domain/requirement";
import {
  runtimeIdentity,
  runtimeProjectEntryTokenV2,
  runtimeProjectParentBootstrapToken,
} from "#domain/runtime";
import {
  type NativeActor,
  nativeActor,
  nativeSnapshot,
  nativeTag,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import { createCodingRuntimeShutdown } from "../../apps/kabiro/src/agents/agent/runtime-lifecycle";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { createRuntimeController } from "../../apps/kabiro/src/coding/runtime/controller";
import { RuntimeHub, type RuntimeSocketData } from "../../apps/kabiro/src/coding/runtime/hub";
import {
  createSubstrateExecution,
  type SubstrateConfiguration,
  substrateActorSelector,
  substrateTemplateSHA256,
} from "../../apps/kabiro/src/coding/runtime/substrate";
import { renderSubstrateTemplate } from "../../apps/kabiro/src/coding/runtime/substrate-template";
import {
  type SubstrateInstallationConfiguration,
  substrateInstallationConfiguration,
} from "../../apps/kabiro/src/coding/runtime/substrate-workspaces";
import { envForgejoClient } from "./forge";
import { approveTicketRequirement, seedProjectGraph, uid, withEnv } from "./integration-helpers";
import { nativeProjectBootstrap } from "./native-project";
import { ownedPostgresServer, ownedTestDatabase } from "./postgres-server";

export { withEnv };

export const fixtureRuntime: SubstrateConfiguration["runtime"] = {
  sandboxClass: "gvisor",
  version: {
    schemaVersion: "v1",
    attributes: [
      { key: "architecture", value: "amd64" },
      { key: "sandbox_bundle_hash", value: `sha256:${"a".repeat(64)}` },
    ],
  },
};
export async function substrateFixture(
  sourceRevision = "a".repeat(40),
  kind: "personal" | "ticket" = "personal",
  appPort = 4300,
) {
  const inherited = process.env["KABIRO_TEST_POSTGRES"];
  const server = inherited ? undefined : await ownedPostgresServer();
  const identity = inherited ? JSON.parse(inherited) : server?.identity;
  if (!identity) throw new Error("Owned Substrate PostgreSQL identity is missing");
  const target = await ownedTestDatabase(identity, crypto.randomUUID()).catch(async (cause) => {
    await server?.dispose();
    throw cause;
  });
  const database = await withEnv({ DATABASE_URL: target.url }, () => createDatabase());
  const userID = uid(),
    projectID = uid();
  const ticketID = uid(),
    changeID = uid();
  const workspaceID =
    kind === "personal"
      ? personalWorkspaceIdentity(projectID, userID).workspaceID
      : ticketWorkspaceIdentity(changeID).workspaceID;
  const branch =
    kind === "personal" ? "main" : `kabiro/change-${changeID.replaceAll("-", "").slice(0, 12)}`;
  const attemptID = runtimeIdentity(workspaceID, 1).attemptID;
  const atespace = `proj-${projectID.replaceAll("-", "")}`,
    name = `runtime-${attemptID.replaceAll("-", "")}`;
  await database.client.begin(async (sql) => {
    await seedProjectGraph(sql, {
      userId: userID,
      userName: "Native fixture",
      email: `${userID}@kabiro.local`,
      projectId: projectID,
      projectSlug: `native-${projectID}`,
      projectName: "Native fixture",
      repositoryUrl: "https://example.invalid/fixture.git",
      membership: { role: "developer", manageProject: false },
      ...(kind === "ticket"
        ? { ticket: { id: ticketID, title: "Owned native Ticket fence" } }
        : {}),
    });
    if (kind === "ticket") {
      // Controlled controller-test data only, never a human approval or live acceptance receipt.
      const content = canonicalRequirementContent({
        summary: "Owned native Ticket fence fixture",
        acceptanceCriteria: ["Stale Source writers are rejected"],
        nonGoals: [],
      });
      const revisionID = await approveTicketRequirement(sql, ticketID, userID, content);
      await sql`INSERT INTO kabiro.change(id,project_id,ticket_id,approved_requirement_revision_id,branch_name,base_sha,state,created_by)
        VALUES(${changeID},${projectID},${ticketID},${revisionID},${branch},${sourceRevision},'active',${userID})`;
    }
    await sql`INSERT INTO kabiro.development_workspace(id,project_id,kind,owner_user_id,ticket_id,change_id,source_branch,source_revision,created_by) VALUES(${workspaceID},${projectID},${kind},${kind === "personal" ? userID : null},${kind === "ticket" ? ticketID : null},${kind === "ticket" ? changeID : null},${branch},${sourceRevision},${userID})`;
  });
  const metadata = (n: string, uid: string, space?: string) => ({
    name: n,
    uid,
    version: "1",
    createTime: new Date().toISOString(),
    ...(space ? { atespace: space } : {}),
  });
  const space = { metadata: metadata(atespace, crypto.randomUUID()) };
  const template = {
    metadata: metadata("runtime", crypto.randomUUID(), atespace),
    snapshotConfig: {
      preferredFidelity: "SNAPSHOT_FIDELITY_ROOTFS",
      goldenSnapshotConfig: { mode: "GOLDEN_SNAPSHOT_MODE_DISABLED" },
    },
  };
  const config: SubstrateConfiguration = {
    deployment: "owned-test",
    database: new URL(target.url).pathname.slice(1),
    projectID,
    workspaceID,
    generation: 1,
    connection: {
      bridge: "/unused-injected-bridge",
      endpoint: "127.0.0.1:1",
      serverName: "api.ate-system.svc",
      caFile: "/unused/ca",
      tokenFile: "/unused/token",
    },
    connectorURL: "wss://kabiro.test/internal/runtime-connect",
    atespaceUID: space.metadata.uid,
    templateUID: template.metadata.uid,
    templateVersion: "1",
    templateSHA256: substrateTemplateSHA256(template),
    profile: "nightly-20261109-975fb172241c",
    runtime: structuredClone(fixtureRuntime),
  };
  const actor = (uid = crypto.randomUUID()) =>
    nativeActor.parse({
      metadata: metadata(name, uid, atespace),
      actorTemplate: { atespace, name: "runtime" },
      workerSelector: {
        matchLabels:
          config.workerSelector ?? substrateActorSelector("owned-native-secret", attemptID),
      },
      status: { state: "ACTOR_STATE_SUSPENDED" },
    });
  async function createdActor() {
    // Simulated native creation shares the dispatch fact's database clock.
    // Host/VM clock skew must not make a new Actor appear pre-existing.
    const [clock] = await database.client<{ createdAt: string }[]>`
      SELECT clock_timestamp()::text AS "createdAt"`;
    if (!clock) throw Error("Owned native fixture clock is unavailable");
    const created = actor();
    created.metadata.createTime = new Date(clock.createdAt).toISOString();
    return created;
  }
  let controller: ReturnType<typeof createRuntimeController> | undefined;
  const hub = new RuntimeHub(async (id, phase, error) => {
    await controller?.status(id, phase, error);
  });
  const forge = {
    KABIRO_BROWSER_TOOLS_IMAGE: `example.invalid/owned-browser@sha256:${"d".repeat(64)}`,
    KABIRO_FORGEJO_API_URL: "http://127.0.0.1:1/api/v1",
    KABIRO_FORGEJO_TOKEN: "owned-mocked-forge-token",
    KABIRO_FORGEJO_OWNER: "owned-runtime-fixture",
  };
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(forge)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return {
    database,
    config,
    space,
    template,
    actor,
    createdActor,
    userID,
    projectID,
    workspaceID,
    kind,
    branch,
    changeID,
    ticketID,
    attemptID,
    atespace,
    hub,
    execution(call?: SubstrateCall) {
      return createSubstrateExecution(
        database,
        hub,
        "owned-native-secret",
        config,
        createCodingRuntimeShutdown(database, hub),
        call,
      );
    },
    async controller(call: SubstrateCall) {
      // Controller tests begin with positively observed native provisioning,
      // not an alternate production constructor for prepared Actors. Tests of
      // provisioning itself use the ordinary empty-owner fixture.
      const workerSelector = {
        ...substrateActorSelector("owned-native-secret", attemptID),
        "kabiro.runtime/profile": config.profile,
        "kabiro.dev/deployment": "owned",
      };
      config.workerSelector = workerSelector;
      const installation: SubstrateInstallationConfiguration = {
        deployment: config.deployment,
        database: config.database,
        connection: config.connection,
        provisioner: { ...config.connection, tokenFile: "/unused/owner-token" },
        editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
        connectorURL: config.connectorURL,
        kabiroCAFile: "/unused/kabiro-ca.pem",
        workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
        profile: config.profile,
        runtime: config.runtime,
        workerSelector,
        egressHosts: config.egressHosts ?? [],
        ...(config.resources ? { resources: config.resources } : {}),
      };
      const policy = {
        metadata: metadata("default", crypto.randomUUID()),
        bindings: [{ role: "editor", members: [installation.editorPrincipal] }],
      };
      const intent = {
        configuration: { ...installation, projectID },
        revision: sourceRevision,
        repositoryURL: "https://example.invalid/fixture.git",
        branch,
        actorTemplatePath: ".kabiro/actor-template.json",
        templateSHA256: config.templateSHA256,
        environment: config.environment ?? { version: 0, secretKey: null },
        systemContract: {
          version: 1,
          primaryApp: "web",
          apps: [
            {
              id: "web",
              label: "Owned",
              command: ["node", "server.mjs"],
              port: appPort,
              healthPath: "/",
            },
          ],
        },
      };
      // Real provisioning retains metadata only, never credential-bearing bootstrap env.
      await database.client`INSERT INTO kabiro.runtime_attempt(
        id,project_id,workspace_id,change_id,generation,revision,state,created_by,provision_intent,provision_resources)
        VALUES(${attemptID},${projectID},${workspaceID},${kind === "ticket" ? changeID : null},1,${sourceRevision},'provisioning',${userID},
          ${JSON.stringify(intent)}::text::jsonb,
          ${JSON.stringify({
            atespace: { attemptedAt: space.metadata.createTime, value: space },
            policy: { attemptedAt: policy.metadata.createTime, value: policy },
            template: {
              attemptedAt: template.metadata.createTime,
              value: { metadata: template.metadata },
            },
          })}::text::jsonb)`;
      const withEgress: SubstrateCall = async (method, request) => {
        if (method === "GetAtespaceAccessPolicy") return structuredClone(policy);
        if (method === "GetActorEgressPolicy" || method === "CreateActorEgressPolicy")
          return {
            metadata: metadata("default", crypto.randomUUID(), atespace),
            rules: [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }],
          };
        return call(method, request);
      };
      controller = createRuntimeController(database, hub, "owned-native-secret", {
        configuration: installation,
        call: withEgress,
        forge: envForgejoClient(),
      });
      return controller;
    },
    async dispose() {
      hub.revoke(attemptID);
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await database.client.end({ timeout: 1 });
      await target.dispose();
      await server?.dispose();
    },
  };
}

export async function startSubstrateFixtureWorkspace(
  fixture: Awaited<ReturnType<typeof substrateFixture>>,
) {
  let actor: ReturnType<typeof fixture.actor> | undefined;
  const runtime = await fixture.controller(async (method) => {
    if (method === "GetAtespace") return fixture.space;
    if (method === "GetActorTemplate") return fixture.template;
    if (method === "GetActor") {
      if (!actor) throw new SubstrateRPCError("NotFound", "absent");
      return structuredClone(actor);
    }
    if (method === "CreateActor") {
      actor = await fixture.createdActor();
      return structuredClone(actor);
    }
    if (method === "ResumeActor" && actor) {
      actor.metadata.version = "2";
      actor.status = {
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: fixture.config.runtime },
      };
      return { actor: structuredClone(actor) };
    }
    throw new Error(`Unexpected controlled native operation ${method}`);
  });
  await runtime.start(fixture.projectID, fixture.userID);
  return runtime;
}

// Opaque Unix-socket relay: the owned
// Docker network cannot dial host listeners through this host's firewall.
// Neither firewall changes nor TLS termination/credential forwarding is needed.
export async function substrateTestTransport(path: string, port: number) {
  const sockets = new Set<Socket>();
  const server = createServer((incoming) => {
    const upstream = connect({ host: "127.0.0.1", port });
    for (const socket of [incoming, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {
        incoming.destroy();
        upstream.destroy();
      });
      socket.once("close", () => sockets.delete(socket));
    }
    incoming.on("close", () => upstream.destroy());
    upstream.on("close", () => incoming.destroy());
    incoming.pipe(upstream);
    upstream.pipe(incoming);
  });
  await new Promise<void>((accept, reject) => {
    server.once("error", reject);
    server.listen(path, accept);
  });
  await chmod(path, 0o660);
  const original = await lstat(path);
  return async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((accept, reject) =>
      server.close((error) => (error ? reject(error) : accept())),
    );
    const current = await lstat(path).catch(() => undefined);
    if (!current) return;
    if (!current.isSocket() || current.ino !== original.ino || current.dev !== original.dev)
      throw new Error("Owned relay socket identity changed");
    await rm(path);
  };
}

// Pure declaration for the explicit native adapter proof. Production entrypoints,
// Project admission and native lifecycle are not replaced with fixture launchers.
export function nativeAdapterTemplate(input: {
  secret: string;
  atespace: string;
  attemptID: string;
  workspaceID: string;
  projectID: string;
  revision: string;
  branch: string;
  connectorURL: string;
  repositoryURL: string;
  kabiroCA: string;
  workloadImage: string;
  workerSelector: Record<string, string>;
  projectTemplateContent: string;
}) {
  const project = parseSubstrateProjectTemplate(input.projectTemplateContent);
  const projectTemplate = {
    path: ".kabiro/actor-template.json",
    content: input.projectTemplateContent,
    sha256: createHash("sha256").update(input.projectTemplateContent).digest("hex"),
  };
  const bootstrap = nativeProjectBootstrap({
    projectId: input.projectID,
    controlUrl: input.connectorURL,
    bootstrapToken: runtimeProjectParentBootstrapToken(input.secret, input.projectID),
    kabiroCA: input.kabiroCA,
    entryTokens: Object.fromEntries(
      project.containers.map(({ name }) => [
        name,
        runtimeProjectEntryTokenV2(input.secret, input.projectID, name),
      ]),
    ),
  });
  const template = renderSubstrateTemplate(
    input.atespace,
    { workloadImage: input.workloadImage, workerSelector: input.workerSelector },
    bootstrap,
    project,
  );
  // This lane deliberately proves cold reconnect. Production still prefers MEMORY;
  // native MEMORY/process continuity belongs to its separate qualification lane.
  template.snapshotConfig.preferredFidelity = "SNAPSHOT_FIDELITY_ROOTFS";
  return { template, projectTemplate };
}

const uncreatedAdmission = z.strictObject({
  workspaceID: z.uuid(),
  generation: z.number().int().positive(),
  createdBy: z.uuid(),
  revision: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  parentHash: z.string().regex(/^[a-f0-9]{64}$/),
  childHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  connectorURL: z.url().refine((value) => {
    const url = new URL(value);
    return (
      url.protocol === "wss:" &&
      url.pathname === "/internal/runtime-connect" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  }),
  state: z.enum(["create-intended", "starting", "ready", "stopped", "failed"]).default("ready"),
  recordEnvironment: z.boolean().default(true),
});

// Controlled controller/transport data only, never native runtime acceptance.
// No native Create or Actor UID is recorded. Keep the real baseline binding
// and environment constraints instead of weakening them or using legacy rows.
export async function recordRuntimeEnvironmentIntent(
  sql: ReturnType<typeof createDatabase>["client"] | DatabaseTransaction,
  attemptID: string,
): Promise<{ environment: ProjectEnvironment; version: number; secretKey: string | null }> {
  const db = drizzleTransaction(sql);
  const read = async () => {
    const [row] = await db
      .select({
        payload: expression<Record<
          string,
          unknown
        > | null>`NULLIF(${runtimeAttempt.meta}->'environmentIntent', 'null'::jsonb)`,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, attemptID));
    if (!row?.payload) return undefined;
    const environment = row.payload["environment"];
    const version = row.payload["version"];
    const secretKey = row.payload["secretKey"];
    if (
      (environment !== "development" && environment !== "main-preview") ||
      typeof version !== "number" ||
      (secretKey !== null && typeof secretKey !== "string")
    )
      throw new Error("Runtime Environment intent is malformed");
    return { environment: environment as ProjectEnvironment, version, secretKey };
  };
  const retained = await read();
  if (retained) return retained;
  const [attempt] = await db
    .select({
      projectID: runtimeAttempt.projectId,
      publication: expression<boolean | null>`${runtimeAttempt.isolatedKind}='publication'`,
      environment: expression<ProjectEnvironment>`CASE WHEN ${runtimeAttempt.isolatedKind}='staging' THEN 'main-preview' ELSE 'development' END`,
    })
    .from(runtimeAttempt)
    .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "create-intended")));
  if (!attempt) throw new Error("Runtime Environment selection requires active create intent");
  const [projectRow] = attempt.publication
    ? []
    : await db
        .select({ environments: project.environments })
        .from(project)
        .where(eq(project.id, attempt.projectID));
  const current = projectRow?.environments?.[attempt.environment];
  const nextIntent = {
    environment: attempt.environment,
    version: current ? Number(current.version) : 0,
    secretKey: current?.secretKey ?? null,
  };
  await db
    .update(runtimeAttempt)
    .set({
      meta: expression`${runtimeAttempt.meta} || jsonb_build_object('environmentIntent', ${JSON.stringify(nextIntent)}::jsonb)`,
      updatedAt: expression`now()`,
    })
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        expression`NULLIF(${runtimeAttempt.meta}->'environmentIntent', 'null'::jsonb) IS NULL`,
      ),
    );
  const intent = await read();
  if (!intent) throw new Error("Runtime Environment intent was not recorded");
  return intent;
}

export async function recordUncreatedWorkspaceAttempt(
  database: ReturnType<typeof createDatabase>,
  value: z.input<typeof uncreatedAdmission>,
) {
  const input = uncreatedAdmission.parse(value);
  const attemptID = runtimeIdentity(input.workspaceID, input.generation).attemptID;
  await database.client.begin(async (sql) => {
    const [scope] = await sql<
      { database: string; projectID: string; changeID: string | null; revision: string }[]
    >`SELECT current_database() AS database,project_id AS "projectID",
      change_id AS "changeID",source_revision AS revision
      FROM kabiro.development_workspace WHERE id=${input.workspaceID}`;
    if (!scope || !/^owned_[a-f0-9]{32}$/.test(scope.database))
      throw Error("Uncreated native fixture admission requires an owned database and Workspace");
    await sql`INSERT INTO kabiro.runtime_attempt(
      id,project_id,change_id,workspace_id,generation,revision,state,
      created_by,atespace,meta)
      VALUES(${attemptID},${scope.projectID},${scope.changeID},${input.workspaceID},
        ${input.generation},${input.revision ?? scope.revision},'create-intended',
        ${input.createdBy},${`proj-${scope.projectID.replaceAll("-", "")}`},
        jsonb_build_object(
          'parentConnectorTokenHash',${input.parentHash}::text,
          'createIntendedAt',now()::text,
          'actorName',${`runtime-${attemptID.replaceAll("-", "")}`}::text,
          'bindingIntent',${JSON.stringify({ connectorURL: input.connectorURL, egressHosts: [] })}::jsonb
        ))`;
    if (input.recordEnvironment) await recordRuntimeEnvironmentIntent(sql, attemptID);
    if (input.state !== "create-intended")
      await sql`UPDATE kabiro.runtime_attempt SET state=${input.state} WHERE id=${attemptID}`;
  });
  return attemptID;
}

export function createMockSubstrateStore(
  runtime: SubstrateConfiguration["runtime"] = fixtureRuntime,
  opts: {
    shouldLose?: (method: string, kind: string) => string | undefined;
    crashActorName?: string;
    tagSnapshotState?: string | ((tagName: string) => string);
    deletedActors?: Array<{ atespace: string; name: string; uid: string; version: string }>;
    deletedTemplates?: Array<{ atespace: string; name: string }>;
    now?: () => Promise<string> | string;
    allowOverwrite?: boolean;
    strictDelete?: "actor" | "all" | "none";
    requireDeleteExists?: boolean;
    onCreateActor?: (
      incoming: Record<string, unknown>,
      createTime: string,
    ) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
    onSet?: (kind: string, name: string, value: Record<string, unknown>) => void;
    onDelete?: (kind: string, name: string) => void;
    onResume?: (
      actor: NativeActor,
      save: (actor: NativeActor) => void,
    ) => Promise<NativeActor | undefined> | NativeActor | undefined;
  } = {},
) {
  const spaces = new Map<string, Map<string, Record<string, unknown>>>();
  const creates = new Map<string, number>();
  const methods: string[] = [];
  const now = async () => (opts.now ? await opts.now() : new Date().toISOString());
  const strictDelete = opts.strictDelete ?? "actor";
  const bucket = (space: string) => {
    let map = spaces.get(space);
    if (!map) {
      map = new Map();
      spaces.set(space, map);
    }
    return map;
  };
  const setObject = (
    objects: Map<string, Record<string, unknown>>,
    kind: string,
    name: string,
    key: string,
    value: Record<string, unknown>,
  ) => {
    objects.set(key, value);
    if (name) opts.onSet?.(kind, name, value);
  };
  const call: SubstrateCall = async (method, input) => {
    methods.push(method);
    const req = (input ?? {}) as Record<string, Record<string, unknown>>;
    if (method === "ListTags") {
      const space = String((input as { atespace?: string } | undefined)?.atespace ?? "");
      const objects = bucket(space);
      const tags = [...objects.entries()]
        .filter(([k]) => k.startsWith("Tag:"))
        .map(([, v]) => structuredClone(v));
      return { tags };
    }
    if (method === "RevertActor") {
      const actorRef = req["actor"] as { atespace?: string; name?: string } | undefined;
      const space = String(actorRef?.atespace ?? "");
      const name = String(actorRef?.name ?? "");
      const objects = bucket(space);
      const raw = objects.get(`Actor:${name}`);
      if (!raw) throw new SubstrateRPCError("NotFound", "absent");
      const actor = nativeActor.parse(raw);
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      actor.status = { state: "ACTOR_STATE_SUSPENDED" };
      setObject(objects, "Actor", name, `Actor:${name}`, actor);
      return { actor: structuredClone(actor) };
    }
    const kind = method.replace(/^(Get|Create|Delete|Resume|Suspend)/, "");
    const space = String(
      req["atespace"]?.["name"] ??
        (req["atespace"]?.["metadata"] as { name?: string } | undefined)?.name ??
        req["actorTemplate"]?.["atespace"] ??
        (req["actorTemplate"]?.["metadata"] as { atespace?: string } | undefined)?.atespace ??
        req["actor"]?.["atespace"] ??
        (req["actor"]?.["metadata"] as { atespace?: string } | undefined)?.atespace ??
        req["tag"]?.["atespace"] ??
        (req["tag"]?.["metadata"] as { atespace?: string } | undefined)?.atespace ??
        "default",
    );
    const objects = bucket(space);
    const objectName =
      kind === "ActorTemplate"
        ? String(
            req["actorTemplate"]?.["name"] ??
              (req["actorTemplate"]?.["metadata"] as { name?: string } | undefined)?.name ??
              "",
          )
        : kind === "Actor" || kind === "ActorEgressPolicy"
          ? String(
              req["actor"]?.["name"] ??
                (req["actor"]?.["metadata"] as { name?: string } | undefined)?.name ??
                "",
            )
          : kind === "Tag"
            ? String(
                req["tag"]?.["name"] ??
                  (req["tag"]?.["metadata"] as { name?: string } | undefined)?.name ??
                  "",
              )
            : "";
    const key = objectName ? `${kind}:${objectName}` : kind;
    if (method.startsWith("Get")) {
      const obj = objects.get(key);
      if (!obj) throw new SubstrateRPCError("NotFound", "absent");
      return structuredClone(obj);
    }
    if (method.startsWith("Create")) {
      if (kind === "Tag") {
        const spec = req["tag"];
        if (!spec) throw new Error("Missing Tag");
        if (objects.has(key)) throw new SubstrateRPCError("AlreadyExists", "tag already exists");
        const sourceActor = spec["sourceActor"] as { atespace?: string; name?: string } | undefined;
        if (!sourceActor?.atespace || !sourceActor.name)
          throw new SubstrateRPCError("InvalidArgument", "sourceActor required");
        const rawSourceActor = bucket(sourceActor.atespace).get(`Actor:${sourceActor.name}`);
        if (!rawSourceActor) throw new SubstrateRPCError("NotFound", "source actor not found");
        const parsedActor = nativeActor.parse(rawSourceActor);
        const tpl = bucket(parsedActor.actorTemplate.atespace).get(
          `ActorTemplate:${parsedActor.actorTemplate.name}`,
        ) as { metadata?: { uid?: string } } | undefined;
        const tagSnapshotState =
          typeof opts.tagSnapshotState === "function"
            ? opts.tagSnapshotState(objectName)
            : (opts.tagSnapshotState ?? "SNAPSHOT_STORAGE_STATE_COMPLETED");
        creates.set(kind, (creates.get(kind) ?? 0) + 1);
        const value = nativeTag.parse({
          ...spec,
          metadata: {
            ...(spec["metadata"] as object),
            uid: crypto.randomUUID(),
            version: "1",
            createTime: await now(),
          },
          status: {
            ...(tpl?.metadata?.uid ? { actorTemplateUid: tpl.metadata.uid } : {}),
            snapshot: {
              durableSnapshot: {
                state: tagSnapshotState,
              },
            },
          },
        });
        setObject(objects, kind, objectName, key, value);
        return structuredClone(value);
      }
      if (kind === "Actor") {
        const spec = req["actor"];
        const srcTag = spec?.["sourceTag"] as { atespace?: string; name?: string } | undefined;
        if (srcTag) {
          const rawTag = bucket(srcTag.atespace ?? "").get(`Tag:${srcTag.name ?? ""}`);
          if (!rawTag) throw new SubstrateRPCError("NotFound", "source tag not found");
          const parsedTag = nativeTag.parse(rawTag);
          if (
            parsedTag.status?.snapshot?.durableSnapshot?.state !==
            "SNAPSHOT_STORAGE_STATE_COMPLETED"
          ) {
            throw new SubstrateRPCError(
              "FailedPrecondition",
              "source tag snapshot is not completed",
            );
          }
          const tplRef = spec?.["actorTemplate"] as
            | { atespace?: string; name?: string }
            | undefined;
          const tpl = tplRef
            ? (bucket(tplRef.atespace ?? "").get(`ActorTemplate:${tplRef.name ?? ""}`) as
                | { metadata?: { uid?: string } }
                | undefined)
            : undefined;
          if (
            parsedTag.status?.actorTemplateUid &&
            tpl?.metadata?.uid &&
            parsedTag.status.actorTemplateUid !== tpl.metadata.uid
          ) {
            throw new SubstrateRPCError(
              "InvalidArgument",
              "source tag template UID does not match actor template",
            );
          }
        }
      }
      if (!opts.allowOverwrite && objects.has(key))
        throw new SubstrateRPCError("AlreadyExists", `${kind} already exists`);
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
      const createTime = await now();
      const customActor =
        kind === "Actor" && opts.onCreateActor
          ? await opts.onCreateActor(spec, createTime)
          : undefined;
      const value = customActor ?? {
        ...spec,
        metadata: {
          ...(spec["metadata"] as object),
          uid: crypto.randomUUID(),
          version: "1",
          createTime,
        },
        ...(kind === "Actor" ? { status: { state: "ACTOR_STATE_SUSPENDED" } } : {}),
      };
      setObject(objects, kind, objectName, key, value);
      const lostMsg = opts.shouldLose?.(method, kind);
      if (lostMsg) throw new SubstrateRPCError("Unavailable", lostMsg);
      return structuredClone(value);
    }
    if (method === "ResumeActor") {
      const raw = objects.get(key);
      if (!raw) throw new SubstrateRPCError("NotFound", `actor ${objectName} absent`);
      const actor = nativeActor.parse(raw);
      if (opts.onResume) {
        const handled = await opts.onResume(actor, (next) =>
          setObject(objects, "Actor", objectName, key, next),
        );
        if (handled) return { actor: structuredClone(handled) };
      }
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      if (opts.crashActorName && actor.metadata.name === opts.crashActorName) {
        actor.status = {
          state: "ACTOR_STATE_CRASHED",
          crash: { message: 'wakeup probe for "kabiro-control" never returned 200 within 5m0s' },
        };
        setObject(objects, "Actor", objectName, key, actor);
        throw new SubstrateRPCError(
          "Internal",
          'wakeup probe for "kabiro-control" never returned 200',
        );
      }
      actor.status = {
        ...actor.status,
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: runtime },
      };
      setObject(objects, "Actor", objectName, key, actor);
      return { actor: structuredClone(actor) };
    }
    if (method === "SuspendActor") {
      const actor = nativeActor.parse(objects.get(key));
      const tpl = objects.get(`ActorTemplate:${actor.actorTemplate.name}`) as
        | { metadata?: { uid?: string } }
        | undefined;
      const generation = (actor.status.lastAssignedGeneration ?? 0) + 1;
      const snapUID = crypto.randomUUID();
      const snapshot = nativeSnapshot.parse({
        uuid: snapUID,
        generation,
        owner: "SNAPSHOT_OWNER_ACTOR",
        fidelity: "SNAPSHOT_FIDELITY_ROOTFS",
        actorTemplateUid: tpl?.metadata?.uid ?? crypto.randomUUID(),
        sandboxRuntime: runtime,
        durableSnapshot: {
          state: "SNAPSHOT_STORAGE_STATE_COMPLETED",
          object: {
            snapshotUri: `s3://owned/atespaces/${space}/actors/${actor.metadata.uid}/snapshots/${snapUID}`,
          },
        },
      });
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      actor.status = {
        state: "ACTOR_STATE_SUSPENDED",
        lastAssignedGeneration: generation,
        snapshots: [...(actor.status.snapshots ?? []), snapshot],
      };
      setObject(objects, "Actor", objectName, key, actor);
      return { actor: structuredClone(actor) };
    }
    if (method === "DeleteActor" || method === "DeleteActorTemplate") {
      const raw = objects.get(key);
      if (!raw && (opts.requireDeleteExists || method === "DeleteActor"))
        throw new SubstrateRPCError("NotFound", `${objectName} absent`);
      const checkStrict =
        strictDelete === "all" || (strictDelete === "actor" && method === "DeleteActor");
      if (raw && checkStrict) {
        const meta = (raw["metadata"] ?? {}) as { uid?: string; version?: string; name?: string };
        const o = req["options"] as { uid?: string; version?: string } | undefined;
        if (o?.uid !== meta.uid || o?.version !== meta.version)
          throw new Error(`Strict ${method} preconditions failed`);
        if (method === "DeleteActor")
          opts.deletedActors?.push({
            atespace: space,
            name: String(meta.name ?? objectName),
            uid: o?.uid ?? "",
            version: o?.version ?? "",
          });
      }
      if (method === "DeleteActorTemplate") {
        opts.deletedTemplates?.push({ atespace: space, name: objectName });
      }
      objects.delete(key);
      if (objectName) opts.onDelete?.(kind, objectName);
      return {};
    }
    if (method === "DeleteTag") {
      const current = objects.get(key);
      if (!current) throw new SubstrateRPCError("NotFound", "absent");
      const parsed = nativeTag.parse(current);
      const o = req["options"] as { uid?: string; version?: string | number } | undefined;
      if (o?.uid !== parsed.metadata.uid || String(o?.version) !== parsed.metadata.version)
        throw new Error("Strict DeleteTag preconditions failed");
      objects.delete(key);
      return {};
    }
    throw new Error(`Unexpected ${method}`);
  };
  return { bucket, creates, methods, call };
}

export interface MockBrowserSubstrateResource {
  metadata: { name: string; atespace: string; uid: string; version: string; createTime: string };
  resources?: { limits?: { cpuMillicores?: string; memoryBytes?: string } };
  status?: { state: string; workerAssignment?: unknown };
  [key: string]: unknown;
}

export function createMockBrowserSubstrateRpc(
  f: Awaited<ReturnType<typeof substrateFixture>>,
  opts: {
    strictDelete?: boolean;
    validateCreateActor?: boolean;
  } = {},
) {
  const templates = new Map<string, MockBrowserSubstrateResource>();
  const actors = new Map<string, MockBrowserSubstrateResource>();
  const calls: Array<{ method: string; input: Record<string, unknown> }> = [];
  const tweaks: {
    before?: ((method: string, input: Record<string, unknown>) => Promise<void>) | undefined;
    actorStateAfterResume?: ((name: string) => string | undefined) | undefined;
  } = {};
  const clock = async () => {
    const [row] = await f.database.client<{ at: string }[]>`SELECT clock_timestamp()::text AS at`;
    return new Date(row?.at ?? Date.now()).toISOString();
  };
  const store = createMockSubstrateStore(f.config.runtime, {
    now: clock,
    allowOverwrite: true,
    strictDelete: opts.strictDelete ? "all" : "none",
    requireDeleteExists: true,
    onCreateActor: async (incoming) => {
      if (opts.validateCreateActor && ("spec" in incoming || !incoming["actorTemplate"]))
        throw new Error('proto: unknown field "spec" or missing "actorTemplate" on CreateActor');
      const meta = incoming["metadata"] as { name: string };
      return !/^(?:browser|preview-browser)-/.test(meta.name) ? await f.createdActor() : undefined;
    },
    onResume: (actor, save) => {
      actor.metadata.version = String(Number(actor.metadata.version) + 1);
      actor.status = {
        state: tweaks.actorStateAfterResume?.(actor.metadata.name) ?? "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: f.config.runtime },
      };
      save(actor);
      return actor;
    },
    onSet: (kind, name, value) => {
      if (kind === "Actor") actors.set(name, value as MockBrowserSubstrateResource);
      else if (kind === "ActorTemplate") templates.set(name, value as MockBrowserSubstrateResource);
    },
    onDelete: (kind, name) => {
      if (kind === "Actor") actors.delete(name);
      else if (kind === "ActorTemplate") templates.delete(name);
    },
  });
  store.bucket(f.atespace).set("Atespace", structuredClone(f.space));
  store
    .bucket(f.atespace)
    .set(`ActorTemplate:${f.template.metadata.name}`, structuredClone(f.template));

  const rpc: SubstrateCall = async (method, rawInput) => {
    const input = (rawInput ?? {}) as Record<string, unknown>;
    await tweaks.before?.(method, input);
    calls.push({ method, input: structuredClone(input) });
    if (method === "GetActorEgressPolicy" || method === "CreateActorEgressPolicy") {
      return {
        metadata: {
          name: "default",
          atespace: f.atespace,
          uid: crypto.randomUUID(),
          version: "1",
          createTime: await clock(),
        },
        rules: [{ tlsPassthrough: { hostnames: ["kabiro.test"], ports: { numbers: [443] } } }],
      };
    }
    return store.call(method, rawInput);
  };
  return { rpc, templates, actors, calls, tweaks };
}

export async function prepareSubstrateBrowserRuntime(
  f: Awaited<ReturnType<typeof substrateFixture>>,
  rpc: SubstrateCall,
  opts: {
    modelId: string;
    sessionPrefix: string;
    promptText: string;
    sessionTitle: string;
  },
) {
  const sql = f.database.client;
  await f.controller(rpc);
  const [provision] = await sql<{ configuration: Record<string, unknown> }[]>`
    SELECT provision_intent->'configuration' AS configuration FROM kabiro.runtime_attempt WHERE workspace_id=${f.workspaceID} AND provision_intent IS NOT NULL`;
  if (!provision) throw new Error("Workspace provision missing");
  const { projectID: _project, ...configuration } = provision.configuration;
  const installation = substrateInstallationConfiguration(configuration);
  const store = createAgentTurnStore(f.database);
  const [approval] = await sql<{ revision: string }[]>`
    SELECT ticket.approved_requirement_revision_id AS revision FROM kabiro.change change
    JOIN kabiro.ticket ticket ON ticket.id=change.ticket_id AND ticket.approved_requirement_revision_id=change.approved_requirement_revision_id WHERE change.id=${f.changeID}`;
  if (!approval) throw new Error("Requirement approval missing");

  const admitTurn = async (runtimeReady: boolean) => {
    const { turn } = await store.admit(
      {
        kind: "change-start",
        commandId: crypto.randomUUID(),
        projectId: f.projectID,
        ticketId: f.ticketID,
        changeId: f.changeID,
        createdBy: f.userID,
        conversationId: null,
      },
      {
        mode: "build",
        modelId: opts.modelId,
        skillRevisionIds: [],
        requiredSkillRevisionIds: [],
        conversationVersion: null,
        requirementRevisionId: approval.revision,
      },
    );
    const agentSessionID = `${opts.sessionPrefix}_${turn.id.replaceAll("-", "")}`;
    await sql`UPDATE kabiro.agent_turn
      SET coding_session_id=${agentSessionID},coding_prompt_id=${`msg_${turn.id.replaceAll("-", "")}`},coding_runtime_attempt_id=${runtimeReady ? f.attemptID : null},
        meta=meta || jsonb_build_object('codingPromptText',${opts.promptText}::text,'codingBootstrap',true,'codingSessionTitle',${opts.sessionTitle}::text,'codingIntentCreatedAt',COALESCE(meta->>'codingIntentCreatedAt',now()::text))
      WHERE id=${turn.id} AND change_id=${f.changeID}`;
    const claimed = await store.claimPending(turn.id);
    if (!claimed?.ownerToken) throw new Error("Turn lease missing");
    if (runtimeReady) {
      await sql`UPDATE kabiro.change SET
        session_runtime_attempt_id=${f.attemptID},opencode_session_id=${agentSessionID},session_state='starting',session_created_by=COALESCE(session_created_by,${f.userID}),session_updated_at=now(),session_active_turn_id=${turn.id},
        meta=meta || jsonb_build_object('sessionCreatedAt', COALESCE(meta->>'sessionCreatedAt', now()::text), 'sessionNativeSessionConfirmedAt', COALESCE(meta->>'sessionNativeSessionConfirmedAt', now()::text))
        WHERE id=${f.changeID}`;
      await store.beginDispatch(turn.id, claimed.ownerToken);
    }
    return { turn, ownerToken: claimed.ownerToken, agentSessionID };
  };

  const bindReadyTurn = async (
    turn: { id: string },
    ownerToken: string,
    agentSessionID: string,
  ) => {
    await sql`UPDATE kabiro.runtime_attempt SET state='ready',ready_at=now() WHERE id=${f.attemptID}`;
    await sql`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${f.attemptID} WHERE id=${turn.id}`;
    await sql`UPDATE kabiro.change SET
      session_runtime_attempt_id=${f.attemptID},opencode_session_id=${agentSessionID},session_state='starting',session_created_by=${f.userID},session_updated_at=now(),session_active_turn_id=${turn.id},
      meta=meta || jsonb_build_object('sessionCreatedAt', now()::text, 'sessionNativeSessionConfirmedAt', now()::text)
      WHERE id=${f.changeID}`;
    return store.beginDispatch(turn.id, ownerToken);
  };

  const wireHubAppInspection = (fixedTurnId?: string) => {
    f.hub.hasAppChannel = (_attempt, name) => name === "app";
    f.hub.parentOperation = async (_attempt, op, beforeSend) => {
      await beforeSend?.(() => {});
      const req = JSON.parse(String(op["data"]));
      return {
        data: JSON.stringify({
          sessionId: req.sessionId,
          turnId: fixedTurnId ?? req.turnId,
          runtimeAttemptId: f.attemptID,
          generation: 1,
          app: req.call.arguments.app,
          headCommit: "a".repeat(40),
          workingTreeModified: false,
          observedAt: new Date().toISOString(),
        }),
      };
    };
  };

  return { installation, admitTurn, bindReadyTurn, wireHubAppInspection };
}

export type SubstrateFixtureHandle = Awaited<ReturnType<typeof substrateFixture>>;

export const substrateInstallConfig = (
  f: SubstrateFixtureHandle,
  kabiroCAFile: string,
  deployment: SubstrateInstallationConfiguration["deployment"] = "fresh-workspaces",
): SubstrateInstallationConfiguration => ({
  deployment,
  database: f.config.database,
  connection: f.config.connection,
  provisioner: { ...f.config.connection, tokenFile: "/owner-token" },
  editorPrincipal: "user:system:serviceaccount:owned:kabiro-control",
  connectorURL: f.config.connectorURL,
  kabiroCAFile,
  workloadImage: `registry.test/native@sha256:${"a".repeat(64)}`,
  profile: f.config.profile,
  runtime: f.config.runtime,
  workerSelector: { "kabiro.runtime/profile": f.config.profile, "kabiro.dev/deployment": "owned" },
  egressHosts: [],
});

export const makeSubstrateRuntime = (
  f: SubstrateFixtureHandle,
  configuration: SubstrateInstallationConfiguration,
  call: SubstrateCall,
  secret = "owned-native-secret",
) =>
  createRuntimeController(f.database, f.hub, secret, {
    configuration,
    call,
    provisionerCall: call,
    forge: envForgejoClient(),
  });

export const markHubReady = (f: Pick<SubstrateFixtureHandle, "hub">, apps: string[] = ["app"]) => {
  f.hub.ready = () => true;
  f.hub.appChannels = () => apps;
  f.hub.processes = () => [{ name: "app", state: "running", output: "" }];
};

export const makeRuntimeSocket = (
  data: Record<string, unknown>,
  send: (raw: string | Buffer | Uint8Array) => number = () => 1,
) =>
  ({
    data,
    send,
    close() {},
    getBufferedAmount: () => 0,
  }) as unknown as ServerWebSocket<RuntimeSocketData>;

export function createControlledSubstrateRpc(
  database: ReturnType<typeof createDatabase>,
  runtime: SubstrateConfiguration["runtime"],
  opts: {
    requireScopedAtespace?: boolean;
    allowOverwrite?: boolean;
    allowedMethods?: (method: string) => boolean;
    verifyActorName?: boolean;
    beforeCall?: (method: string) => Promise<void>;
    shouldLose?: (method: string) => string | undefined;
  } = {},
) {
  const resources = new Map<string, Map<string, Record<string, unknown>>>();
  const calls: { method: string; scope: string }[] = [];
  const call: SubstrateCall = async (method, input) => {
    if (opts.allowedMethods && !opts.allowedMethods(method))
      throw Error(`Uncommissioned controlled native method ${method}`);
    const request = input as Record<string, Record<string, unknown>>;
    const kind = method.replace(/^(Get|Create|Resume|Suspend|Delete)/, "");
    const declaration =
      request["accessPolicy"] ??
      request["egressPolicy"] ??
      request[`${kind[0]?.toLowerCase()}${kind.slice(1)}`];
    const metadata = declaration?.["metadata"] as Record<string, unknown> | undefined;
    const scope =
      request["atespace"]?.["name"] ??
      metadata?.["atespace"] ??
      request["actorTemplate"]?.["atespace"] ??
      request["actor"]?.["atespace"] ??
      (kind === "Atespace" ? metadata?.["name"] : undefined);
    if (
      typeof scope !== "string" ||
      (opts.requireScopedAtespace && !/^(?:fa|proj)-[a-f0-9]{32}$/.test(scope))
    )
      throw Error(`Controlled native RPC has no exact scope for ${method}`);
    const objectName =
      kind === "ActorTemplate"
        ? String(request["actorTemplate"]?.["name"] ?? metadata?.["name"] ?? "")
        : kind === "Actor" || kind === "ActorEgressPolicy"
          ? String(request["actor"]?.["name"] ?? metadata?.["name"] ?? "")
          : "";
    const key = objectName ? `${kind}:${objectName}` : kind;
    calls.push({ method, scope });
    await opts.beforeCall?.(method);
    let objects = resources.get(scope);
    if (!objects) {
      objects = new Map();
      resources.set(scope, objects);
    }
    if (method.startsWith("Get")) {
      const saved = objects.get(key);
      if (!saved) throw new SubstrateRPCError("NotFound", "Controlled native resource absent");
      return structuredClone(saved);
    }
    if (method.startsWith("Create")) {
      if (!declaration || (!opts.allowOverwrite && objects.has(key)))
        throw Error("Controlled native Create cannot replace an existing resource");
      const [clock] = await database.client<{ created: string }[]>`
        SELECT clock_timestamp()::text AS created`;
      if (!clock) throw Error("Controlled native resource clock is unavailable");
      const value = {
        ...declaration,
        metadata: {
          ...metadata,
          uid: crypto.randomUUID(),
          version: "1",
          createTime: new Date(clock.created).toISOString(),
        },
        ...(kind === "Actor" ? { status: { state: "ACTOR_STATE_SUSPENDED" } } : {}),
      };
      objects.set(key, value);
      const lost = opts.shouldLose?.(method);
      if (lost) throw new SubstrateRPCError("Unavailable", lost);
      return structuredClone(value);
    }
    if (method !== "ResumeActor" && method !== "DeleteActor")
      throw Error(`Uncommissioned controlled native RPC ${method}`);
    const actor = nativeActor.parse(objects.get(key));
    if (opts.verifyActorName && request["actor"]?.["name"] !== actor.metadata.name)
      throw Error("Controlled native operation names another Actor");
    if (method === "ResumeActor") {
      actor.metadata.version = String(BigInt(actor.metadata.version) + 1n);
      actor.status = {
        ...actor.status,
        state: "ACTOR_STATE_RUNNING",
        workerAssignment: { sandboxRuntime: runtime },
      };
      objects.set(key, actor);
      return { actor: structuredClone(actor) };
    }
    if (method === "DeleteActor") {
      if (
        request["options"]?.["uid"] !== actor.metadata.uid ||
        request["options"]?.["version"] !== actor.metadata.version
      )
        throw Error("Controlled native Delete must name its original UID and version");
      objects.delete(key);
      return {};
    }
    throw Error(`Uncommissioned controlled native RPC ${method}`);
  };
  return { resources, calls, call };
}
