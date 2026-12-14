import { createHmac } from "node:crypto";
import { z } from "zod";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import type { BuildBrowserNativeState } from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import type { SystemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources, nextOomStepUp } from "#domain/usage";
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
import { withRuntimeSingleflight } from "../../platform/installation/maintenance";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/api";
import { admitComputeIn } from "../../platform/usage/compute";
import { runBounded } from "../../shared/run-bounded";
import { type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { type IdlePreemptHandler, resumeWithIdlePreemption } from "./idle";
import { trackNativeOperation } from "./native-lock";
import {
  applyOomStepUp,
  deleteNativeResource,
  type SubstrateInstallationConfiguration,
  substrateDigestImageSchema,
} from "./substrate-configuration";
import {
  buildAppChannels,
  isOomOrMemoryCrash,
  renderSubstrateBrowserTemplate,
  substrateBrowserResources,
  substratePreviewDesktopResources,
} from "./substrate-template";

type BrowserDatabase = ReturnType<typeof createDatabase>;
type BrowserSQL = BrowserDatabase["client"] | DatabaseTransaction;
type BrowserAppSpec = {
  name: string;
  kind: "app";
  target: string;
  healthPath?: string | undefined;
};
export type BrowserExecutionScope = {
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
type NativeRes = { metadata?: { uid?: string; version?: string }; status?: { state?: string } };
type NativeMeta = NativeRes & { actor?: NativeRes };
type ParentIntent = { actorSelector: Record<string, string>; [k: string]: unknown };
type SavedIntent = {
  parent: ParentIntent;
  parentActorUID: string;
  installation: BrowserInstallation;
  apps: BrowserAppSpec[];
};
type Ref = { atespace: string; name: string };
type DeleteTarget = {
  atespace: string;
  actorName: string;
  templateName?: string | undefined;
  actorUid?: string | undefined;
  templateUid?: string | undefined;
  actorDone?: boolean | undefined;
  templateDone?: boolean | undefined;
};
type LiveClient = Awaited<ReturnType<typeof connectSubstrateBrowser>>;
type BrowserActorSession = {
  scope: BrowserExecutionScope;
  atespace: string;
  actorName: string;
  parentActorUID: string;
  workerSelector: Record<string, string>;
  installation: BrowserInstallation;
  resources: ComputeSize;
  apps: BrowserAppSpec[];
  signal?: AbortSignal | undefined;
  verifyRunning?: boolean | undefined;
  allowInspect?: boolean | undefined;
  existing?: { templateUid?: string | null; actorUid?: string | null; resumed?: boolean };
  onPatch?(patch: Record<string, unknown>): Promise<void>;
  onOom?(): Promise<void>;
};

const DEFAULT_SC = "/run/kabiro/substrate-control";
const configuredBrowser = (e = process.env) =>
  browserInstallation.parse({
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
const maxSize = (sizes: Array<ComputeSize | null>) =>
  sizes.reduce<ComputeSize | null>(
    (m, s) => (s && (!m || s.memoryMiB > m.memoryMiB) ? s : m),
    null,
  );
const readSize = (v: unknown): ComputeSize | null => {
  const { cpuMilli, memoryMiB } = (v ?? {}) as { cpuMilli?: unknown; memoryMiB?: unknown };
  return typeof cpuMilli === "number" &&
    cpuMilli > 0 &&
    typeof memoryMiB === "number" &&
    memoryMiB > 0
    ? { cpuMilli, memoryMiB }
    : null;
};
const lastOomSizeOf = (p: Record<string, unknown> | null) =>
  p ? maxSize([readSize(p["lastOomSize"]), p["oomCrashed"] === true ? readSize(p) : null]) : null;
const previewTarget = (p: Record<string, unknown>): DeleteTarget => ({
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

async function resolveComputeSize(
  sql: BrowserSQL,
  projectID: string,
  kind: "browser" | "preview",
  installation: SubstrateInstallationConfiguration,
  stepped: ComputeSize | null,
) {
  const { effective } = await policyIn(sql, projectID);
  const br = installation.browserResources;
  const base: ComputeSize =
    effective.computeTier !== "small"
      ? computeTierResources(effective.computeTier, kind)
      : kind === "preview"
        ? br
          ? {
              cpuMilli: Math.min(br.cpuMilli, substratePreviewDesktopResources.cpuMilli),
              memoryMiB: Math.min(br.memoryMiB, substratePreviewDesktopResources.memoryMiB),
            }
          : computeTierResources("small", "preview")
        : (br ?? substrateBrowserResources);
  return applyOomStepUp(base, stepped);
}

type ReadyParentRow = {
  id: string;
  workspaceId: string | null;
  generation: number;
  atespace: string | null;
  projectID: string;
  uid: string | null;
  intent: ParentIntent | null;
  previewDesktop: Record<string, unknown> | null;
};

async function loadReadyParent(sql: BrowserSQL, hub: RuntimeHub, attemptID: string) {
  const [a] = await sql<ReadyParentRow[]>`
    SELECT id, workspace_id AS "workspaceId", generation::int AS generation, atespace, project_id AS "projectID",
      actor_uid AS uid, NULLIF(meta->'bindingIntent','null'::jsonb) AS intent, preview_desktop AS "previewDesktop"
    FROM kabiro.runtime_attempt WHERE id=${attemptID} AND state='ready' AND atespace IS NOT NULL AND deleted_at IS NULL`;
  if (!a?.uid || !a.atespace || !a.intent?.actorSelector)
    return { parent: null, channelsReady: false };
  const [prov] = await sql<
    Array<{
      intent: {
        systemContract?: SystemContract;
        declaration?: { channels?: Array<BrowserAppSpec & { kind: string }> };
      };
    }>
  >`SELECT provision_intent AS intent FROM kabiro.runtime_attempt WHERE provision_intent IS NOT NULL AND ${
    a.workspaceId
      ? sql`workspace_id=${a.workspaceId} AND generation=${a.generation}`
      : sql`id=${a.id}`
  }`;
  const apps: BrowserAppSpec[] | undefined = !prov?.intent
    ? undefined
    : a.workspaceId
      ? prov.intent.systemContract
        ? buildAppChannels(prov.intent.systemContract)
        : undefined
      : prov.intent.declaration?.channels
          ?.filter((c) => c.kind === "app")
          .map(({ name, target, healthPath }) => ({
            name,
            kind: "app" as const,
            target,
            healthPath,
          }));
  return {
    parent: apps ? { ...a, atespace: a.atespace, uid: a.uid, intent: a.intent, apps } : null,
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
  const label = allowInspect ? "Native Browser" : "Preview Desktop";
  const assertApp = (app: string) => {
    const found = apps.find((v) => v.name === app);
    if (!found) throw new Error(`${label} App is not declared`);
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
      const data = JSON.stringify({
        ...wireScope(fixed),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        call: { name: "browser-inspection", arguments: { app } },
      });
      const res = await hub.parentOperation(fixed.attemptID, {
        operationId: crypto.randomUUID(),
        action: "browser-inspection",
        runtimeAttemptId: fixed.attemptID,
        generation: fixed.generation,
        data,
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
  const connections = new Map<
    string,
    { scope: BrowserExecutionScope; actorUID: string; client: LiveClient }
  >();
  const previewSessions = new Map<string, { sessionId: string; target: DeleteTarget }>();
  const previewInFlight = new Map<
    string,
    { attemptID: string; promise: Promise<string | undefined> }
  >();
  const versions = new Map<string, string>();
  const call = options.call ?? createPersistentSubstrateControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v1:${id}`).digest("hex");
  const locked = <T>(id: string, work: () => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`native-browser:${id}`, work));

  async function deleteResource(kind: "actor" | "template", ref: Ref, uid?: string) {
    const key = `${kind}:${ref.atespace}/${ref.name}`;
    const version = versions.get(key);
    if (uid && version) {
      try {
        await call(kind === "actor" ? "DeleteActor" : "DeleteActorTemplate", {
          ...(kind === "actor" ? { actor: ref } : { actorTemplate: ref }),
          options: { uid, version },
        });
        versions.delete(key);
        return true;
      } catch (cause) {
        if (cause instanceof SubstrateRPCError && cause.code === "NotFound") {
          versions.delete(key);
          return true;
        }
      }
    }
    const gone = await deleteNativeResource(call, kind, ref, uid);
    if (gone) versions.delete(key);
    return gone;
  }

  async function deleteActorAndTemplate(opts: DeleteTarget) {
    const { atespace, actorName, actorDone = false, templateDone = false } = opts;
    const tpl = opts.templateName ?? actorName;
    const actorGone =
      actorDone ||
      !atespace ||
      !actorName ||
      (await deleteResource("actor", { atespace, name: actorName }, opts.actorUid));
    const templateGone =
      templateDone ||
      !atespace ||
      !tpl ||
      (actorGone && (await deleteResource("template", { atespace, name: tpl }, opts.templateUid)));
    const now = new Date().toISOString();
    return {
      patch: {
        ...(actorGone && !actorDone ? { actorDeletedAt: now } : {}),
        ...(templateGone && !templateDone ? { templateDeletedAt: now } : {}),
      } as Record<string, string>,
      completed: actorGone && templateGone,
      now,
    };
  }

  async function ensureResource(
    kind: "ActorTemplate" | "Actor",
    ref: Ref,
    existing: string | null | undefined,
    createReq: unknown,
    session: BrowserActorSession,
    uidField: "templateUid" | "actorUid",
  ) {
    if (existing) return existing;
    session.signal?.throwIfAborted();
    let res: NativeMeta;
    try {
      res = (await call(`Create${kind}`, createReq)) as NativeMeta;
    } catch (cause) {
      if (cause instanceof SubstrateRPCError && cause.code === "AlreadyExists")
        res = (await call(
          `Get${kind}`,
          kind === "Actor" ? { actor: ref } : { actorTemplate: ref },
        )) as NativeMeta;
      else throw cause;
    }
    const uid = res.metadata?.uid ?? "";
    if (!uid) throw new Error(`Native Browser ${kind} UID is missing`);
    if (res.metadata?.version)
      versions.set(
        `${kind === "Actor" ? "actor" : "template"}:${ref.atespace}/${ref.name}`,
        res.metadata.version,
      );
    await session.onPatch?.({ [uidField]: uid });
    return uid;
  }

  async function resumeBrowserActor(ref: Ref, session: BrowserActorSession) {
    if (session.existing?.resumed) return;
    session.signal?.throwIfAborted();
    let resumed: NativeMeta | undefined;
    try {
      await resumeWithIdlePreemption(
        async () => {
          resumed = (await call("ResumeActor", { actor: ref })) as NativeMeta;
        },
        session.scope.attemptID,
        true,
        options.preemptIdle,
      );
    } catch (cause) {
      if (isOomOrMemoryCrash(cause)) await session.onOom?.();
      throw cause;
    }
    const observed = resumed?.actor ?? resumed;
    if (observed?.metadata?.version)
      versions.set(`actor:${ref.atespace}/${ref.name}`, observed.metadata.version);
    if (session.verifyRunning) {
      const state =
        observed?.status?.state ??
        ((await call("GetActor", { actor: ref })) as NativeMeta).status?.state;
      if (state !== "ACTOR_STATE_RUNNING") {
        if (isOomOrMemoryCrash(null, state)) await session.onOom?.();
        throw new Error("Native Browser Actor did not enter running state");
      }
    }
    await session.onPatch?.({ resumeConfirmedAt: new Date().toISOString() });
  }

  async function launchBrowserActorSession(session: BrowserActorSession) {
    const ref: Ref = { atespace: session.atespace, name: session.actorName };
    const { image, ...transport } = session.installation;
    const { scope, atespace, actorName, workerSelector, resources, apps, signal } = session;
    const templateUid = await ensureResource(
      "ActorTemplate",
      ref,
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
      session,
      "templateUid",
    );
    const actorUid = await ensureResource(
      "Actor",
      ref,
      session.existing?.actorUid,
      {
        actor: {
          metadata: ref,
          actorTemplate: ref,
          workerSelector: { matchLabels: workerSelector },
        },
      },
      session,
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

  async function patchBrowserNative(
    scope: Pick<BrowserExecutionScope, "id" | "attemptID">,
    patch: Partial<BuildBrowserNativeState>,
  ) {
    const [updated] = await database.client<{ id: string }[]>`
      UPDATE kabiro.browser_session SET native = native || ${JSON.stringify(patch)}::jsonb, updated_at = clock_timestamp()
      WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID} AND native IS NOT NULL RETURNING id`;
    if (updated) await notifyRuntimeAttemptById(database.db, scope.attemptID);
  }

  async function updatePreview(
    attemptID: string,
    sessionId: string,
    patch: Record<string, unknown>,
  ) {
    try {
      const [updated] = await database.client<{ id: string }[]>`
        UPDATE kabiro.runtime_attempt
        SET preview_desktop = preview_desktop || ${JSON.stringify(patch)}::jsonb, updated_at = clock_timestamp()
        WHERE id=${attemptID} AND preview_desktop->>'sessionId'=${sessionId} RETURNING id`;
      if (updated) await notifyRuntimeAttemptById(database.db, attemptID);
    } catch (cause) {
      reportFailure("Preview Desktop state update failed", { attemptId: attemptID })(cause);
      throw cause;
    }
  }

  async function cleanupPreview(
    attemptID: string,
    sessionId: string,
    deleteOpts: DeleteTarget,
    opts?: {
      extraPatch?: Record<string, unknown>;
      forceState?: string;
      alwaysUpdate?: boolean;
      swallowUpdateError?: boolean;
    },
  ) {
    const { patch, completed, now } = await deleteActorAndTemplate(deleteOpts);
    if (!opts?.alwaysUpdate && !opts?.forceState && !Object.keys(patch).length && !completed)
      return;
    const update = updatePreview(attemptID, sessionId, {
      state: opts?.forceState ?? (completed ? "completed" : "intended"),
      completedAt: completed ? now : null,
      ...patch,
      ...opts?.extraPatch,
    });
    await (opts?.swallowUpdateError ? update.catch(() => {}) : update);
  }

  async function bindBrowserSession(scope: BrowserExecutionScope) {
    return database.client.begin(async (sql) => {
      const [session] = await sql<{ state: string; native: BuildBrowserNativeState | null }[]>`
        SELECT state, native FROM kabiro.browser_session WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID}`;
      if (session?.native) return session.native;
      if (!session || (session.state !== "intended" && session.state !== "active"))
        throw new Error("Native Browser requires its current confirmed Parent binding");
      const { parent: a, channelsReady } = await loadReadyParent(sql, hub, scope.attemptID);
      if (!a || a.generation !== scope.generation || !a.workspaceId)
        throw new Error("Native Browser requires its confirmed Workspace Actor");
      if (!channelsReady)
        throw new Error("Native Browser requires the current declared App channels");
      const prior = await sql<{ native: BuildBrowserNativeState }[]>`
        SELECT native FROM kabiro.browser_session WHERE runtime_attempt_id=${scope.attemptID} AND native IS NOT NULL`;
      const maxOom = maxSize(prior.map(({ native: n }) => (n.oomCrashed ? readSize(n) : null)));
      const selected = browserInstallation.parse(options.browser ?? configuredBrowser());
      const allocated = await resolveComputeSize(
        sql,
        a.projectID,
        "browser",
        installation,
        maxOom ? nextOomStepUp(maxOom) : null,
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
      const reserved = await admitComputeIn(sql, a.projectID, allocated, { burstable: true });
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
      await sql`UPDATE kabiro.browser_session SET native=${JSON.stringify(created)}::jsonb, updated_at=clock_timestamp() WHERE id=${scope.id}`;
      await notifyRuntimeAttemptById(sql, scope.attemptID);
      return created;
    });
  }

  async function closeBrowserResources(scope: BrowserExecutionScope) {
    const [row] = await database.client<{ native: BuildBrowserNativeState | null }[]>`
      SELECT native FROM kabiro.browser_session WHERE id=${scope.id} AND runtime_attempt_id=${scope.attemptID} LIMIT 1`;
    const n = row?.native;
    if (!n) return;
    const { patch, completed, now } = await deleteActorAndTemplate({
      atespace: n.atespace,
      actorName: n.actorName,
      actorUid: n.actorUid ?? undefined,
      templateUid: n.templateUid ?? undefined,
      actorDone: Boolean(n.actorDeletedAt),
      templateDone: Boolean(n.templateDeletedAt),
    });
    await patchBrowserNative(scope, {
      ...patch,
      ...(completed ? { state: "closed", completedAt: now } : {}),
    });
    if (!completed) throw new Error("Native Browser resource deletion did not complete");
  }

  async function createPreviewDesktop(attemptID: string, userID: string) {
    const selected = browserInstallation.safeParse(options.browser ?? configuredBrowser());
    if (!selected.success) return undefined;
    const { parent, channelsReady } = await loadReadyParent(database.client, hub, attemptID);
    if (!parent?.apps.length || !channelsReady) return undefined;
    let lastOom = lastOomSizeOf(parent.previewDesktop);
    let allocated = await resolveComputeSize(
      database.client,
      parent.projectID,
      "preview",
      installation,
      lastOom ? nextOomStepUp(lastOom) : null,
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
      let staleCleanup: DeleteTarget | undefined;
      await database.client.begin(async (sql) => {
        const [existing] = await sql<{ p: Record<string, unknown> | null }[]>`
          SELECT preview_desktop AS p FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
        const prev = existing?.p ?? null;
        lastOom = maxSize([lastOom, lastOomSizeOf(prev)]);
        if (prev) {
          const prevTarget = previewTarget(prev);
          if (
            prevTarget.atespace &&
            prevTarget.actorName &&
            (!prevTarget.actorDone || !prevTarget.templateDone)
          )
            staleCleanup = prevTarget;
          if (!prevTarget.actorDone)
            await sql`UPDATE kabiro.runtime_attempt SET preview_desktop = NULL WHERE id=${attemptID}`;
        }
        const reserved = await admitComputeIn(sql, parent.projectID, size, { burstable: true });
        const next = {
          sessionId,
          templateName: actorName,
          ...initialActorState(parent.atespace, actorName, size, reserved),
          ...(steppedUpFrom ? { oomStepUpFrom: steppedUpFrom } : {}),
          ...(lastOom ? { lastOomSize: lastOom } : {}),
        };
        await sql`UPDATE kabiro.runtime_attempt SET preview_desktop=${JSON.stringify(next)}::jsonb, updated_at=clock_timestamp() WHERE id=${attemptID}`;
        await notifyRuntimeAttemptById(sql, attemptID);
      });
      if (staleCleanup)
        void trackNativeOperation(
          deleteActorAndTemplate(staleCleanup)
            .then((r) => {
              if (!r.completed)
                reportFailure("Preview cleanup incomplete", { attemptId: attemptID })(
                  new Error("Incomplete"),
                );
            })
            .catch(reportFailure("Preview cleanup failed", { attemptId: attemptID })),
        );
      const target: DeleteTarget = { atespace: parent.atespace, actorName };
      let client: LiveClient | undefined;
      try {
        const started = await launchBrowserActorSession({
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
              ? updatePreview(attemptID, sessionId, patch)
              : Promise.resolve();
          },
        });
        client = started.client;
        await updatePreview(attemptID, sessionId, { state: "active" });
        connections.set(sessionId, { scope, actorUID: started.actorUid, client });
        previewSessions.set(attemptID, { sessionId, target });
        return { ok: true as const, sessionId };
      } catch (cause) {
        client?.close();
        const oomFailure = isOomOrMemoryCrash(cause);
        if (oomFailure) lastOom = maxSize([lastOom, size]);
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
        const native = await bindBrowserSession(scope);
        if (native.actorDeletedAt || native.templateDeletedAt || native.state === "active")
          throw new Error("Native Browser session cannot be reconnected after disconnect");
        const intent = native.intent as unknown as SavedIntent;
        let connectStarted = false;
        try {
          const started = await launchBrowserActorSession({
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
              return patchBrowserNative(scope, patch as Partial<BuildBrowserNativeState>);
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
      if (!live) {
        if (operation.action === "browser-renew") return {};
        throw new RuntimeParentOperationError(
          operation.action,
          "browser session requires owned cleanup after parent restart; do not replay a UI mutation",
        );
      }
      try {
        return await live.client.operation(operation);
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
      connections.get(preview.sessionId)?.client.close();
      connections.delete(preview.sessionId);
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
      connections.get(scope.id)?.client.close();
      connections.delete(scope.id);
      return locked(scope.id, () => closeBrowserResources(scope));
    },
  };
}
