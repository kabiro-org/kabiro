import { readFileSync } from "node:fs";
import { resolveActorEgressRules, runtimeWorkImageToken } from "#domain/runtime";
import { timingSafeEqualString } from "../../agents/active-runs";
import { reportFailure } from "../../platform/server/failure-log";
import { readBoundedRequestBody } from "../../platform/server/http";
import type { WorkImageBuildExecutionContext } from "../../platform/setup/controller";
import { renderKanikoBuildActorTemplate } from "../../platform/setup/work-image";
import {
  reserveComputeSlot,
  trackActiveActor,
  untrackActiveActor,
} from "../../platform/usage/policy";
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
const MAX_CALLBACK_LOG_BYTES = 16 * 1024;
const BUILD_ID_RE = /^[0-9a-f-]{36}$/;

class WorkImageBuildFailureError extends CommandError {
  readonly exitCode: number;
  readonly logTail: string;
  constructor(exitCode: number, logTail: string) {
    const tail = logTail.trim();
    const summary = tail
      ? `Work-image build failed (exit ${exitCode}):\n${tail.slice(-2000)}`
      : `Work-image build failed with exit code ${exitCode}.`;
    super("conflict", summary);
    this.exitCode = exitCode;
    this.logTail = tail;
  }
}

export type WorkImageCallbackResult = {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly digest?: string | undefined;
  readonly logTail: string;
};

type PendingWorkImageBuild = {
  readonly contextTarGz?: Uint8Array | undefined;
  settled?: WorkImageCallbackResult | undefined;
  readonly onSettle: (result: WorkImageCallbackResult) => void;
};

async function evaluateKanikoActorState(
  actor: NativeActor | null,
  isDigestPublished: (() => Promise<boolean>) | undefined,
): Promise<"done" | "wait"> {
  if (!actor) {
    throw new CommandError(
      "unavailable",
      "Kaniko work-image build Actor disappeared before completion.",
    );
  }
  const state = actor.status?.state;
  if (state === "ACTOR_STATE_SUCCEEDED" || state === "ACTOR_STATE_STOPPED") {
    return "done";
  }
  if (state === "ACTOR_STATE_CRASHED" || state === "ACTOR_STATE_FAILED") {
    throw new CommandError(
      "unavailable",
      actor.status?.crash?.message || "Kaniko work-image build failed inside Substrate.",
    );
  }
  if (isDigestPublished && (await isDigestPublished().catch(() => false))) return "done";
  return "wait";
}

async function awaitKanikoBuildOutcome(input: {
  buildID: string;
  editor: ReturnType<typeof cachedPersistentControl>;
  ref: { atespace: string; name: string };
  isDigestPublished: (() => Promise<boolean>) | undefined;
  hasCallback: boolean;
  getSettled: () => WorkImageCallbackResult | undefined;
  callbackPromise: Promise<WorkImageCallbackResult>;
  signal?: AbortSignal | undefined;
}): Promise<WorkImageCallbackResult | undefined> {
  const pollCtrl = new AbortController();
  const pollSignal = input.signal
    ? AbortSignal.any([input.signal, pollCtrl.signal])
    : pollCtrl.signal;
  let consecutiveErrors = 0;
  const pollDone = waitForRuntimeCondition({
    workspaceID: input.buildID,
    timeoutMS: BUILD_TIMEOUT_MS,
    initialDelayMS: 1_500,
    nextDelayMS: (d) => Math.min(10_000, Math.round(d * 1.5)),
    maxDelayMS: 10_000,
    signal: pollSignal,
    check: async () => {
      if (input.getSettled()) return "done";
      pollSignal.throwIfAborted();
      let actor: NativeActor | null;
      try {
        actor = await input.editor.getActor(input.ref, { signal: pollSignal });
        consecutiveErrors = 0;
      } catch (cause) {
        if (input.getSettled()) return "done";
        pollSignal.throwIfAborted();
        if (cause instanceof SubstrateRPCError && cause.code === "NotFound") {
          untrackActiveActor(input.ref.atespace, input.ref.name);
          throw new CommandError(
            "unavailable",
            "Kaniko work-image build Actor disappeared before completion.",
          );
        }
        if (++consecutiveErrors >= 4) {
          throw new CommandError(
            "unavailable",
            "Lost connection to Substrate while waiting for Kaniko work-image build.",
          );
        }
        return "wait";
      }
      if (input.getSettled()) return "done";
      if (
        !actor ||
        [
          "ACTOR_STATE_SUCCEEDED",
          "ACTOR_STATE_STOPPED",
          "ACTOR_STATE_CRASHED",
          "ACTOR_STATE_FAILED",
          "ACTOR_STATE_SUSPENDED",
        ].includes(actor.status.state)
      )
        untrackActiveActor(input.ref.atespace, input.ref.name);
      return evaluateKanikoActorState(actor, input.isDigestPublished);
    },
  });
  const completed = input.hasCallback
    ? await Promise.race([
        pollDone,
        input.callbackPromise.then(() => {
          pollCtrl.abort();
          return true;
        }),
      ])
    : await pollDone;
  void pollDone.catch(() => {});
  const settled = input.getSettled();
  if (settled) {
    if (!settled.ok) throw new WorkImageBuildFailureError(settled.exitCode, settled.logTail);
    return settled;
  }
  if (!completed) {
    throw new CommandError("unavailable", "Kaniko work-image build timed out after 10 minutes.");
  }
  return undefined;
}

