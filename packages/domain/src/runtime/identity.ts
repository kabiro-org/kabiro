import { createHash, createHmac } from "node:crypto";

function assertPositiveGeneration(generation: number) {
  if (!Number.isSafeInteger(generation) || generation < 1)
    throw new Error("Generation must be positive");
}

function hmacToken(secret: string, payload: string, generation?: number) {
  if (!secret) throw new Error("Runtime connector secret is required");
  if (generation !== undefined) assertPositiveGeneration(generation);
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function runtimeIdentity(projectID: string, generation: number) {
  assertPositiveGeneration(generation);
  const digest = createHash("sha256").update(`${projectID}:${generation}`).digest();
  digest[6] = ((digest[6] ?? 0) & 0x0f) | 0x50;
  digest[8] = ((digest[8] ?? 0) & 0x3f) | 0x80;
  const hex = digest.toString("hex");
  return {
    attemptID: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`,
  };
}

export const hashConnectorToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

export const runtimePublicationToken = (secret: string, publicationID: string) =>
  hmacToken(secret, `kabiro-publication:${publicationID}`);

export function runtimeConnectorTokens(secret: string, attemptID: string, generation: number) {
  const derive = (role: "parent" | "child") =>
    hmacToken(secret, `kabiro-runtime-connector-v1:${attemptID}:${generation}:${role}`, generation);
  return { parent: derive("parent"), child: derive("child") };
}

export function runtimeProjectEntryToken(
  secret: string,
  attemptID: string,
  generation: number,
  container: string,
) {
  if (!secret) throw new Error("Runtime connector secret is required");
  assertPositiveGeneration(generation);
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(container))
    throw new Error("Invalid native Project container name");
  return hmacToken(
    secret,
    `kabiro-runtime-project-entry-v1:${attemptID}:${generation}:${container}`,
  );
}

export const runtimeModelToken = (secret: string, attemptID: string, generation: number) =>
  hmacToken(secret, `kabiro-model-relay-v1:${attemptID}:${generation}`, generation);

export const runtimeBuildBrowserToken = (secret: string, attemptID: string, generation: number) =>
  hmacToken(secret, `kabiro-build-browser-runtime-v1:${attemptID}:${generation}`, generation);
