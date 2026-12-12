import { and, eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import {
  type BuildBrowserNativeState,
  type BuildBrowserSessionRecord,
  runtimeAttempt,
  substrateProvision,
} from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import { type SystemContract, systemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources, nextOomStepUp } from "#domain/usage";
import type { connectSubstrateBrowser } from "#runtime-kubernetes/substrate-browser-client";
import { type SubstrateCall, SubstrateRPCError } from "#runtime-kubernetes/substrate-control";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/api";
import { admitComputeIn } from "../../platform/usage/compute";
import type { RuntimeHub } from "./hub";
import {
  type BrowserAppSpec,
  type BrowserDatabase,
  type BrowserExecutionAuthority,
  type BrowserExecutionScope,
  type BrowserInstallation,
  browserInstallation,
  configuredSubstrateBrowser,
  parentInput,
  sameBrowserScope,
} from "./substrate-browser-state";
import {
  renderSubstrateBrowserTemplate,
  substrateBrowserResources as resources,
} from "./substrate-template";
import type { SubstrateInstallationConfiguration } from "./substrate-workspaces";

const OOM_PATTERN =
  /oom|out of memory|cannot allocate memory|memory limit|exit code 137|sigkill|actor_state_crashed|crashed/i;

type NativeMeta = { metadata?: { uid?: string; version?: string }; status?: { state?: string } };
type SavedIntent = {
  parent: z.infer<typeof parentInput>;
  parentActorUID: string;
  installation: BrowserInstallation;
  apps: BrowserAppSpec[];
};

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

export const isOomOrMemoryCrash = (cause: unknown, actorState?: string): boolean =>
  actorState === "ACTOR_STATE_CRASHED" ||
  OOM_PATTERN.test(cause instanceof Error ? cause.message : String(cause ?? ""));

export const applyOomStepUp = (base: ComputeSize, prior: ComputeSize | null): ComputeSize =>
  prior && prior.memoryMiB > base.memoryMiB
    ? { cpuMilli: Math.max(base.cpuMilli, prior.cpuMilli), memoryMiB: prior.memoryMiB }
    : base;

export const contractPreviewApps = (contract: SystemContract): BrowserAppSpec[] =>
  contract.apps.map((app) => ({
    name: app.id === contract.primaryApp ? "app" : `app-${app.id}`,
    kind: "app" as const,
    target: `http://127.0.0.1:${app.port}`,
    healthPath: app.healthPath,
  }));

export async function deleteNativeResource(
  call: SubstrateCall,
  kind: "actor" | "template",
  ref: { atespace: string; name: string },
  expectedUid?: string,
): Promise<boolean> {
  const isActor = kind === "actor";
  const req = isActor ? { actor: ref } : { actorTemplate: ref };
  let observed: NativeMeta | undefined;
  try {
    observed = (await call(isActor ? "GetActor" : "GetActorTemplate", req)) as NativeMeta;
  } catch (cause) {
    return cause instanceof SubstrateRPCError && cause.code === "NotFound";
  }
  const { uid, version } = observed?.metadata ?? {};
  if (!uid || !version) return false;
  if (expectedUid && uid !== expectedUid) return true;
  try {
    await call(isActor ? "DeleteActor" : "DeleteActorTemplate", {
      ...req,
      options: { uid, version },
    });
    return true;
  } catch (cause) {
    return cause instanceof SubstrateRPCError && cause.code === "NotFound";
  }
}

function readAttemptBrowserStepUp(sessions: BuildBrowserSessionRecord[]): ComputeSize | null {
  let max: ComputeSize | null = null;
  for (const s of sessions) {
    const n = s.native;
    if (n?.oomCrashed && n.memoryMiB && n.cpuMilli && (!max || n.memoryMiB > max.memoryMiB))
      max = { cpuMilli: n.cpuMilli, memoryMiB: n.memoryMiB };
  }
  return max ? nextOomStepUp(max) : null;
}

async function patchBrowserNative(
  database: BrowserDatabase,
  scope: Pick<BrowserExecutionScope, "id" | "attemptID">,
  patch: Partial<BuildBrowserNativeState>,
) {
  await database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [attempt] = await db
      .select({ browserSessions: runtimeAttempt.browserSessions })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, scope.attemptID))
      .for("no key update");
    const i = attempt?.browserSessions.findIndex((item) => item.id === scope.id) ?? -1;
    const cur = i >= 0 ? attempt?.browserSessions[i] : undefined;
    if (!attempt || !cur?.native) return;
    const next = [...attempt.browserSessions];
    next[i] = { ...cur, native: { ...cur.native, ...patch } };
    await db
      .update(runtimeAttempt)
      .set({ browserSessions: next, updatedAt: query`clock_timestamp()` })
      .where(eq(runtimeAttempt.id, scope.attemptID));
  });
}

