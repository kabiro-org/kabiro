import { useServerFn } from "@tanstack/solid-start";
import { createMemo, createSignal, Errored, Loading, refresh, Show } from "solid-js";
import { TeamHub } from "./components/team-hub.tsx";
import type { TeamResourceItem } from "./lib/resources.ts";
import { listResources } from "./server-functions/resources.ts";
import { getSession } from "./server-functions/session.ts";

export interface SessionUser {
  name: string;
}

const STALE_RE =
  /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|Unable to preload CSS|error loading dynamically imported module/i;

export function isStaleDeploymentError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("unknownFunction" in error && error.unknownFunction === true) return true;
  return error instanceof Error && STALE_RE.test(`${error.name} ${error.message}`);
}

export function SessionErrorView(props: {
  error: unknown;
  onRetry(): void;
  title?: string | undefined;
  message?: string | null | undefined;
}) {
  return (
    <section class="mx-auto my-20 max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-xs">
      <Show
        when={isStaleDeploymentError(props.error)}
        fallback={
          <>
            <h1 class="text-lg font-semibold text-slate-900">
              {props.title ?? "Could not load your session"}
            </h1>
            <Show when={props.message !== null}>
              <p role="alert" class="mt-2 text-sm text-rose-700">
                {props.message ?? "Check your connection and try again."}
              </p>
            </Show>
            <button
              type="button"
              class="mt-4 inline-flex h-9 cursor-pointer items-center justify-center rounded-lg bg-slate-900 px-4 text-sm font-medium text-white transition-colors hover:bg-slate-800"
              onClick={() => props.onRetry()}
            >
              Try again
            </button>
          </>
        }
      >
        <h1 class="text-lg font-semibold text-slate-900">This app was updated</h1>
        <p role="alert" class="mt-2 text-sm text-slate-600">
          Reload the page to load the latest version.
        </p>
        <button
          type="button"
          class="mt-4 inline-flex h-9 cursor-pointer items-center justify-center rounded-lg bg-slate-900 px-4 text-sm font-medium text-white transition-colors hover:bg-slate-800"
          onClick={() => window.location.reload()}
        >
          Reload page
        </button>
      </Show>
    </section>
  );
}

export function App(props: {
  initialSession?: SessionUser | null;
  initialResources?: readonly TeamResourceItem[];
}) {
  const readSession = useServerFn(getSession);
  const readResources = useServerFn(listResources);

  const [sessionRefreshed, setSessionRefreshed] = createSignal(false);
  const [resourcesRefreshed, setResourcesRefreshed] = createSignal(false);

  const session = createMemo(() =>
    !sessionRefreshed() && props.initialSession !== undefined
      ? props.initialSession
      : readSession(),
  );
  const resources = createMemo(() =>
    !resourcesRefreshed() && props.initialResources !== undefined
      ? props.initialResources
      : readResources(),
  );

  const refreshSession = () =>
    sessionRefreshed() ? void refresh(session) : setSessionRefreshed(true);
  const refreshResources = () =>
    resourcesRefreshed() ? void refresh(resources) : setResourcesRefreshed(true);

  return (
    <Errored fallback={(error, retry) => <SessionErrorView error={error()} onRetry={retry} />}>
      <Loading
        fallback={
          <main class="mx-auto max-w-5xl px-5 py-12">
            <p role="status" class="text-sm text-slate-500">
              Loading…
            </p>
          </main>
        }
      >
        <TeamHub
          session={session()}
          resources={resources()}
          onRefreshSession={refreshSession}
          onRefreshResources={refreshResources}
        />
      </Loading>
    </Errored>
  );
}
