import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, sql as expression, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { z } from "zod";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { project, runtimeAttempt } from "#db/schema";
import {
  type EnvironmentBundle,
  environmentManifest,
  environmentMetadata,
  type ProjectEnvironment,
} from "#domain/project";
import {
  hashConnectorToken,
  runtimeProjectEntryToken,
  runtimeProjectEntryTokenV2,
} from "#domain/runtime";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import { json } from "../../platform/server/http";
import { CommandError } from "../../shared/command-error";
import {
  nativeProjectEntryIn,
  resolveActorEnvironmentEntryIn,
  substrateRuntimePrincipalIn,
  substrateWorkspaceGrantIn,
} from "../runtime/api";
import {
  type EnvironmentSecrets,
  emptyEnvironment,
  environmentBundleFingerprint,
  sameHexDigest,
} from "./openbao";

type Database = ReturnType<typeof createDatabase>;
type SQL = Database["client"] | DatabaseTransaction;
type DrizzleTx = ReturnType<typeof drizzleTransaction>;

export type SourceTransport = {
  sourceConnected(attemptID: string): boolean;
  sourceEpoch(attemptID: string): number | undefined;
  waitForUpdate?: (attemptID: string, timeoutMS: number, signal?: AbortSignal) => Promise<void>;
};

const SOURCE_WAIT_TIMEOUT_MS = 15_000;
const uuidSchema = z.uuid();
const containerNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);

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

export type RuntimeEnvironmentIntent = {
  environment: ProjectEnvironment;
  version: number;
  secretKey: string | null;
};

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
const pendingSourceResponse = () =>
  json({ error: "Runtime Source grant is pending" }, 409, { "cache-control": "no-store" });
const unavailableResponse = () =>
  json({ error: "Runtime environment is unavailable" }, 503, { "cache-control": "no-store" });

export async function freezeRuntimeEnvironment(
  sql: SQL,
  attemptID: string,
): Promise<RuntimeEnvironmentIntent> {
  const db = drizzleTransaction(sql);
  const read = async (): Promise<RuntimeEnvironmentIntent | undefined> => {
    const [row] = await db
      .select({
        payload: expression<Record<
          string,
          unknown
        > | null>`NULLIF(${runtimeAttempt.meta}->'environmentIntent', 'null'::jsonb)`,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.id, attemptID));
    if (!row?.payload) return undefined;
    const environment = row.payload["environment"];
    const version = row.payload["version"];
    const secretKey = row.payload["secretKey"];
    if (
      (environment !== "development" && environment !== "main-preview") ||
      typeof version !== "number" ||
      !Number.isInteger(version) ||
      version < 0 ||
      (secretKey !== null && typeof secretKey !== "string")
    )
      throw new Error("Runtime Environment intent is malformed");
    return { environment, version, secretKey };
  };
  const retained = await read();
  if (retained) return retained;
  const [attempt] = await db
    .select({
      projectID: runtimeAttempt.projectId,
      publication: expression<boolean | null>`${runtimeAttempt.isolatedKind}='publication'`,
      environment: expression<ProjectEnvironment>`CASE WHEN ${runtimeAttempt.isolatedKind}='staging' THEN 'main-preview' ELSE 'development' END`,
    })
    .from(runtimeAttempt)
    .where(and(eq(runtimeAttempt.id, attemptID), eq(runtimeAttempt.state, "create-intended")));
  if (!attempt) throw new Error("Runtime Environment selection requires active create intent");
  const [projectRow] = attempt.publication
    ? []
    : await db
        .select({ environments: project.environments })
        .from(project)
        .where(eq(project.id, attempt.projectID));
  const current = projectRow?.environments?.[attempt.environment];
  const currentVersion = current ? Number(current.version) : 0;
  const currentSecretKey = current?.secretKey ?? null;
  const nextIntent = {
    environment: attempt.environment,
    version: currentVersion,
    secretKey: currentSecretKey,
  };
  await db
    .update(runtimeAttempt)
    .set({
      meta: expression`${runtimeAttempt.meta} || jsonb_build_object('environmentIntent', ${JSON.stringify(nextIntent)}::jsonb)`,
      updatedAt: expression`now()`,
    })
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        expression`NULLIF(${runtimeAttempt.meta}->'environmentIntent', 'null'::jsonb) IS NULL`,
      ),
    );
  const intent = await read();
  if (!intent) throw new Error("Runtime Environment intent was not recorded");
  return intent;
}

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

