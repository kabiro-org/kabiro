import { z } from "zod";
import { json, readBoundedJSON } from "../../platform/server/http";
import { CommandError, plainErrorMessage } from "../../shared/command-error";
import type { createProjectAgentsController } from "./controller";

const STREAM_PATH =
  /^\/api\/project-agents\/([0-9a-f-]{36})\/agents\/([a-z0-9][a-z0-9-]{0,79})\/chat\/stream$/;

export function createProjectAgentRoutes(
  controller: ReturnType<typeof createProjectAgentsController>,
) {
  return async (request: Request, userID: string): Promise<Response | undefined> => {
    const url = new URL(request.url);
    const match = STREAM_PATH.exec(url.pathname);
    if (!match || request.method !== "POST") return undefined;

    const projectID = match[1];
    const agentSlug = match[2];
    if (!projectID || !agentSlug || !z.uuid().safeParse(projectID).success) {
      return json({ error: "Invalid project ID." }, 400);
    }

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
          const result = await controller.chat(userID, projectID, agentSlug, body as never, {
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
