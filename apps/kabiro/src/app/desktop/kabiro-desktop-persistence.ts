import type { Setter, SourceAccessor } from "solid-js";
import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { retryPersonalWorkspaceStart } from "../../coding/workspace/ide-handshake";
import { getDesktopState, saveDesktopState } from "../../platform/server-functions/desktop";
import { serverCall } from "../../platform/server-functions/result";
import { startPersonalWorkspace } from "../../platform/server-functions/runtime";
import type { PersistedReceipt } from "../preferences/contracts";
import { createChangeEffect } from "../realtime/reads";
import type { ChatTarget } from "./desktop-space-state";
import type { createDesktopLifecycleGuard, createKabiroWindowState } from "./kabiro-window-state";
import type { createDesktopReads } from "./reads";

const personalWorkspaceListeners = new Set<(projectID: string, workspaceID: string) => void>();
const inFlightPersonalStarts = new Map<
  string,
  Promise<{ workspaceId?: string | null | undefined }>
>();

function notifyPersonalWorkspaceID(projectID: string, workspaceID: string) {
  for (const listener of personalWorkspaceListeners) {
    listener(projectID, workspaceID);
  }
}

function requestPersonalWorkspaceStart(
  projectID: string,
  signal?: AbortSignal,
): Promise<{ workspaceId?: string | null | undefined }> {
  const existing = inFlightPersonalStarts.get(projectID);
  if (existing) {
    if (!signal) return existing;
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new Error("Aborted"));
        return;
      }
      const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      void existing.then(
        (res) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        (cause) => {
          signal.removeEventListener("abort", onAbort);
          reject(cause);
        },
      );
    });
  }
  const pending = serverCall(startPersonalWorkspace({ data: [projectID] })).finally(() => {
    if (inFlightPersonalStarts.get(projectID) === pending) {
      inFlightPersonalStarts.delete(projectID);
    }
  });
  inFlightPersonalStarts.set(projectID, pending);
  return requestPersonalWorkspaceStart(projectID, signal);
}

/**
 * Starts or wakes a Personal Workspace silently with bounded exponential backoff
 * so transient startup glitches heal without prompting the user to click Retry.
 */
export function startPersonalWorkspaceWithRetry(
  projectID: string,
  options?: {
    signal?: AbortSignal | undefined;
    delaysMS?: readonly number[] | undefined;
    onWorkspaceID?: ((workspaceID: string) => void) | undefined;
    start?:
      | ((
          projectID: string,
          signal?: AbortSignal,
        ) => Promise<{ workspaceId?: string | null | undefined }>)
      | undefined;
  },
): Promise<string | undefined> {
  const invoke = options?.start ?? requestPersonalWorkspaceStart;
  return retryPersonalWorkspaceStart((signal) => invoke(projectID, signal), {
    signal: options?.signal,
    delaysMS: options?.delaysMS,
    onWorkspaceID: (workspaceID) => {
      options?.onWorkspaceID?.(workspaceID);
      notifyPersonalWorkspaceID(projectID, workspaceID);
    },
  });
}

export interface StudioQueuedPromptState {
  text: string;
  mode: "build" | "plan";
  focus?: StudioFocus | undefined;
}

export interface KabiroStudioStateDependencies {
  selectedProjectID: SourceAccessor<string | undefined>;
  canDevelopProject: () => boolean;
  windowState: Pick<
    ReturnType<typeof createKabiroWindowState>,
    "workspaceVisible" | "workspaceView"
  >;
}

export function createKabiroStudioState(dependencies: KabiroStudioStateDependencies) {
  const { selectedProjectID, canDevelopProject, windowState } = dependencies;
  const [activeStudioFocus, setActiveStudioFocus] = createSignal<StudioFocus | undefined>();
  const [studioWorkspaceID, setStudioWorkspaceID] = createSignal<string | undefined>();
  const [studioQueuedPrompt, setStudioQueuedPrompt] = createSignal<
    StudioQueuedPromptState | undefined
  >();

  const onWorkspaceDiscovered = (projectID: string, workspaceID: string) => {
    if (untrack(selectedProjectID) === projectID) {
      setStudioWorkspaceID(workspaceID);
    }
  };
  personalWorkspaceListeners.add(onWorkspaceDiscovered);
  onCleanup(() => personalWorkspaceListeners.delete(onWorkspaceDiscovered));

  createEffect(
    () => selectedProjectID(),
    () => {
      setActiveStudioFocus(undefined);
      setStudioWorkspaceID(undefined);
      setStudioQueuedPrompt(undefined);
    },
  );

  // Speculative background compute pre-warm (zero AI inference) whenever a Developer enters System Studio, Agents Studio, or IDE.
  createEffect(
    () =>
      `${selectedProjectID() ?? ""}:${canDevelopProject() ? "1" : "0"}:${windowState.workspaceVisible() ? "1" : "0"}:${windowState.workspaceView() ?? ""}`,
    () => {
      const projectID = selectedProjectID();
      const canDev = canDevelopProject();
      const visible = windowState.workspaceVisible();
      const view = windowState.workspaceView();
      if (!projectID || !canDev || !visible) return;
      if (view !== "system" && view !== "agents" && view !== "ide") return;
      const controller = new AbortController();
      void startPersonalWorkspaceWithRetry(projectID, {
        signal: controller.signal,
        onWorkspaceID: (workspaceID) => {
          if (!controller.signal.aborted && untrack(selectedProjectID) === projectID) {
            setStudioWorkspaceID(workspaceID);
          }
        },
      });
      return () => controller.abort();
    },
  );

  return {
    activeStudioFocus,
    setActiveStudioFocus,
    studioWorkspaceID,
    studioQueuedPrompt,
    setStudioQueuedPrompt,
  };
}

