import { createHmac } from "node:crypto";
import { and, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction, withAdvisoryLock } from "#db/client";
import { operation as operationTable, runtimeAttempt, substrateProvision } from "#db/schema";
import {
  type ComputeSize,
  computeTierResources,
  nextOomStepUp,
} from "#domain/conversation/execution-policy";
import { systemContract } from "#domain/system-contract/system-contract";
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
import { policyIn } from "../usage/api";
import { admitComputeIn } from "../usage/compute";
import { type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { trackNativeOperation } from "./native-lock";
import { isOomOrMemoryCrash } from "./substrate-browser-binding";
import {
  type BrowserConnection,
  closeBrowserResources,
  prepareBrowserConnection,
} from "./substrate-browser-lifecycle";
import {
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
  substratePreviewDesktopResources,
} from "./substrate-browser-template";
import type { SubstrateInstallationConfiguration } from "./substrate-workspaces";

export type { BrowserExecutionAuthority, BrowserExecutionScope };

const PREVIEW_DESKTOP_KIND = "runtime.preview_desktop";
const PREVIEW_DESKTOP_SCOPE = "runtime_attempt";

type PreviewMetadata = { metadata?: { uid?: string; version?: string } };

async function deletePreviewResource(
  call: SubstrateCall,
  kind: "actor" | "template",
  ref: { atespace: string; name: string },
  expectedUid?: string,
): Promise<boolean> {
  const getMethod = kind === "actor" ? "GetActor" : "GetActorTemplate";
  const deleteMethod = kind === "actor" ? "DeleteActor" : "DeleteActorTemplate";
  const request = kind === "actor" ? { actor: ref } : { actorTemplate: ref };
  let observed: PreviewMetadata | undefined;
  try {
    observed = (await call(getMethod, request)) as PreviewMetadata;
  } catch (cause) {
    if (cause instanceof SubstrateRPCError && cause.code === "NotFound") return true;
    return false;
  }
  const uid = observed?.metadata?.uid;
  const version = observed?.metadata?.version;
  if (!uid || !version) return false;
  if (expectedUid && uid !== expectedUid) return true;
  try {
    await call(deleteMethod, { ...request, options: { uid, version } });
    return true;
  } catch (cause) {
    if (cause instanceof SubstrateRPCError && cause.code === "NotFound") return true;
    return false;
  }
}

type PreviewAppSpec = {
  name: string;
  kind: "app";
  target: string;
  healthPath?: string | undefined;
};

type PreviewParentAttempt = {
  id: string;
  workspaceId: string | null;
  generation: number;
  atespace: string;
  projectID: string;
  uid: string;
  intent: unknown;
};

async function loadPreviewParentApps(
  database: BrowserDatabase,
  parent: PreviewParentAttempt,
): Promise<PreviewAppSpec[] | undefined> {
  if (parent.workspaceId) {
    const [provision] = await database.db
      .select({ intent: substrateProvision.intent })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.ownerId, parent.workspaceId),
          eq(substrateProvision.kind, "workspace"),
          eq(substrateProvision.generation, parent.generation),
        ),
      );
    if (!provision) return undefined;
    const contract = systemContract.parse(
      z.object({ systemContract }).parse(provision.intent).systemContract,
    );
    return contract.apps.map((app) => ({
      name: app.id === contract.primaryApp ? "app" : `app-${app.id}`,
      kind: "app" as const,
      target: `http://127.0.0.1:${app.port}`,
      healthPath: app.healthPath,
    }));
  }
  const isolatedMeta = z
    .object({
      isolatedKind: z.enum(["staging", "verification", "publication", "workspace"]),
      isolatedID: z.uuid(),
    })
    .safeParse(parent.intent);
  if (!isolatedMeta.success) return undefined;
  const [provision] = await database.db
    .select({ intent: substrateProvision.intent })
    .from(substrateProvision)
    .where(
      and(
        eq(substrateProvision.ownerId, isolatedMeta.data.isolatedID),
        eq(substrateProvision.kind, isolatedMeta.data.isolatedKind),
        eq(substrateProvision.generation, parent.generation),
      ),
    );
  if (!provision) return undefined;
  const declared = z
    .object({
      declaration: z.object({
        channels: z.array(
          z.object({
            name: z.string().min(1),
            kind: z.string(),
            target: z.string().url(),
            healthPath: z.string().optional(),
          }),
        ),
      }),
    })
    .safeParse(provision.intent);
  if (!declared.success) return undefined;
  return declared.data.declaration.channels
    .filter((channel) => channel.kind === "app")
    .map((channel) => ({
      name: channel.name,
      kind: "app" as const,
      target: channel.target,
      healthPath: channel.healthPath,
    }));
}

