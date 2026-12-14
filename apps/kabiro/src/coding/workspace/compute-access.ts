import { and, desc, eq, ne, sql as query } from "drizzle-orm";
import type { z } from "zod";
import type { createDatabase } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import { nativeLifecycleWindowMS } from "#domain/runtime";
import { workspaceAuthorityIn, workspaceWriteAuthorityIn } from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import {
  type createRuntimeController,
  type RuntimeHub,
  waitForRuntimeCondition,
} from "../runtime/api";

export const authorizeWorkspace = (
  database: ReturnType<typeof createDatabase>,
  userID: string,
  workspaceID: string,
  write = false,
) =>
  database.client.begin((sql) =>
    write
      ? workspaceWriteAuthorityIn(sql, workspaceID, userID)
      : workspaceAuthorityIn(sql, workspaceID, userID, false),
  );

export function pruneMap<K, V>(
  map: Map<K, V>,
  limit: number,
  removable: (value: V) => boolean,
  strict = false,
) {
  if (strict ? map.size < limit : map.size <= limit) return;
  for (const [key, value] of map) {
    if (strict ? map.size < limit : map.size <= limit) return;
    if (removable(value)) map.delete(key);
  }
}

export async function sendChildJSON<T>(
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

const UNUSABLE_ATTEMPT_STATES = new Set(["stopped", "stopping", "failed"]);
const WAITABLE_ATTEMPT_STATES = new Set([
  "create-intended",
  "starting",
  "ready",
  "paused",
  "resuming",
]);

function isAttemptReadyForAccess(
  hub: Pick<RuntimeHub, "ready" | "sourceConnected">,
  attemptID: string,
  state: string,
  sourceOnly: boolean,
) {
  // Connector hello can precede its persisted readiness update. Retain the
  // ordinary ready fast path, but never release a waking Save before both.
  if (sourceOnly) {
    return (state === "starting" || state === "ready") && hub.sourceConnected(attemptID);
  }
  return state === "ready" && hub.ready(attemptID);
}

async function verifyObservedAttemptDuringWait(
  runtime: Pick<ReturnType<typeof createRuntimeController>, "get">,
  attemptID: string,
  signal: AbortSignal | undefined,
): Promise<string> {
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
  runtime: Pick<
    ReturnType<typeof createRuntimeController>,
    "start" | "startPersisted" | "resumeForSource" | "get"
  >,
  closing: () => boolean,
) {
  async function wakeAttemptIfNeeded(input: {
    workspaceID: string;
    userID: string;
    access: { projectID: string; changeID: string | null };
    attempt: { id: string; state: string; computeWait: string | null };
    write: boolean;
    sourceOnly: boolean;
    signal: AbortSignal | undefined;
  }) {
    const { workspaceID, userID, access, attempt, write, sourceOnly, signal } = input;
    const needsWake =
      attempt.state === "paused" ||
      attempt.state === "resuming" ||
      (attempt.state === "starting" && attempt.computeWait === "compute-capacity");
    if (!needsWake) return;
    if (sourceOnly && !write) {
      // Current-file observation resumes only this retained Actor, not Start
      // or a Change writer. Personal observation shares still cannot wake.
      await runtime.resumeForSource(attempt.id, userID);
      return;
    }
    await database.client.begin((sql) => workspaceWriteAuthorityIn(sql, workspaceID, userID));
    signal?.throwIfAborted();
    if (access.changeID) await runtime.startPersisted(access.changeID, userID);
    else await runtime.start(access.projectID, userID, workspaceID);
  }

  async function waitForAttemptReady(
    workspaceID: string,
    attemptID: string,
    sourceOnly: boolean,
    signal: AbortSignal | undefined,
  ) {
    let lastObserveAt = 0;
    const ready = await waitForRuntimeCondition({
      attemptID,
      hub,
      timeoutMS: nativeLifecycleWindowMS,
      signal,
      initialDelayMS: 250,
      maxDelayMS: 1_500,
      nextDelayMS: (delay) => delay * 2,
      minWaitMS: 10,
      check: async () => {
        signal?.throwIfAborted();
        if (closing())
          throw new CommandError("unavailable", "Kabiro is stopping. No operation was dispatched.");
        const [current] = await database.db
          .select({ id: runtimeAttempt.id, state: runtimeAttempt.state })
          .from(runtimeAttempt)
          .where(
            and(
              eq(runtimeAttempt.workspaceId, workspaceID),
              ne(runtimeAttempt.state, "provisioning"),
            ),
          )
          .orderBy(desc(runtimeAttempt.generation))
          .limit(1);
        if (current?.id !== attemptID)
          throw new CommandError("conflict", "Workspace compute changed during preparation");
        if (isAttemptReadyForAccess(hub, attemptID, current.state, sourceOnly)) return "done";
        const now = Date.now();
        if (!WAITABLE_ATTEMPT_STATES.has(current.state) || now - lastObserveAt >= 1_500) {
          lastObserveAt = now;
          const observedState = await verifyObservedAttemptDuringWait(runtime, attemptID, signal);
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

  async function startWorkspaceForSourceAccess(input: {
    workspaceID: string;
    userID: string;
    access: { projectID: string; changeID: string | null };
    write: boolean;
    signal: AbortSignal | undefined;
  }) {
    const { workspaceID, userID, access, write, signal } = input;
    const started = access.changeID
      ? write
        ? await runtime.startPersisted(access.changeID, userID)
        : await runtime.startPersisted(access.changeID, userID, { sourceOnly: true })
      : await runtime.start(access.projectID, userID, workspaceID);
    signal?.throwIfAborted();
    let startedAttemptID = started?.id;
    if (!startedAttemptID) {
      const [latest] = await database.db
        .select({ id: runtimeAttempt.id })
        .from(runtimeAttempt)
        .where(
          and(
            eq(runtimeAttempt.workspaceId, workspaceID),
            ne(runtimeAttempt.state, "provisioning"),
          ),
        )
        .orderBy(desc(runtimeAttempt.generation))
        .limit(1);
      startedAttemptID = latest?.id;
    }
    if (!startedAttemptID)
      throw new CommandError(
        "unavailable",
        "Workspace compute startup is unconfirmed. Keep your editor buffer and retry.",
      );
    await waitForAttemptReady(workspaceID, startedAttemptID, true, signal);
    return startedAttemptID;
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
    const authorize = () =>
      database.client.begin(async (sql) => {
        const access = write
          ? await workspaceWriteAuthorityIn(sql, workspaceID, userID)
          : await workspaceAuthorityIn(sql, workspaceID, userID, true);
        return { projectID: access.projectID, changeID: access.changeID };
      });
    const access = await authorize();
    const [attempt] = await database.db
      .select({
        id: runtimeAttempt.id,
        state: runtimeAttempt.state,
        computeWait: query<string | null>`${runtimeAttempt.meta}->>'computeWaitReason'`,
      })
      .from(runtimeAttempt)
      .where(
        and(eq(runtimeAttempt.workspaceId, workspaceID), ne(runtimeAttempt.state, "provisioning")),
      )
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1);
    if (expectedAttemptID && attempt?.id !== expectedAttemptID)
      throw new CommandError(
        "conflict",
        "Execution handle belongs to a different Runtime Attempt. It cannot wake replacement compute.",
      );
    if (attempt?.state === "pausing")
      throw new CommandError(
        "unavailable",
        "Compute is changing state. Keep your editor buffer and retry after it settles.",
      );
    if (closing()) throw new CommandError("unavailable", "Kabiro is stopping");
    signal?.throwIfAborted();
    if (sourceOnly && !expectedAttemptID && (!attempt || attempt.state === "stopped")) {
      const startedAttemptID = await startWorkspaceForSourceAccess({
        workspaceID,
        userID,
        access,
        write,
        signal,
      });
      await authorize();
      signal?.throwIfAborted();
      return startedAttemptID;
    }
    if (!attempt || UNUSABLE_ATTEMPT_STATES.has(attempt.state))
      throw new CommandError(
        "conflict",
        "Start this Workspace explicitly before accessing compute",
      );
    await wakeAttemptIfNeeded({
      workspaceID,
      userID,
      access,
      attempt,
      write,
      sourceOnly,
      signal,
    });
    signal?.throwIfAborted();
    await waitForAttemptReady(workspaceID, attempt.id, sourceOnly, signal);
    await authorize();
    signal?.throwIfAborted();
    return attempt.id;
  };
}
