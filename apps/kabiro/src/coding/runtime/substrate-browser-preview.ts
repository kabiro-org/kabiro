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

export const browserInstallation = z.strictObject({
  image: z.string().regex(/^[a-zA-Z0-9.:/_-]+@sha256:[a-f0-9]{64}$/),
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

export const sameBrowserScope = (left: BrowserExecutionScope, right: BrowserExecutionScope) =>
  (
    ["id", "turnID", "changeID", "attemptID", "generation", "agentSessionID", "ownerID"] as const
  ).every((key) => left[key] === right[key]);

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

export const renderBrowserTemplate = (
  atespace: string,
  image: string,
  workerSelector: Record<string, string>,
  resources: ComputeSize,
  scope: BrowserExecutionScope,
  token: string,
  apps: BrowserAppSpec[],
  actorName?: string,
) =>
  renderSubstrateBrowserTemplate({
    atespace,
    ...(actorName ? { actorName } : {}),
    image,
    workerSelector,
    resources,
    runtimeAttemptId: scope.attemptID,
    generation: scope.generation,
    sessionId: scope.id,
    turnId: scope.turnID,
    agentSessionId: scope.agentSessionID,
    ownerId: scope.ownerID,
    token,
    apps,
  });

export const buildBrowserConnectInput = (
  installation: BrowserInstallation,
  atespace: string,
  actorName: string,
  actorUID: string,
  scope: BrowserExecutionScope,
  token: string,
  apps: BrowserAppSpec[],
) => {
  const { image: _image, ...transport } = installation;
  return {
    ...transport,
    atespace,
    actorName,
    actorUID,
    runtimeAttemptId: scope.attemptID,
    generation: scope.generation,
    scope: {
      sessionId: scope.id,
      turnId: scope.turnID,
      agentSessionId: scope.agentSessionID,
      ownerId: scope.ownerID,
    },
    token,
    apps: apps.map((app) => app.name),
  };
};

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

export async function loadWorkspaceContractApps(
  db: ReturnType<typeof drizzleTransaction> | BrowserDatabase["db"],
  workspaceId: string,
  generation: number,
): Promise<BrowserAppSpec[] | undefined> {
  const [prov] = await db
    .select({ intent: runtimeAttempt.provisionIntent })
    .from(runtimeAttempt)
    .where(
      and(
        eq(runtimeAttempt.workspaceId, workspaceId),
        eq(runtimeAttempt.generation, generation),
        isNotNull(runtimeAttempt.provisionIntent),
      ),
    );
  return prov
    ? buildAppChannels(
        systemContract.parse(z.object({ systemContract }).parse(prov.intent).systemContract),
      )
    : undefined;
}

type PreviewParent = {
  id: string;
  workspaceId: string | null;
  generation: number;
  atespace: string;
  projectID: string;
  uid: string;
  intent: unknown;
};
type PreviewSessionEntry = {
  sessionId: string;
  atespace: string;
  actorName: string;
  uid: string;
  templateUid: string;
};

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

const readSize = (v: unknown): ComputeSize | null => {
  const parsed = computeSizeSchema.safeParse(v);
  return parsed.success ? parsed.data : null;
};

function extractLastOomSize(existing: Record<string, unknown> | null): ComputeSize | null {
  if (!existing) return null;
  const saved = readSize(existing["lastOomSize"]);
  const cur = existing["oomCrashed"] === true ? readSize(existing) : null;
  return saved && cur ? (cur.memoryMiB > saved.memoryMiB ? cur : saved) : (saved ?? cur);
}

async function loadPreviewApps(
  database: BrowserDatabase,
  parent: PreviewParent,
): Promise<BrowserAppSpec[] | undefined> {
  if (parent.workspaceId)
    return loadWorkspaceContractApps(database.db, parent.workspaceId, parent.generation);
  const [prov] = await database.db
    .select({ intent: runtimeAttempt.provisionIntent })
    .from(runtimeAttempt)
    .where(and(eq(runtimeAttempt.id, parent.id), isNotNull(runtimeAttempt.provisionIntent)));
  const channels = (
    prov?.intent as {
      declaration?: {
        channels?: Array<{ name: string; kind: string; target: string; healthPath?: string }>;
      };
    } | null
  )?.declaration?.channels;
  return channels
    ?.filter((ch) => ch.kind === "app")
    .map((ch) => ({
      name: ch.name,
      kind: "app" as const,
      target: ch.target,
      healthPath: ch.healthPath,
    }));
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
  const previewSessions = new Map<string, PreviewSessionEntry>();
  const previewInFlight = new Map<
    string,
    { attemptID: string; promise: Promise<string | undefined> }
  >();

  async function loadPreviewKey(attemptID: string): Promise<string> {
    const [row] = await database.db
      .select({ workspaceId: runtimeAttempt.workspaceId })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, attemptID));
    return row?.workspaceId ?? attemptID;
  }

  async function mutatePreview(
    attemptID: string,
    transform: (cur: Record<string, unknown>) => Record<string, unknown> | null,
  ) {
    try {
      await database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const [row] = await db
          .select({ previewDesktop: runtimeAttempt.previewDesktop })
          .from(runtimeAttempt)
          .where(eq(runtimeAttempt.id, attemptID))
          .for("no key update");
        const next = row?.previewDesktop ? transform(row.previewDesktop) : null;
        if (!next) return;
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

  const updatePreview = (attemptID: string, sessionId: string, patch: Record<string, unknown>) =>
    mutatePreview(attemptID, (cur) =>
      cur["sessionId"] === sessionId ? { ...cur, ...patch } : null,
    );

  const cleanupPayload = (p: z.infer<typeof previewDesktopFields>) =>
    deleteBrowserActorAndTemplate(call, {
      atespace: p.atespace,
      actorName: p.actorName,
      templateName: p.templateName,
      actorUid: p.actorUid,
      templateUid: p.templateUid,
      actorDone: p.actorDeletedAt !== undefined,
      templateDone: p.templateDeletedAt !== undefined,
    });

  async function launchPreview(input: {
    attemptID: string;
    userID: string;
    parent: PreviewParent;
    frozen: z.infer<typeof parentInput>;
    selected: BrowserInstallation;
    apps: BrowserAppSpec[];
    allocated: ComputeSize;
    steppedUpFrom: ComputeSize | null;
  }): Promise<
    { ok: true; sessionId: string } | { ok: false; cause: unknown; oomFailure: boolean }
  > {
    const { attemptID, userID, parent, frozen, selected, apps, allocated, steppedUpFrom } = input;
    const sessionId = crypto.randomUUID();
    const actorName = `preview-browser-${(parent.workspaceId ?? attemptID).replaceAll("-", "")}`;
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
    const staleCleanup = await deleteBrowserActorAndTemplate(call, {
      atespace: parent.atespace,
      actorName,
    });
    if (!staleCleanup.completed) {
      throw new Error("Previous Preview Desktop cleanup did not complete");
    }
    // Persist confirmed stale actor deletion before admission so admitComputeIn does not
    // double-count the deleted preview desktop or leave a phantom reservation if admission fails.
    await database.db
      .update(runtimeAttempt)
      .set({
        previewDesktop: query`${runtimeAttempt.previewDesktop} || ${JSON.stringify({
          state: "completed",
          actorDeletedAt: staleCleanup.now,
          templateDeletedAt: staleCleanup.now,
          completedAt: staleCleanup.now,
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
            state: "intended",
            atespace: parent.atespace,
            actorName,
            templateName: actorName,
            actorUid: null,
            templateUid: null,
            actorDeletedAt: null,
            templateDeletedAt: null,
            ...allocated,
            reservedCpuMilli: reserved.cpuMilli,
            reservedMemoryMiB: reserved.memoryMiB,
            ...(steppedUpFrom ? { oomStepUpFrom: steppedUpFrom } : {}),
            ...(lastOomSize ? { lastOomSize } : {}),
            completedAt: null,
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
        atespace: parent.atespace,
        actorName,
        parentActorUID: parent.uid,
        workerSelector: frozen.actorSelector,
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
        atespace: parent.atespace,
        actorName,
        uid: started.actorUid,
        templateUid: started.templateUid,
      });
      return { ok: true, sessionId };
    } catch (cause) {
      client?.close();
      const { patch, completed, now } = await deleteBrowserActorAndTemplate(call, {
        atespace: parent.atespace,
        actorName,
        actorUid,
        templateUid,
      });
      const oomFailure = isOomOrMemoryCrash(cause);
      await updatePreview(attemptID, sessionId, {
        state: "failed",
        completedAt: completed ? now : null,
        ...patch,
        ...(oomFailure ? { oomCrashed: true } : {}),
      }).catch(() => {});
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
    const bound: PreviewParent = { ...parent, uid: parent.uid, atespace: parent.atespace };
    const frozen = parentInput.parse(bound.intent);
    const apps = await loadPreviewApps(database, bound);
    if (!apps?.length || !apps.every((app) => hub.hasAppChannel(attemptID, app.name)))
      return undefined;
    const failed = extractLastOomSize(parent.previewDesktop ?? null);
    let allocated = await resolveBrowserComputeSize(
      database.client,
      bound.projectID,
      "preview",
      installation,
      failed ? nextOomStepUp(failed) : null,
    );
    let steppedUpFrom: ComputeSize | null = null;
    for (let step = 0; ; step++) {
      const outcome = await launchPreview({
        attemptID,
        userID,
        parent: bound,
        frozen,
        selected: selected.data,
        apps,
        allocated,
        steppedUpFrom,
      });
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
    const needsUidlessActorDelete = p.actorDeletedAt === undefined && p.actorUid === undefined;
    const needsUidlessTemplateDelete =
      p.templateDeletedAt === undefined && p.templateUid === undefined;
    if ((needsUidlessActorDelete || needsUidlessTemplateDelete) && workspaceId) {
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
    const { patch, completed, now } = await cleanupPayload(p);
    if (Object.keys(patch).length > 0 || completed)
      await updatePreview(attemptID, p.sessionId, {
        state: completed ? "completed" : "intended",
        completedAt: completed ? now : null,
        ...patch,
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
      const key = await loadPreviewKey(attemptID);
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
      const { patch, completed, now } = await deleteBrowserActorAndTemplate(call, {
        atespace: preview.atespace,
        actorName: preview.actorName,
        actorUid: preview.uid,
        templateUid: preview.templateUid,
      });
      await updatePreview(attemptID, preview.sessionId, {
        state: completed ? "completed" : "intended",
        completedAt: completed ? now : null,
        ...patch,
      });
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