async function resumeKanikoActor(
  editor: ReturnType<typeof cachedPersistentControl>,
  ref: { atespace: string; name: string },
  signal?: AbortSignal,
) {
  try {
    await editor.resumeActor(ref, { signal });
  } catch (cause) {
    if (cause instanceof SubstrateRPCError && cause.code === "ResourceExhausted") {
      throw new CommandError(
        "unavailable",
        "No runtime worker currently has enough free CPU or memory for the work-image build. Pause an idle workspace and try again.",
      );
    }
    throw cause;
  }
}

function readOptionalPem(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  try {
    return readFileSync(filePath, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function createWorkImageExecutor(runtimeSecret?: string) {
  const pending = new Map<string, PendingWorkImageBuild>();

  async function handleCallback(request: Request, buildID: string): Promise<Response> {
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (!runtimeSecret || !BUILD_ID_RE.test(buildID))
      return new Response("Not found", { status: 404 });
    const expected = runtimeWorkImageToken(runtimeSecret, buildID);
    if (!timingSafeEqualString(request.headers.get("authorization"), `Bearer ${expected}`))
      return new Response("Unauthorized", { status: 401 });
    const entry = pending.get(buildID);
    if (!entry) return new Response("Not found", { status: 404 });
    const body = await readBoundedRequestBody(request, {
      maxBytes: MAX_CALLBACK_LOG_BYTES,
      timeoutMs: 10_000,
      signal: request.signal,
    });
    const logTail = body.ok ? new TextDecoder().decode(body.bytes).trim() : "";
    const rawCode = Number.parseInt(request.headers.get("x-kabiro-exit-code") ?? "1", 10);
    const exitCode = Number.isFinite(rawCode) ? rawCode : 1;
    const rawDigest = (request.headers.get("x-kabiro-digest") ?? "").trim();
    const digest = /^sha256:[a-f0-9]{64}$/.test(rawDigest) ? rawDigest : undefined;
    const result: WorkImageCallbackResult = { ok: exitCode === 0, exitCode, digest, logTail };
    if (!entry.settled) {
      entry.settled = result;
      entry.onSettle(result);
    }
    return new Response(null, { status: 204 });
  }

  function handleContext(request: Request, buildID: string): Response {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    if (!runtimeSecret || !BUILD_ID_RE.test(buildID))
      return new Response("Not found", { status: 404 });
    const expected = runtimeWorkImageToken(runtimeSecret, buildID);
    const basic = `Basic ${Buffer.from(`kabiro:${expected}`).toString("base64")}`;
    const auth = request.headers.get("authorization");
    if (!timingSafeEqualString(auth, basic) && !timingSafeEqualString(auth, `Bearer ${expected}`))
      return new Response("Unauthorized", { status: 401 });
    const entry = pending.get(buildID);
    if (!entry?.contextTarGz) return new Response("Not found", { status: 404 });
    return new Response(new Uint8Array(entry.contextTarGz), {
      status: 200,
      headers: { "content-type": "application/gzip", "cache-control": "no-store" },
    });
  }

  async function runBuild(
    ctx: WorkImageBuildExecutionContext,
    signal?: AbortSignal,
  ): Promise<WorkImageCallbackResult | undefined> {
    const installation = configuredSubstrateInstallation();
    if (!installation) {
      throw new CommandError("unavailable", "Substrate runtime configuration is unavailable.");
    }
    const editor = cachedPersistentControl(installation.connection);
    const owner = cachedPersistentControl(installation.provisioner);
    const native = createNativeActorLifecycle(editor, owner, installation);

    signal?.throwIfAborted();
    const actorName = `work-image-${ctx.buildID.replaceAll("-", "").slice(0, 24)}`;
    const slot = await reserveComputeSlot(ctx.db, ctx.projectID, actorName);
    let slotReleased = false;
    const releaseSlot = () => {
      if (slotReleased) return;
      slotReleased = true;
      slot.release();
    };
    const connector = new URL(installation.connectorURL);
    const effectiveSecret = runtimeSecret ?? ctx.callbackSecret;
    const callbackToken = effectiveSecret
      ? runtimeWorkImageToken(effectiveSecret, ctx.buildID)
      : undefined;
    const callbackURL = callbackToken
      ? `${connector.origin}/internal/work-image-result/${ctx.buildID}`
      : undefined;
    const archiveURL =
      ctx.contextTarGz && callbackToken
        ? `${connector.origin}/internal/work-image-context/${ctx.buildID}`
        : ctx.archiveURL;
    const archiveBasicAuth =
      ctx.contextTarGz && callbackToken
        ? Buffer.from(`kabiro:${callbackToken}`).toString("base64")
        : undefined;

    let callbackSettled: WorkImageCallbackResult | undefined;
    let resolveCallback: ((r: WorkImageCallbackResult) => void) | undefined;
    const callbackPromise = new Promise<WorkImageCallbackResult>((resolve) => {
      resolveCallback = resolve;
    });
    if (callbackToken) {
      pending.set(ctx.buildID, {
        contextTarGz: ctx.contextTarGz,
        onSettle: (r) => {
          callbackSettled = r;
          resolveCallback?.(r);
        },
      });
    }

    try {
      const resources = applyProjectExecutionPolicy(installation, slot.effective, {
        applyTier: true,
      }).resources;
      if (!resources)
        throw new CommandError("unavailable", "Kaniko build resource limits are unavailable.");

      const atespace = projectAtespaceName(ctx.projectID);
      const caPem =
        [
          readOptionalPem(installation.kabiroCAFile),
          readOptionalPem(process.env["KABIRO_ACTOR_CA_FILE"]),
        ]
          .filter((v): v is string => Boolean(v))
          .join("\n") || undefined;
      const template = renderKanikoBuildActorTemplate({
        atespace,
        buildID: ctx.buildID,
        kanikoImage: ctx.kanikoImage,
        workerSelector: installation.workerSelector,
        destination: ctx.destination,
        archiveURL,
        archiveBasicAuth,
        registryUsername: ctx.registryCredentials.username,
        registryPassword: ctx.registryCredentials.password,
        dockerfilePath: ctx.dockerfilePath,
        caPem,
        callbackURL,
        callbackToken,
        resources,
      });
      const ref = { atespace, name: template.metadata.name };
      const registryHostname = new URL(ctx.destination.registryRoot).hostname;
      const archiveHostname = new URL(archiveURL).hostname;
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
          const created = await native.create(ref, template, installation.workerSelector, signal);
          if (
            [
              "ACTOR_STATE_CREATING",
              "ACTOR_STATE_STARTING",
              "ACTOR_STATE_RUNNING",
              "ACTOR_STATE_RESUMING",
              "ACTOR_STATE_SUSPENDING",
            ].includes(created.status.state)
          )
            trackActiveActor(ctx.projectID, atespace, ref.name);
          // CreateActor provisions suspended; keep the lease through resume.
          await editor.ensureActorEgressPolicy(ref, egressRules, { signal });
          await resumeKanikoActor(editor, ref, signal);
          trackActiveActor(ctx.projectID, atespace, ref.name);
        } finally {
          releaseSlot();
        }
        return await awaitKanikoBuildOutcome({
          buildID: ctx.buildID,
          editor,
          ref,
          isDigestPublished: ctx.isDigestPublished,
          hasCallback: Boolean(callbackToken),
          getSettled: () => callbackSettled,
          callbackPromise,
          signal,
        });
      } finally {
        await editor
          .deleteActor(ref)
          .then((deleted) => {
            if (deleted) untrackActiveActor(atespace, ref.name);
          })
          .catch(reportFailure("Kaniko work-image Actor cleanup failed"));
        await editor
          .deleteActorTemplate(template.metadata)
          .catch(reportFailure("Kaniko work-image ActorTemplate cleanup failed"));
      }
    } finally {
      releaseSlot();
      pending.delete(ctx.buildID);
    }
  }

  return {
    execute: (ctx: WorkImageBuildExecutionContext, signal?: AbortSignal) =>
      trackNativeOperation(runBuild(ctx, signal)),
    handleCallback,
    handleContext,
  };
}

export function executeKanikoWorkImageBuild(
  ctx: WorkImageBuildExecutionContext,
  signal?: AbortSignal,
): Promise<WorkImageCallbackResult | undefined> {
  return createWorkImageExecutor(ctx.callbackSecret).execute(ctx, signal);
}
