import { z } from "zod";
import { json, readBoundedJSON } from "../../platform/server/http";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import type { createProjectAgentsController } from "./controller";

const STREAM_PATH =
  /^\/api\/project-agents\/([0-9a-f-]{36})\/agents\/([0-9a-f-]{36})\/chat\/stream$/;
const VOICE_SPEAK_PATH =
  /^\/api\/project-agents\/([0-9a-f-]{36})\/agents\/([0-9a-f-]{36})\/voice\/speak$/;

const voiceSpeakRequestSchema = z
  .object({
    text: z.string().trim().min(1).max(1500),
    speaker: z.string().trim().max(80).optional(),
  })
  .strict();

const PRIVATE_NO_STORE_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
} as const;

function voiceSpeakErrorStatus(cause: unknown): number {
  if (!(cause instanceof CommandError)) return 500;
  if (cause.code === "forbidden") return 403;
  if (cause.code === "not-found") return 404;
  return 400;
}

async function handleVoiceSpeakRoute(
  controller: ReturnType<typeof createProjectAgentsController>,
  request: Request,
  userID: string,
  projectID: string,
  agentID: string,
): Promise<Response> {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
  const parsed = await readBoundedJSON(request, { maxBytes: 16 * 1024, timeoutMs: 10_000 });
  if (!parsed.ok) return json({ error: parsed.error }, parsed.status, PRIVATE_NO_STORE_HEADERS);
  const input = voiceSpeakRequestSchema.safeParse(parsed.value);
  if (!input.success) {
    return json({ error: "Invalid voice synthesis request." }, 400, PRIVATE_NO_STORE_HEADERS);
  }
  try {
    const result = await controller.speak(userID, projectID, agentID, input.data);
    return json(result, 200, PRIVATE_NO_STORE_HEADERS);
  } catch (cause) {
    const message =
      cause instanceof CommandError
        ? plainErrorMessage(cause.message, cause.reason)
        : "Voice synthesis failed.";
    return json({ error: message }, voiceSpeakErrorStatus(cause), PRIVATE_NO_STORE_HEADERS);
  }
}

export function createProjectAgentRoutes(
  controller: ReturnType<typeof createProjectAgentsController>,
) {
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const url = new URL(request.url);

    const voiceMatch = VOICE_SPEAK_PATH.exec(url.pathname);
    if (voiceMatch?.[1] && voiceMatch[2]) {
      return handleVoiceSpeakRoute(controller, request, userID, voiceMatch[1], voiceMatch[2]);
    }

    const match = STREAM_PATH.exec(url.pathname);
    if (!match || request.method !== "POST") return undefined;

    const projectID = match[1];
    const agentID = match[2];
    if (!projectID || !agentID) return undefined;

    const parsed = await readBoundedJSON(request, { maxBytes: 256 * 1024, timeoutMs: 15_000 });
    if (!parsed.ok) return json({ error: parsed.error }, parsed.status);
    const body = parsed.value;

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(streamController) {
        const send = (payload: unknown) => {
          try {
            streamController.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            /* Stream may have been cancelled by client. */
          }
        };
        try {
          const result = await controller.chat(userID, projectID, agentID, body as never, {
            signal: request.signal,
            onDelta: (text) => send({ type: "delta", text }),
            onStep: (step) => send({ type: "step", step }),
          });
          send({ type: "done", run: result.run });
        } catch (cause) {
          const message =
            cause instanceof CommandError
              ? plainErrorMessage(cause.message, cause.reason)
              : cause instanceof z.ZodError
                ? "Invalid request. Check the entered values."
                : "Streaming chat failed. Try again.";
          send({ type: "error", message });
        } finally {
          try {
            streamController.close();
          } catch {
            /* Ignore already closed stream. */
          }
        }
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      },
    });
  };
}