async function loadRuntimeAttempt(db: DrizzleTx, attemptID: string) {
  const attempt = alias(runtimeAttempt, "attempt");
  const [runtime] = await db
    .select({
      projectID: attempt.projectId,
      generation: attempt.generation,
      parentHash: expression<string>`COALESCE(${attempt.meta}->>'parentConnectorTokenHash', '')`,
      workspaceID: attempt.workspaceId,
      sourceCommitted: expression<boolean>`(${attempt.actorUid} IS NOT NULL
        AND ${attempt.state} NOT IN ('stopping', 'stopped') AND ${attempt.deletedAt} IS NULL)`,
      verification: expression<boolean>`COALESCE(${attempt.isolatedKind}='verification',false)`,
      environmentPayload: expression<Record<
        string,
        unknown
      > | null>`NULLIF(${attempt.meta}->'environmentIntent', 'null'::jsonb)`,
    })
    .from(attempt)
    .where(
      and(
        eq(attempt.id, attemptID),
        inArray(attempt.state, ["create-intended", "starting", "ready"]),
        expression`NULLIF(${attempt.meta}->'environmentIntent', 'null'::jsonb) IS NOT NULL`,
      ),
    )
    .for("share", { of: attempt });
  if (!runtime?.environmentPayload) return undefined;
  return { ...runtime, environmentPayload: runtime.environmentPayload };
}

type RuntimeAttemptRow = NonNullable<Awaited<ReturnType<typeof loadRuntimeAttempt>>>;

function authenticateParentEntry(request: Request, runtime: RuntimeAttemptRow, token: string) {
  // This is the existing Parent environment operation, never a fallback
  // for requests presenting native Project entry identity.
  const hash = hashConnectorToken(token);
  if (runtime.workspaceID !== null && runtime.sourceCommitted !== true) return false;
  if (runtime.generation !== Number(request.headers.get("x-kabiro-runtime-generation"))) {
    return false;
  }
  if (runtime.parentHash.length !== hash.length) return false;
  return timingSafeEqual(Buffer.from(hash), Buffer.from(runtime.parentHash));
}

function verifyNativeEntryToken(
  request: Request,
  secret: string | undefined,
  attemptID: string,
  generation: number,
  token: string,
  container: string,
) {
  let expected: string;
  try {
    expected = runtimeProjectEntryToken(secret ?? "", attemptID, generation, container);
  } catch {
    return false;
  }
  return (
    request.headers.get("X-Kabiro-Runtime-Generation") === String(generation) &&
    token.length === expected.length &&
    timingSafeEqual(Buffer.from(token), Buffer.from(expected))
  );
}

function verifyNativeProjectTemplate(frozen: unknown, container: string) {
  if (!frozen || typeof frozen !== "object" || !("content" in frozen) || !("sha256" in frozen))
    return false;
  if (typeof frozen.content !== "string") return false;
  if (createHash("sha256").update(frozen.content).digest("hex") !== frozen.sha256) return false;
  try {
    return parseSubstrateProjectTemplate(frozen.content).containers.some(
      (entry) => entry.name === container,
    );
  } catch {
    return false;
  }
}

async function admitNativeWorkspaceSource(
  database: Database,
  sql: DatabaseTransaction,
  attemptID: string,
  workspaceID: string,
  sourceTransport: SourceTransport | undefined,
): Promise<{ ok: true; epoch: number } | { ok: false; response: Response }> {
  const principal = await substrateRuntimePrincipalIn(sql, attemptID);
  await substrateWorkspaceGrantIn(database, sql, workspaceID, principal);
  if (!sourceTransport?.sourceConnected(attemptID))
    return { ok: false, response: pendingSourceResponse() };
  const epoch = sourceTransport.sourceEpoch(attemptID);
  if (epoch === undefined || epoch <= 0) return { ok: false, response: pendingSourceResponse() };
  return { ok: true, epoch };
}

