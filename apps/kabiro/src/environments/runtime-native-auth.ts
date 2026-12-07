import { createHash, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import type { createDatabase, DatabaseTransaction, drizzleTransaction } from "#db/client";
import { substrateSource } from "#db/schema";
import type { EnvironmentBundle } from "#domain/project/environment";
import { runtimeProjectEntryToken } from "#domain/runtime/identity";
import { parseSubstrateProjectTemplate } from "#runtime-kubernetes/substrate-project-template";
import { json } from "../http";
import {
  nativeInputStopIn,
  nativeProjectEntryIn,
  substrateRuntimePrincipalIn,
  substrateWorkspaceGrantIn,
} from "../runtime/api";

type Database = ReturnType<typeof createDatabase>;
type DrizzleTx = ReturnType<typeof drizzleTransaction>;

export type SourceTransport = {
  sourceConnected(attemptID: string): boolean;
  sourceEpoch(attemptID: string): number | undefined;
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

export const unauthorizedResponse = () =>
  new Response("Unauthorized", { status: 401, headers: { "cache-control": "no-store" } });
export const forbiddenResponse = () =>
  new Response("Forbidden", { status: 403, headers: { "cache-control": "no-store" } });
const pendingSourceResponse = () =>
  json({ error: "Runtime Source grant is pending" }, 409, { "cache-control": "no-store" });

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
  // Match Source restore's current execution principal/Workspace grant,
  // but never inherit its stop-only cleanup continuation.
  if (await nativeInputStopIn(sql, attemptID)) return { ok: false, response: forbiddenResponse() };
  const principal = await substrateRuntimePrincipalIn(sql, attemptID);
  await substrateWorkspaceGrantIn(database, sql, workspaceID, principal);
  const [source] = await db
    .select({
      owner: substrateSource.owner,
      actorUID: substrateSource.actorUid,
      writable: substrateSource.writable,
      epoch: substrateSource.writerEpoch,
    })
    .from(substrateSource)
    .where(eq(substrateSource.workspaceId, workspaceID))
    .for("share");
  if (!source || source.owner === "service")
    return { ok: false, response: pendingSourceResponse() };
  if (source.actorUID !== actorUID || !source.writable) {
    return { ok: false, response: forbiddenResponse() };
  }
  if (sourceTransport?.sourceEpoch(attemptID) !== source.epoch) {
    return { ok: false, response: pendingSourceResponse() };
  }
  return { ok: true, epoch: source.epoch };
}

export async function authenticateNativeEntry(input: {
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

function hasForbiddenNativeVariables(bundle: EnvironmentBundle) {
  return bundle.variables.some(
    (variable) =>
      variable.name.startsWith("ATE_") ||
      NATIVE_TRANSPORT_VARIABLES.has(variable.name.toUpperCase()),
  );
}

export function validateNativeDelivery(
  selected: EnvironmentBundle,
  attemptID: string,
  admittedSourceEpoch: number | undefined,
  sourceTransport: SourceTransport | undefined,
): Response | null {
  if (hasForbiddenNativeVariables(selected)) return forbiddenResponse();
  // The Parent announces Source only after initialization/restore. A
  // connection lost during a secret read cannot admit Project execution.
  if (!sourceTransport?.sourceConnected(attemptID)) return pendingSourceResponse();
  if (sourceTransport.sourceEpoch(attemptID) !== admittedSourceEpoch) {
    return pendingSourceResponse();
  }
  return null;
}
