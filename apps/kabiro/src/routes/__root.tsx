import {
  createRootRoute,
  type ErrorComponentProps,
  useMatches,
  useRouter,
} from "@tanstack/solid-router";
import "@fontsource-variable/inter/wght.css";
import "@fontsource/sansita/latin-400-italic.css";
import "@fontsource/ibm-plex-mono/latin-400.css";
import "@fontsource/ibm-plex-mono/latin-500.css";
import { Kabiro, OpeningFallback } from "../app/desktop/kabiro-entry";
import { rpc } from "../platform/rpc/client";
import { createChangeEffect } from "../shared/change-effect";
import "../app/styles/tokens.css";
import "../app/styles/style.css";

function RootErrorComponent(props: ErrorComponentProps) {
  const router = useRouter();
  return (
    <OpeningFallback
      cause={props.error}
      retry={() => {
        props.reset?.();
        void router.invalidate();
      }}
    />
  );
}

function RootShell() {
  const matches = useMatches();
  createChangeEffect(
    () => {
      for (let i = matches().length - 1; i >= 0; i--) {
        const meta = matches()[i]?.meta;
        const entry = meta?.find((m): m is { title: string } =>
          Boolean(m && typeof m === "object" && "title" in m && typeof m.title === "string"),
        );
        if (entry?.title) return entry.title;
      }
      return "Kabiro";
    },
    (title) => {
      document.title = title;
    },
  );
  return <Kabiro />;
}

export const Route = createRootRoute({
  loader: ({ location }) => rpc.getBootstrap({ pathname: location.pathname }),
  staleTime: Number.POSITIVE_INFINITY,
  head: () => ({ meta: [{ title: "Kabiro" }] }),
  component: RootShell,
  pendingComponent: () => <OpeningFallback />,
  errorComponent: RootErrorComponent,
});