async function authenticateNativeEntry(input: {
  database: Database;
  sql: DatabaseTransaction;
  request: Request;
  attemptID: string;
  generation: number;
  token: string;
  secret: string | undefined;
  sourceTransport: SourceTransport | undefined;
}): Promise<{ ok: true; admittedSourceEpoch: number } | { ok: false; response: Response }> {
  const container = input.request.headers.get("X-Kabiro-Runtime-Container") ?? "";
  if (
    !verifyNativeEntryToken(
      input.request,
      input.secret,
      input.attemptID,
      input.generation,
      input.token,
      container,
    )
  )
    return { ok: false, response: unauthorizedResponse() };
  const binding = await nativeProjectEntryIn(input.sql, input.attemptID);
  if (input.request.headers.get("X-Kabiro-Runtime-Actor-UID") !== binding.actorUID) {
    return { ok: false, response: forbiddenResponse() };
  }
  if (!verifyNativeProjectTemplate(binding.projectTemplate, container)) {
    return { ok: false, response: forbiddenResponse() };
  }
  let admittedSourceEpoch: number | undefined;
  if (binding.workspaceID) {
    const admitted = await admitNativeWorkspaceSource(
      input.database,
      input.sql,
      input.attemptID,
      binding.workspaceID,
      input.sourceTransport,
    );
    if (!admitted.ok) return admitted;
    admittedSourceEpoch = admitted.epoch;
  }
  if (!input.sourceTransport?.sourceConnected(input.attemptID)) {
    return { ok: false, response: pendingSourceResponse() };
  }
  admittedSourceEpoch ??= input.sourceTransport.sourceEpoch(input.attemptID);
  if (admittedSourceEpoch === undefined || admittedSourceEpoch <= 0)
    return { ok: false, response: pendingSourceResponse() };
  return { ok: true, admittedSourceEpoch };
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
  db: DrizzleTx,
  secrets: EnvironmentSecrets,
  projectID: string,
  environment: ProjectEnvironment,
  secretKey: string,
  version: number,
  signingKey: string | undefined,
): Promise<EnvironmentBundle | null> {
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
  const [projectRow] = await db
    .select({ environments: project.environments })
    .from(project)
    .where(eq(project.id, projectID));
  const envRow = projectRow?.environments?.[environment];
  if (!envRow) return null;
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
  db: DrizzleTx;
  secrets: EnvironmentSecrets;
  signingKey: string | undefined;
  projectID: string;
  verification: boolean;
  environmentPayload: Record<string, unknown>;
}): Promise<{ version: number; selected: EnvironmentBundle } | null> {
  const secretKey =
    typeof input.environmentPayload["secretKey"] === "string"
      ? input.environmentPayload["secretKey"]
      : null;
  const rawEnvironment = input.environmentPayload["environment"];
  const environment: ProjectEnvironment | null =
    rawEnvironment === "development" || rawEnvironment === "main-preview" ? rawEnvironment : null;
  const version = Number(input.environmentPayload["version"]);
  const bundle = secretKey
    ? environment
      ? await loadVerifiedEnvironmentBundle(
          input.db,
          input.secrets,
          input.projectID,
          environment,
          secretKey,
          version,
          input.signingKey,
        )
      : null
    : emptyEnvironment;
  if (!bundle) return null;
  return { version, selected: selectRuntimeEnvironment(bundle, input.verification) };
}

