import { createHmac } from "node:crypto";
import { eq, sql as query } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { notifyRuntimeAttemptById } from "#db/invalidation";
import { runtimeAttempt } from "#db/schema";
import { buildBrowserResultInput } from "#domain/agent-execution";
import type { SystemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources, nextOomStepUp } from "#domain/usage";
import type { connectSubstrateBrowser } from "#runtime-kubernetes/substrate-browser-client";
import type { SubstrateCall } from "#runtime-kubernetes/substrate-control";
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
export type ParentBindingIntent = { actorSelector: Record<string, string>; [k: string]: unknown };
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
  onPatch?(patch: {
    templateUid?: string;
    actorUid?: string;
    resumeConfirmedAt?: string;
    state?: "active";
  }): Promise<void>;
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
  const o = v as { cpuMilli?: unknown; memoryMiB?: unknown } | null;
  return typeof o?.cpuMilli === "number" &&
    o.cpuMilli > 0 &&
    typeof o.memoryMiB === "number" &&
    o.memoryMiB > 0
    ? { cpuMilli: o.cpuMilli, memoryMiB: o.memoryMiB }
    : null;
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
  return {
    patch: {
      ...(actorGone && !actorDone ? { actorDeletedAt: now } : {}),
      ...(templateGone && !templateDone ? { templateDeletedAt: now } : {}),
    } as Record<string, string>,
    completed: actorGone && templateGone,
    now,
  };
}

export async function loadAttemptApps(
  sql: BrowserDatabase["client"] | DatabaseTransaction,
  parent: { id: string; workspaceId: string | null; generation: number },
): Promise<BrowserAppSpec[] | undefined> {
  const [prov] = await sql<
    {
      intent: {
        systemContract?: SystemContract;
        declaration?: {
          channels?: Array<{ name: string; kind: string; target: string; healthPath?: string }>;
        };
      };
    }[]
  >`
    SELECT provision_intent AS intent FROM kabiro.runtime_attempt
    WHERE provision_intent IS NOT NULL AND ${
      parent.workspaceId
        ? sql`workspace_id=${parent.workspaceId} AND generation=${parent.generation}`
        : sql`id=${parent.id}`
    }`;
  if (!prov?.intent) return undefined;
  if (parent.workspaceId)
    return prov.intent.systemContract ? buildAppChannels(prov.intent.systemContract) : undefined;
  return prov.intent.declaration?.channels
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
    await database.client`
      UPDATE kabiro.runtime_attempt
      SET preview_desktop = preview_desktop || ${JSON.stringify({ state: "completed", actorDeletedAt: stale.now, templateDeletedAt: stale.now, completedAt: stale.now })}::jsonb,
          updated_at = clock_timestamp()
      WHERE id=${attemptID} AND preview_desktop IS NOT NULL AND (preview_desktop->>'actorDeletedAt') IS NULL`;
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
    const [parent] = await database.client<
      {
        id: string;
        workspaceId: string | null;
        generation: number;
        atespace: string | null;
        projectID: string;
        uid: string | null;
        intent: ParentBindingIntent | null;
        previewDesktop: Record<string, unknown> | null;
      }[]
    >`
      SELECT id, workspace_id AS "workspaceId", generation::int AS generation, atespace, project_id AS "projectID",
        actor_uid AS uid, NULLIF(meta->'bindingIntent','null'::jsonb) AS intent, preview_desktop AS "previewDesktop"
      FROM kabiro.runtime_attempt
      WHERE id=${attemptID} AND state='ready' AND atespace IS NOT NULL AND deleted_at IS NULL`;
    if (!parent?.uid || !parent.atespace || !parent.intent?.actorSelector) return undefined;
    const apps = await loadAttemptApps(database.client, parent);
    if (!apps?.length || !apps.every((app) => hub.hasAppChannel(attemptID, app.name)))
      return undefined;
    const failed = extractLastOomSize(parent.previewDesktop);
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
        parent.intent.actorSelector,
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
    p: Record<string, unknown>,
  ) {
    const str = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : undefined);
    const sessionId = str("sessionId") ?? "";
    const actorDeletedAt = str("actorDeletedAt");
    const templateDeletedAt = str("templateDeletedAt");
    if (
      !sessionId ||
      connections.has(sessionId) ||
      (actorDeletedAt !== undefined && templateDeletedAt !== undefined)
    )
      return;
    const actorUid = str("actorUid");
    const templateUid = str("templateUid");
    if (
      workspaceId &&
      ((actorDeletedAt === undefined && actorUid === undefined) ||
        (templateDeletedAt === undefined && templateUid === undefined))
    ) {
      const [successor] = await database.client<{ id: string }[]>`
        SELECT id FROM kabiro.runtime_attempt
        WHERE workspace_id=${workspaceId} AND id<>${attemptID} AND deleted_at IS NULL
          AND preview_desktop IS NOT NULL AND (preview_desktop->>'actorDeletedAt') IS NULL LIMIT 1`;
      if (successor) return;
    }
    await cleanupPreview(attemptID, sessionId, {
      atespace: str("atespace") ?? "",
      actorName: str("actorName") ?? "",
      templateName: str("templateName"),
      actorUid,
      templateUid,
      actorDone: actorDeletedAt !== undefined,
      templateDone: templateDeletedAt !== undefined,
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
      const [row] = await database.client<{ workspaceId: string | null }[]>`
        SELECT workspace_id AS "workspaceId" FROM kabiro.runtime_attempt WHERE id=${attemptID}`;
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
      const rows = await database.client<
        { id: string; workspaceId: string | null; previewDesktop: Record<string, unknown> | null }[]
      >`
        SELECT id, workspace_id AS "workspaceId", preview_desktop AS "previewDesktop" FROM kabiro.runtime_attempt
        WHERE preview_desktop IS NOT NULL
          AND ((preview_desktop->>'actorDeletedAt') IS NULL OR (preview_desktop->>'templateDeletedAt') IS NULL)`;
      for (const row of rows) {
        if (previewInFlight.has(row.workspaceId ?? row.id) || !row.previewDesktop) continue;
        await reconcilePreviewRow(row.id, row.workspaceId, row.previewDesktop).catch(
          reportFailure("Preview Desktop reconciliation skipped an attempt", { attemptId: row.id }),
        );
      }
    },
  };
}
