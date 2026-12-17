import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  type WorkspaceCommandInput,
  type WorkspaceCommandRead,
  workspaceCommandInput,
  workspaceCommandRead,
} from "#domain/workspace";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { createWorkspaceChildSession, pruneMap, type WorkspaceRuntime } from "./compute-access";

const MAX_ACTIVE_COMMANDS = 500;
const SEND_MESSAGES = {
  unconfirmed: "Native command outcome is unconfirmed",
  invalid: "Native command returned an invalid response",
};

const nativeView = z.object({
  id: z.uuid(),
  digest: z.string().optional(),
  state: z.enum(["starting", "running", "exited", "cancelled", "failed"]),
  pid: z.number().int().positive().optional(),
  startedAt: z.string().datetime({ offset: true }).optional(),
  completedAt: z.string().datetime({ offset: true }).optional(),
  exitCode: z.number().int().optional(),
  stdout: z.string().optional(),
  stderr: z.string().optional(),
  stdoutFrom: z.number().int().nonnegative(),
  stderrFrom: z.number().int().nonnegative(),
  stdoutNext: z.number().int().nonnegative(),
  stderrNext: z.number().int().nonnegative(),
  outputLost: z.boolean(),
});
type NativeView = z.infer<typeof nativeView>;

type CommandRecord = {
  id: string;
  workspaceID: string;
  attemptID: string;
  actorID: string;
  state: string;
  kind: "shell";
  createdAt: string;
  pid: number | null;
  startedAt: string | null;
  completedAt: string | null;
  exitCode: number | null;
  summary: string | null;
};

const TERMINAL_STATES = new Set(["exited", "cancelled", "failed", "interrupted"]);

const outcomeOf = (v: NativeView) => ({
  pid: v.pid ?? null,
  startedAt: v.startedAt ?? null,
  completedAt: v.completedAt ?? null,
  exitCode: v.exitCode ?? null,
  summary:
    v.state === "failed"
      ? "The shell could not start."
      : v.state === "exited" && v.exitCode !== 0
        ? `Command exited with code ${v.exitCode}.`
        : null,
});

const view = ({ id, createdAt: _, ...rest }: CommandRecord) => ({ commandID: id, ...rest });

export function createWorkspaceCommands(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  runtime: WorkspaceRuntime,
) {
  const activeCommands = new Map<string, CommandRecord>();
  const session = createWorkspaceChildSession(database, hub, runtime);

  function getRecord(id: string) {
    const r = activeCommands.get(id);
    if (!r) throw new CommandError("not-found", "Command not found");
    return r;
  }

  function observe(attemptID: string, value: NativeView) {
    const r = activeCommands.get(value.id);
    if (!r || r.attemptID !== attemptID || TERMINAL_STATES.has(r.state)) return;
    r.state = value.state;
    Object.assign(r, outcomeOf(value));
  }

  const unsubscribe = hub.onCommandState((attemptID, data) => {
    try {
      const parsed = nativeView.safeParse(JSON.parse(data));
      if (parsed.success) observe(attemptID, parsed.data);
    } catch {
      /* ignore malformed event */
    }
  });

  async function sendToHub(record: CommandRecord, action: string, data: unknown, write: boolean) {
    const result = await session.send(
      record.attemptID,
      action,
      data,
      nativeView,
      SEND_MESSAGES,
      write,
    );
    observe(record.attemptID, result);
    return result;
  }

  return {
    async start(userID: string, value: WorkspaceCommandInput) {
      if (session.isClosing()) throw new CommandError("unavailable", "Kabiro is stopping");
      const input = workspaceCommandInput.parse(value);
      const attemptID = await session.ready(input.workspaceID, userID, true);
      if (activeCommands.has(input.requestID))
        throw new CommandError("conflict", "Command request ID is already in use");
      const record: CommandRecord = {
        id: input.requestID,
        workspaceID: input.workspaceID,
        attemptID,
        actorID: userID,
        state: "starting",
        kind: "shell",
        createdAt: new Date().toISOString(),
        pid: null,
        startedAt: null,
        completedAt: null,
        exitCode: null,
        summary: null,
      };
      activeCommands.set(record.id, record);
      pruneMap(activeCommands, MAX_ACTIVE_COMMANDS, (r) => TERMINAL_STATES.has(r.state));
      try {
        await sendToHub(
          record,
          "command-start",
          {
            id: record.id,
            command: input.command,
            ...(input.cwd ? { cwd: input.cwd } : {}),
            env: input.env,
          },
          true,
        );
      } catch (cause) {
        if (activeCommands.get(record.id) === record && record.state === "starting")
          activeCommands.delete(record.id);
        throw cause;
      }
      return view(record);
    },

    async read(userID: string, value: WorkspaceCommandRead) {
      const input = workspaceCommandRead.parse(value);
      const record = getRecord(input.commandID);
      await session.authorize(userID, record.workspaceID, false);
      if (!hub.connected(record.attemptID)) {
        const attempt = await runtime.get(record.attemptID);
        if (attempt && ["paused", "starting"].includes(attempt.state))
          await session.ready(record.workspaceID, userID, false, record.attemptID);
      }
      if (!hub.connected(record.attemptID))
        return { ...view(record), stdout: "", stderr: "", outputAvailable: false };
      const result = await sendToHub(
        record,
        "command-read",
        { id: record.id, stdout: input.stdout, stderr: input.stderr },
        false,
      );
      return {
        ...view({ ...record, state: result.state, ...outcomeOf(result) }),
        stdout: Buffer.from(result.stdout ?? "", "base64").toString("utf8"),
        stderr: Buffer.from(result.stderr ?? "", "base64").toString("utf8"),
        stdoutFrom: result.stdoutFrom,
        stderrFrom: result.stderrFrom,
        stdoutNext: result.stdoutNext,
        stderrNext: result.stderrNext,
        outputLost: result.outputLost,
        outputAvailable: true,
      };
    },

    async cancel(userID: string, commandID: string) {
      const record = getRecord(z.uuid().parse(commandID));
      await session.authorize(userID, record.workspaceID, true);
      if (!TERMINAL_STATES.has(record.state))
        await sendToHub(record, "command-cancel", { id: record.id }, true);
      return view(record);
    },

    async close() {
      session.close();
      unsubscribe();
    },
  };
}
