import { createClientOnlyFn } from "@tanstack/solid-start";
import { createAuthClient } from "better-auth/client";
import { action, createOptimistic, createSignal } from "solid-js";
import { applicationBase } from "../base.ts";

let auth: ReturnType<typeof createAuthClient> | undefined;
export const authClient = createClientOnlyFn(() => {
  auth ??= createAuthClient({
    baseURL: window.location.origin,
    basePath: `${applicationBase()}/api/auth`,
  });
  return auth;
});

export function createSubmission<Args extends unknown[]>(
  run: (...args: Args) => Promise<string | null>,
  onSuccess: () => void,
  fallbackError: string,
) {
  const [pending, setPending] = createOptimistic(false);
  const [error, setError] = createSignal("");
  let active = false;
  const submit = action(async function* (...args: Args) {
    if (active || pending()) return;
    active = true;
    setPending(true);
    setError("");
    try {
      const failure = await run(...args).catch((cause) =>
        cause instanceof Error && cause.message ? cause.message : fallbackError,
      );
      yield;
      if (failure) setError(failure);
      else onSuccess();
    } finally {
      active = false;
    }
  });
  return { pending, error, setError, submit };
}
