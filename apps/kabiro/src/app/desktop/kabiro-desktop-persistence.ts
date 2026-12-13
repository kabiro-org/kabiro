import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createSignal, untrack } from "solid-js";
import { z } from "zod";
import type { StudioFocus } from "#domain/conversation";
import { retryPersonalWorkspaceStart } from "../../coding/workspace/ide-handshake";
import { startPersonalWorkspace } from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import { createChangeEffect } from "../realtime/reads";
import type { ChatTarget } from "./desktop-space-state";
import type { createKabiroWindowState, DesktopLifecycleGuard } from "./kabiro-window-state";
import type { createDesktopReads } from "./reads";

export const desktopStateSchema = z
  .object({
    chatOpen: z.boolean(),
    activeThreadTicketId: z.uuid().nullable(),
  })
  .strict();

export type DesktopState = z.infer<typeof desktopStateSchema>;

export interface StudioQueuedPromptState {
  text: string;
  mode: "build" | "plan";
  focus?: StudioFocus | undefined;
}

export interface KabiroStudioStateDependencies {
  selectedProjectID: SourceAccessor<string | undefined>;
  canDevelopProject: () => boolean;
  chatTarget: Accessor<ChatTarget>;
  windowState: Pick<
    ReturnType<typeof createKabiroWindowState>,
    "workspaceVisible" | "workspaceView" | "agentOpen"
  >;
}

/**
 * Owns Studio orchestrator handoff state and the single authoritative Personal Workspace
 * pre-warm / wake trigger (covers System Studio, Agents Studio, IDE, and Personal Coding chat).
 */
export function createKabiroStudioState(dependencies: KabiroStudioStateDependencies) {
  const { selectedProjectID, canDevelopProject, chatTarget, windowState } = dependencies;
  const [activeStudioFocus, setActiveStudioFocus] = createSignal<StudioFocus | undefined>();
  const [studioWorkspaceID, setStudioWorkspaceID] = createSignal<string | undefined>();
  const [studioQueuedPrompt, setStudioQueuedPrompt] = createSignal<
    StudioQueuedPromptState | undefined
  >();
  const [wakeNonce, setWakeNonce] = createSignal(0);

  createEffect(
    () => selectedProjectID(),
    () => {
      setActiveStudioFocus(undefined);
      setStudioWorkspaceID(undefined);
      setStudioQueuedPrompt(undefined);
    },
  );

  // Single authoritative Personal Workspace compute pre-warm / wake trigger (zero AI inference).
  createChangeEffect(
    () => {
      const projectID = selectedProjectID();
      if (!projectID || !canDevelopProject()) return undefined;
      const view = windowState.workspaceVisible() ? windowState.workspaceView() : undefined;
      const inStudioOrIDE = view === "system" || view === "agents" || view === "ide";
      const inPersonalCodingChat = windowState.agentOpen() && chatTarget().kind === "coding";
      if (!inStudioOrIDE && !inPersonalCodingChat) return undefined;
      return `${projectID}:${wakeNonce()}`;
    },
    (key) => {
      if (!key) return;
      const projectID = untrack(selectedProjectID);
      if (!projectID) return;
      const controller = new AbortController();
      void retryPersonalWorkspaceStart(
        () => serverCall(startPersonalWorkspace({ data: [projectID] })),
        {
          signal: controller.signal,
          onWorkspaceID: (workspaceID) => {
            if (!controller.signal.aborted && untrack(selectedProjectID) === projectID) {
              setStudioWorkspaceID(workspaceID);
            }
          },
        },
      );
      return () => controller.abort();
    },
  );

  return {
    activeStudioFocus,
    setActiveStudioFocus,
    studioWorkspaceID,
    studioQueuedPrompt,
    setStudioQueuedPrompt,
    wakePersonalWorkspace: () => setWakeNonce((n) => n + 1),
  };
}

