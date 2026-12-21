import { z } from "zod";
import type { createDatabase } from "#db/client";
import {
  type WorkspaceCommandInput,
  type WorkspaceCommandRead,
  workspaceCommandInput,
  workspaceCommandRead,
} from "#domain/workspace";
import { resolveAuthorizedWorkspaceIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import type { RuntimeHub } from "../runtime/api";
import { createEnsureWorkspaceReady, type WorkspaceRuntime } from "./compute-access";

const MAX_ACTIVE_COMMANDS = 500;
const TERMINAL_STATES = new Set(["exited", "cancelled", "failed", "interrupted"]);

const nativeView = z.object({
  id: z.uuid(),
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
  commandID: string;
  workspaceID: string;
  attemptID: string;
  actorID: string;
  state: string;
  kind: "shell";
  pid: number | null;
  startedAt: string | null;
  completedAt: string | null;
  exitCode: number | null;
  summary: string | null;
};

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

function parseNative(raw: string): NativeView | null {
  try {
    const parsed = nativeView.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function createWorkspaceCommands(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  runtime: WorkspaceRuntime,
  sharedEnsureReady?: ReturnType<typeof createEnsureWorkspaceReady>,
) {
  const activeCommands = new Map<string, CommandRecord>();
  let closing = false;
  const ensureReady =
    sharedEnsureReady ?? createEnsureWorkspaceReady(database, hub, runtime, () => closing);

  const getRecord = (id: string) => {
    const r = activeCommands.get(id);
    if (!r) throw new CommandError("not-found", "Command not found");
    return r;
  };

  function observe(attemptID: string, value: NativeView) {
    const r = activeCommands.get(value.id);
    if (!r || r.attemptID !== attemptID || TERMINAL_STATES.has(r.state)) return;
    r.state = value.state;
    Object.assign(r, outcomeOf(value));
  }

  const unsubscribe = hub.onCommandState((attemptID, data) => {
    const parsed = parseNative(data);
    if (parsed) observe(attemptID, parsed);
  });
  const unsubscribeConnectivity =
    typeof hub.onConnectivityChange === "function"
      ? hub.onConnectivityChange((attemptID, event) => {
          if (event !== "disconnected") return;
          for (const r of activeCommands.values()) {
            if (r.attemptID === attemptID && !TERMINAL_STATES.has(r.state)) {
              r.state = "interrupted";
              r.completedAt ??= new Date().toISOString();
              r.summary ??= "Workspace disconnected before the command completed.";
            }
          }
        })
      : () => {};

  async function sendToHub(record: CommandRecord, action: string, data: unknown, write: boolean) {
    if (write && closing) throw new CommandError("unavailable", "Kabiro is stopping");
    const { data: response } = await hub.parentOperation(
      record.attemptID,
      {
        operationId: crypto.randomUUID(),
        action,
        data: JSON.stringify(data),
      },
      20_000,
    );
    if (!response) throw new CommandError("unavailable", "Native command outcome is unconfirmed");
    const checked = parseNative(response);
    if (!checked)
      throw new CommandError("unavailable", "Native command returned an invalid response");
    observe(record.attemptID, checked);
    return checked;
  }

  return {
    async start(userID: string, value: WorkspaceCommandInput) {
      if (closing) throw new CommandError("unavailable", "Kabiro is stopping");
      const input = workspaceCommandInput.parse(value);
      const attemptID = await ensureReady(input.workspaceID, userID, { write: true });
      if (activeCommands.has(input.requestID))
        throw new CommandError("conflict", "Command request ID is already in use");
      const record: CommandRecord = {
        commandID: input.requestID,
        workspaceID: input.workspaceID,
        attemptID,
        actorID: userID,
        state: "starting",
        kind: "shell",
        pid: null,
        startedAt: null,
        completedAt: null,
        exitCode: null,
        summary: null,
      };
      activeCommands.set(record.commandID, record);
      if (activeCommands.size > MAX_ACTIVE_COMMANDS) {
        for (const [key, item] of activeCommands) {
          if (activeCommands.size <= MAX_ACTIVE_COMMANDS) break;
          if (TERMINAL_STATES.has(item.state)) activeCommands.delete(key);
        }
      }
      try {
        await sendToHub(
          record,
          "command-start",
          {
            id: record.commandID,
            command: input.command,
            ...(input.cwd ? { cwd: input.cwd } : {}),
            env: input.env,
          },
          true,
        );
      } catch (cause) {
        if (activeCommands.get(record.commandID) === record && record.state === "starting")
          activeCommands.delete(record.commandID);
        throw cause;
      }
      return { ...record };
    },

    async read(userID: string, value: WorkspaceCommandRead) {
      const input = workspaceCommandRead.parse(value);
      const record = getRecord(input.commandID);
      await resolveAuthorizedWorkspaceIn(
        database.db,
        { workspaceID: record.workspaceID, userID },
        { write: false },
      );
      if (!hub.connected(record.attemptID)) {
        const attempt = await runtime.get(record.attemptID);
        if (attempt && ["paused", "starting"].includes(attempt.state))
          await ensureReady(record.workspaceID, userID, {
            write: false,
            expectedAttemptID: record.attemptID,
          });
      }
      if (!hub.connected(record.attemptID))
        return { ...record, stdout: "", stderr: "", outputAvailable: false };
      const result = await sendToHub(
        record,
        "command-read",
        { id: record.commandID, stdout: input.stdout, stderr: input.stderr },
        false,
      );
      return {
        ...record,
        state: result.state,
        ...outcomeOf(result),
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
      await resolveAuthorizedWorkspaceIn(
        database.db,
        { workspaceID: record.workspaceID, userID },
        { write: true },
      );
      if (!TERMINAL_STATES.has(record.state))
        await sendToHub(record, "command-cancel", { id: record.commandID }, true);
      return { ...record };
    },

    async close() {
      closing = true;
      unsubscribe();
      unsubscribeConnectivity();
    },
  };
}
