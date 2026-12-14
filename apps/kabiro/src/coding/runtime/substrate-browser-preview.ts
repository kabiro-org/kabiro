import { createHmac } from "node:crypto";
import { and, eq, isNotNull, isNull, ne, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { runtimeAttempt } from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import { systemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources, nextOomStepUp } from "#domain/usage";
import type { connectSubstrateBrowser } from "#runtime-kubernetes/substrate-browser-client";
import {
  nativeRuntime,
  type SubstrateCall,
  substrateConnection,
} from "#runtime-kubernetes/substrate-control";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/api";
import { admitComputeIn } from "../../platform/usage/compute";
import type { RuntimeHub } from "./hub";
import {
  applyOomStepUp,
  buildAppChannels,
  deleteNativeResource,
  type SubstrateInstallationConfiguration,
  substrateDigestImageSchema,
} from "./substrate-configuration";
import {
  isOomOrMemoryCrash,
  renderSubstrateBrowserTemplate,
  substrateBrowserResources,
  substratePreviewDesktopResources,
} from "./substrate-template";

export type BrowserDatabase = ReturnType<typeof createDatabase>;
export type BrowserAppSpec = {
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
export type BrowserExecutionAuthority = (send: (expiresAt: string) => void) => Promise<void>;
export type BrowserConnection = {
  scope: BrowserExecutionScope;
  actorUID: string;
  client: Awaited<ReturnType<typeof connectSubstrateBrowser>>;
};
type BrowserLifecyclePatch = {
  templateUid?: string;
  actorUid?: string;
  resumeConfirmedAt?: string;
  state?: "active";
};
export type StartBrowserActor = (opts: {
  scope: BrowserExecutionScope;
  atespace: string;
  actorName: string;
  parentActorUID: string;
  workerSelector: Record<string, string>;
  installation: BrowserInstallation;
  resources: ComputeSize;
  apps: BrowserAppSpec[];
  authorize?: BrowserExecutionAuthority | undefined;
  signal?: AbortSignal | undefined;
  verifyRunning?: boolean | undefined;
  existing?: { templateUid?: string | null; actorUid?: string | null; resumed?: boolean };
  onPatch?(patch: BrowserLifecyclePatch): Promise<void>;
  onOom?(): Promise<void>;
}) => Promise<{ templateUid: string; actorUid: string; client: BrowserConnection["client"] }>;

export const browserInstallation = z.strictObject({
  image: substrateDigestImageSchema,
  routerURL: z.url().refine((value) => {
    const u = new URL(value);
    return (
      u.protocol === "wss:" &&
      u.pathname === "/" &&
      !u.username &&
      !u.password &&
      !u.search &&
      !u.hash
    );
  }),
  caFile: z.string().startsWith("/"),
  credentialFile: z.string().startsWith("/"),
});
export type BrowserInstallation = z.infer<typeof browserInstallation>;

export const parentInput = z.object({
  connection: substrateConnection,
  atespaceUID: z.uuid(),
  runtime: nativeRuntime,
  actorSelector: z.record(z.string(), z.string()),
});

const computeSizeSchema = z.object({
  cpuMilli: z.number().positive(),
  memoryMiB: z.number().positive(),
});

const previewDesktopFields = z.object({
  sessionId: z.string().catch(""),
  atespace: z.string().catch(""),
  actorName: z.string().catch(""),
  templateName: z.string().optional().catch(undefined),
  actorUid: z.string().optional().catch(undefined),
  templateUid: z.string().optional().catch(undefined),
  actorDeletedAt: z.string().optional().catch(undefined),
  templateDeletedAt: z.string().optional().catch(undefined),
});

export const configuredSubstrateBrowser = () =>
  browserInstallation.parse({
    image: process.env["KABIRO_BROWSER_TOOLS_IMAGE"],
    routerURL: process.env["KABIRO_SUBSTRATE_ROUTER_URL"] ?? "wss://atenet-router.ate-system.svc",
    caFile:
      process.env["KABIRO_SUBSTRATE_ROUTER_CA_FILE"] ?? "/run/kabiro/substrate-control/ca.pem",
    credentialFile:
      process.env["KABIRO_SUBSTRATE_ROUTER_CREDENTIAL_FILE"] ??
      "/run/kabiro/substrate-control/credential-bundle.pem",
  });

const SCOPE_KEYS = [
  "id",
  "turnID",
  "changeID",
  "attemptID",
  "generation",
  "agentSessionID",
  "ownerID",
] as const;
export const sameBrowserScope = (l: BrowserExecutionScope, r: BrowserExecutionScope) =>
  SCOPE_KEYS.every((k) => l[k] === r[k]);

export function maxComputeSize(
  sizes: Iterable<ComputeSize | null | undefined>,
): ComputeSize | null {
  let max: ComputeSize | null = null;
  for (const s of sizes) if (s && (!max || s.memoryMiB > max.memoryMiB)) max = s;
  return max;
}

const readSize = (v: unknown): ComputeSize | null => {
  const parsed = computeSizeSchema.safeParse(v);
  return parsed.success ? parsed.data : null;
};

const extractLastOomSize = (existing: Record<string, unknown> | null) =>
  existing
    ? maxComputeSize([
        readSize(existing["lastOomSize"]),
        existing["oomCrashed"] === true ? readSize(existing) : null,
      ])
    : null;

export const initialNativeActorState = (
  atespace: string,
  actorName: string,
  allocated: ComputeSize,
  reserved: ComputeSize,
) => ({
  state: "intended" as const,
  atespace,
  actorName,
  ...allocated,
  reservedCpuMilli: reserved.cpuMilli,
  reservedMemoryMiB: reserved.memoryMiB,
  templateUid: null,
  actorUid: null,
  actorDeletedAt: null,
  templateDeletedAt: null,
  completedAt: null,
});

export const renderBrowserTemplate = (opts: {
  atespace: string;
  actorName?: string;
  image: string;
  workerSelector: Record<string, string>;
  resources: ComputeSize;
  scope: BrowserExecutionScope;
  token: string;
  apps: BrowserAppSpec[];
}) =>
  renderSubstrateBrowserTemplate({
    atespace: opts.atespace,
    ...(opts.actorName ? { actorName: opts.actorName } : {}),
    image: opts.image,
    workerSelector: opts.workerSelector,
    resources: opts.resources,
    runtimeAttemptId: opts.scope.attemptID,
    generation: opts.scope.generation,
    sessionId: opts.scope.id,
    turnId: opts.scope.turnID,
    agentSessionId: opts.scope.agentSessionID,
    ownerId: opts.scope.ownerID,
    token: opts.token,
    apps: opts.apps,
  });

export async function resolveBrowserComputeSize(
  sql: BrowserDatabase["client"] | DatabaseTransaction,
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
      : kind === "preview" && br
        ? {
            cpuMilli: Math.min(br.cpuMilli, substratePreviewDesktopResources.cpuMilli),
            memoryMiB: Math.min(br.memoryMiB, substratePreviewDesktopResources.memoryMiB),
          }
        : kind === "preview"
          ? computeTierResources("small", "preview")
          : (br ?? substrateBrowserResources);
  return applyOomStepUp(base, stepped);
}

export async function admitBrowserCall<T>(
  authorize: BrowserExecutionAuthority | undefined,
  send: () => Promise<T>,
): Promise<T> {
  if (authorize) {
    let admitted = false;
    await authorize(() => {
      if (admitted) throw new Error("Native Browser operation was already dispatched");
      admitted = true;
    });
    if (!admitted) throw new Error("Native Browser dispatch was not admitted");
  }
  return send();
}

export async function deleteBrowserActorAndTemplate(
  call: SubstrateCall,
  opts: {
    atespace: string;
    actorName: string;
    templateName?: string | undefined;
    actorUid?: string | undefined;
    templateUid?: string | undefined;
    actorDone?: boolean | undefined;
    templateDone?: boolean | undefined;
  },
) {
  const { atespace, actorName, actorDone = false, templateDone = false } = opts;
  const templateName = opts.templateName ?? actorName;
  const actorGone =
    actorDone || !atespace || !actorName
      ? true
      : await deleteNativeResource(call, "actor", { atespace, name: actorName }, opts.actorUid);
  const templateGone =
    templateDone || !atespace || !templateName
      ? true
      : actorGone
        ? await deleteNativeResource(
            call,
            "template",
            { atespace, name: templateName },
            opts.templateUid,
          )
        : false;
  const now = new Date().toISOString();
  const patch: Record<string, string> = {
    ...(actorGone && !actorDone ? { actorDeletedAt: now } : {}),
    ...(templateGone && !templateDone ? { templateDeletedAt: now } : {}),
  };
  return { patch, completed: actorGone && templateGone, now };
}

export async function loadAttemptApps(
  db: ReturnType<typeof drizzleTransaction> | BrowserDatabase["db"],
  parent: { id: string; workspaceId: string | null; generation: number },
): Promise<BrowserAppSpec[] | undefined> {
  const [prov] = await db
    .select({ intent: runtimeAttempt.provisionIntent })
    .from(runtimeAttempt)
    .where(
      and(
        parent.workspaceId
          ? and(
              eq(runtimeAttempt.workspaceId, parent.workspaceId),
              eq(runtimeAttempt.generation, parent.generation),
            )
          : eq(runtimeAttempt.id, parent.id),
        isNotNull(runtimeAttempt.provisionIntent),
      ),
    );
  if (!prov) return undefined;
  if (parent.workspaceId)
    return buildAppChannels(
      systemContract.parse(z.object({ systemContract }).parse(prov.intent).systemContract),
    );
  const channels = (
    prov.intent as {
      declaration?: {
        channels?: Array<{ name: string; kind: string; target: string; healthPath?: string }>;
      };
    } | null
  )?.declaration?.channels;
  return channels
    ?.filter((ch) => ch.kind === "app")
    .map(({ name, target, healthPath }) => ({ name, kind: "app" as const, target, healthPath }));
}

export function createBrowserRelay(
  hub: RuntimeHub,
  scope: BrowserExecutionScope,
  parentActorUID: string,
  apps: BrowserAppSpec[],
  authorize?: BrowserExecutionAuthority,
) {
  const fixed = { ...scope };
  const label = authorize ? "Native Browser" : "Preview Desktop";
  const assertApp = (app: string) => {
    const declared = apps.find((v) => v.name === app);
    if (!declared) throw new Error(`${label} App is not declared`);
    return declared;
  };
  const authorizeOnce = async (signal: AbortSignal, missingMessage: string): Promise<string> => {
    if (!authorize) {
      signal.throwIfAborted();
      return "";
    }
    let expiresAt: string | undefined;
    await authorize((expiry) => {
      signal.throwIfAborted();
      expiresAt = expiry;
    });
    if (expiresAt === undefined) throw new Error(missingMessage);
    signal.throwIfAborted();
    return expiresAt;
  };
  return {
    async openAppSocket(app: string, request: Request, path: string) {
      const declared = assertApp(app);
      await authorizeOnce(request.signal, `${label} App WebSocket was not admitted`);
      return hub.openBrowserAppSocket(fixed.attemptID, app, request, path, {
        actorUID: parentActorUID,
        generation: fixed.generation,
        target: declared.target,
      });
    },
    async requestApp(app: string, request: Request, path: string) {
      assertApp(app);
      await authorizeOnce(request.signal, `${label} App request was not admitted`);
      return hub.requestBrowserApp(fixed.attemptID, app, request, path);
    },
    async inspect(app: string, signal: AbortSignal) {
      if (!authorize) return {};
      assertApp(app);
      const expiresAt = await authorizeOnce(
        signal,
        "Native Browser Source observation was not admitted",
      );
      const response = await hub.parentOperation(fixed.attemptID, {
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

export function createPreviewDesktopController(deps: {
  database: BrowserDatabase;
  hub: RuntimeHub;
  secret: string;
  installation: SubstrateInstallationConfiguration;
  browser?: BrowserInstallation | undefined;
  call: SubstrateCall;
  startActor: StartBrowserActor;
  connections: Map<string, BrowserConnection>;
}) {
  const { database, hub, secret, installation, call, startActor, connections } = deps;
  const previewSessions = new Map<
    string,
    { sessionId: string; atespace: string; actorName: string; uid: string; templateUid: string }
  >();
  const previewInFlight = new Map<
    string,
    { attemptID: string; promise: Promise<string | undefined> }
  >();

  async function updatePreview(
    attemptID: string,
    sessionId: string,
    patch: Record<string, unknown>,
  ) {
    try {
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [row] = await db
          .select({ previewDesktop: runtimeAttempt.previewDesktop })
          .from(runtimeAttempt)
          .where(eq(runtimeAttempt.id, attemptID))
          .for("no key update");
        if (!row?.previewDesktop || row.previewDesktop["sessionId"] !== sessionId) return;
        const next: Record<string, unknown> = { ...row.previewDesktop, ...patch };
        const lastOomSize = extractLastOomSize(next);
        if (lastOomSize) next["lastOomSize"] = lastOomSize;
        await db
          .update(runtimeAttempt)
          .set({ previewDesktop: next, updatedAt: query`clock_timestamp()` })
          .where(eq(runtimeAttempt.id, attemptID));
        await notifyRuntimeAttemptById(sql, attemptID);
      });
    } catch (cause) {
      reportFailure("Preview Desktop state update failed", { attemptId: attemptID })(cause);
      throw cause;
    }
  }

  async function cleanupPreview(
    attemptID: string,
    sessionId: string,
    deleteOpts: Parameters<typeof deleteBrowserActorAndTemplate>[1],
    opts?: {
      extraPatch?: Record<string, unknown>;
      forceState?: string;
      alwaysUpdate?: boolean;
      swallowUpdateError?: boolean;
    },
  ) {
    const { patch, completed, now } = await deleteBrowserActorAndTemplate(call, deleteOpts);
    if (opts?.alwaysUpdate || opts?.forceState || Object.keys(patch).length > 0 || completed) {
      const update = updatePreview(attemptID, sessionId, {
        state: opts?.forceState ?? (completed ? "completed" : "intended"),
        completedAt: completed ? now : null,
        ...patch,
        ...opts?.extraPatch,
      });
      await (opts?.swallowUpdateError ? update.catch(() => {}) : update);
    }
  }

  async function launchPreviewAttempt(
    attemptID: string,
    userID: string,
    parent: {
      atespace: string;
      uid: string;
      projectID: string;
      generation: number;
      actorName: string;
    },
    workerSelector: Record<string, string>,
    selected: BrowserInstallation,
    apps: BrowserAppSpec[],
    allocated: ComputeSize,
    steppedUpFrom: ComputeSize | null,
  ): Promise<{ ok: true; sessionId: string } | { ok: false; cause: unknown; oomFailure: boolean }> {
    const { atespace, actorName } = parent;
    const sessionId = crypto.randomUUID();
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
    const stale = await deleteBrowserActorAndTemplate(call, { atespace, actorName });
    if (!stale.completed) throw new Error("Previous Preview Desktop cleanup did not complete");
    // Persist confirmed stale actor deletion before admission so admitComputeIn does not
    // double-count the deleted preview desktop or leave a phantom reservation if admission fails.
    await database.db
      .update(runtimeAttempt)
      .set({
        previewDesktop: query`${runtimeAttempt.previewDesktop} || ${JSON.stringify({
          state: "completed",
          actorDeletedAt: stale.now,
          templateDeletedAt: stale.now,
          completedAt: stale.now,
        })}::jsonb`,
        updatedAt: query`clock_timestamp()`,
      })
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          isNotNull(runtimeAttempt.previewDesktop),
          query`(${runtimeAttempt.previewDesktop}->>'actorDeletedAt') IS NULL`,
        ),
      );
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [existing] = await db
        .select({ previewDesktop: runtimeAttempt.previewDesktop })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID))
        .for("no key update");
      const lastOomSize = extractLastOomSize(existing?.previewDesktop ?? null);
      const reserved = await admitComputeIn(sql, parent.projectID, allocated, { burstable: true });
      await db
        .update(runtimeAttempt)
        .set({
          previewDesktop: {
            sessionId,
            templateName: actorName,
            ...initialNativeActorState(atespace, actorName, allocated, reserved),
            ...(steppedUpFrom ? { oomStepUpFrom: steppedUpFrom } : {}),
            ...(lastOomSize ? { lastOomSize } : {}),
          },
          updatedAt: query`clock_timestamp()`,
        })
        .where(eq(runtimeAttempt.id, attemptID));
      await notifyRuntimeAttemptById(sql, attemptID);
    });
    let templateUid: string | undefined;
    let actorUid: string | undefined;
    let client: BrowserConnection["client"] | undefined;
    try {
      const started = await startActor({
        scope,
        atespace,
        actorName,
        parentActorUID: parent.uid,
        workerSelector,
        installation: selected,
        resources: allocated,
        apps,
        signal: AbortSignal.timeout(30_000),
        onPatch: (patch) => {
          if (patch.templateUid) templateUid = patch.templateUid;
          if (patch.actorUid) actorUid = patch.actorUid;
          return patch.templateUid || patch.actorUid
            ? updatePreview(attemptID, sessionId, patch)
            : Promise.resolve();
        },
      });
      client = started.client;
      await updatePreview(attemptID, sessionId, { state: "active" });
      connections.set(sessionId, { scope, actorUID: started.actorUid, client });
      previewSessions.set(attemptID, {
        sessionId,
        atespace,
        actorName,
        uid: started.actorUid,
        templateUid: started.templateUid,
      });
      return { ok: true, sessionId };
    } catch (cause) {
      client?.close();
      const oomFailure = isOomOrMemoryCrash(cause);
      await cleanupPreview(
        attemptID,
        sessionId,
        { atespace, actorName, actorUid, templateUid },
        {
          ...(oomFailure ? { extraPatch: { oomCrashed: true } } : {}),
          forceState: "failed",
          swallowUpdateError: true,
        },
      );
      return { ok: false, cause, oomFailure };
    }
  }

  async function createPreviewDesktop(attemptID: string, userID: string) {
    const selected = browserInstallation.safeParse(deps.browser ?? configuredSubstrateBrowser());
    if (!selected.success) return undefined;
    const [parent] = await database.db
      .select({
        id: runtimeAttempt.id,
        workspaceId: runtimeAttempt.workspaceId,
        generation: runtimeAttempt.generation,
        atespace: runtimeAttempt.atespace,
        projectID: runtimeAttempt.projectId,
        uid: runtimeAttempt.actorUid,
        intent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
        previewDesktop: runtimeAttempt.previewDesktop,
      })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          eq(runtimeAttempt.state, "ready"),
          isNotNull(runtimeAttempt.atespace),
          isNull(runtimeAttempt.deletedAt),
        ),
      );
    if (!parent?.uid || !parent.atespace) return undefined;
    const frozen = parentInput.parse(parent.intent);
    const apps = await loadAttemptApps(database.db, parent);
    if (!apps?.length || !apps.every((app) => hub.hasAppChannel(attemptID, app.name)))
      return undefined;
    const failed = extractLastOomSize(parent.previewDesktop ?? null);
    let allocated = await resolveBrowserComputeSize(
      database.client,
      parent.projectID,
      "preview",
      installation,
      failed ? nextOomStepUp(failed) : null,
    );
    let steppedUpFrom: ComputeSize | null = null;
    const actorName = `preview-browser-${(parent.workspaceId ?? attemptID).replaceAll("-", "")}`;
    for (let step = 0; ; step++) {
      const outcome = await launchPreviewAttempt(
        attemptID,
        userID,
        {
          atespace: parent.atespace,
          uid: parent.uid,
          projectID: parent.projectID,
          generation: parent.generation,
          actorName,
        },
        frozen.actorSelector,
        selected.data,
        apps,
        allocated,
        steppedUpFrom,
      );
      if (outcome.ok) return outcome.sessionId;
      const nextSize = step < 2 && outcome.oomFailure ? nextOomStepUp(allocated) : null;
      if (!nextSize) throw outcome.cause;
      steppedUpFrom = allocated;
      allocated = nextSize;
    }
  }

  async function reconcilePreviewRow(
    attemptID: string,
    workspaceId: string | null,
    payload: Record<string, unknown>,
  ) {
    const p = previewDesktopFields.parse(payload);
    if (
      !p.sessionId ||
      connections.has(p.sessionId) ||
      (p.actorDeletedAt !== undefined && p.templateDeletedAt !== undefined)
    )
      return;
    const uidless =
      (p.actorDeletedAt === undefined && p.actorUid === undefined) ||
      (p.templateDeletedAt === undefined && p.templateUid === undefined);
    if (uidless && workspaceId) {
      const [successor] = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.workspaceId, workspaceId),
            ne(runtimeAttempt.id, attemptID),
            isNull(runtimeAttempt.deletedAt),
            isNotNull(runtimeAttempt.previewDesktop),
            query`(${runtimeAttempt.previewDesktop}->>'actorDeletedAt') IS NULL`,
          ),
        )
        .limit(1);
      if (successor) return;
    }
    await cleanupPreview(attemptID, p.sessionId, {
      atespace: p.atespace,
      actorName: p.actorName,
      templateName: p.templateName,
      actorUid: p.actorUid,
      templateUid: p.templateUid,
      actorDone: p.actorDeletedAt !== undefined,
      templateDone: p.templateDeletedAt !== undefined,
    });
  }

  return {
    previewSessions,
    async ensurePreviewDesktop(
      attemptID: string,
      userID: string,
      findExisting: () => string | undefined,
    ) {
      const existing = findExisting();
      if (existing) return existing;
      const [row] = await database.db
        .select({ workspaceId: runtimeAttempt.workspaceId })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID));
      const key = row?.workspaceId ?? attemptID;
      for (;;) {
        const current = findExisting();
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
      await cleanupPreview(
        attemptID,
        preview.sessionId,
        {
          atespace: preview.atespace,
          actorName: preview.actorName,
          actorUid: preview.uid,
          templateUid: preview.templateUid,
        },
        { alwaysUpdate: true },
      );
    },
    async reconcilePreviewDesktops() {
      const rows = await database.db
        .select({
          id: runtimeAttempt.id,
          workspaceId: runtimeAttempt.workspaceId,
          previewDesktop: runtimeAttempt.previewDesktop,
        })
        .from(runtimeAttempt)
        .where(
          and(
            isNotNull(runtimeAttempt.previewDesktop),
            query`((${runtimeAttempt.previewDesktop}->>'actorDeletedAt') IS NULL OR (${runtimeAttempt.previewDesktop}->>'templateDeletedAt') IS NULL)`,
          ),
        );
      for (const row of rows) {
        const key = row.workspaceId ?? row.id;
        if (previewInFlight.has(key) || !row.previewDesktop) continue;
        try {
          await reconcilePreviewRow(row.id, row.workspaceId, row.previewDesktop);
        } catch (cause) {
          reportFailure("Preview Desktop reconciliation skipped an attempt", { attemptId: row.id })(
            cause,
          );
        }
      }
    },
  };
}
