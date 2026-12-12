import { expect, test } from "bun:test";
import { agentViewSchema } from "./contracts";
import type { AgentProjectedMessage } from "./message-projection";
import { parseRetainedMessages } from "./session-archive";

test("parseRetainedMessages normalizes compact transcript arrays and envelopes while dropping invalid entries", () => {
  const toolMessage: AgentProjectedMessage = {
    id: "msg_1:tool:0",
    role: "tool",
    text: "Read apps/kabiro/src/server.ts",
    at: 2,
    activity: {
      name: "read",
      status: "completed",
      detail: "export function startKabiroServer()",
      navigation: { path: "apps/kabiro/src/server.ts" },
    },
  };
  const valid: AgentProjectedMessage[] = [
    { id: "msg_0", role: "user", text: "Check the server entrypoint", at: 1 },
    toolMessage,
    { id: "msg_1:text:0", role: "assistant", text: "Verified the server entrypoint.", at: 3 },
  ];

  expect(parseRetainedMessages(valid)).toEqual(valid);
  expect(parseRetainedMessages({ messages: valid, messagesAvailable: true })).toEqual(valid);
  expect(
    parseRetainedMessages([
      null,
      { id: "bad", role: "system", text: "ignored", at: 0 },
      { id: "ok", role: "assistant", text: "kept", at: 4 },
    ]),
  ).toEqual([{ id: "ok", role: "assistant", text: "kept", at: 4 }]);

  const overflow = Array.from({ length: 120 }, (_, index) => ({
    id: `m-${index}`,
    role: "assistant" as const,
    text: `Reply ${index}`,
    at: index,
  }));
  const bounded = parseRetainedMessages(overflow);
  expect(bounded).toHaveLength(100);
  expect(bounded[0]?.id).toBe("m-20");
  expect(bounded.at(-1)?.id).toBe("m-119");

  const view = agentViewSchema.parse({
    state: "stopped",
    messages: valid,
    messagesAvailable: true,
    sessionAvailable: true,
    runtimeConnected: false,
    stopPending: false,
    stopId: null,
  });
  expect(view.messages).toHaveLength(3);
  expect("transcriptArchive" in view).toBe(false);
});