async function readSavedNative(database: BrowserDatabase, scope: BrowserExecutionScope) {
  const [attempt] = await database.db
    .select({ browserSessions: runtimeAttempt.browserSessions })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.id, scope.attemptID));
  const s = attempt?.browserSessions.find((item) => item.id === scope.id);
  if (!s?.native) return undefined;
  if (
    !sameBrowserScope(scope, {
      id: s.id,
      turnID: s.turnId,
      changeID: s.changeId,
      attemptID: scope.attemptID,
      generation: Number(s.generation),
      agentSessionID: s.agentSessionId,
      ownerID: s.ownerId,
    })
  )
    throw new Error("Native Browser Session scope changed");
  return s.native;
}

async function bindBrowserSession(
  deps: BrowserLifecycleDeps,
  scope: BrowserExecutionScope,
  authorize: BrowserExecutionAuthority,
): Promise<BuildBrowserNativeState> {
  const existing = await readSavedNative(deps.database, scope);
  if (existing) return existing;
  await authorize(() => {});
  let created: BuildBrowserNativeState | undefined;
  await deps.database.client.begin(async (sql) => {
    const db = drizzleTransaction(sql);
    const [a] = await db
      .select({
        generation: runtimeAttempt.generation,
        state: runtimeAttempt.state,
        stopIntendedAt: runtimeAttempt.stopIntendedAt,
        atespace: runtimeAttempt.atespace,
        uid: runtimeAttempt.actorUid,
        deleteIntendedAt: runtimeAttempt.deleteIntendedAt,
        deletedAt: runtimeAttempt.deletedAt,
        workspaceId: runtimeAttempt.workspaceId,
        projectID: runtimeAttempt.projectId,
        intent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
        browserSessions: runtimeAttempt.browserSessions,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, scope.attemptID))
      .for("no key update");
    const i = a?.browserSessions.findIndex((item) => item.id === scope.id) ?? -1;
    const session = i >= 0 ? a?.browserSessions[i] : undefined;
    if (!a || !session || (session.state !== "intended" && session.state !== "active"))
      throw new Error("Native Browser requires its current confirmed Parent binding");
    if (session.native) {
      created = session.native;
      return;
    }
    if (
      a.generation !== scope.generation ||
      a.state !== "ready" ||
      a.stopIntendedAt !== null ||
      !a.atespace ||
      !a.uid ||
      a.deleteIntendedAt !== null ||
      a.deletedAt !== null ||
      !a.workspaceId
    )
      throw new Error("Native Browser requires its confirmed Workspace Actor");
    const [prov] = await db
      .select({ workspaceIntent: substrateProvision.intent })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.ownerId, a.workspaceId),
          eq(substrateProvision.kind, "workspace"),
          eq(substrateProvision.generation, a.generation),
        ),
      );
    if (!prov) throw new Error("Native Browser requires its confirmed Workspace Actor");
    const frozen = parentInput.parse(a.intent);
    const apps = contractPreviewApps(
      systemContract.parse(z.object({ systemContract }).parse(prov.workspaceIntent).systemContract),
    );
    if (!apps.every((app) => deps.hub.hasAppChannel(scope.attemptID, app.name)))
      throw new Error("Native Browser requires the current declared App channels");
    const selected = browserInstallation.parse(deps.browser ?? configuredSubstrateBrowser());
    const policy = await policyIn(sql, a.projectID);
    const base =
      policy.effective.computeTier === "small"
        ? (deps.installation.browserResources ?? resources)
        : computeTierResources(policy.effective.computeTier, "browser");
    const allocated = applyOomStepUp(base, readAttemptBrowserStepUp(a.browserSessions));
    const rendered = renderSubstrateBrowserTemplate({
      atespace: a.atespace,
      image: selected.image,
      workerSelector: frozen.actorSelector,
      resources: allocated,
      runtimeAttemptId: scope.attemptID,
      generation: scope.generation,
      sessionId: scope.id,
      turnId: scope.turnID,
      agentSessionId: scope.agentSessionID,
      ownerId: scope.ownerID,
      token: deps.token(scope.id),
      apps,
    });
    const reserved = await admitComputeIn(sql, a.projectID, allocated, { burstable: true });
    created = {
      state: "intended",
      atespace: a.atespace,
      actorName: rendered.metadata.name,
      ...allocated,
      reservedCpuMilli: reserved.cpuMilli,
      reservedMemoryMiB: reserved.memoryMiB,
      intent: { version: 1, parent: frozen, parentActorUID: a.uid, installation: selected, apps },
      templateAttemptedAt: null,
      templateUid: null,
      templateVersion: null,
      actorAttemptedAt: null,
      actorUid: null,
      resumeAttemptedAt: null,
      resumeConfirmedAt: null,
      connectAttemptedAt: null,
      actorDeletedAt: null,
      templateDeletedAt: null,
      completedAt: null,
    };
    const next = [...a.browserSessions];
    next[i] = { ...session, native: created };
    await db
      .update(runtimeAttempt)
      .set({ browserSessions: next, updatedAt: query`clock_timestamp()` })
      .where(eq(runtimeAttempt.id, scope.attemptID));
  });
  if (!created) throw new Error("Native Browser intent was not retained");
  return created;
}

