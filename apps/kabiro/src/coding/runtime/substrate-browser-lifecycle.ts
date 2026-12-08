import { isDeepStrictEqual } from "node:util";
import { and, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  buildBrowserSession,
  operation as operationTable,
  runtimeAttempt,
  substrateProvision,
} from "#db/schema";
import { buildBrowserResultInput } from "#domain/conversation/browser-tools";
import {
  type ComputeSize,
  computeTierResources,
  nextOomStepUp,
} from "#domain/conversation/execution-policy";
import { type SystemContract, systemContract } from "#domain/system-contract/system-contract";
import type { connectSubstrateBrowser } from "#runtime-kubernetes/substrate-browser-client";
import {
  nativeActor,
  nativeMetadata,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import { policyIn } from "../../platform/usage/api";
import { admitComputeIn } from "../../platform/usage/compute";
import type { RuntimeHub } from "./hub";
import { substrateTemplateSHA256 } from "./substrate";
import {
  absentBoundNativeResource,
  boundNativeCreateRejected,
} from "./substrate-bound-provisioning";
import {
  BROWSER_KIND,
  BROWSER_SCOPE_TYPE,
  type BrowserBinding,
  type BrowserDatabase,
  type BrowserExecutionAuthority,
  type BrowserExecutionScope,
  type BrowserInstallation,
  type BrowserUpdatePatch,
  browserActiveKey,
  browserIdempotencyKey,
  browserInstallation,
  classifyActorState,
  classifyTemplateState,
  configuredSubstrateBrowser,
  IMMUTABLE_BROWSER_ERROR,
  intentInput,
  parentInput,
  parseTimestamp,
  planBrowserUpdate,
  sameBrowserScope,
} from "./substrate-browser-state";
import {
  renderSubstrateBrowserTemplate,
  substrateBrowserResources as resources,
} from "./substrate-browser-template";
import type { SubstrateInstallationConfiguration } from "./substrate-workspaces";

const OOM_MESSAGE_PATTERN =
  /oom|out of memory|cannot allocate memory|memory limit|exit code 137|sigkill|actor_state_crashed|crashed/i;

export type BrowserConnection = {
  scope: BrowserExecutionScope;
  actorUID: string;
  client: Awaited<ReturnType<typeof connectSubstrateBrowser>>;
};

export type BrowserLifecycleDeps = {
  database: BrowserDatabase;
  hub: RuntimeHub;
  installation: SubstrateInstallationConfiguration;
  browser?: BrowserInstallation | undefined;
  call: SubstrateCall;
  connect: typeof connectSubstrateBrowser;
  token: (id: string) => string;
};

export function isOomOrMemoryCrash(cause: unknown, actorState?: string): boolean {
  if (actorState === "ACTOR_STATE_CRASHED") return true;
  const text = cause instanceof Error ? cause.message : String(cause ?? "");
  return OOM_MESSAGE_PATTERN.test(text);
}

export function applyOomStepUp(base: ComputeSize, prior: ComputeSize | null): ComputeSize {
  return prior && prior.memoryMiB > base.memoryMiB
    ? { cpuMilli: Math.max(base.cpuMilli, prior.cpuMilli), memoryMiB: prior.memoryMiB }
    : base;
}

export function contractPreviewApps(contract: SystemContract) {
  return contract.apps.map((app) => ({
    name: app.id === contract.primaryApp ? "app" : `app-${app.id}`,
    kind: "app" as const,
    target: `http://127.0.0.1:${app.port}`,
    healthPath: app.healthPath,
  }));
}

const browserOperationWhere = (id: string) =>
  and(
    eq(operationTable.id, id),
    eq(operationTable.kind, BROWSER_KIND),
    eq(operationTable.scopeType, BROWSER_SCOPE_TYPE),
  );

async function markAttemptBrowserOom(
  database: BrowserDatabase,
  scope: Pick<BrowserExecutionScope, "id">,
) {
  await database.db
    .update(operationTable)
    .set({
      payload: query`${operationTable.payload} || '{"oomCrashed":true}'::jsonb`,
      updatedAt: query`clock_timestamp()`,
    })
    .where(browserOperationWhere(scope.id))
    .catch(() => {});
}

async function readAttemptBrowserStepUpIn(
  sql: Parameters<typeof drizzleTransaction>[0],
  attemptID: string,
): Promise<ComputeSize | null> {
  const [failed] = await sql<Array<{ cpuMilli: number; memoryMiB: number }>>`
    SELECT (op.payload->>'cpuMilli')::int AS "cpuMilli",
           (op.payload->>'memoryMiB')::int AS "memoryMiB"
    FROM kabiro.operation op
      JOIN kabiro.build_browser_session s ON s.id = op.id
    WHERE op.kind = ${BROWSER_KIND}
      AND op.scope_type = ${BROWSER_SCOPE_TYPE}
      AND s.runtime_attempt_id = ${attemptID}
      AND (op.payload->>'oomCrashed')::boolean = true
    ORDER BY (op.payload->>'memoryMiB')::int DESC
    LIMIT 1`;
  return failed?.memoryMiB && failed.cpuMilli ? nextOomStepUp(failed) : null;
}

async function readSavedBrowserBinding(
  database: BrowserDatabase,
  installation: SubstrateInstallationConfiguration,
  scope: BrowserExecutionScope,
): Promise<BrowserBinding | undefined> {
  const [row] = await database.db
    .select({
      id: operationTable.id,
      payload: operationTable.payload,
      result: operationTable.result,
    })
    .from(operationTable)
    .where(browserOperationWhere(scope.id));
  if (!row) return undefined;
  const [session] = await database.db
    .select()
    .from(buildBrowserSession)
    .where(eq(buildBrowserSession.id, scope.id));
  if (
    !session ||
    !sameBrowserScope(scope, {
      id: session.id,
      turnID: session.turnId,
      changeID: session.changeId,
      attemptID: session.runtimeAttemptId,
      generation: session.generation,
      agentSessionID: session.agentSessionId,
      ownerID: session.ownerId,
    })
  )
    throw new Error("Native Browser Session scope changed");
  const payload = row.payload;
  const result = row.result ?? {};
  const { atespace, actorName, cpuMilli, memoryMiB } = payload;
  if (
    typeof atespace !== "string" ||
    typeof actorName !== "string" ||
    typeof cpuMilli !== "number" ||
    typeof memoryMiB !== "number"
  )
    throw new Error("Native Browser binding payload is malformed");
  const intent = intentInput.parse(payload["intent"]);
  if (
    !isDeepStrictEqual(intent.parent.connection, installation.connection) ||
    !isDeepStrictEqual(intent.parent.runtime, installation.runtime)
  )
    throw new Error("Native Browser installation trust/profile changed");
  return {
    sessionId: row.id,
    atespace,
    actorName,
    intent,
    cpuMilli,
    memoryMiB,
    template: classifyTemplateState(payload),
    actor: classifyActorState(payload, result),
    resumeAttemptedAt: parseTimestamp(payload["resumeAttemptedAt"]),
    resumeConfirmedAt: parseTimestamp(payload["resumeConfirmedAt"]),
    connectAttemptedAt: parseTimestamp(payload["connectAttemptedAt"]),
    actorDeletedAt: parseTimestamp(payload["actorDeletedAt"]),
    templateDeletedAt: parseTimestamp(payload["templateDeletedAt"]),
  };
}

async function requireSavedBrowserBinding(
  database: BrowserDatabase,
  installation: SubstrateInstallationConfiguration,
  scope: BrowserExecutionScope,
) {
  const row = await readSavedBrowserBinding(database, installation, scope);
  if (!row) throw new Error("Native Browser binding was not retained");
  return row;
}

async function updateBrowserBinding(
  database: BrowserDatabase,
  scope: BrowserExecutionScope,
  patch: BrowserUpdatePatch,
) {
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [session] = await db
      .select({ state: buildBrowserSession.state })
      .from(buildBrowserSession)
      .where(eq(buildBrowserSession.id, scope.id))
      .for("update");
    if (!session) throw new Error("Native Browser requires its retained Session");
    if (session.state === "closed") throw new Error(IMMUTABLE_BROWSER_ERROR);
    const whereIdentity = browserOperationWhere(scope.id);
    const [existing] = await db
      .select({ payload: operationTable.payload, result: operationTable.result })
      .from(operationTable)
      .where(whereIdentity)
      .for("update");
    if (!existing) throw new Error("Native Browser binding was not retained");
    const mutation = planBrowserUpdate(
      session.state,
      existing.payload,
      existing.result ?? {},
      patch,
    );
    if (mutation.kind === "noop") return;
    const updates =
      mutation.kind === "timestamp"
        ? {
            ...(mutation.activate ? { state: "active" } : {}),
            ...(mutation.close ? { state: "closed", completedAt: query`clock_timestamp()` } : {}),
            payload: query`${operationTable.payload} || jsonb_build_object(${mutation.field}::text, clock_timestamp()::text)`,
          }
        : mutation.kind === "template-identity"
          ? {
              payload: query`${operationTable.payload} || jsonb_build_object('templateUid', ${mutation.uid}::text, 'templateVersion', ${mutation.version}::text)`,
            }
          : mutation.kind === "actor-identity"
            ? { activeKey: browserActiveKey(mutation.uid), result: { actorUid: mutation.uid } }
            : {
                payload: query`${operationTable.payload} || jsonb_build_object(${mutation.field}::text, true)`,
              };
    await db
      .update(operationTable)
      .set({ ...updates, updatedAt: query`clock_timestamp()` })
      .where(whereIdentity);
  });
}

