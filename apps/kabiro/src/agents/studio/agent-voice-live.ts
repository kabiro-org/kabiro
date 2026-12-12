import { createSign } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { and, desc, eq } from "drizzle-orm";
import type { createDatabase, DatabaseTransaction } from "#db/client";
import { projectAgent, projectEnvironment } from "#db/schema";
import { normalizeProjectAgentCapabilities } from "#domain/project-agents";
import { projectAccessIn } from "../../platform/access/authority";
import { CommandError } from "../../shared/command-error";
import type { ResolvedModelConnection } from "../models/inference-contracts";

export type AgentVoiceLiveSocketData = {
  kind: "agent-voice-live";
  userID: string;
  sessionID: string;
  projectID: string;
  agentID: string;
};

type EnvironmentSecretReader = {
  readonly configured: boolean;
  read(
    key: string,
  ): Promise<{ bundle: { variables: Array<{ name: string; value: string }> } } | undefined>;
};

type ModelConnectionReader = {
  reference(
    role: "planning" | "build",
    sql: DatabaseTransaction,
  ): Promise<{ connectionID: string; version: number } | undefined>;
  resolve(connectionID: string, version: number): Promise<ResolvedModelConnection | undefined>;
};

type AgentVoiceLiveDeps = {
  database: ReturnType<typeof createDatabase>;
  environmentSecrets?: EnvironmentSecretReader | undefined;
  modelConnections?: ModelConnectionReader | undefined;
};

type VoiceProvider = "google-gemini-live" | "openai-realtime";

type LiveVoiceSession = {
  upstream?: WebSocket | undefined;
  provider: VoiceProvider;
  agentName: string;
  language: string;
  createdAt: number;
  lastActivityAt: number;
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  maxTimer?: ReturnType<typeof setTimeout> | undefined;
  closed: boolean;
};

const MAX_CLIENT_MESSAGE_BYTES = 128 * 1024;
const IDLE_TIMEOUT_MS = 90_000;
const MAX_SESSION_MS = 10 * 60_000;
export const MAX_AGENT_VOICE_SESSIONS_PER_USER = 2;
export const MAX_AGENT_VOICE_GLOBAL_SESSIONS = 32;
const GOOGLE_OAUTH_TOKEN_URI = "https://oauth2.googleapis.com/token";
const VERTEX_VOICE_REGION_PATTERN = /^[a-z]+-[a-z]+\d+$/;
const VOICE_MODEL_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,120}$/;
export const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-4o-realtime-preview";
export const DEFAULT_VERTEX_VOICE_MODEL = "gemini-live-2.5-flash-native-audio";
export const DEFAULT_GEMINI_LIVE_MODEL = "gemini-2.5-flash-native-audio-preview-09-2025";

export function resolveVoiceModelId(
  rawModel: string | undefined,
  fallback: string,
  envKey: string,
): string {
  const trimmed = rawModel?.trim();
  if (!trimmed) return fallback;
  if (!VOICE_MODEL_ID_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid ${envKey} "${trimmed}". Expected a model identifier without spaces or URL characters.`,
    );
  }
  return trimmed;
}

export function resolveVertexVoiceRegion(rawRegion: string | undefined): string {
  const trimmed = rawRegion?.trim();
  if (!trimmed) return "europe-west4";
  if (!VERTEX_VOICE_REGION_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid VERTEX_VOICE_REGION "${trimmed}". Expected a GCP region such as "europe-west4" or "us-central1".`,
    );
  }
  return trimmed;
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

/**
 * Exchanges a GCP Service Account JSON key for an OAuth2 Bearer access token
 * using standard Node crypto (RS256 JWT assertion) with zero external dependencies.
 */
