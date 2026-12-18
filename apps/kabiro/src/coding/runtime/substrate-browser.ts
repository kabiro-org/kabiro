import { createHmac } from "node:crypto";
import { sql as expression } from "drizzle-orm";
import { z } from "zod";
import type { createDatabase, DbExecutor } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import type { BuildBrowserNativeState } from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import type { SystemContract } from "#domain/system-contract";
import { type ComputeSize, nextOomStepUp } from "#domain/usage";
import {
  connectSubstrateBrowser,
  type SubstrateBrowserOperation,
  SubstrateBrowserOperationError,
} from "#runtime-kubernetes/substrate-browser-client";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
import { substrateDigestImageSchema } from "#runtime-kubernetes/substrate-project-template";
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { admitComputeIn } from "../../platform/usage/compute";
import { runBounded } from "../../shared/run-bounded";
import { type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { type IdlePreemptHandler, resumeWithIdlePreemption } from "./idle";
import {
  cachedPersistentControl,
  resolveBrowserComputeSize,
  type SubstrateInstallationConfiguration,
} from "./substrate-configuration";
import {
  deleteNativeActorAndTemplate,
  ensureNativeResourceUid,
  lastOomSizeOf,
  maxComputeSize,
  type NativeActorDeleteTarget,
  readComputeSize,
  trackNativeOperation,
} from "./substrate-resources";
import {
  buildAppChannels,
  isOomOrMemoryCrash,
  renderSubstrateBrowserTemplate,
  substrateActorSelector,
} from "./substrate-template";

type BrowserDatabase = ReturnType<typeof createDatabase>;
type BrowserAppSpec = {
  name: string;
  kind: "app";
  target: string;
  healthPath?: string | undefined;
};
type BrowserExecutionScope = {
  id: string;
  turnID: string;
  changeID: string | null;
  attemptID: string;
  generation: number;
  agentSessionID: string;
  ownerID: string;
};

const browserInstallation = z.strictObject({
  image: substrateDigestImageSchema,
  routerURL: z.url().refine((v) => {
    const u = new URL(v);
    return (
      u.protocol === "wss:" &&
      u.pathname === "/" &&
      !(u.username || u.password || u.search || u.hash)
    );
  }),
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
});
type BrowserInstallation = z.infer<typeof browserInstallation>;
type NativeMeta = { status?: { state?: string }; actor?: { status?: { state?: string } } };
type SavedIntent = {
  parent: { actorSelector: Record<string, string>; [k: string]: unknown };
  parentActorUID: string;
  installation: BrowserInstallation;
  apps: BrowserAppSpec[];
};
type LiveClient = Awaited<ReturnType<typeof connectSubstrateBrowser>>;

const DEFAULT_SC = "/run/kabiro/substrate-control";
const configuredBrowserInput = (e = process.env) => ({
  image: e["KABIRO_BROWSER_TOOLS_IMAGE"],
  routerURL: e["KABIRO_SUBSTRATE_ROUTER_URL"] ?? "wss://atenet-router.ate-system.svc",
  caFile: e["KABIRO_SUBSTRATE_ROUTER_CA_FILE"] ?? `${DEFAULT_SC}/ca.pem`,
  credentialFile:
    e["KABIRO_SUBSTRATE_ROUTER_CREDENTIAL_FILE"] ?? `${DEFAULT_SC}/credential-bundle.pem`,
});
const str = (o: Record<string, unknown>, k: string) =>
  typeof o[k] === "string" ? (o[k] as string) : undefined;
const wireScope = ({ id, turnID, agentSessionID, ownerID }: BrowserExecutionScope) => ({
  sessionId: id,
  turnId: turnID,
  agentSessionId: agentSessionID,
  ownerId: ownerID,
});
const previewTarget = (p: Record<string, unknown>): NativeActorDeleteTarget => ({
  atespace: str(p, "atespace") ?? "",
  actorName: str(p, "actorName") ?? "",
  templateName: str(p, "templateName"),
  actorUid: str(p, "actorUid"),
  templateUid: str(p, "templateUid"),
  actorDone: str(p, "actorDeletedAt") !== undefined,
  templateDone: str(p, "templateDeletedAt") !== undefined,
});
const initialActorState = (
  atespace: string,
  actorName: string,
  allocated: ComputeSize,
  { cpuMilli: reservedCpuMilli, memoryMiB: reservedMemoryMiB }: ComputeSize,
) => ({
  state: "intended" as const,
  atespace,
  actorName,
  ...allocated,
  reservedCpuMilli,
  reservedMemoryMiB,
  templateUid: null,
  actorUid: null,
  actorDeletedAt: null,
  templateDeletedAt: null,
  completedAt: null,
});

async function loadReadyParent(
  db: DbExecutor,
  hub: RuntimeHub,
  attemptID: string,
  secret: string,
  workerSelector?: Record<string, string>,
) {
  const [a] = await db.execute<{
    id: string;
    workspaceId: string | null;
    generation: number;
    atespace: string | null;
    projectID: string;
    uid: string | null;
    previewDesktop: Record<string, unknown> | null;
    provisionIntent: {
      configuration?: { workerSelector?: Record<string, string> };
      systemContract?: SystemContract;
      declaration?: { channels?: Array<BrowserAppSpec & { kind: string }> };
    } | null;
  }>(expression`SELECT id, workspace_id AS "workspaceId", generation::int AS generation, atespace, project_id AS "projectID",
      actor_uid AS uid, preview_desktop AS "previewDesktop", provision_intent AS "provisionIntent"
    FROM kabiro.runtime_attempt WHERE id=${attemptID} AND state='ready' AND atespace IS NOT NULL AND deleted_at IS NULL`);
  if (!a?.uid || !a.atespace) return { parent: null, channelsReady: false };
  const prov = a.provisionIntent;
  const actorSelector =
    prov?.configuration?.workerSelector ??
    workerSelector ??
    substrateActorSelector(secret, attemptID);
  const apps = !prov
    ? undefined
    : a.workspaceId
      ? prov.systemContract
        ? buildAppChannels(prov.systemContract)
        : undefined
      : prov.declaration?.channels
          ?.filter((c) => c.kind === "app")
          .map(({ name, target, healthPath }) => ({
            name,
            kind: "app" as const,
            target,
            healthPath,
          }));
  return {
    parent: apps
      ? { ...a, atespace: a.atespace, uid: a.uid, intent: { actorSelector }, apps }
      : null,
    channelsReady: Boolean(apps?.every((app) => hub.hasAppChannel(attemptID, app.name))),
  };
}

function createRelay(
  hub: RuntimeHub,
  scope: BrowserExecutionScope,
  parentActorUID: string,
  apps: BrowserAppSpec[],
  allowInspect: boolean,
) {
  const fixed = { ...scope };
  const assertApp = (app: string) => {
    const found = apps.find((v) => v.name === app);
    if (!found)
      throw new Error(`${allowInspect ? "Native Browser" : "Preview Desktop"} App is not declared`);
    return found;
  };
  return {
    async openAppSocket(app: string, req: Request, path: string) {
      const { target } = assertApp(app);
      req.signal.throwIfAborted();
      return hub.openBrowserAppSocket(fixed.attemptID, app, req, path, {
        actorUID: parentActorUID,
        generation: fixed.generation,
        target,
      });
    },
    async requestApp(app: string, req: Request, path: string) {
      assertApp(app);
      req.signal.throwIfAborted();
      return hub.requestBrowserApp(fixed.attemptID, app, req, path);
    },
    async inspect(app: string, signal: AbortSignal) {
      if (!allowInspect) return {};
      assertApp(app);
      signal.throwIfAborted();
      const res = await hub.parentOperation(fixed.attemptID, {
        operationId: crypto.randomUUID(),
        action: "browser-inspection",
        runtimeAttemptId: fixed.attemptID,
        generation: fixed.generation,
        data: JSON.stringify({
          ...wireScope(fixed),
          expiresAt: new Date(Date.now() + 25_000).toISOString(),
          call: { name: "browser-inspection", arguments: { app } },
        }),
      });
      signal.throwIfAborted();
      const ctx = buildBrowserResultInput.shape.structuredContent
        .unwrap()
        .parse(JSON.parse(res.data ?? ""));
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

export function createSubstrateBrowsers(
  database: BrowserDatabase,
  hub: RuntimeHub,
  secret: string,
  installation: SubstrateInstallationConfiguration,
  options: {
    browser?: BrowserInstallation;
    call?: SubstrateCall;
    connect?: typeof connectSubstrateBrowser;
    preemptIdle?: IdlePreemptHandler;
  } = {},
) {
  const connections = new Map<string, { scope: BrowserExecutionScope; client: LiveClient }>();
  const previewSessions = new Map<string, { sessionId: string; target: NativeActorDeleteTarget }>();
  const previewInFlight = new Map<
    string,
    { attemptID: string; promise: Promise<string | undefined> }
  >();
  const call = options.call ?? cachedPersistentControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v1:${id}`).digest("hex");
  const locked = <T>(id: string, work: () => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`native-browser:${id}`, work));
  const dropConnection = (sessionId: string) => {
    connections.get(sessionId)?.client.close();
    connections.delete(sessionId);
  };

  type BrowserSession = {
    scope: BrowserExecutionScope;
    atespace: string;
    actorName: string;
    parentActorUID: string;
    workerSelector: Record<string, string>;
    installation: BrowserInstallation;
    resources: ComputeSize;
    apps: BrowserAppSpec[];
    signal?: AbortSignal | undefined;
    verifyRunning?: boolean;
    allowInspect?: boolean;
    existing?: { templateUid?: string | null; actorUid?: string | null; resumed?: boolean };
    onPatch?(patch: Record<string, unknown>): Promise<void>;
    onOom?(): Promise<void>;
  };

  async function resumeBrowserActor(
    ref: { atespace: string; name: string },
    session: BrowserSession,
  ) {
    if (session.existing?.resumed) return;
    session.signal?.throwIfAborted();
    let resumed: NativeMeta;
    try {
      resumed = await resumeWithIdlePreemption(
        () => call("ResumeActor", { actor: ref }) as Promise<NativeMeta>,
        session.scope.attemptID,
        true,
        options.preemptIdle,
      );
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await session.onOom?.();
      throw cause;
    }
    if (session.verifyRunning) {
      const state =
        (resumed.actor ?? resumed).status?.state ??
        ((await call("GetActor", { actor: ref })) as NativeMeta).status?.state;
      if (state !== "ACTOR_STATE_RUNNING") {
        if (isOomOrMemoryCrash(null, state)) await session.onOom?.();
        throw new Error("Native Browser Actor did not enter running state");
      }
    }
    await session.onPatch?.({ resumeConfirmedAt: new Date().toISOString() });
  }

  async function launchSession(session: BrowserSession) {
    const ref = { atespace: session.atespace, name: session.actorName };
    const { image, ...transport } = session.installation;
    const { scope, atespace, actorName, workerSelector, resources, apps, signal } = session;
    const ensure = (
      kind: "Actor" | "ActorTemplate",
      existing: string | null | undefined,
      createReq: unknown,
      patchKey: "actorUid" | "templateUid",
    ) =>
      ensureNativeResourceUid(call, {
        kind,
        ref,
        existing,
        label: "Native Browser",
        signal,
        createReq,
        onCreated: (uid) => session.onPatch?.({ [patchKey]: uid }) ?? Promise.resolve(),
      });
    const templateUid = await ensure(
      "ActorTemplate",
      session.existing?.templateUid,
      {
        actorTemplate: renderSubstrateBrowserTemplate({
          atespace,
          actorName,
          image,
          workerSelector,
          resources,
          runtimeAttemptId: scope.attemptID,
          generation: scope.generation,
          ...wireScope(scope),
          token: token(scope.id),
          apps,
        }),
      },
      "templateUid",
    );
    const actorUid = await ensure(
      "Actor",
      session.existing?.actorUid,
      {
        actor: {
          metadata: ref,
          actorTemplate: ref,
          workerSelector: { matchLabels: workerSelector },
        },
      },
      "actorUid",
    );
    await resumeBrowserActor(ref, session);
    await session.onPatch?.({ state: "active" });
    try {
      const client = await connect(
        {
          ...transport,
          atespace,
          actorName,
          actorUID: actorUid,
          runtimeAttemptId: scope.attemptID,
          generation: scope.generation,
          scope: wireScope(scope),
          token: token(scope.id),
          apps: apps.map((app) => app.name),
        },
        createRelay(hub, scope, session.parentActorUID, apps, Boolean(session.allowInspect)),
        signal,
      );
      return { templateUid, actorUid, client };
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await session.onOom?.();
      throw cause;
    }
  }

  async function patchState(
    kind: "browser" | "preview",
    attemptID: string,
    sessionId: string,
    patch: Record<string, unknown>,
  ) {
    const jsonPatch = JSON.stringify(patch);
    const [updated] =
      kind === "browser"
        ? await database.client<{ id: string }[]>`
            UPDATE kabiro.browser_session SET native = native || ${jsonPatch}::text::jsonb, updated_at = clock_timestamp()
            WHERE id=${sessionId} AND runtime_attempt_id=${attemptID} AND native IS NOT NULL RETURNING id`
        : await database.client<{ id: string }[]>`
            UPDATE kabiro.runtime_attempt SET preview_desktop = preview_desktop || ${jsonPatch}::text::jsonb, updated_at = clock_timestamp()
            WHERE id=${attemptID} AND preview_desktop->>'sessionId'=${sessionId} RETURNING id`;
    if (updated) await notifyRuntimeAttemptById(database.db, attemptID);
  }

  async function cleanupPreview(
    attemptID: string,
    sessionId: string,
    deleteOpts: NativeActorDeleteTarget,
    opts?: {
      extraPatch?: Record<string, unknown>;
      forceState?: string;
      alwaysUpdate?: boolean;
      swallowUpdateError?: boolean;
    },
  ) {
    const { patch, completed, now } = await deleteNativeActorAndTemplate(call, deleteOpts);
    if (!opts?.alwaysUpdate && !opts?.forceState && !Object.keys(patch).length && !completed)
      return;
    await patchState("preview", attemptID, sessionId, {
      state: opts?.forceState ?? (completed ? "completed" : "intended"),
      completedAt: completed ? now : null,
      ...patch,
      ...opts?.extraPatch,
    }).catch((cause) => {
      reportFailure("Preview Desktop state update failed", { attemptId: attemptID })(cause);
      if (!opts?.swallowUpdateError) throw cause;
    });
  }

  async function closeBrowserResources(scope: BrowserExecutionScope) {
    const [row] = await database.client<{ native: BuildBrowserNativeState | null }[]>`
      SELECT native FROM kabiro.browser_session WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID} LIMIT 1`;
    const n = row?.native;
    if (!n) return;
    const { patch, completed, now } = await deleteNativeActorAndTemplate(call, {
      atespace: n.atespace,
      actorName: n.actorName,
      actorUid: n.actorUid ?? undefined,
      templateUid: n.templateUid ?? undefined,
      actorDone: Boolean(n.actorDeletedAt),
      templateDone: Boolean(n.templateDeletedAt),
    });
    await patchState("browser", scope.attemptID, scope.id, {
      ...patch,
      ...(completed ? { state: "closed", completedAt: now } : {}),
    });
    if (!completed) throw new Error("Native Browser resource deletion did not complete");
  }

  async function recordPreviewAttemptInTx(
    attemptID: string,
    projectID: string,
    atespace: string,
    sessionId: string,
    actorName: string,
    allocated: ComputeSize,
    steppedUpFrom: ComputeSize | null,
    priorOom: ComputeSize | null,
  ) {
    let staleCleanup: NativeActorDeleteTarget | undefined;
    let lastOom = priorOom;
    await database.db.transaction(async (tx) => {
      const [existing] = await tx.execute<{ p: Record<string, unknown> | null }>(
        expression`SELECT preview_desktop AS p FROM kabiro.runtime_attempt WHERE id=${attemptID}`,
      );
      const prev = existing?.p ?? null;
      lastOom = maxComputeSize([lastOom, lastOomSizeOf(prev)]);
      if (prev) {
        const pt = previewTarget(prev);
        if (pt.atespace && pt.actorName && (!pt.actorDone || !pt.templateDone)) staleCleanup = pt;
        if (!pt.actorDone)
          await tx.execute(
            expression`UPDATE kabiro.runtime_attempt SET preview_desktop = NULL WHERE id=${attemptID}`,
          );
      }
      const reserved = await admitComputeIn(tx, projectID, allocated, { burstable: true });
      const next = {
        sessionId,
        templateName: actorName,
        ...initialActorState(atespace, actorName, allocated, reserved),
        ...(steppedUpFrom ? { oomStepUpFrom: steppedUpFrom } : {}),
        ...(lastOom ? { lastOomSize: lastOom } : {}),
      };
      await tx.execute(
        expression`UPDATE kabiro.runtime_attempt SET preview_desktop=${JSON.stringify(next)}::text::jsonb, updated_at=clock_timestamp() WHERE id=${attemptID}`,
      );
      await notifyRuntimeAttemptById(tx, attemptID);
    });
    if (staleCleanup)
      void trackNativeOperation(
        deleteNativeActorAndTemplate(call, staleCleanup)
          .then((r) => {
            if (!r.completed)
              reportFailure("Preview cleanup incomplete", { attemptId: attemptID })(
                new Error("Incomplete"),
              );
          })
          .catch(reportFailure("Preview cleanup failed", { attemptId: attemptID })),
      );
    return lastOom;
  }

  async function createPreviewDesktop(attemptID: string, userID: string) {
    const selected = browserInstallation.safeParse(options.browser ?? configuredBrowserInput());
    if (!selected.success) return undefined;
    const { parent, channelsReady } = await loadReadyParent(
      database.db,
      hub,
      attemptID,
      secret,
      installation.workerSelector,
    );
    if (!parent?.apps.length || !channelsReady) return undefined;
    let lastOom = lastOomSizeOf(parent.previewDesktop);
    let allocated = await resolveBrowserComputeSize(
      database.db,
      parent.projectID,
      "preview",
      installation,
      lastOom,
    );
    let steppedUpFrom: ComputeSize | null = null;

    const launchOnce = async (size: ComputeSize) => {
      const sessionId = crypto.randomUUID();
      const actorName = `preview-browser-${sessionId.replaceAll("-", "")}`;
      const scope: BrowserExecutionScope = {
        id: sessionId,
        turnID: crypto.randomUUID(),
        changeID: null,
        attemptID,
        generation: parent.generation,
        agentSessionID: `ses_preview_${sessionId.slice(0, 8)}`,
        ownerID: createHmac("sha256", secret)
          .update(`preview-desktop:${attemptID}:${userID}:${sessionId}`)
          .digest("hex"),
      };
      lastOom = await recordPreviewAttemptInTx(
        attemptID,
        parent.projectID,
        parent.atespace,
        sessionId,
        actorName,
        size,
        steppedUpFrom,
        lastOom,
      );
      const target: NativeActorDeleteTarget = { atespace: parent.atespace, actorName };
      let client: LiveClient | undefined;
      try {
        const started = await launchSession({
          scope,
          atespace: parent.atespace,
          actorName,
          parentActorUID: parent.uid,
          workerSelector: parent.intent.actorSelector,
          installation: selected.data,
          resources: size,
          apps: parent.apps,
          signal: AbortSignal.timeout(30_000),
          onPatch: (patch) => {
            if (typeof patch["templateUid"] === "string") target.templateUid = patch["templateUid"];
            if (typeof patch["actorUid"] === "string") target.actorUid = patch["actorUid"];
            return patch["templateUid"] || patch["actorUid"]
              ? patchState("preview", attemptID, sessionId, patch)
              : Promise.resolve();
          },
        });
        client = started.client;
        await patchState("preview", attemptID, sessionId, { state: "active" });
        connections.set(sessionId, { scope, client });
        previewSessions.set(attemptID, { sessionId, target });
        return { ok: true as const, sessionId };
      } catch (cause) {
        client?.close();
        const oomFailure = isOomOrMemoryCrash(cause);
        if (oomFailure) lastOom = maxComputeSize([lastOom, size]);
        await cleanupPreview(attemptID, sessionId, target, {
          ...(oomFailure
            ? { extraPatch: { oomCrashed: true, ...(lastOom ? { lastOomSize: lastOom } : {}) } }
            : {}),
          forceState: "failed",
          swallowUpdateError: true,
        });
        return { ok: false as const, cause, oomFailure };
      }
    };

    for (let step = 0; ; step++) {
      const outcome = await launchOnce(allocated);
      if (outcome.ok) return outcome.sessionId;
      const nextSize = step < 2 && outcome.oomFailure ? nextOomStepUp(allocated) : null;
      if (!nextSize) throw outcome.cause;
      steppedUpFrom = allocated;
      allocated = nextSize;
    }
  }

  return {
    prepare: (scope: BrowserExecutionScope, signal?: AbortSignal) =>
      locked(scope.id, async () => {
        if (connections.has(scope.id)) return;
        signal?.throwIfAborted();
        const native = await database.db.transaction(async (tx) => {
          const [session] = await tx.execute<{
            state: string;
            native: BuildBrowserNativeState | null;
          }>(
            expression`SELECT state, native FROM kabiro.browser_session WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID}`,
          );
          if (session?.native) return session.native;
          if (!session || (session.state !== "intended" && session.state !== "active"))
            throw new Error("Native Browser requires its current confirmed Parent binding");
          const { parent: a, channelsReady } = await loadReadyParent(
            tx,
            hub,
            scope.attemptID,
            secret,
            installation.workerSelector,
          );
          if (!a || a.generation !== scope.generation || !a.workspaceId)
            throw new Error("Native Browser requires its confirmed Workspace Actor");
          if (!channelsReady)
            throw new Error("Native Browser requires the current declared App channels");
          const prior = await tx.execute<{ native: BuildBrowserNativeState }>(
            expression`SELECT native FROM kabiro.browser_session WHERE runtime_attempt_id=${scope.attemptID} AND native IS NOT NULL`,
          );
          const maxOom = maxComputeSize(
            prior.map(({ native: n }) => (n.oomCrashed ? readComputeSize(n) : null)),
          );
          const selected = browserInstallation.parse(options.browser ?? configuredBrowserInput());
          const allocated = await resolveBrowserComputeSize(
            tx,
            a.projectID,
            "browser",
            installation,
            maxOom,
          );
          const rendered = renderSubstrateBrowserTemplate({
            atespace: a.atespace,
            image: selected.image,
            workerSelector: a.intent.actorSelector,
            resources: allocated,
            runtimeAttemptId: scope.attemptID,
            generation: scope.generation,
            ...wireScope(scope),
            token: token(scope.id),
            apps: a.apps,
          });
          const reserved = await admitComputeIn(tx, a.projectID, allocated, { burstable: true });
          const created: BuildBrowserNativeState = {
            ...initialActorState(a.atespace, rendered.metadata.name, allocated, reserved),
            resumeConfirmedAt: null,
            intent: {
              version: 1,
              parent: a.intent,
              parentActorUID: a.uid,
              installation: selected,
              apps: a.apps,
            },
          };
          await tx.execute(
            expression`UPDATE kabiro.browser_session SET native=${JSON.stringify(created)}::text::jsonb, updated_at=clock_timestamp() WHERE id=${scope.id}`,
          );
          await notifyRuntimeAttemptById(tx, scope.attemptID);
          return created;
        });
        if (native.actorDeletedAt || native.templateDeletedAt || native.state === "active")
          throw new Error("Native Browser session cannot be reconnected after disconnect");
        const intent = native.intent as unknown as SavedIntent;
        let connectStarted = false;
        try {
          const started = await launchSession({
            scope,
            atespace: native.atespace,
            actorName: native.actorName,
            parentActorUID: intent.parentActorUID,
            workerSelector: intent.parent.actorSelector,
            installation: intent.installation,
            resources: { cpuMilli: native.cpuMilli, memoryMiB: native.memoryMiB },
            apps: intent.apps,
            signal,
            verifyRunning: true,
            allowInspect: true,
            existing: {
              templateUid: native.templateUid,
              actorUid: native.actorUid,
              resumed: Boolean(native.resumeConfirmedAt),
            },
            onPatch: (patch) => {
              if (patch["state"] === "active") connectStarted = true;
              return patchState("browser", scope.attemptID, scope.id, patch);
            },
            onOom: () =>
              patchState("browser", scope.attemptID, scope.id, { oomCrashed: true }).catch(
                reportFailure("Native Browser OOM flag update failed", {
                  attemptId: scope.attemptID,
                  sessionId: scope.id,
                }),
              ),
          });
          connections.set(scope.id, { scope: { ...scope }, client: started.client });
        } catch (cause) {
          if (connectStarted)
            await closeBrowserResources(scope).catch(
              reportFailure("Native Browser cleanup after failed connect failed", {
                attemptId: scope.attemptID,
                sessionId: scope.id,
              }),
            );
          throw cause;
        }
      }),
    async operation(scope: BrowserExecutionScope, operation: SubstrateBrowserOperation) {
      const live = connections.get(scope.id);
      if (!live)
        throw new RuntimeParentOperationError(
          operation.action,
          "browser session requires owned cleanup after parent restart; do not replay a UI mutation",
        );
      try {
        return await live.client.operation(operation);
      } catch (cause) {
        if (cause instanceof SubstrateBrowserOperationError)
          throw new RuntimeParentOperationError(cause.action, cause.message);
        throw cause;
      }
    },
    openVnc(
      sessionId: string,
      opts: { onData: (chunk: Uint8Array) => void; onClose: (reason?: string) => void },
    ) {
      const live = connections.get(sessionId);
      if (!live) throw new Error("Virtual desktop session is not currently active");
      return live.client.openVncStream(opts);
    },
    findLiveSessionForAttempt(attemptId: string) {
      const entry = previewSessions.get(attemptId);
      if (entry && connections.has(entry.sessionId)) return entry.sessionId;
      for (const [sessionId, c] of connections)
        if (c.scope.attemptID === attemptId) return sessionId;
      return undefined;
    },
    async ensurePreviewDesktop(attemptID: string, userID: string) {
      const existing = this.findLiveSessionForAttempt(attemptID);
      if (existing) return existing;
      const [row] = await database.client<{ workspaceId: string | null }[]>`
        SELECT workspace_id AS "workspaceId" FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
      const key = row?.workspaceId ?? attemptID;
      for (;;) {
        const current = this.findLiveSessionForAttempt(attemptID);
        if (current) return current;
        const inflight = previewInFlight.get(key);
        if (!inflight) break;
        if (inflight.attemptID === attemptID) return inflight.promise;
        await inflight.promise.catch(() => {});
      }
      const promise = createPreviewDesktop(attemptID, userID);
      previewInFlight.set(key, { attemptID, promise });
      try {
        return await promise;
      } finally {
        if (previewInFlight.get(key)?.promise === promise) previewInFlight.delete(key);
      }
    },
    async closePreviewDesktop(attemptID: string) {
      const preview = previewSessions.get(attemptID);
      if (!preview) return;
      previewSessions.delete(attemptID);
      dropConnection(preview.sessionId);
      await cleanupPreview(attemptID, preview.sessionId, preview.target, { alwaysUpdate: true });
    },
    async reconcilePreviewDesktops() {
      const rows = await database.client<
        { id: string; workspaceId: string | null; previewDesktop: Record<string, unknown> | null }[]
      >`SELECT id, workspace_id AS "workspaceId", preview_desktop AS "previewDesktop" FROM kabiro.runtime_attempt
        WHERE preview_desktop IS NOT NULL AND ((preview_desktop->>'actorDeletedAt') IS NULL OR (preview_desktop->>'templateDeletedAt') IS NULL)`;
      await runBounded(rows, 8, async (row) => {
        if (previewInFlight.has(row.workspaceId ?? row.id) || !row.previewDesktop) return;
        const sessionId = str(row.previewDesktop, "sessionId") ?? "";
        const target = previewTarget(row.previewDesktop);
        if (!sessionId || connections.has(sessionId) || (target.actorDone && target.templateDone))
          return;
        await cleanupPreview(row.id, sessionId, target).catch(
          reportFailure("Preview Desktop reconciliation skipped an attempt", { attemptId: row.id }),
        );
      });
    },
    close(scope: BrowserExecutionScope) {
      dropConnection(scope.id);
      return locked(scope.id, () => closeBrowserResources(scope));
    },
  };
}