async function bindBrowserSession(
  deps: BrowserLifecycleDeps,
  scope: BrowserExecutionScope,
  authorize: BrowserExecutionAuthority,
) {
  const previous = await readSavedBrowserBinding(deps.database, deps.installation, scope);
  if (previous) return previous;
  await authorize(() => {});
  await deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [session] = await db
      .select({ state: buildBrowserSession.state })
      .from(buildBrowserSession)
      .where(eq(buildBrowserSession.id, scope.id))
      .for("update");
    if (!session || (session.state !== "intended" && session.state !== "active"))
      throw new Error("Native Browser requires its current confirmed Parent binding");
    const [parent] = await db
      .select({
        atespace: runtimeAttempt.atespace,
        uid: runtimeAttempt.actorUid,
        intent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
        projectID: runtimeAttempt.projectId,
        workspaceIntent: substrateProvision.intent,
      })
      .from(runtimeAttempt)
      .innerJoin(
        substrateProvision,
        and(
          eq(substrateProvision.ownerId, runtimeAttempt.workspaceId),
          eq(substrateProvision.kind, "workspace"),
          eq(substrateProvision.generation, runtimeAttempt.generation),
        ),
      )
      .where(
        and(
          eq(runtimeAttempt.id, scope.attemptID),
          eq(runtimeAttempt.generation, scope.generation),
          eq(runtimeAttempt.state, "ready"),
          isNull(runtimeAttempt.stopIntendedAt),
          isNotNull(runtimeAttempt.atespace),
          isNull(runtimeAttempt.deleteIntendedAt),
          isNull(runtimeAttempt.deletedAt),
        ),
      );
    if (!parent?.uid || !parent.atespace)
      throw new Error("Native Browser requires its confirmed Workspace Actor");
    const frozen = parentInput.parse(parent.intent);
    if (
      !isDeepStrictEqual(frozen.connection, deps.installation.connection) ||
      !isDeepStrictEqual(frozen.runtime, deps.installation.runtime)
    )
      throw new Error("Native Browser Parent belongs to another installation");
    const contract = systemContract.parse(
      z.object({ systemContract }).parse(parent.workspaceIntent).systemContract,
    );
    const apps = contractPreviewApps(contract);
    if (!apps.every((app) => deps.hub.hasAppChannel(scope.attemptID, app.name)))
      throw new Error("Native Browser requires the current declared App channels");
    const selected = browserInstallation.parse(deps.browser ?? configuredSubstrateBrowser());
    const policy = await policyIn(sql, parent.projectID);
    const baseResources =
      policy.effective.computeTier === "small"
        ? (deps.installation.browserResources ?? resources)
        : computeTierResources(policy.effective.computeTier, "browser");
    const allocatedResources = applyOomStepUp(
      baseResources,
      await readAttemptBrowserStepUpIn(sql, scope.attemptID),
    );
    const rendered = renderSubstrateBrowserTemplate({
      atespace: parent.atespace,
      image: selected.image,
      workerSelector: frozen.actorSelector,
      resources: allocatedResources,
      runtimeAttemptId: scope.attemptID,
      generation: scope.generation,
      sessionId: scope.id,
      turnId: scope.turnID,
      agentSessionId: scope.agentSessionID,
      ownerId: scope.ownerID,
      token: deps.token(scope.id),
      apps,
    });
    const reserved = await admitComputeIn(sql, parent.projectID, allocatedResources, {
      burstable: true,
    });
    await db
      .insert(operationTable)
      .values({
        id: scope.id,
        kind: BROWSER_KIND,
        scopeType: BROWSER_SCOPE_TYPE,
        scopeId: scope.id,
        idempotencyKey: browserIdempotencyKey(parent.atespace, rendered.metadata.name),
        activeKey: null,
        state: "intended",
        payload: {
          atespace: parent.atespace,
          actorName: rendered.metadata.name,
          ...allocatedResources,
          reservedCpuMilli: reserved.cpuMilli,
          reservedMemoryMiB: reserved.memoryMiB,
          intent: {
            version: 1,
            parent: frozen,
            parentActorUID: parent.uid,
            installation: selected,
            apps,
            templateSHA256: substrateTemplateSHA256(rendered),
          },
          templateAttemptedAt: null,
          templateUid: null,
          templateVersion: null,
          templateRejected: false,
          actorAttemptedAt: null,
          actorRejected: false,
          resumeAttemptedAt: null,
          resumeConfirmedAt: null,
          connectAttemptedAt: null,
          actorDeletedAt: null,
          templateDeletedAt: null,
        },
        result: null,
        completedAt: null,
      })
      .onConflictDoNothing();
  });
  const row = await readSavedBrowserBinding(deps.database, deps.installation, scope);
  if (!row) throw new Error("Native Browser intent was not retained");
  return row;
}

