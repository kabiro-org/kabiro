import { z } from "zod";
import { projectImportOrigins } from "#domain/project";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const DEFAULT_IDENTITY_ALLOWED_ORIGINS = ["https://login.microsoftonline.com"] as const;

function parseCommaList(raw: string | undefined): string[] {
  return (
    raw
      ?.split(",")
      .map((value) => value.trim())
      .filter(Boolean) ?? []
  );
}

const urlOriginSchema = z.string().transform((value, ctx) => {
  try {
    return new URL(value).origin;
  } catch {
    ctx.addIssue({ code: "custom", message: `Invalid URL: ${value}` });
    return z.NEVER;
  }
});

export type ServerConfig = {
  readonly kabiroHost: string;
  readonly kabiroPort: string;
  readonly kabiroOrigin: string;
  readonly startupID: string;
  readonly forge: {
    readonly apiURL: string;
    readonly owner: string;
    readonly token: string;
    readonly adminToken?: string;
    readonly transportOrigin: string;
    readonly publicOrigin: string;
    readonly discoveryURL: string;
  };
  readonly identityAllowedOrigins: readonly string[];
  readonly modelAllowedOrigins: readonly string[];
  readonly gitImportOrigins: ReturnType<typeof projectImportOrigins>;
  readonly wiki: {
    readonly receiverURL: string;
    readonly webhookSecret?: string;
  };
  readonly planningCacheEpoch?: string;
  readonly fallbackModelConfigured: boolean;
  readonly voiceTranscription?: {
    readonly url: string;
    readonly realtimeURL?: string;
    readonly model: string;
    readonly apiKey?: string;
    readonly mode: "cluster" | "external";
  };
  readonly developerIDEURL?: string;
  readonly helmRelease?: string;
};

function readVoiceTranscriptionConfig(env: NodeJS.ProcessEnv): ServerConfig["voiceTranscription"] {
  const rawVoiceURL = env["KABIRO_VOICE_TRANSCRIPTION_URL"]?.trim();
  if (!rawVoiceURL) return undefined;
  const rawVoiceRealtimeURL = env["KABIRO_VOICE_REALTIME_URL"]?.trim();
  const apiKey = env["KABIRO_VOICE_TRANSCRIPTION_API_KEY"]?.trim();
  return {
    url: new URL(rawVoiceURL).toString(),
    ...(rawVoiceRealtimeURL ? { realtimeURL: new URL(rawVoiceRealtimeURL).toString() } : {}),
    model: env["KABIRO_VOICE_TRANSCRIPTION_MODEL"]?.trim() || "Systran/faster-whisper-base",
    ...(apiKey ? { apiKey } : {}),
    mode:
      env["KABIRO_VOICE_TRANSCRIPTION_MODE"] === "external"
        ? ("external" as const)
        : ("cluster" as const),
  };
}

function readForgeConfig(env: NodeJS.ProcessEnv, kabiroOrigin: string): ServerConfig["forge"] {
  const forgeAPIURL = env["KABIRO_FORGEJO_API_URL"];
  if (!forgeAPIURL) {
    throw new Error("Configure Kabiro Forgejo API before starting the server");
  }
  const forgeOwner = env["KABIRO_FORGEJO_OWNER"];
  const forgeToken = env["KABIRO_FORGEJO_TOKEN"];
  if (!forgeOwner || !forgeToken) {
    throw new Error("Configure Kabiro Forgejo owner and token before starting the server");
  }
  const forgeAdminToken = env["KABIRO_FORGEJO_ADMIN_TOKEN"];
  return {
    apiURL: forgeAPIURL,
    owner: forgeOwner,
    token: forgeToken,
    ...(forgeAdminToken ? { adminToken: forgeAdminToken } : {}),
    transportOrigin: urlOriginSchema.parse(forgeAPIURL),
    publicOrigin: urlOriginSchema.parse(env["KABIRO_FORGEJO_PUBLIC_URL"] ?? forgeAPIURL),
    discoveryURL:
      env["KABIRO_FORGE_DISCOVERY_URL"] ??
      `${kabiroOrigin}/api/auth/.well-known/openid-configuration`,
  };
}

/**
 * Parses and validates Kabiro's server startup environment once at boot.
 * Preserves exact startup invariants (loopback auth guard, required Forgejo settings).
 */
export function readServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const kabiroHost = env["KABIRO_HOST"] ?? "127.0.0.1";
  const kabiroPort = env["KABIRO_PORT"] ?? "3000";
  const kabiroOrigin = urlOriginSchema.parse(env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000");
  const forge = readForgeConfig(env, kabiroOrigin);

  if (
    !LOOPBACK_HOSTS.has(kabiroHost) &&
    (!env["KABIRO_AUTH_SECRET"] || !env["KABIRO_ADMIN_PASSWORD"])
  ) {
    throw new Error(
      "KABIRO_AUTH_SECRET and KABIRO_ADMIN_PASSWORD are required outside a loopback listener",
    );
  }

  const startupID = env["KABIRO_STARTUP_ID"] ?? crypto.randomUUID();
  const planningCacheEpoch = env["KABIRO_PLANNING_CACHE_EPOCH"];
  const webhookSecret = env["KABIRO_WIKI_WEBHOOK_SECRET"];
  const helmRelease = env["KABIRO_HELM_RELEASE"];
  const voiceTranscription = readVoiceTranscriptionConfig(env);
  const rawDeveloperIDEURL = env["KABIRO_DEVELOPER_IDE_URL"]?.trim();
  const developerIDEURL = rawDeveloperIDEURL
    ? urlOriginSchema.parse(rawDeveloperIDEURL)
    : undefined;

  return {
    kabiroHost,
    kabiroPort,
    kabiroOrigin,
    startupID,
    forge,
    identityAllowedOrigins: [
      ...DEFAULT_IDENTITY_ALLOWED_ORIGINS,
      ...parseCommaList(env["KABIRO_IDENTITY_ALLOWED_ORIGINS"]),
    ],
    modelAllowedOrigins: parseCommaList(env["KABIRO_MODEL_ALLOWED_ORIGINS"]),
    gitImportOrigins: projectImportOrigins(env["KABIRO_GIT_IMPORT_ORIGINS"]),
    wiki: {
      receiverURL:
        env["KABIRO_WIKI_WEBHOOK_URL"] ??
        env["KABIRO_BASE_URL"] ??
        `http://127.0.0.1:${kabiroPort}`,
      ...(webhookSecret ? { webhookSecret } : {}),
    },
    ...(planningCacheEpoch ? { planningCacheEpoch } : {}),
    fallbackModelConfigured: Boolean(env["KABIRO_MODEL_BASE_URL"] && env["KABIRO_MODEL_API_KEY"]),
    ...(voiceTranscription ? { voiceTranscription } : {}),
    ...(developerIDEURL ? { developerIDEURL } : {}),
    ...(helmRelease ? { helmRelease } : {}),
  };
}
