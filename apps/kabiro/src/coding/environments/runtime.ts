import type { createDatabase } from "#db/client";
import type { EnvironmentBundle, ProjectEnvironment } from "#domain/project";
import { runtimeProjectEntryTokenV2 } from "#domain/runtime";
import { isForbiddenTransportVar } from "#runtime-kubernetes/substrate-project-template";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import {
  parseActorAuthHeaders,
  resolveActorEnvironmentEntryIn,
  waitForRuntimeCondition,
} from "../runtime/api";
import { type EnvironmentSecrets, emptyEnvironment } from "./openbao";

export type SourceTransport = {
  sourceConnected(attemptID: string): boolean;
  waitForUpdate?: (attemptID: string, timeoutMS: number, signal?: AbortSignal) => Promise<void>;
};

const noStore = { "cache-control": "no-store" };
const textResp = (body: string, status: number) => new Response(body, { status, headers: noStore });
const pendingSource = () => json({ error: "Runtime Source grant is pending" }, 409, noStore);
const unavailable = () => json({ error: "Runtime environment is unavailable" }, 503, noStore);
const isClientCommandError = (cause: unknown) =>
  cause instanceof CommandError &&
  ["forbidden", "not-found", "conflict", "invalid"].includes(cause.code);

async function loadSelectedBundle(
  secrets: EnvironmentSecrets,
  verification: boolean,
  payload: Record<string, unknown>,
  signal: AbortSignal,
): Promise<{ version: number; selected: EnvironmentBundle } | null> {
  const secretKey = typeof payload["secretKey"] === "string" ? payload["secretKey"] : null;
  const rawEnv = payload["environment"];
  const env: ProjectEnvironment | null =
    rawEnv === "development" || rawEnv === "main-preview" ? rawEnv : null;
  const version = Number(payload["version"]);
  const filter = (b: EnvironmentBundle): EnvironmentBundle => ({
    variables: b.variables.filter((v) => v.runtime && (!verification || v.verification)),
  });
  if (!secretKey) return { version, selected: filter(emptyEnvironment) };
  if (!env) return null;
  const stored = await secrets.read(secretKey, signal);
  return stored ? { version, selected: filter(stored.bundle) } : null;
}

const waitForSourceIfNeeded = (
  sourceTransport: SourceTransport | undefined,
  attemptID: string,
  requireSource: boolean,
  signal: AbortSignal,
) =>
  !requireSource || sourceTransport?.sourceConnected(attemptID)
    ? Promise.resolve(true)
    : waitForRuntimeCondition({
        attemptID,
        hub: sourceTransport,
        timeoutMS: 15_000,
        signal,
        requireWaiter: true,
        check: () => (sourceTransport?.sourceConnected(attemptID) ? "done" : "wait"),
      });

export function createRuntimeEnvironmentByActorEndpoint(
  database: ReturnType<typeof createDatabase>,
  secrets: EnvironmentSecrets,
  secret: string,
  sourceTransport?: SourceTransport,
) {
  return async (request: Request): Promise<Response> => {
    const auth = parseActorAuthHeaders(
      request,
      (pid, container) => runtimeProjectEntryTokenV2(secret, pid, container ?? ""),
      true,
    );
    if (!auth) return textResp("Unauthorized", 401);
    try {
      const entry = await database.db.transaction((tx) =>
        resolveActorEnvironmentEntryIn(tx, secret, auth.projectID, auth.actorUID, auth.container),
      );
      if (!entry.ok)
        return textResp(entry.status === 404 ? "Not found" : "Forbidden", entry.status);
      const requireSource = auth.container === "work";
      if (
        requireSource &&
        !sourceTransport?.sourceConnected(entry.attemptID) &&
        !sourceTransport?.waitForUpdate
      )
        return pendingSource();
      const [sourceReady, resolved] = await Promise.all([
        waitForSourceIfNeeded(sourceTransport, entry.attemptID, requireSource, request.signal),
        loadSelectedBundle(
          secrets,
          entry.verification,
          entry.environmentPayload,
          AbortSignal.timeout(5_000),
        ),
      ]);
      if (!sourceReady || (requireSource && !sourceTransport?.sourceConnected(entry.attemptID)))
        return pendingSource();
      if (!resolved) return unavailable();
      if (resolved.selected.variables.some((v) => isForbiddenTransportVar(v.name)))
        return textResp("Forbidden", 403);
      return json(
        {
          environment: { version: resolved.version, bundle: resolved.selected },
          assignment: entry.assignment,
          ...(entry.childToken ? { childToken: entry.childToken } : {}),
        },
        200,
        noStore,
      );
    } catch (cause) {
      return isClientCommandError(cause) ? textResp("Forbidden", 403) : unavailable();
    }
  };
}
