import { createSign } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { and, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { project, projectAgent } from "#db/schema";
import { normalizeProjectAgentCapabilities } from "#domain/project-agents";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import {
  createVoiceSessionRegistry,
  decodeWsText,
  type ManagedVoiceSession,
  openUpstreamWebSocket,
  wsSafeClose,
  wsSendJson,
} from "./stream";

export type AgentVoiceLiveSocketData = {
  kind: "agent-voice-live";
  userID: string;
  sessionID: string;
  projectID: string;
  agentID: string;
};

type AgentVoiceLiveDeps = {
  database: ReturnType<typeof createDatabase>;
  environmentSecrets?: {
    readonly configured: boolean;
    read(
      key: string,
    ): Promise<{ bundle: { variables: Array<{ name: string; value: string }> } } | undefined>;
  };
  modelConnections?: unknown;
};

type VoiceProvider = "google-gemini-live" | "openai-realtime";
type LiveSocket = ServerWebSocket<AgentVoiceLiveSocketData>;
type LiveVoiceSession = ManagedVoiceSession & {
  upstream?: WebSocket | undefined;
  provider: VoiceProvider;
  agentName: string;
  language: string;
};

const MAX_CLIENT_MESSAGE_BYTES = 128 * 1024;
const IDLE_TIMEOUT_MS = 90_000;
const MAX_SESSION_MS = 10 * 60_000;
export const MAX_AGENT_VOICE_SESSIONS_PER_USER = 2;
export const MAX_AGENT_VOICE_GLOBAL_SESSIONS = 32;
const GOOGLE_OAUTH_TOKEN_URI = "https://oauth2.googleapis.com/token";
const VERTEX_REGION_RE = /^[a-z]+-[a-z]+\d+$/;
const VOICE_MODEL_RE = /^[a-zA-Z0-9._:-]{1,120}$/;
export const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-4o-realtime-preview";
export const DEFAULT_VERTEX_VOICE_MODEL = "gemini-live-2.5-flash-native-audio";
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-2.5-flash-native-audio-preview-09-2025";

const validatePattern = (raw: string | undefined, fallback: string, re: RegExp, err: string) => {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (!re.test(trimmed)) throw new Error(err.replace("$v", trimmed));
  return trimmed;
};

export const resolveVoiceModelId = (raw: string | undefined, fallback: string, envKey: string) =>
  validatePattern(
    raw,
    fallback,
    VOICE_MODEL_RE,
    `Invalid ${envKey} "$v". Expected a model identifier without spaces or URL characters.`,
  );

export const resolveVertexVoiceRegion = (rawRegion: string | undefined) =>
  validatePattern(
    rawRegion,
    "europe-west4",
    VERTEX_REGION_RE,
    'Invalid VERTEX_VOICE_REGION "$v". Expected a GCP region such as "europe-west4" or "us-central1".',
  );

const base64Url = (input: Buffer | string) =>
  Buffer.from(input).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");

export async function exchangeGoogleServiceAccountToken(
  serviceAccountJson: string,
  signal: AbortSignal,
): Promise<{ token: string; projectId: string }> {
  const p = JSON.parse(serviceAccountJson) as {
    client_email?: string;
    private_key?: string;
    token_uri?: unknown;
    project_id?: string;
  };
  if (!p.client_email || !p.private_key) throw new Error("Invalid Google service account JSON.");
  if (p.token_uri !== undefined && typeof p.token_uri !== "string")
    throw new Error("Invalid Google service account token_uri.");
  const tokenUri = p.token_uri?.trim() || GOOGLE_OAUTH_TOKEN_URI;
  if (tokenUri !== GOOGLE_OAUTH_TOKEN_URI)
    throw new Error(
      `Untrusted Google service account token_uri: only ${GOOGLE_OAUTH_TOKEN_URI} is allowed.`,
    );
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: p.client_email,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    }),
  );
  const signingInput = `${header}.${claim}`;
  const sig = base64Url(createSign("RSA-SHA256").update(signingInput).sign(p.private_key));
  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${signingInput}.${sig}`,
    }),
    signal,
  });
  if (!res.ok) throw new Error("Google service account token exchange failed.");
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error("Missing access_token in Google OAuth response.");
  return { token: data.access_token, projectId: p.project_id || "" };
}

async function readProjectEnvMap(deps: AgentVoiceLiveDeps, projectID: string) {
  const env: Record<string, string> = {};
  if (!deps.environmentSecrets?.configured) return env;
  const [row] = await deps.database.db
    .select({ environments: project.environments })
    .from(project)
    .where(eq(project.id, projectID))
    .limit(1);
  const envs = row?.environments ?? {};
  for (const entry of [envs.development, envs["main-preview"]]) {
    if (!entry?.secretKey) continue;
    const stored = await deps.environmentSecrets.read(entry.secretKey).catch(() => undefined);
    for (const v of stored?.bundle.variables ?? []) {
      if (v.name && typeof v.value === "string" && !(v.name in env)) env[v.name] = v.value;
    }
  }
  return env;
}

function forwardOpenAiEvent(socket: LiveSocket, m: Record<string, unknown>) {
  const t = m["type"];
  if (t === "response.audio.delta" && m["delta"])
    wsSendJson(socket, { type: "audio", data: m["delta"] });
  else if (t === "response.audio_transcript.delta" && m["delta"])
    wsSendJson(socket, { type: "assistant_transcript", text: m["delta"] });
  else if (t === "conversation.item.input_audio_transcription.completed" && m["transcript"])
    wsSendJson(socket, { type: "user_transcript", text: m["transcript"] });
  else if (t === "input_audio_buffer.speech_started") wsSendJson(socket, { type: "interrupted" });
  else if (t === "response.done") wsSendJson(socket, { type: "turn_complete" });
  else if (t === "error") {
    const err = m["error"] as { message?: string } | undefined;
    wsSendJson(socket, {
      type: "error",
      message: err?.message || "OpenAI Realtime connection error.",
    });
  }
}

function forwardGeminiEvent(socket: LiveSocket, m: Record<string, unknown>) {
  if (m["setupComplete"]) return wsSendJson(socket, { type: "ready" });
  const sc = m["serverContent"] as
    | {
        interrupted?: boolean;
        turnComplete?: boolean;
        inputTranscription?: { text?: string };
        outputTranscription?: { text?: string };
        modelTurn?: { parts?: Array<{ inlineData?: { data?: string } }> };
      }
    | undefined;
  if (!sc) return;
  if (sc.interrupted) wsSendJson(socket, { type: "interrupted" });
  if (sc.inputTranscription?.text)
    wsSendJson(socket, { type: "user_transcript", text: sc.inputTranscription.text });
  if (sc.outputTranscription?.text)
    wsSendJson(socket, { type: "assistant_transcript", text: sc.outputTranscription.text });
  for (const part of sc.modelTurn?.parts ?? []) {
    if (part.inlineData?.data) wsSendJson(socket, { type: "audio", data: part.inlineData.data });
  }
  if (sc.turnComplete) wsSendJson(socket, { type: "turn_complete" });
}

function buildClientPayload(
  s: LiveVoiceSession,
  p: { type?: string; data?: string; text?: string },
): string | null {
  if (s.provider === "openai-realtime") {
    if (p.type === "audio" && typeof p.data === "string")
      return JSON.stringify({ type: "input_audio_buffer.append", audio: p.data });
    if (p.type === "greet") {
      return JSON.stringify({
        type: "response.create",
        response: {
          instructions: `Greet the user briefly in one short sentence in ${s.language} as ${s.agentName}.`,
        },
      });
    }
    return null;
  }
  if (p.type === "audio" && typeof p.data === "string") {
    return JSON.stringify({
      realtimeInput: { mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: p.data }] },
    });
  }
  if (p.type === "greet" || (p.type === "text" && typeof p.text === "string")) {
    const text =
      p.type === "greet"
        ? `Greet the user in one short natural sentence in ${s.language} as ${s.agentName} and ask how you can help.`
        : (p.text ?? "").slice(0, 1000);
    return JSON.stringify({
      clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: true },
    });
  }
  return null;
}

async function resolveUpstreamSpec(
  provider: VoiceProvider,
  env: Record<string, string>,
  cfg: { spokenPrompt: string; speaker: string; model?: string | undefined },
  session: LiveVoiceSession,
  socket: LiveSocket,
) {
  if (provider === "openai-realtime") {
    const apiKey = env["OPENAI_API_KEY"]?.trim();
    if (!apiKey) {
      wsSendJson(socket, {
        type: "error",
        message:
          "Missing OPENAI_API_KEY in Project Environment. Add OPENAI_API_KEY in Project → Environment to use OpenAI Realtime voice.",
      });
      return null;
    }
    const model = resolveVoiceModelId(
      env["OPENAI_REALTIME_MODEL"] || cfg.model,
      DEFAULT_OPENAI_REALTIME_MODEL,
      "OPENAI_REALTIME_MODEL",
    );
    return {
      upstream: openUpstreamWebSocket(
        `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`,
        { Authorization: `Bearer ${apiKey}`, "OpenAI-Beta": "realtime=v1" },
      ),
      setupPayload: JSON.stringify({
        type: "session.update",
        session: {
          modalities: ["audio", "text"],
          instructions: cfg.spokenPrompt,
          voice: cfg.speaker.toLowerCase(),
          input_audio_format: "pcm16",
          output_audio_format: "pcm16",
          input_audio_transcription: { model: "whisper-1" },
          turn_detection: { type: "server_vad", silence_duration_ms: 350 },
        },
      }),
      readyOnOpen: true,
      errorMessage: "OpenAI Realtime connection failed.",
    };
  }

  const saJson = env["GOOGLE_SERVICE_ACCOUNT_JSON"]?.trim();
  const geminiKey = env["GOOGLE_GENERATIVE_AI_API_KEY"]?.trim() || env["GEMINI_API_KEY"]?.trim();
  let upstream: WebSocket;
  let modelPath: string;
  if (saJson) {
    const region = resolveVertexVoiceRegion(env["VERTEX_VOICE_REGION"]);
    const model = resolveVoiceModelId(
      env["VERTEX_VOICE_MODEL"] || env["GEMINI_LIVE_MODEL"] || cfg.model,
      DEFAULT_VERTEX_VOICE_MODEL,
      "VERTEX_VOICE_MODEL",
    );
    const { token, projectId } = await exchangeGoogleServiceAccountToken(
      saJson,
      AbortSignal.timeout(12_000),
    );
    if (session.closed) return null;
    const gcp =
      env["GOOGLE_CLOUD_PROJECT"]?.trim() ||
      env["VERTEX_PROJECT_ID"]?.trim() ||
      env["AI_ASSISTANT_PROJECT_ID"]?.trim() ||
      projectId;
    modelPath = `projects/${gcp}/locations/${region}/publishers/google/models/${model}`;
    upstream = openUpstreamWebSocket(
      `wss://${region}-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`,
      { Authorization: `Bearer ${token}` },
    );
  } else if (geminiKey) {
    const model = resolveVoiceModelId(
      env["GEMINI_LIVE_MODEL"] || cfg.model,
      DEFAULT_GEMINI_LIVE_MODEL,
      "GEMINI_LIVE_MODEL",
    );
    modelPath = `models/${model}`;
    upstream = openUpstreamWebSocket(
      `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(geminiKey)}`,
    );
  } else {
    wsSendJson(socket, {
      type: "error",
      message:
        "Missing Google Gemini Live credentials in Project Environment. Add GOOGLE_SERVICE_ACCOUNT_JSON or GOOGLE_GENERATIVE_AI_API_KEY in Project → Environment to use Gemini Live voice.",
    });
    return null;
  }

  return {
    upstream,
    setupPayload: JSON.stringify({
      setup: {
        model: modelPath,
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cfg.speaker } } },
          thinkingConfig: { thinkingBudget: 0 },
        },
        systemInstruction: { parts: [{ text: cfg.spokenPrompt }] },
        realtimeInputConfig: {
          automaticActivityDetection: {
            disabled: false,
            endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
            silenceDurationMs: 280,
          },
        },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
      },
    }),
    readyOnOpen: false,
    errorMessage: "Gemini Live connection interrupted.",
  };
}