export async function exchangeGoogleServiceAccountToken(
  serviceAccountJson: string,
  signal: AbortSignal,
): Promise<{ token: string; projectId: string }> {
  const parsed = JSON.parse(serviceAccountJson) as {
    client_email?: string;
    private_key?: string;
    token_uri?: unknown;
    project_id?: string;
  };
  if (!parsed.client_email || !parsed.private_key) {
    throw new Error("Invalid Google service account JSON.");
  }
  if (parsed.token_uri !== undefined && typeof parsed.token_uri !== "string") {
    throw new Error("Invalid Google service account token_uri.");
  }
  const tokenUri = parsed.token_uri?.trim() || GOOGLE_OAUTH_TOKEN_URI;
  if (tokenUri !== GOOGLE_OAUTH_TOKEN_URI) {
    throw new Error(
      `Untrusted Google service account token_uri: only ${GOOGLE_OAUTH_TOKEN_URI} is allowed.`,
    );
  }
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(
    JSON.stringify({
      iss: parsed.client_email,
      scope: "https://www.googleapis.com/auth/cloud-platform",
      aud: tokenUri,
      iat: now,
      exp: now + 3600,
    }),
  );
  const signer = createSign("RSA-SHA256");
  signer.update(`${header}.${claim}`);
  const assertion = `${header}.${claim}.${base64Url(signer.sign(parsed.private_key))}`;

  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
    signal,
  });
  if (!res.ok) throw new Error("Google service account token exchange failed.");
  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) throw new Error("Missing access_token in Google OAuth response.");
  return { token: data.access_token, projectId: parsed.project_id || "" };
}

async function readProjectEnvMap(
  deps: AgentVoiceLiveDeps,
  projectID: string,
): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  if (!deps.environmentSecrets?.configured) return env;
  const rows = await deps.database.db
    .select({
      secretKey: projectEnvironment.secretKey,
      environment: projectEnvironment.environment,
    })
    .from(projectEnvironment)
    .where(eq(projectEnvironment.projectId, projectID))
    .orderBy(desc(projectEnvironment.updatedAt))
    .limit(4);

  const ordered = [
    ...rows.filter((r) => r.environment === "development"),
    ...rows.filter((r) => r.environment !== "development"),
  ];
  for (const row of ordered) {
    if (!row.secretKey) continue;
    const stored = await deps.environmentSecrets.read(row.secretKey).catch(() => undefined);
    for (const variable of stored?.bundle.variables ?? []) {
      if (variable.name && typeof variable.value === "string" && !(variable.name in env)) {
        env[variable.name] = variable.value;
      }
    }
  }
  return env;
}

function sendJson(socket: ServerWebSocket<AgentVoiceLiveSocketData>, payload: unknown) {
  try {
    socket.send(JSON.stringify(payload));
  } catch {
    /* socket already closed */
  }
}

function forwardOpenAiEvent(socket: ServerWebSocket<AgentVoiceLiveSocketData>, raw: string): void {
  const msg = JSON.parse(raw) as {
    type?: string;
    delta?: string;
    transcript?: string;
    error?: { message?: string };
  };
  if (msg.type === "response.audio.delta" && msg.delta) {
    sendJson(socket, { type: "audio", data: msg.delta });
  } else if (msg.type === "response.audio_transcript.delta" && msg.delta) {
    sendJson(socket, { type: "assistant_transcript", text: msg.delta });
  } else if (
    msg.type === "conversation.item.input_audio_transcription.completed" &&
    msg.transcript
  ) {
    sendJson(socket, { type: "user_transcript", text: msg.transcript });
  } else if (msg.type === "input_audio_buffer.speech_started") {
    sendJson(socket, { type: "interrupted" });
  } else if (msg.type === "response.done") {
    sendJson(socket, { type: "turn_complete" });
  } else if (msg.type === "error") {
    sendJson(socket, {
      type: "error",
      message: msg.error?.message || "OpenAI Realtime connection error.",
    });
  }
}

