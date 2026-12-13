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
  const gate = (request: Request) => async (send: () => void) =>
    authorize
      ? authorize(() => {
          request.signal.throwIfAborted();
          send();
        })
      : send();
  return {
    async openAppSocket(app: string, request: Request, path: string) {
      const declared = assertApp(app);
      return hub.openBrowserAppSocket(
        fixed.attemptID,
        app,
        request,
        path,
        { actorUID: parentActorUID, generation: fixed.generation, target: declared.target },
        gate(request),
      );
    },
    async requestApp(app: string, request: Request, path: string) {
      assertApp(app);
      return hub.requestBrowserApp(fixed.attemptID, app, request, path, gate(request));
    },
    async inspect(app: string, signal: AbortSignal) {
      if (!authorize) return {};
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

const optStr = (obj: Record<string, unknown>, key: string) =>
  typeof obj[key] === "string" ? (obj[key] as string) : undefined;

const readSize = (v: unknown): ComputeSize | null => {
  if (!v || typeof v !== "object") return null;
  const { cpuMilli, memoryMiB } = v as Record<string, unknown>;
  return typeof cpuMilli === "number" &&
    cpuMilli > 0 &&
    typeof memoryMiB === "number" &&
    memoryMiB > 0
    ? { cpuMilli, memoryMiB }
    : null;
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
  connect: typeof connectSubstrateBrowser;
  token: (id: string) => string;
  connections: Map<string, BrowserConnection>;
}) {
  const { database, hub, secret, installation, call, connect, token, connections } = deps;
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

  const cleanupPayload = (payload: Record<string, unknown>) =>
    deleteBrowserActorAndTemplate(call, {
      atespace: optStr(payload, "atespace") ?? "",
      actorName: optStr(payload, "actorName") ?? "",
      templateName: optStr(payload, "templateName"),
      actorUid: optStr(payload, "actorUid"),
      templateUid: optStr(payload, "templateUid"),
      actorDone: optStr(payload, "actorDeletedAt") !== undefined,
      templateDone: optStr(payload, "templateDeletedAt") !== undefined,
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
    const rendered = renderBrowserTemplate(
      parent.atespace,
      selected.image,
      frozen.actorSelector,
      allocated,
      scope,
      token(sessionId),
      apps,
      actorName,
    );
    const ref = { atespace: parent.atespace, name: actorName };
    const staleCleanup = await deleteBrowserActorAndTemplate(call, {
      atespace: parent.atespace,
      actorName,
    });
    if (!staleCleanup.completed) {
      throw new Error("Previous Preview Desktop cleanup did not complete");
    }
    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [existing] = await db
        .select({ previewDesktop: runtimeAttempt.previewDesktop })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID))
        .for("no key update");
      const prev = existing?.previewDesktop ?? null;
      const lastOomSize = extractLastOomSize(prev);
      if (prev && !optStr(prev, "actorDeletedAt")) {
        await db
          .update(runtimeAttempt)
          .set({ previewDesktop: null })
          .where(eq(runtimeAttempt.id, attemptID));
      }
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
      templateUid = (
        (await call("CreateActorTemplate", { actorTemplate: rendered })) as {
          metadata: { uid: string };
        }
      ).metadata.uid;
      await updatePreview(attemptID, sessionId, { templateUid });
      actorUid = (
        (await call("CreateActor", {
          actor: {
            metadata: ref,
            actorTemplate: ref,
            workerSelector: { matchLabels: frozen.actorSelector },
          },
        })) as { metadata: { uid: string } }
      ).metadata.uid;
      await updatePreview(attemptID, sessionId, { actorUid });
      await call("ResumeActor", { actor: ref });
      client = await connect(
        buildBrowserConnectInput(
          selected,
          parent.atespace,
          actorName,
          actorUid,
          scope,
          token(sessionId),
          apps,
        ),
        createBrowserRelay(hub, scope, parent.uid, apps),
        AbortSignal.timeout(30_000),
      );
      await updatePreview(attemptID, sessionId, { state: "active" });
      connections.set(sessionId, { scope, actorUID: actorUid, client });
      previewSessions.set(attemptID, {
        sessionId,
        atespace: parent.atespace,
        actorName,
        uid: actorUid,
        templateUid,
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
    const sessionId = optStr(payload, "sessionId");
    if (
      !sessionId ||
      connections.has(sessionId) ||
      (optStr(payload, "actorDeletedAt") && optStr(payload, "templateDeletedAt"))
    )
      return;
    const needsUidlessActorDelete =
      !optStr(payload, "actorDeletedAt") && !optStr(payload, "actorUid");
    const needsUidlessTemplateDelete =
      !optStr(payload, "templateDeletedAt") && !optStr(payload, "templateUid");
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
    const { patch, completed, now } = await cleanupPayload(payload);
    if (Object.keys(patch).length > 0 || completed)
      await updatePreview(attemptID, sessionId, {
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
