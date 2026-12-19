import type { ServerWebSocket } from "bun";
import { CommandError, plainErrorFor } from "../../shared/command-error";

const DEFAULT_PREVIEW_DESKTOP_IDLE_MS = 10 * 60 * 1_000;

export type DesktopVncSocketData = {
  kind: "desktop-vnc";
  userID: string;
  sessionID?: string;
  attemptID?: string;
};

interface DesktopVncBackend {
  openVnc(
    sessionId: string,
    options: { onData: (chunk: Uint8Array) => void; onClose: (reason?: string) => void },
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
  const active = new Map<VncSocket, { send(chunk: Uint8Array): void; close(): void } | null>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const closeOpen = (s: VncSocket, code: number, reason: string) => {
    if (s.readyState === 1) s.close(code, reason.slice(0, 120));
  };
  const viewersFor = (attemptID: string) => {
    let count = 0;
    for (const [s, stream] of active) if (stream && s.data.attemptID === attemptID) count++;
    return count;
  };
  const cancelIdle = (attemptID: string) => {
    const t = idleTimers.get(attemptID);
    if (t) {
      clearTimeout(t);
      idleTimers.delete(attemptID);
    }
  };
  const scheduleIdle = (attemptID: string) => {
    if (!options.onPreviewIdle) return;
    cancelIdle(attemptID);
    idleTimers.set(
      attemptID,
      setTimeout(() => {
        idleTimers.delete(attemptID);
        if (viewersFor(attemptID) === 0)
          void Promise.resolve(options.onPreviewIdle?.(attemptID)).catch(() => {});
      }, idleTimeoutMs),
    );
  };
  const detach = (socket: VncSocket) => {
    const stream = active.get(socket);
    active.delete(socket);
    stream?.close();
    const { attemptID } = socket.data;
    if (attemptID && stream && viewersFor(attemptID) === 0) scheduleIdle(attemptID);
  };

  async function attach(socket: VncSocket) {
    const { attemptID, userID } = socket.data;
    const sessionId = attemptID
      ? (backend.findLiveSessionForAttempt(attemptID) ??
        (await options.ensurePreviewSession?.(attemptID, userID)))
      : undefined;
    if (!sessionId) {
      active.delete(socket);
      return closeOpen(socket, 1013, "No active virtual desktop session for this target");
    }
    if (!active.has(socket) || socket.readyState !== 1) {
      active.delete(socket);
      if (attemptID && viewersFor(attemptID) === 0) scheduleIdle(attemptID);
      return;
    }
    if (attemptID) cancelIdle(attemptID);
    const stream = await backend.openVnc(sessionId, {
      onData: (chunk) => {
        if (socket.readyState === 1) socket.sendBinary(chunk);
      },
      onClose: (reason) => closeOpen(socket, 1000, reason ?? "Virtual desktop closed"),
    });
    if (!active.has(socket) || socket.readyState !== 1) {
      active.delete(socket);
      stream.close();
      if (attemptID && viewersFor(attemptID) === 0) scheduleIdle(attemptID);
      return;
    }
    active.set(socket, stream);
  }

  return {
    open(socket: VncSocket) {
      active.set(socket, null);
      void attach(socket).catch((cause) => {
        detach(socket);
        const raw = cause instanceof Error ? cause.message : "";
        const reason =
          cause instanceof CommandError
            ? plainErrorFor(cause)
            : /resourceexhausted|no worker has room/i.test(raw)
              ? "Workspace compute capacity is currently full"
              : "Virtual desktop unavailable";
        closeOpen(socket, 1011, reason);
      });
    },
    message(socket: VncSocket, message: string | Buffer) {
      active
        .get(socket)
        ?.send(
          typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message),
        );
    },
    close: detach,
    cleanupAttempt(attemptID: string) {
      cancelIdle(attemptID);
      for (const [socket, stream] of [...active]) {
        if (socket.data.attemptID !== attemptID) continue;
        active.delete(socket);
        stream?.close();
        closeOpen(socket, 1000, "Workspace paused or stopped");
      }
    },
    revokeUser(userID: string, reason = "Session access revoked") {
      for (const socket of [...active.keys()])
        if (socket.data.userID === userID) {
          detach(socket);
          closeOpen(socket, 1008, reason);
        }
    },
    async sweep(isAuthorized: (data: DesktopVncSocketData) => Promise<boolean>): Promise<boolean> {
      let swept = false;
      for (const socket of [...active.keys()]) {
        if (!active.has(socket)) continue;
        swept = true;
        if (!(await isAuthorized(socket.data)) && active.has(socket)) {
          detach(socket);
          closeOpen(socket, 1008, "Session access revoked");
        }
      }
      return swept;
    },
    activePreviewViewers: viewersFor,
  };
}
