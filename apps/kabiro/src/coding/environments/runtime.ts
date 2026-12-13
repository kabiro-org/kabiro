import { timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { type createDatabase, drizzleTransaction } from "#db/client";
import { type ProjectEnvironmentsMap, project } from "#db/schema";
import {
  type EnvironmentBundle,
  environmentManifest,
  environmentMetadata,
  type ProjectEnvironment,
} from "#domain/project";
import { runtimeProjectEntryTokenV2 } from "#domain/runtime";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import { resolveActorEnvironmentEntryIn } from "../runtime/api";
import {
  type EnvironmentSecrets,
  emptyEnvironment,
  environmentBundleFingerprint,
  sameHexDigest,
} from "./openbao";

type Database = ReturnType<typeof createDatabase>;
type ProjectEnvironmentEntry = ProjectEnvironmentsMap[ProjectEnvironment];

export type SourceTransport = {
  sourceConnected(attemptID: string): boolean;
  sourceEpoch(attemptID: string): number | undefined;
  waitForUpdate?: (attemptID: string, timeoutMS: number, signal?: AbortSignal) => Promise<void>;
};

const SOURCE_WAIT_TIMEOUT_MS = 15_000;
const SECRET_READ_TIMEOUT_MS = 5_000;
const uuidSchema = z.uuid();
const containerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);

async function withTimeout<T>(promise: Promise<T>, timeoutMS: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMS);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    void promise.catch(() => {});
  }
}

async function waitForSourceConnected(
  sourceTransport: SourceTransport | undefined,
  attemptID: string,
  signal: AbortSignal | undefined,
  timeoutMS = SOURCE_WAIT_TIMEOUT_MS,
): Promise<boolean> {
  if (sourceTransport?.sourceConnected(attemptID)) return true;
  if (!sourceTransport?.waitForUpdate) return false;
  const deadline = Date.now() + timeoutMS;
  while (!sourceTransport.sourceConnected(attemptID)) {
    if (signal?.aborted) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sourceTransport.waitForUpdate(attemptID, remaining, signal);
  }
  return true;
}

// Keep the native entry contract aligned with Go's nativeProjectVariable:
// Project settings cannot replace the Actor's identity, proxy or TLS trust.
const NATIVE_TRANSPORT_VARIABLES = new Set([
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
]);

const unauthorizedResponse = () =>
  new Response("Unauthorized", { status: 401, headers: { "cache-control": "no-store" } });
const forbiddenResponse = () =>
  new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
const notFoundResponse = () =>
  new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
const pendingSourceResponse = () =>
  json({ error: "Runtime Source grant is pending" }, 409, { "cache-control": "no-store" });
const unavailableResponse = () =>
  json({ error: "Runtime environment is unavailable" }, 503, { "cache-control": "no-store" });

export function selectRuntimeEnvironment(
  bundle: EnvironmentBundle,
  verification: boolean,
): EnvironmentBundle {
  return {
    variables: bundle.variables.filter(
      (variable) => variable.runtime && (!verification || variable.verification),
    ),
  };
}

function validateNativeDelivery(
  selected: EnvironmentBundle,
  attemptID: string,
  admittedSourceEpoch: number | undefined,
  sourceTransport: SourceTransport | undefined,
): Response | null {
  const hasForbidden = selected.variables.some(
    (variable) =>
      variable.name.startsWith("ATE_") ||
      NATIVE_TRANSPORT_VARIABLES.has(variable.name.toUpperCase()),
  );
  if (hasForbidden) return forbiddenResponse();
  // The Parent announces Source only after initialization/restore. A
  // connection lost during a secret read cannot admit Project execution.
  if (!sourceTransport?.sourceConnected(attemptID)) return pendingSourceResponse();
  if (sourceTransport.sourceEpoch(attemptID) !== admittedSourceEpoch) {
    return pendingSourceResponse();
  }
  return null;
}

async function loadVerifiedEnvironmentBundle(
  secrets: EnvironmentSecrets,
  projectID: string,
  environment: ProjectEnvironment,
  secretKey: string,
  version: number,
  signingKey: string | undefined,
  envRow: ProjectEnvironmentEntry | undefined,
): Promise<EnvironmentBundle | null> {
  if (!envRow) return null;
  const stored = await secrets.read(secretKey);
  if (
    !stored ||
    !/^[0-9a-f]{64}$/.test(stored.fingerprint) ||
    secretKey !== `projects/${projectID}/${environment}/${stored.commandID}`
  )
    return null;
  if (signingKey !== undefined) {
    if (!Number.isInteger(version) || version < 1) return null;
    let expectedFingerprint: string;
    try {
      expectedFingerprint = environmentBundleFingerprint(signingKey, {
        commandID: stored.commandID,
        version: version - 1,
        variables: stored.bundle.variables,
      });
    } catch {
      return null;
    }
    if (!sameHexDigest(stored.fingerprint, expectedFingerprint)) return null;
  }
  if (envRow.secretKey === secretKey) {
    const expectedMetadata = environmentManifest.safeParse(envRow.manifest);
    const storedMetadata = environmentManifest.safeParse(environmentMetadata(stored.bundle));
    if (
      !expectedMetadata.success ||
      !storedMetadata.success ||
      JSON.stringify(storedMetadata.data) !== JSON.stringify(expectedMetadata.data)
    )
      return null;
  }
  return stored.bundle;
}

