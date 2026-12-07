import { timingSafeEqual } from "node:crypto";
import { and, eq, sql as expression, inArray, isNull } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { type createDatabase, type DatabaseTransaction, drizzleTransaction } from "#db/client";
import { operation as operationTable, runtimeAttempt, substrateSource } from "#db/schema";
import {
  type EnvironmentBundle,
  environmentManifest,
  environmentMetadata,
  type ProjectEnvironment,
} from "#domain/project/environment";
import { hashConnectorToken } from "#domain/runtime/identity";
import { CommandError } from "../command-error";
import { json } from "../http";
import type { EnvironmentSecrets } from "./openbao";
import { emptyEnvironment } from "./openbao";
import {
  authenticateNativeEntry,
  forbiddenResponse,
  type SourceTransport,
  unauthorizedResponse,
  validateNativeDelivery,
} from "./runtime-native-auth";

type Database = ReturnType<typeof createDatabase>;
type SQL = Database["client"] | DatabaseTransaction;
type DrizzleTx = ReturnType<typeof drizzleTransaction>;

const ENVIRONMENT_INTENT_KIND = "runtime.environment_intent";
const ENVIRONMENT_INTENT_SCOPE_TYPE = "runtime_attempt";
const environmentIntentIdempotencyKey = (attemptID: string) =>
  `${ENVIRONMENT_INTENT_KIND}:${attemptID}`;

export type RuntimeEnvironmentIntent = {
  environment: ProjectEnvironment;
  version: number;
  secretKey: string | null;
};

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
        payload: operationTable.payload,
      })
      .from(operationTable)
      .where(
        and(
          eq(operationTable.kind, ENVIRONMENT_INTENT_KIND),
          eq(operationTable.scopeType, ENVIRONMENT_INTENT_SCOPE_TYPE),
          eq(operationTable.scopeId, attemptID),
          eq(operationTable.idempotencyKey, environmentIntentIdempotencyKey(attemptID)),
        ),
      );
    if (!row) return undefined;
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
        .select({ payload: operationTable.payload })
        .from(operationTable)
        .where(
          and(
            eq(operationTable.kind, "environments.environment"),
            eq(operationTable.scopeType, "project"),
            eq(operationTable.scopeId, attempt.projectID),
            eq(
              operationTable.idempotencyKey,
              `environments.environment:${attempt.projectID}:${attempt.environment}`,
            ),
          ),
        );
  const currentVersion =
    current && current.payload["version"] !== undefined && current.payload["version"] !== null
      ? Number(current.payload["version"])
      : 0;
  const currentSecretKey =
    current && typeof current.payload["secretKey"] === "string"
      ? current.payload["secretKey"]
      : null;
  await db
    .insert(operationTable)
    .values({
      id: crypto.randomUUID(),
      kind: ENVIRONMENT_INTENT_KIND,
      scopeType: ENVIRONMENT_INTENT_SCOPE_TYPE,
      scopeId: attemptID,
      idempotencyKey: environmentIntentIdempotencyKey(attemptID),
      state: "recorded",
      payload: {
        environment: attempt.environment,
        version: currentVersion,
        secretKey: currentSecretKey,
      },
    })
    .onConflictDoNothing({ target: operationTable.idempotencyKey });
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
  const environmentIntent = alias(operationTable, "environment_intent");
  const [runtime] = await db
    .select({
      generation: attempt.generation,
      parentHash: attempt.parentConnectorTokenHash,
      workspaceID: attempt.workspaceId,
      sourceCommitted: expression<boolean>`(${substrateSource.owner}='actor'
        AND ${substrateSource.writable}
        AND ${substrateSource.actorUid}=${attempt.actorUid}
        AND ${attempt.deleteIntendedAt} IS NULL AND ${attempt.deletedAt} IS NULL)`,
      verification: expression<boolean>`COALESCE(${attempt.isolatedKind}='verification',false)`,
      environmentPayload: environmentIntent.payload,
    })
    .from(attempt)
    .innerJoin(
      environmentIntent,
      and(
        eq(environmentIntent.kind, ENVIRONMENT_INTENT_KIND),
        eq(environmentIntent.scopeType, ENVIRONMENT_INTENT_SCOPE_TYPE),
        eq(
          environmentIntent.idempotencyKey,
          expression`'runtime.environment_intent:' || ${attempt.id}::text`,
        ),
      ),
    )
    .leftJoin(substrateSource, eq(substrateSource.workspaceId, attempt.workspaceId))
    .where(
      and(
        eq(attempt.id, attemptID),
        inArray(attempt.state, ["create-intended", "starting", "ready"]),
        isNull(attempt.stopIntendedAt),
      ),
    )
    .for("share", { of: attempt });
  return runtime;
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

async function authenticateRuntimeEntry(input: {
  database: Database;
  sql: DatabaseTransaction;
  db: DrizzleTx;
  request: Request;
  attemptID: string;
  runtime: RuntimeAttemptRow;
  token: string;
  secret: string | undefined;
  sourceTransport: SourceTransport | undefined;
  nativeEntry: boolean;
}): Promise<
  { ok: true; admittedSourceEpoch: number | undefined } | { ok: false; response: Response }
> {
  if (input.nativeEntry) {
    return authenticateNativeEntry({
      database: input.database,
      sql: input.sql,
      db: input.db,
      request: input.request,
      attemptID: input.attemptID,
      generation: input.runtime.generation,
      token: input.token,
      secret: input.secret,
      sourceTransport: input.sourceTransport,
    });
  }
  if (!authenticateParentEntry(input.request, input.runtime, input.token)) {
    return { ok: false, response: unauthorizedResponse() };
  }
  return { ok: true, admittedSourceEpoch: undefined };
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
        const auth = await authenticateRuntimeEntry({
          database,
          sql,
          db,
          request,
          attemptID,
          runtime,
          token,
          secret,
          sourceTransport,
          nativeEntry,
        });
        if (!auth.ok) return auth.response;
        return resolveRuntimeEnvironmentResponse({
          db,
          secrets,
          attemptID,
          runtime,
          nativeEntry,
          admittedSourceEpoch: auth.admittedSourceEpoch,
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
