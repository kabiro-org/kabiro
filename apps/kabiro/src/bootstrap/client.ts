import { getBootstrap } from "../server-functions/bootstrap";
import { serverCall } from "../server-functions/result";

import { browserBootstrap } from "./browser-origin";

export async function loadBootstrap() {
  const signal =
    typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
      ? AbortSignal.timeout(12_000)
      : undefined;
  return browserBootstrap(
    await serverCall(getBootstrap({ data: [], ...(signal ? { signal } : {}) })),
    import.meta.env.DEV,
    location.origin,
  );
}