async function verifyBrowserAtespace(
  call: SubstrateCall,
  row: BrowserBinding,
  allowAbsent = false,
) {
  const value = await absentBoundNativeResource(call, "GetAtespace", {
    atespace: { name: row.atespace },
  });
  if (!value) {
    if (allowAbsent) return false;
    throw new Error("Native Browser Atespace is absent");
  }
  const metadata = nativeMetadata.parse(
    z.object({ metadata: nativeMetadata }).parse(value).metadata,
  );
  if (metadata.name !== row.atespace || metadata.uid !== row.intent.parent.atespaceUID)
    throw new Error("Native Browser Atespace was replaced");
  return true;
}

function verifyOriginalTemplate(value: unknown, row: BrowserBinding) {
  const result = z.object({ metadata: nativeMetadata }).loose().parse(value);
  if (
    row.template.phase === "pending" ||
    result.metadata.atespace !== row.atespace ||
    result.metadata.name !== row.actorName ||
    Date.parse(result.metadata.createTime) < row.template.attemptedAt.getTime() - 30_000 ||
    (row.template.phase === "confirmed" &&
      (result.metadata.uid !== row.template.uid ||
        result.metadata.version !== row.template.version)) ||
    substrateTemplateSHA256(result) !== row.intent.templateSHA256
  )
    throw new Error("Native Browser template differs from its original identity");
  return result;
}

