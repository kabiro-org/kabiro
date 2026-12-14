import { createFileRoute, type ErrorComponentProps, useRouter } from "@tanstack/solid-router";
import { getSession } from "../server-functions/session.ts";
import { App, SessionErrorView, SessionLoading } from "../web.tsx";

export const Route = createFileRoute("/")({
  loader: () => getSession(),
  pendingMs: 0,
  pendingMinMs: 0,
  pendingComponent: SessionLoading,
  errorComponent: IndexError,
  component: IndexPage,
});

function IndexError(props: ErrorComponentProps) {
  const router = useRouter();
  return (
    <main>
      <SessionErrorView
        error={props.error}
        onRetry={() => {
          props.reset();
          void router.invalidate();
        }}
      />
    </main>
  );
}

function IndexPage() {
  const session = Route.useLoaderData();
  return <App initialSession={session()} />;
}
