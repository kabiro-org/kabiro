import { createHmac } from "node:crypto";
import { and, eq, isNotNull, isNull, sql as query } from "drizzle-orm";
import { z } from "zod";
import { drizzleTransaction } from "#db/client";
import { runtimeAttempt, substrateProvision } from "#db/schema";
import { systemContract } from "#domain/system-contract";
import { type ComputeSize, computeTierResources, nextOomStepUp } from "#domain/usage";
import {
  connectSubstrateBrowser,
  type SubstrateBrowserOperation,
  SubstrateBrowserOperationError,
} from "#runtime-kubernetes/substrate-browser-client";
import {
  createPersistentSubstrateControl,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import { reportFailure } from "../../platform/server/failure-log";
import { policyIn } from "../../platform/usage/api";
import { admitComputeIn } from "../../platform/usage/compute";
import { type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { trackNativeOperation } from "./native-lock";
import {
  applyOomStepUp,
  type BrowserConnection,
  closeBrowserResources,
  contractPreviewApps,
  deleteNativeResource,
  isOomOrMemoryCrash,
  prepareBrowserConnection,
} from "./substrate-browser-lifecycle";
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
import { withRuntimeSingleflight } from "./substrate-grant";
import {
  renderSubstrateBrowserTemplate,
  substratePreviewDesktopResources,
} from "./substrate-template";
import type { SubstrateInstallationConfiguration } from "./substrate-workspaces";

export type { BrowserExecutionAuthority, BrowserExecutionScope };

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

const readOrphans = (p: Record<string, unknown>): Record<string, unknown>[] =>
  Array.isArray(p["orphans"])
    ? p["orphans"].filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === "object")
    : [];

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
  if (parent.workspaceId) {
    const [prov] = await database.db
      .select({ intent: substrateProvision.intent })
      .from(substrateProvision)
      .where(
        and(
          eq(substrateProvision.ownerId, parent.workspaceId),
          eq(substrateProvision.kind, "workspace"),
          eq(substrateProvision.generation, parent.generation),
        ),
      );
    return prov
      ? contractPreviewApps(
          systemContract.parse(z.object({ systemContract }).parse(prov.intent).systemContract),
        )
      : undefined;
  }
  const iso = z
    .object({
      isolatedKind: z.enum(["staging", "verification", "publication", "workspace"]),
      isolatedID: z.uuid(),
    })
    .safeParse(parent.intent);
  if (!iso.success) return undefined;
  const [prov] = await database.db
    .select({ intent: substrateProvision.intent })
    .from(substrateProvision)
    .where(
      and(
        eq(substrateProvision.ownerId, iso.data.isolatedID),
        eq(substrateProvision.kind, iso.data.isolatedKind),
        eq(substrateProvision.generation, parent.generation),
      ),
    );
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
  const previewSessions = new Map<string, PreviewSessionEntry>();
  const previewInFlight = new Map<string, Promise<string | undefined>>();
  const call = options.call ?? createPersistentSubstrateControl(installation.connection);
  const connect = options.connect ?? connectSubstrateBrowser;
  const token = (id: string) =>
    createHmac("sha256", secret).update(`kabiro-native-browser-v1:${id}`).digest("hex");
  const deps = { database, hub, installation, browser: options.browser, call, connect, token };
  const locked = <T>(id: string, work: () => Promise<T>) =>
    trackNativeOperation(withRuntimeSingleflight(`native-browser:${id}`, work));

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

  async function cleanupEntry(payload: Record<string, unknown>) {
    const atespace = optStr(payload, "atespace") ?? "";
    const actorName = optStr(payload, "actorName") ?? "";
    const templateName = optStr(payload, "templateName") ?? actorName;
    const actorDone = optStr(payload, "actorDeletedAt") !== undefined;
    const templateDone = optStr(payload, "templateDeletedAt") !== undefined;
    const actorGone =
      actorDone || !atespace || !actorName
        ? true
        : await deleteNativeResource(
            call,
            "actor",
            { atespace, name: actorName },
            optStr(payload, "actorUid"),
          );
    const templateGone =
      templateDone || !atespace || !templateName
        ? true
        : actorGone
          ? await deleteNativeResource(
              call,
              "template",
              { atespace, name: templateName },
              optStr(payload, "templateUid"),
            )
          : false;
    const now = new Date().toISOString();
    const patch: Record<string, string> = {
      ...(actorGone && !actorDone ? { actorDeletedAt: now } : {}),
      ...(templateGone && !templateDone ? { templateDeletedAt: now } : {}),
    };
    return { patch, completed: actorGone && templateGone, now };
  }

  async function reconcileOrphanList(attemptID: string, orphans: Record<string, unknown>[]) {
    const resolved = new Map<string, Record<string, unknown> | null>();
    for (const entry of orphans) {
      const id = optStr(entry, "sessionId");
      if (!id || connections.has(id)) continue;
      const { patch, completed } = await cleanupEntry(entry);
      if (completed) resolved.set(id, null);
      else if (Object.keys(patch).length > 0) resolved.set(id, { ...entry, ...patch });
    }
    if (resolved.size === 0) return;
    await mutatePreview(attemptID, (cur) => {
      const remaining = readOrphans(cur).flatMap((entry) => {
        const id = optStr(entry, "sessionId");
        if (!id || !resolved.has(id)) return [entry];
        const next = resolved.get(id);
        return next ? [next] : [];
      });
      const next: Record<string, unknown> = { ...cur };
      if (remaining.length > 0) next["orphans"] = remaining;
      else delete next["orphans"];
      return next;
    });
  }

  async function reconcilePreviewRow(attemptID: string, payload: Record<string, unknown>) {
    const orphans = readOrphans(payload);
    if (orphans.length > 0) await reconcileOrphanList(attemptID, orphans);
    const sessionId = optStr(payload, "sessionId");
    if (
      !sessionId ||
      connections.has(sessionId) ||
      (optStr(payload, "actorDeletedAt") && optStr(payload, "templateDeletedAt"))
    )
      return;
    const { patch, completed, now } = await cleanupEntry(payload);
    if (Object.keys(patch).length > 0 || completed)
      await updatePreview(attemptID, sessionId, {
        state: completed ? "completed" : "intended",
        completedAt: completed ? now : null,
        ...patch,
      });
  }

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
    const turnId = crypto.randomUUID();
    const ownerId = createHmac("sha256", secret)
      .update(`preview-desktop:${attemptID}:${userID}:${sessionId}`)
      .digest("hex");
    const agentSessionId = `ses_preview_${sessionId.slice(0, 8)}`;
    const rendered = renderSubstrateBrowserTemplate({
      atespace: parent.atespace,
      image: selected.image,
      workerSelector: frozen.actorSelector,
      resources: allocated,
      runtimeAttemptId: attemptID,
      generation: parent.generation,
      sessionId,
      turnId,
      agentSessionId,
      ownerId,
      token: token(sessionId),
      apps,
    });
    const actorName = rendered.metadata.name;
    const ref = { atespace: parent.atespace, name: actorName };

    await database.client.begin(async (sql) => {
      const db = drizzleTransaction(sql);
      const [existing] = await db
        .select({ previewDesktop: runtimeAttempt.previewDesktop })
        .from(runtimeAttempt)
        .where(eq(runtimeAttempt.id, attemptID))
        .for("no key update");
      const reserved = await admitComputeIn(sql, parent.projectID, allocated, { burstable: true });
      const prev = existing?.previewDesktop ?? null;
      const lastOomSize = extractLastOomSize(prev);
      const prevOrphans = prev ? readOrphans(prev) : [];
      const orphans =
        prev && !(optStr(prev, "actorDeletedAt") && optStr(prev, "templateDeletedAt"))
          ? [...prevOrphans, (({ orphans: _o, lastOomSize: _l, ...rest }) => rest)(prev)]
          : prevOrphans;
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
            ...(orphans.length > 0 ? { orphans } : {}),
            completedAt: null,
          },
          updatedAt: query`clock_timestamp()`,
        })
        .where(eq(runtimeAttempt.id, attemptID));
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

      const { image: _image, ...transport } = selected;
      client = await connect(
        {
          ...transport,
          atespace: parent.atespace,
          actorName,
          actorUID: actorUid,
          runtimeAttemptId: attemptID,
          generation: parent.generation,
          scope: { sessionId, turnId, agentSessionId, ownerId },
          token: token(sessionId),
          apps: apps.map((app) => app.name),
        },
        {
          async openAppSocket(app, request, path) {
            const declared = apps.find((v) => v.name === app);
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
          async requestApp(app, request, path) {
            if (!apps.some((v) => v.name === app))
              throw new Error("Preview Desktop App is not declared");
            return hub.requestBrowserApp(attemptID, app, request, path, async (send) => send());
          },
          async inspect() {
            return {};
          },
        },
        AbortSignal.timeout(30_000),
      );
      await updatePreview(attemptID, sessionId, { state: "active" });
      connections.set(sessionId, {
        scope: {
          id: sessionId,
          turnID: turnId,
          changeID: null,
          attemptID,
          generation: parent.generation,
          agentSessionID: agentSessionId,
          ownerID: ownerId,
        },
        actorUID: actorUid,
        client,
      });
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
      const now = new Date().toISOString();
      const actorGone = await deleteNativeResource(call, "actor", ref, actorUid);
      const templateGone = actorGone
        ? await deleteNativeResource(call, "template", ref, templateUid)
        : false;
      const oomFailure = isOomOrMemoryCrash(cause);
      await updatePreview(attemptID, sessionId, {
        state: "failed",
        completedAt: actorGone && templateGone ? now : null,
        ...(actorGone ? { actorDeletedAt: now } : {}),
        ...(templateGone ? { templateDeletedAt: now } : {}),
        ...(oomFailure ? { oomCrashed: true } : {}),
      }).catch(() => {});
      return { ok: false, cause, oomFailure };
    }
  }

  async function resolvePreviewBaseSize(
    projectID: string,
    previewDesktop: Record<string, unknown> | null,
  ) {
    const projectPolicy = await policyIn(database.client, projectID);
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
        : computeTierResources(projectPolicy.effective.computeTier, "preview");
    const failed = extractLastOomSize(previewDesktop);
    return applyOomStepUp(baseAllocated, failed ? nextOomStepUp(failed) : null);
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
        intent: query<unknown>`NULLIF(${runtimeAttempt.meta}->'bindingIntent', 'null'::jsonb)`,
        previewDesktop: runtimeAttempt.previewDesktop,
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
    const bound: PreviewParent = { ...parent, uid: parent.uid, atespace: parent.atespace };
    const frozen = parentInput.parse(bound.intent);
    const apps = await loadPreviewApps(database, bound);
    if (!apps?.length || !apps.every((app) => hub.hasAppChannel(attemptID, app.name)))
      return undefined;
    let allocated = await resolvePreviewBaseSize(bound.projectID, parent.previewDesktop ?? null);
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

  return {
    prepare: (
      scope: BrowserExecutionScope,
      authorize: BrowserExecutionAuthority,
      signal?: AbortSignal,
    ) =>
      locked(scope.id, () => prepareBrowserConnection(deps, connections, scope, authorize, signal)),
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
      const preview = previewSessions.get(attemptId);
      if (preview && connections.has(preview.sessionId)) return preview.sessionId;
      for (const [sessionId, connection] of connections)
        if (connection.scope.attemptID === attemptId) return sessionId;
      return undefined;
    },
    sessionBelongsToChange: (sessionId: string, changeId: string) =>
      connections.get(sessionId)?.scope.changeID === changeId,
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
      connections.get(preview.sessionId)?.client.close();
      connections.delete(preview.sessionId);
      const ref = { atespace: preview.atespace, name: preview.actorName };
      const actorGone = await deleteNativeResource(call, "actor", ref, preview.uid);
      const templateGone = actorGone
        ? await deleteNativeResource(call, "template", ref, preview.templateUid)
        : false;
      const now = new Date().toISOString();
      await updatePreview(attemptID, preview.sessionId, {
        state: actorGone && templateGone ? "completed" : "intended",
        completedAt: actorGone && templateGone ? now : null,
        ...(actorGone ? { actorDeletedAt: now } : {}),
        ...(templateGone ? { templateDeletedAt: now } : {}),
      });
    },
    async reconcilePreviewDesktops() {
      const rows = await database.db
        .select({ id: runtimeAttempt.id, previewDesktop: runtimeAttempt.previewDesktop })
        .from(runtimeAttempt)
        .where(
          and(
            isNotNull(runtimeAttempt.previewDesktop),
            query`((${runtimeAttempt.previewDesktop}->>'actorDeletedAt') IS NULL OR (${runtimeAttempt.previewDesktop}->>'templateDeletedAt') IS NULL OR jsonb_array_length(COALESCE(${runtimeAttempt.previewDesktop}->'orphans', '[]'::jsonb)) > 0)`,
          ),
        );
      for (const row of rows) {
        if (previewInFlight.has(row.id) || !row.previewDesktop) continue;
        try {
          await reconcilePreviewRow(row.id, row.previewDesktop);
        } catch (cause) {
          reportFailure("Preview Desktop reconciliation skipped an attempt", {
            attemptId: row.id,
          })(cause);
        }
      }
    },
    close(scope: BrowserExecutionScope) {
      connections.get(scope.id)?.client.close();
      connections.delete(scope.id);
      return locked(scope.id, () => closeBrowserResources(deps, scope));
    },
  };
}
