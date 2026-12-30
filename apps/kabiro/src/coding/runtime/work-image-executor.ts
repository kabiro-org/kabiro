import { readFileSync } from "node:fs";
import { resolveActorEgressRules } from "#domain/runtime";
import { computeTierResources } from "#domain/usage";
import { reportFailure } from "../../platform/server/failure-log";
import type { WorkImageBuildExecutionContext } from "../../platform/setup/controller";
import { renderKanikoBuildActorTemplate } from "../../platform/setup/work-image";
import { admitComputeIn, policyIn } from "../../platform/usage/api";
import { CommandError } from "../../shared/command-error";
import { createNativeActorLifecycle } from "./actor-lifecycle";
import { cachedPersistentControl, configuredSubstrateInstallation } from "./substrate-config";

const BUILD_POLL_INTERVAL_MS = 2_000;
const BUILD_TIMEOUT_MS = 10 * 60_000;

function readOptionalPem(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  try {
    return readFileSync(filePath, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function executeKanikoWorkImageBuild(
  ctx: WorkImageBuildExecutionContext,
): Promise<void> {
  const installation = configuredSubstrateInstallation();
  if (!installation) {
    throw new CommandError("unavailable", "Substrate runtime configuration is unavailable.");
  }
  const editor = cachedPersistentControl(installation.connection);
  const owner = cachedPersistentControl(installation.provisioner);
  const native = createNativeActorLifecycle(editor, owner, installation);

  // Respect installation and project compute capacity & tier limits.
  await admitComputeIn(ctx.db, ctx.projectID, editor);
  const effectivePolicy = (await policyIn(ctx.db, ctx.projectID)).effective;
  const resources = computeTierResources(effectivePolicy.computeTier, "workspace");

  const atespace = `proj-${ctx.projectID.replaceAll("-", "")}`;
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
    await native.create(ref, template, installation.workerSelector);
    await editor.ensureActorEgressPolicy(ref, egressRules);
    const deadline = Date.now() + BUILD_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const actor = await editor.getActor(ref);
      const state = actor?.status?.state;
      if (state === "ACTOR_STATE_SUCCEEDED") return;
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
      await Bun.sleep(BUILD_POLL_INTERVAL_MS);
    }
    throw new CommandError("unavailable", "Kaniko work-image build timed out after 10 minutes.");
  } finally {
    const [actorDel, tplDel] = await Promise.allSettled([
      editor.deleteActor(ref, { throwOnError: true }),
      editor.deleteActorTemplate(ref),
    ]);
    if (actorDel.status === "rejected")
      reportFailure("Kaniko build Actor cleanup needs attention")(actorDel.reason);
    if (tplDel.status === "rejected")
      reportFailure("Kaniko build ActorTemplate cleanup needs attention")(tplDel.reason);
  }
}
