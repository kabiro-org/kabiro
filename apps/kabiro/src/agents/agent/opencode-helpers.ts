import { z } from "zod";
import { type TurnUsage, unavailableTurnUsage } from "#domain/usage";
import type { createOpenCodeClient } from "./opencode-adapter";

// Only Kabiro's restricted, turn-bound facades are registered. This is an
// in-memory upstream override, not Project configuration or a generic registry.
const facades = {
  kabiro_browser: {
    timeout: { startup: 10_000, catalog: 10_000, execution: 245_000 },
    failure: "The native Kabiro browser tools did not connect before Build dispatch",
  },
  kabiro_sources: {
    timeout: { startup: 10_000, catalog: 15_000, execution: 35_000 },
    failure: "The admitted MCP source tools did not connect before Build dispatch",
  },
};

async function registerOpenCodeFacade(
  client: ReturnType<typeof createOpenCodeClient>,
  server: keyof typeof facades,
  endpoint: string,
  bearer: string,
) {
  const facade = facades[server];
  await client.experimental.mcp.add(
    {
      server,
      config: {
        type: "remote",
        url: endpoint,
        headers: { Authorization: `Bearer ${bearer}` },
        oauth: false,
        codemode: false,
        protocol: "legacy",
        timeout: facade.timeout,
      },
    },
    { signal: AbortSignal.timeout(30_000) },
  );
  // OpenCode 2.3.2's SessionContext.select calls McpTool.flush before taking its
  // tool snapshot, including on warm sessions. The public API exposes connection
  // status, not registry readiness; a fixed wait cannot establish the latter.
  const servers = await client.mcp.list(undefined, { signal: AbortSignal.timeout(5_000) });
  if (!servers.data.some((entry) => entry.name === server && entry.status.status === "connected"))
    throw new Error(facade.failure);
}

export function connectOpenCodeBrowser(
  client: ReturnType<typeof createOpenCodeClient>,
  endpoint: string,
  bearer: string,
) {
  return registerOpenCodeFacade(client, "kabiro_browser", endpoint, bearer);
}

export function connectOpenCodeSources(
  client: ReturnType<typeof createOpenCodeClient>,
  endpoint: string,
  bearer: string,
) {
  return registerOpenCodeFacade(
    client,
    "kabiro_sources",
    endpoint.replace("/internal/build-browser/", "/internal/mcp/"),
    bearer,
  );
}

// Terminal cleanup may turn a recorded background shell into a synthetic
// error notification which wakes the parent. Never cancel user/unknown work,
// or notifications from shells not durably captured before cleanup.
export async function checkTerminalOpenCodeInbox(
  client: ReturnType<typeof createOpenCodeClient>,
  sessionID: string,
  shells: readonly { id: string; sessionID: string }[],
  cancelOwnedNotifications = false,
) {
  const inbox = await client.session.inbox.list(
    { sessionID },
    { signal: AbortSignal.timeout(5_000) },
  );
  for (const input of inbox) {
    const metadata = input.type === "synthetic" ? input.payload.metadata : undefined;
    if (
      metadata?.["source"] !== "shell" ||
      typeof metadata["shellID"] !== "string" ||
      metadata["jobID"] !== metadata["shellID"] ||
      !["completed", "error", "cancelled"].includes(String(metadata["state"])) ||
      !shells.some((shell) => shell.id === metadata["shellID"] && shell.sessionID === sessionID)
    )
      throw new Error("A newer or unidentified native input prevents terminal cleanup");
  }
  if (cancelOwnedNotifications)
    for (const input of inbox)
      await client.session.inbox.cancel(
        { sessionID, inboxID: input.id },
        { signal: AbortSignal.timeout(5_000) },
      );
}

const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const tokensInput = z.object({
  input: tokenCount,
  output: tokenCount,
  reasoning: tokenCount,
  cache: z.object({ read: tokenCount, write: tokenCount }),
});
type UsageMessage = {
  id: string;
  type: string;
  time: { created: number; completed?: number };
  tokens?: unknown;
};

// Pinned OpenCode messages are newest first. Never use a Session-wide total for a Turn.
export function observeOpenCodeUsage(
  messages: readonly UsageMessage[],
  promptID: string,
): TurnUsage {
  const boundary = messages.findIndex(
    (message) => message.id === promptID && message.type === "user",
  );
  if (boundary < 0) return unavailableTurnUsage();
  const newerInput = messages
    .slice(0, boundary)
    .findLastIndex((message) => message.type === "user");
  const interval = messages.slice(newerInput + 1, boundary);
  // Title and compaction have separate upstream accounting and are not included here.
  const assistants = interval.filter((message) => message.type === "assistant");
  const counts = assistants.flatMap((message) => {
    if (!message.time.completed) return [];
    const parsed = tokensInput.safeParse(message.tokens);
    // OpenCode also initializes usage to zero before any provider observation.
    if (
      !parsed.success ||
      !Object.values(parsed.data.cache)
        .concat(parsed.data.input, parsed.data.output, parsed.data.reasoning)
        .some((value) => value > 0)
    )
      return [];
    return [parsed.data];
  });
  if (!counts.length) return unavailableTurnUsage();
  const sum = (read: (tokens: z.infer<typeof tokensInput>) => number) => {
    const total = counts.reduce((total, tokens) => total + read(tokens), 0);
    return Number.isSafeInteger(total) ? total : null;
  };
  return {
    source: "opencode-provider",
    coverage: counts.length === assistants.length ? "complete" : "partial",
    inputTokens: sum((tokens) => tokens.input),
    outputTokens: sum((tokens) => tokens.output),
    reasoningTokens: sum((tokens) => tokens.reasoning),
    cacheReadTokens: sum((tokens) => tokens.cache.read),
    cacheWriteTokens: sum((tokens) => tokens.cache.write),
    observedAt: new Date().toISOString(),
  };
}
