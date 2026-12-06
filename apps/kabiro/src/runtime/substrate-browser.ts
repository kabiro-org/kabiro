import { createHmac } from "node:crypto";
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { z } from "zod";
import { runtimeAttempt, substrateProvision } from "#db/schema";
import { systemContract } from "#domain/system-contract/system-contract";
import {
  connectSubstrateBrowser,
  type SubstrateBrowserOperation,
  SubstrateBrowserOperationError,
} from "#runtime-kubernetes/substrate-browser-client";
import {
  createPersistentSubstrateControl,
  type SubstrateCall,
} from "#runtime-kubernetes/substrate-control";
import { admitComputeIn } from "../usage/compute";
import { type RuntimeHub, RuntimeParentOperationError } from "./hub";
import { trackNativeOperation } from "./native-lock";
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
  type NativeResourceState,
  parentInput,
  sameBrowserScope,
} from "./substrate-browser-state";
import {
  renderSubstrateBrowserTemplate,
  substrateBrowserResources,
} from "./substrate-browser-template";
import type { SubstrateInstallationConfiguration } from "./substrate-workspaces";

export {
  type BrowserExecutionAuthority,
  type BrowserExecutionScope,
  configuredSubstrateBrowser,
  type NativeResourceState,
};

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
    { sessionId: string; atespace: string; actorName: string; uid: string; templateName: string }
  >();
  const previewInFlight = new Map<string, Promise<string | undefined>>();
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
      (async () => {
        const sql = database.coordination();
        try {
          await sql`SELECT pg_advisory_lock(hashtextextended(${`native-browser:${id}`},0))`;
          const [current] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
          if (current?.name !== installation.database)
            throw new Error("Native Browser database differs from its installation");
          return await work();
        } finally {
          try {
            await sql`SELECT pg_advisory_unlock(hashtextextended(${`native-browser:${id}`},0))`;
          } finally {
            await sql.end({ timeout: 1 });
          }
        }
      })(),
    );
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
    async ensurePreviewDesktop(attemptID: string, userID: string): Promise<string | undefined> {
      const existing = this.findLiveSessionForAttempt(attemptID);
      if (existing) return existing;
      const inflight = previewInFlight.get(attemptID);
      if (inflight) return inflight;
      const task = (async () => {
        const selected = browserInstallation.safeParse(
          options.browser ?? configuredSubstrateBrowser(),
        );
        if (!selected.success) return undefined;
        const [parent] = await database.db
          .select({
            id: runtimeAttempt.id,
            generation: runtimeAttempt.generation,
            atespace: runtimeAttempt.atespace,
            projectID: runtimeAttempt.projectId,
            uid: runtimeAttempt.actorUid,
            intent: substrateProvision.intent,
            workspaceIntent: runtimeAttempt.bindingIntent,
          })
          .from(runtimeAttempt)
          .innerJoin(
            substrateProvision,
            and(
              eq(substrateProvision.ownerId, runtimeAttempt.workspaceId),
              eq(substrateProvision.kind, "workspace"),
            ),
          )
          .where(
            and(
              eq(runtimeAttempt.id, attemptID),
              eq(runtimeAttempt.state, "ready"),
              isNull(runtimeAttempt.stopIntendedAt),
              isNotNull(runtimeAttempt.atespace),
              isNull(runtimeAttempt.deletedAt),
            ),
          );
        if (!parent?.uid || !parent.atespace) return undefined;
        const frozen = parentInput.parse(parent.intent);
        const contract = systemContract.parse(
          z.object({ systemContract }).parse(parent.workspaceIntent).systemContract,
        );
        const apps = contract.apps.map((app) => ({
          name: app.id === contract.primaryApp ? "app" : `app-${app.id}`,
          kind: "app" as const,
          target: `http://127.0.0.1:${app.port}`,
          healthPath: app.healthPath,
        }));
        if (!apps.every((app) => hub.hasAppChannel(attemptID, app.name))) return undefined;

        const sessionId = crypto.randomUUID();
        const turnId = crypto.randomUUID();
        const ownerId = createHmac("sha256", secret)
          .update(`preview-desktop:${attemptID}:${userID}:${sessionId}`)
          .digest("hex");
        const allocated = installation.browserResources ?? substrateBrowserResources;
        await database.client.begin((sql) => admitComputeIn(sql, parent.projectID, allocated));

        const rendered = renderSubstrateBrowserTemplate({
          atespace: parent.atespace,
          image: selected.data.image,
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
        let templateCreated = false;
        let actorUid: string | undefined;
        try {
          await call("CreateActorTemplate", { actorTemplate: rendered });
          templateCreated = true;
          const created = (await call("CreateActor", {
            actor: { metadata: ref, spec: { templateName: actorName } },
          })) as { metadata: { uid: string } };
          actorUid = created.metadata.uid;
          await call("ResumeActor", { actor: ref });

          const { image: _image, ...transport } = selected.data;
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
              scope: {
                sessionId,
                turnId,
                agentSessionId: scope.agentSessionID,
                ownerId,
              },
              token: token(sessionId),
              apps: apps.map((app) => app.name),
            },
            {
              async openAppSocket(app, request, path) {
                const declared = apps.find((value) => value.name === app);
                if (!declared) throw new Error("Preview Desktop App is not declared");
                return hub.openBrowserAppSocket(
                  attemptID,
                  app,
                  request,
                  path,
                  {
                    actorUID: parent.uid ?? "",
                    generation: parent.generation,
                    target: declared.target,
                  },
                  async (send) => send(),
                );
              },
              async requestApp(app, request, path) {
                if (!apps.some((value) => value.name === app))
                  throw new Error("Preview Desktop App is not declared");
                return hub.requestBrowserApp(attemptID, app, request, path, async (send) => send());
              },
              async inspect() {
                return {};
              },
            },
            AbortSignal.timeout(30_000),
          );
          connections.set(sessionId, { scope, actorUID: actorUid, client });
          previewSessions.set(attemptID, {
            sessionId,
            atespace: parent.atespace,
            actorName,
            uid: actorUid,
            templateName: actorName,
          });
          return sessionId;
        } catch (cause) {
          if (actorUid) {
            await call("DeleteActor", { actor: ref, options: { uid: actorUid } }).catch(() => {});
          }
          if (templateCreated) {
            await call("DeleteActorTemplate", {
              actorTemplate: { atespace: parent.atespace, name: actorName },
            }).catch(() => {});
          }
          throw cause;
        }
      })();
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
      await call("DeleteActor", { actor: ref, options: { uid: preview.uid } }).catch(() => {});
      await call("DeleteActorTemplate", {
        actorTemplate: { atespace: preview.atespace, name: preview.templateName },
      }).catch(() => {});
    },
    async close(scope: BrowserExecutionScope) {
      const connection = connections.get(scope.id);
      connection?.client.close();
      connections.delete(scope.id);
      return locked(scope.id, () => closeBrowserResources(deps, scope));
    },
  };
}