const deny = (status: number, error: string) => ({ ok: false as const, status, error });

export function createAgentVoiceLiveHandler(deps: AgentVoiceLiveDeps) {
  const reg = createVoiceSessionRegistry<AgentVoiceLiveSocketData, LiveVoiceSession>();
  const closeSession = (socket: LiveSocket, reason = "closed", code = 1000) =>
    reg.close(socket, { code, reason });

  const bumpIdle = (socket: LiveSocket, sess: LiveVoiceSession) => {
    sess.lastActivityAt = Date.now();
    sess.setTimer("idle", IDLE_TIMEOUT_MS, () => closeSession(socket, "idle_timeout"));
  };

  async function bootstrap(socket: LiveSocket, sess: LiveVoiceSession) {
    const { projectID, agentID } = socket.data;
    const [agent] = await deps.database.db
      .select({
        name: projectAgent.name,
        instructions: projectAgent.instructions,
        capabilities: projectAgent.capabilities,
      })
      .from(projectAgent)
      .where(and(eq(projectAgent.projectId, projectID), eq(projectAgent.id, agentID)))
      .limit(1);
    if (sess.closed) return;
    const voice = agent ? normalizeProjectAgentCapabilities(agent.capabilities).voice : null;
    if (!agent || voice?.mode !== "realtime") {
      wsSendJson(socket, { type: "error", message: "Realtime voice is disabled." });
      return closeSession(socket);
    }
    const provider: VoiceProvider =
      voice.provider === "openai-realtime" ? "openai-realtime" : "google-gemini-live";
    const speaker = voice.speaker?.trim() || (provider === "openai-realtime" ? "shimmer" : "Aoede");
    const language = voice.language?.trim() || "en-US";
    const spokenPrompt = [
      agent.instructions?.trim() || `You are ${agent.name}, a helpful voice assistant.`,
      `Respond naturally in ${language} in 1 to 3 concise spoken sentences. Avoid markdown lists or raw URLs.`,
    ].join("\n\n");
    sess.provider = provider;
    sess.agentName = agent.name;
    sess.language = language;
    bumpIdle(socket, sess);
    sess.setTimer("max", MAX_SESSION_MS, () => closeSession(socket, "max_duration"));

    const env = await readProjectEnvMap(deps, projectID);
    if (sess.closed) return;
    const spec = await resolveUpstreamSpec(
      provider,
      env,
      { spokenPrompt, speaker, model: voice.model },
      sess,
      socket,
    );
    if (!spec || sess.closed) return closeSession(socket);

    const { upstream } = spec;
    sess.upstream = upstream;
    upstream.onopen = () => {
      if (sess.closed) return upstream.close();
      upstream.send(spec.setupPayload);
      if (spec.readyOnOpen) wsSendJson(socket, { type: "ready" });
    };
    upstream.onmessage = async (ev) => {
      if (sess.closed) return;
      try {
        const msg = JSON.parse(await decodeWsText(ev.data)) as Record<string, unknown>;
        if (provider === "openai-realtime") forwardOpenAiEvent(socket, msg);
        else forwardGeminiEvent(socket, msg);
      } catch {
        /* ignore malformed upstream frame */
      }
    };
    upstream.onerror = () => {
      wsSendJson(socket, { type: "error", message: spec.errorMessage });
      closeSession(socket);
    };
    upstream.onclose = () => closeSession(socket);
  }

  return {
    async authorizeUpgrade(
      userID: string,
      projectID: string,
      agentID: string,
    ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
      if (!userID) return deny(401, "Authentication required.");
      try {
        const auth = await deps.database.client.begin((sql) =>
          projectAccessIn(sql, userID, projectID),
        );
        if (!auth || (!auth.develop && !auth.manage))
          return deny(
            403,
            "Developer or Project Manager permission is required for live voice sessions.",
          );
        const [agent] = await deps.database.db
          .select({ id: projectAgent.id, capabilities: projectAgent.capabilities })
          .from(projectAgent)
          .where(and(eq(projectAgent.projectId, projectID), eq(projectAgent.id, agentID)))
          .limit(1);
        if (!agent) return deny(404, "Agent not found.");
        if (normalizeProjectAgentCapabilities(agent.capabilities).voice?.mode !== "realtime")
          return deny(403, "Realtime voice is not enabled on this agent.");
        if (reg.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS)
          return deny(429, "Live voice capacity reached. Try again shortly.");
        if (reg.countByUser(userID) >= MAX_AGENT_VOICE_SESSIONS_PER_USER) {
          return deny(
            429,
            `At most ${MAX_AGENT_VOICE_SESSIONS_PER_USER} concurrent live voice sessions are allowed per user.`,
          );
        }
        return { ok: true };
      } catch (cause) {
        if (cause instanceof CommandError) return deny(cause.status, cause.message);
        throw cause;
      }
    },

    open(socket: LiveSocket) {
      if (
        reg.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS ||
        reg.countByUser(socket.data.userID) >= MAX_AGENT_VOICE_SESSIONS_PER_USER
      ) {
        wsSendJson(socket, { type: "error", message: "Too many active live voice sessions." });
        return wsSafeClose(socket, 1008, "too_many_sessions");
      }
      const sess = reg.attach(socket, {
        provider: "google-gemini-live",
        agentName: "",
        language: "en-US",
      });
      void bootstrap(socket, sess).catch((cause) => {
        if (sess.closed) return;
        wsSendJson(socket, {
          type: "error",
          message: cause instanceof Error ? cause.message : "Unable to start live voice session.",
        });
        closeSession(socket);
      });
    },

    message(socket: LiveSocket, rawMessage: string | Buffer<ArrayBuffer>) {
      const sess = reg.get(socket);
      if (!sess || sess.closed) return;
      bumpIdle(socket, sess);
      const len =
        typeof rawMessage === "string" ? Buffer.byteLength(rawMessage) : rawMessage.byteLength;
      if (len > MAX_CLIENT_MESSAGE_BYTES) return closeSession(socket, "frame_too_large");
      if (!sess.upstream || sess.upstream.readyState !== WebSocket.OPEN) return;
      try {
        const text = typeof rawMessage === "string" ? rawMessage : rawMessage.toString("utf8");
        const payload = buildClientPayload(sess, JSON.parse(text));
        if (payload) sess.upstream.send(payload);
      } catch {
        /* ignore malformed client JSON */
      }
    },

    close: (socket: LiveSocket) => closeSession(socket),
    revokeUser: (userID: string) => reg.revokeUser(userID),
    sweep: (isAuthorized?: (data: AgentVoiceLiveSocketData) => Promise<boolean> | boolean) => {
      const now = Date.now();
      return reg.sweep(
        isAuthorized,
        (s) =>
          !s ||
          s.closed ||
          now - s.lastActivityAt >= IDLE_TIMEOUT_MS ||
          now - s.createdAt >= MAX_SESSION_MS,
      );
    },
  };
}
