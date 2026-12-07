import { nativeLifecycleWindowMS } from "#domain/runtime/timing";

export function runtimeDocumentRequest(request: Request) {
  return request.method === "GET" && request.headers.get("sec-fetch-mode") === "navigate";
}

const RESUMABLE_DEMAND_STATES = new Set(["pausing", "paused", "resuming"]);
const WAITING_DEMAND_STATES = new Set(["create-intended", "starting", "pausing", "resuming"]);

function tryUseReadyAttempt(
  hub: { ready?(attemptID: string): boolean; use(attemptID: string): boolean },
  attemptID: string,
) {
  return Boolean(hub.ready?.(attemptID) && hub.use(attemptID));
}

async function waitForDemandAttempt(
  attemptID: string,
  waitMS: number,
  hub: { waitForUpdate?(attemptID: string, timeoutMS: number): Promise<void> },
  sleep?: (ms: number) => Promise<unknown>,
) {
  if (sleep) await sleep(waitMS);
  else if (hub.waitForUpdate) await hub.waitForUpdate(attemptID, waitMS);
  else await Bun.sleep(waitMS);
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
    if (tryUseReadyAttempt(hub, attemptID)) return true;
    const deadline = now() + nativeLifecycleWindowMS;
    let requested = false;
    let delayMS = 250;
    while (now() < deadline) {
      if (tryUseReadyAttempt(hub, attemptID)) return true;
      const current = await runtime.get(attemptID);
      if (!current || current.failure) return false;
      if (current.state === "ready") return hub.use(attemptID);
      if (!requested && RESUMABLE_DEMAND_STATES.has(current.state)) {
        requested = true;
        await runtime.resumeForApp(attemptID, userID);
        continue;
      }
      if (!WAITING_DEMAND_STATES.has(current.state)) return false;
      const remaining = deadline - now();
      if (remaining <= 0) break;
      // Resume is requested on the first read above; wait for the Connector event or throttled backoff.
      await waitForDemandAttempt(attemptID, Math.min(delayMS, remaining), hub, sleep);
      delayMS = Math.min(delayMS + 250, 1_000);
    }
    return false;
  };
}
