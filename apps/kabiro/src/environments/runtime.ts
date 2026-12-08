import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, sql as expression, inArray, isNotNull, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import {
  developmentWorkspace,
  operation as operationTable,
  projectEnvironment,
  runtimeAttempt,
} from "#db/schema";
import {
  type EnvironmentBundle,
  environmentManifest,
  environmentMetadata,
  type ProjectEnvironment,
} from "#domain/project/environment";
import { hashConnectorToken, runtimeProjectEntryToken } from "#domain/runtime/identity";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import { CommandError } from "../command-error";
import { json } from "../http";
import {
  nativeProjectEntryIn,
  substrateRuntimePrincipalIn,
  substrateWorkspaceGrantIn,
} from "../runtime/api";
import { type EnvironmentSecrets, emptyEnvironment } from "./openbao";

type Database = ReturnType<typeof createDatabase>;
type SQL = Database["client"] | DatabaseTransaction;
type DrizzleTx = ReturnType<typeof drizzleTransaction>;

export type SourceTransport = {
  sourceConnected(attemptID: string): boolean;
  sourceEpoch(attemptID: string): number | undefined;
};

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
        payload: runtimeAttempt.environmentIntent,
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
    .where(
      and(
        eq(runtimeAttempt.id, attemptID),
        eq(runtimeAttempt.state, "create-intended"),
        isNull(runtimeAttempt.stopIntendedAt),
      ),
    );
  if (!attempt) throw new Error("Runtime Environment selection requires active create intent");
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`project-environment:${attempt.projectID}:${attempt.environment}`}, 0))`;
  const [current] = attempt.publication
    ? []
    : await db
        .select({
          version: projectEnvironment.version,
          secretKey: projectEnvironment.secretKey,
        })
        .from(projectEnvironment)
        .where(
          and(
            eq(projectEnvironment.projectId, attempt.projectID),
            eq(projectEnvironment.environment, attempt.environment),
          ),
        );
  const currentVersion = current ? Number(current.version) : 0;
  const currentSecretKey = current?.secretKey ?? null;
  await db
    .update(runtimeAttempt)
    .set({
      environmentIntent: {
        environment: attempt.environment,
        version: currentVersion,
        secretKey: currentSecretKey,
      },
      updatedAt: expression`now()`,
    })
    .where(and(eq(runtimeAttempt.id, attemptID), isNull(runtimeAttempt.environmentIntent)));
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
      generation: attempt.generation,
      parentHash: attempt.parentConnectorTokenHash,
      workspaceID: attempt.workspaceId,
      sourceCommitted: expression<boolean>`(${developmentWorkspace.sourceOwner}='actor'
        AND ${developmentWorkspace.sourceWritable}
        AND ${developmentWorkspace.sourceActorUid}=${attempt.actorUid}
        AND ${attempt.deleteIntendedAt} IS NULL AND ${attempt.deletedAt} IS NULL)`,
      verification: expression<boolean>`COALESCE(${attempt.isolatedKind}='verification',false)`,
      environmentPayload: attempt.environmentIntent,
    })
    .from(attempt)
    .leftJoin(developmentWorkspace, eq(developmentWorkspace.id, attempt.workspaceId))
    .where(
      and(
        eq(attempt.id, attemptID),
        inArray(attempt.state, ["create-intended", "starting", "ready"]),
        isNull(attempt.stopIntendedAt),
        isNotNull(attempt.environmentIntent),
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
  db: DrizzleTx,
  attemptID: string,
  workspaceID: string,
  actorUID: string,
  sourceTransport: SourceTransport | undefined,
): Promise<{ ok: true; epoch: number } | { ok: false; response: Response }> {
  const principal = await substrateRuntimePrincipalIn(sql, attemptID);
  await substrateWorkspaceGrantIn(database, sql, workspaceID, principal);
  const [source] = await db
    .select({
      owner: developmentWorkspace.sourceOwner,
      actorUID: developmentWorkspace.sourceActorUid,
      writable: developmentWorkspace.sourceWritable,
      epoch: developmentWorkspace.sourceWriterEpoch,
    })
    .from(developmentWorkspace)
    .where(eq(developmentWorkspace.id, workspaceID))
    .for("share");
  if (!source?.owner || source.owner === "service")
    return { ok: false, response: pendingSourceResponse() };
  if (source.actorUID !== actorUID || !source.writable) {
    return { ok: false, response: forbiddenResponse() };
  }
  if (sourceTransport?.sourceEpoch(attemptID) !== source.epoch) {
    return { ok: false, response: pendingSourceResponse() };
  }
  return { ok: true, epoch: source.epoch };
}

async function authenticateNativeEntry(input: {
  database: Database;
  sql: DatabaseTransaction;
  db: DrizzleTx;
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
      input.db,
      input.attemptID,
      binding.workspaceID,
      binding.actorUID,
      input.sourceTransport,
    );
    if (!admitted.ok) return admitted;
    admittedSourceEpoch = admitted.epoch;
  }
  if (!input.sourceTransport?.sourceConnected(input.attemptID)) {
    return { ok: false, response: pendingSourceResponse() };
  }
  admittedSourceEpoch ??= input.sourceTransport.sourceEpoch(input.attemptID);
  if (admittedSourceEpoch === undefined) return { ok: false, response: pendingSourceResponse() };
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
  secretKey: string,
): Promise<EnvironmentBundle | null> {
  const stored = await secrets.read(secretKey);
  const [writeRow] = await db
    .select({
      commandID: operationTable.id,
      payload: operationTable.payload,
    })
    .from(operationTable)
    .where(
      and(
        eq(operationTable.kind, "environments.write"),
        eq(operationTable.idempotencyKey, `environments.write:${secretKey}`),
        eq(operationTable.state, "committed"),
      ),
    );
  if (!stored || !writeRow) return null;
  const fingerprint =
    typeof writeRow.payload["fingerprint"] === "string" ? writeRow.payload["fingerprint"] : null;
  if (stored.commandID !== writeRow.commandID || stored.fingerprint !== fingerprint) return null;
  const storedMetadata = JSON.stringify(environmentMetadata(stored.bundle));
  const expectedMetadata = JSON.stringify(environmentManifest.parse(writeRow.payload["manifest"]));
  return storedMetadata === expectedMetadata ? stored.bundle : null;
}

async function resolveRuntimeEnvironmentResponse(input: {
  db: DrizzleTx;
  secrets: EnvironmentSecrets;
  attemptID: string;
  runtime: RuntimeAttemptRow;
  nativeEntry: boolean;
  admittedSourceEpoch: number | undefined;
  sourceTransport: SourceTransport | undefined;
}): Promise<Response> {
  const secretKey =
    typeof input.runtime.environmentPayload["secretKey"] === "string"
      ? input.runtime.environmentPayload["secretKey"]
      : null;
  const version = Number(input.runtime.environmentPayload["version"]);
  const bundle = secretKey
    ? await loadVerifiedEnvironmentBundle(input.db, input.secrets, secretKey)
    : emptyEnvironment;
  if (!bundle) return unavailableResponse();
  const selected = selectRuntimeEnvironment(bundle, input.runtime.verification);
  if (input.nativeEntry) {
    const failure = validateNativeDelivery(
      selected,
      input.attemptID,
      input.admittedSourceEpoch,
      input.sourceTransport,
    );
    if (failure) return failure;
  }
  return json({ version, bundle: selected }, 200, { "cache-control": "no-store" });
}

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
    return database.client
      .begin(async (sql) => {
        const db = drizzleTransaction(sql);
        const runtime = await loadRuntimeAttempt(db, attemptID);
        if (!runtime) return unauthorizedResponse();
        let admittedSourceEpoch: number | undefined;
        if (nativeEntry) {
          const auth = await authenticateNativeEntry({
            database,
            sql,
            db,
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
          attemptID,
          runtime,
          nativeEntry,
          admittedSourceEpoch,
          sourceTransport,
        });
      })
      .catch((cause) => {
        if (
          nativeEntry &&
          cause instanceof CommandError &&
          ["forbidden", "not-found", "conflict", "invalid"].includes(cause.code)
        )
          return forbiddenResponse();
        return unavailableResponse();
      });
  };
}