function forwardGeminiEvent(socket: ServerWebSocket<AgentVoiceLiveSocketData>, raw: string): void {
  const msg = JSON.parse(raw) as {
    setupComplete?: unknown;
    serverContent?: {
      interrupted?: boolean;
      turnComplete?: boolean;
      inputTranscription?: { text?: string };
      outputTranscription?: { text?: string };
      modelTurn?: { parts?: Array<{ inlineData?: { data?: string } }> };
    };
  };
  if (msg.setupComplete) {
    sendJson(socket, { type: "ready" });
    return;
  }
  const sc = msg.serverContent;
  if (!sc) return;
  if (sc.interrupted) sendJson(socket, { type: "interrupted" });
  if (sc.inputTranscription?.text) {
    sendJson(socket, { type: "user_transcript", text: sc.inputTranscription.text });
  }
  if (sc.outputTranscription?.text) {
    sendJson(socket, { type: "assistant_transcript", text: sc.outputTranscription.text });
  }
  for (const part of sc.modelTurn?.parts ?? []) {
    if (part.inlineData?.data) sendJson(socket, { type: "audio", data: part.inlineData.data });
  }
  if (sc.turnComplete) sendJson(socket, { type: "turn_complete" });
}

async function decodeWsData(data: unknown): Promise<string> {
  if (typeof data === "string") return data;
  if (data instanceof Blob) return data.text();
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

function buildClientForwardPayload(
  session: LiveVoiceSession,
  parsed: { type?: string; data?: string; text?: string },
): string | null {
  if (session.provider === "openai-realtime") {
    if (parsed.type === "audio" && typeof parsed.data === "string") {
      return JSON.stringify({ type: "input_audio_buffer.append", audio: parsed.data });
    }
    if (parsed.type === "greet") {
      return JSON.stringify({
        type: "response.create",
        response: {
          instructions: `Greet the user briefly in one short sentence in ${session.language} as ${session.agentName}.`,
        },
      });
    }
    return null;
  }
  if (parsed.type === "audio" && typeof parsed.data === "string") {
    return JSON.stringify({
      realtimeInput: { mediaChunks: [{ mimeType: "audio/pcm;rate=16000", data: parsed.data }] },
    });
  }
  if (parsed.type === "greet") {
    return JSON.stringify({
      clientContent: {
        turns: [
          {
            role: "user",
            parts: [
              {
                text: `Greet the user in one short natural sentence in ${session.language} as ${session.agentName} and ask how you can help.`,
              },
            ],
          },
        ],
        turnComplete: true,
      },
    });
  }
  if (parsed.type === "text" && typeof parsed.text === "string") {
    return JSON.stringify({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: parsed.text.slice(0, 1000) }] }],
        turnComplete: true,
      },
    });
  }
  return null;
}

async function connectOpenAiUpstream(
  projectEnv: Record<string, string>,
  config: { spokenPrompt: string; speaker: string; model?: string | undefined },
  socket: ServerWebSocket<AgentVoiceLiveSocketData>,
  session: LiveVoiceSession,
  onClose: () => void,
): Promise<boolean> {
  const apiKey = projectEnv["OPENAI_API_KEY"]?.trim();
  if (session.closed) return false;
  if (!apiKey) {
    sendJson(socket, {
      type: "error",
      message:
        "Missing OPENAI_API_KEY in Project Environment. Add OPENAI_API_KEY in Project → Environment to use OpenAI Realtime voice.",
    });
    return false;
  }
  const model = resolveVoiceModelId(
    projectEnv["OPENAI_REALTIME_MODEL"] || config.model,
    DEFAULT_OPENAI_REALTIME_MODEL,
    "OPENAI_REALTIME_MODEL",
  );
  const upstream = new WebSocket(
    `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`,
    {
      headers: { Authorization: `Bearer ${apiKey}`, "OpenAI-Beta": "realtime=v1" },
    } as unknown as string[],
  );
  session.upstream = upstream;
  upstream.onopen = () => {
    if (session.closed) {
      upstream.close();
      return;
    }
    upstream.send(
      JSON.stringify({
        type: "session.update",
        session: {
          modalities: ["audio", "text"],
          instructions: config.spokenPrompt,
          voice: config.speaker.toLowerCase(),
          input_audio_format: "pcm16",
          output_audio_format: "pcm16",
          input_audio_transcription: { model: "whisper-1" },
          turn_detection: { type: "server_vad", silence_duration_ms: 350 },
        },
      }),
    );
    sendJson(socket, { type: "ready" });
  };
  upstream.onmessage = (ev) => {
    if (session.closed) return;
    try {
      forwardOpenAiEvent(socket, String(ev.data));
    } catch {
      /* ignore malformed frame */
    }
  };
  upstream.onerror = () => {
    sendJson(socket, { type: "error", message: "OpenAI Realtime connection failed." });
    onClose();
  };
  upstream.onclose = onClose;
  return true;
}

