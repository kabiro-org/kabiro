import { nativeLifecycleWindowMS } from "#domain/runtime/timing";

export function runtimeDocumentRequest(request: Request) {
  return request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate";
}

// Only a deliberate App open or trusted App activity calls this command.
// Polling, health reads and socket reconnects continue to observe without waking.
export function createRuntimeDemand(
  runtime: {
    get(attemptID: string): Promise<{ state: string; failure: string | null } | null>;
    resumeForApp(attemptID: string, userID: string): Promise<unknown>;
  },
  hub: {
    ready?(attemptID: string): boolean;
    use(attemptID: string): boolean;
    waitForUpdate?(attemptID: string, timeoutMS: number): Promise<void>;
  },
  sleep?: (ms: number) => Promise<unknown>,
  now = () => performance.now(),
) {
  return async (attemptID: string, userID: string) => {
    if (hub.ready?.(attemptID) && hub.use(attemptID)) return true;
    const deadline = now() + nativeLifecycleWindowMS;
    let requested = false;
    let delayMS = 250;
    while (now() < deadline) {
      if (hub.ready?.(attemptID) && hub.use(attemptID)) return true;
      const current = await runtime.get(attemptID);
      if (!current || current.failure) return false;
      if (current.state === "ready") return hub.use(attemptID);
      if (["pausing", "paused", "resuming"].includes(current.state) && !requested) {
        requested = true;
        await runtime.resumeForApp(attemptID, userID);
        continue;
      }
      if (!["create-intended", "starting", "pausing", "resuming"].includes(current.state))
        return false;
      const remaining = deadline - now();
      if (remaining <= 0) break;
      const waitMS = Math.min(delayMS, remaining);
      // Resume is requested on the first read above; wait for the Connector event or throttled backoff.
      if (sleep) await sleep(waitMS);
      else if (hub.waitForUpdate) await hub.waitForUpdate(attemptID, waitMS);
      else await Bun.sleep(waitMS);
      delayMS = Math.min(delayMS + 250, 1_000);
    }
    return false;
  };
}