function readOptionalString(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === "string" ? value : undefined;
}

// Two concrete native resources in the existing Attempt's Atespace. No private
// Docker, global Owner credential, WorkerPool provisioning or lifecycle loop.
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
  const previewSessions = new Map<
    string,
    {
      sessionId: string;
      atespace: string;
      actorName: string;
      uid: string;
      templateName: string;
      templateUid: string;
    }
  >();
  const previewInFlight = new Map<string, Promise<string | undefined>>();

  async function readAttemptPreviewStepUp(attemptID: string): Promise<ComputeSize | null> {
    const [failed] = await database.client<Array<{ cpuMilli: number; memoryMiB: number }>>`
      SELECT (payload->>'cpuMilli')::int AS "cpuMilli",
             (payload->>'memoryMiB')::int AS "memoryMiB"
      FROM kabiro.operation
      WHERE kind = ${PREVIEW_DESKTOP_KIND}
        AND scope_type = ${PREVIEW_DESKTOP_SCOPE}
        AND scope_id = ${attemptID}
        AND (payload->>'oomCrashed')::boolean = true
      ORDER BY (payload->>'memoryMiB')::int DESC
      LIMIT 1`;
    if (!failed?.memoryMiB || !failed.cpuMilli) return null;
    return nextOomStepUp(failed);
  }
  const call = options.call ?? createPersistentSubstrateControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v1:${id}`).digest("hex");
  const deps = {
    database,
    hub,
    installation,
    browser: options.browser,
    call,
    connect,
    token,
  };

  async function locked<T>(id: string, work: () => Promise<T>) {
    return trackNativeOperation(
      withAdvisoryLock(
        database,
        `native-browser:${id}`,
        async (sql) => {
          const [current] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
          if (current?.name !== installation.database)
            throw new Error("Native Browser database differs from its installation");
          return await work();
        },
        { hash: "64" },
      ),
    );
  }

  async function resolveInitialPreviewSize(
    projectID: string,
    attemptID: string,
  ): Promise<ComputeSize> {
    const projectPolicy = await policyIn(database.client, projectID);
    const tierPreview = computeTierResources(projectPolicy.effective.computeTier, "preview");
    const baseAllocated: ComputeSize =
      projectPolicy.effective.computeTier === "small" && installation.browserResources
        ? {
            cpuMilli: Math.min(
              installation.browserResources.cpuMilli,
              substratePreviewDesktopResources.cpuMilli,
            ),
            memoryMiB: Math.min(
              installation.browserResources.memoryMiB,
              substratePreviewDesktopResources.memoryMiB,
            ),
          }
        : tierPreview;
    const priorEscalation = await readAttemptPreviewStepUp(attemptID);
    if (priorEscalation && priorEscalation.memoryMiB > baseAllocated.memoryMiB) {
      return {
        cpuMilli: Math.max(baseAllocated.cpuMilli, priorEscalation.cpuMilli),
        memoryMiB: priorEscalation.memoryMiB,
      };
    }
    return baseAllocated;
  }

  function createPreviewRelay(
    attemptID: string,
    parent: PreviewParentAttempt,
    apps: PreviewAppSpec[],
  ) {
    return {
      async openAppSocket(app: string, request: Request, path: string) {
        const declared = apps.find((value) => value.name === app);
        if (!declared) throw new Error("Preview Desktop App is not declared");
        return hub.openBrowserAppSocket(
          attemptID,
          app,
          request,
          path,
          { actorUID: parent.uid, generation: parent.generation, target: declared.target },
          async (send) => send(),
        );
      },
      async requestApp(app: string, request: Request, path: string) {
        if (!apps.some((value) => value.name === app))
          throw new Error("Preview Desktop App is not declared");
        return hub.requestBrowserApp(attemptID, app, request, path, async (send) => send());
      },
      async inspect() {
        return {};
      },
    };
  }

  async function launchPreviewAttempt(input: {
    attemptID: string;
    userID: string;
    parent: PreviewParentAttempt;
    frozen: z.infer<typeof parentInput>;
    selected: BrowserInstallation;
    apps: PreviewAppSpec[];
    allocated: ComputeSize;
    steppedUpFrom: ComputeSize | null;
  }): Promise<
    { ok: true; sessionId: string } | { ok: false; cause: unknown; oomFailure: boolean }
  > {
    const { attemptID, userID, parent, frozen, selected, apps, allocated, steppedUpFrom } = input;
    const sessionId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    const ownerId = createHmac("sha256", secret)
      .update(`preview-desktop:${attemptID}:${userID}:${sessionId}`)
      .digest("hex");
    const rendered = renderSubstrateBrowserTemplate({
      atespace: parent.atespace,
      image: selected.image,
      workerSelector: frozen.actorSelector,
      resources: allocated,
      runtimeAttemptId: attemptID,
      generation: parent.generation,
      sessionId,
      turnId,
      agentSessionId: `ses_preview_${sessionId.slice(0, 8)}`,
      ownerId,
      token: token(sessionId),
      apps,
    });
    const actorName = rendered.metadata.name;
    const ref = { atespace: parent.atespace, name: actorName };

    // Persist intent and admit compute budget (with burstable overcommit)
    // BEFORE creating any external Substrate resource so pod restarts can
    // always reconcile orphans.
    await database.client.begin(async (sql) => {
      const reserved = await admitComputeIn(sql, parent.projectID, allocated, {
        burstable: true,
      });
      await drizzleTransaction(sql)
        .insert(operationTable)
        .values({
          id: sessionId,
          kind: PREVIEW_DESKTOP_KIND,
          scopeType: PREVIEW_DESKTOP_SCOPE,
          scopeId: attemptID,
          idempotencyKey: `${PREVIEW_DESKTOP_KIND}:${sessionId}`,
          activeKey: null,
          state: "intended",
          payload: {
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
          },
          result: null,
          completedAt: null,
        });
    });

    const patchPreviewIntent = (patch: Record<string, unknown>) =>
      database.db
        .update(operationTable)
        .set({
          payload: query`${operationTable.payload} || ${JSON.stringify(patch)}::jsonb`,
        })
        .where(and(eq(operationTable.id, sessionId), eq(operationTable.kind, PREVIEW_DESKTOP_KIND)))
        .catch(() => {});

    let templateUid: string | undefined;
    let actorUid: string | undefined;
    try {
      const createdTemplate = (await call("CreateActorTemplate", {
        actorTemplate: rendered,
      })) as { metadata: { uid: string } };
      templateUid = createdTemplate.metadata.uid;
      await patchPreviewIntent({ templateUid });
      const created = (await call("CreateActor", {
        actor: {
          metadata: ref,
          actorTemplate: ref,
          workerSelector: { matchLabels: frozen.actorSelector },
        },
      })) as { metadata: { uid: string } };
      actorUid = created.metadata.uid;
      await patchPreviewIntent({ actorUid });
      await call("ResumeActor", { actor: ref });

      const { image: _image, ...transport } = selected;
      const scope: BrowserExecutionScope = {
        id: sessionId,
        turnID: turnId,
        changeID: null,
        attemptID,
        generation: parent.generation,
        agentSessionID: `ses_preview_${sessionId.slice(0, 8)}`,
        ownerID: ownerId,
      };
      const client = await connect(
        {
          ...transport,
          atespace: parent.atespace,
          actorName,
          actorUID: actorUid,
          runtimeAttemptId: attemptID,
          generation: parent.generation,
          scope: { sessionId, turnId, agentSessionId: scope.agentSessionID, ownerId },
          token: token(sessionId),
          apps: apps.map((app) => app.name),
        },
        createPreviewRelay(attemptID, parent, apps),
        AbortSignal.timeout(30_000),
      );
      connections.set(sessionId, { scope, actorUID: actorUid, client });
      previewSessions.set(attemptID, {
        sessionId,
        atespace: parent.atespace,
        actorName,
        uid: actorUid,
        templateName: actorName,
        templateUid,
      });
      await database.db
        .update(operationTable)
        .set({ state: "active" })
        .where(and(eq(operationTable.id, sessionId), eq(operationTable.kind, PREVIEW_DESKTOP_KIND)))
        .catch(() => {});
      return { ok: true, sessionId };
    } catch (cause) {
      const now = new Date().toISOString();
      const actorGone = actorUid ? await deletePreviewResource(call, "actor", ref, actorUid) : true;
      const templateGone = templateUid
        ? await deletePreviewResource(
            call,
            "template",
            { atespace: parent.atespace, name: actorName },
            templateUid,
          )
        : true;
      const oomFailure = isOomOrMemoryCrash(cause);
      await database.db
        .update(operationTable)
        .set({
          state: "failed",
          completedAt: actorGone && templateGone ? query`now()` : null,
          payload: query`${operationTable.payload} || ${JSON.stringify({
            ...(actorGone ? { actorDeletedAt: now } : {}),
            ...(templateGone ? { templateDeletedAt: now } : {}),
            ...(oomFailure ? { oomCrashed: true } : {}),
          })}::jsonb`,
        })
        .where(and(eq(operationTable.id, sessionId), eq(operationTable.kind, PREVIEW_DESKTOP_KIND)))
        .catch(() => {});
      return { ok: false, cause, oomFailure };
    }
  }

  async function deleteOrphanResourceIfNeeded(
    alreadyDeleted: boolean,
    kind: "actor" | "template",
    atespace: string,
    name: string,
    uid: string | undefined,
  ) {
    if (alreadyDeleted || !atespace || !name) return true;
    return deletePreviewResource(call, kind, { atespace, name }, uid);
  }

  async function reconcilePreviewOrphan(row: { id: string; payload: Record<string, unknown> }) {
    if (connections.has(row.id)) return;
    const atespace = readOptionalString(row.payload, "atespace") ?? "";
    const actorName = readOptionalString(row.payload, "actorName") ?? "";
    const templateName = readOptionalString(row.payload, "templateName") ?? actorName;
    const actorAlreadyDeleted = readOptionalString(row.payload, "actorDeletedAt") !== undefined;
    const templateAlreadyDeleted =
      readOptionalString(row.payload, "templateDeletedAt") !== undefined;

    const actorGone = await deleteOrphanResourceIfNeeded(
      actorAlreadyDeleted,
      "actor",
      atespace,
      actorName,
      readOptionalString(row.payload, "actorUid"),
    );
    const templateGone = actorGone
      ? await deleteOrphanResourceIfNeeded(
          templateAlreadyDeleted,
          "template",
          atespace,
          templateName,
          readOptionalString(row.payload, "templateUid"),
        )
      : templateAlreadyDeleted || !atespace || !templateName;

    const now = new Date().toISOString();
    const patch: Record<string, string> = {};
    if (actorGone && !actorAlreadyDeleted) patch["actorDeletedAt"] = now;
    if (templateGone && !templateAlreadyDeleted) patch["templateDeletedAt"] = now;
    const completed = actorGone && templateGone;
    if (Object.keys(patch).length === 0 && !completed) return;
    await database.db
      .update(operationTable)
      .set({
        state: completed ? "completed" : "intended",
        completedAt: completed ? query`now()` : null,
        payload: query`${operationTable.payload} || ${JSON.stringify(patch)}::jsonb`,
      })
      .where(and(eq(operationTable.id, row.id), eq(operationTable.kind, PREVIEW_DESKTOP_KIND)))
      .catch(() => {});
  }

  async function createPreviewDesktop(attemptID: string, userID: string) {
    const selected = browserInstallation.safeParse(options.browser ?? configuredSubstrateBrowser());
    if (!selected.success) return undefined;
    const [parent] = await database.db
      .select({
        id: runtimeAttempt.id,
        workspaceId: runtimeAttempt.workspaceId,
        generation: runtimeAttempt.generation,
        atespace: runtimeAttempt.atespace,
        projectID: runtimeAttempt.projectId,
        uid: runtimeAttempt.actorUid,
        intent: runtimeAttempt.bindingIntent,
      })
      .from(runtimeAttempt)
      .where(
        and(
          eq(runtimeAttempt.id, attemptID),
          eq(runtimeAttempt.state, "ready"),
          isNull(runtimeAttempt.stopIntendedAt),
          isNotNull(runtimeAttempt.atespace),
          isNull(runtimeAttempt.deleteIntendedAt),
          isNull(runtimeAttempt.deletedAt),
        ),
      );
    if (!parent?.uid || !parent.atespace) return undefined;
    const boundParent: PreviewParentAttempt = {
      ...parent,
      uid: parent.uid,
      atespace: parent.atespace,
    };
    const frozen = parentInput.parse(boundParent.intent);
    const apps = await loadPreviewParentApps(database, boundParent);
    if (
      !apps ||
      apps.length === 0 ||
      !apps.every((app) => hub.hasAppChannel(attemptID, app.name))
    ) {
      return undefined;
    }
    let allocated = await resolveInitialPreviewSize(boundParent.projectID, attemptID);
    let steppedUpFrom: ComputeSize | null = null;
    const maxOomStepUps = 2;
    for (let stepAttempt = 0; ; stepAttempt++) {
      const outcome = await launchPreviewAttempt({
        attemptID,
        userID,
        parent: boundParent,
        frozen,
        selected: selected.data,
        apps,
        allocated,
        steppedUpFrom,
      });
      if (outcome.ok) return outcome.sessionId;
      if (stepAttempt < maxOomStepUps && outcome.oomFailure) {
        const nextSize = nextOomStepUp(allocated);
        if (nextSize) {
          steppedUpFrom = allocated;
          allocated = nextSize;
          continue;
        }
      }
      throw outcome.cause;
    }
  }

  return {
    async prepare(
      scope: BrowserExecutionScope,
      authorize: BrowserExecutionAuthority,
      signal?: AbortSignal,
    ) {
      return locked(scope.id, () =>
        prepareBrowserConnection(deps, connections, scope, authorize, signal),
      );
    },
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
      options: {
        readOnly: boolean;
        onData: (chunk: Uint8Array) => void;
        onClose: (reason?: string) => void;
      },
    ) {
      const live = connections.get(sessionId);
      if (!live) throw new Error("Virtual desktop session is not currently active");
      return live.client.openVncStream(options);
    },
    findLiveSessionForAttempt(attemptId: string) {
      const preview = previewSessions.get(attemptId);
      if (preview && connections.has(preview.sessionId)) return preview.sessionId;
      for (const [sessionId, connection] of connections) {
        if (connection.scope.attemptID === attemptId) return sessionId;
      }
      return undefined;
    },
    sessionBelongsToChange(sessionId: string, changeId: string) {
      const live = connections.get(sessionId);
      return Boolean(live && live.scope.changeID === changeId);
    },
    async ensurePreviewDesktop(attemptID: string, userID: string): Promise<string | undefined> {
      const existing = this.findLiveSessionForAttempt(attemptID);
      if (existing) return existing;
      const inflight = previewInFlight.get(attemptID);
      if (inflight) return inflight;
      const task = createPreviewDesktop(attemptID, userID);
      previewInFlight.set(attemptID, task);
      try {
        return await task;
      } finally {
        previewInFlight.delete(attemptID);
      }
    },
    async closePreviewDesktop(attemptID: string) {
      const preview = previewSessions.get(attemptID);
      if (!preview) return;
      previewSessions.delete(attemptID);
      const live = connections.get(preview.sessionId);
      live?.client.close();
      connections.delete(preview.sessionId);
      const ref = { atespace: preview.atespace, name: preview.actorName };
      const actorGone = await deletePreviewResource(call, "actor", ref, preview.uid);
      const templateGone = actorGone
        ? await deletePreviewResource(
            call,
            "template",
            { atespace: preview.atespace, name: preview.templateName },
            preview.templateUid,
          )
        : false;
      const now = new Date().toISOString();
      await database.db
        .update(operationTable)
        .set({
          state: actorGone && templateGone ? "completed" : "intended",
          completedAt: actorGone && templateGone ? query`now()` : null,
          payload: query`${operationTable.payload} || ${JSON.stringify({
            ...(actorGone ? { actorDeletedAt: now } : {}),
            ...(templateGone ? { templateDeletedAt: now } : {}),
          })}::jsonb`,
        })
        .where(
          and(
            eq(operationTable.id, preview.sessionId),
            eq(operationTable.kind, PREVIEW_DESKTOP_KIND),
          ),
        )
        .catch(() => {});
    },
    async reconcilePreviewDesktops() {
      const orphans = await database.db
        .select({
          id: operationTable.id,
          payload: operationTable.payload,
        })
        .from(operationTable)
        .where(
          and(
            eq(operationTable.kind, PREVIEW_DESKTOP_KIND),
            eq(operationTable.scopeType, PREVIEW_DESKTOP_SCOPE),
            query`((${operationTable.payload}->>'actorDeletedAt') IS NULL OR (${operationTable.payload}->>'templateDeletedAt') IS NULL)`,
          ),
        );
      for (const row of orphans) {
        await reconcilePreviewOrphan(row);
      }
    },
    async close(scope: BrowserExecutionScope) {
      const connection = connections.get(scope.id);
      connection?.client.close();
      connections.delete(scope.id);
      return locked(scope.id, () => closeBrowserResources(deps, scope));
    },
  };
}
