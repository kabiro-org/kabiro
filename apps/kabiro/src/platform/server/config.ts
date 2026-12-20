import { projectImportOrigins } from "#domain/project";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const parseCommaList = (raw?: string) =>
  raw
    ?.split(",")
    .map((v) => v.trim())
    .filter(Boolean) ?? [];

function parseOrigin(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    throw new Error(`Invalid URL: ${value}`);
  }
}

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
  };
  readonly modelAllowedOrigins: readonly string[];
  readonly gitImportOrigins: ReturnType<typeof projectImportOrigins>;
  readonly wiki: { readonly receiverURL: string; readonly webhookSecret?: string };
  readonly fallbackModelConfigured: boolean;
  readonly voiceTranscription?: {
    readonly url: string;
    readonly model: string;
    readonly apiKey?: string;
    readonly mode: "cluster" | "external";
  };
  readonly developerIDEDir?: string;
  readonly helmRelease?: string;
};

export function readServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const kabiroHost = env["KABIRO_HOST"] ?? "127.0.0.1";
  const kabiroPort = env["KABIRO_PORT"] ?? "3000";
  const kabiroOrigin = parseOrigin(env["KABIRO_BASE_URL"] ?? "http://127.0.0.1:3000");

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

  const rawVoiceURL = env["KABIRO_VOICE_TRANSCRIPTION_URL"]?.trim();
  const voiceKey = env["KABIRO_VOICE_TRANSCRIPTION_API_KEY"]?.trim();
  const voiceTranscription = rawVoiceURL
    ? {
        url: new URL(rawVoiceURL).toString(),
        model: env["KABIRO_VOICE_TRANSCRIPTION_MODEL"]?.trim() || "Systran/faster-whisper-base",
        ...(voiceKey ? { apiKey: voiceKey } : {}),
        mode: (env["KABIRO_VOICE_TRANSCRIPTION_MODE"] === "external" ? "external" : "cluster") as
          | "cluster"
          | "external",
      }
    : undefined;
  const adminToken = env["KABIRO_FORGEJO_ADMIN_TOKEN"];
  const webhookSecret = env["KABIRO_WIKI_WEBHOOK_SECRET"];
  const helmRelease = env["KABIRO_HELM_RELEASE"];
  const developerIDEDir = env["KABIRO_DEVELOPER_IDE_DIR"]?.trim();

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
      transportOrigin: parseOrigin(apiURL),
      publicOrigin: parseOrigin(env["KABIRO_FORGEJO_PUBLIC_URL"] ?? apiURL),
    },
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
    ...(developerIDEDir ? { developerIDEDir } : {}),
    ...(helmRelease ? { helmRelease } : {}),
  };
}
