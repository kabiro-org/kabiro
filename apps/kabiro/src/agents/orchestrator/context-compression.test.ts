import { afterEach, expect, test } from "bun:test";
import type { ConversationEntry } from "../conversations/store";
import { createMastraRuntime } from "../mastra/api";
import { compressOmittedBackground } from "./context-compression";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

const bgEntry = (ordinal: number, body: string): ConversationEntry => ({
  id: crypto.randomUUID(),
  ordinal,
  kind: "agent-message",
  actor: "project-agent",
  mode: "plan",
  body,
  payload: {},
  citations: [{ source: "knowledge", id: crypto.randomUUID(), label: `Guide ${ordinal}` }],
  inReplyToEntryId: null,
  requirementRevisionId: null,
  createdAt: "2026-12-03T00:00:00Z",
});

function setup(fetch: () => Response) {
  const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  const runtime = createMastraRuntime({ connectionString: null });
  cleanups.push(
    () => runtime.shutdown(),
    () => srv.stop(true),
  );
  return (omitted: ConversationEntry[]) =>
    compressOmittedBackground({
      omitted,
      modelId: "owned-compress",
      connection: { baseURL: `http://127.0.0.1:${srv.port}/v1`, apiKey: "owned" },
      signal: AbortSignal.timeout(5_000),
      runtime,
    });
}

test("compressOmittedBackground summarizes omitted prose via Mastra and caches by content digest", async () => {
  let requests = 0;
  const compress = setup(() => {
    requests++;
    return Response.json({
      id: "comp-1",
      object: "chat.completion",
      created: 1,
      model: "owned-compress",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content:
              "- Verified Better Auth handles `/api/auth/*` (Guide 1)\n- Open question: passwordless TTL",
          },
          finish_reason: "stop",
        },
      ],
    });
  });
  const omitted = [
    bgEntry(1, "Long investigation of Better Auth routes and session storage."),
    bgEntry(2, "Further notes about passwordless magic link TTL options."),
  ];
  const first = await compress(omitted);
  expect(first).toContain("Better Auth");
  expect(requests).toBe(1);
  expect(await compress(omitted)).toBe(first);
  expect(requests).toBe(1);
});

test("compressOmittedBackground fails open when provider is unavailable", async () => {
  const compress = setup(() => new Response("upstream unavailable", { status: 503 }));
  expect(await compress([bgEntry(1, "Background note")])).toBeUndefined();
});
