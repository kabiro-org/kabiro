import { eq } from "drizzle-orm";
import type { createDatabase } from "#db/client";
import { workspace } from "#db/schema";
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
  const accessReady = (id: string, state: string, sourceOnly: boolean) =>
    sourceOnly
      ? (state === "starting" || state === "ready") && hub.sourceConnected(id)
      : state === "ready" && hub.ready(id);

  async function waitUntilReady(
    workspaceID: string,
    sourceOnly: boolean,
    signal: AbortSignal | undefined,
  ) {
    const checkOpen = () => {
      signal?.throwIfAborted();
      if (closing())
        throw new CommandError("unavailable", "Kabiro is stopping. No operation was dispatched.");
    };
    const ready = await ensureAttemptReady({
      attemptID: workspaceID,
      hub,
      signal,
      minWaitMS: 10,
      observeIntervalMS: 5_000,
      fastReady: () => {
        checkOpen();
        return sourceOnly ? hub.sourceConnected(workspaceID) : hub.ready(workspaceID);
      },
      observe: async () => {
        checkOpen();
        const [current] = await database.db
          .select({ state: workspace.state })
          .from(workspace)
          .where(eq(workspace.id, workspaceID))
          .limit(1);
        if (!current)
          throw new CommandError("conflict", "Workspace compute changed during preparation");
        if (accessReady(workspaceID, current.state, sourceOnly)) return "done";
        const observed = await runtime.get(workspaceID);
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
        return accessReady(workspaceID, observed.state, sourceOnly) ? "done" : "wait";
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

  async function wakePausedWorkspace(
    access: AuthorizedWorkspaceRow,
    workspaceID: string,
    userID: string,
    sourceOnly: boolean,
    write: boolean,
    signal: AbortSignal | undefined,
  ) {
    if (sourceOnly && !write) return void (await runtime.resumeForSource(workspaceID, userID));
    if (!write)
      await resolveAuthorizedWorkspaceIn(database.db, { workspaceID, userID }, { write: true });
    signal?.throwIfAborted();
    await (access.changeID
      ? runtime.startPersisted(access.changeID, userID)
      : runtime.start(access.projectID, userID, workspaceID));
  }

  return async function ensureWorkspaceReady(
    workspaceID: string,
    userID: string,
    options: WorkspaceReadyOptions = {},
  ): Promise<string> {
    const { write = true, signal, sourceOnly = false } = options;
    signal?.throwIfAborted();
    const access =
      options.authorized ??
      (await resolveAuthorizedWorkspaceIn(
        database.db,
        { workspaceID, userID },
        { write, attempt: "latest" },
      ));
    if (closing()) throw new CommandError("unavailable", "Kabiro is stopping");
    signal?.throwIfAborted();

    const { attemptID, attemptState } = access;
    if (sourceOnly && (!attemptID || attemptState === "stopped")) {
      await (access.changeID
        ? runtime.startPersisted(access.changeID, userID, write ? undefined : { sourceOnly: true })
        : runtime.start(access.projectID, userID, workspaceID));
      signal?.throwIfAborted();
      await waitUntilReady(workspaceID, true, signal);
      signal?.throwIfAborted();
      return workspaceID;
    }
    if (!attemptID || !attemptState || attemptState === "stopped" || attemptState === "failed")
      throw new CommandError(
        "conflict",
        "Start this Workspace explicitly before accessing compute",
      );
    if (accessReady(workspaceID, attemptState, sourceOnly)) return workspaceID;
    if (attemptState === "paused")
      await wakePausedWorkspace(access, workspaceID, userID, sourceOnly, write, signal);
    signal?.throwIfAborted();
    await waitUntilReady(workspaceID, sourceOnly, signal);
    signal?.throwIfAborted();
    return workspaceID;
  };
}
