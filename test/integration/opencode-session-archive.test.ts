import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  cancelQueuedOpenCodeInput,
  confirmSettledOpenCodeInput,
  ensureOpenCodeMessageBoundary,
  interruptOpenCodeSession,
  observeOpenCodeWork,
  promptRecordedOpenCodeInput,
} from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { buildModelID } from "../fixtures/change-agent-turns";
import { observe, pinnedOpenCode } from "../fixtures/pinned-opencode";

test("pinned restart keeps an unrelated synthetic notification as a Stop barrier after exact user-input cancellation", async () => {
  const producer = await pinnedOpenCode();
  const sessionID = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
  const queued = {
    sessionID,
    promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
    text: "Keep this user input queued.",
    bootstrap: false,
  };
  try {
    await producer.client.session.create({
      id: sessionID,
      location: { directory: "/workspace/project" },
      model: { providerID: "kabiro", id: buildModelID },
    });
    await ensureOpenCodeMessageBoundary(producer.client, sessionID);
    // The standalone user-shell API deliberately leaves a synthetic notification
    // queued. It is not Kabiro input we are subsequently authorized to cancel.
    await producer.client.session.shell({
      sessionID,
      command: "printf 'once\\n' >> synthetic-side-effect.txt; printf 'owned user shell result'",
    });
    const pending = await producer.client.session.inbox.list({ sessionID });
    expect(pending.some((input) => input.type === "synthetic")).toBe(true);
    const syntheticIDs = pending
      .filter((input) => input.type === "synthetic")
      .map((input) => input.id);
    await promptRecordedOpenCodeInput(producer.client, queued, false);
    const before = await producer.control();
    expect(before.providerRequests).toBe(0);
    await producer.control("/kill", "POST");
    await producer.control("/restart", "POST");
    await observe(
      async () =>
        producer.client.server
          .info()
          .then(() => true)
          .catch(() => false),
      Boolean,
      "Owned retained server did not become ready",
    );
    await ensureOpenCodeMessageBoundary(producer.client, sessionID);
    expect(await interruptOpenCodeSession(producer.client, sessionID)).toBe("interrupted");
    expect(await cancelQueuedOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
      false,
    );
    const retained = await producer.client.session.inbox.list({ sessionID });
    expect(retained.some((input) => input.id === queued.promptID)).toBe(false);
    expect(retained.filter((input) => input.type === "synthetic").map((input) => input.id)).toEqual(
      syntheticIDs,
    );
    expect(await confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
      false,
    );
    expect((await producer.control()).providerRequests).toBe(0);
    expect(
      await readFile(resolve(producer.scratch, "project", "synthetic-side-effect.txt"), "utf8"),
    ).toBe("once\n");
  } finally {
    await producer.dispose();
  }
}, 180_000);

