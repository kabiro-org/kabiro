import { createHmac } from "node:crypto";
import { and, eq, sql as query } from "drizzle-orm";
import { drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { type BuildBrowserNativeState, browserSession } from "#db/schema";
import { nextOomStepUp } from "#domain/usage";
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
import { resumeWithIdlePreemption } from "./idle";
import { trackNativeOperation } from "./native-lock";
import { withRuntimeSingleflight } from "./substrate-authority";
import {
  admitBrowserCall,
  type BrowserAppSpec,
  type BrowserConnection,
  type BrowserDatabase,
  type BrowserExecutionAuthority,
  type BrowserExecutionScope,
  type BrowserInstallation,
  browserInstallation,
  configuredSubstrateBrowser,
  createBrowserRelay,
  createPreviewDesktopController,
  deleteBrowserActorAndTemplate,
  initialNativeActorState,
  loadAttemptApps,
  maxComputeSize,
  type ParentBindingIntent,
  renderBrowserTemplate,
  resolveBrowserComputeSize,
  type StartBrowserActor,
  sameBrowserScope,
} from "./substrate-browser-preview";
import type { SubstrateInstallationConfiguration } from "./substrate-configuration";
import { isOomOrMemoryCrash } from "./substrate-template";

export type { BrowserExecutionAuthority, BrowserExecutionScope };

type NativeMeta = { metadata?: { uid?: string; version?: string }; status?: { state?: string } };
type SavedIntent = {
  parent: ParentBindingIntent;
  parentActorUID: string;
  installation: BrowserInstallation;
  apps: BrowserAppSpec[];
};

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

  async function ensureNativeUid(opts: {
    existing: string | null | undefined;
    authorize: BrowserExecutionAuthority | undefined;
    createMethod: string;
    createReq: unknown;
    getMethod: string;
    getReq: unknown;
    missingError: string;
    signal?: AbortSignal | undefined;
    onUid: (uid: string) => Promise<void> | undefined;
  }): Promise<string> {
    if (opts.existing) return opts.existing;
    const created = (await admitBrowserCall(opts.authorize, async () => {
      opts.signal?.throwIfAborted();
      try {
        return await call(opts.createMethod, opts.createReq);
      } catch (cause) {
        if (cause instanceof SubstrateRPCError && cause.code === "AlreadyExists")
          return call(opts.getMethod, opts.getReq);
        throw cause;
      }
    })) as NativeMeta;
    const uid = created.metadata?.uid ?? "";
    if (!uid) throw new Error(opts.missingError);
    await opts.onUid(uid);
    return uid;
  }

  async function resumeBrowserActor(
    ref: { atespace: string; name: string },
    opts: Pick<
      Parameters<StartBrowserActor>[0],
      "scope" | "authorize" | "signal" | "verifyRunning" | "onPatch" | "onOom"
    >,
  ) {
    opts.signal?.throwIfAborted();
    try {
      await resumeWithIdlePreemption(
        () => admitBrowserCall(opts.authorize, () => call("ResumeActor", { actor: ref })),
        opts.scope.attemptID,
        true,
        hub,
      );
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await opts.onOom?.();
      throw cause;
    }
    if (opts.verifyRunning) {
      const observed = (await call("GetActor", { actor: ref })) as NativeMeta;
      if (observed.status?.state !== "ACTOR_STATE_RUNNING") {
        if (isOomOrMemoryCrash(null, observed.status?.state)) await opts.onOom?.();
        throw new Error("Native Browser Actor did not enter running state");
      }
    }
    await opts.onPatch?.({ resumeConfirmedAt: new Date().toISOString() });
  }

  const startActor: StartBrowserActor = async (opts) => {
    const ref = { atespace: opts.atespace, name: opts.actorName };
    const authToken = token(opts.scope.id);
    const templateUid = await ensureNativeUid({
      existing: opts.existing?.templateUid,
      authorize: opts.authorize,
      createMethod: "CreateActorTemplate",
      createReq: {
        actorTemplate: renderBrowserTemplate({
          ...opts,
          image: opts.installation.image,
          token: authToken,
        }),
      },
      getMethod: "GetActorTemplate",
      getReq: { actorTemplate: ref },
      missingError: "Native Browser ActorTemplate UID is missing",
      signal: opts.signal,
      onUid: (uid) => opts.onPatch?.({ templateUid: uid }),
    });
    const actorUid = await ensureNativeUid({
      existing: opts.existing?.actorUid,
      authorize: opts.authorize,
      createMethod: "CreateActor",
      createReq: {
        actor: {
          metadata: ref,
          actorTemplate: ref,
          workerSelector: { matchLabels: opts.workerSelector },
        },
      },
      getMethod: "GetActor",
      getReq: { actor: ref },
      missingError: "Native Browser Actor UID is missing",
      signal: opts.signal,
      onUid: (uid) => opts.onPatch?.({ actorUid: uid }),
    });
    if (!opts.existing?.resumed) await resumeBrowserActor(ref, opts);
    await opts.onPatch?.({ state: "active" });
    try {
      const { image: _image, ...transport } = opts.installation;
      const client = await admitBrowserCall(opts.authorize, () =>
        connect(
          {
            ...transport,
            atespace: opts.atespace,
            actorName: opts.actorName,
            actorUID: actorUid,
            runtimeAttemptId: opts.scope.attemptID,
            generation: opts.scope.generation,
            scope: {
              sessionId: opts.scope.id,
              turnId: opts.scope.turnID,
              agentSessionId: opts.scope.agentSessionID,
              ownerId: opts.scope.ownerID,
            },
            token: authToken,
            apps: opts.apps.map((app) => app.name),
          },
          createBrowserRelay(hub, opts.scope, opts.parentActorUID, opts.apps, opts.authorize),
          opts.signal,
        ),
      );
      return { templateUid, actorUid, client };
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await opts.onOom?.();
      throw cause;
    }
  };

  const preview = createPreviewDesktopController({
    database,
    hub,
    secret,
    installation,
    browser: options.browser,
    call,
    startActor,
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

  async function readSavedNative(scope: BrowserExecutionScope) {
    const [s] = await database.client<
      {
        id: string;
        turnId: string;
        changeId: string | null;
        generation: number;
        agentSessionId: string;
        ownerId: string;
        native: BuildBrowserNativeState | null;
      }[]
    >`
      SELECT id, turn_id AS "turnId", change_id AS "changeId", generation,
        agent_session_id AS "agentSessionId", owner_id AS "ownerId", native
      FROM kabiro.browser_session WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID} LIMIT 1`;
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
      const [a] = await sql<
        {
          generation: number;
          state: string;
          atespace: string | null;
          uid: string | null;
          deletedAt: Date | null;
          workspaceId: string | null;
          projectID: string;
          intent: ParentBindingIntent | null;
        }[]
      >`
        SELECT generation::int AS generation, state, atespace, actor_uid AS uid, deleted_at AS "deletedAt",
          workspace_id AS "workspaceId", project_id AS "projectID",
          NULLIF(meta->'bindingIntent','null'::jsonb) AS intent
        FROM kabiro.runtime_attempt WHERE id=${scope.attemptID} FOR SHARE`;
      const [session] = await db
        .select({ state: browserSession.state, native: browserSession.native })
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
      const apps = await loadAttemptApps(sql, {
        id: scope.attemptID,
        workspaceId: a.workspaceId,
        generation: a.generation,
      });
      if (!apps) throw new Error("Native Browser requires its confirmed Workspace Actor");
      if (!apps.every((app) => hub.hasAppChannel(scope.attemptID, app.name)))
        throw new Error("Native Browser requires the current declared App channels");
      const priorSessions = await sql<{ native: BuildBrowserNativeState }[]>`
        SELECT native FROM kabiro.browser_session WHERE runtime_attempt_id=${scope.attemptID} AND native IS NOT NULL`;
      const maxOom = maxComputeSize(
        priorSessions.map(({ native: n }) =>
          n.oomCrashed && n.resumeConfirmedAt && n.memoryMiB && n.cpuMilli
            ? { cpuMilli: n.cpuMilli, memoryMiB: n.memoryMiB }
            : null,
        ),
      );
      if (!a.intent?.actorSelector)
        throw new Error("Native Browser requires its confirmed Parent binding");
      const selected = browserInstallation.parse(options.browser ?? configuredSubstrateBrowser());
      const allocated = await resolveBrowserComputeSize(
        sql,
        a.projectID,
        "browser",
        installation,
        maxOom ? nextOomStepUp(maxOom) : null,
      );
      const rendered = renderBrowserTemplate({
        atespace: a.atespace,
        image: selected.image,
        workerSelector: a.intent.actorSelector,
        resources: allocated,
        scope,
        token: token(scope.id),
        apps,
      });
      const reserved = await admitComputeIn(sql, a.projectID, allocated, { burstable: true });
      created = {
        ...initialNativeActorState(a.atespace, rendered.metadata.name, allocated, reserved),
        resumeConfirmedAt: null,
        intent: {
          version: 1,
          parent: a.intent,
          parentActorUID: a.uid,
          installation: selected,
          apps,
        },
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
    if (native.actorDeletedAt || native.templateDeletedAt || native.state === "active")
      throw new Error("Native Browser session cannot be reconnected after disconnect");
    const intent = native.intent as unknown as SavedIntent;
    let connectStarted = false;
    try {
      const started = await startActor({
        scope,
        atespace: native.atespace,
        actorName: native.actorName,
        parentActorUID: intent.parentActorUID,
        workerSelector: intent.parent.actorSelector,
        installation: intent.installation,
        resources: { cpuMilli: native.cpuMilli, memoryMiB: native.memoryMiB },
        apps: intent.apps,
        authorize,
        signal,
        verifyRunning: true,
        existing: {
          templateUid: native.templateUid,
          actorUid: native.actorUid,
          resumed: Boolean(native.resumeConfirmedAt),
        },
        onPatch: (patch) => {
          if (patch.state === "active") connectStarted = true;
          return patchBrowserNative(scope, patch);
        },
        onOom: () =>
          patchBrowserNative(scope, { oomCrashed: true }).catch(
            reportFailure("Native Browser OOM flag update failed", {
              attemptId: scope.attemptID,
              sessionId: scope.id,
            }),
          ),
      });
      connections.set(scope.id, {
        scope: { ...scope },
        actorUID: started.actorUid,
        client: started.client,
      });
    } catch (cause) {
      if (connectStarted) {
        await closeBrowserResources(scope).catch(
          reportFailure("Native Browser cleanup after failed connect failed", {
            attemptId: scope.attemptID,
            sessionId: scope.id,
          }),
        );
      }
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
      beforeSend?: (send: () => void) => Promise<void>,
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
        return await admitBrowserCall(
          beforeSend ? (send) => beforeSend(() => send("")) : undefined,
          () => live.client.operation(operation, async (send) => send()),
        );
      } catch (cause) {
        if (cause instanceof SubstrateBrowserOperationError)
          throw new RuntimeParentOperationError(cause.action, cause.message);
        throw cause;
      }
    },
    async openVnc(
      sessionId: string,
      opts: { onData: (chunk: Uint8Array) => void; onClose: (reason?: string) => void },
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