async function connectGeminiUpstream(
  projectEnv: Record<string, string>,
  config: { spokenPrompt: string; speaker: string; model?: string | undefined },
  socket: ServerWebSocket<AgentVoiceLiveSocketData>,
  session: LiveVoiceSession,
  onClose: () => void,
): Promise<boolean> {
  const saJson = projectEnv["GOOGLE_SERVICE_ACCOUNT_JSON"]?.trim();
  const geminiKey =
    projectEnv["GOOGLE_GENERATIVE_AI_API_KEY"]?.trim() || projectEnv["GEMINI_API_KEY"]?.trim();
  if (session.closed) return false;

  let upstream: WebSocket;
  let modelPath: string;
  if (saJson) {
    const region = resolveVertexVoiceRegion(projectEnv["VERTEX_VOICE_REGION"]);
    const model = resolveVoiceModelId(
      projectEnv["VERTEX_VOICE_MODEL"] || projectEnv["GEMINI_LIVE_MODEL"] || config.model,
      DEFAULT_VERTEX_VOICE_MODEL,
      "VERTEX_VOICE_MODEL",
    );
    const { token, projectId } = await exchangeGoogleServiceAccountToken(
      saJson,
      AbortSignal.timeout(12_000),
    );
    if (session.closed) return false;
    const gcpProject =
      projectEnv["GOOGLE_CLOUD_PROJECT"]?.trim() ||
      projectEnv["VERTEX_PROJECT_ID"]?.trim() ||
      projectEnv["AI_ASSISTANT_PROJECT_ID"]?.trim() ||
      projectId;
    modelPath = `projects/${gcpProject}/locations/${region}/publishers/google/models/${model}`;
    upstream = new WebSocket(
      `wss://${region}-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1.LlmBidiService/BidiGenerateContent`,
      { headers: { Authorization: `Bearer ${token}` } } as unknown as string[],
    );
  } else if (geminiKey) {
    const model = resolveVoiceModelId(
      projectEnv["GEMINI_LIVE_MODEL"] || config.model,
      DEFAULT_GEMINI_LIVE_MODEL,
      "GEMINI_LIVE_MODEL",
    );
    modelPath = `models/${model}`;
    upstream = new WebSocket(
      `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${encodeURIComponent(geminiKey)}`,
    );
  } else {
    sendJson(socket, {
      type: "error",
      message:
        "Missing Google Gemini Live credentials in Project Environment. Add GOOGLE_SERVICE_ACCOUNT_JSON or GOOGLE_GENERATIVE_AI_API_KEY in Project → Environment to use Gemini Live voice.",
    });
    return false;
  }

  session.upstream = upstream;
  upstream.onopen = () => {
    if (session.closed) {
      upstream.close();
      return;
    }
    upstream.send(
      JSON.stringify({
        setup: {
          model: modelPath,
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: config.speaker } } },
            thinkingConfig: { thinkingBudget: 0 },
          },
          systemInstruction: { parts: [{ text: config.spokenPrompt }] },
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
    );
  };
  upstream.onmessage = async (ev) => {
    if (session.closed) return;
    try {
      forwardGeminiEvent(socket, await decodeWsData(ev.data));
    } catch {
      /* ignore malformed frame */
    }
  };
  upstream.onerror = () => {
    sendJson(socket, { type: "error", message: "Gemini Live connection interrupted." });
    onClose();
  };
  upstream.onclose = onClose;
  return true;
}

