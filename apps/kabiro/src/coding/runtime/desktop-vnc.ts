import type { ServerWebSocket } from "bun";

const DEFAULT_PREVIEW_DESKTOP_IDLE_MS = 10 * 60 * 1_000;

export type DesktopVncSocketData = {
  kind: "desktop-vnc";
  mode: "qa-live" | "preview";
  readOnly: boolean;
  userID: string;
  sessionId?: string;
  sessionID?: string;
  changeId?: string;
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

type VncSocket = ServerWebSocket<DesktopVncSocketData>;
type AttachedVnc = {
  stream: { send(chunk: Uint8Array): void; close(): void };
  sessionId: string;
  attemptID?: string | undefined;
  readOnly: boolean;
};

export function createDesktopVncHandler(
  backend: DesktopVncBackend,
  options: {
    idleTimeoutMs?: number;
    ensurePreviewSession?: (attemptID: string, userID: string) => Promise<string | undefined>;
    onPreviewIdle?: (attemptID: string) => void | Promise<void>;
  } = {},
) {
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_PREVIEW_DESKTOP_IDLE_MS;
  const activeSockets = new Set<VncSocket>();
  const attached = new WeakMap<VncSocket, AttachedVnc>();
  const countedPreviewViewers = new WeakSet<VncSocket>();
  const attemptSockets = new Map<string, Set<VncSocket>>();
  const previewViewerCounts = new Map<string, number>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function detachSocket(socket: VncSocket) {
    const current = attached.get(socket);
    if (!current) return;
    attached.delete(socket);
    current.stream.close();
  }

  function cancelIdleTimer(attemptID: string) {
    const existing = idleTimers.get(attemptID);
    if (!existing) return;
    clearTimeout(existing);
    idleTimers.delete(attemptID);
  }

  function scheduleIdleCleanup(attemptID: string) {
    if (!options.onPreviewIdle) return;
    cancelIdleTimer(attemptID);
    idleTimers.set(
      attemptID,
      setTimeout(() => {
        idleTimers.delete(attemptID);
        if ((previewViewerCounts.get(attemptID) ?? 0) === 0)
          void Promise.resolve(options.onPreviewIdle?.(attemptID)).catch(() => {});
      }, idleTimeoutMs),
    );
  }

  function decrementPreviewViewer(attemptID: string) {
    const next = Math.max(0, (previewViewerCounts.get(attemptID) ?? 1) - 1);
    if (next === 0) {
      previewViewerCounts.delete(attemptID);
      scheduleIdleCleanup(attemptID);
    } else previewViewerCounts.set(attemptID, next);
  }

  function releasePreviewViewer(socket: VncSocket) {
    if (!countedPreviewViewers.delete(socket)) return;
    const { attemptID } = socket.data;
    if (attemptID) decrementPreviewViewer(attemptID);
  }

  function cleanupSocket(socket: VncSocket) {
    activeSockets.delete(socket);
    detachSocket(socket);
    const { attemptID } = socket.data;
    if (attemptID) {
      const set = attemptSockets.get(attemptID);
      set?.delete(socket);
      if (set?.size === 0) attemptSockets.delete(attemptID);
    }
    releasePreviewViewer(socket);
  }

  function revokeSocket(socket: VncSocket, reason: string) {
    cleanupSocket(socket);
    if (socket.readyState === 1) socket.close(1008, reason.slice(0, 120));
  }

  function resolveSessionId(data: DesktopVncSocketData) {
    const existing =
      data.sessionId ??
      (data.attemptID ? backend.findLiveSessionForAttempt(data.attemptID) : undefined);
    if (existing) return Promise.resolve(existing);
    if (data.mode === "preview" && data.attemptID && options.ensurePreviewSession)
      return options.ensurePreviewSession(data.attemptID, data.userID);
    return Promise.resolve(undefined);
  }

  const openVncStream = (socket: VncSocket, sessionId: string, readOnly: boolean) =>
    backend.openVnc(sessionId, {
      readOnly,
      onData: (chunk) => {
        if (socket.readyState === 1) socket.sendBinary(chunk);
      },
      onClose: (reason) => {
        if (socket.readyState === 1)
          socket.close(1000, reason?.slice(0, 120) ?? "Virtual desktop closed");
      },
    });

  const trackAttemptSocket = (attemptID: string | undefined, socket: VncSocket) => {
    if (!attemptID) return;
    const set = attemptSockets.get(attemptID) ?? new Set<VncSocket>();
    set.add(socket);
    attemptSockets.set(attemptID, set);
  };

  async function attachSocketToSession(socket: VncSocket) {
    const { mode, readOnly, attemptID } = socket.data;
    const enforcedReadOnly = mode === "qa-live" ? true : readOnly;
    const previewAttemptID = mode === "preview" ? attemptID : undefined;
    const resolvedSessionId = await resolveSessionId(socket.data);
    if (!resolvedSessionId) {
      activeSockets.delete(socket);
      if (socket.readyState === 1)
        socket.close(1013, "No active virtual desktop session for this target");
      return;
    }
    if (!activeSockets.has(socket) || socket.readyState !== 1) {
      activeSockets.delete(socket);
      if (previewAttemptID && (previewViewerCounts.get(previewAttemptID) ?? 0) === 0)
        scheduleIdleCleanup(previewAttemptID);
      return;
    }
    if (previewAttemptID) {
      cancelIdleTimer(previewAttemptID);
      previewViewerCounts.set(
        previewAttemptID,
        (previewViewerCounts.get(previewAttemptID) ?? 0) + 1,
      );
      countedPreviewViewers.add(socket);
    }
    const stream = await openVncStream(socket, resolvedSessionId, enforcedReadOnly);
    if (!activeSockets.has(socket) || socket.readyState !== 1) {
      activeSockets.delete(socket);
      stream.close();
      releasePreviewViewer(socket);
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
    open(socket: VncSocket) {
      activeSockets.add(socket);
      void attachSocketToSession(socket).catch((cause) => {
        cleanupSocket(socket);
        if (socket.readyState === 1)
          socket.close(
            1011,
            cause instanceof Error ? cause.message.slice(0, 120) : "Virtual desktop unavailable",
          );
      });
    },
    message(socket: VncSocket, message: string | Buffer) {
      const current = attached.get(socket);
      if (!current) return;
      current.stream.send(
        typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message),
      );
    },
    close(socket: VncSocket) {
      cleanupSocket(socket);
    },
    cleanupAttempt(attemptID: string) {
      cancelIdleTimer(attemptID);
      previewViewerCounts.delete(attemptID);
      const sockets = attemptSockets.get(attemptID);
      if (!sockets) return;
      attemptSockets.delete(attemptID);
      for (const socket of sockets) {
        activeSockets.delete(socket);
        countedPreviewViewers.delete(socket);
        detachSocket(socket);
        if (socket.readyState === 1) socket.close(1000, "Workspace paused or stopped");
      }
    },
    revokeUser(userID: string, reason = "Session access revoked") {
      for (const socket of [...activeSockets]) {
        if (socket.data.userID === userID) revokeSocket(socket, reason);
      }
    },
    async sweep(isAuthorized: (data: DesktopVncSocketData) => Promise<boolean>): Promise<void> {
      for (const socket of [...activeSockets]) {
        if (!activeSockets.has(socket)) continue;
        if (!(await isAuthorized(socket.data))) {
          if (!activeSockets.has(socket)) continue;
          revokeSocket(socket, "Session access revoked");
        }
      }
    },
    activePreviewViewers: (attemptID: string) => previewViewerCounts.get(attemptID) ?? 0,
    hasLiveSessionForChange: (sessionId: string, changeId: string) =>
      backend.sessionBelongsToChange(sessionId, changeId),
  };
}
