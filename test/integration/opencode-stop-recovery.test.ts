import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { createChangeAdmission } from "../../apps/kabiro/src/agents/agent/change-admission";
import { ensureOpenCodeMessageBoundary } from "../../apps/kabiro/src/agents/agent/opencode-adapter";
import { createChangeAgentStop } from "../../apps/kabiro/src/agents/agent/stop";
import { createAgentTurnStore } from "../../apps/kabiro/src/agents/agent/turn-store";
import { buildModelID, fixture } from "../fixtures/change-agent-turns";
import { connectorBoundary, observe, pinnedOpenCode } from "../fixtures/pinned-opencode";

type Owned = Awaited<ReturnType<typeof fixture>>;
type Process = Awaited<ReturnType<typeof pinnedOpenCode>>;
type Boundary = Awaited<ReturnType<typeof connectorBoundary>>;

async function withEmptySession(
  run: (owned: Owned, boundary: Boundary, process: Process) => Promise<void>,
) {
  const process = await pinnedOpenCode();
  try {
    const owned = await fixture();
    let boundary: Boundary | undefined;
    try {
      boundary = await connectorBoundary(process, owned.attemptID);
      owned.hub.request = boundary.hub.request.bind(boundary.hub);
      const { turn } = await createChangeAdmission(owned.database, buildModelID).admit(
        owned.changeID,
        owned.userID,
        {
          kind: "change-start",
          commandId: crypto.randomUUID(),
        },
      );
      const store = createAgentTurnStore(owned.database);
      const claimed = await store.claimPending(turn.id);
      if (!claimed?.ownerToken) throw new Error("Owned empty Session Turn claim required");
      await store.beginDispatch(turn.id, claimed.ownerToken);
      await owned.database
        .client`UPDATE kabiro.agent_turn SET coding_runtime_attempt_id=${owned.attemptID} WHERE id=${turn.id}`;
      await owned.database
        .client`UPDATE kabiro.change SET session_state='starting',session_active_turn_id=${turn.id} WHERE id=${owned.changeID}`;
      const client = boundary.client;
      await observe(
        () => client.model.list({ location: { directory: "/workspace/project" } }),
        (models) => models.data.some((m) => m.providerID === "kabiro" && m.id === buildModelID),
        "Model unavailable",
      );
      await client.session.create({
        id: owned.sessionID,
        title: "Owned Stop",
        location: { directory: "/workspace/project" },
        model: { providerID: "kabiro", id: buildModelID },
      });
      await run(owned, boundary, process);
    } finally {
      try {
        await owned.dispose();
      } finally {
        await boundary?.dispose();
      }
    }
  } finally {
    await process.dispose();
  }
}

async function completeLaterStart(owned: Owned, process: Process) {
  expect((await process.control()).providerRequests).toBe(0);
  await process.control("/release", "POST");
  const nextCommand = crypto.randomUUID();
  await owned.controller().start(owned.changeID, owned.userID, nextCommand);
  await observe(
    () => owned.controller().get(owned.changeID),
    (c) => c.state === "committed",
    "Later Start did not commit",
  );
  expect((await owned.turn(nextCommand))?.state).toBe("completed");
  expect((await process.control()).providerRequests).toBe(1);
}

test(
  "Stop on an empty OpenCode Session confirms without inference and permits a later Start",
  () =>
    withEmptySession(async (owned, _boundary, process) => {
      expect(await owned.controller().stop(owned.changeID)).toMatchObject({
        stopPending: false,
        state: "stopped",
      });
      await completeLaterStart(owned, process);
    }),
  60_000,
);

test.each(["interrupt-loss", "cancel-loss-after", "cancel-loss-before"] as const)(
  "OpenCode Stop recovers without replaying mutations or losing edits: %s",
  async (mode) => {
    await withEmptySession(async (owned, boundary, process) => {
      await ensureOpenCodeMessageBoundary(boundary.client, owned.sessionID);
      const [input] = await owned.database.client<Array<{ promptID: string; text: string }>>`
        SELECT turn.coding_prompt_id AS "promptID", turn.meta->>'codingPromptText' AS text
        FROM kabiro.agent_turn turn JOIN kabiro.change s ON s.session_active_turn_id=turn.id
        WHERE s.id=${owned.changeID} AND turn.coding_prompt_id IS NOT NULL`;
      if (!input) throw new Error("Assigned input required");
      if (mode !== "interrupt-loss")
        await boundary.client.session.prompt({
          sessionID: owned.sessionID,
          id: input.promptID,
          text: input.text,
          delivery: "queue",
          resume: false,
        });
      const retained = resolve(process.scratch, "project", "retained.txt");
      await Bun.write(retained, "Developer edits survive Stop\n");
      const mutations: string[] = [];
      owned.hub.request = async (...args) => {
        if (["POST", "DELETE"].includes(args[2].method)) mutations.push(args[3]);
        if (
          mode === "cancel-loss-before" &&
          args[2].method === "DELETE" &&
          args[3].endsWith(`/inbox/${input.promptID}`)
        )
          throw new Error("Loss before cancellation");
        const response = await boundary.hub.request(...args);
        if (
          (mode === "interrupt-loss" && args[3].endsWith("/interrupt")) ||
          (mode === "cancel-loss-after" &&
            args[2].method === "DELETE" &&
            args[3].endsWith(`/inbox/${input.promptID}`))
        ) {
          await response.arrayBuffer();
          throw new Error("Loss after acceptance");
        }
        return response;
      };
      const stop = createChangeAgentStop(owned.database, owned.hub);
      await stop.persist(owned.changeID);
      await expect(stop.confirm(owned.changeID)).rejects.toThrow("Transport");
      expect((await owned.controller().get(owned.changeID)).stopPending).toBe(true);
      if (mode === "cancel-loss-before") {
        expect(await stop.confirm(owned.changeID)).toBe(false);
        expect(mutations).toHaveLength(2);
        await expect(
          createChangeAdmission(owned.database, buildModelID).admit(owned.changeID, owned.userID, {
            kind: "change-start",
            commandId: crypto.randomUUID(),
          }),
        ).rejects.toHaveProperty("code", "conflict");
      } else {
        expect(await stop.confirm(owned.changeID)).toBe(true);
        expect(mutations).toHaveLength(mode === "interrupt-loss" ? 1 : 2);
        await completeLaterStart(owned, process);
      }
      expect(await Bun.file(retained).text()).toBe("Developer edits survive Stop\n");
    });
  },
  60_000,
);