function verifyOriginalActor(value: unknown, row: BrowserBinding) {
  const result = nativeActor.parse(value);
  if (
    row.actor.phase === "pending" ||
    result.metadata.atespace !== row.atespace ||
    result.metadata.name !== row.actorName ||
    (row.actor.phase === "confirmed" && result.metadata.uid !== row.actor.uid) ||
    Date.parse(result.metadata.createTime) < row.actor.attemptedAt.getTime() - 30_000 ||
    result.actorTemplate.atespace !== row.atespace ||
    result.actorTemplate.name !== row.actorName ||
    result.sourceTag ||
    !isDeepStrictEqual(result.workerSelector?.matchLabels, row.intent.parent.actorSelector) ||
    (result.status.workerAssignment &&
      !isDeepStrictEqual(result.status.workerAssignment.sandboxRuntime, row.intent.parent.runtime))
  )
    throw new Error("Native Browser Actor differs from its original identity");
  if (result.status.state === "ACTOR_STATE_RUNNING" && !result.status.workerAssignment)
    throw new Error("Native Browser running identity is unconfirmed");
  return result;
}

async function admitBrowserCall<T>(authorize: BrowserExecutionAuthority, send: () => Promise<T>) {
  let response: Promise<T> | undefined;
  await authorize(() => {
    if (response) throw new Error("Native Browser operation was already dispatched");
    response = send();
    void response.catch(() => {});
  });
  if (!response) throw new Error("Native Browser dispatch was not admitted");
  return response;
}