async function resolveRuntimeEnvironmentResponse(input: {
  db: DrizzleTx;
  secrets: EnvironmentSecrets;
  signingKey: string | undefined;
  attemptID: string;
  runtime: RuntimeAttemptRow;
  nativeEntry: boolean;
  admittedSourceEpoch: number | undefined;
  sourceTransport: SourceTransport | undefined;
}): Promise<Response> {
  const resolved = await loadSelectedEnvironmentBundle({
    db: input.db,
    secrets: input.secrets,
    signingKey: input.signingKey,
    projectID: input.runtime.projectID,
    verification: input.runtime.verification,
    environmentPayload: input.runtime.environmentPayload,
  });
  if (!resolved) return unavailableResponse();
  if (input.nativeEntry) {
    const failure = validateNativeDelivery(
      resolved.selected,
      input.attemptID,
      input.admittedSourceEpoch,
      input.sourceTransport,
    );
    if (failure) return failure;
  }
  return json({ version: resolved.version, bundle: resolved.selected }, 200, {
    "cache-control": "no-store",
  });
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

const notFoundResponse = () =>
  new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });

export function createRuntimeEnvironmentEndpoint(
  database: Database,
  secrets: EnvironmentSecrets,
  secret?: string,
  sourceTransport?: SourceTransport,
) {
  return async (request: Request, attemptID: string): Promise<Response> => {
    if (request.method !== "GET") return unauthorizedResponse();
    const token = request.headers.get("authorization")?.match(/^Bearer ([A-Za-z0-9_-]+)$/)?.[1];
    if (!token) return unauthorizedResponse();
    const nativeEntry = request.headers.has("X-Kabiro-Runtime-Container");
    const runAttempt = () =>
      database.client.begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const runtime = await loadRuntimeAttempt(db, attemptID);
        if (!runtime) return unauthorizedResponse();
        let admittedSourceEpoch: number | undefined;
        if (nativeEntry) {
          const auth = await authenticateNativeEntry({
            database,
            sql,
            request,
            attemptID,
            generation: runtime.generation,
            token,
            secret,
            sourceTransport,
          });
          if (!auth.ok) return auth.response;
          admittedSourceEpoch = auth.admittedSourceEpoch;
        } else if (!authenticateParentEntry(request, runtime, token)) {
          return unauthorizedResponse();
        }
        return resolveRuntimeEnvironmentResponse({
          db,
          secrets,
          signingKey: secret,
          attemptID,
          runtime,
          nativeEntry,
          admittedSourceEpoch,
          sourceTransport,
        });
      });

    try {
      const first = await runAttempt();
      if (nativeEntry && first.status === 409 && sourceTransport?.waitForUpdate) {
        const connected = await waitForSourceConnected(
          sourceTransport,
          attemptID,
          request.signal,
          SOURCE_WAIT_TIMEOUT_MS,
        );
        if (!connected) return pendingSourceResponse();
        return await runAttempt();
      }
      return first;
    } catch (cause) {
      if (
        nativeEntry &&
        cause instanceof CommandError &&
        ["forbidden", "not-found", "conflict", "invalid"].includes(cause.code)
      )
        return forbiddenResponse();
      return unavailableResponse();
    }
  };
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
  return input.database.client.begin(async (sql) => {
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
        done: true as const,
        response: entry.status === 404 ? notFoundResponse() : forbiddenResponse(),
      };
    }
    const admittedSourceEpoch = input.sourceTransport?.sourceConnected(entry.attemptID)
      ? input.sourceTransport.sourceEpoch(entry.attemptID)
      : undefined;
    if (admittedSourceEpoch === undefined || admittedSourceEpoch <= 0) {
      return { done: false as const, attemptID: entry.attemptID };
    }
    const resolved = await loadSelectedEnvironmentBundle({
      db: drizzleTransaction(sql),
      secrets: input.secrets,
      signingKey: input.secret,
      projectID: entry.projectID,
      verification: entry.verification,
      environmentPayload: entry.environmentPayload,
    });
    if (!resolved) return { done: true as const, response: unavailableResponse() };
    const failure = validateNativeDelivery(
      resolved.selected,
      entry.attemptID,
      admittedSourceEpoch,
      input.sourceTransport,
    );
    if (failure) return { done: true as const, response: failure };
    return {
      done: true as const,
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
