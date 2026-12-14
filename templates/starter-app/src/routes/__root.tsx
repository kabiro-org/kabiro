import type { JSX } from "@solidjs/web";
import {
  createRootRoute,
  type ErrorComponentProps,
  HeadContent,
  Link,
  Scripts,
  useRouter,
} from "@tanstack/solid-router";
import { Loading, Show } from "solid-js";
import { applicationBase } from "../base.ts";
import { isStaleDeploymentError } from "../web.tsx";
import "../web.css";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Kabiro Starter" },
    ],
  }),
  shellComponent: Document,
  notFoundComponent: () => (
    <main>
      <section>
        <h1>Page not found</h1>
        <Link to="/">Go home</Link>
      </section>
    </main>
  ),
  errorComponent: RootError,
});

function RootError(props: ErrorComponentProps) {
  const router = useRouter();
  return (
    <main>
      <section>
        <Show
          when={isStaleDeploymentError(props.error)}
          fallback={
            <>
              <h1>Could not load this page</h1>
              <button
                type="button"
                onClick={() => {
                  props.reset();
                  void router.invalidate();
                }}
              >
                Try again
              </button>
            </>
          }
        >
          <h1>This app was updated</h1>
          <p role="alert">Reload the page to load the latest version.</p>
          <button type="button" onClick={() => window.location.reload()}>
            Reload page
          </button>
        </Show>
      </section>
    </main>
  );
}

function Document(props: { children: JSX.Element }) {
  return (
    <html lang="en">
      <head>
        <base href={`${applicationBase()}/`} />
        <HeadContent />
      </head>
      <body>
        <Loading fallback={<p role="status">Loading…</p>}>{props.children}</Loading>
        <Scripts />
      </body>
    </html>
  );
}