test("pinned cold server restart preserves queued input without treating idle compute as Stop confirmation or replaying completed tools", async () => {
  const producer = await pinnedOpenCode();
  const sessionID = `ses_owned_${crypto.randomUUID().replaceAll("-", "")}`;
  const initial = {
    sessionID,
    promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
    text: "Perform the owned shell tool once, then answer briefly.",
    bootstrap: false,
  };
  const queued = {
    ...initial,
    promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
    text: "Queued work must wait for an explicit decision.",
  };
  try {
    await producer.client.session.create({
      id: sessionID,
      location: { directory: "/workspace/project" },
      model: { providerID: "kabiro", id: buildModelID },
    });
    await ensureOpenCodeMessageBoundary(producer.client, sessionID);
    await producer.control("/tool-effect", "POST");
    await producer.control("/release", "POST");
    await promptRecordedOpenCodeInput(producer.client, initial, true);
    await observe(
      () => producer.control(),
      (state) => state.providerRequests > 0,
    );
    await observe(
      () => observeOpenCodeWork(producer.client, sessionID),
      (work) => !work.running,
    );
    await observe(
      () => producer.client.message.list({ sessionID, limit: 100 }),
      (page) =>
        page.data.some(
          (message) =>
            message.type === "assistant" &&
            message.content.some(
              (part) => part.type === "tool" && part.state.status === "completed",
            ),
        ),
    );
    await observe(
      () => observeOpenCodeWork(producer.client, sessionID),
      (work) => !work.running,
    );
    const completed = await producer.client.session.export({ sessionID, sanitize: false });
    expect(await producer.client.session.inbox.list({ sessionID })).toHaveLength(0);
    expect(
      completed.messages.some(
        (message) =>
          message.type === "assistant" &&
          message.content.some(
            (part) =>
              part.type === "tool" &&
              part.state.status === "completed" &&
              JSON.stringify(part.state.content).includes("owned completed tool result"),
          ),
      ),
    ).toBe(true);
    const requests = (await producer.control()).providerRequests;
    expect(requests).toBeGreaterThan(0);
    await producer.control("/hold", "POST");
    expect((await promptRecordedOpenCodeInput(producer.client, queued, false)).state).toBe(
      "queued",
    );
    expect(await confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
      false,
    );
    const before = await producer.control();
    expect(before.providerRequests).toBe(requests);
    await producer.control("/kill", "POST");
    expect((await producer.control()).running).toBe(false);
    await producer.control("/restart", "POST");
    await observe(
      async () =>
        producer.client.server
          .info()
          .then(() => true)
          .catch(() => false),
      Boolean,
      "Owned cold server did not become ready",
    );
    // These are the same read-only activation/history probes used by Kabiro.
    // None may grant permission to execute a persisted queued input.
    await ensureOpenCodeMessageBoundary(producer.client, sessionID);
    const after = await producer.control();
    expect(after.generation).toBe(before.generation + 1);
    expect(after.providerRequests).toBe(requests);
    expect((await observeOpenCodeWork(producer.client, sessionID)).running).toBe(false);
    expect(
      (await producer.client.session.inbox.list({ sessionID })).some(
        (input) => input.id === queued.promptID,
      ),
    ).toBe(true);
    expect(await confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
      false,
    );
    const history = await producer.client.session.export({ sessionID, sanitize: false });
    expect(history.messages.map((message) => message.id)).toEqual(
      completed.messages.map((message) => message.id),
    );
    const sideEffect = resolve(producer.scratch, "project", "restart-side-effect.txt");
    expect(await readFile(sideEffect, "utf8")).toBe("once\n");
    // Keep the existing ordered interrupt/cancellation contract even though
    // compute is idle. Restart alone is not an input-settlement proof.
    expect(await interruptOpenCodeSession(producer.client, sessionID)).toBe("interrupted");
    const canceled = await cancelQueuedOpenCodeInput(producer.client, sessionID, queued.promptID);
    if (!canceled) {
      const current = await observeOpenCodeWork(producer.client, sessionID);
      console.info("Owned cold-queue cancellation observation", {
        queued: (await producer.client.session.inbox.list({ sessionID })).map((input) => ({
          id: input.id,
          type: input.type,
          target: input.id === queued.promptID,
        })),
        hasRevert: Boolean((await producer.client.session.get({ sessionID })).revert),
        running: current.running,
        unknownShell: current.unknownShell,
        shells: current.shells.length,
        providerRequests: (await producer.control()).providerRequests,
      });
      // Mutation acknowledgment is not settlement. Observe only; never repeat
      // the interrupt/cancel when its outcome is still uncertain.
      await observe(
        () => confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID),
        Boolean,
        "Owned queued input did not settle after its single cancellation",
      );
    }
    expect(await confirmSettledOpenCodeInput(producer.client, sessionID, queued.promptID)).toBe(
      true,
    );
    expect((await producer.control()).providerRequests).toBe(requests);
    await producer.control("/release", "POST");
    await promptRecordedOpenCodeInput(
      producer.client,
      {
        ...initial,
        promptID: `msg_owned_${crypto.randomUUID().replaceAll("-", "")}`,
        text: "Continue explicitly without tools. Preserve the recorded completed result.",
      },
      true,
    );
    await observe(
      () => producer.control(),
      (state) => state.providerRequests === requests + 1,
    );
    await observe(
      () => observeOpenCodeWork(producer.client, sessionID),
      (work) => !work.running,
    );
    expect((await producer.control()).providerRequests).toBe(requests + 1);
    expect(await readFile(sideEffect, "utf8")).toBe("once\n");
  } finally {
    await producer.dispose();
  }
}, 180_000);
