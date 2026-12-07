import type { ServerWebSocket } from "bun";

const DEFAULT_PREVIEW_DESKTOP_IDLE_MS = 10 * 60 * 1_000;

export type DesktopVncSocketData = {
  kind: "desktop-vnc";
  mode: "qa-live" | "preview";
  readOnly: boolean;
  userID: string;
  sessionId?: string;
  attemptID?: string;
};

export interface DesktopVncBackend {
  openVnc(
    sessionId: string,
    options: {
      readOnly: boolean;
      onData: (chunk: Uint8Array) => void;
      onClose: (reason?: string) => void;
    },
  ): Promise<{ send(chunk: Uint8Array): void; close(): void }>;
  findLiveSessionForAttempt(attemptId: string): string | undefined;
  sessionBelongsToChange(sessionId: string, changeId: string): boolean;
}

interface AttachedVnc {
  stream: { send(chunk: Uint8Array): void; close(): void };
  sessionId: string;
  attemptID?: string | undefined;
  readOnly: boolean;
}

/**
 * Bridges browser WebSockets (`@novnc/novnc`) to an active Substrate Desktop
 * Actor's multiplexed VNC relay over the existing inbound mTLS WebSocket.
 *
 * - QA Live mode strictly enforces `readOnly: true` (both here and server-side
 *   in the Go `rfbReadOnlyFilter` inside `kabiro-native-browser`).
 * - Interactive Preview mode tracks viewer counts and schedules idle cleanup
 *   after `idleTimeoutMs` (default 10 minutes) once the last viewer disconnects.
 */
