import { createFileRoute } from "@tanstack/solid-router";
import { getSession } from "../server-functions/session.ts";
import { App } from "../web.tsx";
import { RouteError } from "./__root.tsx";

export const Route = createFileRoute("/")({
  loader: () => getSession(),
  pendingMs: 0,
  pendingMinMs: 0,
  pendingComponent: () => (
    <main>
      <p role="status">Loading…</p>
    </main>
  ),
  errorComponent: RouteError,
  component: () => {
    const session = Route.useLoaderData();
    return <App initialSession={session()} />;
  },
});