async function admitCall<T>(authorize: BrowserExecutionAuthority, send: () => Promise<T>) {
  let response: Promise<T> | undefined;
  await authorize(() => {
    if (response) throw new Error("Native Browser operation was already dispatched");
    response = send();
    void response.catch(() => {});
  });
  if (!response) throw new Error("Native Browser dispatch was not admitted");
  return response;
}

async function ensureResource(
  call: SubstrateCall,
  authorize: BrowserExecutionAuthority,
  createMethod: string,
  createReq: unknown,
  getMethod: string,
  getReq: unknown,
  signal?: AbortSignal,
): Promise<NativeMeta> {
  return (await admitCall(authorize, async () => {
    signal?.throwIfAborted();
    try {
      return await call(createMethod, createReq);
    } catch (cause) {
      if (cause instanceof SubstrateRPCError && cause.code === "AlreadyExists")
        return call(getMethod, getReq);
      throw cause;
    }
  })) as NativeMeta;
}

function createBrowserRelay(
  hub: RuntimeHub,
  scope: BrowserExecutionScope,
  intent: SavedIntent,
  authorize: BrowserExecutionAuthority,
) {
  const fixed = { ...scope };
  const assertApp = (app: string) => {
    const declared = intent.apps.find((v) => v.name === app);
    if (!declared) throw new Error("Native Browser App is not declared");
    return declared;
  };
  return {
    async openAppSocket(app: string, request: Request, path: string) {
      const declared = assertApp(app);
      return hub.openBrowserAppSocket(
        fixed.attemptID,
        app,
        request,
        path,
        { actorUID: intent.parentActorUID, generation: fixed.generation, target: declared.target },
        async (send) =>
          authorize(() => {
            request.signal.throwIfAborted();
            send();
          }),
      );
    },
    async requestApp(app: string, request: Request, path: string) {
      assertApp(app);
      return hub.requestBrowserApp(fixed.attemptID, app, request, path, async (send) =>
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
        pending = hub.parentOperation(fixed.attemptID, {
          operationId: crypto.randomUUID(),
          action: "browser-inspection",
          runtimeAttemptId: fixed.attemptID,
          generation: fixed.generation,
          data: JSON.stringify({
            sessionId: fixed.id,
            turnId: fixed.turnID,
            agentSessionId: fixed.agentSessionID,
            ownerId: fixed.ownerID,
            expiresAt,
            call: { name: "browser-inspection", arguments: { app } },
          }),
        });
        void pending.catch(() => {});
      });
      if (!pending) throw new Error("Native Browser Source observation was not admitted");
      const response = await pending;
      signal.throwIfAborted();
      const ctx = buildBrowserResultInput.shape.structuredContent
        .unwrap()
        .parse(JSON.parse(response.data ?? ""));
      if (
        ctx.sessionId !== fixed.id ||
        ctx.turnId !== fixed.turnID ||
        ctx.runtimeAttemptId !== fixed.attemptID ||
        ctx.generation !== fixed.generation ||
        ctx.app !== app
      )
        throw new Error("Native Browser Source observation changed execution scope");
      return ctx;
    },
  };
}

