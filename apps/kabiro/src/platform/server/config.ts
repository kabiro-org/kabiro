import { z } from "zod";
import { projectImportOrigins } from "#domain/project";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const parseCommaList = (raw?: string) =>
  raw
    ?.split(",")
    .map((v) => v.trim())
    .filter(Boolean) ?? [];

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
  readonly wiki: { readonly receiverURL: string; readonly webhookSecret?: string };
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

function readVoiceTranscription(env: NodeJS.ProcessEnv): ServerConfig["voiceTranscription"] {
  const rawVoiceURL = env["KABIRO_VOICE_TRANSCRIPTION_URL"]?.trim();
  if (!rawVoiceURL) return undefined;
  const rawRealtimeURL = env["KABIRO_VOICE_REALTIME_URL"]?.trim();
  const apiKey = env["KABIRO_VOICE_TRANSCRIPTION_API_KEY"]?.trim();
  return {
    url: new URL(rawVoiceURL).toString(),
    ...(rawRealtimeURL ? { realtimeURL: new URL(rawRealtimeURL).toString() } : {}),
    model: env["KABIRO_VOICE_TRANSCRIPTION_MODEL"]?.trim() || "Systran/faster-whisper-base",
    ...(apiKey ? { apiKey } : {}),
    mode: env["KABIRO_VOICE_TRANSCRIPTION_MODE"] === "external" ? "external" : "cluster",
  };
}

export function readServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const kabiroHost = env["KABIRO_HOST"] ?? "127.0.0.1";
  const kabiroPort = env["KABIRO_PORT"] ?? "3000";
  const kabiroOrigin = urlOriginSchema.parse(env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000");

  const apiURL = env["KABIRO_FORGEJO_API_URL"];
  if (!apiURL) throw new Error("Configure Kabiro Forgejo API before starting the server");
  const owner = env["KABIRO_FORGEJO_OWNER"];
  const token = env["KABIRO_FORGEJO_TOKEN"];
  if (!owner || !token)
    throw new Error("Configure Kabiro Forgejo owner and token before starting the server");
  if (
    !LOOPBACK_HOSTS.has(kabiroHost) &&
    (!env["KABIRO_AUTH_SECRET"] || !env["KABIRO_ADMIN_PASSWORD"])
  )
    throw new Error(
      "KABIRO_AUTH_SECRET and KABIRO_ADMIN_PASSWORD are required outside a loopback listener",
    );

  const adminToken = env["KABIRO_FORGEJO_ADMIN_TOKEN"];
  const webhookSecret = env["KABIRO_WIKI_WEBHOOK_SECRET"];
  const helmRelease = env["KABIRO_HELM_RELEASE"];
  const voiceTranscription = readVoiceTranscription(env);
  const rawDeveloperIDEURL = env["KABIRO_DEVELOPER_IDE_URL"]?.trim();

  return {
    kabiroHost,
    kabiroPort,
    kabiroOrigin,
    startupID: env["KABIRO_STARTUP_ID"] ?? crypto.randomUUID(),
    forge: {
      apiURL,
      owner,
      token,
      ...(adminToken ? { adminToken } : {}),
      transportOrigin: urlOriginSchema.parse(apiURL),
      publicOrigin: urlOriginSchema.parse(env["KABIRO_FORGEJO_PUBLIC_URL"] ?? apiURL),
      discoveryURL:
        env["KABIRO_FORGE_DISCOVERY_URL"] ??
        `${kabiroOrigin}/api/auth/.well-known/openid-configuration`,
    },
    identityAllowedOrigins: [
      "https://login.microsoftonline.com",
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
    fallbackModelConfigured: Boolean(env["KABIRO_MODEL_BASE_URL"] && env["KABIRO_MODEL_API_KEY"]),
    ...(voiceTranscription ? { voiceTranscription } : {}),
    ...(rawDeveloperIDEURL ? { developerIDEURL: urlOriginSchema.parse(rawDeveloperIDEURL) } : {}),
    ...(helmRelease ? { helmRelease } : {}),
  };
}
