import { createFileRoute } from "@tanstack/solid-router";
import { listResources } from "../server-functions/resources.ts";
import { getSession } from "../server-functions/session.ts";
import { App } from "../web.tsx";
import { RouteError } from "./__root.tsx";

export const Route = createFileRoute("/")({
  loader: async () => {
    const [session, resources] = await Promise.all([getSession(), listResources()]);
    return { session, resources };
  },
  pendingMs: 0,
  pendingMinMs: 0,
  pendingComponent: () => (
    <main class="mx-auto max-w-5xl px-5 py-12">
      <p role="status" class="text-sm text-slate-500">
        Loading…
      </p>
    </main>
  ),
  errorComponent: RouteError,
  component: () => {
    const data = Route.useLoaderData();
    return <App initialSession={data().session} initialResources={data().resources} />;
  },
});