export function appendCompletedReceipt(
  existing: readonly PersistedReceipt[],
  receipt: {
    id: string;
    ticketId?: string | null | undefined;
    ref?: string | null | undefined;
    label: string;
  },
): PersistedReceipt[] {
  const next: PersistedReceipt = {
    id: receipt.id,
    ticketId: receipt.ticketId ?? null,
    ref: receipt.ref ?? null,
    label: receipt.label,
    completedAt: new Date().toISOString(),
  };
  return [next, ...existing.filter((entry) => entry.id !== next.id)].slice(0, 12);
}

export interface KabiroDesktopPersistenceDependencies {
  selectedProjectID: SourceAccessor<string | undefined>;
  chatTarget: SourceAccessor<ChatTarget>;
  setChatTarget: Setter<ChatTarget>;
  completedReceipts: SourceAccessor<PersistedReceipt[]>;
  setCompletedReceipts: Setter<PersistedReceipt[]>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  reads: ReturnType<typeof createDesktopReads>;
  lifecycle: ReturnType<typeof createDesktopLifecycleGuard>;
}

function persistedTicketID(target: ChatTarget): string | null {
  return target.kind === "ticket" ? target.ticketID : null;
}

function applyHydratedDesktopChatState(options: {
  projectID: string;
  saved: { chatOpen: boolean; activeThreadTicketId: string | null };
  setChatTarget: Setter<ChatTarget>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  reads: ReturnType<typeof createDesktopReads>;
}) {
  const { projectID, saved, setChatTarget, windowState, reads } = options;
  const nextThread = saved.activeThreadTicketId ?? undefined;
  setChatTarget(nextThread ? { kind: "ticket", ticketID: nextThread } : { kind: "orchestrator" });
  if (saved.chatOpen && !untrack(windowState.narrowViewport)) {
    windowState.setSecondaryPane(null);
    windowState.setRuntimeSplit("none");
    windowState.setChatDock("docked");
    void reads.refreshConversation(projectID, nextThread).catch(() => undefined);
    return;
  }
  if (!saved.chatOpen) {
    windowState.setChatDock("closed");
  }
}

/**
 * Persists and hydrates per-project Desktop & Orchestrator state in PostgreSQL.
 */
export function bindKabiroDesktopPersistence(dependencies: KabiroDesktopPersistenceDependencies) {
  const {
    selectedProjectID,
    chatTarget,
    setChatTarget,
    completedReceipts,
    setCompletedReceipts,
    windowState,
    reads,
    lifecycle,
  } = dependencies;

  const [hydratedDesktopProjectID, setHydratedDesktopProjectID] = createSignal<string>();
  let desktopHydrationGeneration = 0;
  let lastSavedDesktopSignature = "";
  let desktopSaveTimer: ReturnType<typeof setTimeout> | undefined;

  onCleanup(() => {
    if (desktopSaveTimer) clearTimeout(desktopSaveTimer);
  });

  createEffect(
    () => selectedProjectID(),
    (projectID) => {
      if (desktopSaveTimer) {
        clearTimeout(desktopSaveTimer);
        desktopSaveTimer = undefined;
      }
      setHydratedDesktopProjectID(undefined);
      lastSavedDesktopSignature = "";
      if (!projectID) {
        setCompletedReceipts([]);
        setChatTarget({ kind: "orchestrator" });
        return;
      }
      const generation = ++desktopHydrationGeneration;
      const initialChatDock = untrack(windowState.chatDock);
      const initialTarget = untrack(chatTarget);
      void serverCall(getDesktopState({ data: [projectID] }))
        .then((saved) => {
          if (
            lifecycle.disposed ||
            generation !== desktopHydrationGeneration ||
            untrack(selectedProjectID) !== projectID
          )
            return;
          setCompletedReceipts(saved.completedReceipts);
          const userAlreadyInteracted =
            untrack(windowState.chatDock) !== initialChatDock ||
            untrack(chatTarget) !== initialTarget;
          if (!userAlreadyInteracted) {
            applyHydratedDesktopChatState({
              projectID,
              saved,
              setChatTarget,
              windowState,
              reads,
            });
          }
          lastSavedDesktopSignature = JSON.stringify({
            projectID,
            chatOpen: saved.chatOpen,
            activeThreadTicketId: saved.activeThreadTicketId,
            completedReceipts: saved.completedReceipts,
          });
          setHydratedDesktopProjectID(projectID);
        })
        .catch(() => {
          if (
            !lifecycle.disposed &&
            generation === desktopHydrationGeneration &&
            untrack(selectedProjectID) === projectID
          ) {
            setHydratedDesktopProjectID(projectID);
          }
        });
    },
  );

  createChangeEffect(
    () => ({
      projectID: selectedProjectID(),
      hydrated: hydratedDesktopProjectID(),
      chatOpen: windowState.chatDock() !== "closed",
      activeThreadTicketId: persistedTicketID(chatTarget()),
      receipts: completedReceipts(),
    }),
    ({ projectID, hydrated, chatOpen: nextChatOpen, activeThreadTicketId, receipts }) => {
      if (!projectID || hydrated !== projectID) return;
      const payload = {
        chatOpen: nextChatOpen,
        activeThreadTicketId,
        completedReceipts: receipts,
      };
      const signature = JSON.stringify({ projectID, ...payload });
      if (signature === lastSavedDesktopSignature) return;
      if (desktopSaveTimer) clearTimeout(desktopSaveTimer);
      desktopSaveTimer = setTimeout(() => {
        desktopSaveTimer = undefined;
        if (lifecycle.disposed || untrack(selectedProjectID) !== projectID) return;
        lastSavedDesktopSignature = signature;
        void serverCall(saveDesktopState({ data: [projectID, payload] })).catch(() => undefined);
      }, 220);
    },
  );
}
