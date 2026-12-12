import { createHmac } from "node:crypto";
import { and, eq, isNotNull, sql as query } from "drizzle-orm";
import type { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { type BuildBrowserNativeState, browserSession, runtimeAttempt } from "#db/schema";
import { type ComputeSize, nextOomStepUp } from "#domain/usage";
import {
  connectSubstrateBrowser,
  type SubstrateBrowserOperation,
  SubstrateBrowserOperationError,
} from "#runtime-kubernetes/substrate-browser-client";
import {
  createPersistentSubstrateControl,
  type SubstrateCall,
  SubstrateRPCError,
} from "#runtime-kubernetes/substrate-control";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn } from "../../platform/usage/compute";
import { type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { trackNativeOperation } from "./native-lock";
import {
  type BrowserAppSpec,
  type BrowserConnection,
  type BrowserDatabase,
  type BrowserExecutionAuthority,
  type BrowserExecutionScope,
  type BrowserInstallation,
  browserInstallation,
  buildBrowserConnectInput,
  configuredSubstrateBrowser,
  createBrowserRelay,
  createPreviewDesktopController,
  deleteBrowserActorAndTemplate,
  loadWorkspaceContractApps,
  parentInput,
  renderBrowserTemplate,
  resolveBrowserComputeSize,
  sameBrowserScope,
} from "./substrate-browser-preview";
import type { SubstrateInstallationConfiguration } from "./substrate-configuration";
import { withRuntimeSingleflight } from "./substrate-grant";
import { isOomOrMemoryCrash } from "./substrate-template";

export type { BrowserExecutionAuthority, BrowserExecutionScope };

type NativeMeta = { metadata?: { uid?: string; version?: string }; status?: { state?: string } };
type SavedIntent = {
  parent: z.infer<typeof parentInput>;
  parentActorUID: string;
  installation: BrowserInstallation;
  apps: BrowserAppSpec[];
};

function readAttemptBrowserStepUp(
  sessions: Array<{ native: BuildBrowserNativeState | null }>,
): ComputeSize | null {
  let max: ComputeSize | null = null;
  for (const s of sessions) {
    const n = s.native;
    if (n?.oomCrashed && n.memoryMiB && n.cpuMilli && (!max || n.memoryMiB > max.memoryMiB))
      max = { cpuMilli: n.cpuMilli, memoryMiB: n.memoryMiB };
  }
  return max ? nextOomStepUp(max) : null;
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

async function ensureBrowserResource(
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

export function createSubstrateBrowsers(
  database: BrowserDatabase,
  hub: RuntimeHub,
  secret: string,
  installation: SubstrateInstallationConfiguration,
  options: {
    browser?: BrowserInstallation;
    call?: SubstrateCall;
    connect?: typeof connectSubstrateBrowser;
  } = {},
) {
  const connections = new Map<string, BrowserConnection>();
  const call = options.call ?? createPersistentSubstrateControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v1:${id}`).digest("hex");
  const locked = <T>(id: string, work: () => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`native-browser:${id}`, work));

  const preview = createPreviewDesktopController({
    database,
    hub,
    secret,
    installation,
    browser: options.browser,
    call,
    connect,
    token,
    connections,
  });

  async function patchBrowserNative(
    scope: Pick<BrowserExecutionScope, "id" | "attemptID">,
    patch: Partial<BuildBrowserNativeState>,
  ) {
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [cur] = await db
        .select({ native: browserSession.native })
        .from(browserSession)
        .where(
          and(
            eq(browserSession.id, scope.id),
            eq(browserSession.runtimeAttemptId, scope.attemptID),
          ),
        )
        .for("no key update");
      if (!cur?.native) return;
      await db
        .update(browserSession)
        .set({ native: { ...cur.native, ...patch }, updatedAt: query`clock_timestamp()` })
        .where(eq(browserSession.id, scope.id));
      await notifyRuntimeAttemptById(sql, scope.attemptID);
    });
  }

  const flagBuildOom = (scope: BrowserExecutionScope) =>
    patchBrowserNative(scope, { oomCrashed: true }).catch(
      reportFailure("Native Browser OOM flag update failed", {
        attemptId: scope.attemptID,
        sessionId: scope.id,
      }),
    );

  async function readSavedNative(scope: BrowserExecutionScope) {
    const [s] = await database.db
      .select({
        id: browserSession.id,
        turnId: browserSession.turnId,
        changeId: browserSession.changeId,
        generation: browserSession.generation,
        agentSessionId: browserSession.agentSessionId,
        ownerId: browserSession.ownerId,
        native: browserSession.native,
      })
      .from(browserSession)
      .where(
        and(eq(browserSession.id, scope.id), eq(browserSession.runtimeAttemptId, scope.attemptID)),
      )
      .limit(1);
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
    scope: BrowserExecutionScope,
    authorize: BrowserExecutionAuthority,
  ): Promise<BuildBrowserNativeState> {
    const existing = await readSavedNative(scope);
    if (existing) return existing;
    await authorize(() => {});
    let created: BuildBrowserNativeState | undefined;
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      // Lock runtime_attempt before browser_session to match global runtime_attempt -> browser_session lock order.
      const [a] = await db
        .select({
          generation: runtimeAttempt.generation,
          state: runtimeAttempt.state,
          atespace: runtimeAttempt.atespace,
          uid: runtimeAttempt.actorUid,
          deletedAt: runtimeAttempt.deletedAt,
          workspaceId: runtimeAttempt.workspaceId,
          projectID: runtimeAttempt.projectId,
          intent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
        })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, scope.attemptID))
        .for("share");
      const [session] = await db
        .select({
          state: browserSession.state,
          native: browserSession.native,
        })
        .from(browserSession)
        .where(
          and(
            eq(browserSession.id, scope.id),
            eq(browserSession.runtimeAttemptId, scope.attemptID),
          ),
        )
        .for("no key update");
      if (!a || !session || (session.state !== "intended" && session.state !== "active"))
        throw new Error("Native Browser requires its current confirmed Parent binding");
      if (session.native) {
        created = session.native;
        return;
      }
      if (
        a.generation !== scope.generation ||
        a.state !== "ready" ||
        !a.atespace ||
        !a.uid ||
        a.deletedAt !== null ||
        !a.workspaceId
      )
        throw new Error("Native Browser requires its confirmed Workspace Actor");
      const apps = await loadWorkspaceContractApps(db, a.workspaceId, a.generation);
      if (!apps) throw new Error("Native Browser requires its confirmed Workspace Actor");
      if (!apps.every((app) => hub.hasAppChannel(scope.attemptID, app.name)))
        throw new Error("Native Browser requires the current declared App channels");
      const priorSessions = await db
        .select({ native: browserSession.native })
        .from(browserSession)
        .where(
          and(
            eq(browserSession.runtimeAttemptId, scope.attemptID),
            isNotNull(browserSession.native),
          ),
        );
      const frozen = parentInput.parse(a.intent);
      const selected = browserInstallation.parse(options.browser ?? configuredSubstrateBrowser());
      const allocated = await resolveBrowserComputeSize(
        sql,
        a.projectID,
        "browser",
        installation,
        readAttemptBrowserStepUp(priorSessions),
      );
      const rendered = renderBrowserTemplate(
        a.atespace,
        selected.image,
        frozen.actorSelector,
        allocated,
        scope,
        token(scope.id),
        apps,
      );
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
      await db
        .update(browserSession)
        .set({ native: created, updatedAt: query`clock_timestamp()` })
        .where(eq(browserSession.id, scope.id));
      await notifyRuntimeAttemptById(sql, scope.attemptID);
    });
    if (!created) throw new Error("Native Browser intent was not retained");
    return created;
  }

  async function closeBrowserResources(scope: BrowserExecutionScope) {
    const native = await readSavedNative(scope);
    if (!native) return;
    const { patch, completed, now } = await deleteBrowserActorAndTemplate(call, {
      atespace: native.atespace,
      actorName: native.actorName,
      actorUid: native.actorUid ?? undefined,
      templateUid: native.templateUid ?? undefined,
      actorDone: Boolean(native.actorDeletedAt),
      templateDone: Boolean(native.templateDeletedAt),
    });
    await patchBrowserNative(scope, {
      ...patch,
      ...(completed ? { state: "closed", completedAt: now } : {}),
    });
    if (!completed) throw new Error("Native Browser resource deletion did not complete");
  }

  async function ensureBuildTemplateAndActor(
    scope: BrowserExecutionScope,
    native: BuildBrowserNativeState,
    intent: SavedIntent,
    authorize: BrowserExecutionAuthority,
    signal?: AbortSignal,
  ) {
    const ref = { atespace: native.atespace, name: native.actorName };
    const now = () => new Date().toISOString();
    if (!native.templateUid) {
      signal?.throwIfAborted();
      const declaration = renderBrowserTemplate(
        native.atespace,
        intent.installation.image,
        intent.parent.actorSelector,
        { cpuMilli: native.cpuMilli, memoryMiB: native.memoryMiB },
        scope,
        token(scope.id),
        intent.apps,
      );
      const created = await ensureBrowserResource(
        call,
        authorize,
        "CreateActorTemplate",
        { actorTemplate: declaration },
        "GetActorTemplate",
        { actorTemplate: ref },
        signal,
      );
      await patchBrowserNative(scope, {
        templateAttemptedAt: now(),
        templateUid: created.metadata?.uid ?? null,
        templateVersion: created.metadata?.version ?? null,
      });
    }
    if (native.actorUid) return native.actorUid;
    signal?.throwIfAborted();
    const created = await ensureBrowserResource(
      call,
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
    const actorUID = created.metadata?.uid ?? null;
    if (!actorUID) throw new Error("Native Browser Actor UID is missing");
    await patchBrowserNative(scope, { actorAttemptedAt: now(), actorUid: actorUID });
    return actorUID;
  }

  async function resumeBuildActor(
    scope: BrowserExecutionScope,
    ref: { atespace: string; name: string },
    authorize: BrowserExecutionAuthority,
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted();
    try {
      await admitCall(authorize, () => call("ResumeActor", { actor: ref }));
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await flagBuildOom(scope);
      throw cause;
    }
    const observed = (await call("GetActor", { actor: ref })) as NativeMeta;
    if (observed.status?.state !== "ACTOR_STATE_RUNNING") {
      if (isOomOrMemoryCrash(null, observed.status?.state)) await flagBuildOom(scope);
      throw new Error("Native Browser Actor did not enter running state");
    }
    const resumedAt = new Date().toISOString();
    await patchBrowserNative(scope, { resumeAttemptedAt: resumedAt, resumeConfirmedAt: resumedAt });
  }

  async function prepareBrowserConnection(
    scope: BrowserExecutionScope,
    authorize: BrowserExecutionAuthority,
    signal?: AbortSignal,
  ) {
    const existing = connections.get(scope.id);
    if (existing) {
      if (!sameBrowserScope(existing.scope, scope)) throw new Error("Native Browser owner changed");
      return;
    }
    const native = await bindBrowserSession(scope, authorize);
    if (native.actorDeletedAt || native.templateDeletedAt || native.connectAttemptedAt)
      throw new Error("Native Browser session cannot be reconnected after disconnect");
    const intent = native.intent as unknown as SavedIntent;
    const actorUID = await ensureBuildTemplateAndActor(scope, native, intent, authorize, signal);
    if (!native.resumeConfirmedAt)
      await resumeBuildActor(
        scope,
        { atespace: native.atespace, name: native.actorName },
        authorize,
        signal,
      );
    await patchBrowserNative(scope, {
      state: "active",
      connectAttemptedAt: new Date().toISOString(),
    });
    try {
      const client = await connect(
        buildBrowserConnectInput(
          intent.installation,
          native.atespace,
          native.actorName,
          actorUID,
          scope,
          token(scope.id),
          intent.apps,
        ),
        createBrowserRelay(hub, scope, intent.parentActorUID, intent.apps, authorize),
        signal,
        async (send) => authorize(() => send()),
      );
      connections.set(scope.id, { scope: { ...scope }, actorUID, client });
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await flagBuildOom(scope);
      await closeBrowserResources(scope).catch(
        reportFailure("Native Browser cleanup after failed connect failed", {
          attemptId: scope.attemptID,
          sessionId: scope.id,
        }),
      );
      throw cause;
    }
  }

  return {
    prepare: (
      scope: BrowserExecutionScope,
      authorize: BrowserExecutionAuthority,
      signal?: AbortSignal,
    ) => locked(scope.id, () => prepareBrowserConnection(scope, authorize, signal)),
    async operation(
      scope: BrowserExecutionScope,
      operation: SubstrateBrowserOperation,
      beforeSend: (send: () => void) => Promise<void>,
    ) {
      const live = connections.get(scope.id);
      if (!live) {
        if (operation.action === "browser-renew") return {};
        throw new RuntimeParentOperationError(
          operation.action,
          "browser session requires owned cleanup after parent restart; do not replay a UI mutation",
        );
      }
      if (!sameBrowserScope(live.scope, scope))
        throw new Error("Native Browser operation changed owner");
      try {
        return await live.client.operation(operation, beforeSend);
      } catch (cause) {
        if (cause instanceof SubstrateBrowserOperationError)
          throw new RuntimeParentOperationError(cause.action, cause.message);
        throw cause;
      }
    },
    async openVnc(
      sessionId: string,
      opts: {
        readOnly: boolean;
        onData: (chunk: Uint8Array) => void;
        onClose: (reason?: string) => void;
      },
    ) {
      const live = connections.get(sessionId);
      if (!live) throw new Error("Virtual desktop session is not currently active");
      return live.client.openVncStream(opts);
    },
    findLiveSessionForAttempt(attemptId: string) {
      const entry = preview.previewSessions.get(attemptId);
      if (entry && connections.has(entry.sessionId)) return entry.sessionId;
      for (const [sessionId, connection] of connections)
        if (connection.scope.attemptID === attemptId) return sessionId;
      return undefined;
    },
    ensurePreviewDesktop(attemptID: string, userID: string) {
      return preview.ensurePreviewDesktop(attemptID, userID, () =>
        this.findLiveSessionForAttempt(attemptID),
      );
    },
    closePreviewDesktop: (attemptID: string) => preview.closePreviewDesktop(attemptID),
    reconcilePreviewDesktops: () => preview.reconcilePreviewDesktops(),
    close(scope: BrowserExecutionScope) {
      connections.get(scope.id)?.client.close();
      connections.delete(scope.id);
      return locked(scope.id, () => closeBrowserResources(scope));
    },
  };
}
