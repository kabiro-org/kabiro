import { createSignal } from "solid-js";
import { attachmentLimits as defaultAttachmentLimits } from "#domain/conversation";
import { getBootstrap } from "../../platform/server-functions/bootstrap";
import { serverCall } from "../../platform/server-functions/result";

import { browserBootstrap } from "./browser-origin";
import type { BootstrapAttachmentLimits } from "./contracts";

const [loadedAttachmentLimits, setLoadedAttachmentLimits] = createSignal<
  BootstrapAttachmentLimits | undefined
>(undefined);

export function bootstrapAttachmentLimits(): BootstrapAttachmentLimits {
  return loadedAttachmentLimits() ?? { ...defaultAttachmentLimits, configured: true };
}

export async function loadBootstrap() {
  const signal =
    typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
      ? AbortSignal.timeout(12_000)
      : undefined;
  const value = browserBootstrap(
    await serverCall(getBootstrap({ data: [], ...(signal ? { signal } : {}) })),
    import.meta.env.DEV,
    location.origin,
  );
  setLoadedAttachmentLimits(value.attachmentLimits);
  return value;
}
