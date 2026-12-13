import { expect, test } from "bun:test";
import { startLeaseRenewal } from "../turn-authority/api";
import {
  captureTerminalOutcome,
  readTerminalOutcome,
  type TerminalInput,
  terminalOutcomeInput,
  validateTerminalMessages,
} from "./turn-lifecycle";

const input: TerminalInput = {
  turnID: "078c949f-0458-4834-9382-a59268aa360c",
  changeID: "378df2cb-67f5-4cf3-b632-0df4df6bc12a",
  attemptID: "18464305-553e-484b-9383-29d7c6deea66",
  sessionID: "ses_owned",
  promptID: "msg_owned_input",
  text: "Owned exact input",
  criteria: 1,
};
const final = {
  id: "msg_owned_final",
  type: "assistant",
  time: { created: 2, completed: 3 },
  finish: "stop",
  content: [{ type: "text", text: "Owned finished source and checks" }],
};
const user = { id: input.promptID, type: "user", time: { created: 1 }, text: input.text };
const work = {
  sessionsRunning: false,
  unknownShell: false,
  shells: [{ id: "sh_owned", metadata: { sessionID: input.sessionID } }],
};

test("checkpoint binds evidence without transcript, survives cleanup/reordering, and rejects tampering", () => {
  const cp = captureTerminalOutcome(input, [final, user], work, "7");
  if (!cp) throw new Error("Missing checkpoint");
  expect([cp.turnID, cp.promptID, cp.assistantID, cp.modelRequestEpoch, cp.outcome.state]).toEqual([
    input.turnID,
    input.promptID,
    final.id,
    "7",
    "succeeded",
  ]);
  const raw = JSON.stringify(cp);
  expect([raw.includes(input.text), raw.includes("Owned finished source")]).toEqual([false, false]);
  expect(readTerminalOutcome(JSON.parse(raw), input)).toEqual(cp);

  const cleanup = {
    id: "c",
    type: "assistant",
    time: { created: 5, completed: 6 },
    finish: "error",
    error: { type: "aborted", message: "Step interrupted" },
  };
  const notif = { id: "n", type: "synthetic", time: { created: 4 }, text: "Removed" };
  expect(validateTerminalMessages(JSON.parse(raw), input, [cleanup, notif, final, user])).toEqual({
    state: "succeeded",
  });

  const reordered = {
    content: [{ text: "Owned finished source and checks", type: "text" }],
    finish: "stop",
    time: { completed: 3, created: 2 },
    type: "assistant",
    id: final.id,
  };
  expect(validateTerminalMessages(cp, input, [reordered, user])).toEqual({ state: "succeeded" });
  expect(() => terminalOutcomeInput.parse({ ...cp, transcript: "x" })).toThrow();
  expect(() =>
    terminalOutcomeInput.parse({ ...cp, shells: [...cp.shells, ...cp.shells] }),
  ).toThrow();

  for (const error of [
    { type: "aborted", message: "Step interrupted" },
    { type: "provider.internal", message: "Provider failure" },
  ])
    expect(
      captureTerminalOutcome(input, [{ ...final, finish: "error", error }, user], work, "7")
        ?.outcome,
    ).toEqual({
      state: "failed",
      error: error.message,
    });

  const later = { ...user, id: "msg_new_user", time: { created: 4 } };
  expect([
    captureTerminalOutcome(input, [final, user], { ...work, sessionsRunning: true }, "7"),
    captureTerminalOutcome(input, [final, user], { ...work, unknownShell: true }, "7"),
    captureTerminalOutcome(input, [later, final, user], work, "7"),
  ]).toEqual([null, null, null]);

  for (const [msgs, msg] of [
    [[later, final, user], "newer native user input"],
    [[user], "changed or is unavailable"],
    [
      [{ ...final, error: { type: "provider.internal", message: "Changed" } }, user],
      "changed or is unavailable",
    ],
  ] as const)
    expect(() => validateTerminalMessages(cp, input, [...msgs])).toThrow(msg);
  expect(() => readTerminalOutcome(cp, { ...input, text: "Different" })).toThrow("does not match");
  expect(() => readTerminalOutcome(cp, { ...input, attemptID: crypto.randomUUID() })).toThrow(
    "does not match",
  );
});

test("startLeaseRenewal coalesces overlapping renewals, respects shouldSkip, forwards errors, and awaits stop", async () => {
  let calls = 0;
  let skipped = false;
  const errors: unknown[] = [];
  const gate = Promise.withResolvers<void>();
  const stop = startLeaseRenewal({
    intervalMS: 10,
    shouldSkip: () => skipped,
    onError: (cause) => errors.push(cause),
    renew: async () => {
      calls += 1;
      if (calls === 1) await gate.promise;
      if (calls === 2) throw new Error("renew-failed");
    },
  });
  await Bun.sleep(35);
  expect(calls).toBe(1);
  gate.resolve();
  await Bun.sleep(30);
  expect(calls).toBeGreaterThanOrEqual(2);
  expect(errors.map((e) => (e instanceof Error ? e.message : String(e)))).toEqual(["renew-failed"]);
  skipped = true;
  const beforeSkip = calls;
  await Bun.sleep(25);
  expect(calls).toBe(beforeSkip);
  await stop();
});
