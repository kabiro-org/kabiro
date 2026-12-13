import type { Accessor, Setter, SourceAccessor } from "solid-js";
import { createEffect, createSignal, untrack } from "solid-js";
import type { StudioFocus } from "#domain/conversation";
import { retryPersonalWorkspaceStart } from "../../coding/workspace/ide-handshake";
import { startPersonalWorkspace } from "../../platform/server-functions/coding";
import { serverCall } from "../../platform/server-functions/result";
import {
  type DesktopState,
  desktopStateSchema,
  type PersistedReceipt,
} from "../preferences/contracts";
import { createChangeEffect } from "../realtime/reads";
import type { ChatTarget } from "./desktop-space-state";
import type { createKabiroWindowState, DesktopLifecycleGuard } from "./kabiro-window-state";
import type { createDesktopReads } from "./reads";

export type { DesktopState, PersistedReceipt } from "../preferences/contracts";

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
  userID: string;
  signals: {
    selectedProjectID: SourceAccessor<string | undefined>;
    chatTarget: SourceAccessor<ChatTarget>;
    setChatTarget: Setter<ChatTarget>;
    completedReceipts: SourceAccessor<PersistedReceipt[]>;
    setCompletedReceipts: Setter<PersistedReceipt[]>;
  };
  windowState: ReturnType<typeof createKabiroWindowState>;
  reads: ReturnType<typeof createDesktopReads>;
  lifecycle: DesktopLifecycleGuard;
}

const defaultDesktopState: DesktopState = {
  chatOpen: false,
  activeThreadTicketId: null,
  completedReceipts: [],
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
      completedReceipts: state.completedReceipts.slice(0, 12).map((entry) => ({
        id: entry.id,
        ticketId: entry.ticketId ?? null,
        ref: entry.ref ?? null,
        label: entry.label,
        completedAt: entry.completedAt,
      })),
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
        signals.setCompletedReceipts([]);
        signals.setChatTarget({ kind: "orchestrator" });
        return;
      }
      if (lifecycle.disposed) return;
      const saved = readStoredDesktopState(userID, projectID);
      signals.setCompletedReceipts(saved.completedReceipts);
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
        completedReceipts: saved.completedReceipts,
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
      receipts: signals.completedReceipts(),
    }),
    ({ projectID, hydrated, chatOpen: nextChatOpen, activeThreadTicketId, receipts }) => {
      if (lifecycle.disposed || !projectID || hydrated !== projectID) return;
      const payload: DesktopState = {
        chatOpen: nextChatOpen,
        activeThreadTicketId,
        completedReceipts: receipts,
      };
      const signature = JSON.stringify({ projectID, ...payload });
      if (signature === lastSavedDesktopSignature) return;
      lastSavedDesktopSignature = signature;
      writeStoredDesktopState(userID, projectID, payload);
    },
  );
}
