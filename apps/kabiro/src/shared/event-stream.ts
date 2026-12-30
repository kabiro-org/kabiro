export function waitAbortable(
  signal: AbortSignal,
  ms: number,
  options?: { wakeOnOnline?: boolean },
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const online =
      options?.wakeOnOnline &&
      typeof window !== "undefined" &&
      typeof window.addEventListener === "function"
        ? window
        : undefined;
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      online?.removeEventListener("online", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    (timer as { unref?: () => void }).unref?.();
    signal.addEventListener("abort", finish, { once: true });
    online?.addEventListener("online", finish, { once: true });
  });
}

export function createManagedEventStream<T>(
  signal: AbortSignal,
  start: (controls: {
    enqueue: (event: T) => void;
    desiredSize: () => number;
    isClosed: () => boolean;
    close: (error?: unknown) => void;
    onPull: (handler: () => void) => void;
    onClose: (handler: () => void) => void;
  }) => void,
  highWaterMark?: number,
) {
  let sink: ReadableStreamDefaultController<T>;
  let closed = false;
  let pullHandler: (() => void) | undefined;
  const closeHandlers: Array<() => void> = [];

  const finish = (closeSink: boolean, cause?: unknown) => {
    if (closed) return;
    closed = true;
    signal.removeEventListener("abort", onAbort);
    for (const fn of closeHandlers) {
      try {
        fn();
      } catch {}
    }
    if (closeSink) {
      try {
        cause ? sink.error(cause) : sink.close();
      } catch {}
    }
  };
  const onAbort = () => finish(true);

  return new ReadableStream<T>(
    {
      start(controller) {
        sink = controller;
        if (signal.aborted) return finish(true);
        signal.addEventListener("abort", onAbort, { once: true });
        start({
          enqueue: (event) => !closed && sink.enqueue(event),
          desiredSize: () => sink.desiredSize ?? 0,
          isClosed: () => closed,
          close: (error) => finish(true, error),
          onPull: (h) => {
            pullHandler = h;
          },
          onClose: (h) => {
            closeHandlers.push(h);
          },
        });
      },
      pull: () => pullHandler?.(),
      cancel: () => finish(false),
    },
    highWaterMark !== undefined ? { highWaterMark } : undefined,
  );
}
