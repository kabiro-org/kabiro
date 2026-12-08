import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createSignal, onCleanup, untrack } from "solid-js";
import type { NonTicketConversationSpace, StudioFocus } from "#domain/conversation/conversation";
import type { PersistedReceipt } from "../preferences/contracts";
import { getDesktopState, saveDesktopState } from "../../platform/server-functions/desktop";
import { serverCall } from "../../platform/server-functions/result";
import { startPersonalWorkspace } from "../../platform/server-functions/runtime";
import type { createKabiroWindowState } from "./kabiro-window-state";
import type { createDesktopReads } from "./reads";
import type { createDesktopLifecycleGuard } from "./window-state-machine";

export interface StudioQueuedPromptState {
  text: string;
  mode: "build" | "plan";
  focus?: StudioFocus | undefined;
}

export interface KabiroStudioStateDependencies {
  selectedProjectID: SourceAccessor<string | undefined>;
  canDevelopProject: () => boolean;
  windowState: ReturnType<typeof createKabiroWindowState>;
}

export function createKabiroStudioState(dependencies: KabiroStudioStateDependencies) {
  const { selectedProjectID, canDevelopProject, windowState } = dependencies;
  const [assistantSpace, setAssistantSpace] = createSignal<NonTicketConversationSpace>("project");
  const [activeStudioFocus, setActiveStudioFocus] = createSignal<StudioFocus | undefined>();
  const [studioWorkspaceID, setStudioWorkspaceID] = createSignal<string | undefined>();
  const [studioQueuedPrompt, setStudioQueuedPrompt] = createSignal<
    StudioQueuedPromptState | undefined
  >();

  // Sync the Orchestrator's isolated space ("project" | "system" | "agents") with the active Studio.
  createEffect(
    () => [windowState.workspaceVisible(), windowState.workspaceView()] as const,
    ([visible, view]) => {
      const next: NonTicketConversationSpace =
        visible && view === "system"
          ? "system"
          : visible && view === "agents"
            ? "agents"
            : "project";
      if (assistantSpace() !== next) {
        setAssistantSpace(next);
        setActiveStudioFocus(undefined);
      }
    },
  );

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
      void serverCall(
        startPersonalWorkspace({ ...{ signal: controller.signal }, data: [projectID] }),
      )
        .then((res) => {
          if (!controller.signal.aborted && selectedProjectID() === projectID && res.workspaceId) {
            setStudioWorkspaceID(res.workspaceId);
          }
        })
        .catch(() => {
          /* Workspace pre-warm is best-effort; fallback stays smooth if runtime is unavailable */
        });
      return () => controller.abort();
    },
  );

  return {
    assistantSpace,
    setAssistantSpace,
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
  chatOpen: Accessor<boolean>;
  chatThreadTicketID: SourceAccessor<string | undefined>;
  setChatThreadTicketID: Setter<string | undefined>;
  completedReceipts: SourceAccessor<PersistedReceipt[]>;
  setCompletedReceipts: Setter<PersistedReceipt[]>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  reads: ReturnType<typeof createDesktopReads>;
  lifecycle: ReturnType<typeof createDesktopLifecycleGuard>;
}

function applyHydratedDesktopChatState(options: {
  projectID: string;
  saved: { chatOpen: boolean; activeThreadTicketId: string | null };
  setChatThreadTicketID: Setter<string | undefined>;
  windowState: ReturnType<typeof createKabiroWindowState>;
  reads: ReturnType<typeof createDesktopReads>;
}) {
  const { projectID, saved, setChatThreadTicketID, windowState, reads } = options;
  const nextThread = saved.activeThreadTicketId ?? undefined;
  setChatThreadTicketID(nextThread);
  if (saved.chatOpen && !untrack(windowState.narrowViewport)) {
    if (untrack(windowState.desktopSpace) === "ticket") {
      windowState.setTicketChatOpen(true);
    }
    windowState.setSecondaryPane("chat");
    void reads.refreshConversation(projectID, nextThread).catch(() => undefined);
    return;
  }
  if (!saved.chatOpen && untrack(windowState.secondaryPane) === "chat") {
    windowState.setSecondaryPane(null);
    windowState.setTicketChatOpen(false);
  }
}

/**
 * Persists and hydrates per-project Desktop & Orchestrator state in PostgreSQL.
 */
export function bindKabiroDesktopPersistence(dependencies: KabiroDesktopPersistenceDependencies) {
  const {
    selectedProjectID,
    chatOpen,
    chatThreadTicketID,
    setChatThreadTicketID,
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
        setChatThreadTicketID(undefined);
        return;
      }
      const generation = ++desktopHydrationGeneration;
      const initialChatOpen = untrack(chatOpen);
      const initialThread = untrack(chatThreadTicketID);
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
            untrack(chatOpen) !== initialChatOpen || untrack(chatThreadTicketID) !== initialThread;
          if (!userAlreadyInteracted) {
            applyHydratedDesktopChatState({
              projectID,
              saved,
              setChatThreadTicketID,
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

  createEffect(
    () => ({
      projectID: selectedProjectID(),
      hydrated: hydratedDesktopProjectID(),
      chatOpen: chatOpen(),
      activeThreadTicketId: chatThreadTicketID() ?? null,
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