async function recordVerifiedResource(
  deps: BrowserLifecycleDeps,
  scope: BrowserExecutionScope,
  row: BrowserBinding,
  templateKind: boolean,
  raw: unknown,
) {
  if (templateKind) {
    const value = verifyOriginalTemplate(raw, row);
    await updateBrowserBinding(deps.database, scope, {
      templateUid: value.metadata.uid,
      templateVersion: value.metadata.version,
    });
  } else {
    const value = verifyOriginalActor(raw, row);
    await updateBrowserBinding(deps.database, scope, { actorUid: value.metadata.uid });
  }
  return requireSavedBrowserBinding(deps.database, deps.installation, scope);
}

async function createBrowserResource(
  deps: BrowserLifecycleDeps,
  scope: BrowserExecutionScope,
  row: BrowserBinding,
  kind: "template" | "actor",
  authorize: BrowserExecutionAuthority,
  signal?: AbortSignal,
) {
  const templateKind = kind === "template";
  const state = templateKind ? row.template : row.actor;
  if (state.phase === "rejected")
    throw new Error("Rejected native Browser Create cannot adopt a resource");
  const ref = { atespace: row.atespace, name: row.actorName };
  const getMethod = templateKind ? "GetActorTemplate" : "GetActor";
  const request = templateKind ? { actorTemplate: ref } : { actor: ref };
  if (state.phase === "pending") {
    let declaration: ReturnType<typeof renderSubstrateBrowserTemplate> | undefined;
    if (templateKind) {
      declaration = renderSubstrateBrowserTemplate({
        atespace: row.atespace,
        image: row.intent.installation.image,
        workerSelector: row.intent.parent.actorSelector,
        resources: { cpuMilli: row.cpuMilli, memoryMiB: row.memoryMiB },
        runtimeAttemptId: scope.attemptID,
        generation: scope.generation,
        sessionId: scope.id,
        turnId: scope.turnID,
        agentSessionId: scope.agentSessionID,
        ownerId: scope.ownerID,
        token: deps.token(scope.id),
        apps: row.intent.apps,
      });
      if (substrateTemplateSHA256(declaration) !== row.intent.templateSHA256)
        throw new Error("Native Browser template differs from its immutable intent");
    }
    if (await absentBoundNativeResource(deps.call, getMethod, request))
      throw new Error("Preexisting native Browser resource was not adopted");
    signal?.throwIfAborted();
    await updateBrowserBinding(
      deps.database,
      scope,
      templateKind ? { templateAttemptedAt: true } : { actorAttemptedAt: true },
    );
    row = await requireSavedBrowserBinding(deps.database, deps.installation, scope);
    let dispatched = false;
    try {
      const created = await admitBrowserCall(authorize, () => {
        signal?.throwIfAborted();
        dispatched = true;
        return deps.call(
          templateKind ? "CreateActorTemplate" : "CreateActor",
          templateKind
            ? { actorTemplate: declaration }
            : {
                actor: {
                  metadata: ref,
                  actorTemplate: ref,
                  workerSelector: { matchLabels: row.intent.parent.actorSelector },
                },
              },
        );
      });
      row = await recordVerifiedResource(deps, scope, row, templateKind, created);
    } catch (cause) {
      if (!dispatched || boundNativeCreateRejected(cause))
        await updateBrowserBinding(
          deps.database,
          scope,
          templateKind ? { templateRejected: true } : { actorRejected: true },
        );
      throw cause;
    }
  }
  const observed = await absentBoundNativeResource(deps.call, getMethod, request);
  if (!observed) throw new Error("Native Browser Create outcome is unknown; do not repeat it");
  return recordVerifiedResource(deps, scope, row, templateKind, observed);
}