export interface KabiroDesktopPersistenceDependencies {
  userID: string;
  signals: {
    selectedProjectID: SourceAccessor<string | undefined>;
    chatTarget: SourceAccessor<ChatTarget>;
    setChatTarget: Setter<ChatTarget>;
  };
  windowState: ReturnType<typeof createKabiroWindowState>;
  reads: ReturnType<typeof createDesktopReads>;
  lifecycle: DesktopLifecycleGuard;
}

const defaultDesktopState: DesktopState = {
  chatOpen: false,
  activeThreadTicketId: null,
};

export function desktopStateStorageKey(userID: string, projectID: string): string {
  return `kabiro:desktop-state:${userID}:${projectID}`;
}

export function readStoredDesktopState(userID: string, projectID: string): DesktopState {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return defaultDesktopState;
    const raw = storage.getItem(desktopStateStorageKey(userID, projectID));
    if (!raw) return defaultDesktopState;
    const parsed = desktopStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : defaultDesktopState;
  } catch {
    return defaultDesktopState;
  }
}

export function writeStoredDesktopState(
  userID: string,
  projectID: string,
  state: DesktopState,
): void {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return;
    const payload: DesktopState = {
      chatOpen: state.chatOpen,
      activeThreadTicketId: state.activeThreadTicketId,
    };
    storage.setItem(desktopStateStorageKey(userID, projectID), JSON.stringify(payload));
  } catch {
    // Ignore storage quota, private-mode, or SSR errors.
  }
}

function persistedTicketID(target: ChatTarget): string | null {
  return target.kind === "ticket" ? target.ticketID : null;
}

/**
 * Persists and hydrates per-project Desktop & Orchestrator state in browser localStorage.
 */
export function bindKabiroDesktopPersistence(dependencies: KabiroDesktopPersistenceDependencies) {
  const { userID, signals, windowState, reads, lifecycle } = dependencies;
  const [hydratedDesktopProjectID, setHydratedDesktopProjectID] = createSignal<string>();
  let lastSavedDesktopSignature = "";

  createEffect(
    () => signals.selectedProjectID(),
    (projectID) => {
      setHydratedDesktopProjectID(undefined);
      lastSavedDesktopSignature = "";
      if (!projectID) {
        signals.setChatTarget({ kind: "orchestrator" });
        return;
      }
      if (lifecycle.disposed) return;
      const saved = readStoredDesktopState(userID, projectID);
      const nextThread = saved.activeThreadTicketId ?? undefined;
      signals.setChatTarget(
        nextThread ? { kind: "ticket", ticketID: nextThread } : { kind: "orchestrator" },
      );
      if (saved.chatOpen && !untrack(windowState.narrowViewport)) {
        windowState.dockChat();
        void reads.refreshConversation(projectID, nextThread).catch(() => undefined);
      } else if (!saved.chatOpen) {
        windowState.closeChat();
      }
      lastSavedDesktopSignature = JSON.stringify({
        projectID,
        chatOpen: saved.chatOpen,
        activeThreadTicketId: saved.activeThreadTicketId,
      });
      setHydratedDesktopProjectID(projectID);
    },
  );

  createChangeEffect(
    () => ({
      projectID: signals.selectedProjectID(),
      hydrated: hydratedDesktopProjectID(),
      chatOpen: windowState.agentOpen(),
      activeThreadTicketId: persistedTicketID(signals.chatTarget()),
    }),
    ({ projectID, hydrated, chatOpen: nextChatOpen, activeThreadTicketId }) => {
      if (lifecycle.disposed || !projectID || hydrated !== projectID) return;
      const payload: DesktopState = {
        chatOpen: nextChatOpen,
        activeThreadTicketId,
      };
      const signature = JSON.stringify({ projectID, ...payload });
      if (signature === lastSavedDesktopSignature) return;
      lastSavedDesktopSignature = signature;
      writeStoredDesktopState(userID, projectID, payload);
    },
  );
}
