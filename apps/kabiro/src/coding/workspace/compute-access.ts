import { desc, eq, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { type createRuntimeController, ensureAttemptReady, type RuntimeHub } from "../runtime/api";

export type WorkspaceRuntime = Pick<
  ReturnType<typeof createRuntimeController>,
  "start" | "startPersisted" | "resumeForSource" | "get"
>;

const UNUSABLE_ATTEMPT_STATES = new Set(["stopped", "failed"]);
const WAITABLE_ATTEMPT_STATES = new Set(["starting", "ready", "paused"]);

function authorizeWorkspace(
  database: ReturnType<typeof createDatabase>,
  userID: string,
  workspaceID: string,
  write = false,
  lockRead = false,
) {
  return database.client.begin((sql) =>
    write
      ? workspaceWriteAuthorityIn(sql, workspaceID, userID)
      : workspaceAuthorityIn(sql, workspaceID, userID, lockRead),
  );
}

export function pruneMap<K, V>(
  map: Map<K, V>,
  limit: number,
  removable: (value: V) => boolean,
  strict = false,
) {
  const within = () => (strict ? map.size < limit : map.size <= limit);
  if (within()) return;
  for (const [key, value] of map) {
    if (within()) return;
    if (removable(value)) map.delete(key);
  }
}

async function sendChildJSON<T>(
  hub: Pick<RuntimeHub, "childRequest">,
  attemptID: string,
  action: string,
  data: unknown,
  schema: z.ZodType<T>,
  messages: { unconfirmed: string; invalid?: string },
): Promise<T> {
  const response = await hub.childRequest(attemptID, {
    operationId: crypto.randomUUID(),
    action,
    data: JSON.stringify(data),
  });
  if (!response) throw new CommandError("unavailable", messages.unconfirmed);
  let parsed: unknown;
  try {
    parsed = JSON.parse(response);
  } catch {
    throw new CommandError("unavailable", messages.invalid ?? messages.unconfirmed);
  }
  if (!messages.invalid) return schema.parse(parsed);
  const result = schema.safeParse(parsed);
  if (!result.success) throw new CommandError("unavailable", messages.invalid);
  return result.data;
}

function latestWorkspaceAttempt(database: ReturnType<typeof createDatabase>, workspaceID: string) {
  return database.db
    .select({
      id: runtimeAttempt.id,
      state: runtimeAttempt.state,
      computeWait: query<string | null>`${runtimeAttempt.meta}->>'computeWaitReason'`,
    })
    .from(runtimeAttempt)
    .where(eq(runtimeAttempt.workspaceId, workspaceID))
    .orderBy(desc(runtimeAttempt.generation))
    .limit(1)
    .then(([row]) => row);
}

const attemptNeedsWake = (attempt: { state: string; computeWait: string | null }) =>
  attempt.state === "paused" ||
  (attempt.state === "starting" && attempt.computeWait === "compute-capacity");

const isAttemptReadyForAccess = (
  hub: Pick<RuntimeHub, "ready" | "sourceConnected">,
  attemptID: string,
  state: string,
  sourceOnly: boolean,
) =>
  sourceOnly
    ? (state === "starting" || state === "ready") && hub.sourceConnected(attemptID)
    : state === "ready" && hub.ready(attemptID);

async function verifyObservedAttempt(
  runtime: Pick<WorkspaceRuntime, "get">,
  attemptID: string,
  signal: AbortSignal | undefined,
) {
  const observed = await runtime.get(attemptID);
  signal?.throwIfAborted();
  if (observed?.state === "starting" && observed.native?.state === "ACTOR_STATE_SUSPENDED")
    throw new CommandError(
      "unavailable",
      "Compute startup is unconfirmed. No operation was dispatched; observe the existing startup before retrying.",
    );
  if (!observed || !WAITABLE_ATTEMPT_STATES.has(observed.state))
    throw new CommandError(
      "conflict",
      "Compute is unavailable. Observe its recorded outcome before retrying.",
    );
  return observed.state;
}

/** Demand resumes the original native Workspace, never inference or failed compute. */
export function createWorkspaceComputeAccess(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "ready" | "sourceConnected"> & Partial<Pick<RuntimeHub, "waitForUpdate">>,
  runtime: WorkspaceRuntime,
  closing: () => boolean,
) {
  async function waitForAttemptReady(
    workspaceID: string,
    attemptID: string,
    sourceOnly: boolean,
    signal: AbortSignal | undefined,
  ) {
    let lastObserveAt = 0;
    const ready = await ensureAttemptReady({
      attemptID,
      hub,
      signal,
      minWaitMS: 10,
      fastReady: () => false,
      observe: async () => {
        signal?.throwIfAborted();
        if (closing())
          throw new CommandError("unavailable", "Kabiro is stopping. No operation was dispatched.");
        const current = await latestWorkspaceAttempt(database, workspaceID);
        if (current?.id !== attemptID)
          throw new CommandError("conflict", "Workspace compute changed during preparation");
        if (isAttemptReadyForAccess(hub, attemptID, current.state, sourceOnly)) return "done";
        const now = Date.now();
        if (!WAITABLE_ATTEMPT_STATES.has(current.state) || now - lastObserveAt >= 1_500) {
          lastObserveAt = now;
          const observedState = await verifyObservedAttempt(runtime, attemptID, signal);
          if (isAttemptReadyForAccess(hub, attemptID, observedState, sourceOnly)) return "done";
        }
        return "wait";
      },
    });
    if (!ready) {
      signal?.throwIfAborted();
      throw new CommandError(
        "unavailable",
        "Compute preparation is not confirmed. No operation was dispatched.",
      );
    }
  }

  async function startSourceOnlyAttempt(
    workspaceID: string,
    userID: string,
    write: boolean,
    access: { changeID: string | null; projectID: string },
    signal: AbortSignal | undefined,
  ) {
    const started = access.changeID
      ? write
        ? await runtime.startPersisted(access.changeID, userID)
        : await runtime.startPersisted(access.changeID, userID, { sourceOnly: true })
      : await runtime.start(access.projectID, userID, workspaceID);
    signal?.throwIfAborted();
    const attemptID = started?.id ?? (await latestWorkspaceAttempt(database, workspaceID))?.id;
    if (!attemptID)
      throw new CommandError(
        "unavailable",
        "Workspace compute startup is unconfirmed. Keep your editor buffer and retry.",
      );
    await waitForAttemptReady(workspaceID, attemptID, true, signal);
    return attemptID;
  }

  async function wakeExistingAttempt(
    workspaceID: string,
    userID: string,
    write: boolean,
    sourceOnly: boolean,
    access: { changeID: string | null; projectID: string },
    attemptID: string,
    signal: AbortSignal | undefined,
  ) {
    if (sourceOnly && !write) {
      await runtime.resumeForSource(attemptID, userID);
      return;
    }
    await authorizeWorkspace(database, userID, workspaceID, true);
    signal?.throwIfAborted();
    if (access.changeID) await runtime.startPersisted(access.changeID, userID);
    else await runtime.start(access.projectID, userID, workspaceID);
  }

  return async (
    workspaceID: string,
    userID: string,
    write = true,
    expectedAttemptID?: string,
    signal?: AbortSignal,
    sourceOnly = false,
  ) => {
    signal?.throwIfAborted();
    const authorize = () => authorizeWorkspace(database, userID, workspaceID, write, true);
    const access = await authorize();
    const attempt = await latestWorkspaceAttempt(database, workspaceID);
    if (expectedAttemptID && attempt?.id !== expectedAttemptID)
      throw new CommandError(
        "conflict",
        "Execution handle belongs to a different Runtime Attempt. It cannot wake replacement compute.",
      );
    if (closing()) throw new CommandError("unavailable", "Kabiro is stopping");
    signal?.throwIfAborted();

    if (sourceOnly && !expectedAttemptID && (!attempt || attempt.state === "stopped")) {
      const attemptID = await startSourceOnlyAttempt(workspaceID, userID, write, access, signal);
      await authorize();
      signal?.throwIfAborted();
      return attemptID;
    }
    if (!attempt || UNUSABLE_ATTEMPT_STATES.has(attempt.state))
      throw new CommandError(
        "conflict",
        "Start this Workspace explicitly before accessing compute",
      );
    const needsWake = attemptNeedsWake(attempt);
    if (!needsWake && isAttemptReadyForAccess(hub, attempt.id, attempt.state, sourceOnly))
      return attempt.id;
    if (needsWake)
      await wakeExistingAttempt(workspaceID, userID, write, sourceOnly, access, attempt.id, signal);
    signal?.throwIfAborted();
    await waitForAttemptReady(workspaceID, attempt.id, sourceOnly, signal);
    await authorize();
    signal?.throwIfAborted();
    return attempt.id;
  };
}

export function createWorkspaceChildSession(
  database: ReturnType<typeof createDatabase>,
  hub: RuntimeHub,
  runtime: WorkspaceRuntime,
) {
  let closing = false;
  const ready = createWorkspaceComputeAccess(database, hub, runtime, () => closing);
  return {
    ready,
    authorize: (userID: string, workspaceID: string, write = false) =>
      authorizeWorkspace(database, userID, workspaceID, write),
    send<T>(
      attemptID: string,
      action: string,
      data: unknown,
      schema: z.ZodType<T>,
      messages: { unconfirmed: string; invalid?: string },
      requireOpen = true,
    ) {
      if (requireOpen && closing) throw new CommandError("unavailable", "Kabiro is stopping");
      return sendChildJSON(hub, attemptID, action, data, schema, messages);
    },
    isClosing: () => closing,
    close() {
      closing = true;
    },
  };
}