function createBrowserRelay(
  hub: RuntimeHub,
  scope: BrowserExecutionScope,
  row: BrowserBinding,
  authorize: BrowserExecutionAuthority,
) {
  const fixedScope = { ...scope };
  const assertApp = (app: string) => {
    const declared = row.intent.apps.find((value) => value.name === app);
    if (!declared) throw new Error("Native Browser App is not declared");
    return declared;
  };
  return {
    async openAppSocket(app: string, request: Request, path: string) {
      const declared = assertApp(app);
      return hub.openBrowserAppSocket(
        fixedScope.attemptID,
        app,
        request,
        path,
        {
          actorUID: row.intent.parentActorUID,
          generation: fixedScope.generation,
          target: declared.target,
        },
        async (send) =>
          authorize(() => {
            request.signal.throwIfAborted();
            send();
          }),
      );
    },
    async requestApp(app: string, request: Request, path: string) {
      assertApp(app);
      return hub.requestBrowserApp(fixedScope.attemptID, app, request, path, async (send) =>
        authorize(() => {
          request.signal.throwIfAborted();
          send();
        }),
      );
    },
    async inspect(app: string, signal: AbortSignal) {
      assertApp(app);
      let pending: ReturnType<RuntimeHub["parentOperation"]> | undefined;
      await authorize((expiresAt) => {
        signal.throwIfAborted();
        if (pending) throw new Error("Native Browser Source observation was already dispatched");
        pending = hub.parentOperation(fixedScope.attemptID, {
          operationId: crypto.randomUUID(),
          action: "browser-inspection",
          runtimeAttemptId: fixedScope.attemptID,
          generation: fixedScope.generation,
          data: JSON.stringify({
            sessionId: fixedScope.id,
            turnId: fixedScope.turnID,
            agentSessionId: fixedScope.agentSessionID,
            ownerId: fixedScope.ownerID,
            expiresAt,
            call: { name: "browser-inspection", arguments: { app } },
          }),
        });
        void pending.catch(() => {});
      });
      if (!pending) throw new Error("Native Browser Source observation was not admitted");
      const response = await pending;
      signal.throwIfAborted();
      const context = buildBrowserResultInput.shape.structuredContent
        .unwrap()
        .parse(JSON.parse(response.data ?? ""));
      if (
        context.sessionId !== fixedScope.id ||
        context.turnId !== fixedScope.turnID ||
        context.runtimeAttemptId !== fixedScope.attemptID ||
        context.generation !== fixedScope.generation ||
        context.app !== app
      )
        throw new Error("Native Browser Source observation changed execution scope");
      return context;
    },
  };
}