async function connectBrowserClient(
  deps: BrowserLifecycleDeps,
  scope: BrowserExecutionScope,
  native: BuildBrowserNativeState,
  intent: SavedIntent,
  actorUID: string,
  authorize: BrowserExecutionAuthority,
  signal?: AbortSignal,
) {
  const { image: _image, ...transport } = intent.installation;
  try {
    return await deps.connect(
      {
        ...transport,
        atespace: native.atespace,
        actorName: native.actorName,
        actorUID,
        runtimeAttemptId: scope.attemptID,
        generation: scope.generation,
        scope: {
          sessionId: scope.id,
          turnId: scope.turnID,
          agentSessionId: scope.agentSessionID,
          ownerId: scope.ownerID,
        },
        token: deps.token(scope.id),
        apps: intent.apps.map((app) => app.name),
      },
      createBrowserRelay(deps.hub, scope, intent, authorize),
      signal,
      async (send) => authorize(() => send()),
    );
  } catch (cause) {
    if (isOomOrMemoryCrash(cause))
      await patchBrowserNative(deps.database, scope, { oomCrashed: true }).catch(
        reportFailure("Native Browser OOM flag update failed", {
          attemptId: scope.attemptID,
          sessionId: scope.id,
        }),
      );
    await closeBrowserResources(deps, scope).catch(
      reportFailure("Native Browser cleanup after failed connect failed", {
        attemptId: scope.attemptID,
        sessionId: scope.id,
      }),
    );
    throw cause;
  }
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
  const native = await bindBrowserSession(deps, scope, authorize);
  if (native.actorDeletedAt || native.templateDeletedAt || native.connectAttemptedAt)
    throw new Error("Native Browser session cannot be reconnected after disconnect");
  const intent = native.intent as unknown as SavedIntent;
  const ref = { atespace: native.atespace, name: native.actorName };
  const now = () => new Date().toISOString();

  if (!native.templateUid) {
    signal?.throwIfAborted();
    const declaration = renderSubstrateBrowserTemplate({
      atespace: native.atespace,
      image: intent.installation.image,
      workerSelector: intent.parent.actorSelector,
      resources: { cpuMilli: native.cpuMilli, memoryMiB: native.memoryMiB },
      runtimeAttemptId: scope.attemptID,
      generation: scope.generation,
      sessionId: scope.id,
      turnId: scope.turnID,
      agentSessionId: scope.agentSessionID,
      ownerId: scope.ownerID,
      token: deps.token(scope.id),
      apps: intent.apps,
    });
    const created = await ensureResource(
      deps.call,
      authorize,
      "CreateActorTemplate",
      { actorTemplate: declaration },
      "GetActorTemplate",
      { actorTemplate: ref },
      signal,
    );
    await patchBrowserNative(deps.database, scope, {
      templateAttemptedAt: now(),
      templateUid: created.metadata?.uid ?? null,
      templateVersion: created.metadata?.version ?? null,
    });
  }

  let actorUID = native.actorUid;
  if (!actorUID) {
    signal?.throwIfAborted();
    const created = await ensureResource(
      deps.call,
      authorize,
      "CreateActor",
      {
        actor: {
          metadata: ref,
          actorTemplate: ref,
          workerSelector: { matchLabels: intent.parent.actorSelector },
        },
      },
      "GetActor",
      { actor: ref },
      signal,
    );
    actorUID = created.metadata?.uid ?? null;
    if (!actorUID) throw new Error("Native Browser Actor UID is missing");
    await patchBrowserNative(deps.database, scope, {
      actorAttemptedAt: now(),
      actorUid: actorUID,
    });
  }

  if (!native.resumeConfirmedAt) {
    signal?.throwIfAborted();
    try {
      await admitCall(authorize, () => deps.call("ResumeActor", { actor: ref }));
    } catch (cause) {
      if (isOomOrMemoryCrash(cause))
        await patchBrowserNative(deps.database, scope, { oomCrashed: true }).catch(
          reportFailure("Native Browser OOM flag update failed", {
            attemptId: scope.attemptID,
            sessionId: scope.id,
          }),
        );
      throw cause;
    }
    const observed = (await deps.call("GetActor", { actor: ref })) as NativeMeta;
    if (observed.status?.state !== "ACTOR_STATE_RUNNING") {
      if (isOomOrMemoryCrash(null, observed.status?.state))
        await patchBrowserNative(deps.database, scope, { oomCrashed: true }).catch(
          reportFailure("Native Browser OOM flag update failed", {
            attemptId: scope.attemptID,
            sessionId: scope.id,
          }),
        );
      throw new Error("Native Browser Actor did not enter running state");
    }
    const resumedAt = now();
    await patchBrowserNative(deps.database, scope, {
      resumeAttemptedAt: resumedAt,
      resumeConfirmedAt: resumedAt,
    });
  }

  await patchBrowserNative(deps.database, scope, { state: "active", connectAttemptedAt: now() });
  const client = await connectBrowserClient(
    deps,
    scope,
    native,
    intent,
    actorUID,
    authorize,
    signal,
  );
  connections.set(scope.id, { scope: { ...scope }, actorUID, client });
}

export async function closeBrowserResources(
  deps: BrowserLifecycleDeps,
  scope: BrowserExecutionScope,
) {
  const native = await readSavedNative(deps.database, scope);
  if (!native) return;
  const ref = { atespace: native.atespace, name: native.actorName };
  const actorGone = native.actorDeletedAt
    ? true
    : await deleteNativeResource(deps.call, "actor", ref, native.actorUid ?? undefined);
  const templateGone = native.templateDeletedAt
    ? true
    : actorGone
      ? await deleteNativeResource(deps.call, "template", ref, native.templateUid ?? undefined)
      : false;
  const now = new Date().toISOString();
  await patchBrowserNative(deps.database, scope, {
    ...(actorGone && !native.actorDeletedAt ? { actorDeletedAt: now } : {}),
    ...(templateGone && !native.templateDeletedAt ? { templateDeletedAt: now } : {}),
    ...(actorGone && templateGone ? { state: "closed", completedAt: now } : {}),
  });
  if (!actorGone || !templateGone)
    throw new Error("Native Browser resource deletion did not complete");
}