export function createDesktopVncHandler(
  backend: DesktopVncBackend,
  options: {
    idleTimeoutMs?: number;
    ensurePreviewSession?: (attemptID: string, userID: string) => Promise<string | undefined>;
    onPreviewIdle?: (attemptID: string) => void | Promise<void>;
  } = {},
) {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_PREVIEW_DESKTOP_IDLE_MS;
  const attached = new WeakMap<ServerWebSocket<DesktopVncSocketData>, AttachedVnc>();
  const attemptSockets = new Map<string, Set<ServerWebSocket<DesktopVncSocketData>>>();
  const previewViewerCounts = new Map<string, number>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function trackAttemptSocket(
    attemptID: string | undefined,
    socket: ServerWebSocket<DesktopVncSocketData>,
  ) {
    if (!attemptID) return;
    let set = attemptSockets.get(attemptID);
    if (!set) {
      set = new Set();
      attemptSockets.set(attemptID, set);
    }
    set.add(socket);
  }

  function untrackAttemptSocket(
    attemptID: string | undefined,
    socket: ServerWebSocket<DesktopVncSocketData>,
  ) {
    if (!attemptID) return;
    const set = attemptSockets.get(attemptID);
    if (!set) return;
    set.delete(socket);
    if (set.size === 0) attemptSockets.delete(attemptID);
  }

  function cancelIdleTimer(attemptID: string) {
    const existing = idleTimers.get(attemptID);
    if (existing) {
      clearTimeout(existing);
      idleTimers.delete(attemptID);
    }
  }

  function scheduleIdleCleanup(attemptID: string) {
    if (!options.onPreviewIdle) return;
    cancelIdleTimer(attemptID);
    const timer = setTimeout(() => {
      idleTimers.delete(attemptID);
      if ((previewViewerCounts.get(attemptID) ?? 0) === 0) {
        void Promise.resolve(options.onPreviewIdle?.(attemptID)).catch(() => {});
      }
    }, idleTimeoutMs);
    idleTimers.set(attemptID, timer);
  }

  function decrementPreviewViewer(attemptID: string) {
    const next = Math.max(0, (previewViewerCounts.get(attemptID) ?? 1) - 1);
    if (next === 0) {
      previewViewerCounts.delete(attemptID);
      scheduleIdleCleanup(attemptID);
    } else {
      previewViewerCounts.set(attemptID, next);
    }
  }

  async function resolveVncSessionId(data: DesktopVncSocketData) {
    const existing =
      data.sessionId ??
      (data.attemptID ? backend.findLiveSessionForAttempt(data.attemptID) : undefined);
    if (existing) return existing;
    if (data.mode === "preview" && data.attemptID && options.ensurePreviewSession) {
      return options.ensurePreviewSession(data.attemptID, data.userID);
    }
    return undefined;
  }

  function openVncStreamForSocket(
    socket: ServerWebSocket<DesktopVncSocketData>,
    resolvedSessionId: string,
    enforcedReadOnly: boolean,
  ) {
    return backend.openVnc(resolvedSessionId, {
      readOnly: enforcedReadOnly,
      onData(chunk) {
        if (socket.readyState === 1) socket.sendBinary(chunk);
      },
      onClose(reason) {
        if (socket.readyState === 1) {
          socket.close(1000, reason?.slice(0, 120) ?? "Virtual desktop closed");
        }
      },
    });
  }

  async function attachSocketToSession(socket: ServerWebSocket<DesktopVncSocketData>) {
    const { mode, readOnly, attemptID } = socket.data;
    const enforcedReadOnly = mode === "qa-live" ? true : readOnly;
    const isPreview = mode === "preview" && Boolean(attemptID);
    const resolvedSessionId = await resolveVncSessionId(socket.data);
    if (!resolvedSessionId) {
      if (socket.readyState === 1) {
        socket.close(1013, "No active virtual desktop session for this target");
      }
      return;
    }
    if (socket.readyState !== 1) {
      if (isPreview && attemptID && (previewViewerCounts.get(attemptID) ?? 0) === 0) {
        scheduleIdleCleanup(attemptID);
      }
      return;
    }
    if (isPreview && attemptID) {
      cancelIdleTimer(attemptID);
      previewViewerCounts.set(attemptID, (previewViewerCounts.get(attemptID) ?? 0) + 1);
    }
    const stream = await openVncStreamForSocket(socket, resolvedSessionId, enforcedReadOnly);
    if (socket.readyState !== 1) {
      stream.close();
      if (isPreview && attemptID) decrementPreviewViewer(attemptID);
      return;
    }
    attached.set(socket, {
      stream,
      sessionId: resolvedSessionId,
      attemptID,
      readOnly: enforcedReadOnly,
    });
    trackAttemptSocket(attemptID, socket);
  }

  return {
    open(socket: ServerWebSocket<DesktopVncSocketData>) {
      void attachSocketToSession(socket).catch((cause) => {
        if (socket.readyState === 1) {
          socket.close(
            1011,
            cause instanceof Error ? cause.message.slice(0, 120) : "Virtual desktop unavailable",
          );
        }
      });
    },

    message(socket: ServerWebSocket<DesktopVncSocketData>, message: string | Buffer) {
      const current = attached.get(socket);
      if (!current) return;
      const bytes =
        typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
      current.stream.send(bytes);
    },

    close(socket: ServerWebSocket<DesktopVncSocketData>) {
      const current = attached.get(socket);
      if (current) {
        attached.delete(socket);
        current.stream.close();
      }
      untrackAttemptSocket(socket.data.attemptID, socket);
      if (socket.data.mode === "preview" && socket.data.attemptID) {
        decrementPreviewViewer(socket.data.attemptID);
      }
    },

    cleanupAttempt(attemptID: string) {
      cancelIdleTimer(attemptID);
      previewViewerCounts.delete(attemptID);
      const sockets = attemptSockets.get(attemptID);
      if (sockets) {
        attemptSockets.delete(attemptID);
        for (const socket of sockets) {
          const current = attached.get(socket);
          if (current) {
            attached.delete(socket);
            current.stream.close();
          }
          if (socket.readyState === 1) {
            socket.close(1000, "Workspace paused or stopped");
          }
        }
      }
    },

    activePreviewViewers(attemptID: string) {
      return previewViewerCounts.get(attemptID) ?? 0;
    },

    hasLiveSessionForChange(sessionId: string, changeId: string) {
      return backend.sessionBelongsToChange(sessionId, changeId);
    },
  };
}
