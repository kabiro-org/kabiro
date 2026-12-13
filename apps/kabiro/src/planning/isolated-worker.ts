export function createIsolatedWorkerRunner(options: {
  scriptURL: string;
  maxConcurrent: number;
  timeoutMs: number;
  busyError: () => Error;
  startError?: () => Error;
  timeoutError: () => Error;
  workerError: () => Error;
}) {
  let active = 0;

  return {
    get active() {
      return active;
    },
    get maxConcurrent() {
      return options.maxConcurrent;
    },
    async run<TResponse, TResult>(
      payload: unknown,
      interpret: (data: TResponse) => TResult,
    ): Promise<TResult> {
      if (active >= options.maxConcurrent) throw options.busyError();
      active++;
      let worker: Worker | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        try {
          worker = new Worker(options.scriptURL, { env: {}, preload: [] });
        } catch (cause) {
          if (options.startError) throw options.startError();
          throw cause;
        }
        const running = worker;
        return await new Promise<TResult>((resolve, reject) => {
          timer = setTimeout(() => reject(options.timeoutError()), options.timeoutMs);
          running.onmessage = (event: MessageEvent<TResponse>) => {
            try {
              resolve(interpret(event.data));
            } catch (cause) {
              reject(cause);
            }
          };
          running.onerror = () => reject(options.workerError());
          running.postMessage(payload);
        });
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        worker?.terminate();
        active--;
      }
    },
  };
}
