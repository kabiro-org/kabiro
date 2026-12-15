import type { createDatabase } from "#db/client";
import type { EnvironmentBundle, ProjectEnvironment } from "#domain/project";
import { runtimeProjectEntryTokenV2 } from "#domain/runtime";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import {
  parseActorAuthHeaders,
  resolveActorEnvironmentEntryIn,
  waitForRuntimeCondition,
} from "../runtime/api";
import { type EnvironmentSecrets, emptyEnvironment } from "./openbao";

type Database = ReturnType<typeof createDatabase>;

export type SourceTransport = {
  sourceConnected(attemptID: string): boolean;
  waitForUpdate?: (attemptID: string, timeoutMS: number, signal?: AbortSignal) => Promise<void>;
};

const SOURCE_WAIT_TIMEOUT_MS = 15_000;
const SECRET_READ_TIMEOUT_MS = 5_000;
const NATIVE_TRANSPORT_VARIABLES = new Set([
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
]);

const noStore = { "cache-control": "no-store" };
const textResp = (body: string, status: number) => new Response(body, { status, headers: noStore });
const pendingSourceResponse = () =>
  json({ error: "Runtime Source grant is pending" }, 409, noStore);
const unavailableResponse = () =>
  json({ error: "Runtime environment is unavailable" }, 503, noStore);

async function withTimeout<T>(promise: Promise<T>, timeoutMS: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMS);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    void promise.catch(() => {});
  }
}

async function loadSelectedEnvironmentBundle(input: {
  secrets: EnvironmentSecrets;
  projectID: string;
  verification: boolean;
  secretKey: string | null;
  environment: ProjectEnvironment | null;
  version: number;
}): Promise<{ version: number; selected: EnvironmentBundle } | null> {
  const select = (bundle: EnvironmentBundle): EnvironmentBundle => ({
    variables: bundle.variables.filter((v) => v.runtime && (!input.verification || v.verification)),
  });
  if (!input.secretKey) return { version: input.version, selected: select(emptyEnvironment) };
  if (!input.environment) return null;
  const stored = await input.secrets.read(input.secretKey);
  if (
    !stored ||
    input.secretKey !== `projects/${input.projectID}/${input.environment}/${stored.commandID}`
  )
    return null;
  return { version: input.version, selected: select(stored.bundle) };
}

function parseEnvironmentPayload(payload: Record<string, unknown>) {
  const secretKey = typeof payload["secretKey"] === "string" ? payload["secretKey"] : null;
  const rawEnvironment = payload["environment"];
  const environment: ProjectEnvironment | null =
    rawEnvironment === "development" || rawEnvironment === "main-preview" ? rawEnvironment : null;
  return { secretKey, environment, version: Number(payload["version"]) };
}

function hasForbiddenEnvVariable(bundle: EnvironmentBundle): boolean {
  return bundle.variables.some(
    (v) => v.name.startsWith("ATE_") || NATIVE_TRANSPORT_VARIABLES.has(v.name.toUpperCase()),
  );
}

async function waitForWorkSource(
  attemptID: string,
  signal: AbortSignal,
  sourceTransport?: SourceTransport,
): Promise<boolean> {
  if (sourceTransport?.sourceConnected(attemptID)) return true;
  return waitForRuntimeCondition({
    attemptID,
    hub: sourceTransport,
    timeoutMS: SOURCE_WAIT_TIMEOUT_MS,
    signal,
    requireWaiter: true,
    check: () => (sourceTransport?.sourceConnected(attemptID) ? "done" : "wait"),
  });
}

function mapEnvironmentError(cause: unknown): Response {
  if (
    cause instanceof CommandError &&
    ["forbidden", "not-found", "conflict", "invalid"].includes(cause.code)
  )
    return textResp("Forbidden", 403);
  return unavailableResponse();
}

async function resolveEntryEnvironment(
  secrets: EnvironmentSecrets,
  entry: {
    attemptID: string;
    projectID: string;
    verification: boolean;
    environmentPayload: Record<string, unknown>;
    assignment: unknown;
    childToken?: string;
  },
  requireSource: boolean,
  signal: AbortSignal,
  sourceTransport?: SourceTransport,
): Promise<Response> {
  const sourceAlreadyConnected = Boolean(sourceTransport?.sourceConnected(entry.attemptID));
  if (requireSource && !sourceAlreadyConnected && !sourceTransport?.waitForUpdate)
    return pendingSourceResponse();

  const [sourceReady, resolved] = await Promise.all([
    requireSource && !sourceAlreadyConnected
      ? waitForWorkSource(entry.attemptID, signal, sourceTransport)
      : Promise.resolve(true),
    withTimeout(
      loadSelectedEnvironmentBundle({
        secrets,
        projectID: entry.projectID,
        verification: entry.verification,
        ...parseEnvironmentPayload(entry.environmentPayload),
      }),
      SECRET_READ_TIMEOUT_MS,
    ),
  ]);
  if (!sourceReady) return pendingSourceResponse();
  if (!resolved) return unavailableResponse();
  if (hasForbiddenEnvVariable(resolved.selected)) return textResp("Forbidden", 403);
  if (requireSource && !sourceTransport?.sourceConnected(entry.attemptID))
    return pendingSourceResponse();

  return json(
    {
      environment: { version: resolved.version, bundle: resolved.selected },
      assignment: entry.assignment,
      ...(entry.childToken ? { childToken: entry.childToken } : {}),
    },
    200,
    noStore,
  );
}

export function createRuntimeEnvironmentByActorEndpoint(
  database: Database,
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
    const { projectID, actorUID, container } = auth;

    try {
      const entry = await database.client.begin((sql) =>
        resolveActorEnvironmentEntryIn(database, sql, secret, projectID, actorUID, container),
      );
      if (!entry.ok)
        return textResp(entry.status === 404 ? "Not found" : "Forbidden", entry.status);
      return await resolveEntryEnvironment(
        secrets,
        entry,
        container === "work",
        request.signal,
        sourceTransport,
      );
    } catch (cause) {
      return mapEnvironmentError(cause);
    }
  };
}
