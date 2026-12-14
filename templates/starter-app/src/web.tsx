import { createClientOnlyFn, useServerFn } from "@tanstack/solid-start";
import { createAuthClient } from "better-auth/client";
import {
  action,
  createMemo,
  createOptimistic,
  createSignal,
  Errored,
  Loading,
  refresh,
  Show,
} from "solid-js";
import { applicationBase } from "./base.ts";
import { getSession } from "./server-functions/session.ts";

export interface SessionUser {
  name: string;
}

export function isStaleDeploymentError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if ("unknownFunction" in error && error.unknownFunction === true) return true;
  if (error instanceof Error) {
    return /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed|Unable to preload CSS|error loading dynamically imported module/i.test(
      `${error.name} ${error.message}`,
    );
  }
  return false;
}

let auth: ReturnType<typeof createAuthClient> | undefined;
const authClient = createClientOnlyFn(() => {
  auth ??= createAuthClient({
    baseURL: window.location.origin,
    basePath: `${applicationBase()}/api/auth`,
  });
  return auth;
});

function createSubmission<Args extends unknown[]>(
  run: (...args: Args) => Promise<string | null>,
  onSuccess: () => void,
  fallbackError: string,
) {
  const [pending, setPending] = createOptimistic(false);
  const [error, setError] = createSignal("");
  // Signal/optimistic writes are batched; guard synchronous re-entry too.
  let active = false;

  const submit = action(async function* (...args: Args) {
    if (active || pending()) return;
    active = true;
    setPending(true);
    setError("");
    try {
      let failure: string | null;
      try {
        failure = await run(...args);
      } catch {
        yield;
        setError(fallbackError);
        return;
      }
      yield;
      if (failure) {
        setError(failure);
        return;
      }
      // A failed session read can be retried without repeating the auth write.
      onSuccess();
    } finally {
      active = false;
    }
  });

  return { pending, error, setError, submit };
}

function AuthForm(props: { onAuthenticated(): void }) {
  const [signup, setSignup] = createSignal(false);
  const { pending, error, setError, submit } = createSubmission(
    async (form: FormData) => {
      const email = String(form.get("email") ?? "");
      const password = String(form.get("password") ?? "");
      const result = signup()
        ? await authClient().signUp.email({ email, password, name: String(form.get("name") ?? "") })
        : await authClient().signIn.email({ email, password });
      return result.error ? (result.error.message ?? "Could not sign in.") : null;
    },
    () => props.onAuthenticated(),
    "Could not connect. Try again.",
  );

  function handleSubmit(event: SubmitEvent) {
    event.preventDefault();
    void submit(new FormData(event.currentTarget as HTMLFormElement));
  }

  return (
    <section>
      <h1>{signup() ? "Create your account" : "Welcome back"}</h1>
      <form onSubmit={handleSubmit} aria-busy={pending() ? "true" : "false"}>
        <Show when={signup()}>
          <label>
            Name
            <input name="name" autocomplete="name" required disabled={pending()} />
          </label>
        </Show>
        <label>
          Email
          <input name="email" type="email" autocomplete="email" required disabled={pending()} />
        </label>
        <label>
          Password
          <input
            name="password"
            type="password"
            minlength={12}
            maxlength={128}
            autocomplete={signup() ? "new-password" : "current-password"}
            required
            disabled={pending()}
          />
        </label>
        <Show when={error()}>
          <p role="alert">{error()}</p>
        </Show>
        <button type="submit" disabled={pending()}>
          {pending() ? "Please wait…" : signup() ? "Create account" : "Sign in"}
        </button>
      </form>
      <button
        type="button"
        class="text-button"
        disabled={pending()}
        onClick={() => {
          setSignup(!signup());
          setError("");
        }}
      >
        {signup() ? "Already have an account? Sign in" : "Create an account"}
      </button>
    </section>
  );
}

function Home(props: { name: string; onSignedOut(): void }) {
  const { pending, error, submit } = createSubmission(
    async () => {
      const result = await authClient().signOut();
      return result.error ? (result.error.message ?? "Could not sign out.") : null;
    },
    () => props.onSignedOut(),
    "Could not sign out. Check your connection and try again.",
  );

  return (
    <>
      <header>
        <span>{props.name}</span>
        <button
          type="button"
          class="text-button"
          disabled={pending()}
          onClick={() => void submit()}
        >
          {pending() ? "Signing out…" : "Sign out"}
        </button>
      </header>
      <Show when={error()}>
        <p role="alert">{error()}</p>
      </Show>
      <section>
        <h1>You're home.</h1>
      </section>
    </>
  );
}

export function SessionLoading() {
  return (
    <main>
      <p role="status">Loading…</p>
    </main>
  );
}

export function SessionErrorView(props: { error: unknown; onRetry(): void }) {
  return (
    <section>
      <Show
        when={isStaleDeploymentError(props.error)}
        fallback={
          <>
            <h1>Could not load your session</h1>
            <p role="alert">Check your connection and try again.</p>
            <button type="button" onClick={() => props.onRetry()}>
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
  );
}

export function App(props: { initialSession?: SessionUser | null }) {
  const readSession = useServerFn(getSession);
  const [refreshed, setRefreshed] = createSignal(false);
  const session = createMemo(() =>
    !refreshed() && props.initialSession !== undefined ? props.initialSession : readSession(),
  );
  const refreshSession = () => {
    if (!refreshed()) setRefreshed(true);
    else void refresh(session);
  };
  return (
    <main>
      <Errored fallback={(error, retry) => <SessionErrorView error={error()} onRetry={retry} />}>
        <Loading fallback={<p role="status">Loading…</p>}>
          <Show when={session()} fallback={<AuthForm onAuthenticated={refreshSession} />}>
            {(user) => <Home name={user().name} onSignedOut={refreshSession} />}
          </Show>
        </Loading>
      </Errored>
    </main>
  );
}
