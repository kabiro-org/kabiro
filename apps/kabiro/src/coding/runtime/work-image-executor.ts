import { readFileSync } from "node:fs";
import { resolveActorEgressRules } from "#domain/runtime";
import { reportFailure } from "../../platform/server/failure-log";
import type { WorkImageBuildExecutionContext } from "../../platform/setup/controller";
import { renderKanikoBuildActorTemplate } from "../../platform/setup/work-image";
import { reserveComputeSlot } from "../../platform/usage/policy";
import { CommandError } from "../../shared/command-error";
import { createNativeActorLifecycle } from "./actor-lifecycle";
import { waitForRuntimeCondition } from "./demand";
import {
  applyProjectExecutionPolicy,
  cachedPersistentControl,
  configuredSubstrateInstallation,
  projectAtespaceName,
  trackNativeOperation,
} from "./substrate-config";
import { type NativeActor, SubstrateRPCError } from "./substrate-control";

const BUILD_TIMEOUT_MS = 10 * 60_000;

function readOptionalPem(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  try {
    return readFileSync(filePath, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function executeKanikoWorkImageBuild(
  ctx: WorkImageBuildExecutionContext,
  signal?: AbortSignal,
): Promise<void> {
  return trackNativeOperation(runKanikoWorkImageBuild(ctx, signal));
}

async function runKanikoWorkImageBuild(
  ctx: WorkImageBuildExecutionContext,
  signal?: AbortSignal,
): Promise<void> {
  const installation = configuredSubstrateInstallation();
  if (!installation) {
    throw new CommandError("unavailable", "Substrate runtime configuration is unavailable.");
  }
  const editor = cachedPersistentControl(installation.connection);
  const owner = cachedPersistentControl(installation.provisioner);
  const native = createNativeActorLifecycle(editor, owner, installation);

  // Respect installation and project compute capacity & tier limits.
  signal?.throwIfAborted();
  const actorName = `work-image-${ctx.buildID.replaceAll("-", "").slice(0, 24)}`;
  const slot = await reserveComputeSlot(ctx.db, ctx.projectID, editor, actorName);
  try {
    const resources = applyProjectExecutionPolicy(installation, slot.effective, {
      applyTier: true,
    }).resources;
    if (!resources)
      throw new CommandError("unavailable", "Kaniko build resource limits are unavailable.");

    const atespace = projectAtespaceName(ctx.projectID);
    const template = renderKanikoBuildActorTemplate({
      atespace,
      buildID: ctx.buildID,
      kanikoImage: ctx.kanikoImage,
      workerSelector: installation.workerSelector,
      destination: ctx.destination,
      archiveURL: ctx.archiveURL,
      registryUsername: ctx.registryCredentials.username,
      registryPassword: ctx.registryCredentials.password,
      dockerfilePath: ctx.dockerfilePath,
      caPem: readOptionalPem(installation.kabiroCAFile),
      resources,
    });
    const ref = { atespace, name: template.metadata.name };
    const connector = new URL(installation.connectorURL);
    const registryHostname = new URL(ctx.destination.registryRoot).hostname;
    const archiveHostname = new URL(ctx.archiveURL).hostname;
    const egressRules = resolveActorEgressRules({
      connectorHost: connector.hostname,
      connectorPort: Number(connector.port || 443),
      egressHosts: [
        ...new Set([
          ...installation.egressHosts,
          ...ctx.egressHosts,
          registryHostname,
          archiveHostname,
        ]),
      ],
      openRegistryEgress: true,
      isolated: false,
    });

    try {
      try {
        signal?.throwIfAborted();
        await native.create(ref, template, installation.workerSelector, signal);
      } finally {
        slot.release();
      }
      // The policy RPC targets an existing Actor; apply immediately after CreateActor,
      // then resume because Substrate CreateActor always provisions Actors suspended.
      await editor.ensureActorEgressPolicy(ref, egressRules, { signal });
      await editor.resumeActor(ref, { signal });
      let consecutiveErrors = 0;
      const completed = await waitForRuntimeCondition({
        workspaceID: ctx.buildID,
        timeoutMS: BUILD_TIMEOUT_MS,
        initialDelayMS: 1_500,
        nextDelayMS: (d) => Math.min(10_000, Math.round(d * 1.5)),
        maxDelayMS: 10_000,
        signal,
        check: async () => {
          signal?.throwIfAborted();
          let actor: NativeActor | null;
          try {
            actor = await editor.getActor(ref, { signal });
            consecutiveErrors = 0;
          } catch (cause) {
            signal?.throwIfAborted();
            if (
              !(cause instanceof SubstrateRPCError) ||
              !["Unavailable", "DeadlineExceeded", "Internal", "ResourceExhausted"].includes(
                cause.code,
              ) ||
              ++consecutiveErrors > 3
            )
              throw cause;
            reportFailure("Kaniko build observation temporarily unavailable")(cause);
            return "wait";
          }
          if (actor === null)
            throw new CommandError(
              "unavailable",
              "Kaniko work-image build Actor disappeared before completion.",
            );
          const state = actor?.status?.state;
          if (state === "ACTOR_STATE_SUCCEEDED") return "done";
          if (state === "ACTOR_STATE_STOPPED") {
            throw new CommandError(
              "unavailable",
              "Kaniko work-image build was stopped before completion.",
            );
          }
          if (state === "ACTOR_STATE_CRASHED" || state === "ACTOR_STATE_FAILED") {
            throw new CommandError(
              "unavailable",
              actor?.status?.crash?.message || "Kaniko work-image build failed inside Substrate.",
            );
          }
          if (ctx.isDigestPublished && (await ctx.isDigestPublished().catch(() => false))) {
            return "done";
          }
          return "wait";
        },
      });
      signal?.throwIfAborted();
      if (!completed)
        throw new CommandError(
          "unavailable",
          "Kaniko work-image build timed out after 10 minutes.",
        );
    } finally {
      await editor
        .deleteActor(ref, { throwOnError: true })
        .catch(reportFailure("Kaniko build Actor cleanup needs attention"));
      await editor
        .deleteActorTemplate(ref)
        .catch(reportFailure("Kaniko build ActorTemplate cleanup needs attention"));
    }
  } finally {
    slot.release();
  }
}