export async function prepareBrowserConnection(
  deps: BrowserLifecycleDeps,
  connections: Map<string, BrowserConnection>,
  scope: BrowserExecutionScope,
  authorize: BrowserExecutionAuthority,
  signal?: AbortSignal,
) {
  const existing = connections.get(scope.id);
  if (existing) {
    if (!sameBrowserScope(existing.scope, scope)) throw new Error("Native Browser owner changed");
    return;
  }
  let row = await bindBrowserSession(deps, scope, authorize);
  if (row.actorDeletedAt || row.templateDeletedAt || row.connectAttemptedAt)
    throw new Error("Native Browser requires original cleanup; never reconnect or replay");
  await verifyBrowserAtespace(deps.call, row);
  row = await createBrowserResource(deps, scope, row, "template", authorize, signal);
  row = await createBrowserResource(deps, scope, row, "actor", authorize, signal);
  const ref = { atespace: row.atespace, name: row.actorName };
  let actor = verifyOriginalActor(await deps.call("GetActor", { actor: ref }), row);
  if (!row.resumeAttemptedAt) {
    signal?.throwIfAborted();
    await updateBrowserBinding(deps.database, scope, { resumeAttemptedAt: true });
    try {
      await admitBrowserCall(authorize, () => deps.call("ResumeActor", { actor: ref }));
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await markAttemptBrowserOom(deps.database, scope);
      throw cause;
    }
    row = await requireSavedBrowserBinding(deps.database, deps.installation, scope);
  }
  actor = verifyOriginalActor(await deps.call("GetActor", { actor: ref }), row);
  if (actor.status.state !== "ACTOR_STATE_RUNNING") {
    if (isOomOrMemoryCrash(null, actor.status.state))
      await markAttemptBrowserOom(deps.database, scope);
    throw new Error("Native Browser Resume is unconfirmed; its RPC was not repeated");
  }
  if (!row.resumeConfirmedAt)
    await updateBrowserBinding(deps.database, scope, { resumeConfirmedAt: true });
  await updateBrowserBinding(deps.database, scope, { connectAttemptedAt: true });
  row = await requireSavedBrowserBinding(deps.database, deps.installation, scope);
  const { image: _image, ...transport } = row.intent.installation;
  const client = await deps.connect(
    {
      ...transport,
      atespace: row.atespace,
      actorName: row.actorName,
      actorUID: actor.metadata.uid,
      runtimeAttemptId: scope.attemptID,
      generation: scope.generation,
      scope: {
        sessionId: scope.id,
        turnId: scope.turnID,
        agentSessionId: scope.agentSessionID,
        ownerId: scope.ownerID,
      },
      token: deps.token(scope.id),
      apps: row.intent.apps.map((app) => app.name),
    },
    createBrowserRelay(deps.hub, scope, row, authorize),
    signal,
    async (send) => authorize(() => send()),
  );
  connections.set(scope.id, { scope: { ...scope }, actorUID: actor.metadata.uid, client });
}

async function deleteBrowserNativeResource(
  deps: BrowserLifecycleDeps,
  scope: BrowserExecutionScope,
  row: BrowserBinding,
  kind: "actor" | "template",
) {
  const actorKind = kind === "actor";
  const state = actorKind ? row.actor : row.template;
  if (state.phase !== "attempted" && state.phase !== "confirmed") return;
  const ref = { atespace: row.atespace, name: row.actorName };
  const request = actorKind ? { actor: ref } : { actorTemplate: ref };
  const getMethod = actorKind ? "GetActor" : "GetActorTemplate";
  const observed = await absentBoundNativeResource(deps.call, getMethod, request);
  if (!observed) {
    if (state.phase === "attempted")
      throw new Error(
        "Unknown native Browser Create has no confirmed UID; cleanup remains unconfirmed",
      );
    return;
  }
  if (actorKind && state.phase === "attempted")
    verifyOriginalTemplate(await deps.call("GetActorTemplate", { actorTemplate: ref }), row);
  const original = actorKind
    ? verifyOriginalActor(observed, row)
    : verifyOriginalTemplate(observed, row);
  await updateBrowserBinding(
    deps.database,
    scope,
    actorKind
      ? { actorUid: original.metadata.uid }
      : { templateUid: original.metadata.uid, templateVersion: original.metadata.version },
  );
  await deps.call(actorKind ? "DeleteActor" : "DeleteActorTemplate", {
    ...request,
    options: { uid: original.metadata.uid, version: original.metadata.version },
  });
  if (await absentBoundNativeResource(deps.call, getMethod, request))
    throw new Error("Native Browser Delete has not completed");
}

export async function closeBrowserResources(
  deps: BrowserLifecycleDeps,
  scope: BrowserExecutionScope,
) {
  let row = await readSavedBrowserBinding(deps.database, deps.installation, scope);
  if (!row) return;
  await verifyBrowserAtespace(deps.call, row, true);
  for (const kind of ["actor", "template"] as const) {
    const actorKind = kind === "actor";
    if (actorKind ? row.actorDeletedAt : row.templateDeletedAt) continue;
    await deleteBrowserNativeResource(deps, scope, row, kind);
    await updateBrowserBinding(
      deps.database,
      scope,
      actorKind ? { actorDeletedAt: true } : { templateDeletedAt: true },
    );
    row = await requireSavedBrowserBinding(deps.database, deps.installation, scope);
  }
}