async function loadSelectedEnvironmentBundle(input: {
  secrets: EnvironmentSecrets;
  signingKey: string | undefined;
  projectID: string;
  verification: boolean;
  secretKey: string | null;
  environment: ProjectEnvironment | null;
  version: number;
  envRow: ProjectEnvironmentEntry | undefined;
}): Promise<{ version: number; selected: EnvironmentBundle } | null> {
  const bundle = input.secretKey
    ? input.environment
      ? await loadVerifiedEnvironmentBundle(
          input.secrets,
          input.projectID,
          input.environment,
          input.secretKey,
          input.version,
          input.signingKey,
          input.envRow,
        )
      : null
    : emptyEnvironment;
  if (!bundle) return null;
  return {
    version: input.version,
    selected: selectRuntimeEnvironment(bundle, input.verification),
  };
}

function verifyNativeEntryTokenV2(
  secret: string | undefined,
  projectID: string,
  container: string,
  token: string,
) {
  let expected: string;
  try {
    expected = runtimeProjectEntryTokenV2(secret ?? "", projectID, container);
  } catch {
    return false;
  }
  return (
    token.length === expected.length && timingSafeEqual(Buffer.from(token), Buffer.from(expected))
  );
}

type ByActorAttemptOutcome =
  | { done: true; response: Response }
  | { done: false; attemptID: string };

async function resolveByActorEnvironmentOnce(input: {
  database: Database;
  secrets: EnvironmentSecrets;
  secret: string;
  sourceTransport: SourceTransport | undefined;
  projectID: string;
  actorUID: string;
  container: string;
}): Promise<ByActorAttemptOutcome> {
  // Hold the FOR SHARE grant locks through the bounded OpenBao secret read so
  // concurrent authority revocation, deletion, or runtime stop cannot race
  // with secret delivery.
  return input.database.client.begin(async (sql): Promise<ByActorAttemptOutcome> => {
    const entry = await resolveActorEnvironmentEntryIn(
      input.database,
      sql,
      input.secret,
      input.projectID,
      input.actorUID,
      input.container,
    );
    if (!entry.ok) {
      return {
        done: true,
        response: entry.status === 404 ? notFoundResponse() : forbiddenResponse(),
      };
    }
    const admittedSourceEpoch = input.sourceTransport?.sourceConnected(entry.attemptID)
      ? input.sourceTransport.sourceEpoch(entry.attemptID)
      : undefined;
    if (admittedSourceEpoch === undefined || admittedSourceEpoch <= 0) {
      return { done: false, attemptID: entry.attemptID };
    }
    const secretKey =
      typeof entry.environmentPayload["secretKey"] === "string"
        ? entry.environmentPayload["secretKey"]
        : null;
    const rawEnvironment = entry.environmentPayload["environment"];
    const environment: ProjectEnvironment | null =
      rawEnvironment === "development" || rawEnvironment === "main-preview" ? rawEnvironment : null;
    const version = Number(entry.environmentPayload["version"]);
    let envRow: ProjectEnvironmentEntry | undefined;
    if (secretKey && environment) {
      const [projectRow] = await drizzleTransaction(sql)
        .select({ environments: project.environments })
        .from(project)
        .where(eq(project.id, entry.projectID));
      envRow = projectRow?.environments?.[environment];
    }
    const resolved = await withTimeout(
      loadSelectedEnvironmentBundle({
        secrets: input.secrets,
        signingKey: input.secret,
        projectID: entry.projectID,
        verification: entry.verification,
        secretKey,
        environment,
        version,
        envRow,
      }),
      SECRET_READ_TIMEOUT_MS,
    );
    if (!resolved) return { done: true, response: unavailableResponse() };
    const failure = validateNativeDelivery(
      resolved.selected,
      entry.attemptID,
      admittedSourceEpoch,
      input.sourceTransport,
    );
    if (failure) return { done: true, response: failure };
    return {
      done: true,
      response: json(
        {
          environment: { version: resolved.version, bundle: resolved.selected },
          assignment: entry.assignment,
          ...(entry.childToken ? { childToken: entry.childToken } : {}),
        },
        200,
        { "cache-control": "no-store" },
      ),
    };
  });
}

export function createRuntimeEnvironmentByActorEndpoint(
  database: Database,
  secrets: EnvironmentSecrets,
  secret: string,
  sourceTransport?: SourceTransport,
) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET") return unauthorizedResponse();
    const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
    const projectID = request.headers.get("X-Kabiro-Project-ID") ?? "";
    const actorUID = request.headers.get("X-Kabiro-Runtime-Actor-UID") ?? "";
    const container = request.headers.get("X-Kabiro-Runtime-Container") ?? "";
    if (
      !token ||
      !uuidSchema.safeParse(projectID).success ||
      !uuidSchema.safeParse(actorUID).success ||
      !containerNameSchema.safeParse(container).success ||
      !verifyNativeEntryTokenV2(secret, projectID, container, token)
    ) {
      return unauthorizedResponse();
    }

    const resolveOnce = () =>
      resolveByActorEnvironmentOnce({
        database,
        secrets,
        secret,
        sourceTransport,
        projectID,
        actorUID,
        container,
      });

    try {
      const first = await resolveOnce();
      if (first.done) return first.response;
      const connected = await waitForSourceConnected(
        sourceTransport,
        first.attemptID,
        request.signal,
        SOURCE_WAIT_TIMEOUT_MS,
      );
      if (!connected) return pendingSourceResponse();
      const second = await resolveOnce();
      return second.done ? second.response : pendingSourceResponse();
    } catch (cause) {
      if (
        cause instanceof CommandError &&
        ["forbidden", "not-found", "conflict", "invalid"].includes(cause.code)
      ) {
        return forbiddenResponse();
      }
      return unavailableResponse();
    }
  };
}