export function createAgentVoiceLiveHandler(deps: AgentVoiceLiveDeps) {
  const sessions = new WeakMap<ServerWebSocket<AgentVoiceLiveSocketData>, LiveVoiceSession>();
  const activeSockets = new Set<ServerWebSocket<AgentVoiceLiveSocketData>>();

  function countUserSessions(userID: string): number {
    let count = 0;
    for (const socket of activeSockets) {
      if (socket.data.userID === userID) count += 1;
    }
    return count;
  }

  function closeSession(
    socket: ServerWebSocket<AgentVoiceLiveSocketData>,
    reason?: string,
    code = 1000,
  ) {
    activeSockets.delete(socket);
    const session = sessions.get(socket);
    if (session) {
      if (session.closed) return;
      session.closed = true;
      if (session.idleTimer) clearTimeout(session.idleTimer);
      if (session.maxTimer) clearTimeout(session.maxTimer);
      try {
        session.upstream?.close();
      } catch {
        /* ignore */
      }
      sessions.delete(socket);
    }
    try {
      socket.close(code, reason || "closed");
    } catch {
      /* ignore */
    }
  }

  function bumpIdle(socket: ServerWebSocket<AgentVoiceLiveSocketData>, session: LiveVoiceSession) {
    session.lastActivityAt = Date.now();
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => closeSession(socket, "idle_timeout"), IDLE_TIMEOUT_MS);
  }

  function revokeUser(userID: string) {
    for (const socket of [...activeSockets]) {
      if (socket.data.userID === userID) {
        closeSession(socket, "Session access revoked", 1008);
      }
    }
  }

  async function sweep(
    isAuthorized?: (data: AgentVoiceLiveSocketData) => Promise<boolean> | boolean,
  ): Promise<void> {
    const now = Date.now();
    for (const socket of [...activeSockets]) {
      if (!activeSockets.has(socket)) continue;
      const session = sessions.get(socket);
      if (
        !session ||
        session.closed ||
        now - session.lastActivityAt >= IDLE_TIMEOUT_MS ||
        now - session.createdAt >= MAX_SESSION_MS
      ) {
        closeSession(socket, "stale_session", 1000);
        continue;
      }
      if (isAuthorized && !(await isAuthorized(socket.data))) {
        if (!activeSockets.has(socket)) continue;
        closeSession(socket, "Session access revoked", 1008);
      }
    }
  }

  async function bootstrapSession(
    socket: ServerWebSocket<AgentVoiceLiveSocketData>,
    session: LiveVoiceSession,
  ) {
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
    if (session.closed) return;
    const voice = agent ? normalizeProjectAgentCapabilities(agent.capabilities).voice : null;
    if (!agent || voice?.mode !== "realtime") {
      sendJson(socket, { type: "error", message: "Realtime voice is disabled." });
      closeSession(socket);
      return;
    }

    const provider: VoiceProvider =
      voice.provider === "openai-realtime" ? "openai-realtime" : "google-gemini-live";
    const speaker = voice.speaker?.trim() || (provider === "openai-realtime" ? "shimmer" : "Aoede");
    const language = voice.language?.trim() || "en-US";
    const spokenPrompt = [
      agent.instructions?.trim() || `You are ${agent.name}, a helpful voice assistant.`,
      `Respond naturally in ${language} in 1 to 3 concise spoken sentences. Avoid markdown lists or raw URLs.`,
    ].join("\n\n");

    session.provider = provider;
    session.agentName = agent.name;
    session.language = language;
    bumpIdle(socket, session);
    session.maxTimer = setTimeout(() => closeSession(socket, "max_duration"), MAX_SESSION_MS);

    const projectEnv = await readProjectEnvMap(deps, projectID);
    if (session.closed) return;
    const ok =
      provider === "openai-realtime"
        ? await connectOpenAiUpstream(
            projectEnv,
            { spokenPrompt, speaker, model: voice.model },
            socket,
            session,
            () => closeSession(socket),
          )
        : await connectGeminiUpstream(
            projectEnv,
            { spokenPrompt, speaker, model: voice.model },
            socket,
            session,
            () => closeSession(socket),
          );
    if (!ok) closeSession(socket);
  }

  return {
    async authorizeUpgrade(
      userID: string,
      projectID: string,
      agentID: string,
    ): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
      if (!userID) {
        return { ok: false, status: 401, error: "Authentication required." };
      }
      try {
        const authority = await deps.database.client.begin((sql) =>
          projectAccessIn(sql, userID, projectID),
        );
        if (!authority || (!authority.develop && !authority.manage)) {
          return {
            ok: false,
            status: 403,
            error: "Developer or Project Manager permission is required for live voice sessions.",
          };
        }
        const [agent] = await deps.database.db
          .select({ id: projectAgent.id, capabilities: projectAgent.capabilities })
          .from(projectAgent)
          .where(and(eq(projectAgent.projectId, projectID), eq(projectAgent.id, agentID)))
          .limit(1);
        if (!agent) return { ok: false, status: 404, error: "Agent not found." };
        if (normalizeProjectAgentCapabilities(agent.capabilities).voice?.mode !== "realtime") {
          return { ok: false, status: 403, error: "Realtime voice is not enabled on this agent." };
        }
        if (activeSockets.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS) {
          return {
            ok: false,
            status: 429,
            error: "Live voice capacity reached. Try again shortly.",
          };
        }
        if (countUserSessions(userID) >= MAX_AGENT_VOICE_SESSIONS_PER_USER) {
          return {
            ok: false,
            status: 429,
            error: `At most ${MAX_AGENT_VOICE_SESSIONS_PER_USER} concurrent live voice sessions are allowed per user.`,
          };
        }
        return { ok: true };
      } catch (cause) {
        if (cause instanceof CommandError) {
          return { ok: false, status: cause.status, error: cause.message };
        }
        throw cause;
      }
    },

    open(socket: ServerWebSocket<AgentVoiceLiveSocketData>) {
      if (
        activeSockets.size >= MAX_AGENT_VOICE_GLOBAL_SESSIONS ||
        countUserSessions(socket.data.userID) >= MAX_AGENT_VOICE_SESSIONS_PER_USER
      ) {
        sendJson(socket, { type: "error", message: "Too many active live voice sessions." });
        try {
          socket.close(1008, "too_many_sessions");
        } catch {
          /* ignore */
        }
        return;
      }
      const now = Date.now();
      const placeholder: LiveVoiceSession = {
        provider: "google-gemini-live",
        agentName: "",
        language: "en-US",
        createdAt: now,
        lastActivityAt: now,
        closed: false,
      };
      activeSockets.add(socket);
      sessions.set(socket, placeholder);
      void bootstrapSession(socket, placeholder).catch((cause) => {
        if (placeholder.closed) return;
        sendJson(socket, {
          type: "error",
          message: cause instanceof Error ? cause.message : "Unable to start live voice session.",
        });
        closeSession(socket);
      });
    },

    message(
      socket: ServerWebSocket<AgentVoiceLiveSocketData>,
      rawMessage: string | Buffer<ArrayBuffer>,
    ) {
      const session = sessions.get(socket);
      if (!session || session.closed) return;
      bumpIdle(socket, session);
      const byteLen =
        typeof rawMessage === "string" ? Buffer.byteLength(rawMessage) : rawMessage.byteLength;
      if (byteLen > MAX_CLIENT_MESSAGE_BYTES) {
        closeSession(socket, "frame_too_large");
        return;
      }
      if (!session.upstream || session.upstream.readyState !== WebSocket.OPEN) return;
      try {
        const text = typeof rawMessage === "string" ? rawMessage : rawMessage.toString("utf8");
        const payload = buildClientForwardPayload(session, JSON.parse(text));
        if (payload) session.upstream.send(payload);
      } catch {
        /* ignore malformed client JSON */
      }
    },

    close(socket: ServerWebSocket<AgentVoiceLiveSocketData>) {
      closeSession(socket);
    },

    revokeUser,
    sweep,
  };
}
