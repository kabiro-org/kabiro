import type { ServerWebSocket } from "bun";

const DEFAULT_PREVIEW_DESKTOP_IDLE_MS = 10 * 60 * 1_000;

export type DesktopVncSocketData = {
  kind: "desktop-vnc";
  userID: string;
  sessionID?: string;
  attemptID?: string;
};

export interface DesktopVncBackend {
  openVnc(
    sessionId: string,
    options: {
      onData: (chunk: Uint8Array) => void;
      onClose: (reason?: string) => void;
    },
  ): Promise<{ send(chunk: Uint8Array): void; close(): void }>;
  findLiveSessionForAttempt(attemptId: string): string | undefined;
}

type VncSocket = ServerWebSocket<DesktopVncSocketData>;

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
  const attached = new WeakMap<
    VncSocket,
    { stream: { send(chunk: Uint8Array): void; close(): void } }
  >();
  const countedPreviewViewers = new WeakSet<VncSocket>();
  const attemptSockets = new Map<string, Set<VncSocket>>();
  const previewViewerCounts = new Map<string, number>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const closeOpen = (socket: VncSocket, code: number, reason: string) => {
    if (socket.readyState === 1) socket.close(code, reason.slice(0, 120));
  };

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

  function releasePreviewViewer(socket: VncSocket) {
    if (!countedPreviewViewers.delete(socket)) return;
    const { attemptID } = socket.data;
    if (!attemptID) return;
    const next = Math.max(0, (previewViewerCounts.get(attemptID) ?? 1) - 1);
    if (next === 0) {
      previewViewerCounts.delete(attemptID);
      scheduleIdleCleanup(attemptID);
    } else previewViewerCounts.set(attemptID, next);
  }

  function cleanupSocket(socket: VncSocket) {
    activeSockets.delete(socket);
    const current = attached.get(socket);
    if (current) {
      attached.delete(socket);
      current.stream.close();
    }
    const { attemptID } = socket.data;
    if (attemptID) {
      const set = attemptSockets.get(attemptID);
      set?.delete(socket);
      if (set?.size === 0) attemptSockets.delete(attemptID);
    }
    releasePreviewViewer(socket);
  }

  async function attachSocketToSession(socket: VncSocket) {
    const { attemptID, userID } = socket.data;
    const resolvedSessionId = attemptID
      ? (backend.findLiveSessionForAttempt(attemptID) ??
        (options.ensurePreviewSession
          ? await options.ensurePreviewSession(attemptID, userID)
          : undefined))
      : undefined;
    if (!resolvedSessionId) {
      activeSockets.delete(socket);
      closeOpen(socket, 1013, "No active virtual desktop session for this target");
      return;
    }
    if (!activeSockets.has(socket) || socket.readyState !== 1) {
      activeSockets.delete(socket);
      if (attemptID && (previewViewerCounts.get(attemptID) ?? 0) === 0)
        scheduleIdleCleanup(attemptID);
      return;
    }
    if (attemptID) {
      cancelIdleTimer(attemptID);
      previewViewerCounts.set(attemptID, (previewViewerCounts.get(attemptID) ?? 0) + 1);
      countedPreviewViewers.add(socket);
    }
    const stream = await backend.openVnc(resolvedSessionId, {
      onData: (chunk) => {
        if (socket.readyState === 1) socket.sendBinary(chunk);
      },
      onClose: (reason) => closeOpen(socket, 1000, reason ?? "Virtual desktop closed"),
    });
    if (!activeSockets.has(socket) || socket.readyState !== 1) {
      activeSockets.delete(socket);
      stream.close();
      releasePreviewViewer(socket);
      return;
    }
    attached.set(socket, { stream });
    if (attemptID) {
      const set = attemptSockets.get(attemptID) ?? new Set<VncSocket>();
      set.add(socket);
      attemptSockets.set(attemptID, set);
    }
  }

  return {
    open(socket: VncSocket) {
      activeSockets.add(socket);
      void attachSocketToSession(socket).catch((cause) => {
        cleanupSocket(socket);
        closeOpen(
          socket,
          1011,
          cause instanceof Error ? cause.message : "Virtual desktop unavailable",
        );
      });
    },
    message(socket: VncSocket, message: string | Buffer) {
      attached
        .get(socket)
        ?.stream.send(
          typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message),
        );
    },
    close: cleanupSocket,
    cleanupAttempt(attemptID: string) {
      cancelIdleTimer(attemptID);
      previewViewerCounts.delete(attemptID);
      const sockets = attemptSockets.get(attemptID);
      if (!sockets) return;
      attemptSockets.delete(attemptID);
      for (const socket of sockets) {
        activeSockets.delete(socket);
        countedPreviewViewers.delete(socket);
        const current = attached.get(socket);
        if (current) {
          attached.delete(socket);
          current.stream.close();
        }
        closeOpen(socket, 1000, "Workspace paused or stopped");
      }
    },
    revokeUser(userID: string, reason = "Session access revoked") {
      for (const socket of [...activeSockets]) {
        if (socket.data.userID === userID) {
          cleanupSocket(socket);
          closeOpen(socket, 1008, reason);
        }
      }
    },
    async sweep(isAuthorized: (data: DesktopVncSocketData) => Promise<boolean>): Promise<boolean> {
      let swept = false;
      for (const socket of [...activeSockets]) {
        if (!activeSockets.has(socket)) continue;
        swept = true;
        if (!(await isAuthorized(socket.data)) && activeSockets.has(socket)) {
          cleanupSocket(socket);
          closeOpen(socket, 1008, "Session access revoked");
        }
      }
      return swept;
    },
    activePreviewViewers: (attemptID: string) => previewViewerCounts.get(attemptID) ?? 0,
  };
}
