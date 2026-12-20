import { desc, eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { runtimeAttempt } from "#db/schema";
import {
  type AuthorizedWorkspaceRow,
  resolveAuthorizedWorkspaceIn,
} from "../../platform/access/workspace";
import { CommandError } from "../../shared/command-error";
import { type createRuntimeController, ensureAttemptReady, type RuntimeHub } from "../runtime/api";

export type WorkspaceRuntime = Pick<
  ReturnType<typeof createRuntimeController>,
  "start" | "startPersisted" | "resumeForSource" | "get"
>;
export type WorkspaceReadyOptions = {
  write?: boolean;
  expectedAttemptID?: string;
  signal?: AbortSignal;
  sourceOnly?: boolean;
  authorized?: AuthorizedWorkspaceRow;
};

const WAITABLE_STATES = new Set(["starting", "ready", "paused"]);

export function createEnsureWorkspaceReady(
  database: ReturnType<typeof createDatabase>,
  hub: Pick<RuntimeHub, "ready" | "sourceConnected"> & Partial<Pick<RuntimeHub, "waitForUpdate">>,
  runtime: WorkspaceRuntime,
  closing: () => boolean = () => false,
) {
  const latestAttempt = (workspaceID: string) =>
    database.db
      .select({
        id: runtimeAttempt.id,
        state: runtimeAttempt.state,
        computeWait: runtimeAttempt.computeWaitReason,
      })
      .from(runtimeAttempt)
      .where(eq(runtimeAttempt.workspaceId, workspaceID))
      .orderBy(desc(runtimeAttempt.generation))
      .limit(1)
      .then(([row]) => row);

  const accessReady = (id: string, state: string, sourceOnly: boolean) =>
    sourceOnly
      ? (state === "starting" || state === "ready") && hub.sourceConnected(id)
      : state === "ready" && hub.ready(id);

  async function waitUntilReady(
    workspaceID: string,
    attemptID: string,
    sourceOnly: boolean,
    signal: AbortSignal | undefined,
  ) {
    const checkOpen = () => {
      signal?.throwIfAborted();
      if (closing())
        throw new CommandError("unavailable", "Kabiro is stopping. No operation was dispatched.");
    };
    const ready = await ensureAttemptReady({
      attemptID,
      hub,
      signal,
      minWaitMS: 10,
      observeIntervalMS: 5_000,
      fastReady: () => {
        checkOpen();
        return sourceOnly ? hub.sourceConnected(attemptID) : hub.ready(attemptID);
      },
      observe: async () => {
        checkOpen();
        const current = await latestAttempt(workspaceID);
        if (current?.id !== attemptID)
          throw new CommandError("conflict", "Workspace compute changed during preparation");
        if (accessReady(attemptID, current.state, sourceOnly)) return "done";
        const observed = await runtime.get(attemptID);
        signal?.throwIfAborted();
        if (observed?.state === "starting" && observed.native?.state === "ACTOR_STATE_SUSPENDED")
          throw new CommandError(
            "unavailable",
            "Compute startup is unconfirmed. No operation was dispatched; observe the existing startup before retrying.",
          );
        if (!observed || !WAITABLE_STATES.has(observed.state))
          throw new CommandError(
            "conflict",
            "Compute is unavailable. Observe its recorded outcome before retrying.",
          );
        return accessReady(attemptID, observed.state, sourceOnly) ? "done" : "wait";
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

  const startSourceOnly = async (
    access: AuthorizedWorkspaceRow,
    workspaceID: string,
    userID: string,
    write: boolean,
    signal: AbortSignal | undefined,
  ) => {
    const started = access.changeID
      ? await runtime.startPersisted(
          access.changeID,
          userID,
          write ? undefined : { sourceOnly: true },
        )
      : await runtime.start(access.projectID, userID, workspaceID);
    signal?.throwIfAborted();
    const id = started?.id ?? (await latestAttempt(workspaceID))?.id;
    if (!id)
      throw new CommandError(
        "unavailable",
        "Workspace compute startup is unconfirmed. Keep your editor buffer and retry.",
      );
    await waitUntilReady(workspaceID, id, true, signal);
    signal?.throwIfAborted();
    return id;
  };

  const wakeAttempt = async (
    access: AuthorizedWorkspaceRow,
    workspaceID: string,
    userID: string,
    attemptID: string,
    sourceOnly: boolean,
    write: boolean,
    signal: AbortSignal | undefined,
  ) => {
    if (sourceOnly && !write) return void (await runtime.resumeForSource(attemptID, userID));
    if (!write)
      await resolveAuthorizedWorkspaceIn(database.db, { workspaceID, userID }, { write: true });
    signal?.throwIfAborted();
    await (access.changeID
      ? runtime.startPersisted(access.changeID, userID)
      : runtime.start(access.projectID, userID, workspaceID));
  };

  return async function ensureWorkspaceReady(
    workspaceID: string,
    userID: string,
    options: WorkspaceReadyOptions = {},
  ): Promise<string> {
    const { write = true, expectedAttemptID, signal, sourceOnly = false } = options;
    signal?.throwIfAborted();
    const access =
      options.authorized ??
      (await resolveAuthorizedWorkspaceIn(
        database.db,
        { workspaceID, userID },
        { write, attempt: "latest" },
      ));
    const { attemptID, attemptState } = access;
    if (expectedAttemptID && attemptID !== expectedAttemptID)
      throw new CommandError(
        "conflict",
        "Execution handle belongs to a different Runtime Attempt. It cannot wake replacement compute.",
      );
    if (closing()) throw new CommandError("unavailable", "Kabiro is stopping");
    signal?.throwIfAborted();
    if (sourceOnly && !expectedAttemptID && (!attemptID || attemptState === "stopped"))
      return startSourceOnly(access, workspaceID, userID, write, signal);
    if (!attemptID || !attemptState || attemptState === "stopped" || attemptState === "failed")
      throw new CommandError(
        "conflict",
        "Start this Workspace explicitly before accessing compute",
      );
    if (accessReady(attemptID, attemptState, sourceOnly)) return attemptID;
    const needsWake =
      attemptState === "paused" ||
      (attemptState === "starting" &&
        (await latestAttempt(workspaceID))?.computeWait === "compute-capacity");
    if (needsWake)
      await wakeAttempt(access, workspaceID, userID, attemptID, sourceOnly, write, signal);
    signal?.throwIfAborted();
    await waitUntilReady(workspaceID, attemptID, sourceOnly, signal);
    signal?.throwIfAborted();
    return attemptID;
  };
}
